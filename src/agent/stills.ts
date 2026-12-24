import { median } from './clock.js'
import { selectFrames, trackObjects, type Frame } from './vision/track.js'
import { detect, framesAt, type VisionOptions } from './vision/worker.js'

export interface Still {
  offsetSeconds: number
  jpeg: Buffer
  /** The one that shows most, used as the main picture */
  best?: boolean
}

/** How many more cells than usual must change to count as movement: about the size of a person far from the camera. */
const MIN_CELLS = 4
/** Brightness change of a cell, out of 255. Video noise is averaged out within a cell. */
const CHANGED = 12
const SPACING = 1

/** How many parts of the picture differ from how the scene usually looks in this recording. Changes in overall light are ignored. */
export function movement(frames: Frame[]): Array<{ t: number; cells: number }> {
  const usable = frames.filter((f) => f.grid?.length)
  const size = usable[0]?.grid?.length ?? 0
  const usual = Array.from({ length: size }, (_, i) => median(usable.map((f) => f.grid?.[i] ?? 0)))
  return usable.map((f) => {
    const diff = (f.grid ?? []).map((v, i) => v - (usual[i] ?? 0))
    const light = median(diff)
    return { t: f.t, cells: diff.filter((d) => Math.abs(d - light) >= CHANGED).length }
  })
}

/** The part of a recording with clearly more movement than its own quiet moments, such as rain or flicker. */
export function action(frames: Frame[]): Array<{ t: number; cells: number }> {
  const all = movement(frames)
  const sorted = all.map((m) => m.cells).sort((a, b) => a - b)
  const quiet = sorted[Math.floor(sorted.length / 5)] ?? 0
  const rise = (sorted.at(-1) ?? 0) - quiet
  return rise < MIN_CELLS ? [] : all.filter((m) => m.cells >= quiet + rise / 2)
}

/**
 * The moments worth keeping: people and animals that the detector found, then moments spread across the
 * movement. Movement matters because the detector often misses people at night and does not look for
 * vehicles. Evenly spaced, with no best one, when nothing was seen.
 */
export function pickMoments(frames: Frame[], count: number, minConfidence: number): { times: number[]; best: number | null } {
  const active = action(frames)
  // One stray box is not a sighting, unless something was moving at the time.
  const tracks = trackObjects(frames, { high: minConfidence }).filter((t) => t.points.length >= 2 || active.some((m) => m.t === t.points[0]?.t))
  const times = tracks.length ? selectFrames(frames, tracks, count, SPACING) : []
  const peak = active.reduce<{ t: number; cells: number } | null>((a, m) => (a && a.cells >= m.cells ? a : m), null)
  const best = (tracks.length ? selectFrames(frames, tracks, 1)[0] : peak?.t) ?? null
  if (!times.length && peak) times.push(peak.t)
  const gap = (t: number) => Math.min(...times.map((x) => Math.abs(x - t)))
  while (times.length && times.length < count) {
    const next = active.filter((m) => gap(m.t) >= SPACING).sort((a, b) => gap(b.t) - gap(a.t))[0]
    if (!next) break
    times.push(next.t)
  }
  return times.length ? { times: times.sort((a, b) => a - b), best } : { times: selectFrames(frames, [], count), best: null }
}

/** Look through a whole recording on this Mac, and keep the few pictures that show what happened. */
export async function pickStills(ffmpeg: string, detector: string, file: string, count: number, o: VisionOptions): Promise<Still[]> {
  const { frames } = await detect(ffmpeg, detector, file, { ...o, grid: true })
  const { times, best } = pickMoments(frames, count, o.minConfidence)
  return (await framesAt(ffmpeg, file, times, o.masks)).map((f) => ({ ...f, best: f.offsetSeconds === best }))
}
