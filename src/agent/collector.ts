import type { CameraStatus, RingEvent, RingGateway } from '../ring/gateway.js'
import { classifyFromRing } from './classify.js'
import type { AgentConfig } from './config.js'
import { DAY_MS, type AgentDb } from './db.js'

const PAGE = 50

/** Brings Ring data into the database. Everything is idempotent, so any step may be repeated after a failure. */
export class Collector {
  /** Position of an unfinished backfill, per location. Kept in memory: after a restart it simply walks the pages again. */
  /** Locations whose saved place in the history has worked during this run */
  private readonly resumed = new Set<string>()

  constructor(
    private readonly db: AgentDb,
    private readonly gateway: () => RingGateway,
    private readonly config: () => AgentConfig,
    private readonly now: () => number = Date.now,
  ) {}

  private store(events: RingEvent[]): string[] {
    const erased = JSON.parse(this.db.getState('erased') ?? '[]') as Array<{ start: number; end: number; cameraId: number | null }>
    const cutoff = this.now() - this.config().retention.eventDays * DAY_MS
    return this.db.tx(() => {
      const changed: string[] = []
      for (const e of events) {
        const ts = Date.parse(e.createdAt)
        if (!Number.isFinite(ts) || ts < cutoff) continue
        // Data removed on request must not come back from Ring's history.
        if (erased.some((x) => ts >= x.start && ts < x.end && (x.cameraId === null || x.cameraId === e.cameraId))) continue
        const c = classifyFromRing({ kind: e.kind, ringType: e.ringDetectionType, ringPerson: e.ringPersonDetected })
        const outcome = this.db.upsertEvent(
          { id: e.id, cameraId: e.cameraId, cameraName: e.cameraName, locationId: e.locationId, kind: e.kind, ts, ringType: e.ringDetectionType, ringPerson: e.ringPersonDetected, recordingStatus: e.recordingStatus, durationS: e.durationSeconds, ...c },
          this.now(),
        )
        if (outcome !== 'same') changed.push(e.id)
      }
      return changed
    })
  }

  async syncCameras(): Promise<void> {
    const cams = await this.gateway().listCameras()
    this.db.tx(() => {
      for (const c of cams) this.db.run('INSERT OR REPLACE INTO cameras VALUES (?, ?, ?, ?, ?, ?, ?)', c.id, c.name, c.locationId, c.locationName, c.kind, Number(c.isDoorbell), this.now())
    })
  }

  /**
   * Fetch what is new since the last complete poll. The marker moves only when the pages reached
   * back to it, so events from an outage or a sleeping Mac are caught up, never skipped.
   */
  async pollEvents(): Promise<string[]> {
    const c = this.config().collection
    const changed: string[] = []
    for (const loc of await this.gateway().listLocations()) {
      const key = `watermark:${loc.id}`
      const mark = this.db.getState(key)
      const until = mark ? Number(mark) - c.overlapMinutes * 60_000 : null
      let pageKey: string | undefined
      let newest = Number(mark ?? 0)
      for (let page = 0; ; page++) {
        const r = await this.gateway().getEvents({ locationId: loc.id, limit: PAGE, pageKey })
        changed.push(...this.store(r.events))
        const times = r.events.map((e) => Date.parse(e.createdAt))
        newest = Math.max(newest, ...times)
        // On the very first run one page is enough: the backfill collects the rest.
        if (until === null || !r.nextPageKey || Math.min(...times) < until) break
        if (page >= 100) {
          this.db.setState(`backfill:${loc.id}`, 'pending')
          break
        }
        pageKey = r.nextPageKey
      }
      this.db.setState(key, newest)
    }
    this.db.setState('last_event_poll', this.now())
    return changed
  }

  /** Load one page of older history. Returns false once every location is complete. */
  async backfillStep(): Promise<boolean> {
    for (const loc of await this.gateway().listLocations()) {
      if (this.db.getState(`backfill:${loc.id}`) === 'done') continue
      const place = `backfill_key:${loc.id}`
      const saved = this.db.getState(place)
      const pageKey = saved || undefined
      let r
      try {
        r = await this.gateway().getEvents({ locationId: loc.id, limit: PAGE, pageKey })
      } catch (e) {
        // The key may have expired; start again from the newest page next time.
        this.db.setState(place, '')
        this.resumed.delete(loc.id)
        throw e
      }
      if (pageKey && !this.resumed.has(loc.id) && !r.events.length) {
        // An empty page for a place saved by an earlier run may mean it expired, not that history ended.
        this.db.setState(place, '')
        return true
      }
      this.resumed.add(loc.id)
      this.store(r.events)
      const oldest = Math.min(...r.events.map((e) => Date.parse(e.createdAt)))
      if (!r.nextPageKey || oldest < this.now() - this.config().retention.eventDays * DAY_MS) {
        this.db.setState(`backfill:${loc.id}`, 'done')
        this.db.setState(place, '')
        this.db.audit('agent', 'backfill.completed', loc.name, this.now())
        return true
      }
      this.db.setState(place, r.nextPageKey)
      return true
    }
    return false
  }

  backfillPending(): boolean {
    const locations = this.db.all<{ location_id: string }>('SELECT DISTINCT location_id FROM cameras')
    return locations.length === 0 || locations.some((l) => this.db.getState(`backfill:${l.location_id}`) !== 'done')
  }

  async pollStatus(): Promise<void> {
    await this.syncCameras()
    const now = this.now()
    const statuses: CameraStatus[] = []
    for (const c of await this.gateway().listCameras()) statuses.push(await this.gateway().getCameraStatus(c.id))
    this.db.tx(() => {
      for (const s of statuses) {
        const id = s.camera.id
        this.db.run('INSERT OR REPLACE INTO health VALUES (?, ?, ?, ?, ?, ?, ?)', id, now, Number(s.online), s.battery.levelPercent, s.signal.rssi, s.health, JSON.stringify(s.healthReasons))
        const open = this.db.get<{ id: number }>('SELECT id FROM outages WHERE camera_id = ? AND end_ts IS NULL', id)
        if (!s.online && !open) {
          // On the first sighting, Ring's last health update is the best evidence of when it dropped off.
          const last = s.lastHealthUpdate ? Date.parse(s.lastHealthUpdate) : now
          this.db.run('INSERT INTO outages (camera_id, start_ts) VALUES (?, ?)', id, Math.min(now, last))
        } else if (s.online && open) this.db.run('UPDATE outages SET end_ts = ? WHERE id = ?', now, open.id)
      }
    })
    this.db.setState('last_status_poll', now)
  }
}
