import { promises as fs } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { FieldCipher } from './crypto.js'
import { DAY_MS, type AgentDb, type EventRow } from './db.js'
import { median } from './clock.js'
import { wilson } from './stats.js'
import type { VisionResult } from './vision/worker.js'

/** Permission to keep whole recordings for a while, which ordinary operation never does. */
export const BENCHMARK_SCOPE = 'benchmark'
export const SPLITS = ['explore', 'holdout'] as const
export type Split = (typeof SPLITS)[number]
export const METHODS = {
  ring: 'Ring’s own tag',
  detector: 'Detector',
  tracker: 'Detector with tracking',
  qwen: 'Qwen, 4 evenly spaced frames',
  'qwen-smart': 'Qwen, 4 chosen frames',
} as const
export type Method = keyof typeof METHODS

/** What a person saw in the recording. */
export const TruthSchema = z
  .object({
    person: z.boolean(),
    /** A vehicle that moves. Parked ones do not count. */
    vehicle: z.boolean(),
    light: z.enum(['day', 'night']),
    /** Seconds in which someone is visible */
    visible: z.number().min(0).max(600).nullable(),
    brief: z.boolean(),
    obscured: z.boolean(),
  })
  .strict()
export type Truth = z.infer<typeof TruthSchema>

/** One method's answer. null means it did not look, which is left out of its figures. */
export interface Answer {
  person: boolean | null
  vehicle: boolean | null
  visible?: number | null
  seconds?: number
  peakMb?: number
  error?: string
}

interface ClipRow {
  event_id: string
  camera_name: string
  ts: number
  split: Split
  duration_s: number | null
  added_at: number
  truth: string | null
}

export const ringAnswer = (e: Pick<EventRow, 'ring_type' | 'ring_person' | 'kind'>): Answer => {
  const t = (e.ring_type ?? '').toLowerCase()
  return { person: e.ring_person === 1 || /human|person/.test(t), vehicle: /vehicle|car/.test(t) }
}
export const detectorAnswers = (r: VisionResult): { detector: Answer; tracker: Answer } => {
  const people = r.tracks.filter((t) => t.kind === 'person')
  // Overlapping tracks must not be added up: what counts is how long anyone was in view.
  let visible = 0
  let until = -1
  for (const t of [...people].sort((a, b) => a.from - b.from)) {
    const end = t.to + 1 / r.fps
    visible += Math.max(0, end - Math.max(t.from, until))
    until = Math.max(until, end)
  }
  const cost = { seconds: r.cost.seconds, peakMb: r.cost.peakMb }
  return {
    detector: { person: r.detections.person > 0, vehicle: r.vehicles === null ? null : r.detections.vehicle > 0, ...cost },
    tracker: { person: people.length > 0, vehicle: r.vehicles === null ? null : r.vehicles > 0, visible: people.length ? Math.round(visible * 10) / 10 : 0, ...cost },
  }
}

export interface Tally {
  tp: number
  fp: number
  fn: number
  tn: number
  precision: ReturnType<typeof wilson>
  recall: ReturnType<typeof wilson>
}
export function tally(pairs: Array<{ truth: boolean; said: boolean | null }>): Tally {
  const c = { tp: 0, fp: 0, fn: 0, tn: 0 }
  for (const p of pairs) {
    if (p.said === null) continue
    c[p.truth ? (p.said ? 'tp' : 'fn') : p.said ? 'fp' : 'tn']++
  }
  return { ...c, precision: wilson(c.tp, c.tp + c.fp), recall: wilson(c.tp, c.tp + c.fn) }
}

/** A small local test set: chosen and described by the owner, encrypted, and deleted after a while. */
export class Benchmark {
  constructor(
    private readonly db: AgentDb,
    private readonly dir: string | null,
    private readonly cipher: FieldCipher | null,
    private readonly now: () => number = Date.now,
  ) {}

  private file(id: string): string | null {
    return this.dir && /^\d{1,30}$/.test(id) ? path.join(this.dir, `${id}.enc`) : null
  }

  add(e: EventRow, split: Split): void {
    this.db.run('INSERT INTO bench_clips (event_id, camera_name, ts, split, added_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(event_id) DO UPDATE SET split = excluded.split', e.id, e.camera_name, e.ts, split, this.now())
    this.save(e.id, 'ring', ringAnswer(e))
  }
  async remove(id: string): Promise<void> {
    this.db.run('DELETE FROM bench_results WHERE event_id = ?', id)
    this.db.run('DELETE FROM bench_clips WHERE event_id = ?', id)
    const f = this.file(id)
    if (f) await fs.rm(f, { force: true })
  }
  annotate(id: string, truth: Truth | null): boolean {
    return this.db.run('UPDATE bench_clips SET truth = ?, truth_at = ? WHERE event_id = ?', truth ? JSON.stringify(truth) : null, truth ? this.now() : null, id) > 0
  }
  save(id: string, method: Method, a: Answer): void {
    this.db.run('INSERT OR REPLACE INTO bench_results VALUES (?, ?, ?, ?)', id, method, this.now(), JSON.stringify(a))
  }

  async store(id: string, mp4: Buffer, seconds: number | null): Promise<void> {
    const f = this.file(id)
    if (!f || !this.dir || !this.cipher) throw new Error('No folder for benchmark recordings')
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 })
    await fs.writeFile(f, this.cipher.seal(mp4, `clip:${id}`), { mode: 0o600 })
    this.db.run('UPDATE bench_clips SET duration_s = ? WHERE event_id = ?', seconds, id)
  }
  async clip(id: string): Promise<Buffer | null> {
    const f = this.file(id)
    if (!f || !this.cipher) return null
    const sealed = await fs.readFile(f).catch(() => null)
    return sealed ? this.cipher.open(sealed, `clip:${id}`) : null
  }
  async stored(): Promise<Set<string>> {
    return new Set((this.dir ? await fs.readdir(this.dir).catch(() => []) : []).filter((f) => f.endsWith('.enc')).map((f) => f.slice(0, -4)))
  }
  /** Delete recordings that are too old or no longer part of the test. Answers and figures stay. */
  async purge(days: number): Promise<number> {
    if (!this.dir) return 0
    let n = 0
    const known = new Set(this.clips().map((c) => c.event_id))
    for (const id of await this.stored()) {
      const f = path.join(this.dir, `${id}.enc`)
      const st = await fs.stat(f).catch(() => null)
      if (st && (st.mtimeMs < this.now() - days * DAY_MS || !known.has(id))) {
        await fs.rm(f, { force: true })
        n++
      }
    }
    return n
  }

  clips(): ClipRow[] {
    return this.db.all<ClipRow>('SELECT * FROM bench_clips ORDER BY ts')
  }
  private answers(): Map<string, Partial<Record<Method, Answer>>> {
    const m = new Map<string, Partial<Record<Method, Answer>>>()
    for (const r of this.db.all<{ event_id: string; method: Method; data: string }>('SELECT event_id, method, data FROM bench_results')) m.set(r.event_id, { ...m.get(r.event_id), [r.method]: JSON.parse(r.data) as Answer })
    return m
  }

  metrics(split: Split) {
    const answers = this.answers()
    const clips = this.clips().filter((c) => c.split === split && c.truth).map((c) => ({ id: c.event_id, truth: JSON.parse(c.truth as string) as Truth, a: answers.get(c.event_id) ?? {} }))
    return {
      clips: clips.length,
      methods: (Object.keys(METHODS) as Method[]).map((method) => {
        const done = clips.filter((c) => c.a[method] && !c.a[method]?.error).map((c) => ({ truth: c.truth, a: c.a[method] as Answer }))
        const t = (what: 'person' | 'vehicle', only: (x: Truth) => boolean = () => true) => tally(done.filter((d) => only(d.truth)).map((d) => ({ truth: d.truth[what], said: d.a[what] })))
        const timed = done.filter((d) => d.truth.visible !== null && d.truth.person && d.a.visible !== undefined && d.a.visible !== null)
        const nums = (f: (a: Answer) => number | undefined) => done.map((d) => f(d.a)).filter((x) => x !== undefined)
        return {
          method, label: METHODS[method], done: done.length, failed: clips.filter((c) => c.a[method]?.error).length,
          person: t('person'), vehicle: t('vehicle'), day: t('person', (x) => x.light === 'day'), night: t('person', (x) => x.light === 'night'), hard: t('person', (x) => x.brief || x.obscured),
          /** Typical error in seconds of how long someone was visible */
          visibleError: timed.length ? median(timed.map((d) => Math.abs((d.a.visible as number) - (d.truth.visible as number)))) : null,
          seconds: nums((a) => a.seconds).length ? median(nums((a) => a.seconds)) : null,
          peakMb: nums((a) => a.peakMb).length ? Math.max(...nums((a) => a.peakMb)) : null,
        }
      }),
    }
  }

  view(when: (ts: number) => string) {
    const answers = this.answers()
    return {
      allowed: this.db.hasConsent(BENCHMARK_SCOPE, 'ring'),
      clips: this.clips().map((c) => ({ event: c.event_id, camera: c.camera_name, when: when(c.ts), split: c.split, duration: c.duration_s, truth: c.truth ? (JSON.parse(c.truth) as Truth) : null, answers: answers.get(c.event_id) ?? {} })),
      methods: METHODS,
      metrics: Object.fromEntries(SPLITS.map((s) => [s, this.metrics(s)])),
    }
  }

  export() {
    const answers = this.answers()
    return {
      note: 'Exploratory benchmark on a small, hand-picked set. Intervals are 95% Wilson intervals. Not evidence of performance in general.',
      exportedAt: new Date(this.now()).toISOString(),
      clips: this.clips().map((c) => ({ event: c.event_id, camera: c.camera_name, at: new Date(c.ts).toISOString(), split: c.split, truth: c.truth ? (JSON.parse(c.truth) as Truth) : null, answers: answers.get(c.event_id) ?? {} })),
      metrics: Object.fromEntries(SPLITS.map((s) => [s, this.metrics(s)])),
    }
  }
}
