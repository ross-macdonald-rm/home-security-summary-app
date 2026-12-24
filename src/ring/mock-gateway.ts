import { promises as fs } from 'node:fs'
import { sanitizeDeep } from '../util/sanitize.js'
import {
  NotFoundError,
  RingAuthError,
  UnsupportedError,
  type CameraInfo,
  type CameraSettings,
  type CameraStatus,
  type DingKind,
  type EventPage,
  type EventQuery,
  type LocationInfo,
  type MediaFile,
  type RingEvent,
  type RingGateway,
  type SnapshotResult,
} from './gateway.js'
import { deriveHealth } from './health.js'

/** Smallest valid baseline JPEG (1x1 grey pixel). */
export const MOCK_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
  'base64',
)

interface MockCamera extends CameraInfo {
  online: boolean
  battery: number | null
  charging: boolean
  rssi: number
  rssiCategory: string
  motionDetectionEnabled: boolean
  subscribed: boolean
}

export const MOCK_LOCATIONS = [
  { id: 'loc-home', name: 'Home' },
  { id: 'loc-cottage', name: 'Holiday Cottage' },
]

export const MOCK_CAMERAS: MockCamera[] = [
  { id: 101, name: 'Front Step', locationId: 'loc-home', locationName: 'Home', model: 'Video Doorbell (2nd Gen)', kind: 'doorbell_scallop', isDoorbell: true, hasBattery: true, hasLight: false, hasSiren: false, online: true, battery: 85, charging: false, rssi: -52, rssiCategory: 'good', motionDetectionEnabled: true, subscribed: true },
  { id: 102, name: 'Carport', locationId: 'loc-home', locationName: 'Home', model: 'Floodlight Cam Wired Plus', kind: 'cocoa_floodlight', isDoorbell: false, hasBattery: false, hasLight: true, hasSiren: true, online: true, battery: null, charging: false, rssi: -61, rssiCategory: 'good', motionDetectionEnabled: true, subscribed: true },
  { id: 103, name: 'Patio', locationId: 'loc-home', locationName: 'Home', model: 'Stick Up Cam Battery', kind: 'stickup_cam_v4', isDoorbell: false, hasBattery: true, hasLight: false, hasSiren: true, online: true, battery: 12, charging: false, rssi: -78, rssiCategory: 'poor', motionDetectionEnabled: true, subscribed: true },
  { id: 104, name: 'Garage', locationId: 'loc-home', locationName: 'Home', model: 'Indoor Cam', kind: 'stickup_cam_mini', isDoorbell: false, hasBattery: false, hasLight: false, hasSiren: false, online: false, battery: null, charging: false, rssi: -90, rssiCategory: 'very_poor', motionDetectionEnabled: true, subscribed: true },
  { id: 201, name: 'Cottage Porch', locationId: 'loc-cottage', locationName: 'Holiday Cottage', model: 'Spotlight Cam Battery', kind: 'stickup_cam_lunar', isDoorbell: false, hasBattery: true, hasLight: true, hasSiren: true, online: true, battery: 64, charging: true, rssi: -58, rssiCategory: 'good', motionDetectionEnabled: false, subscribed: false },
]

/** Event templates expressed as minutes before "now". */
const EVENT_TEMPLATES: Array<{ cam: number; minsAgo: number; kind: DingKind; det: string | null; person: boolean | null; dur: number }> = [
  { cam: 102, minsAgo: 12, kind: 'motion', det: 'vehicle', person: false, dur: 25 },
  { cam: 101, minsAgo: 35, kind: 'ding', det: 'human', person: true, dur: 30 },
  { cam: 101, minsAgo: 36, kind: 'motion', det: 'human', person: true, dur: 20 },
  { cam: 103, minsAgo: 95, kind: 'motion', det: 'other_motion', person: false, dur: 15 },
  { cam: 102, minsAgo: 60 * 3 + 5, kind: 'motion', det: 'human', person: true, dur: 40 },
  { cam: 102, minsAgo: 60 * 5 + 20, kind: 'motion', det: 'vehicle', person: false, dur: 22 },
  { cam: 101, minsAgo: 60 * 7, kind: 'on_demand', det: null, person: null, dur: 60 },
  { cam: 103, minsAgo: 60 * 8 + 44, kind: 'motion', det: 'animal', person: false, dur: 12 },
  { cam: 201, minsAgo: 60 * 9, kind: 'motion', det: null, person: null, dur: 18 },
  { cam: 102, minsAgo: 60 * 26, kind: 'motion', det: 'human', person: true, dur: 33 },
  { cam: 101, minsAgo: 60 * 30, kind: 'ding', det: 'human', person: true, dur: 30 },
]

export interface MockOptions {
  now?: () => Date
  authExpired?: boolean
  /** Artificial latency per call (ms), for timeout tests. */
  latencyMs?: number
}

export class MockRingGateway implements RingGateway {
  readonly calls: string[] = []
  constructor(private readonly opts: MockOptions = {}) {}

  private now() {
    return this.opts.now ? this.opts.now() : new Date()
  }

  private async tick(name: string) {
    this.calls.push(name)
    if (this.opts.authExpired) throw new RingAuthError('Ring authentication failed or the session has expired. Run `npm run auth` in a terminal to sign in again (the AI assistant cannot do this for you).')
    if (this.opts.latencyMs) await new Promise((r) => setTimeout(r, this.opts.latencyMs))
  }

  private cam(id: number): MockCamera {
    const c = MOCK_CAMERAS.find((x) => x.id === id)
    if (!c) throw new NotFoundError(`No camera with id ${id}`)
    return c
  }

  private info(c: MockCamera): CameraInfo {
    const { id, name, locationId, locationName, model, kind, isDoorbell, hasBattery, hasLight, hasSiren } = c
    return { id, name, locationId, locationName, model, kind, isDoorbell, hasBattery, hasLight, hasSiren }
  }

  allEvents(): RingEvent[] {
    const now = this.now().getTime()
    return EVENT_TEMPLATES.map((t, i) => {
      const c = this.cam(t.cam)
      return {
        id: String(7300000000000000000n + BigInt(i)),
        cameraId: c.id,
        cameraName: c.name,
        locationId: c.locationId,
        locationName: c.locationName,
        kind: t.kind,
        createdAt: new Date(now - t.minsAgo * 60_000).toISOString(),
        ringDetectionType: t.det,
        ringPersonDetected: t.person,
        recordingStatus: c.subscribed ? 'ready' : null,
        state: 'completed',
        favorite: false,
        durationSeconds: t.dur,
      }
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  async listLocations(): Promise<LocationInfo[]> {
    await this.tick('listLocations')
    return MOCK_LOCATIONS.map((l) => ({ ...l, cameraCount: MOCK_CAMERAS.filter((c) => c.locationId === l.id).length }))
  }

  async listCameras(): Promise<CameraInfo[]> {
    await this.tick('listCameras')
    return MOCK_CAMERAS.map((c) => this.info(c))
  }

  async getCameraStatus(cameraId: number): Promise<CameraStatus> {
    await this.tick(`getCameraStatus:${cameraId}`)
    const c = this.cam(cameraId)
    const base: Omit<CameraStatus, 'health' | 'healthReasons'> = {
      camera: this.info(c),
      online: c.online,
      connectionAlert: c.online ? 'online' : 'offline',
      battery: {
        present: c.hasBattery,
        levelPercent: c.battery,
        low: c.battery !== null && c.battery <= 20,
        charging: c.charging,
        category: c.battery === null ? null : c.battery > 50 ? 'very_good' : c.battery > 20 ? 'good' : 'poor',
        secondLevelPercent: null,
      },
      power: c.hasBattery ? 'battery' : 'wired',
      signal: { rssi: c.rssi, category: c.rssiCategory, averageCategory: c.rssiCategory, packetLossCategory: 'good', network: 'wifi' },
      firmware: { version: 'cam-1.23.4567', status: 'Up to Date' },
      lastHealthUpdate: new Date(this.now().getTime() - 15 * 60_000).toISOString(),
      snapshotsBlocked: !c.motionDetectionEnabled,
    }
    return { ...base, ...deriveHealth(base) }
  }

  async getSnapshot(cameraId: number): Promise<SnapshotResult> {
    await this.tick(`getSnapshot:${cameraId}`)
    const c = this.cam(cameraId)
    if (!c.online) throw new UnsupportedError(`${c.name} is offline, so no snapshot is available`)
    if (!c.motionDetectionEnabled) throw new UnsupportedError(`${c.name} has motion detection turned off; Ring does not provide snapshots in that state`)
    return { image: MOCK_JPEG, mimeType: 'image/jpeg', fetchedAt: this.now().toISOString() }
  }

  async getEvents(q: EventQuery): Promise<EventPage> {
    await this.tick(`getEvents:${q.cameraId ?? q.locationId}`)
    if (q.cameraId === undefined && !q.locationId) throw new Error('getEvents requires cameraId or locationId')
    if (q.cameraId !== undefined) this.cam(q.cameraId)
    let evs = this.allEvents().filter((e) => (q.cameraId !== undefined ? e.cameraId === q.cameraId : e.locationId === q.locationId))
    if (q.kind) evs = evs.filter((e) => e.kind === q.kind)
    const offset = q.pageKey ? Number(q.pageKey) : 0
    const page = evs.slice(offset, offset + q.limit)
    const next = offset + q.limit < evs.length ? String(offset + q.limit) : null
    return { events: page, nextPageKey: next }
  }

  async downloadRecording(cameraId: number, eventId: string, destPath: string, maxBytes: number): Promise<MediaFile> {
    await this.tick(`downloadRecording:${cameraId}:${eventId}`)
    const c = this.cam(cameraId)
    if (!c.subscribed) throw new UnsupportedError('Ring did not return a recording for this event. Recordings require an active Ring Protect (Ring Home) subscription.')
    if (!this.allEvents().some((e) => e.id === eventId && e.cameraId === cameraId)) throw new NotFoundError('No such event for this camera')
    const data = Buffer.from('MOCK-MP4-DATA')
    if (data.length > maxBytes) throw new UnsupportedError('Recording is larger than the limit')
    await fs.writeFile(destPath, data, { mode: 0o600 })
    return { path: destPath, bytes: data.length, mimeType: 'video/mp4' }
  }

  async recordLiveClip(cameraId: number, seconds: number, destPath: string): Promise<MediaFile> {
    await this.tick(`recordLiveClip:${cameraId}:${seconds}`)
    const c = this.cam(cameraId)
    if (!c.online) throw new UnsupportedError(`${c.name} is offline`)
    const data = Buffer.from('MOCK-LIVE-MP4')
    await fs.writeFile(destPath, data, { mode: 0o600 })
    return { path: destPath, bytes: data.length, mimeType: 'video/mp4' }
  }

  async getCameraSettings(cameraId: number): Promise<CameraSettings> {
    await this.tick(`getCameraSettings:${cameraId}`)
    const c = this.cam(cameraId)
    // Includes deliberately sensitive fields to prove the sanitiser strips them.
    const raw = {
      motionDetectionEnabled: c.motionDetectionEnabled,
      motionSensitivity: 5,
      peopleOnlyMode: false,
      recordingEnabled: c.subscribed,
      owner: { email: 'owner@example.com', first_name: 'Test' },
      share_url: 'https://example.com/signed?token=abc',
      deviceSettings: { video_settings: { clip_length_max: 30 }, wifi_name: 'HomeWiFi', motion_settings: { motion_detection_enabled: c.motionDetectionEnabled } },
    }
    return { camera: this.info(c), settings: sanitizeDeep(raw) as Record<string, unknown> }
  }

  async disconnect(): Promise<void> {
    this.calls.push('disconnect')
  }
}
