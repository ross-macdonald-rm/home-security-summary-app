import { ACTIVITY_SQL } from './analytics.js'
import { cameraHealth } from './camera-health.js'
import { median, quantile } from './clock.js'
import type { AgentConfig } from './config.js'
import type { Span } from './coverage.js'
import type { AgentDb, EventRow } from './db.js'
import type { Engine } from './engine.js'
import { CATEGORY_LABELS, type ScoreDetail } from './types.js'

/** Separate from the permission for unusual events, because it covers ordinary ones too. */
export const NIGHT_PICTURES_SCOPE = 'night-pictures'
export const NIGHTS = 14
/** Fewer nights than this do not show what is usual. */
const MIN_NIGHTS = 7
/** A night counts in the comparison only if the cameras were working for most of it. */
const MIN_COVERAGE = 0.75
const HOUR = 3_600_000
/** Events this close to the one before share a line. It says when they happened, not that they have the same cause. */
const TOGETHER_MS = 2 * 60_000
const WEEKS = 4
/** A week counts only if the camera was working for this many of its nights. */
const WEEK_NIGHTS = 6

/** Less than this of the night offline or unconfirmed is not worth a warning. The same limit as for cameras that were offline. */
const PART_OF_NIGHT = 0.05
/** Checks run every 15 minutes, so a shorter unconfirmed stretch beside an outage most likely belongs to it. */
const EDGE_MS = 20 * 60_000

export interface Night {
  start: number
  end: number
}
export type Verdict = 'more' | 'fewer' | 'usual' | 'unknown'
export interface Row {
  label: string
  count: number
  /** The range that most of the earlier nights fell in, or null when too few can be used */
  usual: { lo: number; mid: number; hi: number; nights: number } | null
  verdict: Verdict
}

/** The latest night that has finished, `back` nights ago. Uses the local clock, so a night can last 7 or 9 hours when it changes. */
export function lastNight(engine: Engine, { startHour, endHour }: AgentConfig['overnight'], now: number, back = 0): Night {
  const today = engine.clock.dt(now).startOf('day')
  const ended = today.set({ hour: endHour }).toMillis() <= now ? today : today.minus({ days: 1 })
  const last = ended.minus({ days: back })
  return { start: (startHour > endHour ? last.minus({ days: 1 }) : last).set({ hour: startHour }).toMillis(), end: last.set({ hour: endHour }).toMillis() }
}

const eventsIn = (db: AgentDb, n: Night) => db.all<EventRow>(`SELECT * FROM events WHERE ts >= ? AND ts < ? AND ${ACTIVITY_SQL} ORDER BY ts, id`, n.start, n.end)

/** Every event in the hours that pictures are kept for, on the latest morning that has finished. */
export const pictureEvents = (db: AgentDb, engine: Engine, cfg: AgentConfig, now: number) => eventsIn(db, lastNight(engine, cfg.media.pictureHours, now))

/** The next event to fetch pictures for, if any. `skip` holds events that are waiting for another try. */
export function nextForPictures(db: AgentDb, engine: Engine, cfg: AgentConfig, now: number, skip: readonly string[] = []): EventRow | undefined {
  const allowed = new Set(engine.cameras().filter((c) => c.imagery).map((c) => c.id))
  return pictureEvents(db, engine, cfg, now).find((e) => allowed.has(e.camera_id) && e.recording_status === 'ready' && e.media_at === null && !skip.includes(e.id))
}

/** Compare one count with the counts on earlier nights. */
export function compare(label: string, count: number | null, earlier: number[]): Row {
  const usual = earlier.length >= MIN_NIGHTS ? { lo: quantile(earlier, 0.1), mid: median(earlier), hi: quantile(earlier, 0.9), nights: earlier.length } : null
  const verdict = count === null || !usual ? 'unknown' : count > usual.hi ? 'more' : count < usual.lo ? 'fewer' : 'usual'
  return { label, count: count ?? 0, usual, verdict }
}

/** What Ring itself reported. Rules, models and people never change this text. */
function reported(e: EventRow): string {
  if (e.kind === 'ding') return 'Doorbell pressed'
  const c = e.ring_category ?? 'unknown'
  return c === 'unknown' ? 'Motion' : CATEGORY_LABELS[c]
}
function reasons(e: EventRow): string[] {
  const d = e.score_json ? (JSON.parse(e.score_json) as ScoreDetail) : null
  return [...(d?.components ?? [])].filter((c) => c.points > 0 && !['location', 'timeOfDay'].includes(c.key)).sort((a, b) => b.points - a.points).slice(0, 2).map((c) => c.why)
}

/**
 * Cameras with events on clearly more nights this week than in any of the weeks before. `weeks` holds the number
 * of nights with events, this week first, and null for a week when the camera was not working enough to tell.
 */
export function weekChange(name: string, weeks: Array<number | null>): string | null {
  const [now, ...rest] = weeks
  const before = rest.filter((n) => n !== null)
  if (now === null || now === undefined || before.length < 2) return null
  const [lo, hi] = [Math.min(...before), Math.max(...before)]
  if (now < hi + 2) return null
  return `${name} had events on ${now} of the past 7 nights. In the ${before.length} weeks before that could be compared, ${hi === 0 ? 'there were none' : `it was ${lo === hi ? lo : `${lo} to ${hi}`} ${hi === 1 ? 'night' : 'nights'} a week`}.`
}

/**
 * What each stretch of the night is known to be. `inferred` means that the camera was seen before and after, which is
 * not a check, and `unknown` that nothing shows whether it was working. The page treats anything else as unknown.
 */
export type NightState = 'confirmed' | 'outage' | 'inferred' | 'unknown'

/** Coverage for the page: an unconfirmed edge of an outage counts as part of it, never as working time. */
export function nightSpans(spans: Span[]): Array<{ start: number; end: number; state: NightState }> {
  const out: Array<{ start: number; end: number; state: NightState }> = []
  spans.forEach((s, i) => {
    const edge = (s.state === 'inferred' || s.state === 'uncertain') && s.end - s.start < EDGE_MS && (spans[i - 1]?.state === 'outage' || spans[i + 1]?.state === 'outage')
    const state = edge ? 'outage' : s.state === 'uncertain' ? 'unknown' : s.state
    const last = out.at(-1)
    if (last?.state === state) last.end = s.end
    else out.push({ start: s.start, end: s.end, state })
  })
  return out
}

/** When the cameras were known to be working, and where to draw it. Positions run from 0 to 1, because a night can last 7 or 9 hours. */
function timeline(engine: Engine, night: Night) {
  const { clock } = engine
  const coverage = engine.coverage()
  const length = night.end - night.start
  const at = (ts: number) => Math.round(((ts - night.start) / length) * 1e5) / 1e5
  const cameras = engine.cameras().map((c) => {
    const spans = nightSpans(coverage.spans(c.id, night.start, night.end))
    const share = (...states: NightState[]) => spans.filter((s) => states.includes(s.state)).reduce((a, s) => a + s.end - s.start, 0) / length
    return { name: c.name, spans, unconfirmed: share('inferred', 'unknown'), offline: share('outage') }
  })
  const unconfirmed = cameras.filter((c) => c.unconfirmed >= PART_OF_NIGHT)
  const hours = Math.max(1, Math.round((Math.max(0, ...unconfirmed.map((c) => c.unconfirmed)) * length) / HOUR))
  const names = unconfirmed.map((c) => c.name)
  const who = names.length === cameras.length && names.length > 1 ? 'any camera' : names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : names[0]
  // A few hour marks that never crowd the last one.
  const step = Math.max(1, Math.round(length / HOUR / 4))
  const marks = [night.start]
  for (let t = clock.dt(night.start).plus({ hours: step }); night.end - t.toMillis() > (step * HOUR) / 2; t = t.plus({ hours: step })) marks.push(t.toMillis())
  return {
    ticks: [...marks, night.end].map((t) => ({ at: at(t), label: clock.time(t) })),
    cameras: cameras.map((c) => ({ camera: c.name, spans: c.spans.map((s) => ({ from: at(s.start), to: at(s.end), state: s.state, text: `${clock.time(s.start)} to ${clock.time(s.end)}` })) })),
    /** Cameras that were offline or unconfirmed for part of the night, and which of the two it was */
    incomplete: cameras.filter((c) => c.offline + c.unconfirmed >= PART_OF_NIGHT).map((c) => ({ camera: c.name, why: c.unconfirmed >= PART_OF_NIGHT ? ('unknown' as const) : ('outage' as const) })),
    notice: names.length ? `No check confirms that ${who} was working for ${names.length > 1 ? 'up to ' : ''}about ${hours} hour${hours === 1 ? '' : 's'} of the night, so events may be missing. Checks stop while the Mac that runs them is asleep.` : null,
  }
}

/** Everything the dashboard shows. It only reads. */
export function nightSummary(db: AgentDb, engine: Engine, cfg: AgentConfig, now: number) {
  const { clock } = engine
  const coverage = engine.coverage()
  const cameras = engine.cameras()
  const month = Array.from({ length: WEEKS * 7 }, (_, i) => lastNight(engine, cfg.overnight, now, WEEKS * 7 - 1 - i)).map((n) => {
    let confirmed = true
    const working = new Map(cameras.map((c) => {
      const s = coverage.shares(c.id, n.start, n.end)
      if (s.hours && s.confirmed <= 1 - PART_OF_NIGHT) confirmed = false
      // Time before a camera existed counts as time in which it saw nothing.
      return [c.id, ((s.confirmed + s.inferred) * s.hours * HOUR) / (n.end - n.start)]
    }))
    const all = cameras.length ? [...working.values()].reduce((a, b) => a + b, 0) / cameras.length : 0
    return { ...n, events: eventsIn(db, n), working, confirmed, complete: all >= MIN_COVERAGE }
  })
  const nights = month.slice(-NIGHTS - 1)
  const last = nights.at(-1) as (typeof nights)[number]
  const before = nights.slice(0, -1)

  const row = (label: string, pick: (e: EventRow) => boolean, usable: (n: typeof last) => boolean) =>
    ({ ...compare(label, usable(last) ? last.events.filter(pick).length : null, before.filter(usable).map((n) => n.events.filter(pick).length)), count: last.events.filter(pick).length })
  const complete = (n: typeof last) => n.complete
  const changes = cameras.flatMap((c) => {
    const first = db.get<{ ts: number | null }>('SELECT min(ts) AS ts FROM events WHERE camera_id = ?', c.id)?.ts ?? now
    const weeks = Array.from({ length: WEEKS }, (_, w) => {
      const week = month.slice((WEEKS - 1 - w) * 7, (WEEKS - w) * 7)
      // A new camera has no earlier weeks, which is not the same as quiet ones.
      if (!week[0] || first > week[0].start || week.filter((n) => (n.working.get(c.id) ?? 0) >= MIN_COVERAGE).length < WEEK_NIGHTS) return null
      return week.filter((n) => n.events.some((e) => e.camera_id === c.id)).length
    })
    return weekChange(c.name, weeks) ?? []
  })
  const kind = (e: EventRow) => (e.ring_category === 'person' || e.ring_category === 'vehicle' ? e.ring_category : 'other')

  // Only while the pictures it describes are there. Kept apart from everything else: it never affects a score or a category.
  const note = (e: EventRow) => {
    const text = cfg.ai.notes && db.imagesFor(e.id).length ? db.observations(e.id).filter((o) => o.source === 'note').at(-1)?.data.text : ''
    return typeof text === 'string' && text ? { note: text } : {}
  }
  const view = (e: EventRow) => ({
    id: e.id,
    time: clock.time(e.ts),
    camera: e.camera_name,
    reported: reported(e),
    unusual: e.label !== 'routine' && (e.score ?? 0) >= cfg.scoring.reviewThreshold,
    why: reasons(e),
    images: db.imagesFor(e.id).map((i) => ({ id: i.id, seconds: Math.round(i.offset_s), best: Boolean(i.best) })),
    ...note(e),
  })
  const day = (ts: number, format: string) => clock.dt(ts).toFormat(format)
  const allowed = db.hasConsent(NIGHT_PICTURES_SCOPE, 'ring')
  const hours = cfg.media.pictureHours
  const wanted = pictureEvents(db, engine, cfg, now).map(view)
  return {
    date: day(last.end, 'yyyy-MM-dd'),
    title: `${day(last.start, 'cccc d LLLL')} to ${day(last.end, 'cccc d LLLL')}`,
    hours: `${clock.time(last.start)} to ${clock.time(last.end)}`,
    notices: agentNotices(db, clock.dateTime.bind(clock), now),
    health: cameraHealth(db, engine, now),
    /** When events were last collected, or null if they never were */
    collectedAt: Number(db.getState('last_event_poll') ?? 0) || null,
    timeline: timeline(engine, last),
    missed: cameras.flatMap((c) => {
      const s = coverage.shares(c.id, last.start, last.end)
      const hours = (share: number) => Math.max(1, Math.round(share * s.hours))
      const text = (n: number) => `about ${n} hour${n === 1 ? '' : 's'}`
      if (s.outage >= 0.05) return [`${c.name} was offline for ${text(hours(s.outage))} of the night, so it may have missed something.`]
      if (s.hours && s.uncertain > 1 - MIN_COVERAGE) return [`Nothing shows whether ${c.name} was working for ${text(hours(s.uncertain))} of the night, so it may have missed something.`]
      return []
    }),
    /** What stood out most for its camera and time, the most unusual first. A score, not a judgement about what happened. */
    check: [...last.events].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.ts - b.ts).map(view).filter((e) => e.unusual),
    events: last.events.map((e, i) => ({ ...view(e), exact: day(e.ts, 'HH:mm:ss'), at: Math.round(((e.ts - last.start) / (last.end - last.start)) * 1e5) / 1e5, ...(e.ts - (last.events[i - 1]?.ts ?? -Infinity) <= TOGETHER_MS ? { together: true } : {}) })),
    changes,
    pictures: wanted.filter((e) => e.images.length),
    withoutPictures: wanted.filter((e) => !e.images.length).length,
    pictureHours: [hours.startHour, hours.endHour].map((h) => clock.dt(now).set({ hour: h, minute: 0 }).toFormat('HH:mm')).join(' to '),
    picturesAllowed: allowed,
    comparison: {
      total: row('All cameras', () => true, complete),
      cameras: cameras.map((c) => row(c.name, (e) => e.camera_id === c.id, (n) => (n.working.get(c.id) ?? 0) >= MIN_COVERAGE)),
      kinds: ([['person', 'Person'], ['vehicle', 'Vehicle'], ['other', 'Other motion']] as const).map(([k, label]) => row(label, (e) => kind(e) === k, complete)),
      nights: nights.map((n) => ({ short: day(n.start, 'd LLL'), long: day(n.start, 'ccc d LLL'), count: n.events.length, complete: n.complete, confirmed: n.confirmed })),
    },
  }
}

function agentNotices(db: AgentDb, when: (ts: number) => string, now: number): string[] {
  const out: string[] = []
  const state = db.getState('ring_state')
  const since = Number(db.getState('ring_state_since') ?? 0)
  const polled = Number(db.getState('last_event_poll') ?? 0)
  if (state === 'signed_out') out.push('Ring needs you to sign in again, so new events are not being collected. In the project folder, run: npm run auth')
  else if (state === 'offline' || state === 'error') out.push(`Ring has not been reachable since ${when(since || now)}. Missed events are collected when the connection returns.`)
  else if (now - polled > 30 * 60_000) out.push(polled ? `Events were last collected on ${when(polled)}. Newer ones are missing.` : 'No events have been collected yet.')
  if (db.get("SELECT 1 FROM state WHERE key LIKE 'backfill:%' AND value <> 'done'")) out.push('Older Ring history is still loading, so the comparison may change.')
  return out
}
