import { clamp, isOvernight, median, nightOf, quantile, type Clock, type Overnight } from './clock.js'
import type { Incident } from './incidents.js'
import type { Category, Label } from './types.js'

export interface BaselineEvent {
  cameraId: number
  ts: number
  category: Category
  label: Label | null
}

/** One local calendar day on one camera. */
interface DayStats {
  day: number
  weekend: boolean
  total: number
  overnight: number
  hours: Uint16Array
  /** Bit h set = this category was seen during hour h */
  seen: Map<Category, number>
}

interface CameraBaseline {
  firstDay: number
  days: Map<number, DayStats>
  durations: number[]
  durationStats?: { median: number; p95: number; n: number }
}

export interface BaselineOptions {
  halfLifeDays: number
  overnight: Overnight
  /** Days on which a camera was offline for most of the day are left out rather than counted as quiet. */
  offlineDays?: Map<number, Set<number>>
}

/**
 * What normal looks like, per camera. Recent days weigh more (exponential half-life), so the
 * baseline follows seasons and changes of routine. Days with no activity count as evidence too.
 *
 * Every lookup leaves out the day being judged; otherwise an unusual event would help make itself normal.
 */
export class Baseline {
  private readonly cameras = new Map<number, CameraBaseline>()
  readonly today: number

  constructor(
    events: BaselineEvent[],
    incidents: Incident[],
    now: number,
    private readonly clock: Clock,
    private readonly opts: BaselineOptions,
  ) {
    this.today = clock.local(now).day
    for (const e of events) {
      const t = clock.local(e.ts)
      let cam = this.cameras.get(e.cameraId)
      if (!cam) this.cameras.set(e.cameraId, (cam = { firstDay: t.day, days: new Map(), durations: [] }))
      cam.firstDay = Math.min(cam.firstDay, t.day)
      // Things the user called unusual must not teach the baseline that they are normal.
      if (e.label === 'unusual') continue
      let d = cam.days.get(t.day)
      if (!d) cam.days.set(t.day, (d = { day: t.day, weekend: t.weekend, total: 0, overnight: 0, hours: new Uint16Array(24), seen: new Map() }))
      d.total++
      d.hours[t.hour] = (d.hours[t.hour] as number) + 1
      if (isOvernight(t.hour, opts.overnight)) d.overnight++
      d.seen.set(e.category, (d.seen.get(e.category) ?? 0) | (1 << t.hour))
    }
    for (const i of incidents) {
      const cam = this.cameras.get(i.cameras[0] as number)
      cam?.durations.push((i.end - i.start) / 1000)
    }
  }

  cameraIds(): number[] {
    return [...this.cameras.keys()]
  }

  /** Whole days of history available for a camera, not counting today. */
  daysObserved(cameraId: number): number {
    const c = this.cameras.get(cameraId)
    if (!c) return 0
    return Math.max(0, this.today - c.firstDay - (this.opts.offlineDays?.get(cameraId)?.size ?? 0))
  }

  private *observed(cameraId: number, excludeDay: number): Generator<{ day: number; weight: number; stats: DayStats | undefined; weekend: boolean }> {
    const c = this.cameras.get(cameraId)
    if (!c) return
    const offline = this.opts.offlineDays?.get(cameraId)
    for (let day = c.firstDay; day < this.today; day++) {
      if (day === excludeDay || offline?.has(day)) continue
      const wd = (((day + 3) % 7) + 7) % 7 // 1970-01-01 was a Thursday: 0 = Monday
      yield { day, weight: 0.5 ** (Math.abs(this.today - day) / this.opts.halfLifeDays), stats: c.days.get(day), weekend: wd >= 5 }
    }
  }

  /** Share of comparable days on which this category was seen on this camera within an hour of this time of day. */
  presence(cameraId: number, category: Category, ts: number): { share: number; days: number; matched: number; comparedWith: string } {
    const t = this.clock.local(ts)
    const mask = [t.hour - 1, t.hour, t.hour + 1].reduce((m, h) => m | (1 << ((h + 24) % 24)), 0)
    const all = [...this.observed(cameraId, t.day)]
    const alike = all.filter((d) => d.weekend === t.weekend)
    const days = alike.length >= 8 ? alike : all
    let w = 0
    let hit = 0
    let matched = 0
    for (const d of days) {
      w += d.weight
      if (((d.stats?.seen.get(category) ?? 0) & mask) !== 0) {
        hit += d.weight
        matched++
      }
    }
    return { share: hit / (w + 0.5), days: days.length, matched, comparedWith: alike.length >= 8 ? (t.weekend ? 'weekend days' : 'weekdays') : 'days' }
  }

  /** Share of days on which this clock hour had at least `count` events. */
  hourCountShare(cameraId: number, ts: number, count: number): { share: number; days: number } {
    const t = this.clock.local(ts)
    let n = 0
    let hit = 0
    for (const d of this.observed(cameraId, t.day)) {
      n++
      if ((d.stats?.hours[t.hour] ?? 0) >= count) hit++
    }
    return { share: hit / (n + 1), days: n }
  }

  durationStats(cameraId: number): { median: number; p95: number; n: number } {
    const c = this.cameras.get(cameraId)
    if (!c) return { median: 0, p95: 0, n: 0 }
    return (c.durationStats ??= { median: median(c.durations), p95: quantile(c.durations, 0.95), n: c.durations.length })
  }

  /** Robust z-score (median and MAD) of a day's total against the other days. */
  dailyDeviation(cameraId: number, count: number, excludeDay: number, field: 'total' | 'overnight' = 'total'): { z: number; typical: number; days: number } {
    const xs = [...this.observed(cameraId, excludeDay)].map((d) => d.stats?.[field] ?? 0)
    const m = median(xs)
    const mad = median(xs.map((x) => Math.abs(x - m)))
    // The floor stops tiny counts from producing huge scores: event counts are at least Poisson-noisy.
    const spread = Math.max(1.4826 * mad, Math.sqrt(m), 1)
    return { z: (count - m) / spread, typical: m, days: xs.length }
  }

  /** Mean events per day and share by hour over a range of days, for comparing periods. */
  profile(cameraId: number, fromDay: number, toDay: number): { perDay: number; hours: number[]; days: number } {
    const hours = new Array<number>(24).fill(0)
    let total = 0
    let days = 0
    for (const d of this.observed(cameraId, Number.NaN)) {
      if (d.day < fromDay || d.day >= toDay) continue
      days++
      total += d.stats?.total ?? 0
      d.stats?.hours.forEach((n, h) => (hours[h] = (hours[h] as number) + n))
    }
    return { perDay: days ? total / days : 0, hours: hours.map((n) => (total ? n / total : 0)), days }
  }

  dailyCounts(cameraId: number, days: number): Array<{ day: number; total: number }> {
    return [...this.observed(cameraId, Number.NaN)].filter((d) => d.day >= this.today - days).map((d) => ({ day: d.day, total: d.stats?.total ?? 0 }))
  }

  /** Typical number of overnight events per night. */
  overnightMean(cameraId: number): number {
    const xs = [...this.observed(cameraId, Number.NaN)].map((d) => d.stats?.overnight ?? 0)
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
  }

  night(ts: number): number {
    return nightOf(this.clock.local(ts), this.opts.overnight)
  }
}

/** Turn "seen on x% of days" into rarity: 1 = never seen, 0 = seen on at least half of days. */
export const rarityFromShare = (share: number) => clamp(1 - share / 0.5)
