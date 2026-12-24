import { describe, expect, it } from 'vitest'
import { cameraHealth, roughly } from '../../src/agent/camera-health.js'
import { agentHarness, at } from '../helpers/agent.js'

const NOW = at('2026-12-21T09:00')
const MIN = 60_000
const HOUR = 60 * MIN

describe('camera health', () => {
  const open = async () => {
    const h = agentHarness(NOW, { days: 5 })
    await h.pass(5)
    h.db.run('DELETE FROM health')
    const check = (camera: number, battery: number | null, reasons: string[] = [], o: { online?: boolean; ago?: number } = {}) =>
      h.db.run('INSERT INTO health VALUES (?, ?, ?, ?, ?, ?, ?)', camera, h.clock.now - (o.ago ?? 0), Number(o.online ?? true), battery, -60, reasons.length ? 'degraded' : 'ok', JSON.stringify(reasons))
    const outage = (camera: number, start: number, end: number | null) => h.db.run('INSERT INTO outages (camera_id, start_ts, end_ts) VALUES (?, ?, ?)', camera, h.clock.now - start, end === null ? null : h.clock.now - end)
    const view = () => { h.agent.engine.invalidate(); const r = cameraHealth(h.db, h.agent.engine, h.clock.now); return { ...r, by: Object.fromEntries(r.cameras.map((c) => [c.name, c])) } }
    return { check, outage, view }
  }
  it('shows the battery and says what to do, most urgent first', async () => {
    const h = await open()
    h.check(1, 72)
    h.check(2, 28, ['Signal strength is very poor'])
    h.check(3, null)
    const { by } = h.view()
    expect(by['Front Step']).toMatchObject({ battery: '72%', status: 'online', actions: [], notes: [] })
    expect(by['Carport']).toMatchObject({ actions: ['Charge the battery soon'], known: 'Weak Wi-Fi is a known limitation' })
    expect(by['Kitchen']).toMatchObject({ battery: 'Plugged in', actions: [] })
  })
  it('treats 20% as urgent, and trusts Ring when it calls a battery low', async () => {
    const h = await open()
    h.check(1, 20, ['Battery at 20%'])
    h.check(2, null, ['Ring reports low battery'])
    const { by } = h.view()
    expect(by['Front Step']?.actions).toEqual(['Charge the battery now'])
    expect(by['Carport']).toMatchObject({ battery: 'No reading', actions: ['Charge the battery now'] })
    expect(by['Kitchen']).toMatchObject({ status: 'unknown', notes: ['Not checked yet'] })
  })
  it('adds up downtime in the past 24 hours only, and leaves out brief drops', async () => {
    const h = await open()
    for (const c of [1, 2, 3]) h.check(c, 80)
    h.outage(1, 30 * HOUR, 26 * HOUR)
    h.outage(2, 25 * HOUR, 23 * HOUR)
    h.outage(2, 5 * HOUR, 4.5 * HOUR)
    h.outage(3, 3 * HOUR, 3 * HOUR - 2 * MIN)
    const { by } = h.view()
    expect([by['Front Step']?.notes, by['Carport']?.notes, by['Kitchen']?.notes]).toEqual([[], ['Offline twice, about 1.5 hours in total'], []])
  })
  it('points out drops that keep coming back, but not what the past day already shows', async () => {
    const h = await open()
    for (const c of [1, 2, 3]) { h.check(c, 80); h.check(c, 80, [], { ago: 8 * 24 * HOUR }) }
    // Three on different days, a brief one that does not count, and one from more than a week ago.
    for (const start of [6 * 24, 3 * 24, 5]) h.outage(2, start * HOUR, (start - 1) * HOUR)
    h.outage(2, 50 * HOUR, 50 * HOUR - 2 * MIN)
    h.outage(2, 9 * 24 * HOUR, 8 * 24 * HOUR)
    for (const start of [20, 10, 5]) h.outage(1, start * HOUR, (start - 1) * HOUR)
    for (const start of [100, 50]) h.outage(3, start * HOUR, (start - 1) * HOUR)
    const { by } = h.view()
    expect(by['Carport']).toMatchObject({ actions: ['Keeps going offline. Check the battery is fully in and that it’s connected to Wi-Fi'], notes: ['Offline once, about 1 hour in total'], repeat: 'Past 7 days: offline 3 times on 3 days, about 3 hours in total' })
    expect([by['Front Step']?.repeat, by['Kitchen']?.repeat]).toEqual([undefined, undefined])
    // Three drops in one day still need a look, even though the notes already count them.
    expect(by['Front Step']?.actions).toEqual(['Keeps going offline. Check the battery is fully in and that it’s connected to Wi-Fi'])
  })
  it('does not claim a week when checks began later, and keeps the more specific advice', async () => {
    const h = await open()
    h.check(2, 28)
    h.check(2, 50, [], { ago: 40 * HOUR })
    for (const start of [39, 30, 26, 3]) h.outage(2, start * HOUR, (start - 1) * HOUR)
    expect(h.view().by['Carport']).toMatchObject({ actions: ['Charge the battery soon'], repeat: 'Since checks began on Sat 19 Dec: offline 4 times on 3 days, about 4 hours in total' })
  })
  it('accepts weak Wi-Fi while the camera is broadly working, and asks for a check when it is not', async () => {
    const weak = ['Signal strength is very poor']
    const h = await open()
    for (const c of [1, 2, 3]) h.check(c, 80, weak)
    h.outage(1, 10 * HOUR, 4.5 * HOUR)
    h.outage(2, 10 * HOUR, 3 * HOUR)
    for (const start of [9, 6, 3]) h.outage(3, start * HOUR, (start - 0.5) * HOUR)
    const { by } = h.view()
    expect(by['Front Step']).toMatchObject({ actions: [], known: 'Weak Wi-Fi is a known limitation' })
    expect([by['Carport']?.actions, by['Carport']?.known]).toEqual([['Was offline for much of the day. Check the battery is fully in and that it’s connected to Wi-Fi'], undefined])
    expect([by['Kitchen']?.actions, by['Kitchen']?.known]).toEqual([['Keeps going offline. Check the battery is fully in and that it’s connected to Wi-Fi'], undefined])
    const off = await open()
    off.check(2, 80, weak, { online: false })
    expect(off.view().by['Carport']).toMatchObject({ actions: ['Check its power and Wi-Fi'] })
    expect(off.view().by['Carport']?.known).toBeUndefined()
  })
  it('stops asking after one good day, but keeps the history', async () => {
    const h = await open()
    h.check(2, 95, ['Signal strength is poor'])
    h.check(2, 95, [], { ago: 8 * 24 * HOUR })
    for (const start of [80, 50, 26]) h.outage(2, start * HOUR, (start - 1) * HOUR)
    expect(h.view().by['Carport']).toMatchObject({ actions: [], known: 'Weak Wi-Fi is a known limitation', repeat: 'Past 7 days: offline 3 times on 3 days, about 3 hours in total' })
    h.outage(2, 5 * HOUR, 4 * HOUR)
    expect(h.view().by['Carport']).toMatchObject({ actions: ['Keeps going offline. Check the battery is fully in and that it’s connected to Wi-Fi'] })
  })
  it('says since when a camera has been offline', async () => {
    const h = await open()
    h.check(2, 50, ['Ring reports the device as offline'], { online: false })
    h.outage(2, 2 * HOUR, null)
    expect(h.view().by['Carport']).toMatchObject({ status: 'offline', actions: ['Check its power and Wi-Fi'], notes: ['Offline since Mon 21 Dec 07:05'] })
  })
  it('admits when much of the day was not checked', async () => {
    const h = await open()
    for (const c of [1, 2, 3]) h.check(c, 80, [], { ago: 3 * HOUR })
    const r = h.view()
    expect(r.checkedHours).toBeLessThan(18)
    expect(r.by['Carport']?.notes).toEqual(['Last checked Mon 21 Dec 06:05'])
  })
  it('rounds to what 15-minute checks can support', () => {
    expect([2 * MIN, 43 * MIN, HOUR, 100 * MIN, 5 * HOUR].map(roughly)).toEqual(['about 5 minutes', 'about 45 minutes', 'about 1 hour', 'about 1.5 hours', 'about 5 hours'])
  })
})
