import type { Baseline } from './baseline.js'
import type { CameraRole } from './config.js'
import { isOvernight, nightOf, type Clock, type Overnight } from './clock.js'
import type { Incident } from './incidents.js'
import { mannWhitney, mean } from './stats.js'
import type { Behaviour, Category, Label } from './types.js'

export interface PatternEvent {
  id: string
  cameraId: number
  ts: number
  category: Category
  score: number
  label: Label | null
  behaviours: Behaviour[]
}

export interface PatternInput {
  now: number
  /** Activity in the past 35 days, without duplicates */
  events: PatternEvent[]
  incidents: Array<Incident & { score: number }>
  outages: Array<{ cameraId: number; start: number; end: number | null }>
  cameras: Array<{ id: number; name: string; role: CameraRole }>
  baseline: Baseline
  clock: Clock
  /** Daily event counts on days when the camera was working, for spotting lasting changes */
  usableDays?: (cameraId: number, from: number, to: number) => number[]
  config: {
    overnight: Overnight
    reviewThreshold: number
    minBaselineDays: number
    prolongedMinutes: number
    repeatedNights: number
    surgeZ: number
    outageMinutes: number
  }
}

export type Severity = 'info' | 'notable' | 'high'
export interface Pattern {
  /** Stable identity, so a continuing pattern is updated instead of reported again */
  key: string
  type: string
  severity: Severity
  /** What was observed */
  title: string
  /** Figures behind it, and what it does not show */
  detail: string
  evidence: string[]
  facts: Facts
}

export type Strength = 'strong' | 'moderate' | 'weak'
export interface Facts {
  /** First and latest supporting occurrence */
  first: number | null
  last: number | null
  count: number
  cameras: string[]
  comparison: { observed: number; usual: number; unit: string; days: number } | null
  strength: Strength
  strengthWhy: string
  /** A possible reading of the observation. Not something the data shows. */
  hypothesis: string | null
  alternatives: string[]
}

/** What else could explain each kind of finding. Shown with every one of them. */
const READINGS: Record<string, { hypothesis: string | null; alternatives: string[] }> = {
  repeated_overnight: { hypothesis: 'Someone or something is regularly active here at night.', alternatives: ['People in your household coming and going', 'Neighbours or passers-by within view', 'Late deliveries or taxis', 'Ring mistaking animals, shadows or headlights'] },
  prolonged_presence: { hypothesis: 'One visit lasted several minutes.', alternatives: ['Several short, unrelated events', 'Someone unloading a car or waiting for the door', 'Wind, rain or an insect near the lens'] },
  multi_camera: { hypothesis: 'The same person or vehicle passed both cameras.', alternatives: ['Two unrelated events at the same moment', 'Cameras whose views overlap', 'Your household leaving or arriving'] },
  vehicle_interaction: { hypothesis: 'Someone touched or looked into a parked vehicle.', alternatives: ['The owner using their own car', 'Someone walking close by', 'The image model being wrong'] },
  recurring_time: { hypothesis: 'Something happens here at about the same time on several days.', alternatives: ['A commute, school run, shift pattern or delivery round', 'Coincidence', 'Light changing at the same time each day'] },
  event_cluster: { hypothesis: 'Something kept the camera busy for a short while.', alternatives: ['Visitors, work or a delivery', 'Wind, rain or an insect', 'A spider web or branch moving near the lens'] },
  camera_correlation: { hypothesis: 'Activity tends to pass from one camera’s view to the other’s.', alternatives: ['The two views overlap', 'Your household’s usual route', 'Both cameras react to the same light or weather'] },
  surge: { hypothesis: 'More was happening here than usual.', alternatives: ['Visitors or building work', 'Weather', 'A camera that was moved or made more sensitive'] },
  silent_camera: { hypothesis: 'The camera may not be detecting motion.', alternatives: ['A genuinely quiet day', 'Motion detection switched off or restricted', 'A blocked view'] },
  routine_change: { hypothesis: 'The routine around this camera has changed.', alternatives: ['Holidays, weather or darker evenings', 'Changed motion settings', 'Chance: one week is a short period'] },
  sustained_change: { hypothesis: 'The normal level of activity here has shifted.', alternatives: ['A season or school holiday', 'Changed motion settings or a moved camera', 'Wi-Fi or battery problems that hide events'] },
  consecutive_unusual: { hypothesis: 'The unusual events are connected.', alternatives: ['Separate, unrelated events', 'A new household routine the agent has not learned yet'] },
  camera_outage: { hypothesis: null, alternatives: ['Weak Wi-Fi', 'A flat or cold battery', 'A router, broadband or Ring problem'] },
}

READINGS.recurring_vehicle = READINGS.recurring_time as (typeof READINGS)[string]

/** Three plain tests: enough events, enough history, and a clear difference. */
function weigh(count: number, historyDays: number, effect: boolean | null): { strength: Strength; strengthWhy: string } {
  const tests = [
    [count >= 5, `${count} supporting event${count === 1 ? '' : 's'}`],
    [historyDays >= 21, `${historyDays} days of history`],
    [effect === true, effect === null ? 'no usual level to compare with' : effect ? 'clearly different from usual' : 'only a little different from usual'],
  ] as const
  const passed = tests.filter(([ok]) => ok).length
  return { strength: passed === 3 ? 'strong' : passed === 2 ? 'moderate' : 'weak', strengthWhy: tests.map(([, t]) => t).join(', ') }
}

type Draft = Omit<Pattern, 'facts'> & { cams: number[]; comparison?: Facts['comparison']; first?: number; last?: number; count?: number; effect?: boolean | null }

const DAY = 86_400_000
const plural = (n: number, s: string) => `${n} ${s}${n === 1 ? '' : 's'}`

export function detectPatterns(i: PatternInput): Pattern[] {
  const times = new Map(i.events.map((e) => [e.id, e.ts]))
  const names = new Map(i.cameras.map((c) => [c.id, c.name]))
  return draft(i).map(({ cams, comparison, first, last, count, effect, ...p }) => {
    const ts = p.evidence.map((id) => times.get(id)).filter((x) => x !== undefined)
    const n = count ?? p.evidence.length
    const history = Math.max(0, ...cams.map((c) => i.baseline.daysObserved(c)))
    const reading = READINGS[p.type] ?? { hypothesis: null, alternatives: [] }
    const clear = effect !== undefined ? effect : comparison ? comparison.observed >= 2 * comparison.usual || comparison.observed <= comparison.usual / 2 : null
    // An outage is seen directly by status checks, so it needs no statistics.
    const weight = p.type === 'camera_outage' ? { strength: 'strong' as const, strengthWhy: 'seen directly by status checks' } : weigh(n, history, clear)
    return { ...p, facts: { first: first ?? (ts.length ? Math.min(...ts) : null), last: last ?? (ts.length ? Math.max(...ts) : null), count: n, cameras: cams.map((c) => names.get(c) ?? `Camera ${c}`), comparison: comparison ?? null, ...weight, ...reading } }
  })
}

function draft(i: PatternInput): Draft[] {
  const out: Draft[] = []
  const { now, clock, baseline, config: c } = i
  const today = clock.local(now).day
  const names = new Map(i.cameras.map((x) => [x.id, x.name]))
  const roles = new Map(i.cameras.map((x) => [x.id, x.role]))
  const nameOf = (id: number) => names.get(id) ?? `Camera ${id}`
  const isOutdoor = (id: number) => roles.get(id) === 'outdoor'
  const events = i.events.filter((e) => e.label !== 'routine')
  const recent = events.filter((e) => e.ts >= now - 7 * DAY)
  const overnight = (ts: number) => isOvernight(clock.local(ts).hour, c.overnight)

  /* Repeated overnight activity on one camera */
  for (const cam of i.cameras.filter((x) => x.role === 'outdoor')) {
    for (const category of ['person', 'vehicle', 'unknown'] as const) {
      const hits = recent.filter((e) => e.cameraId === cam.id && e.category === category && overnight(e.ts))
      const nights = new Set(hits.map((e) => nightOf(clock.local(e.ts), c.overnight)))
      if (nights.size < c.repeatedNights) continue
      // Only a change if earlier weeks were quieter than this one.
      const earlier = events.filter((e) => e.cameraId === cam.id && e.category === category && overnight(e.ts) && e.ts < now - 7 * DAY && e.ts >= now - 35 * DAY)
      const earlierNights = new Set(earlier.map((e) => nightOf(clock.local(e.ts), c.overnight))).size
      const weeks = Math.min(4, Math.max(0, baseline.daysObserved(cam.id) - 7) / 7)
      const usual = weeks >= 1 ? earlierNights / weeks : null
      if (usual !== null && nights.size < usual * 1.5) continue
      out.push({
        key: `overnight:${cam.id}:${category}`,
        type: 'repeated_overnight',
        severity: nights.size >= c.repeatedNights + 2 ? 'high' : 'notable',
        title: `Overnight ${category === 'unknown' ? 'unclassified motion' : `${category} activity`} at ${cam.name} on ${plural(nights.size, 'night')} in the past week`,
        detail: `${plural(hits.length, 'event')}. ${usual === null ? 'There is not enough history to say how often this normally happens.' : `Earlier weeks averaged ${usual.toFixed(1)} nights.`} Whether the same person or vehicle was involved is unknown.`,
        evidence: hits.map((e) => e.id),
        cams: [cam.id],
        comparison: usual === null ? null : { observed: nights.size, usual, unit: 'nights a week', days: baseline.daysObserved(cam.id) },
      })
    }
  }

  /* Prolonged presence, multi-camera activity, vehicles at regular times */
  for (const inc of i.incidents.filter((x) => x.start >= now - 7 * DAY)) {
    const cams = inc.cameras.map(nameOf)
    const minutes = (inc.end - inc.start) / 60_000
    const first = inc.cameras[0] as number
    if (isOutdoor(first) && minutes >= c.prolongedMinutes && (inc.category === 'person' || inc.category === 'unknown') && inc.score >= c.reviewThreshold * 0.6) {
      out.push({
        key: `prolonged:${inc.id}`,
        type: 'prolonged_presence',
        severity: overnight(inc.start) ? 'high' : 'notable',
        title: `Activity lasting about ${Math.round(minutes)} minutes at ${cams.join(', ')} on ${clock.dateTime(inc.start)}`,
        detail: `${plural(inc.eventIds.length, 'trigger')} close together. This could be one long visit or several separate ones; Ring does not report durations.`,
        evidence: inc.eventIds,
        cams: inc.cameras,
      })
    }
    if (inc.cameras.length >= 2 && inc.score >= c.reviewThreshold) {
      out.push({
        key: `multicam:${inc.id}`,
        type: 'multi_camera',
        severity: overnight(inc.start) ? 'high' : 'notable',
        title: `Activity on ${cams.join(', then ')} within ${Math.max(1, Math.round(minutes))} min on ${clock.dateTime(inc.start)}`,
        detail: 'The cameras were triggered close together in time. That is consistent with movement between them, but does not prove it.',
        evidence: inc.eventIds,
        cams: inc.cameras,
      })
    }
  }

  /* Interaction with parked vehicles (needs image analysis or your own review) */
  for (const e of recent) {
    const b = e.behaviours.filter((x) => x === 'touching_parked_vehicle' || x === 'looking_into_vehicle')
    if (!b.length) continue
    out.push({
      key: `vehicle:${e.id}`,
      type: 'vehicle_interaction',
      severity: 'high',
      title: `Possible interaction with a parked vehicle at ${nameOf(e.cameraId)} on ${clock.dateTime(e.ts)}`,
      detail: 'Image analysis suggests this from a few still frames and may be wrong. It is often the owner. Please check the recording.',
      evidence: [e.id],
      cams: [e.cameraId],
    })
  }

  /* Activity at about the same unusual time on several days */
  for (const cam of i.cameras.filter((x) => x.role === 'outdoor')) for (const category of ['vehicle', 'person'] as const) {
    const vehicles = events.filter((e) => e.cameraId === cam.id && e.category === category && e.ts >= now - 14 * DAY && e.score >= c.reviewThreshold * 0.6)
    const slots = new Map<number, PatternEvent[]>()
    for (const e of vehicles) {
      const d = clock.dt(e.ts)
      const slot = Math.floor((d.hour * 60 + d.minute) / 45)
      slots.set(slot, [...(slots.get(slot) ?? []), e])
    }
    for (const [slot, es] of slots) {
      const days = new Set(es.map((e) => clock.local(e.ts).day)).size
      if (days < 3) continue
      const at = `${String(Math.floor((slot * 45) / 60)).padStart(2, '0')}:${String((slot * 45) % 60).padStart(2, '0')}`
      out.push({
        key: `${category}-time:${cam.id}:${slot}`,
        type: category === 'vehicle' ? 'recurring_vehicle' : 'recurring_time',
        severity: 'notable',
        title: `${category === 'vehicle' ? 'Vehicle' : 'Person'} activity at ${cam.name} around ${at} on ${days} days in the past two weeks`,
        detail: `Similar timing only. These may be different ${category === 'vehicle' ? 'vehicles: number plates are never read or stored.' : 'people: nobody is ever recognised or tracked between recordings.'}`,
        evidence: es.map((e) => e.id),
        cams: [cam.id],
      })
    }
  }

  /* Surge or silence compared with the camera's normal level */
  for (const cam of i.cameras) {
    const known = baseline.daysObserved(cam.id)
    if (known < c.minBaselineDays) continue
    const last24 = events.filter((e) => e.cameraId === cam.id && e.ts >= now - DAY)
    const dev = baseline.dailyDeviation(cam.id, last24.length, today)
    if (dev.z >= c.surgeZ && last24.length >= 5) {
      out.push({
        key: `surge:${cam.id}:${today}`,
        type: 'surge',
        severity: cam.role === 'outdoor' ? 'notable' : 'info',
        title: `Unusually busy: ${plural(last24.length, 'event')} at ${cam.name} in 24 hours`,
        detail: `A typical day has ${Math.round(dev.typical)}, based on ${dev.days} days. Weather, visitors or a moved camera can also cause this.`,
        evidence: last24.map((e) => e.id).slice(-50),
        cams: [cam.id],
        count: last24.length,
        comparison: { observed: last24.length, usual: dev.typical, unit: 'events a day', days: dev.days },
      })
    }
    const offlineNow = i.outages.some((o) => o.cameraId === cam.id && (o.end === null || o.end > now - DAY))
    if (!last24.length && dev.typical >= 4 && !offlineNow) {
      out.push({
        key: `silent:${cam.id}`,
        type: 'silent_camera',
        severity: 'notable',
        title: `No activity from ${cam.name} for 24 hours, although it is online`,
        detail: `A typical day has ${Math.round(dev.typical)} events. Check that motion detection is on and the view is clear.`,
        evidence: [],
        cams: [cam.id],
        comparison: { observed: 0, usual: dev.typical, unit: 'events a day', days: dev.days },
      })
    }

    /* Longer-term change of routine */
    const lately = baseline.profile(cam.id, today - 7, today)
    const before = baseline.profile(cam.id, today - 35, today - 7)
    if (lately.days >= 5 && before.days >= 14 && Math.max(lately.perDay, before.perDay) >= 3) {
      const ratio = (lately.perDay + 0.5) / (before.perDay + 0.5)
      const shift = lately.hours.reduce((a, h, k) => a + Math.abs(h - (before.hours[k] as number)), 0) / 2
      const enough = lately.perDay * lately.days >= 40
      if (ratio >= 1.75 || ratio <= 0.5 || (enough && shift >= 0.4)) {
        const level = ratio >= 1.75 ? 'more active' : ratio <= 0.5 ? 'quieter' : 'active at different times'
        out.push({
          key: `change:${cam.id}`,
          type: 'routine_change',
          severity: 'info',
          title: `${cam.name} has been ${level} this past week`,
          detail: `${lately.perDay.toFixed(1)} events a day, compared with ${before.perDay.toFixed(1)} over the four weeks before.${shift >= 0.4 && enough ? ` ${Math.round(shift * 100)}% of activity has moved to different hours.` : ''}`,
          evidence: [],
          cams: [cam.id],
          count: Math.round(lately.perDay * lately.days),
          first: now - 7 * DAY,
          last: now,
          comparison: { observed: lately.perDay, usual: before.perDay, unit: 'events a day', days: before.days },
        })
      }
    }
  }

  /* Short bursts that are rare for this camera and time of day */
  const bursts: Draft[] = []
  for (const cam of i.cameras) {
    if (baseline.daysObserved(cam.id) < c.minBaselineDays) continue
    const mine = recent.filter((e) => e.cameraId === cam.id)
    for (let a = 0; a < mine.length; a++) {
      const start = mine[a] as PatternEvent
      const group = mine.slice(a, a + 60).filter((e) => e.ts <= start.ts + 30 * 60_000)
      if (group.length < 5) continue
      const h = baseline.hourCountShare(cam.id, start.ts, group.length)
      if (h.share > 0.03) continue
      bursts.push({
        key: `cluster:${cam.id}:${start.id}`,
        type: 'event_cluster',
        severity: cam.role === 'outdoor' && overnight(start.ts) ? 'notable' : 'info',
        title: `${plural(group.length, 'event')} within 30 minutes at ${cam.name} on ${clock.dateTime(start.ts)}`,
        detail: `This hour of the day was that busy on ${Math.round(h.share * (h.days + 1))} of ${h.days} other days.`,
        evidence: group.map((e) => e.id),
        cams: [cam.id],
        effect: true,
      })
      a += group.length - 1
    }
  }
  out.push(...bursts.sort((a, b) => b.evidence.length - a.evidence.length).slice(0, 8))

  /* Cameras that react together more often than chance */
  out.push(...correlations(i, events, nameOf))

  /* A level that has moved and stayed there */
  if (i.usableDays) {
    for (const cam of i.cameras) {
      const lately = i.usableDays(cam.id, today - 14, today - 1)
      const before = i.usableDays(cam.id, today - 42, today - 15)
      if (lately.length < 10 || before.length < 10 || Math.max(mean(lately), mean(before)) < 2) continue
      const test = mannWhitney(lately, before)
      const ratio = (mean(lately) + 0.5) / (mean(before) + 0.5)
      if (!test || test.p >= 0.01 || (ratio < 1.4 && ratio > 1 / 1.4)) continue
      out.push({
        key: `sustained:${cam.id}`,
        type: 'sustained_change',
        severity: 'info',
        title: `${cam.name} has been ${ratio > 1 ? 'busier' : 'quieter'} for two weeks`,
        detail: `${mean(lately).toFixed(1)} events a day over ${lately.length} days, compared with ${mean(before).toFixed(1)} over the ${before.length} days before (Mann–Whitney test, p ${test.p < 0.001 ? 'below 0.001' : `= ${test.p.toFixed(3)}`}). The test assumes that days are independent, which is only roughly true.`,
        evidence: [],
        cams: [cam.id],
        count: Math.round(mean(lately) * lately.length),
        first: now - 14 * DAY,
        last: now,
        comparison: { observed: mean(lately), usual: mean(before), unit: 'events a day', days: before.length },
        effect: true,
      })
    }
  }

  /* Unusual events several days running */
  const unusualDays = [...new Set(events.filter((e) => e.score >= c.reviewThreshold && isOutdoor(e.cameraId)).map((e) => clock.local(e.ts).day))].sort((a, b) => b - a)
  let run = 0
  while (unusualDays[run] !== undefined && unusualDays[run] === (unusualDays[0] as number) - run) run++
  if (run >= 3 && (unusualDays[0] as number) >= today - 1) {
    out.push({
      key: 'consecutive',
      type: 'consecutive_unusual',
      severity: run >= 5 ? 'high' : 'notable',
      title: `Unusual outdoor activity on ${run} days in a row`,
      detail: `Each day had at least one event scoring ${c.reviewThreshold} or more. The events are not necessarily related.`,
      evidence: events.filter((e) => e.score >= c.reviewThreshold && isOutdoor(e.cameraId) && clock.local(e.ts).day > (unusualDays[0] as number) - run).map((e) => e.id),
      cams: [...new Set(events.filter((e) => e.score >= c.reviewThreshold && isOutdoor(e.cameraId) && clock.local(e.ts).day > (unusualDays[0] as number) - run).map((e) => e.cameraId))],
    })
  }

  /* Cameras going offline */
  const outages = i.outages.filter((o) => (o.end ?? now) >= now - 7 * DAY && (o.end ?? now) - o.start >= c.outageMinutes * 60_000)
  for (const cam of i.cameras) {
    const mine = outages.filter((o) => o.cameraId === cam.id)
    if (!mine.length) continue
    const current = mine.find((o) => o.end === null)
    const hours = mine.reduce((a, o) => a + ((o.end ?? now) - Math.max(o.start, now - 7 * DAY)), 0) / 3_600_000
    out.push({
      key: `outage:${cam.id}`,
      type: 'camera_outage',
      severity: current ? 'high' : 'notable',
      title: current ? `${cam.name} is offline since ${clock.dateTime(current.start)}` : `${cam.name} was offline ${mine.length === 1 ? 'once' : `${mine.length} times`} in the past week`,
      detail: `About ${hours < 1 ? 'under an hour' : `${Math.round(hours)} h`} in total. Flat batteries and weak Wi-Fi are common causes. Activity during an outage is not recorded.`,
      evidence: [],
      cams: [cam.id],
      count: mine.length,
      first: Math.min(...mine.map((o) => o.start)),
      last: Math.max(...mine.map((o) => o.end ?? now)),
    })
  }
  const down = outages.filter((o) => o.end === null)
  if (down.length >= 2 && Math.max(...down.map((o) => o.start)) - Math.min(...down.map((o) => o.start)) <= 20 * 60_000) {
    out.push({
      key: `outage-multi:${down.map((o) => o.cameraId).sort().join('-')}`,
      type: 'camera_outage',
      severity: 'high',
      title: `${plural(down.length, 'camera')} went offline at about the same time`,
      detail: `${down.map((o) => nameOf(o.cameraId)).join(', ')}. A router, broadband or power problem is a likely explanation.`,
      evidence: [],
      cams: down.map((o) => o.cameraId),
      count: down.length,
      first: Math.min(...down.map((o) => o.start)),
      last: now,
    })
  }
  return out
}

const TOGETHER_MS = 90_000

/**
 * How often two cameras react within 90 seconds of each other, against the same count with one
 * camera's events moved by whole days. Moving by whole days keeps both cameras' daily rhythm, so
 * two cameras that are merely busy at the same time of day do not count as linked.
 */
function correlations(i: PatternInput, events: PatternEvent[], nameOf: (id: number) => string): Draft[] {
  const out: Draft[] = []
  const span = 28 * DAY
  const start = i.now - span
  const by = Map.groupBy(events.filter((e) => e.ts >= start), (e) => e.cameraId)
  const matched = (a: number[], b: number[]) => {
    const hits: number[] = []
    let k = 0
    for (const [n, t] of a.entries()) {
      while (k < b.length && (b[k] as number) < t - TOGETHER_MS) k++
      if (k < b.length && (b[k] as number) <= t + TOGETHER_MS) hits.push(n)
    }
    return hits
  }
  for (const [x, a] of i.cameras.entries()) {
    for (const b of i.cameras.slice(x + 1)) {
      // Count from the quieter camera: the busier one would match almost anything.
      const [quiet, busy] = [by.get(a.id) ?? [], by.get(b.id) ?? []].sort((p, q) => p.length - q.length) as [PatternEvent[], PatternEvent[]]
      if (quiet.length < 20 || Math.min(i.baseline.daysObserved(a.id), i.baseline.daysObserved(b.id)) < i.config.minBaselineDays) continue
      const qt = quiet.map((e) => e.ts)
      const bt = busy.map((e) => e.ts)
      const hits = matched(qt, bt)
      if (hits.length < 10) continue
      const moved: number[] = []
      for (let d = 1; d <= 27; d++) moved.push(matched(qt, bt.map((t) => start + ((t - start + d * DAY) % span)).sort((p, q) => p - q)).length)
      const usual = mean(moved)
      if (hits.length <= Math.max(...moved) || hits.length < 2 * usual) continue
      const [q0, b0] = [quiet[0] as PatternEvent, busy[0] as PatternEvent]
      out.push({
        key: `pair:${[a.id, b.id].sort((p, q) => p - q).join('-')}`,
        type: 'camera_correlation',
        severity: 'info',
        title: `${nameOf(q0.cameraId)} and ${nameOf(b0.cameraId)} often react together`,
        detail: `${hits.length} of ${quiet.length} events at ${nameOf(q0.cameraId)} came within 90 seconds of one at ${nameOf(b0.cameraId)} in four weeks. With the days shuffled, chance gives about ${usual.toFixed(1)}, and never more than ${Math.max(...moved)} in ${moved.length} tries.`,
        evidence: hits.slice(-50).map((n) => (quiet[n] as PatternEvent).id),
        cams: [q0.cameraId, b0.cameraId],
        count: hits.length,
        first: qt[hits[0] as number],
        comparison: { observed: hits.length, usual, unit: 'matches in four weeks', days: 28 },
      })
    }
  }
  return out
}

export type FindingStatus = 'new' | 'ongoing' | 'resolved' | 'dismissed'
/** New for two days, then ongoing while it holds. Dismissing hides it until it stops and comes back. */
export function findingStatus(p: { active: number; first_seen: number; dismissed_at: number | null }, now: number): FindingStatus {
  if (p.dismissed_at) return 'dismissed'
  if (!p.active) return 'resolved'
  return now - p.first_seen < 2 * DAY ? 'new' : 'ongoing'
}
