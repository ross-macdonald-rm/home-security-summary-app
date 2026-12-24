import { describe, expect, it } from 'vitest'
import { Baseline, type BaselineEvent } from '../../src/agent/baseline.js'
import { classifyFromRing, inferRole } from '../../src/agent/classify.js'
import { Clock, isOvernight, nightOf } from '../../src/agent/clock.js'
import { AgentConfigSchema } from '../../src/agent/config.js'
import { buildIncidents, findDuplicates, type EventLite } from '../../src/agent/incidents.js'
import { inQuietHours } from '../../src/agent/notify.js'
import { detectPatterns, type PatternInput } from '../../src/agent/patterns.js'
import { scoreEvent, type ScoringInput } from '../../src/agent/score.js'
import { periodFor } from '../../src/agent/reports.js'
import { at, CAMS, ZONE } from '../helpers/agent.js'

const clock = new Clock(ZONE)
const DAY = 86_400_000
const NOW = at('2026-12-21T12:00')
const night = { startHour: 22, endHour: 6 }

describe('classification from Ring metadata', () => {
  const c = (kind: string, ringType: string | null, ringPerson: boolean | null = null) => classifyFromRing({ kind, ringType, ringPerson }).category
  it('maps tags and stays honest about missing ones', () => {
    expect([c('motion', 'human', true), c('motion', 'vehicle'), c('motion', 'animal'), c('motion', 'package_delivery'), c('ding', null), c('on_demand', null)]).toEqual(['person', 'vehicle', 'animal', 'delivery', 'person', 'routine_household'])
    expect(c('motion', 'other_motion')).toBe('unknown')
    expect(classifyFromRing({ kind: 'motion', ringType: null, ringPerson: null }).confidence).toBeLessThan(0.4)
  })
  it('recognises an indoor camera that looks out at the street', () => {
    const study = { name: 'Study', kind: 'stickup_cam_mini_v3', isDoorbell: false }
    expect(inferRole(study, { total: 400, vehicles: 280 })).toBe('window')
    expect(inferRole(study, { total: 400, vehicles: 3 })).toBe('indoor')
    expect(inferRole({ name: 'Carport', kind: 'cocoa_camera', isDoorbell: false }, { total: 0, vehicles: 0 })).toBe('outdoor')
  })
})

describe('local time', () => {
  it('assigns the small hours to the night before, also across clock changes', () => {
    const t = (s: string) => clock.local(at(s))
    expect(nightOf(t('2026-12-21T03:00'), night)).toBe(nightOf(t('2026-12-20T23:00'), night))
    expect(t('2026-07-01T00:30').date).toBe('2026-07-01')
    expect(t('2026-03-30T12:00').day - t('2026-03-28T12:00').day).toBe(2)
    expect([isOvernight(22, night), isOvernight(5, night), isOvernight(6, night)]).toEqual([true, true, false])
  })
  it('handles quiet hours that cross midnight', () => {
    const q = { start: '22:30', end: '07:00' }
    expect([inQuietHours('23:00', q), inQuietHours('06:59', q), inQuietHours('07:00', q), inQuietHours('12:00', null)]).toEqual([true, true, false, false])
  })
  it('gives daily reports 23 or 25 hours when the clocks change', () => {
    const hours = (s: string) => {
      const p = periodFor('daily', clock.dt(at(s)))
      return p.end.diff(p.start, 'hours').hours
    }
    expect([hours('2026-03-29T07:00'), hours('2026-10-25T07:00'), hours('2026-12-21T07:00')]).toEqual([23, 25, 24])
  })
})

const ev = (id: string, cameraId: number, ts: number, extra: Partial<EventLite> = {}): EventLite => ({ id, cameraId, locationId: 'home', kind: 'motion', ts, durationS: null, category: 'person', ...extra })
const grouping = { sameCameraGapSeconds: 120, crossCameraGapSeconds: 90, maxMinutes: 30, roleOf: (id: number) => (id === 3 ? ('indoor' as const) : ('outdoor' as const)) }

describe('incidents', () => {
  it('joins repeated and cross-camera activity but keeps indoor cameras separate', () => {
    const list = [ev('a', 2, NOW), ev('b', 2, NOW + 60_000), ev('c', 1, NOW + 100_000), ev('d', 3, NOW + 110_000), ev('e', 2, NOW + 3_600_000)]
    const inc = buildIncidents(list, grouping)
    expect(inc.map((i) => [i.eventIds, i.cameras])).toEqual([[['a', 'b', 'c'], [2, 1]], [['d'], [3]], [['e'], [2]]])
  })
  it('never lets one incident grow without limit', () => {
    const list = Array.from({ length: 100 }, (_, i) => ev(String(i), 2, NOW + i * 60_000))
    expect(Math.max(...buildIncidents(list, grouping).map((i) => i.end - i.start))).toBeLessThanOrEqual(31 * 60_000)
  })
  it('counts a doorbell press and its motion once, and ignores live views', () => {
    const dup = findDuplicates([ev('m', 1, NOW), ev('d', 1, NOW + 8000, { kind: 'ding' }), ev('m2', 1, NOW + 15_000), ev('x', 1, NOW + 60_000)])
    expect([...dup]).toEqual([['m', 'd'], ['m2', 'd']])
    expect(buildIncidents([ev('v', 1, NOW, { kind: 'on_demand' })], grouping)).toEqual([])
  })
})

function history(days: number, make: (day: number) => Array<Partial<BaselineEvent> & { ts: number }>): BaselineEvent[] {
  return Array.from({ length: days }, (_, i) => make(i + 1).map((e) => ({ cameraId: 2, category: 'person' as const, label: null, ...e }))).flat()
}
const base = (events: BaselineEvent[]) => new Baseline(events, [], NOW, clock, { halfLifeDays: 30, overnight: night })
const daily = history(40, (d) => [{ ts: at('2026-12-21T14:00') - d * DAY }])
const cfg = AgentConfigSchema.parse({})
const input = (o: Partial<ScoringInput> = {}): ScoringInput => ({ cameraId: 2, cameraName: 'Carport', role: 'outdoor', sensitivity: 0.8, ts: at('2026-12-21T03:00'), category: 'person', confidence: 0.8, categorySource: 'ring', behaviours: [], label: null, eventsPastHour: 1, incidentSeconds: 20, incidentEvents: 1, incidentCameras: ['Carport'], priorNights: 0, feedback: { routine: 0, unusual: 0 }, ...o })
const score = (o: Partial<ScoringInput> = {}, b = base(daily)) => scoreEvent(input(o), b, clock, { ...cfg.scoring, overnight: night, prolongedMinutes: 5 })

describe('baseline', () => {
  it('knows usual times and does not let an event normalise itself', () => {
    const b = base([...daily, { cameraId: 2, ts: at('2026-12-15T03:00'), category: 'person', label: null }])
    expect(b.presence(2, 'person', at('2026-12-21T14:10')).share).toBeGreaterThan(0.9)
    expect(b.presence(2, 'person', at('2026-12-15T03:00')).matched).toBe(0)
    expect(b.presence(2, 'person', at('2026-12-21T03:00')).matched).toBe(1)
  })
  it('does not learn from events the user called unusual', () => {
    const b = base([...daily, ...history(10, (d) => [{ ts: at('2026-12-21T03:00') - d * DAY, label: 'unusual' }])])
    expect(b.presence(2, 'person', at('2026-12-21T03:00')).matched).toBe(0)
  })
  it('follows a change of routine by weighing recent days more', () => {
    const b = base([...history(20, (d) => [{ ts: at('2026-12-21T09:00') - d * DAY }]), ...history(20, (d) => [{ ts: at('2026-12-01T15:00') - d * DAY }])])
    expect(b.presence(2, 'person', at('2026-12-21T09:00')).share).toBeGreaterThan(b.presence(2, 'person', at('2026-12-21T15:00')).share)
  })
  it('leaves out days when the camera was offline', () => {
    const b = new Baseline(daily, [], NOW, clock, { halfLifeDays: 30, overnight: night, offlineDays: new Map([[2, new Set([clock.local(NOW).day - 3])]]) })
    expect(b.daysObserved(2)).toBe(39)
  })
})

describe('anomaly score', () => {
  it('separates the rare from the routine and explains itself', () => {
    const rare = score()
    const usual = score({ ts: at('2026-12-21T14:05') })
    expect(rare.score).toBeGreaterThanOrEqual(cfg.scoring.reviewThreshold)
    expect(usual.score).toBeLessThan(20)
    expect(rare.components.every((c) => c.why.length > 0 && c.points <= c.max)).toBe(true)
    expect(rare.components.find((c) => c.key === 'rarity')?.why).toMatch(/0 of \d+ comparable/)
  })
  it('rises with duration, other cameras, repetition and observed behaviour, and stays within 0–100', () => {
    const one = score().score
    for (const o of [{ incidentSeconds: 600 }, { incidentCameras: ['Carport', 'Front Step'] }, { priorNights: 3 }, { behaviours: ['trying_door_or_gate' as const] }]) expect(score(o).score).toBeGreaterThan(one)
    const all = score({ incidentSeconds: 900, incidentCameras: ['A', 'B', 'C'], priorNights: 7, behaviours: ['trying_door_or_gate'], eventsPastHour: 12, confidence: 1, sensitivity: 1 }).score
    expect(all).toBe(100)
    expect(all).toBeGreaterThanOrEqual(cfg.scoring.highThreshold)
  })
  it('discounts wildlife, weather, street views and low confidence', () => {
    const one = score().score
    for (const o of [{ category: 'animal' as const }, { category: 'environmental' as const }, { role: 'window' as const, sensitivity: 0.2 }, { confidence: 0.3 }]) expect(score(o).score).toBeLessThan(one)
  })
  it('learns from feedback and obeys a direct verdict', () => {
    const one = score().score
    expect(score({ feedback: { routine: 2, unusual: 0 } }).score).toBe(one - 20)
    expect(score({ feedback: { routine: 0, unusual: 1 } }).score).toBe(one + 6)
    expect(score({ label: 'routine' }).score).toBeLessThanOrEqual(10)
    expect(score({ ts: at('2026-12-21T14:05'), label: 'unusual' }).score).toBe(cfg.scoring.reviewThreshold)
  })
  it('is capped while there is too little history', () => {
    const r = score({ incidentSeconds: 900, behaviours: ['trying_door_or_gate'], incidentCameras: ['A', 'B', 'C'] }, base(daily.slice(0, 4)))
    expect(r).toMatchObject({ learning: true, score: cfg.scoring.learningCap })
  })
})

describe('patterns', () => {
  const run = (o: Partial<PatternInput>, b = base(daily)) =>
    detectPatterns({
      now: NOW, events: [], incidents: [], outages: [], cameras: CAMS.map((c) => ({ id: c.id, name: c.name, role: c.id === 3 ? 'indoor' : 'outdoor' })), baseline: b, clock,
      config: { overnight: night, reviewThreshold: 45, minBaselineDays: 14, ...cfg.patterns }, ...o,
    })
  const e = (id: string, ts: number, o = {}) => ({ id, cameraId: 2, ts, category: 'person' as const, score: 50, label: null, behaviours: [], ...o })
  const nights = (n: number) => Array.from({ length: n }, (_, i) => e(`n${i}`, at('2026-12-21T02:00') - i * DAY))

  it('finds new overnight repetition, but not a long-standing habit', () => {
    expect(run({ events: nights(3) }).map((p) => p.type)).toContain('repeated_overnight')
    expect(run({ events: nights(2) }).map((p) => p.type)).not.toContain('repeated_overnight')
    expect(run({ events: nights(35) }).map((p) => p.type)).not.toContain('repeated_overnight')
  })
  it('respects events marked routine', () => {
    expect(run({ events: nights(4).map((x) => ({ ...x, label: 'routine' as const })) })).toEqual([])
  })
  it('finds surges, silence, outages and vehicle interaction', () => {
    const busy = Array.from({ length: 15 }, (_, i) => e(`b${i}`, NOW - i * 600_000, { score: 5 }))
    expect(run({ events: busy }).map((p) => p.type)).toContain('surge')
    const talkative = base(history(30, (d) => Array.from({ length: 8 }, (_, i) => ({ ts: NOW - d * DAY + i * 1000 }))))
    expect(run({ outages: [] }, talkative).map((p) => p.type)).toContain('silent_camera')
    expect(run({ outages: [{ cameraId: 2, start: NOW - 3 * 3_600_000, end: null }] }, talkative).map((p) => p.type)).toEqual(['camera_outage'])
    expect(run({ outages: [1, 2].map((cameraId) => ({ cameraId, start: NOW - 7_200_000, end: null })) }).some((p) => /same time/.test(p.title))).toBe(true)
    expect(run({ events: [e('v', NOW - 1000, { behaviours: ['touching_parked_vehicle'] })] })[0]).toMatchObject({ type: 'vehicle_interaction', severity: 'high' })
  })
  it('never claims that it was the same person or vehicle', () => {
    const vehicles = [1, 2, 3, 4].map((d) => e(`c${d}`, at('2026-12-21T02:10') - d * DAY, { category: 'vehicle' }))
    const inc = [{ id: 'i', start: NOW - 9 * 3_600_000, end: NOW - 9 * 3_600_000 + 600_000, cameras: [2, 1], category: 'person' as const, eventIds: ['x'], score: 80 }]
    const text = run({ events: [...vehicles, ...nights(4)], incidents: inc })
    expect(text.map((p) => p.type)).toEqual(expect.arrayContaining(['recurring_vehicle', 'multi_camera', 'prolonged_presence', 'consecutive_unusual']))
    for (const p of text) expect(`${p.title} ${p.detail}`).not.toMatch(/\bsuspicious|burglar|intruder|criminal|the same (person|vehicle) (was|is|has)/i)
  })
})
