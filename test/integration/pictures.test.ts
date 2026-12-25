import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Agent } from '../../src/agent/agent.js'
import { AgentLog } from '../../src/agent/log.js'
import { RecordingTooLargeError, RingAuthError, UnsupportedError } from '../../src/ring/gateway.js'
import { describeError } from '../../src/util/errors.js'
import { agentHarness, at } from '../helpers/agent.js'

type Harness = ReturnType<typeof agentHarness>

/** One night event. `fail` says what goes wrong on each try at a recording, if anything. */
async function open(fail: (id: string, attempt: number) => Error | undefined) {
  const h = agentHarness(at('2026-12-21T06:10'), { days: 20 })
  const id = h.ring.add(2, at('2026-12-21T02:48'))
  for (const s of ['recordings', 'night-pictures']) h.db.grantConsent(s, 'ring', 'test')
  const file = path.join(h.dir, 'agent.log')
  const deps = (h.agent as unknown as { d: ConstructorParameters<typeof Agent>[0] }).d
  const agent = new Agent({ ...deps, log: new AgentLog(file) })
  const tries: Array<{ id: string; minute: number }> = []
  const start = h.clock.now
  const download = h.ring.downloadRecording.bind(h.ring)
  h.ring.downloadRecording = async (camera, event, dest) => {
    tries.push({ id: event, minute: (h.clock.now - start) / 60_000 })
    const e = fail(event, tries.filter((t) => t.id === event).length)
    if (e) throw e
    return download(camera, event, dest)
  }
  const pass = async (minutes: number) => {
    for (let i = 0; i < minutes * 2; i++) {
      await agent.runDue()
      h.clock.now += 30_000
    }
  }
  const logged = () => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => String(l.event).startsWith('pictures.') || l.event === 'task.failed')
  return { h, id, tries, pass, logged }
}
const mediaAt = (h: Harness, id: string) => h.db.event(id)?.media_at

describe('a recording that cannot be fetched', () => {
  it('is tried again, and the reason is logged', async () => {
    const lookup = Object.assign(new Error(''), { response: { status: 404, body: 'PRIVATE' } })
    const { h, id, tries, pass, logged } = await open((_, n) => (n === 1 ? new UnsupportedError('Ring did not return a recording', { cause: lookup }) : undefined))
    await pass(8)
    expect(tries).toHaveLength(1)
    expect([mediaAt(h, id), h.db.imagesFor(id).length]).toEqual([null, 0])
    await pass(10)
    expect(tries).toHaveLength(2)
    expect(h.db.imagesFor(id)).toHaveLength(2)
    expect(logged()).toMatchObject([
      { level: 'warn', event: 'pictures.failed', camera: 'Carport', tries: 1, retryInMinutes: 5, error: 'Ring did not return a recording | HTTP 404' },
      { level: 'info', event: 'pictures.recovered', tries: 2 },
    ])
    expect(JSON.stringify(logged())).not.toContain('PRIVATE')
  })
  it('is given up after five tries, with growing waits', async () => {
    const { h, id, tries, pass, logged } = await open(() => new Error('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }))
    await pass(300)
    const waits = tries.slice(1).map((t, i) => t.minute - (tries[i]?.minute ?? 0))
    expect(waits).toHaveLength(4)
    for (const [i, planned] of [5, 15, 30, 120].entries()) {
      expect(waits[i]).toBeGreaterThanOrEqual(planned)
      expect(waits[i]).toBeLessThanOrEqual(planned + 2)
    }
    expect(mediaAt(h, id)).not.toBeNull()
    expect(logged().map((l) => l.event)).toEqual([...Array.from({ length: 4 }, () => 'pictures.failed'), 'pictures.gave_up'])
    expect(logged().at(-1)?.error).toBe('fetch failed | socket hang up (ECONNRESET)')
  })
  it('does not hold up the pictures of other events', async () => {
    const { h, id, pass } = await open((event) => (event === id ? new Error('timed out') : undefined))
    const other = h.ring.add(1, at('2026-12-21T03:30'))
    await pass(8)
    expect([h.db.imagesFor(id).length, h.db.imagesFor(other).length]).toEqual([0, 2])
  })
  it('is not tried again when it is too large', async () => {
    const { tries, pass, logged } = await open(() => new RecordingTooLargeError('too large'))
    await pass(30)
    expect(tries).toHaveLength(1)
    expect(logged()).toMatchObject([{ level: 'error', event: 'pictures.gave_up', tries: 1 }])
  })
  it('keeps its tries while Ring is signed out', async () => {
    const { h, id, pass, logged } = await open(() => new RingAuthError('signed out'))
    await pass(60)
    expect(mediaAt(h, id)).toBeNull()
    expect(new Set(logged().map((l) => l.event))).toEqual(new Set(['task.failed']))
  })
})

describe('describeError', () => {
  it('always says something, once, and stays short', () => {
    expect(describeError(new Error(''))).toBe('Error')
    expect(describeError('plain')).toBe('plain')
    expect(describeError(new Error('same', { cause: new Error('same') }))).toBe('same')
    expect(describeError(new Error('x'.repeat(1000)))).toHaveLength(400)
  })
})
