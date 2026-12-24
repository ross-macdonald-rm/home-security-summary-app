import { promises as fs, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { analyseFrames, aiGate, cleanObservation, CLOUD_AI_SCOPE } from '../../src/agent/ai/analyse.js'
import { withOllama } from '../../src/agent/ai/ollama-server.js'
import { createProvider, type VisionProvider } from '../../src/agent/ai/provider.js'
import { AgentConfigSchema, ConfigStore, DashboardPatchSchema } from '../../src/agent/config.js'
import { FieldCipher } from '../../src/agent/crypto.js'
import { AgentDb, DAY_MS, type NewEvent } from '../../src/agent/db.js'
import { buildPlist } from '../../src/agent/launchd.js'
import { at, cipher, memoryDb, memorySecrets, tmp } from '../helpers/agent.js'

const NOW = at('2026-12-21T12:00')
const event = (id: string, ts = NOW, o: Partial<NewEvent> = {}): NewEvent => ({ id, cameraId: 2, cameraName: 'Carport', locationId: 'home', kind: 'motion', ts, ringType: null, ringPerson: null, recordingStatus: null, durationS: null, category: 'unknown', confidence: 0.3, ...o })
const observation = { category: 'person', confidence: 0.99, people_count: 1, vehicles: [], behaviours: ['passing_by'], description: 'A person walks past.', uncertainty: 'Direction unclear.' }

describe('encryption', () => {
  it('round-trips, and rejects tampering, another row and another key', () => {
    const c = cipher()
    const s = c.seal('hello', 'a:1')
    expect(c.openText(s, 'a:1')).toBe('hello')
    expect(() => c.open(s, 'a:2')).toThrow()
    expect(() => new FieldCipher(Buffer.alloc(32, 8)).open(s, 'a:1')).toThrow()
    s[s.length - 1] = (s[s.length - 1] as number) ^ 1
    expect(() => c.open(s, 'a:1')).toThrow()
  })
  it('never replaces a missing key for an existing database', async () => {
    const s = memorySecrets()
    await expect(s.masterKey({ create: false })).rejects.toThrow(/missing/)
    const k = await s.masterKey({ create: true })
    expect((await s.masterKey({ create: true })).equals(k)).toBe(true)
  })
  it('stores passwords with any characters', async () => {
    const s = memorySecrets()
    await s.set('email-password', 'p£ "q\' $(x)')
    expect(await s.get('email-password')).toBe('p£ "q\' $(x)')
  })
})

describe('database', () => {
  it('keeps sensitive content unreadable on disk, in backups too, with private permissions', async () => {
    const dir = tmp()
    const file = path.join(dir, 'a', 'agent.db')
    const db = new AgentDb(file, cipher())
    db.upsertEvent(event('1'))
    db.setAnalysis('1', { behaviours: [], description: 'SECRET-DESCRIPTION', model: 'm' })
    db.setLabel('1', 'routine', 'SECRET-NOTE', null)
    db.addImage('1', 0, Buffer.from('SECRET-IMAGE'))
    db.saveReport({ id: 'daily-x', type: 'daily', start: 0, end: 1, body: { t: 'SECRET-REPORT' } })
    const copy = (await db.backupTo(path.join(dir, 'b'), 2, '2026-01-01')) as string
    expect(db.image(1)?.toString()).toBe('SECRET-IMAGE')
    const restored = new AgentDb(copy, cipher(), { readOnly: true })
    expect(restored.note(restored.event('1') as never)).toBe('SECRET-NOTE')
    restored.close()
    db.close()
    for (const f of [file, copy]) {
      expect(readFileSync(f).includes('SECRET')).toBe(false)
      expect((await fs.stat(f)).mode & 0o077).toBe(0)
    }
  })
  it('keeps only the newest backups', async () => {
    const dir = tmp()
    const db = memoryDb()
    for (const d of ['01', '02', '03']) await db.backupTo(dir, 2, `2026-01-${d}`)
    expect(await fs.readdir(dir)).toEqual(['agent-2026-01-02.db', 'agent-2026-01-03.db'])
  })
  it('detects edits to the audit log', () => {
    const db = memoryDb()
    for (const a of ['one', 'two', 'three']) db.audit('agent', a)
    expect(db.verifyAudit()).toEqual({ ok: true, entries: 3 })
    db.run("UPDATE audit SET detail = 'x' WHERE seq = 2")
    expect(db.verifyAudit()).toMatchObject({ ok: false, brokenAt: 2 })
  })
  it('updates late Ring tags without overriding a person or the AI', () => {
    const db = memoryDb()
    expect(db.upsertEvent(event('1'))).toBe('new')
    expect(db.upsertEvent(event('1'))).toBe('same')
    expect(db.upsertEvent(event('1', NOW, { ringType: 'human', category: 'person', confidence: 0.8 }))).toBe('changed')
    expect(db.event('1')?.category).toBe('person')
    db.setCategory('1', 'delivery', 1, 'user')
    db.upsertEvent(event('1', NOW, { ringType: 'vehicle', category: 'vehicle' }))
    expect(db.event('1')?.category).toBe('delivery')
  })
  it('deletes images after days and events after 90 days', () => {
    const db = memoryDb()
    db.upsertEvent(event('old', NOW - 91 * DAY_MS))
    db.upsertEvent(event('mid', NOW - 10 * DAY_MS))
    db.addImage('mid', 0, Buffer.from('x'), NOW - 10 * DAY_MS)
    db.applyRetention({ eventDays: 90, imageDays: 7, reportDays: 400, auditDays: 400 }, NOW)
    expect([db.event('old'), db.event('mid')?.id, db.imagesFor('mid').length]).toEqual([undefined, 'mid', 0])
  })
})

describe('settings', () => {
  it('has safe defaults: no AI, no external channel', () => {
    const c = AgentConfigSchema.parse({})
    expect([c.ai.provider, c.notifications.channels, c.retention.eventDays, c.reports.dailyAt]).toEqual(['none', ['macos'], 90, '07:00'])
  })
  it('does not let the dashboard choose where data goes', () => {
    for (const p of [{ ai: { provider: 'anthropic' } }, { notifications: { channels: ['telegram'] } }, { notifications: { email: {} } }, { retention: {} }]) expect(DashboardPatchSchema.safeParse(p).success).toBe(false)
  })
  it('keeps running on the old settings if the file becomes invalid', async () => {
    const file = path.join(tmp(), 'c.json')
    const s = new ConfigStore(file)
    await s.save({ notifications: { minScore: 70 } })
    await fs.writeFile(file, '{"notifications":{"minScore":900}}')
    await fs.utimes(file, new Date(), new Date(Date.now() + 5000))
    await expect(s.reloadIfChanged()).rejects.toThrow(/minScore/)
    expect(s.value.notifications.minScore).toBe(70)
  })
})

describe('image analysis', () => {
  const ai = AgentConfigSchema.parse({ ai: { provider: 'anthropic', maxCallsPerHour: 2 } }).ai
  const fake = (local: boolean, raw: unknown = observation) => {
    const analyse = vi.fn(async () => ({ raw, inputTokens: 10, outputTokens: 5 }))
    return { name: 'x', model: 'm', local, target: 'x host m', analyse } satisfies VisionProvider
  }
  const req = { frames: [{ offsetSeconds: 0, jpeg: Buffer.from('x') }], context: 'c' }

  it('sends nothing to a cloud provider without matching consent', async () => {
    const db = memoryDb()
    const p = fake(false)
    expect(await analyseFrames(db, p, ai, '1', req, NOW)).toBeNull()
    db.grantConsent(CLOUD_AI_SCOPE, 'x other-host m', 's', NOW)
    expect(await analyseFrames(db, p, ai, '1', req, NOW)).toBeNull()
    expect(p.analyse).not.toHaveBeenCalled()
    db.grantConsent(CLOUD_AI_SCOPE, p.target, 's', NOW)
    expect(await analyseFrames(db, p, ai, '1', req, NOW)).toMatchObject({ category: 'person', confidence: 0.9 })
    db.revokeConsent(CLOUD_AI_SCOPE, NOW)
    expect(aiGate(db, p, ai, NOW).allowed).toBe(false)
  })
  it('stops at the hourly limit, counting failures', async () => {
    const db = memoryDb()
    const p = fake(true, { nonsense: 1 })
    for (let i = 0; i < 2; i++) await expect(analyseFrames(db, p, ai, '1', req, NOW)).rejects.toThrow()
    expect(await analyseFrames(db, p, ai, '1', req, NOW)).toBeNull()
    expect(p.analyse).toHaveBeenCalledTimes(2)
  })
  it('does not mistake times for number plates', () => {
    const base = { category: 'person', confidence: 0.5, people_count: 1, vehicles: [], behaviours: [], uncertainty: '' }
    expect(cleanObservation({ ...base, description: 'Between +0s and 21s, plate ABC 21S' }).description).toBe('Between +0s and 21s, plate [plate removed]')
  })
  it('starts Ollama only for the call, and always stops it', async () => {
    const dir = await tmp()
    const bin = path.join(dir, 'ollama')
    const pidFile = path.join(dir, 'pid')
    await fs.writeFile(bin, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); require('http').createServer((q, r) => r.end('{}')).listen(Number(process.env.OLLAMA_HOST.split(':')[1]), '127.0.0.1')\n`, { mode: 0o700 })
    const url = 'http://127.0.0.1:18434'
    const running = () => fetch(url).then(() => true, () => false)
    expect(await withOllama(url, running, [bin])).toBe(true)
    expect(await running()).toBe(false)
    await expect(withOllama(url, async () => { throw new Error('boom') }, [bin])).rejects.toThrow('boom')
    expect(await running()).toBe(false)
    await expect(withOllama(url, running, [])).rejects.toThrow('not installed')
  })
  it('trusts a counted person over an "unknown" category, but only modestly', () => {
    const o = { category: 'unknown', confidence: 0.9, vehicles: [], behaviours: [], description: '', uncertainty: '' }
    expect(cleanObservation({ ...o, people_count: 1 })).toMatchObject({ category: 'person', confidence: 0.6 })
    expect(cleanObservation({ ...o, people_count: 0 })).toMatchObject({ category: 'unknown' })
  })
  it('gives a local model room for four frames and caps its reply', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ message: { content: '{}' } })))
    try {
      await createProvider(AgentConfigSchema.parse({ ai: { provider: 'ollama' } }).ai, memorySecrets())?.analyse({ frames: [], context: '' }, 1000)
      const body = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as { options: { num_ctx: number }; format: { properties: { description: { maxLength?: number } } } }
      expect(body.options.num_ctx).toBeGreaterThanOrEqual(8192)
      expect(body.format.properties.description.maxLength).toBe(300)
    } finally {
      fetchMock.mockRestore()
    }
  })
  it('strips plates, links and control characters from model output', () => {
    const o = cleanObservation({ ...observation, description: 'Car SN21 ABC \u0007see http://evil.example/x' })
    expect(o.description).toBe('Car [plate removed]  see [link removed]')
    expect(() => cleanObservation({ ...observation, behaviours: ['looks_like_a_thief'] })).toThrow()
  })
  it('treats only loopback addresses as local and refuses plain http elsewhere', () => {
    const s = memorySecrets()
    const make = (o: object) => createProvider(AgentConfigSchema.parse({ ai: o }).ai, s)
    expect(make({ provider: 'ollama' })?.local).toBe(true)
    expect(make({ provider: 'ollama', baseUrl: 'http://192.168.1.5:11434' })?.local).toBe(false)
    expect(make({ provider: 'ollama', baseUrl: 'http://localhost.evil.example' })?.local).toBe(false)
    expect(() => make({ provider: 'openai-compatible', model: 'm', baseUrl: 'http://ai.example/v1' })).toThrow(/https/)
    expect(make({ provider: 'anthropic' })?.target).toBe('anthropic api.anthropic.com claude-opus-5-5')
  })
})

it('builds a launchd file that escapes its values and restarts the agent', () => {
  const p = buildPlist({ node: '/n', script: '/a & b/<cli>.js', heapMb: 256, stderrLog: '/l', env: { A: '1' } })
  expect(p).toContain('<string>/a &amp; b/&lt;cli&gt;.js</string>')
  expect(p).toContain('<key>KeepAlive</key><true/>')
})
