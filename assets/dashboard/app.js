// Everything from the server is inserted as text, never as HTML: camera names are untrusted.
// How it looks and reads is decided in DESIGN.md. Whatever is missing from a report is shown as not known, never as good news.
const SVG = 'http://www.w3.org/2000/svg'
const NAME = 'Home security summary'
const HOUR = 3_600_000
/** A report older than this says nothing about the cameras now. */
const LATE_MS = 6 * HOUR
const SHORT_LIST = 8
const SHORT_HISTORY = 14

const $ = (id) => document.getElementById(id)
const set = (n, k, v) => { if (v !== null && v !== undefined && v !== false) n.setAttribute(k, v === true ? '' : v) }
const add = (n, children) => { n.append(...children.flat(5).filter((c) => c !== null && c !== undefined && c !== false)); return n }
function el(tag, props = {}, ...children) {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v)
    else set(n, k, v)
  }
  return add(n, children)
}
function svg(tag, props, ...children) {
  const n = document.createElementNS(SVG, tag)
  for (const [k, v] of Object.entries(props)) set(n, k, v)
  return add(n, children)
}
/** The page's security policy blocks style attributes, so changing sizes are set here. */
const place = (n, style) => { Object.assign(n.style, style); return n }
const pct = (share) => `${share * 100}%`

/* ---- words ---- */

const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const lower = (s) => s.charAt(0).toLowerCase() + s.slice(1)
const listed = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? '')
const range = (u) => (u.lo === u.hi ? String(u.lo) : `${u.lo} to ${u.hi}`)
/** "Tuesday 22 to Wednesday 23 December": the month once, unless it changes during the night. */
export const nightName = (title) => title.replace(/^(\S+ \d+) (\S+)( to \S+ \d+ \2)$/, '$1$3')
const sentence = (parts) => parts.map((t) => (/[.!?]$/.test(t) ? t : `${t}.`)).join(' ')

/* ---- icons: Lucide, https://lucide.dev, ISC licence ---- */

const d = (...paths) => paths.map((p) => ['path', { d: p }])
const ICONS = {
  Person: [['circle', { cx: 12, cy: 8, r: 5 }], ...d('M20 21a8 8 0 0 0-16 0')],
  Vehicle: [...d('M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2', 'M9 17h6'), ['circle', { cx: 7, cy: 17, r: 2 }], ['circle', { cx: 17, cy: 17, r: 2 }]],
  dot: [['circle', { cx: 12, cy: 12, r: 4, fill: 'currentColor', stroke: 'none' }]],
  wifi: d('M12 20h.01', 'M2 8.82a15 15 0 0 1 20 0', 'M5 12.859a10 10 0 0 1 14 0', 'M8.5 16.429a5 5 0 0 1 7 0'),
  weak: [...d('M12 20h.01', 'M8.5 16.429a5 5 0 0 1 7 0'), ['path', { d: 'M2 8.82a15 15 0 0 1 20 0', class: 'faint' }], ['path', { d: 'M5 12.859a10 10 0 0 1 14 0', class: 'faint' }]],
  off: d('M12 20h.01', 'M8.5 16.429a5 5 0 0 1 7 0', 'M5 12.859a10 10 0 0 1 5.17-2.69', 'M19 12.859a10 10 0 0 0-2.007-1.523', 'M2 8.82a15 15 0 0 1 4.177-2.643', 'M22 8.82a15 15 0 0 0-11.288-3.764', 'm2 2 20 20'),
  plug: d('M12 22v-5', 'M15 8V2', 'M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z', 'M9 8V2'),
  alert: d('m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3', 'M12 9v4', 'M12 17h.01'),
  left: d('m15 18-6-6 6-6'),
  right: d('m9 18 6-6-6-6'),
  close: d('M18 6 6 18', 'm6 6 12 12'),
}
const icon = (name) => svg('svg', { viewBox: '0 0 24 24', class: 'icon', 'aria-hidden': 'true' }, ICONS[name].map(([tag, a]) => svg(tag, a)))
const withIcon = (name, text) => el('span', { class: 'with' }, icon(name), el('span', {}, text))
const reported = (t) => withIcon(t === 'Person' || t === 'Vehicle' ? t : 'dot', t)

/* ---- what the report does and does not know ---- */

const isOld = (d) => d.latest === false
/** The times come from the Mac or the online copy, and are always shown as they are in the home. */
const clock = (ts, options) => new Date(ts).toLocaleString('en-GB', { timeZone: 'Europe/London', ...options })
const time = (ts) => clock(ts, { hour: '2-digit', minute: '2-digit' })
const dayOf = (ts) => clock(ts, { day: 'numeric', month: 'short' })
const updatedAt = (d) => d.checkedAt ?? d.collectedAt ?? null
function updated(d, now) {
  const ts = updatedAt(d)
  return ts ? `${dayOf(ts) === dayOf(now) ? '' : `${dayOf(ts)}, `}${time(ts)}` : null
}
const isStale = (d, now) => !isOld(d) && !(now - updatedAt(d) <= LATE_MS)

/** Unusual events. The oldest reports only mark them in the list of events. */
const unusual = (d) => d.check ?? d.events.filter((e) => e.unusual)

/**
 * How much of the night is known: 'full' only if the report says so. 'outage' when the only cause is a camera known to
 * be offline, 'part' when some time is unconfirmed, and 'unknown' when the report does not say.
 */
export function coverage(d) {
  const list = d.timeline?.incomplete
  if (!Array.isArray(list)) return { level: 'unknown', offline: [] }
  if (!list.length) return { level: d.timeline.cameras?.length ? 'full' : 'unknown', offline: [] }
  return list.every((c) => c.why === 'outage') ? { level: 'outage', offline: list.map((c) => c.camera) } : { level: 'part', offline: [] }
}

/** The stretches to mark on one camera's row. It starts as not known from end to end, and only checked time clears it. */
export function gaps(spans) {
  const known = (Array.isArray(spans) ? spans : [])
    .filter((s) => ['confirmed', 'outage'].includes(s?.state) && s.from >= 0 && s.to <= 1 && s.from < s.to).sort((a, b) => a.from - b.from)
  const out = []
  let to = 0
  const unknown = (until) => { if (until - to > 1e-4) out.push({ from: to, to: until, kind: 'unchecked' }) }
  for (const s of known) {
    unknown(s.from)
    if (s.state === 'outage') out.push({ from: s.from, to: s.to, kind: 'offline' })
    to = Math.max(to, s.to)
  }
  unknown(1)
  return out
}

/** Each camera now, as far as anyone can tell. */
export function cameraState(d, now) {
  const all = d.health?.cameras ?? []
  const old = isStale(d, now)
  const known = (c) => !old && !c.old && (c.status === 'online' || c.status === 'offline')
  return { all, old, known, offline: all.filter((c) => known(c) && c.status === 'offline'), needy: all.filter((c) => c.actions.length), unsure: all.filter((c) => !known(c)) }
}
const toCharge = (c) => c.actions.some((a) => /^Charge/.test(a))

/* ---- the answer ---- */

const VERDICT = { more: 'More than usual', fewer: 'Fewer than usual', usual: 'Normal' }
const UNSURE = 'May be incomplete'
/** More than usual is true whatever was missed. Normal and fewer are only true if nothing could have been missed. */
export const verdict = (v, full) => (v === 'more' || (full && VERDICT[v]) ? VERDICT[v] : v in VERDICT ? UNSURE : 'Not enough data')

/** The line under the date: how many events, whether that is usual, and whether anything could be missing from the count. */
export function headline(d, now) {
  const { total, nights } = d.comparison
  const start = total.count ? count(total.count, 'event') : 'No events'
  if (isStale(d, now)) return `This report is out of date. When it was last updated, it had ${lower(start)}.`
  const { level, offline } = coverage(d)
  const gap = {
    full: null,
    part: 'Part of the night wasn’t checked, so some may be missing.',
    outage: `${offline.length > 2 ? `${offline.length} cameras were` : `${listed(offline)} ${offline.length === 1 ? 'was' : 'were'}`} offline for part of the night, so some may be missing.`,
    unknown: 'Part of the night may not have been checked.',
  }[level]
  const say = (...parts) => parts.filter(Boolean).join(' ')
  if (nights?.at(-1)?.complete === false) return say(`${start}.`, gap ?? 'The cameras weren’t known to be working all night.', 'It can’t be compared with other nights.')
  if (!total.usual || !(total.verdict in VERDICT)) return say(`${start}.`, 'There is not enough data yet to say whether that is normal.', gap)
  const usual = `Most of the ${isOld(d) ? `${total.usual.nights} nights before` : `past ${total.usual.nights} nights`} had ${range(total.usual)}.`
  if (total.verdict === 'more') return say(`${start}, more than usual.`, usual, gap)
  if (level !== 'full') return say(`${start}.`, usual, gap)
  return say(`${start}, ${total.verdict === 'fewer' ? 'fewer than usual' : 'which is normal'}.`, usual)
}

/* ---- the timeline ---- */

const minutes = (t) => { const [h, m, s] = t.split(':').map(Number); return h * 60 + m + (s || 0) / 60 }
/** Older reports only have the time of each event, so its place is worked out from the hours of the night. */
export function position(e, hours) {
  if (typeof e.at === 'number' && e.at >= 0 && e.at <= 1) return e.at
  const [from, to] = hours.split(' to ').map(minutes)
  const length = (to - from + 1440) % 1440 || 1440
  return Math.min(1, ((minutes(e.exact ?? e.time) - from + 1440) % 1440) / length)
}
function hourMarks(d) {
  if (Array.isArray(d.timeline?.ticks) && d.timeline.ticks.length > 1) return d.timeline.ticks
  const [from, to] = d.hours.split(' to ').map(minutes)
  const quarter = ((to - from + 1440) % 1440 || 1440) / 4
  return [0, 1, 2, 3, 4].map((i) => { const m = (from + i * quarter) % 1440; return { at: i / 4, label: [Math.floor(m / 60), Math.floor(m % 60)].map((n) => String(n).padStart(2, '0')).join(':') } })
}
/**
 * Events on one camera that would touch on this screen, together. `width` is the width of the row in pixels.
 * No group covers more than 40 of them, so a busy night never shrinks to one marker in the middle.
 */
export function clusters(events, width) {
  const out = []
  for (const e of [...events].sort((a, b) => a.x - b.x)) {
    if (out.length && (e.x - out.at(-1).at(-1).x) * width < 16 && (e.x - out.at(-1)[0].x) * width <= 40) out.at(-1).push(e)
    else out.push([e])
  }
  return out
}
const LABEL_PX = 56
/**
 * Which side of an unusual event has room for its time: 1 for after it, -1 for before it, 0 for neither. It never covers
 * another event, or a stretch when the camera was not working or not checked. The summary and the list always have the time.
 */
export function labelSide(px, width, taken) {
  const free = (a, b) => a >= 0 && b <= width && !taken.some(([from, to]) => from < b && to > a)
  return free(px + 13, px + LABEL_PX) ? 1 : free(px - LABEL_PX, px - 13) ? -1 : 0
}

const STATE = { confirmed: 'checked and online', outage: 'offline', inferred: 'not checked, but seen before and after' }
const says = (s) => STATE[s.state] ?? 'nothing shows whether it was working'

function timeline(d) {
  const ticks = hourMarks(d)
  const events = d.events.map((e) => ({ ...e, x: position(e, d.hours) }))
  const cameras = d.timeline?.cameras ?? []
  const names = [...new Set([...cameras.map((c) => c.camera), ...(d.health?.cameras ?? []).map((c) => c.name).filter(() => !cameras.length), ...events.map((e) => e.camera)])]
  const kinds = new Set()
  const many = el('span', { hidden: true }, el('i', { class: 'mark many' }, '2'), 'Events close together')
  const crowded = new Map()
  const lanes = names.map((name) => {
    const mine = events.filter((e) => e.camera === name)
    const spans = cameras.find((c) => c.camera === name)?.spans
    const lane = el('div', { class: 'lane' })
    const blocks = gaps(spans)
    for (const g of blocks) kinds.add(g.kind)
    const back = () => [
      ...ticks.map((t) => place(el('span', { class: 'hour' }), { left: t.at === 1 ? 'calc(100% - 1px)' : pct(t.at) })),
      ...blocks.map((g) => place(el('span', { class: `gap ${g.kind}-gap` }), { left: pct(g.from), width: pct(g.to - g.from) })),
    ]
    const draw = () => {
      const width = lane.clientWidth || 800
      const groups = clusters(mine, width).map((g) => ({ g, x: (g[0].x + g.at(-1).x) / 2, odd: g.find((e) => e.unusual) }))
      const marks = groups.map(({ g, x, odd }) => place(el('span', { class: `mark ${odd ? 'odd' : ''} ${g.length > 1 ? 'many' : ''}` }, g.length > 1 && String(g.length)), { left: pct(x) }))
      const taken = [...groups.map(({ g, x }) => (g.length > 1 ? [x * width - 12, x * width + 12] : [x * width - 7, x * width + 7])), ...blocks.map((b) => [b.from * width, b.to * width])]
      const labels = groups.map(({ x, odd }) => {
        const side = odd && labelSide(x * width, width, taken)
        if (!side) return null
        taken.push(side > 0 ? [x * width + 11, x * width + LABEL_PX] : [x * width - LABEL_PX, x * width - 11])
        return place(el('span', { class: `at num ${side < 0 ? 'before' : ''}` }, odd.time), { left: pct(x) })
      })
      lane.replaceChildren(...back(), ...labels.filter(Boolean), ...marks)
      crowded.set(name, groups.some(({ g }) => g.length > 1))
      many.hidden = ![...crowded.values()].some(Boolean)
    }
    draw()
    new ResizeObserver(draw).observe(lane)
    return { name, mine, spans, blocks, nodes: [el('div', { class: 'lane-name' }, name), lane] }
  })
  const spoken = lanes.map(({ name, mine, spans, blocks }) => {
    const happened = mine.map((e) => `${e.reported} at ${e.time}${e.unusual ? ', unusual' : ''}`).join('; ') || 'nothing recorded'
    const missing = spans?.length ? spans.filter((s) => s.state !== 'confirmed').map((s) => `; ${says(s)} from about ${s.text}`).join('') : blocks.length ? '; not known whether it was working' : ''
    return `${name}: ${happened}${missing}`
  }).join('. ')
  const key = (cls, text) => el('span', {}, el('i', { class: cls }), text)
  return el('div', { class: 'timeline' },
    el('div', { role: 'img', 'aria-label': `Events by camera, ${d.hours}. ${spoken}.` }, el('div', { class: 'lanes' }, lanes.map((l) => l.nodes),
      el('div', { class: 'hours small muted num' }, ticks.map((t) => place(el('span', {}, t.label), { left: pct(t.at) }))))),
    el('div', { class: 'key small muted' }, events.length ? key('mark', 'Event') : null, events.some((e) => e.unusual) ? key('mark odd', 'Unusual event') : null, many,
      kinds.has('offline') && key('gap offline-gap', 'Camera offline'), kinds.has('unchecked') && key('gap unchecked-gap', 'Not known to be working'),
      el('span', { class: 'say' }, 'An empty stretch means nothing was recorded, not that nothing happened.')),
    cameras.length ? el('details', { class: 'checked small' }, el('summary', {}, 'When each camera was checked'),
      el('ul', {}, cameras.map((c) => el('li', { class: 'num' }, el('strong', {}, `${c.camera}: `), (c.spans ?? []).map((s) => `${s.text}, ${says(s)}`).join('; ') || says({}), '.')),
        el('li', { class: 'muted' }, 'Checks run about every 15 minutes, so these times are approximate.'))) : null)
}

/* ---- sections ---- */

/** Every part of the page is a card: a title bar with its main fact on the right, then the details. */
const section = (id, title, fact, ...children) => el('section', { id, class: fact?.first ? 'first' : null, 'aria-labelledby': `${id}-title` },
  el('header', {}, el('h2', { id: `${id}-title` }, title), fact && el('p', { class: `fact small ${fact.tone ?? ''}` }, fact.tone && icon(fact.tone === 'critical' ? 'off' : 'alert'), fact.text)), el('div', { class: 'body' }, ...children))
const notice = (text) => el('p', { class: 'notice' }, icon('alert'), el('span', {}, text))
/** Written by a model on the Mac, so it is always marked as a guess. */
const note = (e) => (e.note ? el('p', { class: 'small muted ai' }, el('strong', {}, 'AI note, may be wrong: '), `appears to show ${e.note}.`) : null)
const table = (cls, heads, rows) => el('table', { class: cls }, el('thead', {}, el('tr', {}, heads.map(([text, right]) => el('th', { scope: 'col', class: right ? 'right' : null }, text)))), el('tbody', {}, rows))
/** A long list shows its first rows and a button for the rest. */
function longList(rows, short, label) {
  rows.slice(short).forEach((r) => { r.hidden = true })
  if (rows.length <= short) return null
  const more = el('button', { type: 'button', class: 'more', onclick: () => {
    rows.forEach((r) => { r.hidden = false })
    // The button goes, so the keyboard continues from the first row that was hidden.
    rows[short].setAttribute('tabindex', '-1')
    rows[short].focus()
    more.remove()
  } }, label)
  return more
}

function check(d) {
  const list = unusual(d)
  const { level } = coverage(d)
  const none = !d.events.length ? `Nothing was recorded${level === 'full' ? ', so there is nothing to check' : '. Some of the night may be missing'}.`
    : level === 'full' ? 'Nothing that was recorded was unusual for its camera and time.' : `Nothing that was recorded was unusual, but some of the night ${level === 'unknown' ? 'may be' : 'is'} missing.`
  const when = isOld(d) ? 'that night' : 'last night'
  return section('check', 'Worth checking', list.length ? { text: `${list.length} unusual`, tone: 'attention', first: true } : null,
    el('p', {}, list.length ? `${count(list.length, 'event')} ${list.length === 1 ? 'was' : 'were'} unusual for the camera and time ${when}. That doesn’t mean something is wrong, only that it doesn’t happen often.` : none),
    list.map((e) => el('article', {}, e.images.length ? picture(e) : el('p', { class: 'none small muted' }, 'No picture'),
      el('div', {}, el('h3', { class: 'num' }, `${e.time}, ${e.camera}`), el('p', {}, `Ring reported: ${e.reported}`), e.why.length ? el('p', { class: 'small muted' }, sentence(e.why)) : null, note(e)))))
}

/** The battery's level, drawn. Only for a reading: without one there is nothing to draw. */
const cell = (percent) => svg('svg', { viewBox: '0 0 26 13', class: 'cell', 'aria-hidden': 'true' },
  svg('rect', { class: 'shell', x: 0.75, y: 0.75, width: 21.5, height: 11.5, rx: 3 }), svg('rect', { class: 'charge', x: 3, y: 3, width: (17 * percent) / 100, height: 7, rx: 1.2 }), svg('rect', { class: 'tip', x: 23.5, y: 4.25, width: 2, height: 4.5, rx: 1 }))
function power(c) {
  const percent = /^(\d{1,3})%$/.exec(c.battery)?.[1]
  if (percent) return el('span', { class: `with num ${toCharge(c) ? 'attention' : ''}` }, cell(Math.min(100, Number(percent))), el('span', {}, c.battery))
  return c.battery === 'Plugged in' ? withIcon('plug', c.battery) : el('span', { class: 'muted' }, 'No reading')
}
function connection(c, known) {
  if (c.status === 'offline') return el('span', { class: known ? 'critical' : 'muted' }, withIcon('off', 'Offline'))
  if (c.status === 'online') return el('span', { class: known ? null : 'muted' }, withIcon(c.known ? 'weak' : 'wifi', 'Online'))
  return el('span', { class: 'muted' }, 'Not known')
}

function cameras(d, now) {
  const { all, old, known, offline, needy, unsure } = cameraState(d, now)
  if (!all.length) return section('cameras', 'Your cameras', { text: 'Not known' }, el('p', {}, 'This report has no information about the cameras.'))
  const needs = isOld(d) ? 'needed' : needy.length === 1 ? 'needs' : 'need'
  const fact = old ? { text: 'Not known', tone: 'attention' }
    : offline.length ? { text: `${offline.length} of ${all.length} offline`, tone: 'critical' }
      : needy.length ? { text: `${needy.length} of ${all.length} ${needs} attention`, tone: 'attention' }
        : unsure.length ? { text: `${unsure.length} of ${all.length} not known`, tone: 'attention' } : { text: 'No action needed' }
  const unknown = () => el('span', { class: 'muted' }, 'Not known')
  const todo = (c) => {
    if (c.actions.length) return [el('strong', {}, sentence(c.actions)), c.known ? el('span', { class: 'muted' }, ` ${sentence([c.known])}`) : null]
    if (!known(c)) return unknown()
    return el('span', { class: 'muted' }, c.known ? sentence([c.known, 'Nothing to do']) : 'Nothing')
  }
  const past = (c) => (c.notes.length || c.repeat ? [c.notes.length ? sentence(c.notes) : null, c.repeat ? el('strong', { class: 'repeat' }, sentence([c.repeat])) : null] : known(c) ? el('span', { class: 'muted' }, 'No problems seen') : unknown())
  const day = isOld(d) ? '24 hours before' : 'Past 24 hours'
  const hours = d.health.checkedHours
  const about = [isOld(d) && 'This is how they were the next morning.', old && `This is how they were at ${updated(d, now) ?? 'an unknown time'}.`].filter(Boolean).join(' ')
  return section('cameras', 'Your cameras', fact,
    about ? el('p', { class: 'muted' }, about) : null,
    table('cameras', [['Camera'], ['Battery'], [isOld(d) ? 'Status' : old ? 'Last known' : 'Now'], ['What to do'], [day]],
      [...all].sort((a, b) => Boolean(b.actions.length) - Boolean(a.actions.length)).map((c) => el('tr', {}, el('td', {}, c.name), el('td', {}, power(c)), el('td', {}, connection(c, known(c))),
        el('td', { 'data-label': 'What to do: ' }, todo(c)), el('td', { 'data-label': `${day}: ` }, past(c))))),
    typeof hours === 'number' ? el('p', { class: 'small muted' }, `The cameras were only checked for about ${count(hours, 'hour')} of ${isOld(d) ? 'those' : 'the past'} 24, because checks stop while the Mac that runs them is asleep. Some downtime may be missing.`) : null)
}

/* ---- pictures ---- */

// The clearest picture if one was picked. Otherwise the second, because the first often shows the scene before anyone has walked into it.
const best = (e) => Math.max(0, e.images.findIndex((i) => i.best) >= 0 ? e.images.findIndex((i) => i.best) : Math.min(1, e.images.length - 1))
const picture = (e) => el('button', { type: 'button', class: 'picture', 'aria-label': `Open ${count(e.images.length, 'picture')}: ${e.reported}, ${e.camera}, ${e.time}`, onclick: () => openPictures(e) }, el('img', { src: `/api/image/${e.images[best(e)].id}`, alt: '', loading: 'lazy' }))

function openPictures(e) {
  const box = $('dialog')
  const last = e.images.length - 1
  let i = best(e)
  const img = el('img')
  const where = el('p', { class: 'small muted num', 'aria-live': 'polite' })
  const show = () => {
    const { id, seconds } = e.images[i]
    set(img, 'src', `/api/image/${id}`)
    set(img, 'alt', `${e.camera}, ${count(seconds, 'second')} into the recording`)
    where.textContent = `Picture ${i + 1} of ${last + 1}, ${count(seconds, 'second')} in`
    previous.disabled = i === 0
    next.disabled = i === last
  }
  const go = (by) => {
    const to = Math.max(0, Math.min(last, i + by))
    if (to === i) return
    i = to
    const focused = document.activeElement
    show()
    // A button that has just been switched off would lose the keyboard's place.
    if (focused === previous && previous.disabled) next.focus()
    if (focused === next && next.disabled) previous.focus()
  }
  const previous = el('button', { type: 'button', 'aria-label': 'Previous picture', onclick: () => go(-1) }, icon('left'), el('span', { class: 'label' }, 'Previous'))
  const next = el('button', { type: 'button', 'aria-label': 'Next picture', onclick: () => go(1) }, el('span', { class: 'label' }, 'Next'), icon('right'))
  box.replaceChildren(
    el('div', { class: 'dhead' }, el('div', {}, el('h2', { id: 'dialog-title', class: 'num' }, `${e.time}, ${e.camera}`), el('p', { class: 'muted' }, `Ring reported: ${e.reported}`), note(e)), el('button', { type: 'button', onclick: () => box.close() }, icon('close'), 'Close')),
    img, el('div', { class: 'dfoot' }, last ? previous : null, where, last ? next : null))
  box.onkeydown = (k) => { const by = { ArrowLeft: -1, ArrowRight: 1 }[k.key]; if (by) { k.preventDefault(); go(by) } }
  show()
  box.showModal()
  box.scrollTop = 0
}

function pictures(d) {
  const none = isOld(d) ? 'There are no pictures for this night. They are deleted after 7 days.'
    : !d.picturesAllowed ? 'Pictures are not switched on. To allow them, run this in the project folder: npm run agent -- allow recordings'
      : d.withoutPictures ? 'There are no pictures yet. They are fetched after the night ends, from the cameras you allow.' : `Nothing was recorded from ${d.pictureHours}, so there are no pictures.`
  return section('pictures', 'Notable pictures', d.pictures.length ? { text: count(d.pictures.length, 'event') } : null,
    el('p', {}, d.pictures.length ? `Everything the cameras recorded from ${d.pictureHours}.` : none),
    d.pictures.length ? el('div', { class: 'grid' }, d.pictures.map((e) => el('figure', {}, picture(e), el('figcaption', { class: 'small' }, el('strong', { class: 'num' }, `${e.time}, ${e.camera}`), reported(e.reported), e.unusual ? el('span', { class: 'attention' }, 'Unusual for this camera and time') : null, note(e))))) : null,
    !isOld(d) && d.pictures.length && d.withoutPictures ? el('p', { class: 'small muted' }, `${count(d.withoutPictures, 'more event')} in these hours ${d.withoutPictures === 1 ? 'has' : 'have'} no pictures: they may still be on their way, or the camera or recording is not available.`) : null)
}

/* ---- what happened ---- */

function happened(d) {
  const title = isOld(d) ? 'What happened' : 'What happened last night'
  const missed = (d.missed ?? []).map(notice)
  if (!d.events.length) return section('events', title, { text: 'No events' }, el('p', {}, 'The cameras recorded nothing during the night.'), missed, timeline(d))
  const groups = []
  for (const e of d.events) {
    if (e.together && groups.length) groups.at(-1).push(e)
    else groups.push([e])
  }
  const names = (g, k) => [...new Set(g.map((e) => e[k]))]
  const rows = groups.map((g) => {
    const [from, to] = [g[0].time, g.at(-1).time]
    return el('tr', { class: from === to ? null : 'many-row' }, el('td', { class: 'num' }, from === to ? from : `${from} to ${to}`), el('td', {}, names(g, 'camera').join(', ')), el('td', {}, names(g, 'reported').map(reported)),
      el('td', {}, g.filter((e) => e.unusual).map((e) => el('div', {}, el('span', { class: 'attention' }, 'Unusual. '), g.length > 1 && `${e.time}, ${e.camera}: `, e.why.length ? sentence(e.why) : null)),
        g.length > 1 ? el('details', {}, el('summary', {}, `${g.length} events close together`), el('ul', { class: 'num' }, g.map((e) => el('li', {}, `${e.exact ?? e.time}, ${e.camera}: ${e.reported}`)))) : null))
  })
  const more = longList(rows, SHORT_LIST, `Show all ${count(d.events.length, 'event')}`)
  const odd = d.events.filter((e) => e.unusual).length
  return section('events', title, { text: count(d.events.length, 'event') },
    el('p', { class: 'num' }, `The first event was at ${d.events[0].time} and the last at ${d.events.at(-1).time}. ${odd ? `${odd === 1 ? 'One stands' : `${odd} stand`} out as unusual for that camera and time.` : 'None stands out as unusual for its camera and time.'}`),
    missed, timeline(d), table('events', [['Time'], ['Camera'], ['Ring reported'], ['Notes']], rows), more)
}

/* ---- comparison ---- */

/** The top of the scale: a round number that halves to a whole one. */
export const scaleTop = (max) => [2, 4, 8, 12, 16, 20, 40, 60, 80, 100].find((n) => n >= max) ?? Math.ceil(max / 100) * 100

function chart({ nights, total }, name) {
  const last = nights.length - 1
  const top = scaleTop(Math.max(1, ...nights.map((n) => n.count), total.usual?.hi ?? 0))
  const y = (v) => pct(v / top)
  const what = (n) => `${count(n.count, 'event')}${n.complete ? (n.confirmed === false ? ', but not all of the night was checked' : '') : ', left out because the cameras weren’t known to be working all night'}`
  const text = el('p', { class: 'read num' })
  let i = last
  const slots = nights.map((n, k) => el('div', { class: `slot ${k === last ? 'last' : ''} ${n.complete ? '' : 'partial'}`, onpointerenter: () => pick(k), onclick: () => pick(k) }, place(el('i'), { height: y(n.complete ? n.count : Math.max(n.count, top * 0.07)) })))
  const plot = el('div', { class: 'plot', tabindex: '0', role: 'slider', 'aria-label': 'Events each night', 'aria-valuemin': '1', 'aria-valuemax': String(nights.length), onpointerleave: () => pick(last),
    onkeydown: (k) => {
      const to = { ArrowLeft: i - 1, ArrowDown: i - 1, ArrowRight: i + 1, ArrowUp: i + 1, Home: 0, End: last }[k.key]
      if (to === undefined) return
      k.preventDefault()
      pick(Math.max(0, Math.min(last, to)))
    } },
  total.usual && place(el('div', { class: 'band' }), { bottom: y(total.usual.lo), height: y(Math.max(total.usual.hi - total.usual.lo, top / 100)) }), [top / 2, top].map((v) => place(el('div', { class: 'line' }), { bottom: y(v) })), slots)
  function pick(k) {
    i = k
    slots.forEach((s, j) => s.classList.toggle('on', j === k && k !== last))
    text.replaceChildren(el('strong', {}, nights[k].long), `: ${what(nights[k])}`)
    set(plot, 'aria-valuenow', String(k + 1))
    set(plot, 'aria-valuetext', `${nights[k].long}: ${what(nights[k])}`)
  }
  pick(last)
  const labels = [...new Set([0, Math.floor(last / 2), last])]
  return [text, el('div', { class: 'chart' }, el('div', { class: 'axis small muted num', 'aria-hidden': 'true' }, [0, top / 2, top].map((v) => place(el('span', {}, String(v)), { bottom: y(v) }))), plot,
    el('div', { class: 'dates small muted num', 'aria-hidden': 'true' }, labels.map((k) => place(el('span', {}, k === last ? name : nights[k].short), { left: pct((k + 0.5) / nights.length) })))),
  el('div', { class: 'legend small muted' }, total.usual && el('span', {}, el('i'), `Usual range, ${range(total.usual)}`), nights.some((n) => !n.complete) && el('span', {}, el('i', { class: 'left' }), 'Left out'))]
}

function comparison(d) {
  const c = d.comparison
  const name = isOld(d) ? 'This night' : 'Last night'
  const missing = d.timeline?.incomplete
  const sure = coverage(d).level === 'full'
  const full = (camera) => Array.isArray(missing) && !missing.some((m) => m.camera === camera)
  const row = (r, whole) => {
    const result = verdict(r.verdict, whole)
    return el('tr', {}, el('td', {}, r.label), el('td', { class: 'right num' }, String(r.count)), el('td', { class: 'right num' }, r.usual ? range(r.usual) : '–'), el('td', { class: `right ${r.verdict === 'more' ? 'attention' : result === 'Normal' ? '' : 'muted'}` }, result))
  }
  const group = (text) => el('tr', { class: 'group' }, el('th', { colspan: '4', scope: 'colgroup' }, text))
  const unchecked = c.nights.filter((n) => n.complete && n.confirmed === false).length
  return section('compare', isOld(d) ? 'Compared with the 2 weeks before' : 'Compared with the past 2 weeks', { text: c.nights.at(-1)?.complete === false ? 'Can’t be compared' : verdict(c.total.verdict, sure) },
    d.changes?.length ? el('p', {}, el('strong', {}, 'Changes this week: '), d.changes.join(' ')) : null,
    chart(c, name),
    unchecked ? el('p', { class: 'small muted' }, `${unchecked} of these ${c.nights.length} nights ${unchecked === 1 ? 'was' : 'were'} not checked all the way through, so ${unchecked === 1 ? 'its count' : 'their counts'} may be too low.`) : null,
    table('', [[''], [name, true], ['Usual range', true], ['Result', true]], [group('By camera'), c.cameras.map((r) => row(r, full(r.label))), group('By what Ring reported'), c.kinds.map((r) => row(r, sure))]),
    el('details', {}, el('summary', {}, 'Every night as a table'), table('', [['Night'], ['Events', true], ['', true]], c.nights.map((n) => el('tr', {}, el('td', {}, n.long), el('td', { class: 'right num' }, String(n.count)), el('td', { class: 'right muted' }, !n.complete ? 'Left out' : n.confirmed === false ? 'Not all checked' : ''))))),
    el('p', { class: 'small muted' }, 'The usual range leaves out the quietest and busiest nights. Nights when the cameras were not known to be working are not counted.'))
}

/* ---- other nights, in the online copy only ---- */

const open = (date) => `/?night=${encodeURIComponent(date)}`

function steps({ history, date, latest }) {
  if (!history) return []
  const i = history.findIndex((h) => h.date === date)
  const link = (h, ...text) => h && el('a', { class: 'button', href: h === history[0] ? '/' : open(h.date) }, text)
  return [link(history[i + 1], icon('left'), 'Night before'), latest ? null : link(history[i - 1], 'Night after', icon('right')), latest || i === 1 ? null : link(history[0], 'Latest')]
}

function history({ history: all, date }) {
  if (!all || all.length < 2) return null
  const rows = all.map((h, i) => el('tr', {}, el('td', {}, h.date === date ? el('strong', {}, nightName(h.title)) : el('a', { href: i ? open(h.date) : '/' }, nightName(h.title))), el('td', { class: 'right num' }, String(h.count)), el('td', { class: 'right num' }, h.unusual ? String(h.unusual) : '–'), el('td', { class: `right ${h.verdict === 'more' ? 'attention' : ''}` }, verdict(h.verdict, h.incomplete === false))))
  const more = longList(rows, SHORT_HISTORY, `Show all ${rows.length} nights`)
  return section('history', 'History', { text: count(all.length, 'night') }, el('p', {}, 'Choose a night to see its report.'), table('', [['Night'], ['Events', true], ['Unusual', true], ['Result', true]], rows), more)
}

/* ---- the page ---- */

function notices(d, now) {
  const late = d.checkedAt && isStale(d, now) ? [`This report was last updated ${d.checked}. The Mac that sends it may be asleep or offline, so the cameras may have changed since.`] : []
  const checks = d.timeline ? d.timeline.notice : 'This report doesn’t say when the cameras were checked.'
  return [...late, ...(d.notices ?? []), checks].filter(Boolean)
}

export function page(d, now = Date.now()) {
  const when = updated(d, now)
  const nights = steps(d).filter(Boolean)
  return [
    el('header', { class: 'top' }, el('div', {}, el('h1', {}, NAME),
      el('p', { class: 'num' }, `${isOld(d) ? 'Night of' : 'Last night:'} ${nightName(d.title)}, ${d.hours}. ${when ? `Updated ${when}` : 'Not updated yet'}.`),
      nights.length ? el('nav', { 'aria-label': 'Nights' }, nights) : null,
      el('p', { class: 'headline num' }, headline(d, now)))),
    el('main', {}, notices(d, now).map(notice), check(d), cameras(d, now), pictures(d), happened(d), comparison(d), history(d)),
    el('footer', { class: 'small muted' }, 'Ring’s labels are automatic and can be wrong. A quiet night does not prove that nothing happened. This is not an alarm.'),
  ]
}

export const message = (title, text, ...more) => [el('header', { class: 'top' }, el('div', {}, el('p', { class: 'name' }, NAME))), el('main', { class: 'message' }, el('div', { role: 'alert' }, el('h1', {}, title), el('p', { class: 'muted' }, text)), ...more)]

/** The shared link carries its key after the #, which browsers never send. It is swapped for a cookie and removed. */
async function openLink() {
  const key = location.hash.slice(1)
  // A link to a section also has a #. The server never accepts a key as short as those.
  if (key.length < 32) return null
  window.history.replaceState(null, '', location.pathname + location.search)
  const res = await fetch('/open', { method: 'POST', body: key })
  return res.status === 403 ? (await res.json()).error : null
}

async function load() {
  const refused = await openLink()
  if (refused) return message('This page is private', refused)
  const night = new URLSearchParams(location.search).get('night')
  const res = await fetch(night ? `/api/night?date=${encodeURIComponent(night)}` : '/api/night')
  if (res.status === 401) return message('This page is private', (await res.json()).error.replace(/^This page is private\. /, ''))
  if (res.status === 404) return message('There is no report to show', `${(await res.json()).error}.`, night ? el('p', {}, el('a', { href: '/' }, 'See the latest report')) : null)
  if (!res.ok) throw new Error(String(res.status))
  return page(await res.json())
}

export async function start() {
  const nodes = await load().catch(() => message('The report could not be loaded', 'Check your internet connection, then try again.', el('button', { type: 'button', onclick: () => location.reload() }, 'Try again')))
  $('page').replaceChildren(...nodes)
  $('page').removeAttribute('aria-busy')
  // A link to a section was opened before the section existed.
  if (location.hash) $(location.hash.slice(1))?.scrollIntoView()
}
if (typeof document !== 'undefined') void start()
