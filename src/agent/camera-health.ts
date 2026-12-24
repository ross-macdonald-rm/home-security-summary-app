import type { AgentDb, HealthRow } from './db.js'
import type { Engine } from './engine.js'
import { LOW_BATTERY_PERCENT } from '../ring/health.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** Charging takes hours, so say so before Ring calls the battery low. */
const CHARGE_SOON_PERCENT = 30
/** Shorter drops are normal for battery cameras and not worth a mention. */
const NOTABLE_MS = 5 * 60_000
/** This many notable drops in a week, not all in the past day, is a problem that keeps coming back. */
const REPEAT_DROPS = 3
const WEEK = 7 * DAY
/** With less of the day checked than this, a camera could have dropped off without being noticed. */
const ENOUGH_CHECKS = 0.75
/** Online now, and offline for no more of the past day than this, a camera has broadly been working. */
const MOSTLY_WORKING = 0.25 * DAY

export interface CameraHealth {
  name: string
  battery: string
  status: 'online' | 'offline' | 'unknown'
  /** What the owner can do, most urgent first. Empty when nothing is needed. */
  actions: string[]
  /** A weakness the owner has accepted. Said only while the camera is working in spite of it. */
  known?: string
  /** What happened in the past 24 hours that is worth knowing */
  notes: string[]
  /** A problem that keeps coming back, which one day does not show */
  repeat?: string
  /** The last check was too long ago to say how the camera is now */
  old?: true
}

/** "about 45 minutes", "about 2 hours": checks run every 15 minutes, so nothing finer is known. */
export function roughly(ms: number): string {
  const minutes = Math.max(5, Math.round(ms / 300_000) * 5)
  if (minutes < 60) return `about ${minutes} minutes`
  const halves = Math.round(minutes / 30) / 2
  return `about ${halves} hour${halves === 1 ? '' : 's'}`
}

const weakWifi = (h: HealthRow) => (JSON.parse(h.reasons) as string[]).some((r) => /^(Signal strength|Packet loss)/.test(r))

function actionsFor(h: HealthRow): string[] {
  if (!h.online) return ['Check its power and Wi-Fi']
  const out: string[] = []
  const reasons = (JSON.parse(h.reasons) as string[]).filter((r) => !r.startsWith('Battery at'))
  const low = reasons.some((r) => /low battery/i.test(r))
  if (low || (h.battery !== null && h.battery <= LOW_BATTERY_PERCENT)) out.push('Charge the battery now')
  else if (h.battery !== null && h.battery <= CHARGE_SOON_PERCENT) out.push('Charge the battery soon')
  if (reasons.some((r) => r.startsWith('Snapshots unavailable'))) out.push('Turn on motion detection in the Ring app')
  return out
}

/** Drops over the past week, or since checks began if that is later. Nothing when the past day already tells the whole story. */
function repeated(db: AgentDb, engine: Engine, cameraId: number, now: number): string | undefined {
  const { clock } = engine
  const from = now - WEEK
  const drops = engine.outages().filter((o) => o.camera_id === cameraId && o.start_ts < now && (o.end_ts ?? now) > from)
    .map((o) => ({ start: Math.max(o.start_ts, from), end: Math.min(o.end_ts ?? now, now) })).filter((o) => o.end - o.start >= NOTABLE_MS)
  if (drops.length < REPEAT_DROPS || drops.every((o) => o.end > now - DAY)) return undefined
  const days = new Set(drops.map((o) => clock.dt(o.start).toISODate())).size
  const first = db.get<{ ts: number | null }>('SELECT min(ts) AS ts FROM health WHERE camera_id = ?', cameraId)?.ts ?? now
  const since = first > from + DAY ? `Since checks began on ${clock.dt(first).toFormat('ccc d LLL')}` : 'Past 7 days'
  return `${since}: offline ${drops.length} times${days > 1 ? ` on ${days} days` : ''}, ${roughly(drops.reduce((a, o) => a + o.end - o.start, 0))} in total`
}

/** Each camera now, and what went wrong in the past 24 hours. Facts come from Ring's own device status. */
export function cameraHealth(db: AgentDb, engine: Engine, now: number): { cameras: CameraHealth[]; checkedHours: number | null } {
  const { clock } = engine
  const from = now - DAY
  const cams = engine.cameras()
  const outages = engine.outages()
  const cameras = cams.map((c): CameraHealth => {
    const h = db.get<HealthRow>('SELECT * FROM health WHERE camera_id = ? AND ts <= ? ORDER BY ts DESC LIMIT 1', c.id, now)
    const battery = h?.battery != null ? `${h.battery}%` : c.kind.includes('mini') ? 'Plugged in' : 'No reading'
    if (!h) return { name: c.name, battery, status: 'unknown', actions: [], notes: ['Not checked yet'] }
    const notes: string[] = []
    const mine = outages.filter((o) => o.camera_id === c.id && o.start_ts < now && (o.end_ts ?? now) > from)
    const down = mine.reduce((a, o) => a + Math.min(o.end_ts ?? now, now) - Math.max(o.start_ts, from), 0)
    if (!h.online) {
      const open = mine.find((o) => o.end_ts === null)
      notes.push(open ? `Offline since ${clock.dateTime(open.start_ts)}` : 'Offline at the last check')
    } else if (down >= NOTABLE_MS) notes.push(`Offline ${mine.length === 1 ? 'once' : mine.length === 2 ? 'twice' : `${mine.length} times`}, ${roughly(down)} in total`)
    const old = now - h.ts > 2 * HOUR
    if (old) notes.push(`Last checked ${clock.dateTime(h.ts)}`)
    const repeat = repeated(db, engine, c.id, now)
    const actions = actionsFor(h)
    const drops = mine.filter((o) => Math.min(o.end_ts ?? now, now) - Math.max(o.start_ts, from) >= NOTABLE_MS).length
    // One good day settles a problem that kept coming back. The history stays on the page for the rest of the week.
    const keeps = drops >= REPEAT_DROPS || (repeat !== undefined && drops > 0)
    const working = Boolean(h.online) && !keeps && down <= MOSTLY_WORKING
    if (h.online && !working && !actions.length) actions.push(`${keeps ? 'Keeps going offline' : 'Was offline for much of the day'}. ${h.battery === null ? 'Check its power and' : 'Check the battery is fully in and'} that it’s connected to Wi-Fi`)
    return { name: c.name, battery, status: h.online ? 'online' : 'offline', actions, notes, ...(working && weakWifi(h) ? { known: 'Weak Wi-Fi is a known limitation' } : {}), ...(repeat ? { repeat } : {}), ...(old ? { old: true as const } : {}) }
  })
  // Checks stop while this Mac sleeps, and Ring does not report earlier drops afterwards.
  const checked = cams.map((c) => engine.coverage().shares(c.id, from, now)).filter((s) => s.hours > 0).map((s) => s.confirmed + s.outage)
  const share = checked.length ? checked.reduce((a, b) => a + b, 0) / checked.length : 0
  return { cameras, checkedHours: checked.length && share < ENOUGH_CHECKS ? Math.round(share * 24) : null }
}
