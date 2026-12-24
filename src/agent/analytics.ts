import { isOvernight, median, quantile, type Clock, type Overnight } from './clock.js'
import type { Coverage } from './coverage.js'
import type { AgentDb } from './db.js'
import { mannWhitney, mean, ratioInterval, trend } from './stats.js'

export const GROUPS = ['person', 'vehicle', 'other'] as const
export type Group = (typeof GROUPS)[number]
export type Part = 'all' | 'overnight' | 'daytime'
export type Compare = 'previous' | 'weekdays'

/** SQL for the three groups shown in charts. The category is the current one; Ring's own tag is stored separately. */
export const GROUP_SQL = "CASE category WHEN 'person' THEN 'person' WHEN 'vehicle' THEN 'vehicle' ELSE 'other' END"
export const ACTIVITY_SQL = "duplicate_of IS NULL AND kind NOT LIKE 'on_demand%'"
/** A day counts in averages and comparisons only if the cameras were working for most of it. */
export const MIN_COVERAGE = 0.75
const HOUR = 3_600_000
const HISTORY = 28

export interface AnalyticsQuery {
  /** Local calendar days, inclusive */
  from: number
  to: number
  cameraId: number | null
  group: Group | null
  part: Part
  compare: Compare
}

export type Verdict = 'higher' | 'lower' | 'unclear' | 'insufficient'
export interface ComparisonRow {
  key: string
  label: string
  current: { total: number; perDay: number; days: number }
  previous: { total: number; perDay: number; days: number }
  change: number
  ratio: { ratio: number; lo: number; hi: number } | null
  verdict: Verdict
}

const weekdayOf = (day: number) => (((day + 3) % 7) + 7) % 7 // 0 = Monday
const isoDay = (day: number) => new Date(day * 86_400_000).toISOString().slice(0, 10)

/**
 * Counts per local day, hour, camera and group, with the time each camera was working beside
 * them. SQLite does the counting; everything here works on a few thousand cells.
 */
export class Analytics {
  private readonly cells: Array<{ day: number; hour: number; cam: number; grp: Group; n: number }>
  /** The past day by real hour, so that the repeated hour in October stays two separate hours */
  private readonly recent: Array<{ slot: number; cam: number; grp: Group; n: number }>
  private readonly slots: number[] = []
  private readonly slotTime: Array<{ day: number; hour: number }> = []
  private readonly working = new Map<number, Float64Array>()
  private readonly slotRange = new Map<number, [number, number]>()
  readonly today: number
  readonly firstDay: number

  constructor(
    db: AgentDb,
    private readonly clock: Clock,
    private readonly coverage: Coverage,
    private readonly cameras: Array<{ id: number; name: string }>,
    private readonly overnight: Overnight,
  ) {
    const now = coverage.now
    this.today = clock.local(now).day
    this.cells = db.all(`SELECT local_day AS day, local_hour AS hour, camera_id AS cam, ${GROUP_SQL} AS grp, count(*) AS n FROM events WHERE ${ACTIVITY_SQL} AND local_day IS NOT NULL AND ts <= ? GROUP BY 1, 2, 3, 4`, now)
    this.recent = db.all(`SELECT ts / ${HOUR} AS slot, camera_id AS cam, ${GROUP_SQL} AS grp, count(*) AS n FROM events WHERE ${ACTIVITY_SQL} AND ts > ? AND ts <= ? GROUP BY 1, 2, 3`, now - 25 * HOUR, now)
    this.firstDay = this.cells.reduce((a, c) => Math.min(a, c.day), this.today)
    // Real hours, not 24 per day: the clocks going back gives a 25-hour day, and forward a 23-hour one.
    let ts = clock.dt(now).startOf('day').minus({ days: this.today - this.firstDay }).toMillis()
    for (; clock.local(ts).day <= this.today; ts += HOUR) {
      const t = clock.local(ts)
      const r = this.slotRange.get(t.day)
      if (r) r[1] = this.slots.length + 1
      else this.slotRange.set(t.day, [this.slots.length, this.slots.length + 1])
      this.slots.push(ts)
      this.slotTime.push({ day: t.day, hour: t.hour })
    }
    for (const c of cameras) this.working.set(c.id, coverage.observed(c.id, this.slots))
  }

  private inPart(hour: number, part: Part): boolean {
    return part === 'all' || isOvernight(hour, this.overnight) === (part === 'overnight')
  }

  /** Share of a day's hours in which the chosen cameras worked. Cameras that did not exist yet are left out. */
  private worked(day: number, cameraIds: number[], part: Part): number {
    const [a, b] = this.slotRange.get(day) ?? [0, 0]
    let have = 0
    let want = 0
    for (const id of cameraIds) {
      const w = this.working.get(id)
      const since = this.coverage.since.get(id) ?? Infinity
      for (let i = a; i < b; i++) {
        const start = this.slots[i] as number
        if (start + HOUR <= since || start >= this.coverage.now || !this.inPart((this.slotTime[i] as { hour: number }).hour, part)) continue
        want += Math.min(HOUR, this.coverage.now - start)
        have += w?.[i] ?? 0
      }
    }
    return want ? have / want : 0
  }

  private daily(cameraId: number | null, group: Group | null, part: Part): (day: number) => { n: number; by: Record<Group, number>; coverage: number } {
    const by = new Map<number, Record<Group, number>>()
    for (const c of this.cells) {
      if ((cameraId !== null && c.cam !== cameraId) || (group && c.grp !== group) || !this.inPart(c.hour, part)) continue
      let r = by.get(c.day)
      if (!r) by.set(c.day, (r = { person: 0, vehicle: 0, other: 0 }))
      r[c.grp] += c.n
    }
    const ids = cameraId === null ? this.cameras.map((c) => c.id) : [cameraId]
    const memo = new Map<number, number>()
    return (day) => {
      const r = by.get(day) ?? { person: 0, vehicle: 0, other: 0 }
      let cov = memo.get(day)
      if (cov === undefined) memo.set(day, (cov = this.worked(day, ids, part)))
      return { n: r.person + r.vehicle + r.other, by: r, coverage: cov }
    }
  }

  /** Complete, well-covered days in a range, with counts scaled up slightly for the hours that were missed. */
  private usable(get: ReturnType<Analytics['daily']>, from: number, to: number, only?: (day: number) => boolean): number[] {
    const out: number[] = []
    for (let d = Math.max(from, this.firstDay); d <= Math.min(to, this.today - 1); d++) {
      if (only && !only(d)) continue
      const v = get(d)
      if (v.coverage >= MIN_COVERAGE) out.push(v.n / v.coverage)
    }
    return out
  }

  private compareRow(key: string, label: string, q: AnalyticsQuery, cameraId: number | null, group: Group | null, part: Part): ComparisonRow {
    const get = this.daily(cameraId, group, part)
    const to = Math.min(q.to, this.today - 1)
    const length = to - q.from + 1
    const wanted = new Set(Array.from({ length: Math.min(7, Math.max(0, length)) }, (_, i) => weekdayOf(q.from + i)))
    const cur = this.usable(get, q.from, to)
    // Equivalent weekdays: the same days of the week in the eight weeks before. Otherwise the period just before.
    const prev = q.compare === 'weekdays' ? this.usable(get, q.from - 56, q.from - 1, (d) => wanted.has(weekdayOf(d))) : this.usable(get, q.from - length, q.from - 1)
    const side = (xs: number[]) => ({ total: Math.round(xs.reduce((a, b) => a + b, 0)), perDay: mean(xs), days: xs.length })
    const [current, previous] = [side(cur), side(prev)]
    const ratio = ratioInterval(cur, prev)
    // Comparing the current weeks with half a preceding period would mislead, so say so instead.
    const enough = cur.length >= 5 && prev.length >= 5 && (q.compare === 'weekdays' || prev.length >= 0.7 * cur.length) && current.total + previous.total >= 10
    const p = enough ? (mannWhitney(cur, prev)?.p ?? 1) : 1
    // Both methods must agree before a change is called clear.
    const verdict: Verdict = !enough ? 'insufficient' : ratio && p < 0.05 && ratio.lo > 1 ? 'higher' : ratio && p < 0.05 && ratio.hi < 1 ? 'lower' : 'unclear'
    return { key, label, current, previous, change: current.perDay - previous.perDay, ratio: enough ? ratio : null, verdict }
  }

  comparisons(q: AnalyticsQuery): ComparisonRow[] {
    const rows = [this.compareRow('selection', 'Your selection', q, q.cameraId, q.group, q.part)]
    if (q.part === 'all') {
      rows.push(this.compareRow('overnight', 'Overnight', q, q.cameraId, q.group, 'overnight'), this.compareRow('daytime', 'Daytime', q, q.cameraId, q.group, 'daytime'))
    }
    if (!q.group) for (const [g, label] of [['person', 'Person'], ['vehicle', 'Vehicle'], ['other', 'Other motion']] as const) rows.push(this.compareRow(`group:${g}`, label, q, q.cameraId, g, q.part))
    if (q.cameraId === null) for (const c of this.cameras) rows.push(this.compareRow(`camera:${c.id}`, c.name, q, c.id, q.group, q.part))
    return rows
  }

  /** What the four weeks before a day suggest for that day: the middle and the 10th–90th percentile range. */
  private expected(get: ReturnType<Analytics['daily']>, day: number): { mid: number; lo: number; hi: number; days: number } | null {
    const weekend = weekdayOf(day) >= 5
    const alike = this.usable(get, day - HISTORY, day - 1, (d) => weekdayOf(d) >= 5 === weekend)
    const xs = alike.length >= 6 ? alike : this.usable(get, day - HISTORY, day - 1)
    if (xs.length < 6) return null
    return { mid: median(xs), lo: quantile(xs, 0.1), hi: quantile(xs, 0.9), days: xs.length }
  }

  series(q: AnalyticsQuery) {
    const get = this.daily(q.cameraId, q.group, q.part)
    const out = []
    for (let day = q.from; day <= Math.min(q.to, this.today); day++) {
      const v = get(day)
      const week = this.usable(get, day - 6, day)
      out.push({
        day, date: isoDay(day), n: v.n, by: v.by, coverage: Math.round(v.coverage * 100) / 100, partial: day === this.today,
        rolling: week.length >= 4 && day !== this.today ? Math.round(mean(week) * 10) / 10 : null,
        expected: this.expected(get, day),
      })
    }
    return out
  }

  /** The past 24 hours, hour by hour, against the same clock hours on earlier days. */
  hourly(q: Pick<AnalyticsQuery, 'cameraId' | 'group'>) {
    const last = this.slots.findLastIndex((t) => t <= this.coverage.now)
    const counts = new Map<string, number>()
    for (const c of this.cells) {
      if ((q.cameraId !== null && c.cam !== q.cameraId) || (q.group && c.grp !== q.group)) continue
      counts.set(`${c.day}|${c.hour}`, (counts.get(`${c.day}|${c.hour}`) ?? 0) + c.n)
    }
    const ids = q.cameraId === null ? this.cameras.map((c) => c.id) : [q.cameraId]
    return Array.from({ length: Math.min(24, last + 1) }, (_, k) => {
      const i = last - Math.min(23, last) + k
      const { day, hour } = this.slotTime[i] as { day: number; hour: number }
      const xs: number[] = []
      for (let d = Math.max(this.firstDay + 1, day - HISTORY); d < day; d++) if (this.worked(d, ids, 'all') >= MIN_COVERAGE) xs.push(counts.get(`${d}|${hour}`) ?? 0)
      return { ts: this.slots[i] as number, day, hour, n: this.recent.reduce((a, c) => a + (c.slot * HOUR === this.slots[i] && (q.cameraId === null || c.cam === q.cameraId) && (!q.group || c.grp === q.group) ? c.n : 0), 0), partial: k === Math.min(24, last + 1) - 1, expected: xs.length >= 6 ? { mid: mean(xs), lo: quantile(xs, 0.1), hi: quantile(xs, 0.9), days: xs.length } : null }
    })
  }

  /** Events per working hour for each weekday and hour, so that outages and part-weeks do not look like quiet times. */
  week(q: AnalyticsQuery): Array<Array<{ n: number; rate: number | null; hours: number }>> {
    const grid = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ n: 0, rate: null as number | null, hours: 0 })))
    const ids = q.cameraId === null ? this.cameras.map((c) => c.id) : [q.cameraId]
    this.slotTime.forEach((t, i) => {
      if (t.day < q.from || t.day > q.to) return
      const cell = grid[weekdayOf(t.day)]?.[t.hour]
      // With several cameras, an hour counts as fully covered when all of them worked.
      if (cell) cell.hours += ids.reduce((a, id) => a + (this.working.get(id)?.[i] ?? 0), 0) / HOUR / ids.length
    })
    for (const c of this.cells) {
      if (c.day < q.from || c.day > q.to || (q.cameraId !== null && c.cam !== q.cameraId) || (q.group && c.grp !== q.group)) continue
      const cell = grid[weekdayOf(c.day)]?.[c.hour]
      if (cell) cell.n += c.n
    }
    for (const row of grid) for (const c of row) c.rate = c.hours >= 0.5 ? Math.round((c.n / c.hours) * 100) / 100 : null
    return grid.map((r) => r.map((c) => ({ ...c, hours: Math.round(c.hours * 10) / 10 })))
  }

  /** How each camera's day usually looks: events per working hour by clock hour, and what it sees. */
  fingerprints(from: number, to: number) {
    return this.cameras.map((cam) => {
      const n = new Array<number>(24).fill(0)
      const hours = new Array<number>(24).fill(0)
      const mix: Record<Group, number> = { person: 0, vehicle: 0, other: 0 }
      this.slotTime.forEach((t, i) => {
        if (t.day >= from && t.day <= to) hours[t.hour] = (hours[t.hour] as number) + (this.working.get(cam.id)?.[i] ?? 0) / HOUR
      })
      for (const c of this.cells) {
        if (c.cam !== cam.id || c.day < from || c.day > to) continue
        n[c.hour] = (n[c.hour] as number) + c.n
        mix[c.grp] += c.n
      }
      const total = n.reduce((a, b) => a + b, 0)
      return { id: cam.id, name: cam.name, total, mix, rate: n.map((x, h) => ((hours[h] as number) >= 3 ? Math.round((x / (hours[h] as number)) * 100) / 100 : null)), days: this.usable(this.daily(cam.id, null, 'all'), from, to).length }
    })
  }

  /** How many days had how many events. */
  distribution(q: AnalyticsQuery): { bins: Array<{ from: number; to: number; days: number }>; median: number; days: number } {
    const xs = this.usable(this.daily(q.cameraId, q.group, q.part), q.from, q.to).map(Math.round)
    if (!xs.length) return { bins: [], median: 0, days: 0 }
    const [lo, hi] = [Math.min(...xs), Math.max(...xs)]
    const width = Math.max(1, Math.ceil((hi - lo + 1) / 10))
    const bins = Array.from({ length: Math.ceil((hi - lo + 1) / width) }, (_, i) => ({ from: lo + i * width, to: lo + (i + 1) * width - 1, days: 0 }))
    for (const x of xs) (bins[Math.floor((x - lo) / width)] as { days: number }).days++
    return { bins, median: median(xs), days: xs.length }
  }

  /** Steady rises or falls over the past four weeks, by camera and group. */
  trends(): Array<{ camera: string; cameraId: number; group: Group; perWeek: number; typical: number; days: number; p: number }> {
    const out = []
    for (const cam of this.cameras) {
      for (const group of GROUPS) {
        const xs = this.usable(this.daily(cam.id, group, 'all'), this.today - HISTORY, this.today - 1)
        const t = xs.length >= 14 && mean(xs) >= 1 ? trend(xs) : null
        // Fifteen series are tested at once, so the bar is set well above the usual 5%.
        if (t && t.p < 0.01 && t.slope) out.push({ camera: cam.name, cameraId: cam.id, group, perWeek: Math.round(t.slope * 70) / 10, typical: Math.round(median(xs) * 10) / 10, days: xs.length, p: t.p })
      }
    }
    return out
  }

  /** Daily counts on usable days, for the findings that look for lasting changes. */
  usableDays(cameraId: number, from: number, to: number): number[] {
    return this.usable(this.daily(cameraId, null, 'all'), from, to)
  }

  report(q: AnalyticsQuery) {
    const to = Math.min(q.to, this.today)
    const from = Math.max(q.from, this.firstDay)
    const days = to - q.from + 1
    return {
      from: isoDay(q.from), to: isoDay(to), firstDay: isoDay(this.firstDay), today: isoDay(this.today),
      missingDays: Math.max(0, this.firstDay - q.from),
      previousDays: Math.max(0, Math.min(days, q.from - this.firstDay)),
      series: this.series({ ...q, from }),
      comparisons: this.comparisons(q),
      week: this.week({ ...q, from }),
      distribution: this.distribution(q),
      fingerprints: this.fingerprints(from, to),
      trends: this.trends(),
      joined: this.cameras.filter((c) => { const s = this.coverage.since.get(c.id); return s !== undefined && this.clock.local(s).day > this.firstDay + 1 }).map((c) => ({ name: c.name, date: isoDay(this.clock.local(this.coverage.since.get(c.id) as number).day) })),
    }
  }
}
