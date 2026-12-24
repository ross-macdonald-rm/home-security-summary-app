import { DateTime } from 'luxon'

export interface LocalTime {
  /** Local calendar date, YYYY-MM-DD */
  date: string
  /** Consecutive number of the local date, for day arithmetic that ignores clock changes */
  day: number
  hour: number
  /** 1 = Monday … 7 = Sunday */
  weekday: number
  weekend: boolean
}

/** Local wall-clock fields in the configured zone. Cached per quarter hour (all UTC offsets are multiples of it). */
export class Clock {
  private readonly cache = new Map<number, LocalTime>()
  constructor(readonly zone: string) {}

  local(ts: number): LocalTime {
    const slot = Math.floor(ts / 900_000)
    let v = this.cache.get(slot)
    if (!v) {
      const d = DateTime.fromMillis(slot * 900_000, { zone: this.zone })
      v = { date: d.toISODate() ?? '', day: Math.floor(Date.UTC(d.year, d.month - 1, d.day) / 86_400_000), hour: d.hour, weekday: d.weekday, weekend: d.weekday >= 6 }
      if (this.cache.size > 20_000) this.cache.clear()
      this.cache.set(slot, v)
    }
    return v
  }

  dt(ts: number): DateTime {
    return DateTime.fromMillis(ts, { zone: this.zone, locale: 'en-GB' })
  }
  time(ts: number): string {
    return this.dt(ts).toFormat('HH:mm')
  }
  dateTime(ts: number): string {
    return this.dt(ts).toFormat('ccc d LLL HH:mm')
  }
}

export interface Overnight {
  startHour: number
  endHour: number
}

export function isOvernight(hour: number, o: Overnight): boolean {
  return o.startHour > o.endHour ? hour >= o.startHour || hour < o.endHour : hour >= o.startHour && hour < o.endHour
}

/** The night an overnight moment belongs to, named by the day it started. */
export function nightOf(t: LocalTime, o: Overnight): number {
  return o.startHour > o.endHour && t.hour < o.endHour ? t.day - 1 : t.day
}

export function median(xs: number[]): number {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2
}

export function quantile(xs: number[], q: number): number {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(q * s.length))] as number
}

export const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x))
