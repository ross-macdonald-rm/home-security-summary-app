/**
 * Follows boxes from frame to frame within one recording, after ByteTrack (Zhang et al., MIT):
 * confident boxes are matched first, then faint ones may continue an existing track but never
 * start one. Matching uses position only. Numbers start again at 1 for every recording, and
 * nothing is kept that could link a person or vehicle in one recording to another.
 */
export type Kind = 'person' | 'vehicle' | 'animal'
export interface Box {
  kind: Kind
  confidence: number
  x: number
  y: number
  w: number
  h: number
}
export interface Frame {
  t: number
  luma: number
  sharp: number
  /** Brightness of each part of the picture, when asked for */
  grid?: number[]
  boxes: Box[]
}
export interface Track {
  id: number
  kind: Kind
  points: Array<{ t: number; box: Box }>
  confidence: number
}

export function iou(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  if (w <= 0 || h <= 0) return 0
  return (w * h) / (a.w * a.h + b.w * b.h - w * h)
}

/** Overlap, or for small fast things that no longer overlap, nearness relative to their size. */
function likeness(a: Box, b: Box): number {
  const o = iou(a, b)
  if (o > 0) return 0.5 + o / 2
  const d = Math.hypot(a.x + a.w / 2 - b.x - b.w / 2, a.y + a.h / 2 - b.y - b.h / 2)
  const size = Math.max(a.w, a.h, b.w, b.h)
  const similar = Math.min(a.h, b.h) / Math.max(a.h, b.h)
  return d < size * 1.2 && similar > 0.5 ? 0.45 * (1 - d / (size * 1.2)) : 0
}

export function trackObjects(frames: Frame[], o: { high: number; low?: number; lostSeconds?: number }): Track[] {
  const low = o.low ?? 0.1
  const lost = o.lostSeconds ?? 2
  const all: Track[] = []
  let live: Track[] = []
  const expect = (t: Track, at: number): Box => {
    const [p, q] = [t.points.at(-2), t.points.at(-1) as Track['points'][number]]
    if (!p || q.t === p.t) return q.box
    const k = Math.min(1, (at - q.t) / (q.t - p.t))
    return { ...q.box, x: q.box.x + (q.box.x - p.box.x) * k, y: q.box.y + (q.box.y - p.box.y) * k }
  }
  for (const f of frames) {
    live = live.filter((t) => f.t - (t.points.at(-1)?.t ?? 0) <= lost)
    const free = new Set(live)
    const match = (boxes: Box[]) => {
      const pairs = [...free].flatMap((t) => boxes.map((b) => ({ t, b, s: t.kind === b.kind ? likeness(expect(t, f.t), b) : 0 }))).filter((p) => p.s > 0.05).sort((p, q) => q.s - p.s)
      const used = new Set<Box>()
      for (const { t, b } of pairs) {
        if (!free.has(t) || used.has(b)) continue
        t.points.push({ t: f.t, box: b })
        t.confidence = Math.max(t.confidence, b.confidence)
        free.delete(t)
        used.add(b)
      }
      return boxes.filter((b) => !used.has(b))
    }
    for (const b of match(f.boxes.filter((x) => x.confidence >= o.high))) {
      const t: Track = { id: all.length + 1, kind: b.kind, points: [{ t: f.t, box: b }], confidence: b.confidence }
      all.push(t)
      live.push(t)
    }
    match(f.boxes.filter((x) => x.confidence < o.high && x.confidence >= low))
  }
  return all
}

export type Direction = 'left' | 'right' | 'towards' | 'away' | 'none'

/** Movement across the picture, or towards or away from the camera judged by changing size. */
export function direction(t: Track): Direction {
  const third = Math.max(1, Math.floor(t.points.length / 3))
  const avg = (ps: Track['points'], f: (b: Box) => number) => ps.reduce((a, p) => a + f(p.box), 0) / ps.length
  const [a, b] = [t.points.slice(0, third), t.points.slice(-third)]
  if (t.points.length < 2) return 'none'
  const dx = avg(b, (p) => p.x + p.w / 2) - avg(a, (p) => p.x + p.w / 2)
  const grow = Math.log(avg(b, (p) => p.h) / Math.max(1e-6, avg(a, (p) => p.h)))
  if (Math.abs(dx) < 0.06 && Math.abs(grow) < 0.25) return 'none'
  if (Math.abs(dx) / 0.06 >= Math.abs(grow) / 0.25) return dx > 0 ? 'right' : 'left'
  return grow > 0 ? 'towards' : 'away'
}

/** How far the middle of the box travelled, as a share of the picture. Tells a moving car from a parked one. */
export function travelled(t: Track): number {
  const xs = t.points.map((p) => p.box.x + p.box.w / 2)
  const ys = t.points.map((p) => p.box.y + p.box.h / 2)
  return Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys))
}

export interface Zone {
  name?: string
  x: number
  y: number
  w: number
  h: number
}
/** Where something stands: the middle of the bottom edge of its box. */
export const inZone = (b: Box, z: Zone) => b.x + b.w / 2 >= z.x && b.x + b.w / 2 <= z.x + z.w && b.y + b.h >= z.y && b.y + b.h <= z.y + z.h

/**
 * The most useful moments: each track's clearest view first, then its first and last sighting,
 * then the best of what is left, always at least a second apart. Falls back to evenly spaced
 * frames when nothing was found.
 */
export function selectFrames(frames: Frame[], tracks: Track[], count: number, spacing = 1): number[] {
  const last = frames.at(-1)?.t ?? 0
  if (!tracks.length) return Array.from({ length: Math.min(count, frames.length) }, (_, i) => Math.round(((i + 0.5) * last * 100) / count) / 100)
  const sharpest = Math.max(1e-6, ...frames.map((f) => f.sharp))
  const by = new Map(frames.map((f) => [f.t, f]))
  const views = tracks.flatMap((t) =>
    t.points.map((p) => ({ track: t, t: p.t, value: p.box.confidence * Math.sqrt(Math.min(1, (p.box.w * p.box.h) / 0.1)) * (0.4 + 0.6 * ((by.get(p.t)?.sharp ?? 0) / sharpest)) })),
  )
  const chosen: number[] = []
  const take = (t: number | undefined) => {
    if (t !== undefined && chosen.length < count && chosen.every((c) => Math.abs(c - t) >= spacing)) chosen.push(t)
  }
  // People matter most, then what moved: something still all the time may be a post or a coat. Then whatever was in view longest.
  const moved = (t: Track) => Number(travelled(t) >= 0.03)
  const order = [...tracks].sort((a, b) => Number(b.kind === 'person') - Number(a.kind === 'person') || moved(b) - moved(a) || b.points.length - a.points.length)
  for (const t of order) take(views.filter((v) => v.track === t).sort((a, b) => b.value - a.value)[0]?.t)
  for (const t of order) {
    take(t.points[0]?.t)
    take(t.points.at(-1)?.t)
  }
  for (const v of views.sort((a, b) => b.value - a.value)) take(v.t)
  return chosen.sort((a, b) => a - b)
}
