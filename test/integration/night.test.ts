import { describe, expect, it } from 'vitest'
import { RECORDINGS_SCOPE } from '../../src/agent/ai/analyse.js'
import { DAY_MS } from '../../src/agent/db.js'
import { compare, lastNight, NIGHT_PICTURES_SCOPE, nightSummary, weekChange } from '../../src/agent/night.js'
import { agentHarness, at } from '../helpers/agent.js'

const MORNING = at('2026-12-21T06:30')
const HOUR = 3_600_000
const summary = (h: ReturnType<typeof agentHarness>) => nightSummary(h.db, h.agent.engine, h.config.value, h.clock.now)

describe('last night', () => {
  const o = { startHour: 22, endHour: 6 }
  it('is the latest night that has finished', () => {
    const { agent } = agentHarness(MORNING)
    const night = (iso: string) => lastNight(agent.engine, o, at(iso))
    const sunday = { start: at('2026-12-20T22:00'), end: at('2026-12-21T06:00') }
    for (const t of ['2026-12-21T06:00', '2026-12-21T15:00', '2026-12-21T23:30', '2026-12-22T05:59']) expect(night(t)).toEqual(sunday)
    expect(night('2026-12-21T05:59').end).toBe(at('2026-12-20T06:00'))
  })
  it('follows the local clock when it changes, and hours that do not cross midnight', () => {
    const { agent } = agentHarness(MORNING)
    const length = (iso: string, x = o) => { const n = lastNight(agent.engine, x, at(iso)); return (n.end - n.start) / HOUR }
    expect([length('2026-10-25T09:00'), length('2026-03-29T09:00'), length('2026-12-21T09:00')]).toEqual([9, 7, 8])
    expect(length('2026-12-21T09:00', { startHour: 1, endHour: 5 })).toBe(4)
  })
})

describe('comparison with earlier nights', () => {
  it('says what is usual, and nothing when there are too few nights', () => {
    const nights = [2, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 7, 8, 30]
    expect(compare('x', 5, nights)).toEqual({ label: 'x', count: 5, usual: { lo: 3, mid: 5, hi: 8, nights: 14 }, verdict: 'usual' })
    expect(compare('x', 9, nights).verdict).toBe('more')
    expect(compare('x', 1, nights).verdict).toBe('fewer')
    expect(compare('x', 9, nights.slice(0, 6))).toMatchObject({ usual: null, verdict: 'unknown' })
    expect(compare('x', null, nights).verdict).toBe('unknown')
  })
  it('marks events that came close after another, on any camera', async () => {
    const h = agentHarness(MORNING, { days: 5 })
    for (const [camera, t] of [[2, '01:00:00'], [1, '01:01:30'], [2, '01:03:20'], [2, '01:06:00']] as const) h.ring.add(camera, at(`2026-12-21T${t}`))
    await h.pass(12)
    expect(summary(h).events.map((e) => 'together' in e)).toEqual([false, true, true, false])
    expect(summary(h).events.map((e) => e.exact)).toEqual(['01:00:00', '01:01:30', '01:03:20', '01:06:00'])
  })
  it('notes a camera that is busy on clearly more nights than before, only with weeks to compare', async () => {
    expect(weekChange('X', [6, 2, 4, 3])).toBe('X had events on 6 of the past 7 nights. In the 3 weeks before that could be compared, it was 2 to 4 nights a week.')
    expect(weekChange('X', [3, 1, null, 1])).toContain('it was 1 night a week')
    for (const weeks of [[5, 2, 4, 3], [7, 1, null, null], [null, 0, 0, 0], [0, 3, 3, 3]]) expect(weekChange('X', weeks)).toBeNull()
    const h = agentHarness(MORNING, { days: 40 })
    for (let d = 0; d < 5; d++) h.ring.add(2, at('2026-12-20T23:10') - d * DAY_MS)
    await h.pass(12)
    expect(summary(h).changes).toEqual(['Carport had events on 5 of the past 7 nights. In the 3 weeks before that could be compared, there were none.'])
    // The same nights on a camera that was only just added
    h.db.run('DELETE FROM events WHERE camera_id = 2 AND ts < ?', at('2026-12-13T12:00'))
    h.agent.engine.invalidate()
    expect(summary(h).changes).toEqual([])
  })
  it('counts the same events that it lists', async () => {
    const h = agentHarness(MORNING, { days: 30 })
    for (let d = 1; d <= 14; d++) h.ring.add(2, at('2026-12-20T23:10') - d * DAY_MS)
    for (const t of ['2026-12-20T21:59', '2026-12-20T22:00', '2026-12-21T02:00', '2026-12-21T05:59', '2026-12-21T06:00']) h.ring.add(2, at(t))
    h.ring.add(1, at('2026-12-21T03:00'), null)
    await h.pass(12)
    const s = summary(h)
    expect(s.title).toBe('Sunday 20 December to Monday 21 December')
    expect(s.events.map((e) => [e.time, e.camera, e.reported])).toEqual([['22:00', 'Carport', 'Person'], ['02:00', 'Carport', 'Person'], ['03:00', 'Front Step', 'Motion'], ['05:59', 'Carport', 'Person']])
    const { total, cameras, kinds, nights } = s.comparison
    expect([total.count, total.usual?.lo, total.usual?.hi, total.verdict]).toEqual([4, 1, 1, 'more'])
    expect(Object.fromEntries(cameras.map((c) => [c.label, c.count]))).toEqual({ 'Front Step': 1, Carport: 3, Kitchen: 0 })
    expect(kinds.map((k) => k.count)).toEqual([3, 0, 1])
    expect(nights).toHaveLength(15)
    expect(nights.at(-1)?.count).toBe(4)
  })
  it('does not call a camera quiet when it was offline', async () => {
    const h = agentHarness(MORNING, { days: 30 })
    for (let d = 1; d <= 14; d++) h.ring.add(2, at('2026-12-20T23:10') - d * DAY_MS)
    await h.pass(12)
    h.db.run('INSERT INTO outages (camera_id, start_ts, end_ts) VALUES (2, ?, ?)', at('2026-12-20T22:00'), at('2026-12-21T05:00'))
    h.agent.engine.invalidate()
    const s = summary(h)
    expect(s.comparison.cameras.find((c) => c.label === 'Carport')?.verdict).toBe('unknown')
    expect(s.missed.join()).toMatch(/Carport was offline for about 7 hours/)
  })
  it('keeps what Ring reported apart from later classifications', async () => {
    const h = agentHarness(MORNING, { days: 30 })
    const id = h.ring.add(2, at('2026-12-21T02:00'))
    await h.pass(12)
    h.db.setCategory(id, 'delivery', 1, 'ai')
    expect(summary(h).events[0]?.reported).toBe('Person')
  })
})

describe('worth checking', () => {
  const night = async (reviewThreshold: number) => {
    const h = agentHarness(MORNING, { days: 30, config: { scoring: { reviewThreshold } } })
    const ids = ['2026-12-20T22:30', '2026-12-21T03:00'].map((t) => h.ring.add(2, at(t)))
    await h.pass(12)
    return { h, ids }
  }
  it('puts the most unusual events first, with the reason', async () => {
    const { h } = await night(1)
    const { check } = summary(h)
    const scores = check.map((e) => h.db.event(e.id)?.score ?? 0)
    expect(scores).toHaveLength(2)
    expect(scores).toEqual([...scores].sort((a, b) => b - a))
    expect(check.every((e) => e.why.length > 0)).toBe(true)
  })
  it('leaves out ordinary events, and ones marked as routine', async () => {
    expect(summary((await night(100)).h).check).toEqual([])
    const { h, ids } = await night(1)
    h.db.run("UPDATE events SET label = 'routine' WHERE id = ?", ids[0] as string)
    expect(summary(h).check.map((e) => e.id)).toEqual([ids[1]])
  })
})

describe('pictures from midnight to 6am', () => {
  const TIMES = ['2026-12-20T23:59', '2026-12-21T00:00', '2026-12-21T01:30', '2026-12-21T01:31', '2026-12-21T05:59', '2026-12-21T06:00']
  const night = async (scopes: string[], media = {}, cameras = {}) => {
    const h = agentHarness(MORNING, { days: 30, config: { cameras, media: { minScore: 100, ...media } } })
    const ids = [...TIMES.map((t) => h.ring.add(2, at(t))), h.ring.add(3, at('2026-12-21T02:30'))]
    for (const s of scopes) h.db.grantConsent(s, 'ring', 'test')
    await h.pass(20)
    return { h, kept: ids.map((i) => h.db.imagesFor(i).length > 0) }
  }
  const BOTH = [RECORDINGS_SCOPE, NIGHT_PICTURES_SCOPE]
  it('needs its own permission', async () => {
    const { h, kept } = await night([RECORDINGS_SCOPE])
    expect(kept).not.toContain(true)
    expect(summary(h)).toMatchObject({ picturesAllowed: false, pictures: [] })
    expect((await night([NIGHT_PICTURES_SCOPE])).kept).not.toContain(true)
  })
  it('keeps every event in those hours, even close together, and none outside them or from indoor cameras', async () => {
    const { h, kept } = await night(BOTH)
    expect(kept).toEqual([false, true, true, true, true, false, false])
    const s = summary(h)
    expect(s.pictures.map((p) => p.time)).toEqual(['00:00', '01:30', '01:31', '05:59'])
    expect([s.withoutPictures, s.pictureHours]).toEqual([1, '00:00 to 06:00'])
  })
  it('includes an indoor camera once it is allowed', async () => {
    expect((await night(BOTH, {}, { Kitchen: { imagery: true } })).kept[6]).toBe(true)
  })
  it('respects the daily limit and the chosen hours', async () => {
    expect((await night(BOTH, { maxPerDay: 2 })).kept.filter(Boolean)).toHaveLength(2)
    expect((await night(BOTH, { pictureHours: { startHour: 1, endHour: 2 } })).kept).toEqual([false, false, true, true, false, false, false])
  })
})
