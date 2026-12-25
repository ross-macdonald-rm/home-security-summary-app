import { promises as fs } from 'node:fs'
import net from 'node:net'
import type { DateTime } from 'luxon'
import { RecordingTooLargeError, RingAuthError, type RingGateway } from '../ring/gateway.js'
import { describeError } from '../util/errors.js'
import { extractFrames, probeDurationSeconds, resolveFfmpeg, type MediaStore } from '../util/media.js'
import { cleanNote, nextForNote, NOTE_MODEL, NOTE_SOURCE, type NoteWriter } from './ai/notes.js'
import { analyseFrames, RECORDINGS_SCOPE } from './ai/analyse.js'
import type { VisionProvider } from './ai/provider.js'
import { Collector } from './collector.js'
import type { AgentConfig, ConfigStore } from './config.js'
import { DAY_MS, type AgentDb, type EventRow, type IncidentRow, type OutageRow } from './db.js'
import { Engine } from './engine.js'
import type { AgentLog } from './log.js'
import { nextForPictures, NIGHT_PICTURES_SCOPE } from './night.js'
import { ONLINE_SCOPE, OnlineCopy, type Published } from './online.js'
import { inQuietHours, type Message, type Notifier } from './notify.js'
import { Reporter, type ReportType } from './reports.js'
import { pickStills, type Still } from './stills.js'
import { CATEGORY_LABELS, type ScoreDetail } from './types.js'
import { buildDetector, maskFilter, type VisionOptions } from './vision/worker.js'

export type RingState = 'starting' | 'connected' | 'signed_out' | 'offline' | 'error'

export interface MediaTools {
  resolveFfmpeg: () => Promise<string | null>
  extractFrames: typeof extractFrames
  probeDuration: typeof probeDurationSeconds
  /** Finds the pictures that show what happened. Without it they are evenly spaced. */
  pickStills?: (ffmpeg: string, file: string, count: number, o: VisionOptions) => Promise<Still[]>
}

export interface AgentDeps {
  db: AgentDb
  config: ConfigStore
  timezone: string
  /** Returns null when nobody has signed in to Ring yet */
  connect: () => Promise<RingGateway | null>
  provider: (ai: AgentConfig['ai']) => VisionProvider | null
  notifier: Notifier
  media: MediaStore
  log: AgentLog
  backupsDir: string
  maxRecordingBytes: number
  now?: () => number
  isOnline?: () => Promise<boolean>
  tools?: MediaTools
  /** Writes a note about pictures, on this Mac. Unset: no notes. */
  writeNote?: NoteWriter
  /** Where the detector is built. Unset: pictures are evenly spaced. */
  visionDir?: string
  /** Run only part of the agent. Default: both, in one process. */
  components?: readonly Component[]
  /** Deletes benchmark recordings that have expired */
  purgeClips?: (days: number) => Promise<number>
  /** The key for sending reports to the online copy, if there is one */
  onlineKey?: () => Promise<string | null>
  /** The key in the private link, for the daily message if it was asked for */
  viewKey?: () => Promise<string | null>
  /** Called when the process should end so that launchd starts a fresh one */
  restart?: (reason: string) => void
}

/** Can Ring be reached at all? Asked first, because ring-client-api retries forever when it cannot. */
function ringReachable(): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: 'api.ring.com', port: 443, timeout: 8000 })
    const done = (ok: boolean) => {
      s.destroy()
      resolve(ok)
    }
    s.once('connect', () => done(true))
    s.once('timeout', () => done(false))
    s.once('error', () => done(false))
  })
}

class OfflineError extends Error {
  override name = 'OfflineError'
}

interface Task {
  name: string
  next: number
  failures: number
  /** Returns the delay in ms until the next run */
  run: () => Promise<number>
}

const MIN = 60_000
/** Bold-looking letters, because iMessage gives scripts no way to set bold text. */
const HOME_ALERT = '🤖🚨 𝗛𝗼𝗺𝗲 𝗔𝗹𝗲𝗿𝘁:'
const HOME_SUMMARY = '🤖🏠 𝗛𝗼𝗺𝗲 𝗦𝘂𝗺𝗺𝗮𝗿𝘆:'
/** People seen closer together than this are one visit. */
const VISIT_GAP = 10 * MIN
/** After the Mac has been asleep, an older night alert is no longer useful. */
const NIGHT_MAX_AGE = 30 * MIN
/** Waits before each new try at a recording that failed. The first three fit in the hour that the daily message waits for pictures. */
const PICTURE_RETRIES = [5 * MIN, 15 * MIN, 30 * MIN, 120 * MIN]
/** Silence longer than this means the program was not running, or the Mac was asleep. */
const GAP_MS = 5 * MIN

/** The two halves of the agent. They share only the database, so they can also run as separate processes. */
export const COMPONENTS = ['collector', 'analytics'] as const
export type Component = (typeof COMPONENTS)[number]

export class Agent {
  readonly engine: Engine
  readonly reporter: Reporter
  private readonly collector: Collector
  private readonly tasks: Task[]
  private readonly now: () => number
  private readonly tools: MediaTools
  private gateway?: RingGateway
  private unsubscribe?: () => void
  private timer?: NodeJS.Timeout
  private watchdog?: NodeJS.Timeout
  private running?: string
  private stuckChecks = 0
  private stopped = false
  private idle: Promise<void> = Promise.resolve()
  private alive = 0
  private saved = 0
  private readonly heart: string
  private readonly noteFailures = new Map<string, number>()
  /** Recordings that failed and will be tried again. A restart forgets them, which only means a few more tries. */
  private readonly pictureRetries = new Map<string, { failures: number; at: number }>()
  private nightRetryAt = 0
  private dailyRetryAt = 0

  constructor(private readonly d: AgentDeps) {
    this.now = d.now ?? Date.now
    this.tools = d.tools ?? { resolveFfmpeg, extractFrames, probeDuration: probeDurationSeconds, ...(d.visionDir && process.platform === 'darwin' ? { pickStills: async (ffmpeg, file, count, o) => pickStills(ffmpeg, await buildDetector(d.visionDir as string), file, count, o) } : {}) }
    const cfg = () => d.config.value
    this.engine = new Engine(d.db, cfg, d.timezone, this.now)
    this.reporter = new Reporter(d.db, this.engine, cfg, this.now)
    this.collector = new Collector(d.db, () => this.gateway as RingGateway, cfg, this.now)
    const online = new OnlineCopy({ db: d.db, engine: this.engine, config: cfg, key: d.onlineKey ?? (async () => null), now: this.now })
    const at = (part: Component, name: string, delay: number, run: () => Promise<number>) => ({ part, name, next: this.now() + delay, failures: 0, run })
    const parts = d.components ?? COMPONENTS
    this.heart = parts.includes('collector') ? 'heartbeat' : 'heartbeat:analytics'
    this.tasks = [
      at('collector', 'status', 0, () => this.taskStatus()),
      at('collector', 'events', 0, () => this.taskEvents()),
      at('collector', 'backfill', 1000, () => this.taskBackfill()),
      at('analytics', 'analyse', 0, () => this.taskAnalyse()),
      at('analytics', 'enrich', 30_000, () => this.taskEnrich()),
      at('analytics', 'notes', 45_000, () => this.taskNotes()),
      at('analytics', 'patterns', 2 * MIN, () => this.taskPatterns()),
      at('analytics', 'reports', 20_000, () => this.taskReports()),
      at('analytics', 'online', 40_000, async () => (this.collector.backfillPending() ? MIN : online.run())),
      at('analytics', 'upkeep', 5 * MIN, () => this.taskUpkeep()),
    ].filter((t) => parts.includes(t.part))
  }

  /* ---- lifecycle ---- */

  start(): void {
    if (!this.d.db.getState('installed_at')) this.d.db.setState('installed_at', this.now())
    this.d.db.setState('started_at', this.now())
    if (this.heart === 'heartbeat') this.setRing('starting')
    this.d.db.audit('agent', 'agent.started', `pid ${process.pid}${this.d.components ? `, ${this.d.components.join(' and ')} only` : ''}`, this.now())
    this.d.log.info('agent.started', { pid: process.pid })
    this.timer = setInterval(() => {
      this.beat()
      if (!this.running) this.idle = this.runDue()
    }, 1000)
    this.watchdog = setInterval(() => this.checkHealth(), MIN)
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearInterval(this.timer)
    clearInterval(this.watchdog)
    await Promise.race([this.idle, new Promise((r) => setTimeout(r, 8000).unref())])
    this.dropGateway()
    this.d.db.audit('agent', 'agent.stopped', '', this.now())
    this.d.log.info('agent.stopped')
  }

  /** Note that the program is alive, and record it when it was not: after a stop, a crash or a sleeping Mac. */
  private beat(): void {
    const now = this.now()
    const prev = this.alive || Number(this.d.db.getState(this.heart) ?? 0)
    if (prev && now - prev > GAP_MS && this.heart === 'heartbeat') this.d.db.run("INSERT INTO gaps (kind, start_ts, end_ts) VALUES ('agent', ?, ?)", prev, now)
    this.alive = now
    if (now - this.saved < 15_000 && now >= this.saved) return
    this.saved = now
    this.d.db.setState(this.heart, now)
  }

  /** Run every task that is due, one at a time. A failing task backs off without holding up the others. */
  async runDue(): Promise<void> {
    this.beat()
    for (const t of this.tasks) {
      if (this.stopped) return
      if (t.next > this.now()) continue
      this.running = t.name
      this.stuckChecks = 0
      try {
        const delay = await t.run()
        t.failures = 0
        t.next = this.now() + delay
      } catch (e) {
        t.failures++
        const wait = Math.min(15 * MIN, 30_000 * 2 ** Math.min(t.failures - 1, 6)) * (0.8 + Math.random() * 0.4)
        t.next = this.now() + wait
        await this.handleFailure(t.name, e as Error, wait)
      } finally {
        this.running = undefined
      }
    }
  }

  private async handleFailure(task: string, e: Error, wait: number): Promise<void> {
    const before = this.d.db.getState('ring_state')
    if (e instanceof OfflineError) this.setRing('offline', e.message)
    else if (e instanceof RingAuthError) {
      this.setRing('signed_out', e.message)
      // Build a fresh connection next time, so that signing in again is noticed without a restart.
      this.dropGateway()
      await this.notifyOnce('system:signed-out', 24 * 60, { title: 'Ring agent needs you to sign in', body: 'Monitoring is paused because Ring rejected the saved sign-in. In the ring-mcp folder, run: npm run auth' })
    } else if (['events', 'status', 'backfill'].includes(task)) this.setRing('error', e.message)
    const quiet = e instanceof OfflineError && before === 'offline'
    if (!quiet) this.d.log.warn('task.failed', { task, error: e.message, retryInSeconds: Math.round(wait / 1000) })
  }

  private checkHealth(): void {
    // Counts its own ticks rather than elapsed time, so a sleeping Mac is not mistaken for a hang.
    if (this.running && ++this.stuckChecks >= 15) return this.d.restart?.(`task "${this.running}" was stuck`)
    const rss = Math.round(process.memoryUsage().rss / 1048576)
    if (rss > this.d.config.value.limits.maxRssMb) this.d.restart?.(`memory use reached ${rss} MB`)
  }

  private setRing(state: RingState, error = ''): void {
    if (this.d.db.getState('ring_state') !== state) {
      this.d.db.setState('ring_state', state)
      this.d.db.setState('ring_state_since', this.now())
      const lost = Number(this.d.db.getState('ring_lost_at') ?? 0)
      if (state === 'connected') {
        if (lost && this.now() - lost > GAP_MS) this.d.db.run("INSERT INTO gaps (kind, start_ts, end_ts) VALUES ('ring', ?, ?)", lost, this.now())
        this.d.db.setState('ring_lost_at', 0)
      } else if (state !== 'starting' && !lost) this.d.db.setState('ring_lost_at', Number(this.d.db.getState('last_event_poll') ?? 0) || this.now())
      if (state !== 'starting') this.d.db.audit('agent', 'ring.state', state, this.now())
    }
    this.d.db.setState('ring_error', error)
  }

  private dropGateway(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    void this.gateway?.disconnect().catch(() => undefined)
    this.gateway = undefined
  }

  private async ring(): Promise<RingGateway> {
    if (!(await (this.d.isOnline ?? ringReachable)())) throw new OfflineError('Ring cannot be reached (no network?)')
    if (!this.gateway) {
      const g = await this.d.connect()
      if (!g) throw new RingAuthError('No Ring sign-in is stored')
      this.gateway = g
      if (this.d.config.value.collection.usePush) this.unsubscribe = g.onActivity?.(() => this.expedite())
    }
    return this.gateway
  }

  /** Ring signalled activity: fetch events shortly, leaving time for Ring to classify and record. */
  private expedite(): void {
    const t = this.tasks.find((x) => x.name === 'events')
    if (t && !t.failures) t.next = Math.min(t.next, this.now() + 20_000)
  }

  /* ---- tasks ---- */

  private async taskEvents(): Promise<number> {
    const { db, config } = this.d
    if (await config.reloadIfChanged()) {
      this.d.log.info('config.reloaded')
      this.engine.invalidate()
    }
    await this.ring()
    const changed = await this.collector.pollEvents()
    this.setRing('connected')
    if (changed.length) {
      const oldest = Math.min(...changed.map((id) => db.event(id)?.ts ?? this.now()))
      // Hand over through the database, so that analysis may run in another process.
      db.queueAnalysis(oldest)
      this.d.log.info('events.collected', { count: changed.length })
      const analyse = this.tasks.find((t) => t.name === 'analyse')
      if (analyse && !analyse.failures) analyse.next = this.now()
    }
    return config.value.collection.eventPollSeconds * 1000
  }

  /** Group, score and alert on whatever the collector brought in. */
  private async taskAnalyse(): Promise<number> {
    const { db, config } = this.d
    // With the collector in the same process, it has just reloaded the settings.
    if (this.d.components && (await config.reloadIfChanged())) this.engine.invalidate()
    if (db.getState('rebuild_wanted') === '1') {
      // The first pass groups events into incidents; the second scores them against the finished baseline.
      this.rebuild()
      db.setState('rebuild_wanted', 0)
    }
    const from = db.takeAnalysis()
    if (from) {
      try {
        this.engine.refresh(from)
      } catch (e) {
        db.queueAnalysis(from)
        throw e
      }
      await this.alertIncidents()
    }
    await this.alertNight()
    await this.dailyMessage()
    return 10_000
  }

  private async taskBackfill(): Promise<number> {
    if (!this.collector.backfillPending()) return 10 * MIN
    await this.ring()
    if (await this.collector.backfillStep()) {
      if (this.collector.backfillPending()) return this.d.config.value.collection.backfillPageDelayMs
      this.d.db.setState('rebuild_wanted', 1)
      const analyse = this.tasks.find((t) => t.name === 'analyse')
      if (analyse) analyse.next = this.now()
      const n = this.d.db.get<{ n: number }>('SELECT count(*) AS n FROM events')?.n
      this.d.log.info('backfill.completed', { events: n })
    }
    return 10 * MIN
  }

  rebuild(): void {
    for (let pass = 0; pass < 2; pass++) {
      this.engine.invalidate()
      this.engine.refreshAll()
    }
    this.engine.updatePatterns()
  }

  private async taskStatus(): Promise<number> {
    await this.ring()
    await this.collector.pollStatus()
    await this.alertOutages()
    return this.d.config.value.collection.statusPollSeconds * 1000
  }

  private async taskPatterns(): Promise<number> {
    if (this.collector.backfillPending()) return MIN
    for (const p of this.engine.updatePatterns()) {
      this.d.log.info('pattern.found', { key: p.key, severity: p.severity })
      if (p.severity !== 'high' || p.type === 'camera_outage') continue
      // The event itself is alerted on separately; a pattern is announced once a day at most.
      if (this.quietNow()) this.d.notifier.hold({ key: `pattern:${p.key}`, title: p.title, body: p.detail }, 'quiet hours')
      else await this.notifyOnce(`pattern:${p.key}`, 24 * 60, { title: 'Pattern to review', body: `${p.title}. ${p.detail}` })
    }
    return 15 * MIN
  }

  private async taskReports(): Promise<number> {
    const { db, config } = this.d
    const r = config.value.reports
    const now = this.engine.clock.dt(this.now())
    const on = (d: DateTime, t: string) => d.set({ hour: Number(t.slice(0, 2)), minute: Number(t.slice(3)), second: 0, millisecond: 0 })
    const latest = (first: DateTime, step: { days?: number; weeks?: number; months?: number }) => (first > now ? first.minus(step) : first)
    const due: Array<[ReportType, DateTime]> = [
      ['daily', latest(on(now, r.dailyAt), { days: 1 })],
      ['weekly', latest(on(now.set({ weekday: r.weeklyDay as 1 | 2 | 3 | 4 | 5 | 6 | 7 }), r.weeklyAt), { weeks: 1 })],
      ['monthly', latest(on(now.startOf('month'), r.monthlyAt), { months: 1 })],
    ]
    const installed = Number(db.getState('installed_at') ?? this.now())
    for (const [type, at] of due) {
      const key = `report_done:${type}`
      // A report missed while the Mac slept is made on waking, but nothing is back-dated to before installation.
      if (at.toMillis() < installed || Number(db.getState(key) ?? 0) >= at.toMillis()) continue
      // After waking, catch up on events first.
      if (Number(db.getState('last_event_poll') ?? 0) < at.toMillis() && now.diff(at).toMillis() < 2 * 60 * MIN) continue
      await this.makeReport(type, at)
      db.setState(key, at.toMillis())
    }
    return 30_000
  }

  async makeReport(type: ReportType, at?: DateTime): Promise<string> {
    this.engine.updatePatterns()
    const report = this.reporter.build(type, at)
    this.d.db.saveReport({ id: report.id, type, start: report.start, end: report.end, body: report }, this.now())
    this.d.db.audit('agent', 'report.created', report.id, this.now())
    this.d.log.info('report.created', { id: report.id })
    if (at && this.d.config.value.notifications.reportReady) {
      await this.d.notifier.send({ key: `report:${report.id}`, title: report.title, body: report.summary.join(' ') })
    }
    return report.id
  }

  private async taskUpkeep(): Promise<number> {
    const { db, config, log } = this.d
    if (this.now() - Number(db.getState('last_upkeep') ?? 0) < DAY_MS) return 30 * MIN
    const removed = db.applyRetention(config.value.retention, this.now())
    await this.d.media.purgeExpired()
    await this.d.purgeClips?.(config.value.vision.clipDays)
    const file = await db.backupTo(this.d.backupsDir, config.value.retention.backupsKept, this.engine.clock.dt(this.now()).toFormat('yyyy-MM-dd-HHmm'))
    const audit = db.verifyAudit()
    if (!audit.ok) log.error('audit.broken', { at: audit.brokenAt })
    // Let feedback and the updated baseline flow into recent scores.
    this.engine.invalidate()
    if (!this.collector.backfillPending()) this.engine.refresh(this.now() - 7 * DAY_MS)
    db.setState('last_upkeep', this.now())
    db.setState('last_backup', file ? this.now() : 0)
    db.audit('agent', 'upkeep', JSON.stringify(removed), this.now())
    log.info('upkeep.done', { removed, backup: Boolean(file), auditOk: audit.ok })
    return 30 * MIN
  }

  /** The pictures to keep from a recording. Evenly spaced ones are better than none if the detector fails. */
  private async stills(ffmpeg: string, file: string, camera: string, duration: number | null): Promise<Still[]> {
    const { media, vision, cameras } = this.d.config.value
    const masks = cameras[camera]?.masks ?? []
    try {
      const picked = await this.tools.pickStills?.(ffmpeg, file, media.framesPerEvent, { ...vision, masks, zones: [] })
      if (picked?.length) return picked
    } catch (e) {
      this.d.log.warn('stills.failed', { error: (e as Error).message })
    }
    return this.tools.extractFrames(ffmpeg, file, media.framesPerEvent, duration, 60_000, maskFilter(masks))
  }

  /** Note why a recording gave no pictures, and plan another try. After the last one the event is left without. */
  private pictureFailed(e: EventRow, err: unknown): void {
    const { db, log } = this.d
    const failures = (this.pictureRetries.get(e.id)?.failures ?? 0) + 1
    const wait = err instanceof RecordingTooLargeError ? undefined : PICTURE_RETRIES[failures - 1]
    const facts = { eventId: e.id, camera: e.camera_name, at: this.engine.clock.dateTime(e.ts), tries: failures, error: describeError(err) }
    if (wait === undefined) {
      this.pictureRetries.delete(e.id)
      db.run('UPDATE events SET media_at = ? WHERE id = ?', this.now(), e.id)
      log.error('pictures.gave_up', facts)
      return
    }
    this.pictureRetries.set(e.id, { failures, at: this.now() + wait })
    log.warn('pictures.failed', { ...facts, retryInMinutes: wait / MIN })
  }

  /** Fetch one recording that deserves a closer look, keep a few frames, and analyse them if allowed. */
  private async taskEnrich(): Promise<number> {
    const { db, config, log } = this.d
    const { media, ai, retention } = config.value
    if (!db.hasConsent(RECORDINGS_SCOPE, 'ring') || this.collector.backfillPending()) return 5 * MIN
    const now = this.now()
    const used = db.get<{ n: number }>('SELECT count(*) AS n FROM events WHERE media_at > ?', now - DAY_MS)?.n ?? 0
    if (used >= media.maxPerDay) return 10 * MIN
    const allowed = this.engine.cameras().filter((c) => c.imagery).map((c) => c.id)
    const waiting = [...this.pictureRetries].filter(([, r]) => r.at > now).map(([id]) => id)
    const unusual = db.get<EventRow>(
      `SELECT * FROM events WHERE ts > ? AND score >= ? AND media_at IS NULL AND duplicate_of IS NULL AND recording_status = 'ready'
         AND coalesce(label, 'review') <> 'routine' AND camera_id IN (SELECT value FROM json_each(?))
         AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY score DESC, ts DESC LIMIT 1`,
      now - DAY_MS, media.minScore, JSON.stringify(allowed), JSON.stringify(waiting),
    )
    // Most nights have nothing unusual, so the pictures for the dashboard have a permission and a limit of their own.
    const e = unusual ?? (db.hasConsent(NIGHT_PICTURES_SCOPE, 'ring') ? nextForPictures(db, this.engine, config.value, now, waiting) : undefined)
    if (!e) return MIN
    const ffmpeg = await this.tools.resolveFfmpeg()
    if (!ffmpeg) return 60 * MIN

    const gateway = await this.ring()
    const file = await this.d.media.newPath('agent', 'mp4')
    let frames: Still[]
    try {
      await gateway.downloadRecording(e.camera_id, e.id, file, this.d.maxRecordingBytes)
      const duration = await this.tools.probeDuration(ffmpeg, file)
      frames = await this.stills(ffmpeg, file, e.camera_name, duration)
      if (!frames.length) throw new Error('No pictures could be read from the recording')
      db.run('UPDATE events SET media_at = ?, duration_s = coalesce(duration_s, ?) WHERE id = ?', now, duration, e.id)
    } catch (err) {
      // Signed out: no recording would work, so the whole task waits instead of using up this one's tries.
      if (err instanceof RingAuthError) throw err
      this.pictureFailed(e, err)
      return MIN
    } finally {
      // Only the frames are kept, encrypted. The video stays in your Ring account.
      await fs.rm(file, { force: true })
    }
    const failures = this.pictureRetries.get(e.id)?.failures
    this.pictureRetries.delete(e.id)
    if (failures) log.info('pictures.recovered', { eventId: e.id, camera: e.camera_name, tries: failures + 1 })
    if (retention.imageDays > 0 && frames.length) {
      db.tx(() => {
        db.run('DELETE FROM images WHERE event_id = ?', e.id)
        for (const f of frames) db.addImage(e.id, f.offsetSeconds, f.jpeg, now, f.best)
      })
    }
    db.audit('agent', 'recording.fetched', `event ${e.id}, ${e.camera_name}, ${frames.length} frame(s) kept`, now)

    const provider = this.d.provider(ai)
    if (provider && frames.length && (e.score ?? 0) >= ai.minScore) {
      try {
        const t = this.engine.clock.local(e.ts)
        const context = `Camera: residential ${this.engine.cameras().find((c) => c.id === e.camera_id)?.is_doorbell ? 'video doorbell' : 'outdoor camera'}. Local hour: ${t.hour}:00. Ring's automatic tag: ${e.ring_type ?? 'none'}.`
        const o = await analyseFrames(db, provider, ai, e.id, { frames, context }, this.now())
        if (o) {
          db.addObservation(e.id, 'image-ai', provider.model, { category: o.category, confidence: o.confidence, people: o.people_count, behaviours: o.behaviours }, this.now())
          db.setAnalysis(e.id, { behaviours: o.behaviours, description: [o.description, o.uncertainty].filter(Boolean).join(' '), model: provider.model }, this.now())
          // Still frames can miss a person, and writing in the scene can mislead a model. So image
          // analysis may refine Ring's person tag to a delivery, but never explain the person away.
          const weaker = e.category === 'person' && o.category !== 'person' && o.category !== 'delivery'
          if (e.category_source !== 'user' && o.category !== 'unknown' && o.confidence >= 0.6 && !weaker) db.setCategory(e.id, o.category, o.confidence, 'ai')
        }
      } catch (err) {
        log.warn('ai.failed', { error: (err as Error).message })
      }
    }
    this.engine.refresh(e.ts, e.ts + 60 * MIN)
    await this.alertIncidents()
    return 5000
  }

  /** Write one note at a time, so that the other tasks run in between. Notes are only for reading. */
  private async taskNotes(): Promise<number> {
    const { db, config, log, writeNote } = this.d
    if (!config.value.ai.notes || !writeNote) return 5 * MIN
    const e = nextForNote(db, this.engine, config.value, this.now())
    if (!e) return MIN
    const pictures = db.imagesFor(e.id).flatMap((i) => {
      const jpeg = db.image(i.id)
      return jpeg ? [{ offsetSeconds: i.offset_s, jpeg }] : []
    })
    let text = ''
    try {
      text = cleanNote(await writeNote(pictures, this.engine.clock.time(e.ts)))
    } catch (err) {
      // Two tries, then go without: one difficult picture must not hold up the rest.
      const failures = (this.noteFailures.get(e.id) ?? 0) + 1
      this.noteFailures.set(e.id, failures)
      if (failures < 2) throw err
      log.warn('note.skipped', { error: (err as Error).message })
    }
    db.addObservation(e.id, NOTE_SOURCE, NOTE_MODEL, { text }, this.now())
    db.audit('agent', 'ai.note', `event ${e.id}, ${pictures.length} image(s), on this computer`, this.now())
    return 5000
  }

  /* ---- alerts ---- */

  private quietNow(): boolean {
    return inQuietHours(this.engine.clock.time(this.now()), this.d.config.value.notifications.quietHours)
  }

  private async notifyOnce(key: string, cooldownMinutes: number, m: Omit<Message, 'key'>): Promise<void> {
    const last = this.d.notifier.lastSent(key)
    if (last !== null && this.now() - last < cooldownMinutes * MIN) return
    await this.d.notifier.send({ key, ...m })
  }

  private async alertIncidents(): Promise<void> {
    // Until history is loaded there is no "normal" to compare with.
    if (this.collector.backfillPending()) return
    const { db, notifier, config } = this.d
    const c = config.value.notifications
    const now = this.now()
    const rows = db.all<IncidentRow>(
      `SELECT * FROM incidents i WHERE score >= ? AND end_ts > ? AND NOT EXISTS (SELECT 1 FROM events e WHERE e.incident_id = i.id AND (e.alerted_at IS NOT NULL OR e.label = 'routine')) ORDER BY score DESC`,
      c.minScore, now - c.maxAgeMinutes * MIN,
    )
    for (const i of rows) {
      const e = i.top_event_id ? db.event(i.top_event_id) : undefined
      if (!e) continue
      const score = i.score ?? 0
      const subject = `event:${e.camera_id}:${e.category}:`
      const detail = e.score_json ? (JSON.parse(e.score_json) as ScoreDetail) : null
      const why = [...(detail?.components ?? [])].filter((x) => x.points > 0 && x.key !== 'location').sort((a, b) => b.points - a.points).slice(0, 2).map((x) => x.why)
      const m: Message = {
        key: `${subject}${i.id}`,
        title: `Unusual activity: ${e.camera_name}, ${this.engine.clock.time(e.ts)}`,
        body: `Ring reported: ${CATEGORY_LABELS[e.category].toLowerCase()}. ${why.join('. ')}. Score ${score} of 100 for how unusual this is. Check the recording in the Ring app.`,
        urgent: score >= c.quietOverrideScore,
      }
      const last = notifier.lastSent(subject)
      const held =
        this.quietNow() && score < c.quietOverrideScore ? 'quiet hours'
        : last !== null && now - last < c.cooldownMinutes * MIN ? 'cooldown'
        : notifier.sentSince(now - 60 * MIN, 'event:') >= c.maxPerHour ? 'hourly limit'
        : null
      if (held) notifier.hold(m, held)
      else if (!(await notifier.send(m))) continue // not delivered: try again at the next poll
      db.run('UPDATE events SET alerted_at = ? WHERE incident_id = ?', now, i.id)
    }
  }

  /** One alert per visit when Ring tags a person at night, whatever the score. */
  private async alertNight(): Promise<void> {
    const { db, notifier, config } = this.d
    const now = this.now()
    // Asked for on the command line, but sent from here, because macOS grants Messages to each program separately.
    if (db.getState('night_test') === '1') {
      db.setState('night_test', 0)
      await notifier.sendNight({ key: `night-test:${now}`, title: `${HOME_ALERT} This is a test`, body: 'Nothing has happened. This is an automatic message.' })
    }
    const c = config.value.notifications.night
    if (!c.enabled || !(c.to.length || c.pushover) || !c.cameras.length || this.collector.backfillPending() || now < this.nightRetryAt) return
    const covered = Number(db.getState('night_covered')) || 0
    const people = db
      .all<EventRow>("SELECT * FROM events WHERE ts > ? AND ts <= ? AND ring_category = 'person' AND duplicate_of IS NULL ORDER BY ts", Math.max(covered, now - NIGHT_MAX_AGE), now)
      .filter((e) => c.cameras.includes(e.camera_name) && inQuietHours(this.engine.clock.time(e.ts), c))
    let last = covered
    for (const e of people) {
      // Someone moving between cameras, or staying a while, is one visit.
      if (e.ts - last > VISIT_GAP) {
        const ok = await notifier.sendNight({ key: `night:${e.id}`, title: `${HOME_ALERT} Person on the ${e.camera_name} camera at ${this.engine.clock.time(e.ts)}`, body: "This is an automatic message, based on Ring's person tag. Check the recording in the Ring app." })
        if (!ok) {
          this.nightRetryAt = now + 2 * MIN
          return
        }
      }
      last = e.ts
      db.setState('night_covered', last)
    }
  }

  /** One iMessage each morning, after last night's report and its pictures are online. */
  private async dailyMessage(): Promise<void> {
    const { db, notifier, config } = this.d
    const { url } = config.value.online
    const c = config.value.notifications.daily
    const now = this.now()
    if (!c.enabled || !c.to.length || !url || !db.hasConsent(ONLINE_SCOPE, url) || now < this.dailyRetryAt) return
    const p = JSON.parse(db.getState('online_ready') ?? 'null') as Published | null
    const today = this.engine.clock.dt(now).toISODate()
    if (!p || p.date !== today) return
    const asked = db.getState('daily_message_now') === '1'
    const time = this.engine.clock.time(now)
    // By the afternoon it is no longer news, unless someone asks for it.
    if (!asked && (db.getState('daily_message') === today || time < c.after || time >= '12:00')) return
    const events = p.events === 0 ? 'No events' : `${p.events} event${p.events === 1 ? '' : 's'}`
    // A quiet night means little if a camera was off. Two are enough for a message; the page lists them all.
    const missed = p.missed ?? []
    const more = missed.length - 2
    const cameras = [...missed.slice(0, 2), ...(more > 0 ? [`${more} more ${more === 1 ? 'camera' : 'cameras'} may have missed something too.`] : [])]
    // The body is never logged, so the key stays out of the database.
    const key = c.privateLink ? await this.d.viewKey?.() : null
    const link = key ? `${url}/#${key}` : url
    const m = { key: `daily:${today}`, title: `${HOME_SUMMARY} Last night's report is ready`, body: [`${events}${p.events ? `, ${p.check || 'none'} worth checking` : ''}.`, ...cameras, link].join(' ') }
    if (!(await notifier.sendTexts(m, c.to))) {
      this.dailyRetryAt = now + 5 * MIN
      return
    }
    db.setState('daily_message', today as string)
    db.setState('daily_message_now', 0)
  }

  private async alertOutages(): Promise<void> {
    const { db, notifier, config } = this.d
    if (!config.value.notifications.cameraOutages) return
    const now = this.now()
    const cams = new Map(this.engine.cameras().map((c) => [c.id, c.name]))
    for (const o of db.all<OutageRow>('SELECT * FROM outages WHERE end_ts IS NULL AND notified_at IS NULL AND start_ts <= ?', now - config.value.patterns.outageMinutes * MIN)) {
      const name = cams.get(o.camera_id) ?? `Camera ${o.camera_id}`
      const m: Message = { key: `outage:${o.camera_id}`, title: `${name} is offline`, body: `Offline since about ${this.engine.clock.dateTime(o.start_ts)}. Nothing is being recorded there. Check its battery and Wi-Fi.` }
      const last = notifier.lastSent(m.key)
      // A camera with weak Wi-Fi drops in and out; one message every six hours is enough.
      if (last !== null && now - last < 6 * 60 * MIN) notifier.hold(m, 'cooldown')
      else if (this.quietNow()) continue // tell the user once quiet hours end
      else if (!(await notifier.send(m))) continue
      db.run('UPDATE outages SET notified_at = ? WHERE id = ?', now, o.id)
    }
  }
}
