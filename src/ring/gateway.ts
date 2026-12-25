/**
 * RingGateway is the only boundary between MCP tools and Ring.
 *
 * Every type here is a *sanitised* projection of Ring data: no tokens, no signed
 * media URLs, no owner e-mail/name, no GPS coordinates. The real implementation
 * (ring-client-api) and the mock implementation both satisfy this interface, so
 * all tool logic can be tested without touching real cameras.
 *
 * The interface is deliberately READ-ONLY. There are no methods for lights,
 * sirens, settings, motion detection, alarm modes or two-way audio.
 */

/** Ring "ding" kinds, as reported by Ring's own API. */
export const DING_KINDS = [
  'motion',
  'ding',
  'on_demand',
  'alarm',
  'on_demand_link',
  'door_activity',
  'key_access',
  'DELETED_FOOTAGE',
  'OFFLINE_FOOTAGE',
  'OFFLINE_MOTION',
] as const
export type DingKind = (typeof DING_KINDS)[number]

export interface LocationInfo {
  id: string
  name: string
  cameraCount: number
  /** Only populated if RING_MCP_EXPOSE_LOCATION_ADDRESS=true */
  address?: string
}

export interface CameraInfo {
  id: number
  name: string
  locationId: string
  locationName: string
  model: string
  kind: string
  isDoorbell: boolean
  hasBattery: boolean
  hasLight: boolean
  hasSiren: boolean
}

export interface CameraStatus {
  camera: CameraInfo
  online: boolean
  connectionAlert: string | null
  battery: {
    present: boolean
    levelPercent: number | null
    low: boolean
    charging: boolean
    category: string | null
    /** Second battery, on dual-battery models */
    secondLevelPercent: number | null
  }
  power: 'battery' | 'wired' | 'unknown'
  signal: {
    rssi: number | null
    category: string | null
    averageCategory: string | null
    packetLossCategory: string | null
    network: string | null
  }
  firmware: { version: string | null; status: string | null }
  /** Ring-reported last device health update, ISO-8601 UTC */
  lastHealthUpdate: string | null
  snapshotsBlocked: boolean
  health: 'ok' | 'degraded' | 'offline'
  healthReasons: string[]
}

export interface RingEvent {
  id: string
  cameraId: number
  cameraName: string
  locationId: string
  locationName: string
  kind: DingKind | string
  /** ISO-8601 UTC */
  createdAt: string
  /** Ring computer-vision classification as reported by Ring, if any (e.g. "human", "vehicle"). */
  ringDetectionType: string | null
  ringPersonDetected: boolean | null
  recordingStatus: string | null
  state: string | null
  favorite: boolean
  durationSeconds: number | null
}

export interface EventPage {
  events: RingEvent[]
  nextPageKey: string | null
}

export interface EventQuery {
  cameraId?: number
  locationId?: string
  kind?: DingKind
  limit: number
  pageKey?: string
}

export interface SnapshotResult {
  image: Buffer
  mimeType: 'image/jpeg'
  /** When the MCP server received the image (Ring does not reliably report capture time). */
  fetchedAt: string
}

export interface MediaFile {
  /** Absolute path in the private media directory (0700). */
  path: string
  bytes: number
  mimeType: string
}

export interface CameraSettings {
  camera: CameraInfo
  settings: Record<string, unknown>
}

export interface RingGateway {
  listLocations(): Promise<LocationInfo[]>
  listCameras(): Promise<CameraInfo[]>
  getCameraStatus(cameraId: number): Promise<CameraStatus>
  getSnapshot(cameraId: number): Promise<SnapshotResult>
  getEvents(query: EventQuery): Promise<EventPage>
  /** Download an event recording into the private media dir. Requires Ring Protect. */
  downloadRecording(cameraId: number, eventId: string, destPath: string, maxBytes: number): Promise<MediaFile>
  /** Record a short live clip into the private media dir. Requires ffmpeg. */
  recordLiveClip(cameraId: number, seconds: number, destPath: string): Promise<MediaFile>
  getCameraSettings(cameraId: number): Promise<CameraSettings>
  disconnect(): Promise<void>
  /** Optional push signal: called with a camera id when Ring reports new activity. Returns an unsubscribe function. */
  onActivity?(listener: (cameraId: number) => void): () => void
}

/** Error classes the tools translate into actionable, non-sensitive messages. */
export class RingAuthError extends Error {
  override name = 'RingAuthError'
}
export class NotFoundError extends Error {
  override name = 'NotFoundError'
}
export class UnsupportedError extends Error {
  override name = 'UnsupportedError'
}
/** Trying again cannot help */
export class RecordingTooLargeError extends UnsupportedError {
  override name = 'RecordingTooLargeError'
}
