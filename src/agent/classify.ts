import type { CameraRole } from './config.js'
import type { Category } from './types.js'

/**
 * First-pass classification from Ring metadata alone. It costs nothing and sends nothing
 * anywhere. Confidence values are fixed heuristics that reflect how directly Ring's tag
 * supports the category; they are not measured probabilities.
 */
export function classifyFromRing(e: { kind: string; ringType: string | null; ringPerson: boolean | null }): { category: Category; confidence: number } {
  const t = (e.ringType ?? '').toLowerCase()
  // Live views and snapshots are requested by the owner or this software.
  if (/^on_demand/.test(e.kind)) return { category: 'routine_household', confidence: 0.95 }
  if (t.includes('package')) return { category: 'delivery', confidence: 0.7 }
  if (e.ringPerson === true || /human|person/.test(t)) return { category: 'person', confidence: 0.8 }
  if (e.kind === 'ding') return { category: 'person', confidence: 0.75 }
  if (/vehicle|car/.test(t)) return { category: 'vehicle', confidence: 0.75 }
  if (/animal|pet|dog|cat/.test(t)) return { category: 'animal', confidence: 0.7 }
  // "other_motion": Ring looked and found neither a person nor a vehicle.
  if (t.includes('other')) return { category: 'unknown', confidence: 0.45 }
  return { category: 'unknown', confidence: 0.3 }
}

/**
 * Guess what a camera looks at. Names mislead (a "study" camera can face the street through
 * the window), so what the camera has actually been seeing takes priority.
 */
export function inferRole(cam: { name: string; kind: string; isDoorbell: boolean }, seen: { total: number; vehicles: number }): CameraRole {
  const indoorName = /\b(bed ?room|living|lounge|kitchen|hall|landing|office|nursery|study|playroom|dining|loft|indoor)\b/i.test(cam.name) || /mini/i.test(cam.kind)
  if (cam.isDoorbell || !indoorName) return 'outdoor'
  return seen.total >= 20 && seen.vehicles / seen.total >= 0.15 ? 'window' : 'indoor'
}

export const ROLE_SENSITIVITY: Record<CameraRole, number> = { outdoor: 0.8, indoor: 0.4, window: 0.2 }
