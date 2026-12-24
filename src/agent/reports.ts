import type { DateTime } from 'luxon'
import { isOvernight, median, nightOf } from './clock.js'
import type { AgentConfig } from './config.js'
import { DAY_MS, type AgentDb, type EventRow, type HealthRow, type PatternRow } from './db.js'
import type { CameraProfile, Engine } from './engine.js'
import { CATEGORY_LABELS, isActivity, type ScoreDetail } from './types.js'

export type ReportType = 'daily' | 'weekly' | 'monthly'

export interface Section {
  heading: string
  text?: string[]
  bullets?: string[]
  table?: { head: string[]; rows: string[][] }
  /** The events behind the bullets */
  events?: string[]
}
export interface Report {
  id: string
  type: ReportType
  title: string
  period: string
  start: number
  end: number
  summary: string[]
  sections: Section[]
}

const n = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
const change = (now: number, before: number) => {
  if (!before) return now ? 'no earlier data' : 'unchanged'
  const p = Math.round(((now - before) / before) * 100)
  return p === 0 ? 'unchanged' : `${p > 0 ? '+' : '−'}${Math.abs(p)}%`
}

export function periodFor(type: ReportType, at: DateTime): { start: DateTime; end: DateTime } {
  const end = type === 'daily' ? at.startOf('minute') : at.startOf('day')
  if (type === 'daily') return { start: end.minus({ days: 1 }), end }
  if (type === 'weekly') return { start: end.minus({ days: 7 }), end }
  const month = at.startOf('month')
  return { start: month.minus({ months: 1 }), end: month }
}

export class Reporter {
  constructor(
    private readonly db: AgentDb,
    private readonly engine: Engine,
    private readonly config: () => AgentConfig,
    private readonly now: () => number = Date.now,
  ) {}

  build(type: ReportType, at: DateTime = this.engine.clock.dt(this.now())): Report {
    const { start: s, end: e } = periodFor(type, at)
    const start = s.toMillis()
    const end = e.toMillis()
    const clock = this.engine.clock
    const cfg = this.config()
    const baseline = this.engine.baseline()
    const cams = this.engine.cameras()
    const events = this.activity(start, end)
    const flagged = events.filter((x) => (x.score ?? 0) >= cfg.scoring.reviewThreshold && x.label !== 'routine').sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
    // One line per incident; its highest-scoring event speaks for it.
    const seen = new Set<string>()
    const unusual = flagged.filter((x) => !seen.has(x.incident_id ?? x.id) && seen.add(x.incident_id ?? x.id))
    const high = unusual.filter((x) => (x.score ?? 0) >= cfg.scoring.highThreshold)
    const patterns = this.db.all<PatternRow>('SELECT * FROM patterns WHERE last_seen >= ? AND first_seen < ? ORDER BY active DESC, last_seen DESC', start, end)
    const health = this.health(cams)
    const offline = health.filter((h) => h.latest && !h.latest.online)
    const review = this.db.all<EventRow>("SELECT * FROM events WHERE ts >= ? AND ts < ? AND (label = 'review' OR (label IS NULL AND score >= ? AND duplicate_of IS NULL)) ORDER BY score DESC LIMIT 20", start, end, cfg.scoring.reviewThreshold)
    const learning = cams.filter((c) => baseline.daysObserved(c.id) < cfg.scoring.minBaselineDays)

    const summary: string[] = []
    summary.push(`${n(events.length, 'event')} recorded across ${n(new Set(events.map((x) => x.camera_id)).size, 'camera')}.`)
    summary.push(unusual.length ? `${n(unusual.length, 'incident')} stood out from normal${high.length ? `, ${high.length} of them strongly` : ''}.` : 'Nothing stood out from normal.')
    if (offline.length) summary.push(`Offline now: ${offline.map((h) => h.cam.name).join(', ')}. Activity there is not being recorded.`)
    const urgent = patterns.filter((p) => p.active && p.severity === 'high' && p.type !== 'camera_outage')
    if (urgent.length) summary.push(...urgent.slice(0, 3).map((p) => `${p.title}.`))

    const sections: Section[] = []
    if (type === 'daily') sections.push(this.overnight(events))
    sections.push({
      heading: 'Unusual events',
      ...(unusual.length ? { bullets: unusual.slice(0, 12).map((x) => this.describe(x)), events: unusual.slice(0, 12).map((x) => x.id) } : { text: [`No event scored ${cfg.scoring.reviewThreshold} or more.`] }),
      ...(unusual.length > 12 ? { text: [`${unusual.length - 12} more are not listed.`] } : {}),
    })
    sections.push({ heading: 'Patterns', ...(patterns.length ? { bullets: patterns.slice(0, 15).map((p) => `${p.active ? '' : '(ended) '}${p.title}. ${p.detail}`) } : { text: ['No patterns detected.'] }) })
    sections.push(this.comparison(type, cams, start, end))
    if (type !== 'daily') sections.push(this.rhythm(events, start, end))
    sections.push({
      heading: 'Camera health',
      table: {
        head: ['Camera', 'Status', 'Battery', 'Signal', 'Online in period'],
        rows: health.map((h) => [h.cam.name, h.latest ? (h.latest.online ? (h.latest.state === 'ok' ? 'Online' : `Online: ${(JSON.parse(h.latest.reasons) as string[]).join('; ')}`) : 'Offline') : 'Not checked yet', h.latest?.battery != null ? `${h.latest.battery}%` : '–', h.latest?.rssi != null ? `${h.latest.rssi} dBm` : '–', this.availability(h.cam.id, start, end)]),
      },
    })
    const images = review.filter((x) => this.db.imagesFor(x.id).length)
    sections.push({
      heading: 'Needs your review',
      ...(review.length ? { bullets: review.map((x) => `${clock.dateTime(x.ts)}, ${x.camera_name}: ${CATEGORY_LABELS[x.category].toLowerCase()}, score ${x.score ?? 0}${images.includes(x) ? ' (images saved)' : x.recording_status === 'ready' ? ' (recording in the Ring app)' : ''}`), events: review.map((x) => x.id) } : { text: ['Nothing is waiting for review.'] }),
    })
    sections.push(this.limits(events, learning.map((c) => `${c.name} (${baseline.daysObserved(c.id)} days)`)))

    const title = { daily: 'Daily security report', weekly: 'Weekly pattern analysis', monthly: 'Monthly security trends' }[type]
    const period = type === 'monthly' ? s.toFormat('LLLL yyyy') : `${clock.dateTime(start)} to ${clock.dateTime(end)}`
    return { id: `${type}-${e.minus(type === 'daily' ? 0 : 1).toISODate()}`, type, title, period, start, end, summary, sections }
  }

  private activity(start: number, end: number): EventRow[] {
    return this.db.eventsBetween(start, end).filter((x) => isActivity(x.kind) && !x.duplicate_of)
  }

  private describe(x: EventRow): string {
    const d = x.score_json ? (JSON.parse(x.score_json) as ScoreDetail) : null
    const why = d ? [...d.components].filter((c) => c.points > 0 && c.key !== 'location').sort((a, b) => b.points - a.points).slice(0, 2).map((c) => c.why) : []
    const ai = this.db.description(x)
    return `${this.engine.clock.dateTime(x.ts)}, ${x.camera_name}: ${CATEGORY_LABELS[x.category]} (confidence ${Math.round(x.confidence * 100)}%). Score ${x.score ?? 0}. ${why.join('. ')}.${ai ? ` Image analysis, unverified: ${ai}` : ''}`
  }

  private overnight(events: EventRow[]): Section {
    const o = this.config().overnight
    const { clock } = this.engine
    const baseline = this.engine.baseline()
    const hits = events.filter((x) => isOvernight(clock.local(x.ts).hour, o))
    if (!hits.length) return { heading: 'Overnight activity', text: [`No activity between ${o.startHour}:00 and ${String(o.endHour).padStart(2, '0')}:00.`] }
    const rows = [...Map.groupBy(hits, (x) => x.camera_name)].map(([name, es]) => {
      const kinds = [...Map.groupBy(es, (x) => x.category)].map(([c, l]) => `${CATEGORY_LABELS[c]} ${l.length}`).join(', ')
      return [name, String(es.length), baseline.overnightMean((es[0] as EventRow).camera_id).toFixed(1), kinds, `${clock.time((es[0] as EventRow).ts)}–${clock.time((es.at(-1) as EventRow).ts)}`]
    })
    return { heading: 'Overnight activity', table: { head: ['Camera', 'Events', 'Usual per night', 'What Ring reported', 'First–last'], rows } }
  }

  private comparison(type: ReportType, cams: CameraProfile[], start: number, end: number): Section {
    const { clock } = this.engine
    const baseline = this.engine.baseline()
    if (type === 'daily') {
      const rows = cams.map((c) => {
        const count = this.activity(start, end).filter((x) => x.camera_id === c.id).length
        const d = baseline.dailyDeviation(c.id, count, clock.local(end).day)
        return [c.name, String(count), d.days ? String(Math.round(d.typical)) : '–', d.days < 7 ? 'Not enough history' : Math.abs(d.z) < 2 ? 'Normal' : d.z > 0 ? 'Busier than normal' : 'Quieter than normal']
      })
      return { heading: 'Compared with normal', table: { head: ['Camera', 'Events', 'Typical day', 'Assessment'], rows } }
    }
    const span = end - start
    const have = this.db.get<{ ts: number | null }>('SELECT min(ts) AS ts FROM events')?.ts ?? end
    const complete = have <= start - span + DAY_MS
    const count = (id: number, a: number, b: number) => this.activity(a, b).filter((x) => x.camera_id === id).length
    const rows = cams.map((c) => {
      const cur = count(c.id, start, end)
      const prev = count(c.id, start - span, start)
      return [c.name, String(cur), complete ? String(prev) : '–', complete ? change(cur, prev) : 'Not enough history']
    })
    return { heading: `Compared with the ${type === 'weekly' ? 'week' : 'month'} before`, table: { head: ['Camera', 'Events', 'Before', 'Change'], rows } }
  }

  private rhythm(events: EventRow[], start: number, end: number): Section {
    const { clock } = this.engine
    const { overnight } = this.config()
    const outdoor = new Set(this.engine.cameras().filter((c) => c.role === 'outdoor').map((c) => c.id))
    const out = events.filter((x) => outdoor.has(x.camera_id))
    const hours = Map.groupBy(out, (x) => clock.local(x.ts).hour)
    const busiest = [...hours].sort((a, b) => b[1].length - a[1].length).slice(0, 3).map(([h, l]) => `${String(h).padStart(2, '0')}:00 (${l.length})`)
    const nights = Map.groupBy(out.filter((x) => isOvernight(clock.local(x.ts).hour, overnight)), (x) => nightOf(clock.local(x.ts), overnight))
    const days = Math.max(1, Math.round((end - start) / DAY_MS))
    const perDay = [...Map.groupBy(out, (x) => clock.local(x.ts).day).values()].map((l) => l.length)
    return {
      heading: 'Outdoor activity rhythm',
      bullets: [
        `Busiest hours: ${busiest.join(', ') || 'none'}.`,
        `Outdoor overnight activity on ${nights.size} of ${days} nights.`,
        `Median of ${median([...perDay, ...new Array<number>(Math.max(0, days - perDay.length)).fill(0)])} outdoor events a day.`,
      ],
    }
  }

  private health(cams: CameraProfile[]) {
    return cams.map((cam) => ({ cam, latest: this.db.get<HealthRow>('SELECT * FROM health WHERE camera_id = ? ORDER BY ts DESC LIMIT 1', cam.id) }))
  }

  /** Share of the monitored part of the period during which the camera was online. */
  private availability(cameraId: number, start: number, end: number): string {
    const first = this.db.get<{ ts: number | null }>('SELECT min(ts) AS ts FROM health WHERE camera_id = ?', cameraId)?.ts
    const from = Math.max(start, first ?? end)
    if (end - from < 3_600_000) return 'Not enough data'
    const down = this.engine.outages().filter((o) => o.camera_id === cameraId).reduce((a, o) => a + Math.max(0, Math.min(o.end_ts ?? end, end) - Math.max(o.start_ts, from)), 0)
    return `${Math.round(100 * (1 - down / (end - from)))}%`
  }

  private limits(events: EventRow[], learning: string[]): Section {
    const sources = Map.groupBy(events, (x) => x.category_source)
    const share = (k: EventRow['category_source']) => (events.length ? `${Math.round((100 * (sources.get(k)?.length ?? 0)) / events.length)}%` : '0%')
    const pending = this.db.get("SELECT 1 FROM state WHERE key LIKE 'backfill:%' AND value <> 'done'")
    return {
      heading: 'Confidence and limitations',
      bullets: [
        'Scores measure how far an event departs from normal. They do not measure the chance of a crime.',
        `Categories came from Ring’s automatic tags (${share('ring')}), rules (${share('rule')}), image analysis (${share('ai')}) and you (${share('user')}). Tags and image analysis can be wrong.`,
        ...(learning.length ? [`Still learning what is normal for: ${learning.join(', ')}. Their scores are capped.`] : []),
        ...(pending ? ['Older Ring history is still being loaded, so comparisons may change.'] : []),
        'Cameras can miss activity, especially with weak Wi-Fi or low batteries. Ring does not report how long events lasted, so durations are estimates.',
        'Similar-looking people or vehicles are never assumed to be the same.',
      ],
    }
  }
}

export function toMarkdown(r: Report): string {
  const cell = (s: string) => s.replaceAll('|', '\\|')
  const out = [`# ${r.title}`, `_${r.period}_`, '', '## Summary', ...r.summary.map((x) => `- ${x}`)]
  for (const s of r.sections) {
    out.push('', `## ${s.heading}`)
    if (s.table) out.push(`| ${s.table.head.map(cell).join(' | ')} |`, `|${s.table.head.map(() => '---').join('|')}|`, ...s.table.rows.map((row) => `| ${row.map(cell).join(' | ')} |`))
    if (s.bullets) out.push(...s.bullets.map((x) => `- ${x}`))
    if (s.text) out.push(...s.text)
  }
  return `${out.join('\n')}\n`
}
