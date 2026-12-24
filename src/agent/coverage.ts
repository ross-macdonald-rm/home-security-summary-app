import type { AgentDb, GapRow, HealthRow, OutageRow } from './db.js'

/**
 * confirmed: status checks before and after found the camera online.
 * outage:    a check found it offline.
 * inferred:  no checks at the time, but an event or an online check on both sides, at most a day apart.
 * uncertain: nothing shows whether it was working. An absence of events here means nothing.
 */
export type CoverageState = 'confirmed' | 'outage' | 'inferred' | 'uncertain'
export interface Span {
  start: number
  end: number
  state: CoverageState
}
type Interval = [number, number]

const HOUR = 3_600_000
export const INFER_MAX_GAP = 24 * HOUR
const PRIORITY: CoverageState[] = ['outage', 'confirmed', 'inferred']

const push = (list: Interval[], a: number, b: number) => {
  if (b <= a) return
  const last = list.at(-1)
  if (last && a <= last[1]) last[1] = Math.max(last[1], b)
  else list.push([a, b])
}

/** When could each camera have recorded something? Built once per few minutes from stored checks and events. */
export class Coverage {
  private readonly layers = new Map<number, Record<Exclude<CoverageState, 'uncertain'>, Interval[]>>()
  /** First evidence that a camera existed. Earlier time is not counted against it. */
  readonly since = new Map<number, number>()

  constructor(
    db: AgentDb,
    readonly now: number,
    pollSeconds: number,
  ) {
    const near = pollSeconds * 2500
    const of = (id: number) => {
      let l = this.layers.get(id)
      if (!l) this.layers.set(id, (l = { confirmed: [], outage: [], inferred: [] }))
      return l
    }
    const seen = (id: number, ts: number) => this.since.set(id, Math.min(this.since.get(id) ?? Infinity, ts))

    let prev: Pick<HealthRow, 'camera_id' | 'ts' | 'online'> | undefined
    const close = () => {
      if (prev?.online && now - prev.ts <= near) push(of(prev.camera_id).confirmed, prev.ts, now)
    }
    for (const h of db.all<Pick<HealthRow, 'camera_id' | 'ts' | 'online'>>('SELECT camera_id, ts, online FROM health WHERE ts <= ? ORDER BY camera_id, ts', now)) {
      if (prev && prev.camera_id !== h.camera_id) close()
      if (prev?.camera_id === h.camera_id) {
        if (prev.online && h.online && h.ts - prev.ts <= near) push(of(h.camera_id).confirmed, prev.ts, h.ts)
      } else seen(h.camera_id, h.ts)
      prev = h
    }
    close()
    for (const o of db.all<OutageRow>('SELECT * FROM outages ORDER BY camera_id, start_ts')) {
      push(of(o.camera_id).outage, o.start_ts, o.end_ts ?? now)
      seen(o.camera_id, o.start_ts)
    }
    let last: { camera_id: number; ts: number } | undefined
    // Online checks count too: a quiet camera on a night when this Mac slept would otherwise look unknown every morning.
    for (const e of db.all<{ camera_id: number; ts: number }>("SELECT camera_id, ts FROM events WHERE kind NOT LIKE 'on_demand%' AND ts <= ?1 UNION SELECT camera_id, ts FROM health WHERE online = 1 AND ts <= ?1 ORDER BY camera_id, ts", now)) {
      if (last?.camera_id === e.camera_id) {
        if (e.ts - last.ts <= INFER_MAX_GAP) push(of(e.camera_id).inferred, last.ts, e.ts)
      } else seen(e.camera_id, e.ts)
      last = e
    }
  }

  /** Consecutive spans that fill [from, to] exactly. */
  spans(cameraId: number, from: number, to: number): Span[] {
    const l = this.layers.get(cameraId)
    const out: Span[] = []
    if (to <= from) return out
    const add = (start: number, end: number, state: CoverageState) => {
      const p = out.at(-1)
      if (p?.state === state) p.end = end
      else out.push({ start, end, state })
    }
    if (!l) return [{ start: from, end: to, state: 'uncertain' }]
    const parts = PRIORITY.map((state) => ({ state, list: l[state as 'confirmed'].filter(([a, b]) => b > from && a < to) }))
    const cuts = new Set([from, to])
    for (const { list } of parts) for (const [a, b] of list) cuts.add(Math.max(from, a)).add(Math.min(to, b))
    const at = parts.map(() => 0)
    const sorted = [...cuts].sort((a, b) => a - b)
    for (let i = 0; i + 1 < sorted.length; i++) {
      const [a, b] = [sorted[i] as number, sorted[i + 1] as number]
      let state: CoverageState = 'uncertain'
      for (const [k, { state: s, list }] of parts.entries()) {
        while ((list[at[k] as number]?.[1] ?? Infinity) <= a) at[k] = (at[k] as number) + 1
        if (state === 'uncertain' && (list[at[k] as number]?.[0] ?? Infinity) <= a) state = s
      }
      add(a, b, state)
    }
    return out
  }

  /** Milliseconds in which the camera was working, or probably was, in each of the hours starting at `hours`. */
  observed(cameraId: number, hours: number[]): Float64Array {
    const out = new Float64Array(hours.length)
    const first = hours[0]
    if (first === undefined) return out
    let i = 0
    const end = Math.min((hours.at(-1) as number) + HOUR, this.now)
    for (const s of this.spans(cameraId, first, end)) {
      if (s.state !== 'confirmed' && s.state !== 'inferred') continue
      while (i > 0 && (hours[i] as number) > s.start) i--
      while (i < hours.length && (hours[i] as number) + HOUR <= s.start) i++
      for (let k = i; k < hours.length && (hours[k] as number) < s.end; k++) {
        out[k] = (out[k] as number) + Math.min(s.end, (hours[k] as number) + HOUR) - Math.max(s.start, hours[k] as number)
        i = k
      }
    }
    return out
  }

  /** Share of a period in each state, counted from the camera's first appearance. */
  shares(cameraId: number, from: number, to: number): Record<CoverageState, number> & { hours: number } {
    const start = Math.max(from, this.since.get(cameraId) ?? to)
    const total = Math.max(0, to - start)
    const r = { confirmed: 0, outage: 0, inferred: 0, uncertain: 0, hours: total / HOUR }
    if (total) for (const s of this.spans(cameraId, start, to)) r[s.state] += (s.end - s.start) / total
    return r
  }

  stateAt(cameraId: number, ts: number): CoverageState {
    return this.spans(cameraId, ts, ts + 1)[0]?.state ?? 'uncertain'
  }
}

/** Periods in which this program did not run or could not reach Ring. Ring keeps recording; events are fetched later. */
export function agentGaps(db: AgentDb, from: number, to: number): GapRow[] {
  return db.all<GapRow>('SELECT kind, start_ts, end_ts FROM gaps WHERE end_ts > ? AND start_ts < ? ORDER BY start_ts', from, to)
}
