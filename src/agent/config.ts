import { existsSync, promises as fs, readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

/**
 * Settings of the background agent. They live in one JSON file (0600) next to the database.
 * No secrets belong here: passwords, tokens and API keys are kept in the Keychain.
 */

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use HH:MM')
const hour = z.number().int().min(0).max(23)
/** iMessage phone numbers (+44…) or e-mail addresses */
const people = z.array(z.string().regex(/^(\+\d{8,15}|[^\s@]+@[^\s@]+\.[^\s@]+)$/, 'use +44… or an e-mail address')).max(4).default([])

/** outdoor: watches your property. window: indoors but looking out at public space. indoor: watches rooms. */
export const CAMERA_ROLES = ['outdoor', 'window', 'indoor'] as const
export type CameraRole = (typeof CAMERA_ROLES)[number]

const unit = z.number().min(0).max(1)
/** Rectangles as fractions of the picture, from the top left: they fit any resolution. */
const RectSchema = z.object({ x: unit, y: unit, w: unit, h: unit }).strict()
const ZoneSchema = RectSchema.extend({ name: z.string().trim().min(1).max(40) }).strict()

const CameraSettingsSchema = z.object({
  role: z.enum(CAMERA_ROLES).optional(),
  /** 0–1: how much activity here matters. Unset = default for the role. */
  sensitivity: z.number().min(0).max(1).optional(),
  /** May the agent fetch recordings from this camera (once recordings are authorised)? Unset = outdoor only. */
  imagery: z.boolean().optional(),
  /** Blacked out before any analysis and in every stored frame, e.g. a neighbour's window */
  masks: z.array(RectSchema).max(12).optional(),
  /** Named areas of interest. If any are set, detections elsewhere are not reported. */
  zones: z.array(ZoneSchema).max(12).optional(),
})
export type CameraAgentSettings = z.infer<typeof CameraSettingsSchema>

export const DEFAULT_WEIGHTS = {
  timeOfDay: 20,
  rarity: 25,
  frequency: 10,
  duration: 10,
  location: 10,
  crossCamera: 10,
  repetition: 10,
  behaviour: 15,
} as const
const weight = (n: number) => z.number().min(0).max(100).default(n)

export const NOTIFICATION_CHANNELS = ['macos', 'email', 'telegram', 'pushover'] as const
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number]

export const AgentConfigSchema = z.object({
  collection: z
    .object({
      eventPollSeconds: z.number().int().min(30).max(3600).default(120),
      statusPollSeconds: z.number().int().min(300).max(86_400).default(900),
      usePush: z.boolean().default(true),
      overlapMinutes: z.number().int().min(5).max(1440).default(60),
      backfillPageDelayMs: z.number().int().min(500).max(60_000).default(1000),
    })
    .prefault({}),
  retention: z
    .object({
      eventDays: z.number().int().min(7).max(365).default(90),
      imageDays: z.number().int().min(0).max(30).default(7),
      reportDays: z.number().int().min(7).max(1095).default(400),
      auditDays: z.number().int().min(30).max(1095).default(400),
      backupsKept: z.number().int().min(0).max(60).default(7),
    })
    .prefault({}),
  overnight: z.object({ startHour: hour.default(22), endHour: hour.default(6) }).prefault({}),
  cameras: z.record(z.string(), CameraSettingsSchema).default({}),
  incidents: z
    .object({
      sameCameraGapSeconds: z.number().int().min(10).max(1800).default(120),
      crossCameraGapSeconds: z.number().int().min(10).max(1800).default(90),
      maxMinutes: z.number().int().min(5).max(240).default(30),
    })
    .prefault({}),
  scoring: z
    .object({
      weights: z
        .object({
          timeOfDay: weight(DEFAULT_WEIGHTS.timeOfDay),
          rarity: weight(DEFAULT_WEIGHTS.rarity),
          frequency: weight(DEFAULT_WEIGHTS.frequency),
          duration: weight(DEFAULT_WEIGHTS.duration),
          location: weight(DEFAULT_WEIGHTS.location),
          crossCamera: weight(DEFAULT_WEIGHTS.crossCamera),
          repetition: weight(DEFAULT_WEIGHTS.repetition),
          behaviour: weight(DEFAULT_WEIGHTS.behaviour),
        })
        .prefault({}),
      reviewThreshold: z.number().int().min(1).max(100).default(45),
      highThreshold: z.number().int().min(1).max(100).default(65),
      minBaselineDays: z.number().int().min(3).max(60).default(14),
      learningCap: z.number().int().min(10).max(100).default(60),
      halfLifeDays: z.number().int().min(5).max(180).default(30),
    })
    .prefault({}),
  patterns: z
    .object({
      prolongedMinutes: z.number().min(1).max(120).default(5),
      repeatedNights: z.number().int().min(2).max(7).default(3),
      surgeZ: z.number().min(1.5).max(10).default(3.5),
      outageMinutes: z.number().int().min(5).max(1440).default(30),
    })
    .prefault({}),
  media: z
    .object({
      minScore: z.number().int().min(0).max(100).default(45),
      maxPerDay: z.number().int().min(0).max(200).default(100),
      framesPerEvent: z.number().int().min(1).max(6).default(4),
      /** Once these hours have passed, also fetch pictures of every event in them, whatever it scores */
      pictureHours: z.object({ startHour: z.number().int().min(0).max(23).default(0), endHour: z.number().int().min(0).max(23).default(6) }).prefault({}),
    })
    .prefault({}),
  ai: z
    .object({
      provider: z.enum(['none', 'ollama', 'anthropic', 'openai-compatible']).default('none'),
      model: z.string().max(100).default(''),
      baseUrl: z.url().optional(),
      minScore: z.number().int().min(0).max(100).default(45),
      maxCallsPerDay: z.number().int().min(0).max(500).default(20),
      maxCallsPerHour: z.number().int().min(0).max(100).default(6),
      timeoutSeconds: z.number().int().min(10).max(600).default(120),
      /** Write a short note under each night picture. Always by a model on this Mac, whatever `provider` says. */
      notes: z.boolean().default(false),
    })
    .prefault({}),
  notifications: z
    .object({
      channels: z.array(z.enum(NOTIFICATION_CHANNELS)).default(['macos']),
      minScore: z.number().int().min(1).max(100).default(65),
      cooldownMinutes: z.number().int().min(0).max(1440).default(30),
      maxPerHour: z.number().int().min(1).max(60).default(4),
      maxAgeMinutes: z.number().int().min(5).max(720).default(60),
      quietHours: z.object({ start: hhmm, end: hhmm }).nullable().default(null),
      quietOverrideScore: z.number().int().min(1).max(101).default(85),
      reportReady: z.boolean().default(true),
      cameraOutages: z.boolean().default(true),
      email: z
        .object({ host: z.string().min(1), port: z.number().int().min(1).max(65535).default(465), user: z.string().min(1), from: z.string().min(3), to: z.string().min(3) })
        .optional(),
      /** One alert per visit when Ring tags a person at night. Separate from the channels above, so nothing else is ever sent this way. */
      night: z
        .object({
          enabled: z.boolean().default(false),
          to: people,
          /** Also send to the owner's Pushover. An iMessage to yourself arrives without a sound. */
          pushover: z.boolean().default(false),
          /** Camera names */
          cameras: z.array(z.string().min(1).max(100)).max(20).default([]),
          start: hhmm.default('22:00'),
          end: hhmm.default('06:00'),
        })
        .prefault({}),
      /** One iMessage each morning, once last night's report is online. Never before `after`. */
      daily: z.object({ enabled: z.boolean().default(false), to: people, after: hhmm.default('07:00'), /** Send the private link, which opens on any phone, instead of the plain address */ privateLink: z.boolean().default(false) }).prefault({}),
      telegram: z.object({ chatId: z.string().regex(/^-?\d+$/) }).optional(),
    })
    .prefault({}),
  reports: z.object({ dailyAt: hhmm.default('07:00'), weeklyAt: hhmm.default('07:10'), weeklyDay: z.number().int().min(1).max(7).default(1), monthlyAt: hhmm.default('07:20') }).prefault({}),
  vision: z
    .object({
      /** Pictures examined per second of recording */
      fps: z.number().min(0.5).max(10).default(3),
      width: z.number().int().min(320).max(1920).default(960),
      minConfidence: z.number().min(0.05).max(0.95).default(0.4),
      concurrency: z.number().int().min(1).max(2).default(1),
      maxRssMb: z.number().int().min(100).max(2048).default(500),
      timeoutSeconds: z.number().int().min(10).max(600).default(90),
      /** Recordings per run */
      maxClips: z.number().int().min(1).max(100).default(25),
      /** Optional Core ML model for vehicles. Empty = people and animals only. */
      modelPath: z.string().max(500).default(''),
      /** Benchmark recordings are deleted after this many days */
      clipDays: z.number().int().min(1).max(60).default(14),
    })
    .prefault({}),
  dashboard: z.object({ enabled: z.boolean().default(true), port: z.number().int().min(1024).max(65535).default(8377) }).prefault({}),
  /** Address of the online copy. Set by `share on`, which also records the permission. */
  online: z.object({ url: z.union([z.literal(''), z.url({ protocol: /^https$/ })]).default(''), /** Also show the AI notes online */ notes: z.boolean().default(false) }).prefault({}),
  limits: z.object({ maxRssMb: z.number().int().min(150).max(4096).default(512), heapMb: z.number().int().min(96).max(2048).default(256) }).prefault({}),
})
export type AgentConfig = z.infer<typeof AgentConfigSchema>

/**
 * The subset the dashboard may change. Anything that decides where data goes (AI provider,
 * message recipients, recordings) can only be changed from the command line.
 */
export const DashboardPatchSchema = z
  .object({
    notifications: AgentConfigSchema.shape.notifications
      .unwrap()
      .pick({ minScore: true, cooldownMinutes: true, maxPerHour: true, quietHours: true, quietOverrideScore: true, reportReady: true, cameraOutages: true })
      .partial()
      .strict(),
    scoring: z.object({ reviewThreshold: z.number().int().min(1).max(100), highThreshold: z.number().int().min(1).max(100) }).partial().strict(),
    cameras: z.record(z.string().max(100), z.object({ role: z.enum(CAMERA_ROLES).optional(), sensitivity: z.number().min(0).max(1).optional(), masks: z.array(RectSchema).max(12).optional(), zones: z.array(ZoneSchema).max(12).optional() }).strict()),
  })
  .partial()
  .strict()
export type DashboardPatch = z.infer<typeof DashboardPatchSchema>

/** Demo data (mock mode) gets its own folder, so that it never mixes with real events. */
export function agentPaths({ stateDir, mock }: { stateDir: string; mock: boolean }) {
  const dir = path.join(stateDir, mock ? 'agent-mock' : 'agent')
  return {
    dir,
    config: path.join(dir, 'config.json'),
    db: path.join(dir, 'agent.db'),
    backups: path.join(dir, 'backups'),
    lock: path.join(dir, 'agent.lock'),
    log: path.join(dir, 'agent.log'),
    keyFile: path.join(dir, 'secrets'),
    bench: path.join(dir, 'bench'),
    vision: path.join(dir, 'vision'),
  }
}
export type AgentPaths = ReturnType<typeof agentPaths>

/** Holds the live settings; `value` is replaced as a whole on update, so readers always see a valid config. */
export class ConfigStore {
  value: AgentConfig
  private mtime = 0

  constructor(readonly file: string | null, initial?: z.input<typeof AgentConfigSchema>) {
    this.value = initial || !file ? AgentConfigSchema.parse(initial ?? {}) : ConfigStore.read(file)
  }

  private static read(file: string): AgentConfig {
    if (!existsSync(file)) return AgentConfigSchema.parse({})
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch (e) {
      throw new Error(`${file} is not valid JSON: ${(e as Error).message}`, { cause: e })
    }
    const parsed = AgentConfigSchema.safeParse(raw)
    if (!parsed.success) throw new Error(`Invalid settings in ${file}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
    return parsed.data
  }

  /** Pick up edits made by hand or by the CLI. An invalid file is reported and the current settings stay in force. */
  async reloadIfChanged(): Promise<boolean> {
    if (!this.file) return false
    const st = await fs.stat(this.file).catch(() => null)
    if (!st || st.mtimeMs === this.mtime) return false
    const first = this.mtime === 0
    this.mtime = st.mtimeMs
    const next = ConfigStore.read(this.file)
    const changed = JSON.stringify(next) !== JSON.stringify(this.value)
    this.value = next
    return changed && !first
  }

  async save(next: unknown): Promise<AgentConfig> {
    const value = AgentConfigSchema.parse(next)
    if (this.file) {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 })
      const tmp = `${this.file}.${process.pid}.tmp`
      await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
      await fs.rename(tmp, this.file)
      this.mtime = (await fs.stat(this.file)).mtimeMs
    }
    this.value = value
    return value
  }

  patch(p: DashboardPatch): Promise<AgentConfig> {
    const v = this.value
    const cameras = { ...v.cameras }
    for (const [name, c] of Object.entries(p.cameras ?? {})) cameras[name] = { ...cameras[name], ...c }
    return this.save({ ...v, notifications: { ...v.notifications, ...p.notifications }, scoring: { ...v.scoring, ...p.scoring }, cameras })
  }
}
