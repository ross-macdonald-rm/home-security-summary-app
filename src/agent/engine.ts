import { Analytics } from './analytics.js'
import { Baseline } from './baseline.js'
import { inferRole, ROLE_SENSITIVITY } from './classify.js'
import { Clock, isOvernight, nightOf } from './clock.js'
import type { AgentConfig, CameraRole } from './config.js'
import { Coverage } from './coverage.js'
import { DAY_MS, type AgentDb, type CameraRow, type EventRow, type OutageRow, type PatternRow } from './db.js'
import { buildIncidents, findDuplicates, type EventLite, type Incident } from './incidents.js'
import { detectPatterns, type Pattern } from './patterns.js'
import { scoreEvent } from './score.js'
import { isActivity, type Behaviour, type Category } from './types.js'

export interface CameraProfile extends CameraRow {
  role: CameraRole
  roleSource: 'configured' | 'inferred'
  sensitivity: number
  imagery: boolean
}

/** Turns stored events into incidents, baselines, scores and patterns. Pure analysis: it never talks to Ring or an AI. */
export class Engine {
  readonly clock: Clock
  private cached?: { at: number; baseline: Baseline }
  private covered?: { at: number; coverage: Coverage }
  private analysed?: { at: number; key: string; analytics: Analytics }

  constructor(
    private readonly db: AgentDb,
    private readonly config: () => AgentConfig,
    timezone: string,
    private readonly now: () => number = Date.now,
  ) {
    this.clock = new Clock(timezone)
  }

  cameras(): CameraProfile[] {
    const seen = new Map(
      this.db
        .all<{ camera_id: number; total: number; vehicles: number }>("SELECT camera_id, count(*) AS total, sum(lower(coalesce(ring_type, '')) = 'vehicle') AS vehicles FROM events WHERE kind = 'motion' GROUP BY camera_id")
        .map((r) => [r.camera_id, r]),
    )
    return this.db.all<CameraRow>('SELECT * FROM cameras ORDER BY name').map((c) => {
      const s = this.config().cameras[c.name] ?? {}
      const role = s.role ?? inferRole({ name: c.name, kind: c.kind, isDoorbell: c.is_doorbell === 1 }, seen.get(c.id) ?? { total: 0, vehicles: 0 })
      return { ...c, role, roleSource: s.role ? 'configured' : 'inferred', sensitivity: s.sensitivity ?? ROLE_SENSITIVITY[role], imagery: s.imagery ?? role === 'outdoor' }
    })
  }

  outages(): OutageRow[] {
    return this.db.all<OutageRow>('SELECT * FROM outages ORDER BY start_ts')
  }

  private lite(e: EventRow): EventLite {
    return { id: e.id, cameraId: e.camera_id, locationId: e.location_id, kind: e.kind, ts: e.ts, durationS: e.duration_s, category: e.category }
  }

  baseline(): Baseline {
    // Rebuilding takes a few hundred ms on 90 days of data; normal does not change by the minute.
    if (this.cached && this.now() - this.cached.at < 15 * 60_000) return this.cached.baseline
    const now = this.now()
    const events = this.db.all<{ camera_id: number; ts: number; category: Category; label: EventRow['label'] }>("SELECT camera_id, ts, category, label FROM events WHERE duplicate_of IS NULL AND kind NOT LIKE 'on_demand%'")
    const incidents = this.db.all<{ id: string; start_ts: number; end_ts: number; cameras: string; category: Category }>('SELECT * FROM incidents')
    const offlineDays = new Map<number, Set<number>>()
    for (const o of this.outages()) {
      const days = offlineDays.get(o.camera_id) ?? new Set<number>()
      offlineDays.set(o.camera_id, days)
      const end = o.end_ts ?? now
      for (let day = this.clock.local(o.start_ts).day; day <= this.clock.local(end).day; day++) {
        // Day boundaries in UTC are close enough to decide whether most of a day was missed.
        const missed = Math.min(end, (day + 1) * DAY_MS) - Math.max(o.start_ts, day * DAY_MS)
        if (missed > DAY_MS / 2) days.add(day)
      }
    }
    const { scoring, overnight } = this.config()
    const baseline = new Baseline(
      events.map((e) => ({ cameraId: e.camera_id, ts: e.ts, category: e.category, label: e.label })),
      incidents.map((i) => ({ id: i.id, start: i.start_ts, end: i.end_ts, cameras: JSON.parse(i.cameras) as number[], category: i.category, eventIds: [] })),
      now,
      this.clock,
      { halfLifeDays: scoring.halfLifeDays, overnight, offlineDays },
    )
    this.cached = { at: now, baseline }
    return baseline
  }

  invalidate(): void {
    this.cached = undefined
    this.covered = undefined
    this.analysed = undefined
  }

  /** Give events their local date and hour, once, so that SQL can group by them. */
  localise(): number {
    const zone = this.db.getState('local_zone')
    if (zone !== this.clock.zone) {
      this.db.run('UPDATE events SET local_day = NULL')
      this.db.setState('local_zone', this.clock.zone)
    }
    const rows = this.db.all<{ id: string; ts: number }>('SELECT id, ts FROM events WHERE local_day IS NULL')
    if (rows.length) {
      const set = this.db.sql.prepare('UPDATE events SET local_day = ?, local_hour = ? WHERE id = ?')
      this.db.tx(() => {
        for (const r of rows) {
          const t = this.clock.local(r.ts)
          set.run(t.day, t.hour, r.id)
        }
      })
    }
    return rows.length
  }

  coverage(): Coverage {
    if (!this.covered || this.now() - this.covered.at > 2 * 60_000) this.covered = { at: this.now(), coverage: new Coverage(this.db, this.now(), this.config().collection.statusPollSeconds) }
    return this.covered.coverage
  }

  /** `overnight` lets the reader explore other hours without changing the settings used for scoring. */
  analytics(overnight = this.config().overnight): Analytics {
    const newest = this.db.get<{ k: string }>("SELECT count(*) || ':' || coalesce(max(first_seen_at), 0) || ':' || coalesce(max(label_at), 0) AS k FROM events")?.k
    const key = `${newest}:${overnight.startHour}-${overnight.endHour}`
    if (!this.analysed || this.analysed.key !== key || this.now() - this.analysed.at > 2 * 60_000) {
      this.localise()
      this.analysed = { at: this.now(), key, analytics: new Analytics(this.db, this.clock, this.coverage(), this.cameras(), overnight) }
    }
    return this.analysed.analytics
  }

  /** Recompute duplicates, incidents and scores for a period. Safe to repeat. */
  refresh(from: number, until = Number.MAX_SAFE_INTEGER): { events: number; incidents: number } {
    this.localise()
    const cfg = this.config()
    // Widen the window so that no incident is cut in half at its edge.
    const margin = (cfg.incidents.maxMinutes * 60 + cfg.incidents.sameCameraGapSeconds) * 1000
    let start = from - margin
    let to = until
    for (;;) {
      const o = this.db.get<{ a: number | null; b: number | null }>('SELECT min(start_ts) AS a, max(end_ts) AS b FROM incidents WHERE (start_ts < ? AND end_ts >= ?) OR (start_ts < ? AND end_ts >= ?)', start, start, to, to)
      const [a, b] = [Math.min(start, o?.a ?? start), Math.max(to, (o?.b ?? 0) + 1)]
      if (a === start && b === to) break
      start = a
      to = b
    }
    const rows = this.db.eventsBetween(start, to)
    const cams = new Map(this.cameras().map((c) => [c.id, c]))
    const lites = rows.map((r) => this.lite(r))
    const dup = findDuplicates(lites)

    // Rain, insects and foliage tend to trigger a camera repeatedly without Ring seeing a person or vehicle.
    const byCamera = Map.groupBy(rows.filter((r) => isActivity(r.kind)), (r) => r.camera_id)
    const ruled: string[] = []
    for (const list of byCamera.values()) {
      for (const e of list) {
        if (e.category_source !== 'ring' || e.category !== 'unknown') continue
        const near = list.filter((x) => Math.abs(x.ts - e.ts) <= 30 * 60_000)
        if (near.length >= 4 && near.every((x) => x.category === 'unknown' || x.category === 'environmental')) ruled.push(e.id)
      }
    }

    const incidents = buildIncidents(lites, { ...cfg.incidents, roleOf: (id) => cams.get(id)?.role ?? 'outdoor' })
    this.db.tx(() => {
      for (const r of rows) {
        const d = dup.get(r.id) ?? null
        if (d !== r.duplicate_of) this.db.run('UPDATE events SET duplicate_of = ? WHERE id = ?', d, r.id)
      }
      for (const id of ruled) this.db.setCategory(id, 'environmental', 0.5, 'rule')
      this.db.run('DELETE FROM incidents WHERE start_ts >= ? AND start_ts < ?', start, to)
      this.db.run('UPDATE events SET incident_id = NULL WHERE ts >= ? AND ts < ?', start, to)
      for (const i of incidents) {
        this.db.run('INSERT OR REPLACE INTO incidents VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)', i.id, i.start, i.end, JSON.stringify(i.cameras), i.category, i.eventIds.length)
        for (const id of i.eventIds) this.db.run('UPDATE events SET incident_id = ? WHERE id = ?', i.id, id)
      }
    })
    this.scoreRange(start, to, incidents, cams)
    return { events: rows.length, incidents: incidents.length }
  }

  /** Re-score everything, a week at a time to keep memory use level. */
  refreshAll(): void {
    const first = this.db.get<{ ts: number | null }>('SELECT min(ts) AS ts FROM events')?.ts
    if (!first) return
    let from = first
    for (; from + 7 * DAY_MS < this.now(); from += 7 * DAY_MS) this.refresh(from, from + 7 * DAY_MS)
    this.refresh(from)
  }

  private feedbackIndex(): Map<string, { routine: number; unusual: number }> {
    const m = new Map<string, { routine: number; unusual: number }>()
    for (const e of this.db.all<Pick<EventRow, 'camera_id' | 'category' | 'ts' | 'label'>>("SELECT camera_id, category, ts, label FROM events WHERE label IN ('routine', 'unusual')")) {
      const k = this.fingerprint(e.camera_id, e.category, e.ts)
      const v = m.get(k) ?? { routine: 0, unusual: 0 }
      v[e.label as 'routine' | 'unusual']++
      m.set(k, v)
    }
    return m
  }
  /** "Similar" for feedback: same camera and category, same four-hour part of the day, weekday or weekend alike. */
  private fingerprint(camera: number, category: Category, ts: number): string {
    const t = this.clock.local(ts)
    return `${camera}|${category}|${Math.floor(t.hour / 4)}|${t.weekend}`
  }

  private scoreRange(start: number, to: number, incidents: Incident[], cams: Map<number, CameraProfile>): void {
    const cfg = this.config()
    const baseline = this.baseline()
    const feedback = this.feedbackIndex()
    const history = this.db.eventsBetween(start - 8 * DAY_MS, to).filter((e) => isActivity(e.kind) && !e.duplicate_of)
    // Events so far on each camera, oldest first, so that looking back stops at the end of the window.
    const soFar = new Map<number, EventRow[]>()
    const incidentOf = new Map(incidents.flatMap((i) => i.eventIds.map((id) => [id, i] as const)))
    const best = new Map<string, { score: number; id: string }>()

    this.db.tx(() => {
      for (const e of history) {
        const mates = soFar.get(e.camera_id) ?? []
        mates.push(e)
        soFar.set(e.camera_id, mates)
        if (e.ts < start) continue
        const cam = cams.get(e.camera_id)
        const inc = incidentOf.get(e.id)
        const t = this.clock.local(e.ts)
        const night = nightOf(t, cfg.overnight)
        const nights = new Set<number>()
        if (isOvernight(t.hour, cfg.overnight)) {
          for (let k = mates.length - 1; k >= 0; k--) {
            const x = mates[k] as EventRow
            if (x.ts < e.ts - 9 * DAY_MS) break
            const xt = this.clock.local(x.ts)
            if (x.ts >= e.ts || x.category !== e.category || x.label === 'routine' || !isOvernight(xt.hour, cfg.overnight)) continue
            const n = nightOf(xt, cfg.overnight)
            if (n < night && n >= night - 7) nights.add(n)
          }
        }
        let pastHour = 0
        for (let k = mates.length - 1; k >= 0 && (mates[k] as EventRow).ts > e.ts - 3_600_000; k--) pastHour++
        const fb = { ...(feedback.get(this.fingerprint(e.camera_id, e.category, e.ts)) ?? { routine: 0, unusual: 0 }) }
        // An event's own label is applied directly, not a second time as feedback.
        if (e.label === 'routine') fb.routine--
        if (e.label === 'unusual') fb.unusual--
        const detail = scoreEvent(
          {
            cameraId: e.camera_id,
            cameraName: e.camera_name,
            role: cam?.role ?? 'outdoor',
            sensitivity: cam?.sensitivity ?? ROLE_SENSITIVITY.outdoor,
            ts: e.ts,
            category: e.category,
            confidence: e.confidence,
            categorySource: e.category_source,
            behaviours: JSON.parse(e.behaviours) as Behaviour[],
            label: e.label,
            eventsPastHour: pastHour,
            // Only what had happened by this event, so that the first event of a visit is not scored as a long one.
            incidentSeconds: inc ? Math.max(e.duration_s ?? 0, (e.ts - inc.start) / 1000) : (e.duration_s ?? 0),
            incidentEvents: inc ? inc.eventIds.indexOf(e.id) + 1 : 1,
            incidentCameras: (inc?.cameras ?? [e.camera_id]).map((id) => cams.get(id)?.name ?? `Camera ${id}`),
            priorNights: nights.size,
            feedback: fb,
          },
          baseline,
          this.clock,
          { ...cfg.scoring, overnight: cfg.overnight, prolongedMinutes: cfg.patterns.prolongedMinutes },
        )
        this.db.setScore(e.id, detail)
        if (inc && detail.score >= (best.get(inc.id)?.score ?? -1)) best.set(inc.id, { score: detail.score, id: e.id })
      }
      for (const [id, b] of best) this.db.run('UPDATE incidents SET score = ?, top_event_id = ? WHERE id = ?', b.score, b.id, id)
    })
  }

  /** Update the list of patterns. Returns the ones that are new since the last run. */
  updatePatterns(): Pattern[] {
    const now = this.now()
    const cfg = this.config()
    const events = this.db.eventsBetween(now - 35 * DAY_MS, now + 60_000).filter((e) => isActivity(e.kind) && !e.duplicate_of)
    const byIncident = Map.groupBy(events, (e) => e.incident_id ?? '')
    const incidents = this.db.all<{ id: string; start_ts: number; end_ts: number; cameras: string; category: Category; score: number | null }>('SELECT * FROM incidents WHERE start_ts >= ?', now - 8 * DAY_MS)
    const found = detectPatterns({
      now,
      events: events.map((e) => ({ id: e.id, cameraId: e.camera_id, ts: e.ts, category: e.category, score: e.score ?? 0, label: e.label, behaviours: JSON.parse(e.behaviours) as Behaviour[] })),
      incidents: incidents
        // An incident the user has marked routine is settled.
        .filter((i) => !(byIncident.get(i.id) ?? []).some((e) => e.label === 'routine'))
        .map((i) => ({ id: i.id, start: i.start_ts, end: i.end_ts, cameras: JSON.parse(i.cameras) as number[], category: i.category, score: i.score ?? 0, eventIds: (byIncident.get(i.id) ?? []).map((e) => e.id) })),
      outages: this.outages().map((o) => ({ cameraId: o.camera_id, start: o.start_ts, end: o.end_ts })),
      cameras: this.cameras(),
      baseline: this.baseline(),
      clock: this.clock,
      usableDays: (id, from, to) => this.analytics().usableDays(id, from, to),
      config: { overnight: cfg.overnight, reviewThreshold: cfg.scoring.reviewThreshold, minBaselineDays: cfg.scoring.minBaselineDays, ...cfg.patterns },
    })
    return this.db.tx(() => {
      const known = this.db.all<PatternRow>('SELECT * FROM patterns WHERE active = 1')
      const active = new Set(known.map((p) => p.key))
      this.db.run('UPDATE patterns SET active = 0')
      for (const p of found) {
        this.db.run(
          `INSERT INTO patterns (key, type, severity, title, detail, evidence, first_seen, last_seen, active, facts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(key) DO UPDATE SET type = excluded.type, severity = excluded.severity, title = excluded.title, detail = excluded.detail, evidence = excluded.evidence, last_seen = excluded.last_seen, active = 1, facts = excluded.facts`,
          p.key, p.type, p.severity, p.title, p.detail, JSON.stringify(p.evidence), now, now, JSON.stringify(p.facts),
        )
        // A dismissed finding that stopped and has come back is worth another look.
        if (!active.has(p.key)) this.db.run('UPDATE patterns SET dismissed_at = NULL, first_seen = ? WHERE key = ? AND last_seen = ?', now, p.key, now)
      }
      return found.filter((p) => !active.has(p.key))
    })
  }
}
