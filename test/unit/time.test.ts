import { DateTime, Duration } from 'luxon'
import { describe, expect, it } from 'vitest'
import { formatLocal, parseTimeInput, resolveRange, TimeInputError } from '../../src/util/time.js'

const Z = 'Europe/London'
const winterNow = DateTime.fromISO('2026-12-20T09:00:00Z')
const summerNow = DateTime.fromISO('2026-07-15T09:00:00Z')

describe('parseTimeInput', () => {
  it('interprets naive ISO times in Europe/London (GMT in winter)', () => {
    expect(parseTimeInput('2026-12-20T06:00', Z, winterNow).toUTC().toISO()).toBe('2026-12-20T06:00:00.000Z')
  })
  it('interprets naive ISO times in Europe/London (BST in summer)', () => {
    expect(parseTimeInput('2026-07-15 06:00', Z, summerNow).toUTC().toISO()).toBe('2026-07-15T05:00:00.000Z')
  })
  it('respects explicit offsets', () => {
    expect(parseTimeInput('2026-07-15T06:00Z', Z, summerNow).toUTC().toISO()).toBe('2026-07-15T06:00:00.000Z')
  })
  it('HH:mm means today in the configured zone', () => {
    expect(parseTimeInput('00:00', Z, summerNow).toUTC().toISO()).toBe('2026-07-14T23:00:00.000Z')
  })
  it('relative durations and keywords', () => {
    expect(parseTimeInput('1h', Z, winterNow).toUTC().toISO()).toBe('2026-12-20T08:00:00.000Z')
    expect(parseTimeInput('30m ago', Z, winterNow).toUTC().toISO()).toBe('2026-12-20T08:30:00.000Z')
    expect(parseTimeInput('yesterday', Z, winterNow).toUTC().toISO()).toBe('2026-12-19T00:00:00.000Z')
    expect(parseTimeInput('today', Z, summerNow).toUTC().toISO()).toBe('2026-07-14T23:00:00.000Z')
  })
  it('"yesterday 22:00" and "today 06:30" (overnight questions)', () => {
    expect(parseTimeInput('yesterday 22:00', Z, winterNow).toUTC().toISO()).toBe('2026-12-19T22:00:00.000Z')
    expect(parseTimeInput('today 06:30', Z, summerNow).toUTC().toISO()).toBe('2026-07-15T05:30:00.000Z')
  })
  it('DST spring-forward gap shifts forward (29 Mar 2026 01:30 does not exist)', () => {
    const dt = parseTimeInput('2026-03-29T01:30', Z, winterNow)
    expect(dt.toUTC().toISO()).toBe('2026-03-29T01:30:00.000Z')
    expect(formatLocal(dt, Z)).toBe('Sun 29 Mar 2026 02:30:00 BST')
  })
  it('DST fall-back ambiguity resolves to the later instant (GMT); explicit offset selects BST', () => {
    expect(parseTimeInput('2026-10-25T01:30', Z, winterNow).toUTC().toISO()).toBe('2026-10-25T01:30:00.000Z')
    expect(parseTimeInput('2026-10-25T01:30+01:00', Z, winterNow).toUTC().toISO()).toBe('2026-10-25T00:30:00.000Z')
  })
  it('rejects garbage', () => {
    expect(() => parseTimeInput('next tuesday-ish', Z, winterNow)).toThrow(TimeInputError)
    expect(() => parseTimeInput('25:00', Z, winterNow)).toThrow(TimeInputError)
  })
})

describe('resolveRange', () => {
  it('defaults to lookback ending now', () => {
    const r = resolveRange({}, Z, Duration.fromObject({ hours: 24 }), winterNow)
    expect(r.end.toUTC().toISO()).toBe('2026-12-20T09:00:00.000Z')
    expect(r.start.toUTC().toISO()).toBe('2026-12-19T09:00:00.000Z')
  })
  it('since overrides start', () => {
    const r = resolveRange({ since: '2h' }, Z, Duration.fromObject({ hours: 24 }), winterNow)
    expect(r.start.toUTC().toISO()).toBe('2026-12-20T07:00:00.000Z')
  })
  it('clamps future end to now and rejects >90 days', () => {
    const r = resolveRange({ start: '1h', end: '2030-01-01T00:00' }, Z, Duration.fromObject({ hours: 1 }), winterNow)
    expect(r.end.toUTC().toISO()).toBe('2026-12-20T09:00:00.000Z')
    expect(() => resolveRange({ start: '2026-01-01T00:00' }, Z, Duration.fromObject({ hours: 1 }), winterNow)).toThrow(/90 days/)
  })
  it('formats with zone abbreviation', () => {
    expect(formatLocal('2026-07-15T05:00:00Z', Z)).toBe('Wed 15 Jul 2026 06:00:00 BST')
  })
})
