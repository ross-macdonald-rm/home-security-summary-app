import type { CameraRole } from './config.js'
import { isActivity, type Category } from './types.js'

export interface EventLite {
  id: string
  cameraId: number
  locationId: string
  kind: string
  ts: number
  durationS: number | null
  category: Category
}

export interface Incident {
  id: string
  start: number
  end: number
  /** Camera ids in the order they first saw activity */
  cameras: number[]
  category: Category
  eventIds: string[]
}

export interface GroupingOptions {
  sameCameraGapSeconds: number
  crossCameraGapSeconds: number
  maxMinutes: number
  roleOf: (cameraId: number) => CameraRole
}

/** Used when Ring gives no duration, which is almost always. */
export const ASSUMED_EVENT_SECONDS = 20
const endOf = (e: EventLite) => e.ts + (e.durationS ?? ASSUMED_EVENT_SECONDS) * 1000

const PRIORITY: Category[] = ['person', 'delivery', 'vehicle', 'animal', 'unknown', 'environmental', 'routine_household']

/**
 * A doorbell press and the motion that preceded it, or two notifications for one movement,
 * are reported as separate events. Marks the weaker one so it is not counted twice.
 */
export function findDuplicates(events: EventLite[]): Map<string, string> {
  const dup = new Map<string, string>()
  const lastByCamera = new Map<number, EventLite>()
  for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
    if (!isActivity(e.kind)) continue
    const prev = lastByCamera.get(e.cameraId)
    if (prev && e.ts - prev.ts <= 30_000 && prev.kind !== e.kind) {
      if (prev.kind === 'ding') dup.set(e.id, prev.id)
      else {
        dup.set(prev.id, e.id)
        lastByCamera.set(e.cameraId, e)
      }
    } else if (prev && e.ts - prev.ts <= 3_000) dup.set(e.id, prev.id)
    else lastByCamera.set(e.cameraId, e)
  }
  return dup
}

/**
 * Group events into incidents: repeated triggers on one camera, plus near-simultaneous activity
 * on several outdoor cameras. Closeness in time is all this asserts. It does not mean that the
 * same person or vehicle was involved.
 */
export function buildIncidents(events: EventLite[], o: GroupingOptions): Incident[] {
  const open: Array<Incident & { locationId: string; outdoor: boolean; lastByCamera: Map<number, number> }> = []
  const done: Incident[] = []
  const maxMs = o.maxMinutes * 60_000
  const longestGap = Math.max(o.sameCameraGapSeconds, o.crossCameraGapSeconds) * 1000
  const cats = new Map(events.map((e) => [e.id, e.category]))
  const finish = (i: Incident) => {
    i.category = PRIORITY.find((c) => i.eventIds.some((id) => cats.get(id) === c)) ?? 'unknown'
    done.push({ id: i.id, start: i.start, end: i.end, cameras: i.cameras, category: i.category, eventIds: i.eventIds })
  }

  for (const e of [...events].filter((x) => isActivity(x.kind)).sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id))) {
    for (let k = open.length - 1; k >= 0; k--) {
      const inc = open[k] as (typeof open)[number]
      if (e.ts - inc.end > longestGap) finish(open.splice(k, 1)[0] as Incident)
    }
    const outdoor = o.roleOf(e.cameraId) === 'outdoor'
    const match = open.find((i) => {
      if (i.locationId !== e.locationId || e.ts - i.start > maxMs) return false
      const seen = i.lastByCamera.get(e.cameraId)
      if (seen !== undefined && e.ts - seen <= o.sameCameraGapSeconds * 1000) return true
      return outdoor && i.outdoor && e.ts - i.end <= o.crossCameraGapSeconds * 1000
    })
    if (match) {
      match.end = Math.max(match.end, endOf(e))
      match.eventIds.push(e.id)
      if (!match.cameras.includes(e.cameraId)) match.cameras.push(e.cameraId)
      match.lastByCamera.set(e.cameraId, endOf(e))
    } else {
      open.push({ id: `inc-${e.id}`, start: e.ts, end: endOf(e), cameras: [e.cameraId], category: e.category, eventIds: [e.id], locationId: e.locationId, outdoor, lastByCamera: new Map([[e.cameraId, endOf(e)]]) })
    }
  }
  open.forEach(finish)
  return done.sort((a, b) => a.start - b.start)
}
