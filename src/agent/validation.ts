import { ACTIVITY_SQL } from './analytics.js'
import { DAY_MS, type AgentDb } from './db.js'
import { rng, wilson } from './stats.js'

export const BANDS = ['low', 'medium', 'high'] as const
export type Band = (typeof BANDS)[number]
export const VERDICTS = ['meaningful', 'not_meaningful', 'unsure'] as const
export type Verdict = (typeof VERDICTS)[number]

interface SampleRow {
  id: number
  batch: number
  event_id: string
  band: Band
  score: number
  verdict: Verdict | null
  reviewed_at: number | null
}

/** Medium starts at just over half of the review threshold. */
const mediumFrom = (threshold: number) => Math.ceil(threshold * 0.55)
export const bandOf = (score: number, threshold: number): Band => (score >= threshold ? 'high' : score >= mediumFrom(threshold) ? 'medium' : 'low')

/**
 * Checks the scoring against the owner's own judgement. Verdicts are stored apart from the
 * routine/unusual labels, because labels feed back into scores and would spoil the test.
 */
export class Validation {
  constructor(
    private readonly db: AgentDb,
    private readonly threshold: () => number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Every scored event as a count per score, so the browser can simulate any threshold instantly. */
  distribution(days: number) {
    const from = this.now() - days * DAY_MS
    const rows = this.db.all<{ score: number; camera: string; n: number }>(`SELECT score, camera_name AS camera, count(*) AS n FROM events WHERE ${ACTIVITY_SQL} AND score IS NOT NULL AND ts >= ? GROUP BY 1, 2`, from)
    // Alerts and reviews are about visits, not single triggers, so those are counted too.
    const visits = this.db.all<{ score: number; n: number }>('SELECT score, count(*) AS n FROM incidents WHERE score IS NOT NULL AND start_ts >= ? GROUP BY 1', from)
    const labelled = this.db.all<{ score: number; label: string; n: number }>("SELECT score, label, count(*) AS n FROM events WHERE label IN ('routine', 'unusual') AND ts >= ? GROUP BY 1, 2", from)
    const first = this.db.get<{ ts: number | null }>('SELECT min(ts) AS ts FROM events WHERE score IS NOT NULL')?.ts ?? this.now()
    const events = new Array<number>(101).fill(0)
    const byCamera: Record<string, number[]> = {}
    for (const r of rows) {
      events[r.score] = (events[r.score] as number) + r.n
      const c = (byCamera[r.camera] ??= new Array<number>(101).fill(0))
      c[r.score] = r.n
    }
    const incidents = new Array<number>(101).fill(0)
    for (const r of visits) incidents[r.score] = r.n
    return { events, incidents, byCamera, labelled, days: Math.max(1, Math.min(days, (this.now() - first) / DAY_MS)), threshold: this.threshold() }
  }

  /** Draw events at random from each score band. Events reviewed before are not drawn again. */
  draw(perBand: number, seed = this.now()): { batch: number; count: number } {
    const threshold = this.threshold()
    const pool = this.db.all<{ id: string; score: number }>(`SELECT id, score FROM events WHERE ${ACTIVITY_SQL} AND score IS NOT NULL AND id NOT IN (SELECT event_id FROM samples) ORDER BY id`)
    const rand = rng(seed)
    const picked: Array<{ id: string; score: number; band: Band }> = []
    for (const band of BANDS) {
      const left = pool.filter((e) => bandOf(e.score, threshold) === band)
      for (let i = 0; i < perBand && left.length; i++) {
        const [e] = left.splice(Math.floor(rand() * left.length), 1)
        if (e) picked.push({ ...e, band })
      }
    }
    // Mixed order, so that the position does not give the band away.
    const order = picked.map((e) => ({ e, r: rand() })).sort((a, b) => a.r - b.r)
    const batch = (this.db.get<{ b: number | null }>('SELECT max(batch) AS b FROM samples')?.b ?? 0) + 1
    this.db.tx(() => {
      // Replace unanswered questions from earlier draws rather than piling them up.
      this.db.run('DELETE FROM samples WHERE verdict IS NULL')
      for (const { e } of order) this.db.run('INSERT INTO samples (batch, event_id, band, score) VALUES (?, ?, ?, ?)', batch, e.id, e.band, e.score)
    })
    return { batch, count: order.length }
  }

  answer(id: number, verdict: Verdict | null): boolean {
    return this.db.run('UPDATE samples SET verdict = ?, reviewed_at = ? WHERE id = ?', verdict, verdict ? this.now() : null, id) > 0
  }

  /** Questions carry no score: knowing it would sway the answer. */
  questions(): Array<{ id: number; event: string }> {
    return this.db.all('SELECT id, event_id AS event FROM samples WHERE verdict IS NULL ORDER BY id')
  }

  /**
   * What the answers say about the current threshold. Bands are sampled at different rates, so
   * each one is weighted by its real size before they are combined.
   */
  results() {
    const threshold = this.threshold()
    const sizes: Record<Band, number> = { low: 0, medium: 0, high: 0 }
    for (const r of this.db.all<{ score: number; n: number }>(`SELECT score, count(*) AS n FROM events WHERE ${ACTIVITY_SQL} AND score IS NOT NULL GROUP BY 1`)) sizes[bandOf(r.score, threshold)] += r.n
    const rows = this.db.all<SampleRow>('SELECT * FROM samples WHERE verdict IS NOT NULL')
    const bands = BANDS.map((band) => {
      // Banded by the score each event had when it was drawn, against today's threshold.
      const mine = rows.filter((r) => bandOf(r.score, threshold) === band)
      const meaningful = mine.filter((r) => r.verdict === 'meaningful').length
      const judged = mine.filter((r) => r.verdict !== 'unsure').length
      return { band, size: sizes[band], reviewed: mine.length, unsure: mine.length - judged, judged, meaningful, share: wilson(meaningful, judged) }
    })
    const est = (b: (typeof bands)[number], k: 'p' | 'lo' | 'hi') => b.size * (b.share?.[k] ?? 0)
    const below = bands.filter((b) => b.band !== 'high')
    const high = bands[2] as (typeof bands)[number]
    const enough = bands.every((b) => b.judged >= Math.min(10, b.size)) && rows.length >= 10
    return {
      threshold,
      reviewed: rows.length,
      bands,
      enough,
      /** Estimated meaningful events that stayed below the threshold */
      missed: enough ? { p: Math.round(below.reduce((a, b) => a + est(b, 'p'), 0)), lo: Math.round(below.reduce((a, b) => a + est(b, 'lo'), 0)), hi: Math.round(below.reduce((a, b) => a + est(b, 'hi'), 0)) } : null,
      /** Share of flagged events that were worth it */
      precision: high.share,
      missedExamples: rows.filter((r) => r.verdict === 'meaningful' && r.score < threshold).map((r) => ({ event: r.event_id, score: r.score })).slice(-20),
      falseAlarms: rows.filter((r) => r.verdict === 'not_meaningful' && r.score >= threshold).map((r) => ({ event: r.event_id, score: r.score })).slice(-20),
    }
  }
}
