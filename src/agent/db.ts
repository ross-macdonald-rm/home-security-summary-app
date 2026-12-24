import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, promises as fs, rmSync } from 'node:fs'
import path from 'node:path'
import { backup, DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { FieldCipher } from './crypto.js'
import type { Behaviour, Category, CategorySource, Label, ScoreDetail } from './types.js'

export const MIGRATIONS = [
  `
  CREATE TABLE cameras (id INTEGER PRIMARY KEY, name TEXT NOT NULL, location_id TEXT NOT NULL, location_name TEXT NOT NULL, kind TEXT NOT NULL, is_doorbell INTEGER NOT NULL, last_seen INTEGER NOT NULL);
  CREATE TABLE events (
    id TEXT PRIMARY KEY, camera_id INTEGER NOT NULL, camera_name TEXT NOT NULL, location_id TEXT NOT NULL,
    kind TEXT NOT NULL, ts INTEGER NOT NULL, ring_type TEXT, ring_person INTEGER, recording_status TEXT,
    duration_s REAL, category TEXT NOT NULL, confidence REAL NOT NULL, category_source TEXT NOT NULL,
    behaviours TEXT NOT NULL DEFAULT '[]', description_enc BLOB, duplicate_of TEXT, incident_id TEXT,
    score INTEGER, score_json TEXT, label TEXT, label_at INTEGER, note_enc BLOB,
    first_seen_at INTEGER NOT NULL, alerted_at INTEGER, media_at INTEGER, ai_at INTEGER, ai_model TEXT
  ) STRICT;
  CREATE INDEX events_ts ON events(ts);
  CREATE INDEX events_camera_ts ON events(camera_id, ts);
  CREATE INDEX events_incident ON events(incident_id);
  CREATE INDEX events_score ON events(score, ts);
  CREATE TABLE incidents (id TEXT PRIMARY KEY, start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL, cameras TEXT NOT NULL, category TEXT NOT NULL, event_count INTEGER NOT NULL, score INTEGER, top_event_id TEXT) STRICT;
  CREATE INDEX incidents_ts ON incidents(start_ts);
  CREATE TABLE health (camera_id INTEGER NOT NULL, ts INTEGER NOT NULL, online INTEGER NOT NULL, battery INTEGER, rssi INTEGER, state TEXT NOT NULL, reasons TEXT NOT NULL, PRIMARY KEY (camera_id, ts)) STRICT, WITHOUT ROWID;
  CREATE TABLE outages (id INTEGER PRIMARY KEY, camera_id INTEGER NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER, notified_at INTEGER) STRICT;
  CREATE TABLE images (id INTEGER PRIMARY KEY, event_id TEXT NOT NULL, offset_s REAL NOT NULL, created_at INTEGER NOT NULL, data_enc BLOB NOT NULL) STRICT;
  CREATE INDEX images_event ON images(event_id);
  CREATE TABLE patterns (key TEXT PRIMARY KEY, type TEXT NOT NULL, severity TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, evidence TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, active INTEGER NOT NULL) STRICT;
  CREATE TABLE reports (id TEXT PRIMARY KEY, type TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL, created_at INTEGER NOT NULL, body_enc BLOB NOT NULL) STRICT;
  CREATE TABLE notifications (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL, channel TEXT NOT NULL, status TEXT NOT NULL, reason TEXT) STRICT;
  CREATE INDEX notifications_ts ON notifications(ts);
  CREATE TABLE ai_calls (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, event_id TEXT NOT NULL, images INTEGER NOT NULL, input_tokens INTEGER, output_tokens INTEGER, ok INTEGER NOT NULL, error TEXT) STRICT;
  CREATE TABLE consents (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, target TEXT NOT NULL, statement TEXT NOT NULL, granted_at INTEGER NOT NULL, revoked_at INTEGER) STRICT;
  CREATE TABLE audit (seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL) STRICT;
  CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  `,
  // 2: Local calendar columns let SQL do the aggregation; Ring's own tag is kept apart from later classifications.
  `
  ALTER TABLE events ADD COLUMN local_day INTEGER;
  ALTER TABLE events ADD COLUMN local_hour INTEGER;
  ALTER TABLE events ADD COLUMN ring_category TEXT;
  UPDATE events SET ring_category = CASE category_source WHEN 'ring' THEN category WHEN 'rule' THEN 'unknown' END;
  CREATE INDEX events_local ON events(local_day, camera_id);
  CREATE TABLE gaps (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL) STRICT;
  CREATE INDEX gaps_ts ON gaps(end_ts);
  ALTER TABLE patterns ADD COLUMN facts TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE patterns ADD COLUMN dismissed_at INTEGER;
  CREATE TABLE samples (id INTEGER PRIMARY KEY, batch INTEGER NOT NULL, event_id TEXT NOT NULL, band TEXT NOT NULL, score INTEGER NOT NULL, verdict TEXT, reviewed_at INTEGER) STRICT;
  CREATE INDEX samples_batch ON samples(batch);
  CREATE TABLE observations (id INTEGER PRIMARY KEY, event_id TEXT NOT NULL, source TEXT NOT NULL, model TEXT NOT NULL, created_at INTEGER NOT NULL, data_enc BLOB NOT NULL) STRICT;
  CREATE INDEX observations_event ON observations(event_id);
  CREATE TABLE bench_clips (event_id TEXT PRIMARY KEY, camera_name TEXT NOT NULL, ts INTEGER NOT NULL, split TEXT NOT NULL, duration_s REAL, added_at INTEGER NOT NULL, truth TEXT, truth_at INTEGER) STRICT;
  CREATE TABLE bench_results (event_id TEXT NOT NULL, method TEXT NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (event_id, method)) STRICT;
  `,
  // The clearest picture of an event, shown first
  `ALTER TABLE images ADD COLUMN best INTEGER NOT NULL DEFAULT 0;`,
]

export interface EventRow {
  id: string
  camera_id: number
  camera_name: string
  location_id: string
  kind: string
  ts: number
  ring_type: string | null
  ring_person: number | null
  recording_status: string | null
  duration_s: number | null
  category: Category
  confidence: number
  category_source: CategorySource
  behaviours: string
  description_enc: Uint8Array | null
  duplicate_of: string | null
  incident_id: string | null
  score: number | null
  score_json: string | null
  label: Label | null
  label_at: number | null
  note_enc: Uint8Array | null
  first_seen_at: number
  alerted_at: number | null
  media_at: number | null
  ai_at: number | null
  ai_model: string | null
  local_day: number | null
  local_hour: number | null
  /** What Ring's own tag means, never changed by rules, models or people */
  ring_category: Category | null
}
export interface GapRow {
  /** agent: this program was not running. ring: it ran but could not reach Ring. */
  kind: 'agent' | 'ring'
  start_ts: number
  end_ts: number
}
export interface IncidentRow {
  id: string
  start_ts: number
  end_ts: number
  cameras: string
  category: Category
  event_count: number
  score: number | null
  top_event_id: string | null
}
export interface CameraRow {
  id: number
  name: string
  location_id: string
  location_name: string
  kind: string
  is_doorbell: number
  last_seen: number
}
export interface HealthRow {
  camera_id: number
  ts: number
  online: number
  battery: number | null
  rssi: number | null
  state: string
  reasons: string
}
export interface OutageRow {
  id: number
  camera_id: number
  start_ts: number
  end_ts: number | null
  notified_at: number | null
}
export interface PatternRow {
  key: string
  type: string
  severity: string
  title: string
  detail: string
  evidence: string
  first_seen: number
  last_seen: number
  active: number
  facts: string
  dismissed_at: number | null
}

export interface NewEvent {
  id: string
  cameraId: number
  cameraName: string
  locationId: string
  kind: string
  ts: number
  ringType: string | null
  ringPerson: boolean | null
  recordingStatus: string | null
  durationS: number | null
  category: Category
  confidence: number
}

export const DAY_MS = 86_400_000

/** All database access of the agent. Synchronous by design: every statement is small and local. */
export class AgentDb {
  readonly sql: DatabaseSync

  constructor(
    readonly file: string,
    private readonly cipher: FieldCipher,
    opts: { readOnly?: boolean } = {},
  ) {
    if (file !== ':memory:' && !opts.readOnly) mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const isNew = file === ':memory:' || !existsSync(file)
    this.sql = new DatabaseSync(file, { readOnly: opts.readOnly ?? false, timeout: 10_000 })
    if (opts.readOnly) return
    if (file !== ':memory:') chmodSync(file, 0o600)
    if (isNew) this.sql.exec('PRAGMA auto_vacuum = INCREMENTAL')
    // secure_delete overwrites deleted content, so expired images do not linger in free pages.
    this.sql.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA secure_delete = ON; PRAGMA foreign_keys = ON')
    this.migrate()
  }

  private migrate(): void {
    const current = (this.sql.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    if (current > MIGRATIONS.length) throw new Error('The agent database was created by a newer version of this program')
    if (current > 0 && current < MIGRATIONS.length && this.file !== ':memory:') this.copyBeforeUpgrade(current)
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.tx(() => {
        this.sql.exec(MIGRATIONS[v] as string)
        this.sql.exec(`PRAGMA user_version = ${v + 1}`)
      })
    }
  }

  /** A way back if an upgrade goes wrong. Ordinary backup rotation leaves these copies alone. */
  private copyBeforeUpgrade(version: number): void {
    const dir = path.join(path.dirname(this.file), 'backups')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const dest = path.join(dir, `before-upgrade-from-v${version}.db`)
    rmSync(dest, { force: true })
    this.sql.prepare('VACUUM INTO ?').run(dest)
    chmodSync(dest, 0o600)
  }

  tx<T>(fn: () => T): T {
    this.sql.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.sql.exec('COMMIT')
      return out
    } catch (e) {
      this.sql.exec('ROLLBACK')
      throw e
    }
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.sql.prepare(sql).all(...params) as T[]
  }
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.sql.prepare(sql).get(...params) as T | undefined
  }
  run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.sql.prepare(sql).run(...params).changes)
  }

  /* ---- state, audit, consent ---- */

  getState(key: string): string | null {
    return this.get<{ value: string }>('SELECT value FROM state WHERE key = ?', key)?.value ?? null
  }
  setState(key: string, value: string | number): void {
    this.run('INSERT INTO state VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value))
  }

  /** Append-only and hash-chained: editing or removing an entry in the middle breaks the chain. */
  /** Leave work for the analysis: everything from this time on needs a look. */
  queueAnalysis(from: number): void {
    this.tx(() => this.setState('analyse_from', Math.min(from, Number(this.getState('analyse_from')) || Infinity)))
  }
  /** Take that work. Null when there is none. */
  takeAnalysis(): number | null {
    return this.tx(() => {
      const from = Number(this.getState('analyse_from')) || null
      if (from) this.setState('analyse_from', 0)
      return from
    })
  }

  audit(actor: 'agent' | 'user' | 'dashboard', action: string, detail = '', now = Date.now()): void {
    const write = () => {
      const prev = this.get<{ hash: string }>('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1')?.hash ?? 'genesis'
      const hash = createHash('sha256').update(JSON.stringify([prev, now, actor, action, detail])).digest('hex')
      this.run('INSERT INTO audit (ts, actor, action, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?)', now, actor, action, detail, prev, hash)
    }
    // Read and write under one lock: two processes adding at once would otherwise both follow the same entry.
    if (this.sql.isTransaction) write()
    else this.tx(write)
  }

  verifyAudit(): { ok: boolean; entries: number; brokenAt?: number } {
    const rows = this.all<{ seq: number; ts: number; actor: string; action: string; detail: string; prev_hash: string; hash: string }>('SELECT * FROM audit ORDER BY seq')
    let prev = rows[0]?.prev_hash
    for (const r of rows) {
      const hash = createHash('sha256').update(JSON.stringify([r.prev_hash, r.ts, r.actor, r.action, r.detail])).digest('hex')
      if (r.prev_hash !== prev || r.hash !== hash) return { ok: false, entries: rows.length, brokenAt: r.seq }
      prev = r.hash
    }
    return { ok: true, entries: rows.length }
  }

  grantConsent(scope: string, target: string, statement: string, now = Date.now()): void {
    this.revokeConsent(scope, now)
    this.run('INSERT INTO consents (scope, target, statement, granted_at) VALUES (?, ?, ?, ?)', scope, target, statement, now)
    this.audit('user', 'consent.granted', `${scope}: ${target}`, now)
  }
  revokeConsent(scope: string, now = Date.now()): boolean {
    const n = this.run('UPDATE consents SET revoked_at = ? WHERE scope = ? AND revoked_at IS NULL', now, scope)
    if (n) this.audit('user', 'consent.revoked', scope, now)
    return n > 0
  }
  hasConsent(scope: string, target: string): boolean {
    return this.get('SELECT 1 FROM consents WHERE scope = ? AND target = ? AND revoked_at IS NULL', scope, target) !== undefined
  }

  /* ---- events ---- */

  /** Insert a Ring event or refresh what Ring may fill in later. Returns 'new', 'changed' or 'same'. */
  upsertEvent(e: NewEvent, now = Date.now()): 'new' | 'changed' | 'same' {
    const old = this.get<EventRow>('SELECT * FROM events WHERE id = ?', e.id)
    const person = e.ringPerson === null ? null : Number(e.ringPerson)
    if (!old) {
      this.run(
        `INSERT INTO events (id, camera_id, camera_name, location_id, kind, ts, ring_type, ring_person, recording_status, duration_s, category, confidence, category_source, first_seen_at, ring_category)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ring', ?, ?)`,
        e.id, e.cameraId, e.cameraName, e.locationId, e.kind, e.ts, e.ringType, person, e.recordingStatus, e.durationS, e.category, e.confidence, now, e.category,
      )
      return 'new'
    }
    if (old.ring_type === e.ringType && old.ring_person === person && old.recording_status === e.recordingStatus) return 'same'
    this.run('UPDATE events SET ring_type = ?, ring_person = ?, recording_status = ?, duration_s = COALESCE(duration_s, ?), ring_category = ? WHERE id = ?', e.ringType, person, e.recordingStatus, e.durationS, e.category, e.id)
    // An AI or human classification outranks Ring's tag.
    if (old.category_source === 'ring' || old.category_source === 'rule') this.setCategory(e.id, e.category, e.confidence, 'ring')
    return 'changed'
  }

  setCategory(id: string, category: Category, confidence: number, source: CategorySource): void {
    this.run('UPDATE events SET category = ?, confidence = ?, category_source = ? WHERE id = ?', category, confidence, source, id)
  }

  setAnalysis(id: string, a: { behaviours: Behaviour[]; description: string; model: string }, now = Date.now()): void {
    this.run('UPDATE events SET behaviours = ?, description_enc = ?, ai_at = ?, ai_model = ? WHERE id = ?', JSON.stringify(a.behaviours), this.cipher.seal(a.description, `description:${id}`), now, a.model, id)
  }
  description(e: Pick<EventRow, 'id' | 'description_enc'>): string | null {
    return this.cipher.openText(e.description_enc, `description:${e.id}`)
  }

  setLabel(id: string, label: Label | null, note: string | null, category: Category | null, now = Date.now()): boolean {
    const n = this.run('UPDATE events SET label = ?, label_at = ?, note_enc = ? WHERE id = ?', label, label ? now : null, note ? this.cipher.seal(note, `note:${id}`) : null, id)
    if (n && category) this.setCategory(id, category, 1, 'user')
    return n > 0
  }
  note(e: Pick<EventRow, 'id' | 'note_enc'>): string | null {
    return this.cipher.openText(e.note_enc, `note:${e.id}`)
  }

  setScore(id: string, detail: ScoreDetail): void {
    this.run('UPDATE events SET score = ?, score_json = ? WHERE id = ?', detail.score, JSON.stringify(detail), id)
  }

  event(id: string): EventRow | undefined {
    return this.get<EventRow>('SELECT * FROM events WHERE id = ?', id)
  }
  eventsBetween(start: number, end: number): EventRow[] {
    return this.all<EventRow>('SELECT * FROM events WHERE ts >= ? AND ts < ? ORDER BY ts, id', start, end)
  }

  /** What a model reported about an event. Kept beside Ring's classification, never in its place. */
  addObservation(eventId: string, source: string, model: string, data: unknown, now = Date.now()): void {
    this.run('DELETE FROM observations WHERE event_id = ? AND source = ? AND model = ?', eventId, source, model)
    this.run('INSERT INTO observations (event_id, source, model, created_at, data_enc) VALUES (?, ?, ?, ?, ?)', eventId, source, model, now, this.cipher.seal(JSON.stringify(data), `observation:${eventId}:${source}`))
  }
  observations(eventId: string): Array<{ source: string; model: string; at: number; data: Record<string, unknown> }> {
    return this.all<{ source: string; model: string; created_at: number; data_enc: Uint8Array }>('SELECT * FROM observations WHERE event_id = ? ORDER BY created_at', eventId).map((r) => ({
      source: r.source, model: r.model, at: r.created_at, data: JSON.parse(this.cipher.openText(r.data_enc, `observation:${eventId}:${r.source}`) ?? '{}') as Record<string, unknown>,
    }))
  }

  /* ---- images and reports ---- */

  addImage(eventId: string, offsetS: number, jpeg: Buffer, now = Date.now(), best = false): void {
    const id = Number(this.sql.prepare('INSERT INTO images (event_id, offset_s, created_at, data_enc, best) VALUES (?, ?, ?, ?, ?)').run(eventId, offsetS, now, Buffer.alloc(0), Number(best)).lastInsertRowid)
    this.run('UPDATE images SET data_enc = ? WHERE id = ?', this.cipher.seal(jpeg, `image:${id}`), id)
  }
  image(id: number): Buffer | null {
    const row = this.get<{ data_enc: Uint8Array }>('SELECT data_enc FROM images WHERE id = ?', id)
    return row ? this.cipher.open(row.data_enc, `image:${id}`) : null
  }
  imagesFor(eventId: string): Array<{ id: number; offset_s: number; best: number }> {
    return this.all('SELECT id, offset_s, best FROM images WHERE event_id = ? ORDER BY offset_s', eventId)
  }

  saveReport(r: { id: string; type: string; start: number; end: number; body: unknown }, now = Date.now()): void {
    this.run('INSERT OR REPLACE INTO reports VALUES (?, ?, ?, ?, ?, ?)', r.id, r.type, r.start, r.end, now, this.cipher.seal(JSON.stringify(r.body), `report:${r.id}`))
  }
  report<T>(id: string): T | null {
    const row = this.get<{ body_enc: Uint8Array }>('SELECT body_enc FROM reports WHERE id = ?', id)
    const text = this.cipher.openText(row?.body_enc, `report:${id}`)
    return text ? (JSON.parse(text) as T) : null
  }

  /* ---- upkeep ---- */

  applyRetention(r: { eventDays: number; imageDays: number; reportDays: number; auditDays: number }, now = Date.now()): Record<string, number> {
    const before = (days: number) => now - days * DAY_MS
    const removed = this.tx(() => ({
      images: this.run('DELETE FROM images WHERE created_at < ? OR event_id IN (SELECT id FROM events WHERE ts < ?)', before(r.imageDays), before(r.eventDays)),
      incidents: this.run('DELETE FROM incidents WHERE end_ts < ?', before(r.eventDays)),
      health: this.run('DELETE FROM health WHERE ts < ?', before(r.eventDays)),
      outages: this.run('DELETE FROM outages WHERE end_ts < ?', before(r.eventDays)),
      gaps: this.run('DELETE FROM gaps WHERE end_ts < ?', before(r.eventDays)),
      observations: this.run('DELETE FROM observations WHERE event_id IN (SELECT id FROM events WHERE ts < ?)', before(r.eventDays)),
      samples: this.run('DELETE FROM samples WHERE event_id IN (SELECT id FROM events WHERE ts < ?)', before(r.eventDays)),
      benchResults: this.run('DELETE FROM bench_results WHERE event_id IN (SELECT event_id FROM bench_clips WHERE ts < ?)', before(r.eventDays)),
      benchClips: this.run('DELETE FROM bench_clips WHERE ts < ?', before(r.eventDays)),
      patterns: this.run('DELETE FROM patterns WHERE active = 0 AND last_seen < ?', before(r.eventDays)),
      events: this.run('DELETE FROM events WHERE ts < ?', before(r.eventDays)),
      reports: this.run('DELETE FROM reports WHERE created_at < ?', before(r.reportDays)),
      notifications: this.run('DELETE FROM notifications WHERE ts < ?', before(r.eventDays)),
      aiCalls: this.run('DELETE FROM ai_calls WHERE ts < ?', before(r.reportDays)),
      audit: this.run('DELETE FROM audit WHERE ts < ?', before(r.auditDays)),
    }))
    this.sql.exec('PRAGMA incremental_vacuum')
    return removed
  }

  /** Erase everything recorded in a period, e.g. after an erasure request from a neighbour or visitor. */
  erase(start: number, end: number, cameraId?: number): { events: number; images: number; reports: number } {
    const cam = cameraId ?? null
    const out = this.tx(() => {
      const where = 'ts >= ? AND ts < ? AND (? IS NULL OR camera_id = ?)'
      const images = this.run(`DELETE FROM images WHERE event_id IN (SELECT id FROM events WHERE ${where})`, start, end, cam, cam)
      this.run(`DELETE FROM incidents WHERE id IN (SELECT incident_id FROM events WHERE ${where})`, start, end, cam, cam)
      for (const t of ['observations', 'samples', 'bench_results', 'bench_clips']) this.run(`DELETE FROM ${t} WHERE event_id IN (SELECT id FROM events WHERE ${where})`, start, end, cam, cam)
      const events = this.run(`DELETE FROM events WHERE ${where}`, start, end, cam, cam)
      // Reports quote individual events, so any report covering the period goes too.
      const reports = this.run('DELETE FROM reports WHERE start_ts < ? AND end_ts > ?', end, start)
      return { events, images, reports }
    })
    this.audit('user', 'data.erased', JSON.stringify({ ...out, start, end, cameraId: cam }))
    this.sql.exec('PRAGMA incremental_vacuum; PRAGMA wal_checkpoint(TRUNCATE)')
    return out
  }

  async backupTo(dir: string, keep: number, stamp: string): Promise<string | null> {
    if (keep <= 0) return null
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const dest = path.join(dir, `agent-${stamp}.db`)
    await backup(this.sql, `${dest}.tmp`)
    await fs.chmod(`${dest}.tmp`, 0o600)
    const copy = new DatabaseSync(`${dest}.tmp`)
    const check = copy.prepare('PRAGMA quick_check').get() as { quick_check: string }
    copy.close()
    if (check.quick_check !== 'ok') throw new Error('The new backup failed its integrity check')
    await fs.rename(`${dest}.tmp`, dest)
    const names = (await fs.readdir(dir)).filter((n) => /^agent-[\w-]+\.db$/.test(n)).sort()
    for (const n of names.slice(0, Math.max(0, names.length - keep))) await fs.rm(path.join(dir, n), { force: true })
    return dest
  }

  close(): void {
    this.sql.close()
  }
}
