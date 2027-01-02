/**
 * The dashboard with an invented home: no Ring account, no real footage, nothing kept.
 * Usage: npm run demo                 a busy night, with part of it not checked
 *        npm run demo -- quiet        an ordinary night, checked all the way through
 *        npm run demo -- offline      a camera that went offline during the night and has not come back
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DateTime } from 'luxon'
import { classifyFromRing } from '../src/agent/classify.js'
import { ConfigStore } from '../src/agent/config.js'
import { FieldCipher } from '../src/agent/crypto.js'
import { Dashboard, DashboardAuth } from '../src/agent/dashboard.js'
import { AgentDb } from '../src/agent/db.js'
import { Engine } from '../src/agent/engine.js'
import { NIGHT_PICTURES_SCOPE } from '../src/agent/night.js'

const ZONE = 'Europe/London'
const PORT = Number(process.env['DEMO_PORT'] ?? 8400)
const DAYS = 60
const NIGHTS = ['busy', 'quiet', 'offline'] as const
const chosen = process.argv[2] ?? 'busy'
if (!(NIGHTS as readonly string[]).includes(chosen)) {
  process.stderr.write(`Unknown night "${chosen}". Choose one of: ${NIGHTS.join(', ')}.\n`)
  process.exit(1)
}
const scenario = chosen as (typeof NIGHTS)[number]

const CAMERAS = [
  { id: 1, name: 'Porch', kind: 'cocoa_doorbell_v2', doorbell: 1, battery: 81, rssi: -52 },
  { id: 2, name: 'Front Gate', kind: 'cocoa_camera', doorbell: 0, battery: 64, rssi: -58 },
  { id: 3, name: 'Side Path', kind: 'cocoa_camera', doorbell: 0, battery: 19, rssi: -71 },
  { id: 4, name: 'Hallway', kind: 'stickup_cam_mini', doorbell: 0, battery: null, rssi: -47 },
] as const

/** Small seeded generator, so that everyone sees the same invented home. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const dir = mkdtempSync(path.join(os.tmpdir(), 'home-security-demo-'))
// Also after a crash: nothing is left behind.
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
const cipher = new FieldCipher(Buffer.alloc(32, 1)) // Not a secret: there is nothing real to protect.
const db = new AgentDb(path.join(dir, 'demo.db'), cipher)
const config = new ConfigStore(null, { notifications: { channels: [] }, dashboard: { port: PORT } })
const now = Date.now()
const today = DateTime.fromMillis(now, { zone: ZONE }).startOf('day')
const rand = random(42)
let n = 0

function event(camera: number, ts: number, type: 'human' | 'vehicle' | null, kind = 'motion'): string {
  const c = CAMERAS.find((x) => x.id === camera)
  if (!c || ts > now) return ''
  ts = Math.floor(ts)
  const ring = { kind, ringType: type, ringPerson: type === 'human' ? true : null }
  const id = String(9_000_000_000 + n++)
  db.upsertEvent({ id, cameraId: c.id, cameraName: c.name, locationId: 'demo', ts, recordingStatus: 'ready', durationS: null, ...ring, ...classifyFromRing(ring) }, ts)
  return id
}

for (const c of CAMERAS) db.run('INSERT INTO cameras VALUES (?, ?, ?, ?, ?, ?, ?)', c.id, c.name, 'demo', 'Demo home', c.kind, c.doorbell, now)

// Last night, whenever the demo is started: the latest night that has already ended.
const night = today.minus({ days: now >= today.set({ hour: 6 }).toMillis() ? 0 : 1 })
const outages: Array<{ start: number; end: number | null }> = [
  { start: today.minus({ days: 3 }).set({ hour: 13 }).toMillis(), end: today.minus({ days: 3 }).set({ hour: 18, minute: 30 }).toMillis() },
  { start: night.set({ hour: 6 }).toMillis(), end: night.set({ hour: 6, minute: 45 }).toMillis() },
].filter((o) => o.end < now)
if (scenario === 'quiet') outages.splice(1)
if (scenario === 'offline') outages.splice(1, 1, { start: night.set({ hour: 1, minute: 40 }).toMillis(), end: null })
/** On a busy night, checks stopped for a while, as they do when the Mac sleeps. The page must say so. */
const asleep = scenario === 'busy' ? { start: night.set({ hour: 3, minute: 5 }).toMillis(), end: night.set({ hour: 4, minute: 20 }).toMillis() } : null
const outside = (camera: number, ts: number) => camera !== 3 || !outages.some((o) => ts >= o.start && ts <= (o.end ?? now))

for (let d = DAYS; d >= 0; d--) {
  const day = today.minus({ days: d })
  const at = (hour: number, minute = rand() * 60) => day.set({ hour, minute: Math.floor(minute), second: Math.floor(rand() * 60) }).toMillis()
  const weekend = day.weekday > 5
  // Daily life: busy mornings and early evenings, quiet nights.
  const perHour = [0.2, 0, 0, 0, 0, 0.3, 0.6, weekend ? 0.8 : 2.4, weekend ? 1.4 : 3, 1.6, 1.4, 1.5, 1.8, 1.5, 1.4, 2.2, 2.6, 3, 2.6, 1.6, 1, 1, 0.5]
  perHour.forEach((mean, hour) => {
    for (const c of CAMERAS) {
      const share = c.id === 2 ? 1.3 : c.id === 3 ? 0.35 : c.id === 4 ? 0.6 : 0.8
      const count = Math.floor(mean * share * (0.4 + rand() * 1.2) + rand())
      for (let i = 0; i < count && mean > 0; i++) {
        const ts = at(hour)
        if (!outside(c.id, ts)) continue
        const r = rand()
        event(c.id, ts, c.id === 4 ? 'human' : r < (c.id === 2 ? 0.55 : 0.12) ? 'vehicle' : r < 0.9 ? 'human' : null)
        // Someone walking in is usually seen by the gate and the porch.
        if (c.id === 2 && r >= 0.55 && r < 0.85) event(1, ts + 15_000 + rand() * 30_000, 'human', rand() < 0.15 ? 'ding' : 'motion')
      }
    }
  })
  // A few things worth finding. The same visit on several nights makes a pattern.
  if ([2, 4, 5].includes(d)) for (const c of [2, 1]) event(c, at(2, 20 + rand() * 20), 'human')
  if (d === 9) for (let i = 0; i < 9; i++) event(3, at(15, 5 + i * 2.5), null)
}

const pictured: Array<[string, string]> = []
for (const [camera, hour, minute, type, scene] of [[2, 1, 12, 'vehicle', 'car'], [2, 2, 31, 'human', 'gate'], [1, 2, 32, 'human', 'porch'], [3, 4, 47, null, 'side']] as const) {
  if (scenario !== 'busy' && scene !== 'car') continue
  pictured.push([event(camera, night.set({ hour, minute, second: 20 }).toMillis(), type), scene])
}

const HEALTH_DAYS = 14
for (let ts = now - HEALTH_DAYS * 86_400_000; ts <= now; ts += 15 * 60_000) {
  if (asleep && ts > asleep.start && ts < asleep.end) continue
  for (const c of CAMERAS) {
    const online = outside(c.id, ts)
    const low = c.battery !== null && c.battery <= 20
    const battery = c.battery === null ? null : Math.min(100, Math.round(c.battery + ((now - ts) / 86_400_000) * 1.1))
    db.run('INSERT INTO health VALUES (?, ?, ?, ?, ?, ?, ?)', c.id, ts, online ? 1 : 0, battery, Math.round(c.rssi + rand() * 4 - 2), online ? (low ? 'degraded' : 'ok') : 'offline', JSON.stringify(low ? [`Battery at ${battery}%`] : []))
  }
}
for (const o of outages) db.run('INSERT INTO outages (camera_id, start_ts, end_ts) VALUES (3, ?, ?)', o.start, o.end)

for (const [k, v] of Object.entries({ ring_state: 'connected', ring_state_since: now, started_at: now, last_status_poll: now, last_event_poll: now, installed_at: now - DAYS * 86_400_000, 'backfill:demo': 'done', heartbeat: now })) db.setState(k, v)

const engine = new Engine(db, () => config.value, ZONE)
engine.localise()
engine.refreshAll()

// Drawings stand in for camera pictures.
let demoDir = path.dirname(fileURLToPath(import.meta.url))
while (!existsSync(path.join(demoDir, 'assets', 'demo')) && demoDir !== path.dirname(demoDir)) demoDir = path.dirname(demoDir)
for (const [id, scene] of pictured) for (const i of [1, 2, 3]) db.addImage(id, (i - 1) * 9, readFileSync(path.join(demoDir, 'assets', 'demo', `${scene}-${i}.jpg`)))
db.grantConsent(NIGHT_PICTURES_SCOPE, 'ring', 'Demo')
db.audit('agent', 'demo.created', `${n} invented events`)

const auth = new DashboardAuth(cipher.derive('dashboard'))
const server = await new Dashboard({
  db, engine, config, auth,
}).listen(PORT)
const beat = setInterval(() => ['heartbeat', 'last_event_poll', 'last_status_poll'].forEach((k) => db.setState(k, Date.now())), 60_000)

process.stdout.write(`Demo home with ${n} invented events.\nOpen: http://127.0.0.1:${PORT}/login?code=${encodeURIComponent(auth.loginCode())}\nThe link works once, within two minutes. Press Ctrl-C to stop; everything is then deleted.\n`)

const end = () => {
  clearInterval(beat)
  server.close()
  server.closeAllConnections()
  db.close()
  process.exit(0)
}
process.on('SIGINT', end)
process.on('SIGTERM', end)
