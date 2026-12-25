/* eslint-disable @typescript-eslint/no-explicit-any -- raw Ring JSON is loosely typed and varies by device/firmware; each field is type-checked before use */
import { createWriteStream, promises as fs } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { firstValueFrom } from 'rxjs'
import { RingApi, type Location, type RingCamera } from 'ring-client-api'
import { setFfmpegPath } from 'ring-client-api/ffmpeg'
import { useLogger } from 'ring-client-api/util'
import type { SecretStore } from '../auth/token-store.js'
import type { Config } from '../config.js'
import { logger, registerSecret, unregisterSecret } from '../logger.js'
import { TimeoutError, withTimeout } from '../util/async.js'
import { resolveFfmpeg } from '../util/media.js'
import { sanitizeDeep } from '../util/sanitize.js'
import {
  NotFoundError,
  RecordingTooLargeError,
  RingAuthError,
  UnsupportedError,
  type CameraInfo,
  type CameraSettings,
  type CameraStatus,
  type EventPage,
  type EventQuery,
  type LocationInfo,
  type MediaFile,
  type RingEvent,
  type RingGateway,
  type SnapshotResult,
} from './gateway.js'
import { deriveHealth } from './health.js'

const AUTH_ERROR_RE = /refresh token is not valid|2-factor|2fa|unauthori[sz]ed|\b401\b|invalid_grant/i
/** ring-client-api keeps the token and retries later in these cases (HTTP 5xx, rate limits…), so they are not sign-outs. */
const TRANSIENT_AUTH_RE = /existing refresh token has been kept/i

export function isPermanentAuthError(message: string): boolean {
  return AUTH_ERROR_RE.test(message) && !TRANSIENT_AUTH_RE.test(message)
}

/** Device data (online, battery…) older than this is re-fetched before being reported. */
const DEVICE_DATA_MAX_AGE_MS = 60_000
/** While signed out, how often to look for a newer token in the store. */
const TOKEN_RECHECK_MS = 60_000

/** Another process rotated the shared token and this gateway has just adopted it: the call can be repeated. */
class SessionRenewedError extends Error {
  override name = 'SessionRenewedError'
}

export const REAUTH_MESSAGE =
  'Ring authentication failed or the session has expired. Run `npm run auth` in a terminal to sign in again (the AI assistant cannot do this for you).'

function toNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : null
}

/** ring-client-api labels device kinds it doesn't know yet as "Unknown Model"; keep Ring's own kind so the device is still identifiable. */
export function describeModel(model: string | undefined, kind: string): string {
  if (!model || /^unknown/i.test(model)) return `Unknown model (${kind})`
  return model
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length ? v : null
}

/**
 * Production gateway backed by ring-client-api (unofficial, community-maintained).
 * See docs/CAPABILITIES.md for what each call maps to.
 */
export class RealRingGateway implements RingGateway {
  private api: RingApi
  private currentToken: string
  private lastTokenCheck = 0
  private devicesFetchedAt = 0
  private devicesRefresh?: Promise<void>
  private readonly activityListeners = new Set<(cameraId: number) => void>()
  private locationsPromise?: Promise<Location[]>
  private persistChain: Promise<void> = Promise.resolve()
  private authFailed = false

  constructor(
    private readonly config: Config,
    private readonly store: SecretStore,
    refreshToken: string,
  ) {
    useLogger({
      logInfo: (...m: string[]) => logger.debug('[ring-client-api]', ...m),
      logError: (m: string) => logger.warn('[ring-client-api]', m),
    })
    this.currentToken = refreshToken
    this.api = this.connect(refreshToken)
  }

  private connect(refreshToken: string): RingApi {
    const config = this.config
    registerSecret(refreshToken)
    const api = new RingApi({
      refreshToken,
      // Shows up as "ring-mcp" in Ring app → Control Center → Authorised Client Devices,
      // where you can revoke this server's access at any time.
      controlCenterDisplayName: 'ring-mcp',
      avoidSnapshotBatteryDrain: config.avoidBatteryDrain,
      locationIds: config.locationIds.length ? config.locationIds : undefined,
      debug: false,
      // No status polling: the server only talks to Ring when a tool is called.
    })

    // Ring rotates refresh tokens. Persist every new one immediately, serialised,
    // so a restart never falls back to an invalidated token.
    api.onRefreshTokenUpdated.subscribe(({ oldRefreshToken, newRefreshToken }) => {
      registerSecret(newRefreshToken)
      if (this.api !== undefined && this.api !== api) return // superseded session
      this.currentToken = newRefreshToken
      this.persistChain = this.persistChain
        .then(() => this.store.set(newRefreshToken))
        .then(() => {
          logger.info(`Refresh token rotated and saved to ${this.store.description}`)
          if (oldRefreshToken && oldRefreshToken !== newRefreshToken) unregisterSecret(oldRefreshToken)
        })
        .catch((e: Error) => logger.error(`Failed to persist rotated refresh token: ${e.message}`))
    })
    return api
  }

  /**
   * Several processes (Claude Desktop, Claude Code, the background agent) share one stored
   * token, and Ring rotates it. If ours was rejected but the store holds a different one,
   * another process rotated it or the user signed in again: reconnect with that token.
   */
  private async adoptStoredToken(): Promise<boolean> {
    this.lastTokenCheck = Date.now()
    await this.persistChain.catch(() => undefined)
    const stored = await this.store.get().catch(() => null)
    if (!stored || stored === this.currentToken) return false
    const previous = this.api
    this.currentToken = stored
    this.api = this.connect(stored)
    this.locationsPromise = undefined
    this.devicesFetchedAt = 0
    this.authFailed = false
    previous.disconnect()
    logger.info('Reconnected to Ring with the newer token from the secret store')
    return true
  }

  static async create(config: Config, store: SecretStore, refreshToken: string): Promise<RealRingGateway> {
    const ffmpeg = await resolveFfmpeg(config.ffmpegPath)
    if (ffmpeg) setFfmpegPath(ffmpeg)
    const gateway = new RealRingGateway(config, store, refreshToken)
    // Repeat a read once if it failed only because the shared session had just been renewed.
    return new Proxy(gateway, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          const run = () => (value as (...a: unknown[]) => unknown).apply(target, args)
          const out = run()
          if (!(out instanceof Promise)) return out
          return out.catch((e: unknown) => {
            if (e instanceof SessionRenewedError) return run()
            throw e
          })
        }
      },
    })
  }

  /** Be told when Ring pushes an event for a camera. Best effort: polling remains the source of truth. */
  onActivity(listener: (cameraId: number) => void): () => void {
    this.activityListeners.add(listener)
    return () => this.activityListeners.delete(listener)
  }

  /** Run a Ring call with a timeout and translate auth failures. */
  private async call<T>(what: string, fn: () => Promise<T>, timeoutMs = this.config.requestTimeoutMs): Promise<T> {
    if (this.authFailed) {
      if (Date.now() - this.lastTokenCheck > TOKEN_RECHECK_MS && (await this.adoptStoredToken())) throw new SessionRenewedError(REAUTH_MESSAGE)
      throw new RingAuthError(REAUTH_MESSAGE)
    }
    try {
      return await withTimeout(fn(), timeoutMs, what)
    } catch (e) {
      if (e instanceof TimeoutError || e instanceof NotFoundError || e instanceof UnsupportedError || e instanceof RingAuthError || e instanceof SessionRenewedError) throw e
      const msg = e instanceof Error ? e.message : String(e)
      if (isPermanentAuthError(msg)) {
        if (await this.adoptStoredToken()) throw new SessionRenewedError(REAUTH_MESSAGE)
        this.authFailed = true
        throw new RingAuthError(REAUTH_MESSAGE)
      }
      throw new Error(`${what} failed: ${msg}`, { cause: e })
    }
  }

  private locations(): Promise<Location[]> {
    if (!this.locationsPromise) {
      this.locationsPromise = this.call('Loading Ring locations', () => this.api.getLocations(), 45_000).then(
        (locations) => {
          this.devicesFetchedAt = Date.now()
          for (const l of locations) {
            for (const c of l.cameras) c.onNewNotification.subscribe(() => this.activityListeners.forEach((fn) => fn(c.id)))
          }
          return locations
        },
        (e) => {
          this.locationsPromise = undefined
          throw e
        },
      )
    }
    return this.locationsPromise
  }

  /** ring-client-api only refreshes device data when polling; do it on demand so online/battery values are current. */
  private async freshDevices(): Promise<void> {
    const locations = await this.locations()
    if (Date.now() - this.devicesFetchedAt < DEVICE_DATA_MAX_AGE_MS) return
    this.devicesRefresh ??= this.call('Refreshing Ring device status', () => this.api.fetchRingDevices())
      .then(({ allCameras }) => {
        const byId = new Map(locations.flatMap((l) => l.cameras).map((c) => [c.id, c]))
        for (const data of allCameras) byId.get(data.id)?.updateData(data)
        this.devicesFetchedAt = Date.now()
      })
      .finally(() => {
        this.devicesRefresh = undefined
      })
    return this.devicesRefresh
  }

  private async findCamera(cameraId: number): Promise<{ camera: RingCamera; location: Location }> {
    for (const location of await this.locations()) {
      const camera = location.cameras.find((c) => c.id === cameraId)
      if (camera) return { camera, location }
    }
    throw new NotFoundError(`No camera with id ${cameraId}`)
  }

  private info(camera: RingCamera, location: Location): CameraInfo {
    return {
      id: camera.id,
      name: camera.name,
      locationId: location.id,
      locationName: location.name,
      model: describeModel(camera.model, String(camera.deviceType)),
      kind: String(camera.deviceType),
      isDoorbell: camera.isDoorbot,
      hasBattery: camera.hasBattery,
      hasLight: camera.hasLight,
      hasSiren: camera.hasSiren,
    }
  }

  async listLocations(): Promise<LocationInfo[]> {
    return (await this.locations()).map((l) => {
      const out: LocationInfo = { id: l.id, name: l.name, cameraCount: l.cameras.length }
      if (this.config.exposeLocationAddress) {
        const a = l.locationDetails.address as unknown as Record<string, unknown> | undefined
        if (a) out.address = [a.address1, a.city, a.zip_code ?? a.state].filter((x) => typeof x === 'string' && x).join(', ')
      }
      return out
    })
  }

  async listCameras(): Promise<CameraInfo[]> {
    return (await this.locations()).flatMap((l) => l.cameras.map((c) => this.info(c, l)))
  }

  async getCameraStatus(cameraId: number): Promise<CameraStatus> {
    await this.freshDevices()
    const { camera, location } = await this.findCamera(cameraId)
    const data = camera.data as unknown as Record<string, any>
    const h = (data.health ?? {}) as Record<string, any>
    let health: Record<string, any> = {}
    try {
      health = (await this.call(`Health for ${camera.name}`, () => camera.getHealth())) as unknown as Record<string, any>
    } catch (e) {
      if (e instanceof RingAuthError || e instanceof SessionRenewedError) throw e
      logger.debug(`getHealth failed for camera ${cameraId}: ${(e as Error).message}`)
    }
    const powerMode = data.settings?.power_mode as string | undefined
    const base: Omit<CameraStatus, 'health' | 'healthReasons'> = {
      camera: this.info(camera, location),
      online: !camera.isOffline,
      connectionAlert: str(data.alerts?.connection),
      battery: {
        present: camera.hasBattery,
        levelPercent: camera.batteryLevel,
        low: camera.hasLowBattery,
        charging: camera.isCharging,
        category: str(health.battery_percentage_category) ?? str(h.battery_percentage_category),
        secondLevelPercent: toNumberOrNull(data.battery_life_2 ?? h.second_battery_percentage),
      },
      power: powerMode === 'battery' || powerMode === 'wired' ? powerMode : camera.operatingOnBattery ? 'battery' : 'unknown',
      signal: {
        rssi: toNumberOrNull(health.latest_signal_strength ?? h.rssi),
        category: str(health.latest_signal_category) ?? str(h.rssi_category),
        averageCategory: str(health.average_signal_category),
        packetLossCategory: str(health.packet_loss_category) ?? str(h.packet_loss_category),
        network: str(h.network_connection_value),
      },
      firmware: {
        version: str(h.firmware_version) ?? str(data.firmware_version),
        status: str(h.firmware_version_status),
      },
      lastHealthUpdate: typeof h.last_update_time === 'number' ? new Date(h.last_update_time * 1000).toISOString() : null,
      snapshotsBlocked: camera.snapshotsAreBlocked,
    }
    return { ...base, ...deriveHealth(base) }
  }

  async getSnapshot(cameraId: number): Promise<SnapshotResult> {
    await this.freshDevices()
    const { camera } = await this.findCamera(cameraId)
    if (camera.isOffline) throw new UnsupportedError(`${camera.name} is offline, so no snapshot is available`)
    if (camera.snapshotsAreBlocked) {
      throw new UnsupportedError(`${camera.name} has motion detection turned off; Ring does not provide snapshots in that state`)
    }
    const image = await this.call(`Snapshot from ${camera.name}`, () => camera.getSnapshot(), this.config.snapshotTimeoutMs)
    return { image: Buffer.from(image), mimeType: 'image/jpeg', fetchedAt: new Date().toISOString() }
  }

  async getEvents(q: EventQuery): Promise<EventPage> {
    const opts = { limit: q.limit, kind: q.kind, pagination_key: q.pageKey }
    const all = await this.locations()
    const camerasById = new Map<number, CameraInfo>()
    for (const l of all) for (const c of l.cameras) camerasById.set(c.id, this.info(c, l))

    let response
    if (q.cameraId !== undefined) {
      const { camera } = await this.findCamera(q.cameraId)
      response = await this.call(`Events for ${camera.name}`, () => camera.getEvents(opts))
    } else if (q.locationId) {
      const location = all.find((l) => l.id === q.locationId)
      if (!location) throw new NotFoundError(`No location with id ${q.locationId}`)
      response = await this.call(`Events for ${location.name}`, () => location.getCameraEvents(opts))
    } else {
      throw new Error('getEvents requires cameraId or locationId')
    }

    const events: RingEvent[] = (response.events ?? []).map((ev) => {
      const e = ev as unknown as Record<string, any>
      const cam = camerasById.get(Number(e.doorbot_id))
      const cv = (e.cv_properties ?? {}) as Record<string, unknown>
      return {
        id: String(e.ding_id_str ?? e.ding_id),
        cameraId: Number(e.doorbot_id),
        cameraName: cam?.name ?? `Camera ${String(e.doorbot_id)}`,
        locationId: cam?.locationId ?? q.locationId ?? '',
        locationName: cam?.locationName ?? '',
        kind: String(e.kind),
        createdAt: new Date(e.created_at).toISOString(),
        ringDetectionType: typeof cv.detection_type === 'string' ? cv.detection_type : null,
        ringPersonDetected: typeof cv.person_detected === 'boolean' ? cv.person_detected : null,
        recordingStatus: str(e.recording_status),
        state: str(e.state),
        favorite: Boolean(e.favorite),
        durationSeconds: toNumberOrNull(e.duration),
      }
    })
    const key = response.meta?.pagination_key
    return { events, nextPageKey: key && events.length >= q.limit ? String(key) : null }
  }

  async downloadRecording(cameraId: number, eventId: string, destPath: string, maxBytes: number): Promise<MediaFile> {
    const { camera } = await this.findCamera(cameraId)
    if (!/^\d{1,30}$/.test(eventId)) throw new NotFoundError('Invalid event id')
    let url: string
    try {
      url = await this.call(`Recording lookup for ${camera.name}`, () => camera.getRecordingUrl(eventId, { transcoded: false }))
    } catch (e) {
      if (e instanceof RingAuthError || e instanceof SessionRenewedError || e instanceof TimeoutError) throw e
      throw new UnsupportedError(
        'Ring did not return a recording for this event. Recordings require an active Ring Protect (Ring Home) subscription, may still be processing, may have passed your video retention period, or may have been deleted.',
        { cause: e },
      )
    }
    if (!url || !/^https:\/\//i.test(url)) throw new UnsupportedError('Ring did not return a recording URL for this event')

    // The signed URL is a bearer credential for the footage: it is used here and never returned or logged.
    const res = await withTimeout(fetch(url, { signal: AbortSignal.timeout(120_000), redirect: 'follow' }), 120_000, 'Recording download')
    if (!res.ok || !res.body) throw new UnsupportedError(`Recording download failed (HTTP ${res.status})`)
    const declared = Number(res.headers.get('content-length') ?? 0)
    if (declared > maxBytes) throw new RecordingTooLargeError(`Recording is larger than the ${Math.round(maxBytes / 1048576)} MB limit`)

    let bytes = 0
    const counter = new (await import('node:stream')).Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length
        if (bytes > maxBytes) cb(new RecordingTooLargeError('Recording exceeded size limit'))
        else cb(null, chunk)
      },
    })
    try {
      await pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream), counter, createWriteStream(destPath, { mode: 0o600 }))
    } catch (e) {
      await fs.rm(destPath, { force: true })
      throw e
    }
    return { path: destPath, bytes, mimeType: res.headers.get('content-type') ?? 'video/mp4' }
  }

  async recordLiveClip(cameraId: number, seconds: number, destPath: string): Promise<MediaFile> {
    const ffmpeg = await resolveFfmpeg(this.config.ffmpegPath)
    if (!ffmpeg) {
      throw new UnsupportedError('Live view needs ffmpeg. Install it (e.g. `brew install ffmpeg`) or set RING_MCP_FFMPEG_PATH.')
    }
    const { camera } = await this.findCamera(cameraId)
    if (camera.isOffline) throw new UnsupportedError(`${camera.name} is offline`)
    const session = await this.call(
      `Starting live stream from ${camera.name}`,
      () => camera.streamVideo({ output: ['-t', String(seconds), '-movflags', '+faststart', '-y', destPath] }),
      30_000,
    )
    try {
      await withTimeout(firstValueFrom(session.onCallEnded), (seconds + 30) * 1000, 'Live clip')
    } finally {
      session.stop()
    }
    const st = await fs.stat(destPath).catch(() => null)
    if (!st || st.size === 0) throw new UnsupportedError('Live stream produced no video (the camera may not have answered)')
    await fs.chmod(destPath, 0o600)
    return { path: destPath, bytes: st.size, mimeType: 'video/mp4' }
  }

  async getCameraSettings(cameraId: number): Promise<CameraSettings> {
    const { camera, location } = await this.findCamera(cameraId)
    const data = camera.data as unknown as Record<string, any>
    const s = (data.settings ?? {}) as Record<string, any>
    const curated: Record<string, unknown> = {
      motionDetectionEnabled: data.settings?.motion_detection_enabled ?? data.motion_detection_enabled ?? null,
      motionSnoozed: data.motion_snooze ? true : false,
      motionSensitivity: s.motion_zones?.sensitivity ?? null,
      advancedMotionDetection: s.advanced_motion_detection_enabled ?? null,
      peopleOnlyMode: s.advanced_motion_detection_human_only_mode ?? null,
      motionAnnouncement: s.motion_announcement ?? null,
      liveViewDisabled: s.live_view_disabled ?? null,
      recordingEnabled: s.enable_vod ?? null,
      audioRecordingEnabled: s.enable_audio_recording ?? null,
      powerMode: s.power_mode ?? null,
      doorbellVolume: camera.isDoorbot ? (s.doorbell_volume ?? null) : undefined,
      chime: s.chime_settings ? sanitizeDeep(s.chime_settings) : undefined,
      floodlight: s.floodlight_settings ? sanitizeDeep(s.floodlight_settings) : undefined,
      nightModeStatus: data.night_mode_status ?? null,
      features: sanitizeDeep(data.features ?? {}),
      ringEdgeEnabled: camera.isRingEdgeEnabled,
      subscribed: data.subscribed ?? null,
      subscribedMotions: data.subscribed_motions ?? null,
      deviceTimeZone: data.time_zone ?? null,
    }
    try {
      const ds = await this.call(`Device settings for ${camera.name}`, () => camera.getDeviceSettings())
      curated.deviceSettings = sanitizeDeep(ds)
    } catch (e) {
      if (e instanceof RingAuthError || e instanceof SessionRenewedError) throw e
      curated.deviceSettings = null
    }
    return { camera: this.info(camera, location), settings: curated }
  }

  async disconnect(): Promise<void> {
    await this.persistChain.catch(() => undefined)
    this.api.disconnect()
  }
}
