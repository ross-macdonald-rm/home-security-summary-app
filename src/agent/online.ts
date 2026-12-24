import { createHash } from 'node:crypto'
import type { AgentConfig } from './config.js'
import type { AgentDb } from './db.js'
import type { Engine } from './engine.js'
import { lastNight, nextForPictures, NIGHT_PICTURES_SCOPE, nightSummary } from './night.js'

/** Permission to keep a copy of the reports and pictures online. It names the address, so a new address needs a new permission. */
export const ONLINE_SCOPE = 'online-copy'
const MIN = 60_000
const HISTORY_NIGHTS = 90
/** Ring can take a few minutes to list the last events of the night. */
const SETTLE_MS = 5 * MIN
/** One stubborn recording must not hold back the news that the report is ready. */
const PICTURE_WAIT_MS = 60 * MIN

/** What was published for the latest night, once it was complete. Kept under `online_ready`. */
export interface Published {
  date: string
  events: number
  check: number
  /** Cameras that were offline or unchecked for part of the night, in the words the page uses */
  missed: string[]
}
/** Send the latest report this often even when nothing has changed, so that the page can show how fresh it is. */
const REFRESH_MS = 30 * MIN

/** Everything on the Mac's own page, except when events were last collected: that changes every few minutes, and `checkedAt` says it instead. */
export function forOnline({ collectedAt: _c, ...s }: ReturnType<typeof nightSummary>) {
  return s
}

export interface OnlineDeps {
  db: AgentDb
  engine: Engine
  config: () => AgentConfig
  key: () => Promise<string | null>
  now: () => number
}

/** One request to the online copy. The key only ever goes to the address that was allowed. */
export async function callOnline(base: string, key: string, method: string, path: string, body?: string | Buffer): Promise<unknown> {
  const res = await fetch(new URL(path, base), {
    method, headers: { authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(45_000),
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : new Uint8Array(body) }),
  })
  if (!res.ok) throw new Error(`The online copy answered ${res.status}`)
  return res.json()
}

/** Keeps the online copy the same as this Mac: new reports, late pictures, and anything deleted here. */
export class OnlineCopy {
  private readonly sent = new Map<string, string>()
  private readonly hashes = new Map<string, string>()
  private lastSent = 0
  private back = 0
  private caughtUp = false
  private target = ''
  private waiting: { night: number; since: number } | null = null

  constructor(private readonly d: OnlineDeps) {}

  /** Sends the latest report if it changed, and checks one earlier night. Returns the delay until the next run. */
  async run(): Promise<number> {
    const { db, engine, now } = this.d
    const cfg = this.d.config()
    const base = cfg.online.url
    if (!base || !db.hasConsent(ONLINE_SCOPE, base)) return MIN
    const key = await this.d.key()
    if (!key) throw new Error('The key for the online copy is missing')
    // `erase` empties the online copy, so everything that is left has to be sent again.
    const target = `${base} ${db.getState('online_reset') ?? ''}`
    if (target !== this.target) {
      this.sent.clear()
      this.target = target
      this.back = 0
      this.caughtUp = false
    }
    const complete = this.complete()
    const s = await this.send(base, key, now(), true)
    if (complete) db.setState('online_ready', JSON.stringify({ date: s.date, events: s.events.length, check: s.check.length, missed: s.missed } satisfies Published))
    const first = db.get<{ ts: number | null }>('SELECT min(ts) AS ts FROM events')?.ts ?? now()
    const night = lastNight(engine, cfg.overnight, now(), ++this.back)
    if (this.back >= HISTORY_NIGHTS || night.start < first) {
      this.back = 0
      this.caughtUp = true
    } else await this.send(base, key, night.end + 180 * MIN, false)
    return this.caughtUp ? MIN : 2000
  }

  /** Is everything for last night on this Mac: its events, and the pictures of them? */
  private complete(): boolean {
    const { db, engine, now } = this.d
    const cfg = this.d.config()
    const { end } = lastNight(engine, cfg.overnight, now())
    if (Number(db.getState('last_event_poll') ?? 0) < end + SETTLE_MS || Number(db.getState('analyse_from') ?? 0)) return false
    if (!db.hasConsent(NIGHT_PICTURES_SCOPE, 'ring') || !nextForPictures(db, engine, cfg, now())) return true
    if (this.waiting?.night !== end) this.waiting = { night: end, since: now() }
    return now() - this.waiting.since >= PICTURE_WAIT_MS
  }

  private async send(base: string, key: string, asOf: number, latest: boolean): Promise<ReturnType<typeof nightSummary>> {
    const { db, engine, now } = this.d
    const cfg = this.d.config()
    // Notes stay on this Mac unless they were allowed online separately.
    const s = nightSummary(db, engine, { ...cfg, ai: { ...cfg.ai, notes: cfg.ai.notes && cfg.online.notes } }, asOf)
    const files = new Map<string, number>()
    const online = (list: typeof s.pictures) => list.map((p) => ({ ...p, images: p.images.map((i) => {
      // The database can use a number again after a picture is deleted, so the event is part of the name.
      const name = `${p.id}:${i.id}`
      let hash = this.hashes.get(name)
      if (!hash) this.hashes.set(name, (hash = createHash('sha256').update(db.image(i.id) as Buffer).digest('hex')))
      files.set(`${s.date}/${hash}`, i.id)
      return { ...i, id: `${s.date}/${hash}` }
    }) }))
    // Only pictures that the page shows are sent, and notices about this Mac belong to the latest report.
    const kept = forOnline(s)
    const report = { ...kept, check: online(s.check), pictures: online(s.pictures), events: kept.events.map((e) => ({ ...e, images: [] })), notices: latest ? s.notices : [] }
    const version = JSON.stringify(report)
    if (this.sent.get(s.date) === version && !(latest && now() - this.lastSent >= REFRESH_MS)) return s
    const { missing } = (await callOnline(base, key, 'PUT', `/sync/${s.date}`, JSON.stringify({ ...report, checked: engine.clock.dateTime(asOf), checkedAt: asOf }))) as { missing: string[] }
    for (const id of missing) {
      const image = files.get(id)
      const jpeg = image === undefined ? null : db.image(image)
      if (jpeg) await callOnline(base, key, 'PUT', `/sync/${id}`, jpeg)
    }
    this.sent.set(s.date, version)
    if (latest) {
      this.lastSent = now()
      db.setState('online_sent', now())
    }
    return s
  }
}
