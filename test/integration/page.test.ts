import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadPage, Node_ } from '../helpers/page.js'

const NOW = Date.parse('2026-12-23T07:02:00Z')
let app: Awaited<ReturnType<typeof loadPage>>
beforeAll(async () => { app = await loadPage() })

const NAMES = ['Hallway', 'Front Gate', 'Landing', 'Porch', 'Side Path']
type Cam = { name: string; battery: string; status: string; actions: string[]; notes: string[]; known?: string; old?: boolean; repeat?: string }
const cam = (name: string, o: Partial<Cam> = {}): Cam => ({ name, battery: '80%', status: 'online', actions: [], notes: [], ...o })
const event = (time: string, camera: string, o: object = {}) => ({ id: `${time}${camera}`, time, exact: `${time}:10`, camera, reported: 'Person', unusual: false, why: [], images: [], ...o })
const odd = (time: string, camera: string, o: object = {}) => event(time, camera, { unusual: true, why: ['A person was seen around this time on 2 of 42 comparable weekdays'], ...o })
const confirmed = [{ from: 0, to: 1, state: 'confirmed', text: '22:00 to 06:00' }]
const usual = { lo: 2, mid: 4, hi: 6, nights: 14 }

function report(o: { events?: object[]; cameras?: Cam[]; spans?: Record<string, object[]>; incomplete?: object[]; verdict?: string; [k: string]: unknown } = {}) {
  const { events = [event('22:46', 'Front Gate'), event('01:12', 'Front Gate'), event('05:15', 'Porch')], cameras = NAMES.map((n) => cam(n)), spans = {}, incomplete = [], verdict = 'usual', ...rest } = o
  const total = { label: 'All cameras', count: events.length, usual, verdict }
  return {
    date: '2026-12-23', title: 'Tuesday 22 December to Wednesday 23 December', hours: '22:00 to 06:00', notices: [], missed: [], changes: [], collectedAt: NOW - 60_000,
    health: { cameras, checkedHours: null },
    timeline: { ticks: [{ at: 0, label: '22:00' }, { at: 0.5, label: '02:00' }, { at: 1, label: '06:00' }], cameras: NAMES.map((camera) => ({ camera, spans: spans[camera] ?? confirmed })), incomplete, notice: null },
    check: events.filter((e) => (e as { unusual: boolean }).unusual), events, pictures: [], withoutPictures: 0, pictureHours: '00:00 to 06:00', picturesAllowed: true,
    comparison: { total, cameras: NAMES.map((label) => ({ ...total, label, count: 1 })), kinds: [{ ...total, label: 'Person' }], nights: Array.from({ length: 15 }, (_, i) => ({ short: `${8 + i} Dec`, long: `Tue ${8 + i} Dec`, count: i === 14 ? events.length : 4, complete: true, confirmed: true })) },
    ...rest,
  }
}
const says = (o: Parameters<typeof report>[0]) => app.headline(report(o), NOW)
const PART = [{ camera: 'Side Path', why: 'unknown' }]
const DOWN = [{ camera: 'Side Path', why: 'outage' }]
const without = (d: ReturnType<typeof report>, ...keys: string[]) => Object.fromEntries(Object.entries(d).filter(([k]) => !keys.includes(k)))

describe('the headline', () => {
  const USUAL = 'Most of the past 14 nights had 2 to 6.'
  it('says how many events there were and whether that is usual', () => {
    expect(says({})).toBe(`3 events, which is normal. ${USUAL}`)
    expect(says({ verdict: 'fewer', events: [] })).toBe(`No events, fewer than usual. ${USUAL}`)
    expect(says({ verdict: 'more' })).toBe(`3 events, more than usual. ${USUAL}`)
    expect(says({ verdict: 'unknown' })).toBe('3 events. There is not enough data yet to say whether that is normal.')
    expect(says({ latest: false })).toBe('3 events, which is normal. Most of the 14 nights before had 2 to 6.')
  })
  it('never calls a night normal or quiet without saying that part of it is missing', () => {
    expect(says({ incomplete: PART })).toBe(`3 events. ${USUAL} Part of the night wasn’t checked, so some may be missing.`)
    expect(says({ verdict: 'fewer', events: [], incomplete: [...PART, ...DOWN] })).toBe(`No events. ${USUAL} Part of the night wasn’t checked, so some may be missing.`)
    expect(says({ incomplete: DOWN })).toBe(`3 events. ${USUAL} Side Path was offline for part of the night, so some may be missing.`)
    expect(says({ verdict: 'more', incomplete: PART })).toBe(`3 events, more than usual. ${USUAL} Part of the night wasn’t checked, so some may be missing.`)
    for (const verdict of ['usual', 'fewer']) for (const timeline of [undefined, null, {}, { cameras: [], incomplete: [] }, { cameras: [], incomplete: 'none' }]) {
      expect(says({ verdict, timeline })).toMatch(/may not have been checked\.$/)
      expect(says({ verdict, timeline })).not.toMatch(/normal|fewer/)
    }
  })
  it('does not compare a night that was left out, or a report that is out of date', () => {
    const d = report({ incomplete: DOWN })
    const nights = d.comparison.nights.map((n, i) => ({ ...n, complete: i < 14 }))
    expect(app.headline({ ...d, comparison: { ...d.comparison, nights } }, NOW)).toBe('3 events. Side Path was offline for part of the night, so some may be missing. It can’t be compared with other nights.')
    expect(says({ collectedAt: NOW - 7 * 3_600_000 })).toBe('This report is out of date. When it was last updated, it had 3 events.')
  })
})

describe('the timeline', () => {
  it('starts as not known, and only checked time clears it', () => {
    const whole = [{ from: 0, to: 1, kind: 'unchecked' }]
    for (const s of [undefined, null, [], 'x', [null], [{ from: 0, to: 1, state: 'inferred' }], [{ from: 0, to: 1, state: 'unknown' }], [{ from: 0, to: 1, state: 'online' }], [{ from: 0, to: 1 }], [{ from: 0, to: 2, state: 'confirmed' }], [{ state: 'confirmed' }]]) expect(app.gaps(s)).toEqual(whole)
    expect(app.gaps(confirmed)).toEqual([])
    expect(app.gaps([{ from: 0, to: 0.4, state: 'confirmed' }, { from: 0.4, to: 0.5, state: 'outage' }, { from: 0.5, to: 0.7, state: 'inferred' }, { from: 0.7, to: 0.9, state: 'confirmed' }]))
      .toEqual([{ from: 0.4, to: 0.5, kind: 'offline' }, { from: 0.5, to: 0.7, kind: 'unchecked' }, { from: 0.9, to: 1, kind: 'unchecked' }])
  })
  it('keeps the four states apart in words', () => {
    const root = app.render(report({ incomplete: PART, spans: { 'Side Path': [{ from: 0, to: 0.25, state: 'confirmed', text: '22:00 to 00:00' }, { from: 0.25, to: 0.5, state: 'outage', text: '00:00 to 02:00' }, { from: 0.5, to: 0.75, state: 'inferred', text: '02:00 to 04:00' }, { from: 0.75, to: 1, state: 'unknown', text: '04:00 to 06:00' }] } }), NOW)
    expect(root.classed('checked')[0]?.text).toContain('Side Path: 22:00 to 00:00, checked and online; 00:00 to 02:00, offline; 02:00 to 04:00, not checked, but seen before and after; 04:00 to 06:00, nothing shows whether it was working.')
    const spoken = root.all((n) => n.attrs['role'] === 'img')[0]?.attrs['aria-label']
    expect(spoken).toContain('Side Path: nothing recorded; offline from about 00:00 to 02:00; not checked, but seen before and after from about 02:00 to 04:00')
    expect(root.classed('key')[0]?.text).toMatch(/Camera offline.*Not known to be working/)
  })
  it('puts each event at its time, and only groups those that would touch', () => {
    expect(app.position({ at: 0.123, time: '22:00' }, '22:00 to 06:00')).toBe(0.123)
    expect(app.position({ time: '02:00' }, '22:00 to 06:00')).toBe(0.5)
    expect(app.position({ time: '02:00', exact: '02:24:00' }, '22:00 to 06:00')).toBeCloseTo(0.55)
    const xs = [0.1, 0.12, 0.5].map((x) => ({ x }))
    expect(app.clusters(xs, 1000).map((g) => g.length)).toEqual([1, 1, 1])
    expect(app.clusters(xs, 200).map((g) => g.length)).toEqual([2, 1])
    // A busy night on a narrow screen: several groups across the row, not one in the middle.
    const busy = app.clusters(Array.from({ length: 30 }, (_, i) => ({ x: i / 30 })), 200)
    expect(busy.length).toBeGreaterThan(3)
    expect(busy.flat()).toHaveLength(30)
    const lanes = app.render(report(), NOW).classed('lane')
    expect(lanes).toHaveLength(NAMES.length)
    expect(lanes[1]?.classed('mark').map((m) => m.style['left'])).toEqual([app.position({ time: '22:46', exact: '22:46:10' }, '22:00 to 06:00'), app.position({ time: '01:12', exact: '01:12:10' }, '22:00 to 06:00')].map((x) => `${x * 100}%`))
  })
  it('never covers unchecked time, downtime or another event with a label', () => {
    expect(app.labelSide(100, 240, [])).toBe(1)
    expect(app.labelSide(100, 240, [[140, 180]])).toBe(-1)
    expect(app.labelSide(100, 240, [[140, 180], [40, 60]])).toBe(0)
    expect(app.labelSide(220, 240, [])).toBe(-1)
    expect(app.labelSide(100, 240, [[0, 240]])).toBe(0)
  })
  it('has a row for a camera that is no longer there but recorded something', () => {
    expect(app.render(report({ events: [event('01:00', 'Old Camera')] }), NOW).classed('lane-name').map((n) => n.text)).toEqual([...NAMES, 'Old Camera'])
  })
})

describe('what it says about the cameras and the comparison', () => {
  const cameras = (o: Parameters<typeof report>[0]) => app.render(report(o), NOW).id('cameras')?.text
  it('never takes an old, missing or strange status for online', () => {
    expect(cameras({})).toContain('No action needed')
    const one = cameras({ cameras: NAMES.map((n) => cam(n, n === 'Side Path' ? { old: true } : {})) })
    expect(one).toContain('1 of 5 not known')
    expect(one).toMatch(/Side Path 80% Online\s+Not known\s+Not known/)
    for (const o of [{ cameras: [] }, { health: undefined }, { cameras: NAMES.map((n) => cam(n, { status: 'fine' })) }, { cameras: NAMES.map((n) => cam(n, { status: 'unknown' })) }, { collectedAt: NOW - 7 * 3_600_000 }, { collectedAt: null }]) {
      expect(cameras(o)).toMatch(/not known/i)
      expect(cameras(o)).not.toMatch(/No action needed|Nothing|No problems/)
    }
  })
  it('puts what is offline or needs doing in the title bar and first in the table', () => {
    const d = report({ cameras: NAMES.map((n) => cam(n, n === 'Side Path' ? { status: 'offline', actions: ['Check its power and Wi-Fi'] } : n === 'Porch' ? { known: 'Weak Wi-Fi is a known limitation' } : {})) })
    const root = app.render(d, NOW).id('cameras')
    expect(root?.classed('fact')[0]?.text).toContain('1 of 5 offline')
    expect(root?.tagged('tr')[1]?.text).toMatch(/Side Path.*Offline.*Check its power and Wi-Fi\./)
    expect(root?.text).toContain('Weak Wi-Fi is a known limitation. Nothing to do.')
  })
  it('does not call a night normal when something could have been missed', () => {
    const part = app.render(report({ incomplete: PART }), NOW).id('compare') as Node_
    const rows = part.tagged('tr').map((r) => r.text)
    expect(rows.find((r) => r.startsWith('Side Path'))).toContain('May be incomplete')
    expect(rows.find((r) => r.startsWith('Front Gate'))).toContain('Normal')
    expect(part.tagged('header')[0]?.text).toContain('May be incomplete')
    const nights = report().comparison.nights.map((n, i) => ({ ...n, confirmed: i > 2 }))
    expect(app.render({ ...report(), comparison: { ...report().comparison, nights } }, NOW).text).toContain('3 of these 15 nights were not checked all the way through')
  })
  it('says which earlier nights may be incomplete, including those that do not say', () => {
    const history = [{ date: '2026-12-23', incomplete: false }, { date: '2026-12-22', incomplete: true }, { date: '2026-12-21' }].map((h) => ({ title: h.date, count: 4, verdict: 'usual', unusual: 0, ...h }))
    const rows = app.render(report({ history, latest: true, checkedAt: NOW }), NOW).id('history')?.tagged('tr').slice(1).map((r) => r.text)
    expect(rows?.map((r) => /Normal|May be incomplete/.exec(r)?.[0])).toEqual(['Normal', 'May be incomplete', 'May be incomplete'])
  })
})

describe('older and unusual reports', () => {
  it('opens a report from before all of the newer fields', () => {
    const d = report({ events: [odd('02:31', 'Side Path')], latest: false, checkedAt: NOW, checked: 'Wed 23 Dec 07:02', history: [] })
    const nights = d.comparison.nights.map(({ confirmed: _confirmed, ...n }) => n)
    const text = app.render({ ...without(d, 'timeline', 'collectedAt', 'check', 'changes', 'missed'), comparison: { ...d.comparison, nights } }, NOW).text
    expect(text).toContain('1 unusual')
    expect(text).toContain('This report doesn’t say when the cameras were checked.')
    expect(text).toContain('02:31, Side Path')
    expect(text).toContain('22:00 00:00 02:00 04:00 06:00'.replaceAll(' ', ''))
    expect(text).not.toMatch(/Normal/)
  })
  it('keeps AI notes, weekly changes, missing pictures and long nights', () => {
    const images = [{ id: 1, seconds: 0, best: false }, { id: 2, seconds: 9, best: true }]
    const events = [odd('02:31', 'Side Path', { images, note: 'a cat on the path' }), ...Array.from({ length: 12 }, (_, i) => event(`03:${10 + i * 3}`, 'Front Gate'))]
    const root = app.render(report({ events, pictures: [events[0], event('04:00', 'Front Gate', { images, note: 'headlights' })], withoutPictures: 3, changes: ['Front Gate had events on 6 of the past 7 nights.'] }), NOW)
    expect(root.id('check')?.text).toContain('AI note, may be wrong: appears to show a cat on the path.')
    expect(root.id('pictures')?.text).toMatch(/Unusual for this camera and time.*headlights.*3 more events in these hours have no pictures/)
    expect(root.id('pictures')?.tagged('figure')).toHaveLength(2)
    expect(root.id('compare')?.text).toContain('Changes this week: Front Gate had events on 6')
    const more = root.id('events')?.tagged('button')[0] as Node_
    expect(more.text).toContain('Show all 13 events')
    expect(root.id('events')?.tagged('tr').filter((r) => r.hidden)).toHaveLength(5)
    more.on['click']?.({})
    expect(root.id('events')?.tagged('tr').filter((r) => r.hidden)).toHaveLength(0)
  })
  it('shows names from Ring as text', () => {
    const name = '<img src=x onerror=alert(1)>'
    expect(app.render(report({ events: [event('01:00', name)] }), NOW).classed('lane-name').at(-1)?.kids).toEqual([name])
  })
  it('names the month once, unless it changes', () => {
    expect(app.nightName('Tuesday 22 December to Wednesday 23 December')).toBe('Tuesday 22 to Wednesday 23 December')
    expect(app.nightName('Thursday 31 December to Friday 1 January')).toBe('Thursday 31 December to Friday 1 January')
  })
  it('uses a scale that halves to a whole number', () => {
    expect([1, 6, 7, 13, 21, 99, 230].map(app.scaleTop)).toEqual([2, 8, 8, 16, 40, 100, 300])
  })
})

describe('opening the page', () => {
  afterEach(() => vi.unstubAllGlobals())
  const open = async (hash: string, respond: (path: string) => { status: number; body: unknown }) => {
    const root = new Node_('div')
    app.byId.set('page', root)
    const asked: string[] = []
    vi.stubGlobal('location', { hash, search: '', pathname: '/' })
    vi.stubGlobal('window', { history: { replaceState: () => { asked.push('key removed') } } })
    vi.stubGlobal('fetch', async (path: string) => { asked.push(path); const r = respond(path); return { status: r.status, ok: r.status === 200, json: async () => r.body } })
    await app.start()
    return { asked, text: root.text }
  }
  it('swaps the key in a private link, but does not send a link to a section', async () => {
    const ok = () => ({ status: 200, body: report() })
    expect((await open(`#${'k'.repeat(43)}`, ok)).asked).toEqual(['key removed', '/open', '/api/night'])
    expect((await open('#cameras', ok)).asked).toEqual(['/api/night'])
  })
  it('says what to do when there is nothing to show', async () => {
    expect((await open('', () => ({ status: 401, body: { error: 'This page is private. To see it, open the link that was shared with you.' } }))).text).toContain('This page is private To see it, open the link')
    expect((await open(`#${'k'.repeat(43)}`, (p) => ({ status: p === '/open' ? 403 : 401, body: { error: 'This link no longer works. Ask for a new one.' } }))).text).toContain('This link no longer works')
    expect((await open('', () => ({ status: 404, body: { error: 'No report has arrived yet' } }))).text).toContain('No report has arrived yet.')
    expect((await open('', () => ({ status: 500, body: {} }))).text).toMatch(/could not be loaded.*Try again/)
  })
})
