import { mkdtempSync, readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DAY_MS } from '../../src/agent/db.js'
import { compare, nightSpans, nightSummary } from '../../src/agent/night.js'
import { ONLINE_SCOPE, OnlineCopy, forOnline } from '../../src/agent/online.js'
import { createOnline } from '../../src/online/server.js'
import { agentHarness, at } from '../helpers/agent.js'

const MIN = 60_000
type H = ReturnType<typeof agentHarness>

/** A home whose checks are written by the test: every 15 minutes, except where `skip` says otherwise. */
async function home(now: string, skip: (camera: number, ts: number) => boolean = () => false, url?: string) {
  const h = agentHarness(at(now), { days: 30, ...(url ? { config: { online: { url } } } : {}) })
  await h.pass(12)
  h.db.run('DELETE FROM health')
  h.db.run('DELETE FROM outages')
  for (let ts = at(now) - 2 * DAY_MS; ts <= h.clock.now; ts += 15 * MIN) for (const c of [1, 2, 3]) if (!skip(c, ts)) h.db.run('INSERT INTO health VALUES (?, ?, 1, 80, -50, ?, ?)', c, ts, 'ok', '[]')
  const outage = (camera: number, from: string, to: string | null) => h.db.run('INSERT INTO outages (camera_id, start_ts, end_ts) VALUES (?, ?, ?)', camera, at(from), to && at(to))
  return { ...h, outage, view: () => summary(h) }
}
const summary = (h: H) => { h.agent.engine.invalidate(); return nightSummary(h.db, h.agent.engine, h.config.value, h.clock.now) }
const row = (s: ReturnType<typeof summary>, camera: string) => s.timeline.cameras.find((c) => c.camera === camera)?.spans ?? []
const between = (a: string, b: string) => (_: number, ts: number) => ts > at(a) && ts < at(b)
const NOW = '2026-12-21T07:00'

describe('when the cameras were known to be working', () => {
  it('never turns an unconfirmed stretch into a confirmed one', () => {
    const span = (state: 'confirmed' | 'outage' | 'inferred' | 'uncertain', from: number, to: number) => ({ start: from * MIN, end: to * MIN, state })
    expect(nightSpans([span('confirmed', 0, 60), span('inferred', 60, 70), span('confirmed', 70, 100), span('uncertain', 100, 105), span('confirmed', 105, 120)]).map((s) => s.state))
      .toEqual(['confirmed', 'inferred', 'confirmed', 'unknown', 'confirmed'])
    // The short edges of an outage belong to it. Longer ones stay unconfirmed.
    expect(nightSpans([span('confirmed', 0, 60), span('inferred', 60, 72), span('outage', 72, 90), span('uncertain', 90, 100), span('outage', 100, 130), span('inferred', 130, 150)]))
      .toEqual([{ start: 0, end: 60 * MIN, state: 'confirmed' }, { start: 60 * MIN, end: 130 * MIN, state: 'outage' }, { start: 130 * MIN, end: 150 * MIN, state: 'inferred' }])
  })
  it('says nothing is missing only when checks cover the night', async () => {
    const s = (await home(NOW)).view()
    expect(s.timeline.cameras).toHaveLength(3)
    for (const c of s.timeline.cameras) expect(c.spans).toEqual([{ from: 0, to: 1, state: 'confirmed', text: '22:00 to 06:00' }])
    expect(s.timeline).toMatchObject({ incomplete: [], notice: null })
    expect(s.comparison.nights.at(-1)).toMatchObject({ complete: true, confirmed: true })
  })
  it('marks the time when the Mac slept, although the comparison still counts the night', async () => {
    const s = (await home(NOW, between('2026-12-21T01:00', '2026-12-21T04:00'))).view()
    expect(row(s, 'Carport')).toEqual([
      { from: 0, to: 0.375, state: 'confirmed', text: '22:00 to 01:00' },
      { from: 0.375, to: 0.75, state: 'inferred', text: '01:00 to 04:00' },
      { from: 0.75, to: 1, state: 'confirmed', text: '04:00 to 06:00' },
    ])
    expect(s.timeline.incomplete.map((c) => c.why)).toEqual(['unknown', 'unknown', 'unknown'])
    expect(s.timeline.notice).toMatch(/^No check confirms that any camera was working for up to about 3 hours/)
    expect(s.comparison.nights.at(-1)).toMatchObject({ complete: true, confirmed: false })
    // The rules that the 7am message uses are as they were.
    expect(s.missed).toEqual([])
  })
  it('keeps downtime, unchecked time and time without any evidence apart, for each camera', async () => {
    const h = await home(NOW, (c, ts) => (c === 1 && between('2026-12-21T02:00', '2026-12-21T04:00')(c, ts)) || c === 3)
    h.db.run('DELETE FROM events WHERE camera_id = 3')
    h.outage(2, '2026-12-21T03:00', '2026-12-21T04:30')
    const s = h.view()
    expect(row(s, 'Front Step').map((x) => x.state)).toEqual(['confirmed', 'inferred', 'confirmed'])
    expect(row(s, 'Carport').map((x) => x.state)).toEqual(['confirmed', 'outage', 'confirmed'])
    expect(row(s, 'Kitchen')).toEqual([{ from: 0, to: 1, state: 'unknown', text: '22:00 to 06:00' }])
    expect(s.timeline.incomplete).toEqual([{ camera: 'Carport', why: 'outage' }, { camera: 'Front Step', why: 'unknown' }, { camera: 'Kitchen', why: 'unknown' }])
    expect(s.timeline.notice).toMatch(/Front Step or Kitchen was working for up to about 8 hours/)
  })
  it('mentions a camera only from 5% of the night', async () => {
    const h = await home(NOW)
    h.outage(2, '2026-12-21T03:00', '2026-12-21T03:23')
    expect(h.view().timeline.incomplete).toEqual([])
    h.db.run('DELETE FROM outages')
    h.outage(2, '2026-12-21T03:00', '2026-12-21T03:25')
    expect(h.view().timeline.incomplete).toEqual([{ camera: 'Carport', why: 'outage' }])
  })
  it.each([['2027-03-28', 7], ['2026-10-25', 9]])('fills the whole night and orders events when the clocks change on %s', async (date, hours) => {
    const h = await home(`${date}T07:00`)
    const start = at(`${date}T06:00`) - hours * 60 * MIN
    // On the long night, 01:30 happens twice.
    for (const t of [3.5, 4.5]) h.ring.add(2, start + t * 60 * MIN)
    await h.pass(12)
    const s = h.view()
    expect(s.events.map((e) => e.at)).toEqual([3.5, 4.5].map((t) => Math.round((t / hours) * 1e5) / 1e5))
    if (hours === 9) expect(s.events.map((e) => e.time)).toEqual(['01:30', '01:30'])
    for (const { spans } of s.timeline.cameras) {
      expect([spans[0]?.from, spans.at(-1)?.to]).toEqual([0, 1])
      spans.slice(1).forEach((x, i) => expect(x.from).toBe(spans[i]?.to))
    }
    expect(s.timeline.ticks[0]).toEqual({ at: 0, label: '22:00' })
    expect(s.timeline.ticks.at(-1)).toEqual({ at: 1, label: '06:00' })
  })
  it('says when a check is too old to show how a camera is now', async () => {
    const s = (await home(NOW, (c, ts) => c === 2 && ts > at('2026-12-21T04:30'))).view()
    expect(s.health.cameras.map((c) => [c.name, c.old ?? false])).toEqual([['Carport', true], ['Front Step', false], ['Kitchen', false]])
  })
})

describe('dates and verdicts', () => {
  it('never calls nothing more than usual', () => {
    for (const earlier of [[0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 9], [2, 3, 4, 5, 6, 7, 8]]) {
      expect(compare('All cameras', 0, earlier).verdict).toBe(Math.min(...earlier) === 0 ? 'usual' : 'fewer')
      for (let n = 0; n < 12; n++) {
        const r = compare('All cameras', n, earlier)
        expect(r.verdict === 'more').toBe(n > (r.usual?.hi ?? Infinity))
      }
    }
  })
  it('names each night with the right days of the week, also across a month and a year', async () => {
    for (const [now, title] of [['2026-12-23T07:00', 'Tuesday 22 December to Wednesday 23 December'], ['2026-12-01T07:00', 'Monday 30 November to Tuesday 1 December'], ['2027-01-01T07:00', 'Thursday 31 December to Friday 1 January']] as const) expect((await home(now)).view().title).toBe(title)
  })
})

describe('the online copy and the new data', () => {
  let close: (() => void) | undefined
  afterEach(() => { close?.(); vi.unstubAllGlobals() })
  const real = globalThis.fetch

  async function sync() {
    const h = await home(NOW, between('2026-12-21T01:00', '2026-12-21T04:00'), 'https://summary.example')
    h.db.grantConsent(ONLINE_SCOPE, 'https://summary.example', 'test')
    const dir = mkdtempSync(path.join(os.tmpdir(), 'online-test-'))
    const [VIEW, SYNC] = ['v'.repeat(43), 's'.repeat(43)]
    const server = createOnline({ dir, viewKey: VIEW, syncKey: SYNC, now: h.now }).listen(0, '127.0.0.1')
    await new Promise((r) => server.once('listening', r))
    close = () => { server.close(); server.closeAllConnections() }
    const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    vi.stubGlobal('fetch', (u: URL, init: RequestInit) => real(local + u.pathname, init))
    const copy = new OnlineCopy({ db: h.db, engine: h.agent.engine, config: () => h.config.value, key: async () => SYNC, now: h.now })
    const put = (date: string, report: unknown) => real(`${local}/sync/${date}`, { method: 'PUT', headers: { authorization: `Bearer ${SYNC}` }, body: JSON.stringify(report) })
    const night = async (date = '') => {
      const cookie = (await real(`${local}/open`, { method: 'POST', body: VIEW })).headers.get('set-cookie')?.split(';')[0] as string
      return (await (await real(`${local}/api/night${date && `?date=${date}`}`, { headers: { cookie } })).json()) as { timeline?: unknown; history: Array<{ date: string; incomplete?: boolean }> }
    }
    return { h, dir, copy, put, night }
  }
  it('sends when the cameras were checked, so that the online page says the same as the Mac', async () => {
    const { h, dir, copy } = await sync()
    // The checks were written straight to the database, behind the engine's short cache.
    h.agent.engine.invalidate()
    await copy.run()
    const text = readFileSync(path.join(dir, '2026-12-21', 'report.json'), 'utf8')
    // Both times on the page come from the same moment, so the warning and the heading cannot disagree.
    const sent = JSON.parse(text) as ReturnType<typeof summary> & { checked: string; checkedAt: number }
    expect(sent.checked).toBe(h.agent.engine.clock.dateTime(sent.checkedAt))
    const s = summary(h)
    expect(sent.timeline).toEqual(s.timeline)
    expect(sent.timeline.incomplete).toHaveLength(3)
    expect(sent.comparison).toEqual(s.comparison)
    expect(text).not.toContain('collectedAt')
    expect(Object.keys(s).filter((k) => !(k in forOnline(s)))).toEqual(['collectedAt'])
  })
  it('lets the history say which nights were incomplete, and leaves it open for older reports', async () => {
    const { h, copy, put, night } = await sync()
    await copy.run()
    const s = summary(h)
    const old = Object.fromEntries(Object.entries({ ...s, date: '2026-12-20' }).filter(([k]) => k !== 'timeline'))
    await put('2026-12-20', old)
    await put('2026-12-19', { ...s, date: '2026-12-19' })
    await put('2026-12-18', { ...s, date: '2026-12-18', timeline: { ...s.timeline, incomplete: [] } })
    expect((await night()).history.map((n) => [n.date, n.incomplete])).toEqual([['2026-12-21', true], ['2026-12-20', undefined], ['2026-12-19', true], ['2026-12-18', false]])
    expect((await night('2026-12-20')).timeline).toBeUndefined()
  })
})
