import type { CameraStatus } from './gateway.js'

export const LOW_BATTERY_PERCENT = 20
const POOR = new Set(['poor', 'very_poor'])

/** Ring is inconsistent: 'very_poor', 'very poor', 'Very-Poor'… */
const isPoor = (c: string | null) => c !== null && POOR.has(c.trim().toLowerCase().replace(/[\s-]+/g, '_'))

/** Derive an overall health verdict from Ring-reported metrics. */
export function deriveHealth(s: Omit<CameraStatus, 'health' | 'healthReasons'>): Pick<CameraStatus, 'health' | 'healthReasons'> {
  const reasons: string[] = []
  if (!s.online) return { health: 'offline', healthReasons: ['Ring reports the device as offline'] }
  if (s.battery.present && s.battery.levelPercent !== null && s.battery.levelPercent <= LOW_BATTERY_PERCENT) {
    reasons.push(`Battery at ${s.battery.levelPercent}%`)
  } else if (s.battery.low) {
    reasons.push('Ring reports low battery')
  }
  if (isPoor(s.signal.category)) reasons.push(`Signal strength is ${s.signal.category}`)
  if (isPoor(s.signal.packetLossCategory)) {
    reasons.push(`Packet loss is ${s.signal.packetLossCategory}`)
  }
  if (s.snapshotsBlocked) reasons.push('Snapshots unavailable (motion detection is off for this device)')
  return { health: reasons.length ? 'degraded' : 'ok', healthReasons: reasons }
}
