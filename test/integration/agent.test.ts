import { readdirSync, readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { createServer, request } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLOUD_AI_SCOPE, RECORDINGS_SCOPE } from '../../src/agent/ai/analyse.js'
import type { VisionProvider } from '../../src/agent/ai/provider.js'
import { Dashboard, DashboardAuth } from '../../src/agent/dashboard.js'
import type { EventRow, OutageRow } from '../../src/agent/db.js'
import { toMarkdown, type Report } from '../../src/agent/reports.js'
import { MOCK_JPEG } from '../../src/ring/mock-gateway.js'
import { agentHarness, at } from '../helpers/agent.js'

const NIGHT = at('2026-12-21T02:50')
const settled = async (opts: Parameters<typeof agentHarness>[1] = {}) => {
  const h = agentHarness(NIGHT, { days: 60, ...opts })
  await h.pass(12)
  return h
}

describe('collection', () => {
  it('loads history once, then only what is new', async () => {
    const h = await settled()
    expect(h.db.get('SELECT count(*) AS n FROM events')).toEqual({ n: 360 })
    expect(h.db.getState('backfill:home')).toBe('done')
    const before = h.ring.requests
    await h.pass(10)
    // About five event polls and one status check, not another walk through history.
    expect(h.ring.requests - before).toBeLessThan(25)
  })
  it('continues loading history after a restart, and starts over if its place is lost', async () => {
    const h = agentHarness(NIGHT, { days: 60 })
    await h.agent.runDue()
    h.clock.now += 5000
    await h.agent.runDue()
    const place = Number(h.db.getState('backfill_key:home'))
    expect(place).toBeGreaterThan(0)
    const pages: Array<string | undefined> = []
    const original = h.ring.getEvents.bind(h.ring)
    h.ring.getEvents = async (q) => {
      pages.push(q.pageKey)
      return original(q)
    }
    const { Collector } = await import('../../src/agent/collector.js')
    const fresh = () => new Collector(h.db, () => h.ring, () => h.config.value, h.now)
    await fresh().backfillStep()
    expect(pages).toEqual([String(place)])
    h.db.setState('backfill_key:home', '99999')
    const c = fresh()
    await c.backfillStep()
    expect(c.backfillPending()).toBe(true)
    while (c.backfillPending()) await c.backfillStep()
    expect(h.db.get('SELECT count(*) AS n FROM events')).toEqual({ n: 360 })
  })
  it('ignores events older than the retention period', async () => {
    const h = agentHarness(NIGHT, { days: 120 })
    await h.pass(15)
    expect(h.db.get<{ ts: number }>('SELECT min(ts) AS ts FROM events')?.ts).toBeGreaterThanOrEqual(NIGHT - 90 * 86_400_000)
  })
  it('catches up on everything missed during a long outage', async () => {
    const h = await settled()
    h.net.up = false
    const ids = Array.from({ length: 180 }, (_, i) => h.ring.add(2, h.clock.now + i * 120_000))
    await h.pass(400, 300)
    expect(h.db.getState('ring_state')).toBe('offline')
    expect(h.db.event(ids[0] as string)).toBeUndefined()
    h.net.up = true
    await h.pass(30)
    expect(h.db.getState('ring_state')).toBe('connected')
    expect(ids.every((id) => h.db.event(id))).toBe(true)
  })
  it('pauses when signed out, says so once, and resumes after a new sign-in', async () => {
    const h = await settled()
    h.sent.length = 0
    h.ring.signedOut = true
    await h.pass(120, 60)
    expect(h.db.getState('ring_state')).toBe('signed_out')
    expect(h.sent.filter((m) => /sign in/.test(m.title))).toHaveLength(1)
    h.ring.signedOut = false
    await h.pass(20)
    expect(h.db.getState('ring_state')).toBe('connected')
  })
  it('polls soon after a push signal', async () => {
    const h = await settled({ config: { collection: { eventPollSeconds: 3600 } } })
    await h.pass(61)
    const id = h.ring.add(1, h.clock.now)
    h.ring.listener?.(1)
    await h.pass(2, 10)
    expect(h.db.event(id)).toBeDefined()
  })
  it('does not collect erased events again', async () => {
    const h = await settled()
    const id = h.ring.add(1, h.clock.now)
    await h.pass(3)
    const e = h.db.event(id) as EventRow
    h.db.setState('erased', JSON.stringify([{ start: e.ts - 1, end: e.ts + 1, cameraId: null }]))
    expect(h.db.erase(e.ts - 1, e.ts + 1).events).toBe(1)
    await h.pass(10)
    expect(h.db.event(id)).toBeUndefined()
  })
})

it('re-scoring part of the history never splits an incident', async () => {
  const h = await settled()
  const t = h.clock.now
  for (const m of [0, 1, 2, 3, 4]) h.ring.add(2, t + m * 60_000)
  await h.pass(20)
  const shape = () => h.db.all('SELECT id, start_ts, end_ts, event_count FROM incidents ORDER BY start_ts, id')
  const before = shape()
  // The window starts 32 minutes earlier than asked, which here is the middle of the incident.
  h.agent.engine.refresh(t + 34 * 60_000 + 30_000)
  h.agent.engine.refresh(t - 60_000, t + 90_000)
  expect(shape()).toEqual(before)
})

it('re-scoring week by week gives the same result as all at once', async () => {
  const h = await settled()
  const all = () => [h.db.all('SELECT id, score, score_json, incident_id, duplicate_of FROM events ORDER BY id'), h.db.all('SELECT * FROM incidents ORDER BY id')]
  h.agent.engine.invalidate()
  h.agent.engine.refresh(0)
  const once = all()
  h.agent.engine.refreshAll()
  expect(all()).toEqual(once)
})

it('scores events dated slightly ahead of this computer’s clock', async () => {
  const h = await settled()
  h.ring.now = () => h.clock.now + 5 * 60_000
  const id = h.ring.add(2, h.clock.now + 4 * 60_000)
  await h.pass(3)
  expect(h.db.event(id)?.score).toBeGreaterThan(0)
})

describe('alerts', () => {
  const visit = (h: Awaited<ReturnType<typeof settled>>) => [0, 80, 160, 240, 330].map((s) => h.ring.add(s === 160 ? 1 : 2, h.clock.now + s * 1000))
  it('sends one text-only alert for a prolonged night visit, and none for daily life', async () => {
    const h = await settled()
    expect(h.sent.filter((m) => m.key.startsWith('event:'))).toEqual([])
    visit(h)
    await h.pass(20)
    const alerts = h.sent.filter((m) => m.key.startsWith('event:'))
    expect(alerts).toHaveLength(1)
    expect(alerts[0]?.body).toMatch(/Score \d+ of 100/)
    expect(`${alerts[0]?.title} ${alerts[0]?.body}`).not.toMatch(/intruder|suspicious|burglar/i)
    h.ring.add(2, at('2026-12-21T13:33'))
    h.clock.now = at('2026-12-21T13:34')
    await h.pass(5)
    expect(h.sent.filter((m) => m.key.startsWith('event:'))).toHaveLength(1)
  })
  it('holds similar alerts during the cooldown and records why', async () => {
    const h = await settled()
    visit(h)
    await h.pass(10)
    visit(h)
    await h.pass(10)
    expect(h.sent.filter((m) => m.key.startsWith('event:'))).toHaveLength(1)
    expect(h.db.get<{ reason: string }>("SELECT reason FROM notifications WHERE status = 'held' AND key LIKE 'event:%'")?.reason).toBe('cooldown')
  })
  it('retries when a message could not be delivered', async () => {
    const h = await settled()
    h.channel.fail = true
    visit(h)
    await h.pass(10)
    h.channel.fail = false
    h.ring.add(2, h.clock.now)
    await h.pass(10)
    expect(h.sent.filter((m) => m.key.startsWith('event:'))).toHaveLength(1)
  })
  it('reports a camera outage once, after the grace period', async () => {
    const h = await settled()
    h.ring.offline.add(2)
    await h.pass(20)
    expect(h.sent.filter((m) => m.key === 'outage:2')).toHaveLength(0)
    await h.pass(180, 60)
    expect(h.sent.filter((m) => m.key === 'outage:2')).toHaveLength(1)
    h.ring.offline.clear()
    await h.pass(20)
    expect(h.db.get<OutageRow>('SELECT * FROM outages')?.end_ts).not.toBeNull()
  })
})

describe('night alerts', () => {
  const night = { enabled: true, to: ['+440000000001'], cameras: ['Carport', 'Front Step'] }
  const start = (over: object = {}) => settled({ config: { notifications: { night: { ...night, ...over } } } })

  it('sends one message per visit, however many cameras see it', async () => {
    const h = await start()
    for (const [cam, s] of [[2, 0], [1, 60], [2, 400], [2, 900]] as const) h.ring.add(cam, h.clock.now + s * 1000)
    await h.pass(20)
    expect(h.texts).toEqual([{ to: '+440000000001', text: "🤖🚨 𝗛𝗼𝗺𝗲 𝗔𝗹𝗲𝗿𝘁: Person on the Carport camera at 03:02. This is an automatic message, based on Ring's person tag. Check the recording in the Ring app." }])
    h.ring.add(1, h.clock.now + 10 * 60_000)
    await h.pass(15)
    expect(h.texts).toHaveLength(2)
    expect(h.texts[1]?.text).toContain('Front Step camera')
  })
  it('ignores plain motion, vehicles, other cameras and the daytime', async () => {
    const h = await start()
    h.ring.add(2, h.clock.now, null)
    h.ring.add(2, h.clock.now, 'vehicle')
    h.ring.add(3, h.clock.now)
    await h.pass(10)
    h.clock.now = at('2026-12-21T06:00')
    h.ring.add(2, h.clock.now)
    await h.pass(10)
    expect(h.texts).toEqual([])
  })
  it('is off by default, and never carries other notifications', async () => {
    const off = await start({ enabled: false })
    off.ring.add(2, off.clock.now)
    await off.pass(10)
    expect(off.texts).toEqual([])
    const on = await start()
    on.ring.offline.add(2)
    await on.pass(200, 60)
    expect(on.sent.some((m) => m.key === 'outage:2')).toBe(true)
    expect(on.texts).toEqual([])
  })
  it('tries again after a failure, but not once it is old news', async () => {
    const h = await start()
    h.channel.fail = true
    h.ring.add(2, h.clock.now)
    await h.pass(6)
    h.channel.fail = false
    await h.pass(6)
    expect(h.texts).toHaveLength(1)
    h.ring.add(2, h.clock.now + 20 * 60_000)
    h.clock.now += 60 * 60_000
    await h.pass(10)
    expect(h.texts).toHaveLength(1)
  })
  it('also sends to Pushover when chosen, as urgent, and one failing route does not stop the other', async () => {
    const h = await start({ pushover: true })
    h.ring.add(2, h.clock.now)
    await h.pass(6)
    expect(h.texts).toHaveLength(1)
    expect(h.sent.filter((m) => m.key.startsWith('night:'))).toEqual([expect.objectContaining({ urgent: true, title: '🤖🚨 𝗛𝗼𝗺𝗲 𝗔𝗹𝗲𝗿𝘁: Person on the Carport camera at 03:02' })])
    const only = await start({ pushover: true, to: [] })
    only.ring.add(2, only.clock.now)
    await only.pass(6)
    expect([only.texts.length, only.sent.filter((m) => m.key.startsWith('night:')).length]).toEqual([0, 1])
    const half = await start({ pushover: true })
    half.sent.push = () => { throw new Error('unreachable') }
    half.ring.add(2, half.clock.now)
    await half.pass(6)
    expect(half.texts).toHaveLength(1)
  })
  it('sends a test only when asked, and keeps phone numbers out of the log', async () => {
    const h = await start({ enabled: false })
    h.db.setState('night_test', 1)
    await h.pass(2)
    expect(h.texts.map((t) => t.text)).toEqual(['🤖🚨 𝗛𝗼𝗺𝗲 𝗔𝗹𝗲𝗿𝘁: This is a test. Nothing has happened. This is an automatic message.'])
    expect(JSON.stringify([h.db.all('SELECT * FROM notifications'), h.db.all('SELECT * FROM audit')])).not.toContain('+44')
  })
})

describe('recordings and image analysis', () => {
  const provider = (raw: object): VisionProvider => ({ name: 'fake', model: 'm', local: false, target: 'fake host m', analyse: vi.fn(async () => ({ raw, inputTokens: 1, outputTokens: 1 })) })
  const seen = { category: 'person', confidence: 0.8, people_count: 1, vehicles: [], behaviours: ['touching_parked_vehicle'], description: 'A person beside a car.', uncertainty: '' }

  it('fetches nothing without permission', async () => {
    const h = await settled({ provider: provider(seen) })
    h.ring.add(2, h.clock.now)
    await h.pass(20)
    expect(h.ring.calls.filter((c) => c.startsWith('download'))).toEqual([])
  })
  it('keeps encrypted frames, uses the AI only with its own consent, and re-scores', async () => {
    const p = provider(seen)
    const h = await settled({ provider: p })
    h.db.grantConsent(RECORDINGS_SCOPE, 'ring', '', h.clock.now)
    const first = h.ring.add(2, h.clock.now)
    await h.pass(20)
    expect(h.db.imagesFor(first)).toHaveLength(2)
    expect(p.analyse).not.toHaveBeenCalled()
    h.db.grantConsent(CLOUD_AI_SCOPE, 'fake host m', '', h.clock.now)
    const second = h.ring.add(2, h.clock.now)
    await h.pass(20)
    const e = h.db.event(second) as EventRow
    expect(e).toMatchObject({ category_source: 'ai', ai_model: 'm', duration_s: 28 })
    expect(e.score).toBeGreaterThan(h.db.event(first)?.score as number)
    expect(h.db.all('SELECT type FROM patterns WHERE active = 1')).toContainEqual({ type: 'vehicle_interaction' })
    const { promises: fs } = await import('node:fs')
    expect((await fs.readdir(h.dir)).filter((n) => n.endsWith('.mp4'))).toEqual([])
  })
  it.each(['animal', 'vehicle', 'environmental', 'unknown'])('never lets image analysis turn a person into "%s"', async (category) => {
    const h = await settled({ provider: { ...provider({ ...seen, category, confidence: 0.9, people_count: 0, behaviours: [] }), local: true } })
    h.db.grantConsent(RECORDINGS_SCOPE, 'ring', '', h.clock.now)
    const id = h.ring.add(2, h.clock.now)
    const twin = await settled()
    const plain = twin.ring.add(2, twin.clock.now)
    await h.pass(20)
    await twin.pass(20)
    const e = h.db.event(id) as EventRow
    expect(e).toMatchObject({ category: 'person', category_source: 'ring', ai_model: 'm' })
    expect(e.score).toBeGreaterThanOrEqual(twin.db.event(plain)?.score as number)
  })
  it('never fetches from indoor cameras by default', async () => {
    const h = await settled({ config: { media: { minScore: 0 } } })
    h.db.grantConsent(RECORDINGS_SCOPE, 'ring', '', h.clock.now)
    const kitchen = h.ring.add(3, h.clock.now)
    const drive = h.ring.add(2, h.clock.now)
    await h.pass(30)
    expect([h.db.imagesFor(kitchen).length, h.db.imagesFor(drive).length]).toEqual([0, 2])
  })
})

describe('reports', () => {
  it('writes the daily report at 07:00 once, with every required part', async () => {
    const h = await settled()
    h.agent['d'].db.setState('installed_at', NIGHT)
    h.ring.add(2, h.clock.now)
    h.clock.now = at('2026-12-21T06:50')
    await h.pass(9)
    expect(h.db.all('SELECT id FROM reports')).toEqual([])
    await h.pass(30)
    expect(h.db.all<{ id: string }>('SELECT id FROM reports ORDER BY id').map((r) => r.id)).toEqual(['daily-2026-12-21', 'weekly-2026-12-20'])
    const r = h.db.report<Report>('daily-2026-12-21') as Report
    expect(r.period).toBe('Sun 20 Dec 07:00 to Mon 21 Dec 07:00')
    expect(r.sections.map((s) => s.heading)).toEqual(['Overnight activity', 'Unusual events', 'Patterns', 'Compared with normal', 'Camera health', 'Needs your review', 'Confidence and limitations'])
    expect(toMarkdown(r)).toMatch(/Carport/)
    expect(h.sent.filter((m) => m.key.startsWith('report:daily'))).toHaveLength(1)
  })
  it('catches up after the Mac was asleep at 07:00', async () => {
    const h = await settled()
    h.db.setState('installed_at', NIGHT)
    h.clock.now = at('2026-12-21T09:40')
    await h.pass(5)
    expect(h.db.report<Report>('daily-2026-12-21')?.period).toMatch(/to Mon 21 Dec 07:00$/)
  })
  it('makes monthly reports for the calendar month', async () => {
    const h = await settled()
    const r = h.agent.reporter.build('monthly')
    expect([r.id, r.period]).toEqual(['monthly-2026-11-30', 'November 2026'])
  })
})

describe('dashboard', () => {
  let close: (() => void) | undefined
  afterEach(() => close?.())
  const open = async () => {
    const h = await settled()
    const auth = new DashboardAuth(Buffer.alloc(32, 1), h.now)
    const server = await new Dashboard({ db: h.db, engine: h.agent.engine, config: h.config, auth, now: h.now }).listen(0)
    close = () => server.close()
    const port = (server.address() as AddressInfo).port
    const call = (path: string, o: { headers?: Record<string, string>; method?: string; body?: unknown } = {}) =>
      new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
        const r = request({ host: '127.0.0.1', port, path, method: o.method ?? 'GET', headers: { host: `127.0.0.1:${port}`, ...o.headers } }, (res) => {
          let body = ''
          res.on('data', (c) => (body += c)).on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
        })
        r.on('error', reject)
        r.end(o.body ? JSON.stringify(o.body) : undefined)
      })
    const login = async () => String(((await call(`/login?code=${auth.loginCode()}`)).headers['set-cookie'] as string[])[0]).split(';')[0] as string
    return { ...h, auth, call, login, port }
  }

  it('needs a session, from a link that works once and expires', async () => {
    const d = await open()
    expect((await d.call('/api/night')).status).toBe(401)
    expect((await d.call('/api/night', { headers: { cookie: 'ring_agent_session=9999999999999.x.y' } })).status).toBe(401)
    const code = d.auth.loginCode()
    const first = await d.call(`/login?code=${code}`)
    expect(first.status).toBe(303)
    expect(String(first.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Strict/)
    expect((await d.call(`/login?code=${code}`)).status).toBe(403)
    const late = d.auth.loginCode()
    d.clock.now += 3 * 60_000
    expect((await d.call(`/login?code=${late}`)).status).toBe(403)
    // A login code is not a session.
    expect((await d.call('/api/night', { headers: { cookie: `ring_agent_session=${d.auth.loginCode()}` } })).status).toBe(401)
  })
  it('refuses other host names, cross-site posts and file access', async () => {
    const d = await open()
    const cookie = await d.login()
    expect((await d.call('/api/night', { headers: { cookie, host: `evil.example:${d.port}` } })).status).toBe(421)
    // The page only reads: nothing can be changed through it, not even from its own address.
    const post = await d.call('/api/night', { method: 'POST', headers: { cookie, origin: `http://127.0.0.1:${d.port}`, 'content-type': 'application/json' }, body: {} })
    expect(post.status).toBe(405)
    expect((await d.call('/../package.json', { headers: { cookie } })).status).toBe(404)
    expect((await d.call('/')).headers['content-security-policy']).toMatch(/default-src 'none'/)
  })
  it('serves the page, the summary and the pictures, and nothing else', async () => {
    const d = await open()
    const cookie = await d.login()
    for (const f of ['', ...readdirSync('assets/dashboard').filter((x) => x !== 'index.html')]) expect((await d.call(`/${f}`)).status).toBe(200)
    // Text from Ring must never be parsed as HTML.
    expect(readFileSync('assets/dashboard/app.js', 'utf8')).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/)
    const id = d.db.get<{ id: string }>('SELECT id FROM events LIMIT 1')?.id as string
    d.db.addImage(id, 0, MOCK_JPEG, d.clock.now)
    const image = Number(d.db.imagesFor(id)[0]?.id)
    expect((await d.call('/api/night', { headers: { cookie } })).status).toBe(200)
    expect((await d.call(`/api/image/${image}`, { headers: { cookie } })).headers['content-type']).toBe('image/jpeg')
    expect((await d.call(`/api/image/${image}`)).status).toBe(401)
    expect((await d.call('/api/image/999999', { headers: { cookie } })).status).toBe(404)
    for (const p of ['settings', 'timeline', 'reports', 'bench']) expect((await d.call(`/api/${p}`, { headers: { cookie } })).status).toBe(404)
  })
  it('listens on this computer only', async () => {
    const d = await open()
    expect(d.port).toBeGreaterThan(0)
    // The same port is still free on other interfaces, so the server is not bound to them.
    await new Promise<void>((resolve, reject) => {
      const s = createServer().once('error', reject)
      s.listen(d.port, '::1', () => s.close(() => resolve()))
    })
  })
})

it('cleans up once a day and makes a backup', async () => {
  const h = await settled()
  const { promises: fs } = await import('node:fs')
  expect(await fs.readdir(`${h.dir}/backups`)).toHaveLength(1)
  await h.pass(120, 60)
  expect(await fs.readdir(`${h.dir}/backups`)).toHaveLength(1)
  expect(h.db.verifyAudit().ok).toBe(true)
})
