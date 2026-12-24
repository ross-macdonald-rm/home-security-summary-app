import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'

/**
 * All configuration comes from environment variables. No secrets are ever read
 * from here except optional *file paths* to secrets (e.g. Docker secrets).
 */

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v === '') return def
      return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())
    })

const int = (def: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : Number.parseInt(v, 10)))
    .pipe(z.number().int().min(min).max(max))

const list = z
  .string()
  .optional()
  .transform((v) =>
    v
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
  )

function defaultStateDir(): string {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'ring-mcp')
  return path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'ring-mcp')
}

function defaultMediaDir(): string {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'ring-mcp', 'media')
  return path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'ring-mcp', 'media')
}

const EnvSchema = z.object({
  RING_MCP_MOCK: bool(false),
  RING_MCP_TOKEN_STORE: z.enum(['keychain', 'file']).optional(),
  RING_MCP_KEYCHAIN_SERVICE: z.string().min(1).default('ring-mcp'),
  RING_MCP_STATE_DIR: z.string().optional(),
  RING_MCP_TOKEN_FILE: z.string().optional(),
  /** Read-only bootstrap token file, e.g. a Docker secret. Rotated tokens are written to the token store. */
  RING_REFRESH_TOKEN_FILE: z.string().optional(),
  RING_MCP_TIMEZONE: z.string().default('Europe/London'),
  RING_MCP_LOCATION_IDS: list,
  RING_MCP_MEDIA_DIR: z.string().optional(),
  RING_MCP_MEDIA_RETENTION_HOURS: int(24, 0, 24 * 30),
  RING_MCP_ENABLE_LIVE_VIEW: bool(true),
  RING_MCP_ENABLE_RECORDINGS: bool(true),
  RING_MCP_MAX_LIVE_SECONDS: int(10, 2, 30),
  RING_MCP_MAX_FRAMES: int(6, 1, 12),
  RING_MCP_MAX_RECORDING_MB: int(200, 1, 2000),
  RING_MCP_RATE_LIMIT_PER_MIN: int(60, 1, 1000),
  RING_MCP_MEDIA_RATE_LIMIT_PER_MIN: int(12, 1, 200),
  RING_MCP_REQUEST_TIMEOUT_MS: int(20_000, 1000, 300_000),
  RING_MCP_SNAPSHOT_TIMEOUT_MS: int(30_000, 1000, 300_000),
  RING_MCP_SNAPSHOT_CONCURRENCY: int(3, 1, 10),
  RING_MCP_FFMPEG_PATH: z.string().optional(),
  RING_MCP_AVOID_BATTERY_DRAIN: bool(true),
  RING_MCP_EXPOSE_LOCATION_ADDRESS: bool(false),

  RING_MCP_TRANSPORT: z.enum(['stdio', 'http']).default('stdio'),
  RING_MCP_HTTP_HOST: z.string().default('127.0.0.1'),
  RING_MCP_HTTP_PORT: int(8443, 1, 65535),
  RING_MCP_HTTP_TLS_CERT: z.string().optional(),
  RING_MCP_HTTP_TLS_KEY: z.string().optional(),
  RING_MCP_HTTP_ALLOW_INSECURE_LOOPBACK: bool(false),
  RING_MCP_HTTP_ALLOWED_IPS: list,
  RING_MCP_HTTP_ALLOWED_HOSTS: list,
  RING_MCP_HTTP_ALLOWED_ORIGINS: list,
  RING_MCP_HTTP_TOKEN_FILE: z.string().optional(),
})

export interface HttpConfig {
  host: string
  port: number
  tlsCert?: string
  tlsKey?: string
  allowInsecureLoopback: boolean
  allowedIps: string[]
  allowedHosts: string[]
  allowedOrigins: string[]
  tokenFile?: string
}

export interface Config {
  mock: boolean
  tokenStore: 'keychain' | 'file'
  keychainService: string
  stateDir: string
  tokenFile: string
  bootstrapTokenFile?: string
  timezone: string
  locationIds: string[]
  mediaDir: string
  mediaRetentionHours: number
  enableLiveView: boolean
  enableRecordings: boolean
  maxLiveSeconds: number
  maxFrames: number
  maxRecordingBytes: number
  rateLimitPerMin: number
  mediaRateLimitPerMin: number
  requestTimeoutMs: number
  snapshotTimeoutMs: number
  snapshotConcurrency: number
  ffmpegPath?: string
  avoidBatteryDrain: boolean
  exposeLocationAddress: boolean
  transport: 'stdio' | 'http'
  http: HttpConfig
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.safeParse(env)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    throw new Error(`Invalid configuration: ${issues}`)
  }
  const e = parsed.data

  // Validate time zone early (Intl throws RangeError on unknown zones).
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: e.RING_MCP_TIMEZONE })
  } catch {
    throw new Error(`Invalid configuration: RING_MCP_TIMEZONE '${e.RING_MCP_TIMEZONE}' is not a valid IANA time zone`)
  }

  const stateDir = e.RING_MCP_STATE_DIR ?? defaultStateDir()
  return {
    mock: e.RING_MCP_MOCK,
    tokenStore: e.RING_MCP_TOKEN_STORE ?? (process.platform === 'darwin' ? 'keychain' : 'file'),
    keychainService: e.RING_MCP_KEYCHAIN_SERVICE,
    stateDir,
    tokenFile: e.RING_MCP_TOKEN_FILE ?? path.join(stateDir, 'refresh-token'),
    bootstrapTokenFile: e.RING_REFRESH_TOKEN_FILE,
    timezone: e.RING_MCP_TIMEZONE,
    locationIds: e.RING_MCP_LOCATION_IDS,
    mediaDir: e.RING_MCP_MEDIA_DIR ?? defaultMediaDir(),
    mediaRetentionHours: e.RING_MCP_MEDIA_RETENTION_HOURS,
    enableLiveView: e.RING_MCP_ENABLE_LIVE_VIEW,
    enableRecordings: e.RING_MCP_ENABLE_RECORDINGS,
    maxLiveSeconds: e.RING_MCP_MAX_LIVE_SECONDS,
    maxFrames: e.RING_MCP_MAX_FRAMES,
    maxRecordingBytes: e.RING_MCP_MAX_RECORDING_MB * 1024 * 1024,
    rateLimitPerMin: e.RING_MCP_RATE_LIMIT_PER_MIN,
    mediaRateLimitPerMin: e.RING_MCP_MEDIA_RATE_LIMIT_PER_MIN,
    requestTimeoutMs: e.RING_MCP_REQUEST_TIMEOUT_MS,
    snapshotTimeoutMs: e.RING_MCP_SNAPSHOT_TIMEOUT_MS,
    snapshotConcurrency: e.RING_MCP_SNAPSHOT_CONCURRENCY,
    ffmpegPath: e.RING_MCP_FFMPEG_PATH,
    avoidBatteryDrain: e.RING_MCP_AVOID_BATTERY_DRAIN,
    exposeLocationAddress: e.RING_MCP_EXPOSE_LOCATION_ADDRESS,
    transport: e.RING_MCP_TRANSPORT,
    http: {
      host: e.RING_MCP_HTTP_HOST,
      port: e.RING_MCP_HTTP_PORT,
      tlsCert: e.RING_MCP_HTTP_TLS_CERT,
      tlsKey: e.RING_MCP_HTTP_TLS_KEY,
      allowInsecureLoopback: e.RING_MCP_HTTP_ALLOW_INSECURE_LOOPBACK,
      allowedIps: e.RING_MCP_HTTP_ALLOWED_IPS,
      allowedHosts: e.RING_MCP_HTTP_ALLOWED_HOSTS,
      allowedOrigins: e.RING_MCP_HTTP_ALLOWED_ORIGINS,
      tokenFile: e.RING_MCP_HTTP_TOKEN_FILE,
    },
  }
}
