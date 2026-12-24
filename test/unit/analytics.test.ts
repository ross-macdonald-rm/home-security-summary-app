import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { Analytics } from '../../src/agent/analytics.js'
import { Benchmark, detectorAnswers, ringAnswer, tally } from '../../src/agent/bench.js'
import { Clock } from '../../src/agent/clock.js'
import { Coverage } from '../../src/agent/coverage.js'
import { AgentDb, DAY_MS, MIGRATIONS, type EventRow } from '../../src/agent/db.js'
import { findingStatus } from '../../src/agent/patterns.js'
import { mannWhitney, ratioInterval, trend, wilson } from '../../src/agent/stats.js'
import { bandOf, Validation } from '../../src/agent/validation.js'
import { direction, selectFrames, trackObjects, type Box, type Frame } from '../../src/agent/vision/track.js'
import { maskFilter, summarise, type VisionOptions } from '../../src/agent/vision/worker.js'
import { at, cipher, memoryDb, ZONE } from '../helpers/agent.js'

const HOUR = 3_600_000
const clock = new Clock(ZONE)
const CAMS = [{ id: 1, name: 'Door' }, { id: 2, name: 'Drive' }]
let n = 0
function event(db: AgentDb, camera: number, ts: number, o: { category?: string; score?: number; kind?: string } = {}): string {
  const id = String(9_000_000 + n++)
  const t = clock.local(ts)
  db.run(
    `INSERT INTO events (id, camera_id, camera_name, location_id, ts, kind, category, category_source, confidence, score, local_day, local_hour, recording_status, first_seen_at)
     VALUES (?, ?, ?, 'home', ?, ?, ?, 'ring', 0.8, ?, ?, ?, 'ready', ?)`,
    id, camera, CAMS[camera - 1]?.name ?? '?', ts, o.kind ?? 'motion', o.category ?? 'person', o.score ?? 5, t.day, t.hour, ts,
  )
  return id
}
const analytics = (db: AgentDb, now: number, cams = CAMS) => new Analytics(db, clock, new Coverage(db, now, 600), cams, { startHour: 23, endHour: 5 })
const all = { cameraId: null, group: null, part: 'all', compare: 'previous' } as const

describe('statistics', () => {
  it('gives sensible intervals for small samples', () => {
    expect(wilson(0, 5)?.lo).toBe(0)
    expect(wilson(0, 5)?.hi).toBeCloseTo(0.434, 2)
    expect(wilson(0, 0)).toBeNull()
    const r = ratioInterval([10, 12, 11, 9, 10, 12, 11], [10, 11, 9, 12, 10, 11, 10])
    expect(r?.lo).toBeLessThan(1)
    expect(r?.hi).toBeGreaterThan(1)
    expect(ratioInterval([5], [5, 5])).toBeNull()
  })
  it('finds real shifts and trends, and not noise', () => {
    expect(mannWhitney([20, 22, 21, 23, 24, 20, 25], [10, 12, 11, 9, 10, 13, 12])?.p).toBeLessThan(0.01)
    expect(mannWhitney([10, 12, 11, 9, 13, 10, 12], [11, 10, 12, 13, 9, 11, 10])?.p).toBeGreaterThan(0.3)
    expect(trend(Array.from({ length: 20 }, (_, i) => i + (i % 3)))?.p).toBeLessThan(0.001)
    expect(trend([5, 7, 4, 6, 5, 7, 4, 6, 5, 7, 4, 6, 5, 7])?.p).toBeGreaterThan(0.3)
  })
})

describe('coverage', () => {
  const now = at('2026-12-21T12:00')
  it('takes an online check on each side as a sign that a quiet camera kept working', () => {
    const db = memoryDb()
    const check = (t: number) => db.run('INSERT INTO health (camera_id, ts, online, state, reasons) VALUES (1, ?, 1, ?, ?)', t, 'ok', '[]')
    check(now - 14 * HOUR)
    expect(new Coverage(db, now, 600).stateAt(1, now - 8 * HOUR)).toBe('uncertain')
    check(now - HOUR)
    expect(new Coverage(db, now, 600).stateAt(1, now - 8 * HOUR)).toBe('inferred')
  })
  it('separates confirmed, inferred, offline and unknown time', () => {
    const db = memoryDb()
    event(db, 1, now - 100 * HOUR)
    event(db, 1, now - 90 * HOUR)
    event(db, 1, now - 40 * HOUR)
    for (let t = now - 5 * HOUR; t <= now; t += 600_000) db.run('INSERT INTO health (camera_id, ts, online, state, reasons) VALUES (1, ?, 1, ?, ?)', t, 'ok', '[]')
    db.run('INSERT INTO outages (camera_id, start_ts, end_ts) VALUES (1, ?, ?)', now - 3 * HOUR, now - 2 * HOUR)
    const c = new Coverage(db, now, 600)
    expect(c.stateAt(1, now - 95 * HOUR)).toBe('inferred')
    // Fifty hours between events say nothing about whether the camera worked.
    expect(c.stateAt(1, now - 60 * HOUR)).toBe('uncertain')
    expect(c.stateAt(1, now - HOUR)).toBe('confirmed')
    expect(c.stateAt(1, now - 2.5 * HOUR)).toBe('outage')
    const s = c.shares(1, now - 100 * HOUR, now)
    expect(s.confirmed + s.inferred + s.outage + s.uncertain).toBeCloseTo(1, 6)
    expect(s.outage * s.hours).toBeCloseTo(1, 3)
  })
})

describe('comparative analytics', () => {
  /** Two events an hour on one camera, by real hours. */
  const steady = (db: AgentDb, from: number, to: number, camera = 1) => {
    for (let t = from; t < to; t += HOUR) for (const m of [5, 35]) event(db, camera, t + m * 60_000)
  }
  it('counts a 25-hour and a 23-hour day correctly', () => {
    const autumn = memoryDb()
    steady(autumn, at('2026-10-20T00:00'), at('2026-10-28T00:00'))
    const a = analytics(autumn, at('2026-10-28T00:00'), [CAMS[0] as (typeof CAMS)[0]])
    const day = clock.local(at('2026-10-25T12:00')).day
    const [row] = a.series({ ...all, from: day, to: day })
    expect(row?.n).toBe(50)
    expect(row?.coverage).toBeCloseTo(1, 1)
    // The hour that happens twice has twice the events and twice the time, so its rate does not change.
    const sunday = a.week({ ...all, from: day - 6, to: day })[6]
    expect(sunday?.[1]?.n).toBe(4)
    expect(sunday?.[1]?.rate).toBeCloseTo(2, 1)

    const spring = memoryDb()
    steady(spring, at('2027-03-24T00:00'), at('2027-03-30T00:00'))
    const s = analytics(spring, at('2027-03-30T00:00'), [CAMS[0] as (typeof CAMS)[0]])
    const d = clock.local(at('2027-03-28T12:00')).day
    expect(s.series({ ...all, from: d, to: d })[0]?.n).toBe(46)
    // 01:00 does not exist on that day: no data, not zero.
    expect(s.week({ ...all, from: d, to: d })[6]?.[1]?.rate).toBeNull()
  })
  it('keeps the two 01:00 hours apart in the past-day view', () => {
    const db = memoryDb()
    const first = at('2026-10-25T00:30') + HOUR
    event(db, 1, first)
    event(db, 1, first + HOUR)
    event(db, 1, first + HOUR + 60_000)
    const hours = analytics(db, at('2026-10-25T06:30')).hourly({ cameraId: null, group: null }).filter((h) => h.hour === 1)
    expect(hours.map((h) => h.n)).toEqual([1, 2])
  })
  it('does not call missing data a fall, and says when it cannot tell', () => {
    const db = memoryDb()
    const now = at('2026-12-21T00:00')
    steady(db, now - 21 * DAY_MS, now - 5 * DAY_MS)
    const today = clock.local(now).day
    const row = analytics(db, now).comparisons({ ...all, cameraId: 1, from: today - 5, to: today - 1 })[0]
    expect(row?.verdict).toBe('insufficient')
  })
  it('reports a clear change only when the change is clear', () => {
    const db = memoryDb()
    const now = at('2026-12-21T00:00')
    steady(db, now - 28 * DAY_MS, now)
    const today = clock.local(now).day
    const q = { ...all, cameraId: 1, from: today - 14, to: today - 1 }
    expect(analytics(db, now).comparisons(q)[0]?.verdict).toBe('unclear')
    for (let d = 1; d <= 14; d++) for (let k = 0; k < 40 + (d % 5); k++) event(db, 1, now - d * DAY_MS + k * 20 * 60_000)
    expect(analytics(db, now).comparisons(q)[0]?.verdict).toBe('higher')
  })
})

describe('score validation', () => {
  const setup = () => {
    const db = memoryDb()
    const now = at('2026-12-21T12:00')
    for (let i = 0; i < 200; i++) event(db, 1, now - i * HOUR, { score: 5 })
    for (let i = 0; i < 40; i++) event(db, 1, now - i * HOUR, { score: 30 })
    for (let i = 0; i < 20; i++) event(db, 1, now - i * HOUR, { score: 60 })
    return { db, v: new Validation(db, () => 45, () => now) }
  }
  it('draws from every band, hides the band, and never repeats a judged event', () => {
    const { db, v } = setup()
    expect(v.draw(10).count).toBe(30)
    expect(db.all('SELECT band, count(*) AS n FROM samples GROUP BY band ORDER BY band')).toEqual([{ band: 'high', n: 10 }, { band: 'low', n: 10 }, { band: 'medium', n: 10 }])
    expect(Object.keys(v.questions()[0] ?? {})).toEqual(['id', 'event'])
    const judged = v.questions().slice(0, 5)
    judged.forEach((q) => v.answer(q.id, 'meaningful'))
    v.draw(10)
    expect(v.questions().some((q) => judged.some((j) => j.event === q.event))).toBe(false)
  })
  it('weights each band by its real size and leaves scores and labels alone', () => {
    const { db, v } = setup()
    v.draw(10)
    const before = db.all('SELECT id, score, label FROM events ORDER BY id')
    for (const q of v.questions()) {
      const score = db.event(q.event)?.score ?? 0
      v.answer(q.id, score >= 45 ? 'meaningful' : score === 30 && q.id % 2 === 0 ? 'meaningful' : 'not_meaningful')
    }
    const r = v.results()
    expect(r.enough).toBe(true)
    expect(r.precision?.p).toBe(1)
    expect(r.bands.find((b) => b.band === 'low')?.size).toBe(200)
    expect(r.missed?.p).toBeLessThanOrEqual(40)
    expect(r.missed?.hi).toBeGreaterThan(r.missed?.p ?? 0)
    expect(db.all('SELECT id, score, label FROM events ORDER BY id')).toEqual(before)
  })
  it('gives no estimate from a handful of answers', () => {
    const { v } = setup()
    v.draw(3)
    v.questions().slice(0, 4).forEach((q) => v.answer(q.id, 'meaningful'))
    expect(v.results().missed).toBeNull()
  })
  it('counts events for the simulator without a gap at the edges', () => {
    const { v } = setup()
    const d = v.distribution(90)
    expect(d.events).toHaveLength(101)
    expect(d.events.reduce((a, b) => a + b, 0)).toBe(260)
    expect([bandOf(24, 45), bandOf(25, 45), bandOf(45, 45)]).toEqual(['low', 'medium', 'high'])
  })
})

describe('tracking within one recording', () => {
  const box = (x: number, o: Partial<Box> = {}): Box => ({ kind: 'person', confidence: 0.8, x, y: 0.4, w: 0.1, h: 0.3, ...o })
  const frame = (t: number, ...boxes: Box[]): Frame => ({ t, luma: 100, sharp: 50, boxes })
  it('follows two people who pass each other’s height and keeps them apart', () => {
    const frames = Array.from({ length: 8 }, (_, i) => frame(i / 3, box(0.05 + i * 0.04), box(0.85 - i * 0.03)))
    const tracks = trackObjects(frames, { high: 0.4 })
    expect(tracks).toHaveLength(2)
    expect(tracks.map(direction).sort()).toEqual(['left', 'right'])
  })
  it('lets a faint detection continue a track but never start one', () => {
    const weak = trackObjects([frame(0, box(0.1, { confidence: 0.2 })), frame(0.3, box(0.12, { confidence: 0.2 }))], { high: 0.4 })
    expect(weak).toHaveLength(0)
    const [t] = trackObjects([frame(0, box(0.1)), frame(0.3, box(0.12, { confidence: 0.2 })), frame(0.6, box(0.14))], { high: 0.4 })
    expect(t?.points).toHaveLength(3)
  })
  it('starts a new track after a long gap, and never mixes kinds', () => {
    expect(trackObjects([frame(0, box(0.1)), frame(5, box(0.1))], { high: 0.4 })).toHaveLength(2)
    expect(trackObjects([frame(0, box(0.1)), frame(0.3, box(0.1, { kind: 'vehicle' }))], { high: 0.4 })).toHaveLength(2)
  })
  it('sees someone come closer', () => {
    const frames = Array.from({ length: 6 }, (_, i) => frame(i / 2, box(0.45 - i * 0.01, { h: 0.1 + i * 0.08, w: 0.05 + i * 0.02 })))
    expect(trackObjects(frames, { high: 0.4 }).map(direction)).toEqual(['towards'])
  })
  it('chooses clear, spread-out frames, and even spacing when there is nothing', () => {
    const frames = Array.from({ length: 30 }, (_, i) => ({ ...frame(i / 3, ...(i >= 12 && i <= 20 ? [box(0.1 + i * 0.01, { confidence: i === 16 ? 0.95 : 0.6 })] : [])), sharp: i === 16 ? 100 : 40 }))
    const picked = selectFrames(frames, trackObjects(frames, { high: 0.4 }), 4)
    expect(picked).toContain(16 / 3)
    expect(picked.every((t) => t >= 4 && t <= 20 / 3)).toBe(true)
    expect(picked.every((t, i) => i === 0 || t - (picked[i - 1] as number) >= 1)).toBe(true)
    expect(selectFrames(frames.slice(0, 10), [], 4)).toHaveLength(4)
  })
  const options: VisionOptions = { fps: 3, width: 960, minConfidence: 0.4, maxRssMb: 500, timeoutSeconds: 30, modelPath: '', masks: [], zones: [] }
  const cost = { seconds: 1, peakMb: 50, detectMs: 5 }
  it('reports only what stands in a zone, and does not claim to have looked for vehicles', () => {
    const frames = Array.from({ length: 6 }, (_, i) => frame(i / 3, box(0.1), box(0.8)))
    const r = summarise(frames, cost, { ...options, zones: [{ name: 'Path', x: 0, y: 0, w: 0.5, h: 1 }] })
    expect(r.people).toBe(1)
    expect(r.tracks[0]?.zones).toEqual(['Path'])
    expect(r.vehicles).toBeNull()
    expect(JSON.stringify(r)).not.toMatch(/face|identity|plate/i)
  })
  it('ignores a single stray box, and builds mask filters from numbers only', () => {
    expect(summarise([frame(0, box(0.1)), frame(0.3), frame(0.6)], cost, options).people).toBe(0)
    expect(maskFilter([{ x: 0.1, y: 0, w: 0.25, h: 0.5 }])).toBe('drawbox=x=iw*0.1000:y=ih*0.0000:w=iw*0.2500:h=ih*0.5000:color=black:t=fill')
  })
})

describe('benchmark', () => {
  it('scores methods, and leaves out what a method did not look at', () => {
    const t = tally([{ truth: true, said: true }, { truth: true, said: false }, { truth: false, said: true }, { truth: false, said: false }, { truth: true, said: null }])
    expect(t).toMatchObject({ tp: 1, fn: 1, fp: 1, tn: 1 })
    expect(t.recall?.p).toBe(0.5)
    expect(ringAnswer({ ring_type: 'vehicle', ring_person: 0, kind: 'motion' })).toEqual({ person: false, vehicle: true })
  })
  it('does not add up overlapping people when measuring time in view', () => {
    const track = (id: number, from: number, to: number) => ({ id, kind: 'person' as const, from, to, seconds: to - from, direction: 'none' as const, moving: true, confidence: 0.9, zones: [] })
    const r = detectorAnswers({ model: 'x', frames: 30, fps: 2, dark: false, people: 2, vehicles: null, detections: { person: 9, vehicle: 0, animal: 0 }, tracks: [track(1, 0, 4), track(2, 2, 5.5)], selected: [], cost: { seconds: 1, peakMb: 50, detectMs: 5 } })
    expect(r.tracker.visible).toBe(6)
    expect(r.detector.vehicle).toBeNull()
  })
  it('keeps recordings encrypted, for a limited time, and keeps the holdout set apart', async () => {
    const db = memoryDb()
    const now = at('2026-12-21T12:00')
    const dir = path.join(mkdtempSync(path.join(os.tmpdir(), 'bench-')), 'bench')
    let time = now
    const b = new Benchmark(db, dir, cipher(), () => time)
    const [x, y] = [event(db, 1, now - HOUR), event(db, 1, now - 2 * HOUR)]
    b.add(db.event(x) as EventRow, 'explore')
    b.add(db.event(y) as EventRow, 'holdout')
    await b.store(x, Buffer.from('a private recording'), 12)
    const { readFileSync } = await import('node:fs')
    expect(readFileSync(path.join(dir, `${x}.enc`)).includes('private')).toBe(false)
    expect((await b.clip(x))?.toString()).toBe('a private recording')
    expect(await b.clip('../../etc/passwd')).toBeNull()
    b.annotate(x, { person: true, vehicle: false, light: 'day', visible: 4, brief: false, obscured: false })
    expect([b.metrics('explore').clips, b.metrics('holdout').clips]).toEqual([1, 0])
    expect(await b.purge(14)).toBe(0)
    time = Date.now() + 15 * DAY_MS
    expect(await b.purge(14)).toBe(1)
    expect(readdirSync(dir)).toEqual([])
    // The description and results outlive the video.
    expect(b.clips()).toHaveLength(2)
  })
})

describe('findings and upgrades', () => {
  it('moves from new to ongoing to resolved', () => {
    const now = at('2026-12-21T12:00')
    expect(findingStatus({ active: 1, first_seen: now - HOUR, dismissed_at: null }, now)).toBe('new')
    expect(findingStatus({ active: 1, first_seen: now - 5 * DAY_MS, dismissed_at: null }, now)).toBe('ongoing')
    expect(findingStatus({ active: 0, first_seen: now - 5 * DAY_MS, dismissed_at: null }, now)).toBe('resolved')
    expect(findingStatus({ active: 1, first_seen: now, dismissed_at: now }, now)).toBe('dismissed')
  })
  it('keeps the audit chain whole when several processes write at once', async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'audit-')), 'agent.db')
    const db = new AgentDb(file, cipher())
    const code = `import { AgentDb } from ${JSON.stringify(path.resolve('dist/src/agent/db.js'))}; const d = new AgentDb(process.argv[1], {}); for (let i = 0; i < 150; i++) d.audit('agent', 'test', String(i)); d.close()`
    const run = () => new Promise<number | null>((r) => spawn(process.execPath, ['--input-type=module', '-e', code, file]).once('close', r))
    expect(await Promise.all([run(), run(), run()])).toEqual([0, 0, 0])
    expect(db.verifyAudit()).toEqual({ ok: true, entries: 450 })
    db.close()
  })
  it('upgrades a version 1 database, keeping its data and a copy', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'upgrade-'))
    const file = path.join(dir, 'agent.db')
    const old = new DatabaseSync(file)
    old.exec(MIGRATIONS[0] as string)
    old.exec("PRAGMA user_version = 1; INSERT INTO patterns VALUES ('k', 'surge', 'info', 't', 'd', '[]', 1, 2, 1)")
    old.close()
    const db = new AgentDb(file, cipher())
    expect(db.get('SELECT key, facts, dismissed_at FROM patterns')).toEqual({ key: 'k', facts: '{}', dismissed_at: null })
    db.close()
    expect(readdirSync(path.join(dir, 'backups'))).toEqual(['before-upgrade-from-v1.db'])
  })
})
