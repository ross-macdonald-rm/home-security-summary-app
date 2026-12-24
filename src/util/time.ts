import { DateTime, Duration } from 'luxon'

/**
 * Time handling. All user-facing input without an explicit offset is interpreted
 * in the configured IANA zone (default Europe/London), so GMT/BST changes are
 * handled automatically by the tz database.
 *
 * DST edge cases (Luxon semantics, documented in docs/SETUP.md):
 *  - Non-existent local times (spring-forward gap, e.g. 01:30 on the last Sunday
 *    of March in London) are shifted forward by the gap.
 *  - Ambiguous local times (autumn fall-back, e.g. 01:30 on the last Sunday of
 *    October happens twice) resolve to the LATER instant (GMT). Pass an explicit
 *    offset such as "2026-10-25T01:30+01:00" to select the earlier (BST) one.
 */

export class TimeInputError extends Error {
  override name = 'TimeInputError'
}

const RELATIVE_RE = /^-?\s*(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|weeks?)\s*(ago)?$/i

export function parseDuration(input: string): Duration | null {
  const m = RELATIVE_RE.exec(input.trim())
  if (!m) return null
  const n = Number(m[1])
  const unit = (m[2] ?? '').toLowerCase()
  if (unit.startsWith('s')) return Duration.fromObject({ seconds: n })
  if (unit.startsWith('mi') || unit === 'm') return Duration.fromObject({ minutes: n })
  if (unit.startsWith('h')) return Duration.fromObject({ hours: n })
  if (unit.startsWith('d')) return Duration.fromObject({ days: n })
  if (unit.startsWith('w')) return Duration.fromObject({ weeks: n })
  return null
}

/** Parse a point in time. Accepts ISO-8601 (with or without offset), "HH:mm", relative ("1h", "30m ago"), and keywords. */
export function parseTimeInput(input: string, zone: string, now: DateTime = DateTime.now()): DateTime {
  const raw = input.trim()
  const lower = raw.toLowerCase()
  const nowZ = now.setZone(zone)

  if (lower === 'now') return nowZ
  if (lower === 'today' || lower === 'midnight' || lower === 'today midnight') return nowZ.startOf('day')
  if (lower === 'yesterday') return nowZ.minus({ days: 1 }).startOf('day')
  if (lower === 'last midnight') return nowZ.startOf('day')

  // "today 22:00" / "yesterday 22:00"
  const dayHm = /^(today|yesterday)\s+(\d{1,2}):(\d{2})$/i.exec(raw)
  if (dayHm) {
    const h = Number(dayHm[2])
    const mi = Number(dayHm[3])
    if (h > 23 || mi > 59) throw new TimeInputError(`Invalid time of day: "${input}"`)
    const base = (dayHm[1] ?? '').toLowerCase() === 'yesterday' ? nowZ.minus({ days: 1 }) : nowZ
    return base.set({ hour: h, minute: mi, second: 0, millisecond: 0 })
  }

  const dur = parseDuration(raw)
  if (dur) return nowZ.minus(dur)

  // "HH:mm" or "HH:mm:ss" => today in the configured zone
  const hm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw)
  if (hm) {
    const h = Number(hm[1])
    const mi = Number(hm[2])
    const s = Number(hm[3] ?? 0)
    if (h > 23 || mi > 59 || s > 59) throw new TimeInputError(`Invalid time of day: "${input}"`)
    return nowZ.set({ hour: h, minute: mi, second: s, millisecond: 0 })
  }

  // ISO; a space separator is accepted as well as "T".
  const iso = raw.replace(/^(\d{4}-\d{2}-\d{2}) (\d)/, '$1T$2')
  const dt = DateTime.fromISO(iso, { zone, setZone: false })
  if (dt.isValid) return dt.setZone(zone)

  throw new TimeInputError(
    `Could not understand time "${input}". Use ISO-8601 (e.g. 2026-12-20T06:00 or 2026-12-20T06:00Z), "HH:mm", "yesterday 22:00", a relative duration such as "2h", or "now"/"today"/"yesterday".`,
  )
}

export interface TimeRange {
  start: DateTime
  end: DateTime
}

export interface RangeInput {
  start?: string
  end?: string
  since?: string
}

export const MAX_RANGE_DAYS = 90

export function resolveRange(
  input: RangeInput,
  zone: string,
  defaultLookback: Duration,
  now: DateTime = DateTime.now(),
): TimeRange {
  const nowZ = now.setZone(zone)
  let start: DateTime
  let end: DateTime = input.end ? parseTimeInput(input.end, zone, now) : nowZ

  if (input.since) {
    const d = parseDuration(input.since)
    start = d ? end.minus(d) : parseTimeInput(input.since, zone, now)
  } else if (input.start) {
    start = parseTimeInput(input.start, zone, now)
  } else {
    start = end.minus(defaultLookback)
  }

  if (end > nowZ.plus({ minutes: 5 })) end = nowZ
  if (start >= end) {
    throw new TimeInputError(
      `Start (${formatLocal(start, zone)}) must be before end (${formatLocal(end, zone)}).`,
    )
  }
  if (end.diff(start, 'days').days > MAX_RANGE_DAYS) {
    throw new TimeInputError(`Time range is limited to ${MAX_RANGE_DAYS} days.`)
  }
  return { start, end }
}

/** Human-readable local time with the zone abbreviation, e.g. "Sat 20 Dec 2026 06:15:03 GMT". */
export function formatLocal(dt: DateTime | string | number, zone: string): string {
  const d =
    typeof dt === 'string'
      ? DateTime.fromISO(dt, { zone: 'utc' })
      : typeof dt === 'number'
        ? DateTime.fromMillis(dt, { zone: 'utc' })
        : dt
  return d.setZone(zone).setLocale('en-GB').toFormat('ccc d LLL yyyy HH:mm:ss ZZZZ')
}

export function toIsoUtc(dt: DateTime): string {
  return dt.toUTC().toISO({ suppressMilliseconds: true }) ?? ''
}

export function describeRange(r: TimeRange, zone: string) {
  return {
    timezone: zone,
    startLocal: formatLocal(r.start, zone),
    endLocal: formatLocal(r.end, zone),
    startUtc: toIsoUtc(r.start),
    endUtc: toIsoUtc(r.end),
  }
}
