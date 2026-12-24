import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, promises as fs, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { direction, inZone, selectFrames, trackObjects, travelled, type Box, type Direction, type Frame, type Kind, type Zone } from './track.js'

const run = promisify(execFile)

export interface VisionOptions {
  fps: number
  width: number
  minConfidence: number
  maxRssMb: number
  timeoutSeconds: number
  modelPath: string
  masks: Zone[]
  zones: Zone[]
  /** Also report the brightness of each part of the picture */
  grid?: boolean
}

/** Structured facts only. Track numbers mean nothing outside this one recording. */
export interface VisionResult {
  model: string
  frames: number
  fps: number
  /** Judged by brightness only: infrared pictures can be bright at night */
  dark: boolean
  /** Most people visible at one moment */
  people: number
  /** null when no vehicle model is installed: not looked for, which is not the same as absent */
  vehicles: number | null
  detections: { person: number; vehicle: number; animal: number }
  tracks: Array<{ id: number; kind: Kind; from: number; to: number; seconds: number; direction: Direction; moving: boolean; confidence: number; zones: string[] }>
  selected: number[]
  cost: { seconds: number; peakMb: number; detectMs: number }
}

function sourceFile(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url))
  while (!existsSync(path.join(dir, 'native', 'detector.swift'))) {
    const up = path.dirname(dir)
    if (up === dir) throw new Error('detector.swift not found')
    dir = up
  }
  return path.join(dir, 'native', 'detector.swift')
}

/** Compile the helper once per version of its source. Needs Apple's command line tools, and nothing from the internet. */
export async function buildDetector(dir: string): Promise<string> {
  if (process.platform !== 'darwin') throw new Error('The built-in detector needs macOS')
  const src = sourceFile()
  const bin = path.join(dir, `detector-${createHash('sha256').update(readFileSync(src)).digest('hex').slice(0, 12)}`)
  if (existsSync(bin)) return bin
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await run('/usr/bin/xcrun', ['swiftc', '-O', src, '-o', `${bin}.tmp`], { timeout: 180_000 })
  await fs.rename(`${bin}.tmp`, bin)
  for (const f of await fs.readdir(dir)) if (/^detector-[0-9a-f]{12}$/.test(f) && f !== path.basename(bin)) await fs.rm(path.join(dir, f), { force: true })
  return bin
}

export async function probeDevices(bin: string): Promise<{ msPerFrame: Record<string, number>; peakMb: number }> {
  const { stdout } = await run(bin, ['--probe', '1'], { timeout: 60_000 })
  return JSON.parse(stdout) as { msPerFrame: Record<string, number>; peakMb: number }
}

async function videoSize(ffmpeg: string, file: string): Promise<{ w: number; h: number; seconds: number }> {
  // ffmpeg exits with an error when given no output, after printing what it found.
  const text = await run(ffmpeg, ['-hide_banner', '-i', file], { timeout: 15_000 }).then(() => '', (e: { stderr?: string }) => e.stderr ?? '')
  const size = /Video:.*?\b(\d{2,5})x(\d{2,5})\b/.exec(text)
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text)
  if (!size) throw new Error('This file has no readable video')
  return { w: Number(size[1]), h: Number(size[2]), seconds: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0 }
}

/** ffmpeg filter that blacks out the masks. Built from numbers only. */
export const maskFilter = (masks: Zone[]): string => masks.map((m) => `drawbox=x=iw*${m.x.toFixed(4)}:y=ih*${m.y.toFixed(4)}:w=iw*${m.w.toFixed(4)}:h=ih*${m.h.toFixed(4)}:color=black:t=fill`).join(',')

async function rssMb(children: ChildProcess[]): Promise<number> {
  const pids = children.map((c) => c.pid).filter(Boolean).join(',')
  const { stdout } = await run('/bin/ps', ['-o', 'rss=', '-p', pids]).catch(() => ({ stdout: '' }))
  return stdout.split('\n').reduce((a, l) => a + (Number(l) || 0), 0) / 1024
}

/** Decode, mask, detect. ffmpeg feeds the detector directly; frames never touch the disk. */
export async function detect(ffmpeg: string, detector: string, file: string, o: VisionOptions): Promise<{ frames: Frame[]; cost: VisionResult['cost'] }> {
  const size = await videoSize(ffmpeg, file)
  const w = Math.round(Math.min(o.width, size.w) / 2) * 2
  const h = Math.round((w * size.h) / size.w / 2) * 2
  const started = Date.now()
  const filter = [maskFilter(o.masks), `fps=${o.fps}`, `scale=${w}:${h}`, 'format=bgra'].filter(Boolean).join(',')
  const dec = spawn('/usr/bin/nice', ['-n', '10', ffmpeg, '-hide_banner', '-loglevel', 'error', '-threads', '2', '-i', file, '-an', '-vf', filter, '-f', 'rawvideo', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] })
  const det = spawn('/usr/bin/nice', ['-n', '10', detector, '--width', String(w), '--height', String(h), '--min', '0.1', ...(o.grid ? ['--grid', '1'] : []), ...(o.modelPath ? ['--model', o.modelPath] : [])], { stdio: ['pipe', 'pipe', 'pipe'] })
  dec.stdout.pipe(det.stdin)
  det.stdin.on('error', () => undefined)
  // If the detector ends first, nobody reads ffmpeg any more. Let it go, or it would never close.
  det.once('close', () => {
    dec.stdout.destroy()
    dec.kill('SIGKILL')
  })
  let [out, err, stop, peak] = ['', '', '', 0]
  det.stdout.on('data', (d: Buffer) => (out += d.toString()))
  det.stderr.on('data', (d: Buffer) => (err += d.toString()))
  const kill = (why: string) => {
    stop ||= why
    dec.kill('SIGKILL')
    det.kill('SIGKILL')
  }
  const timer = setTimeout(() => kill(`took longer than ${o.timeoutSeconds} s`), o.timeoutSeconds * 1000)
  const meter = setInterval(() => {
    void rssMb([dec, det]).then((mb) => {
      peak = Math.max(peak, mb)
      if (mb > o.maxRssMb) kill(`used more than ${o.maxRssMb} MB`)
    })
  }, 250)
  try {
    const [code] = await Promise.all([new Promise<number | null>((r, x) => det.once('close', r).once('error', x)), new Promise((r, x) => dec.once('close', r).once('error', x))])
    if (stop) throw new Error(`Analysis stopped: it ${stop}`)
    if (code !== 0) throw new Error(`Detector failed: ${err.trim().slice(0, 200) || `exit ${code}`}`)
  } finally {
    clearTimeout(timer)
    clearInterval(meter)
  }
  const lines = out.trim().split('\n').map((l) => JSON.parse(l) as { i?: number; luma: number; sharp: number; g?: number[]; d: Array<[Kind, number, number, number, number, number]>; done?: number; detectMs: number; peakMb: number })
  const end = lines.find((l) => l.done !== undefined)
  const frames = lines.filter((l) => l.i !== undefined).map((l) => ({ t: Math.round(((l.i as number) / o.fps) * 100) / 100, luma: l.luma, sharp: l.sharp, ...(l.g ? { grid: l.g } : {}), boxes: l.d.map(([kind, confidence, x, y, bw, bh]): Box => ({ kind, confidence, x, y, w: bw, h: bh })) }))
  return { frames, cost: { seconds: (Date.now() - started) / 1000, peakMb: Math.round(Math.max(peak, end?.peakMb ?? 0)), detectMs: end?.detectMs ?? 0 } }
}

export function summarise(frames: Frame[], cost: VisionResult['cost'], o: VisionOptions, count = 4): VisionResult {
  const kept = o.zones.length ? frames.map((f) => ({ ...f, boxes: f.boxes.filter((b) => o.zones.some((z) => inZone(b, z))) })) : frames
  // One stray box is not a sighting; two in a row at the same place are.
  const tracks = trackObjects(kept, { high: o.minConfidence }).filter((t) => t.points.length >= 2)
  const seen = (k: Kind) => kept.filter((f) => f.boxes.some((b) => b.kind === k && b.confidence >= o.minConfidence)).length
  const most = (k: Kind, ok: (t: (typeof tracks)[number]) => boolean = () => true) => Math.max(0, ...kept.map((f) => tracks.filter((t) => t.kind === k && ok(t) && (t.points[0]?.t ?? 0) <= f.t && (t.points.at(-1)?.t ?? 0) >= f.t).length))
  const moving = (t: (typeof tracks)[number]) => travelled(t) >= 0.08
  return {
    model: o.modelPath ? `apple-vision + ${path.basename(o.modelPath)}` : 'apple-vision',
    frames: frames.length,
    fps: o.fps,
    dark: frames.length > 0 && frames.reduce((a, f) => a + f.luma, 0) / frames.length < 70,
    people: most('person'),
    vehicles: o.modelPath ? most('vehicle', moving) : null,
    detections: { person: seen('person'), vehicle: seen('vehicle'), animal: seen('animal') },
    tracks: tracks.map((t) => {
      const [a, b] = [t.points[0]?.t ?? 0, t.points.at(-1)?.t ?? 0]
      return {
        id: t.id, kind: t.kind, from: a, to: b, seconds: Math.round((b - a + 1 / o.fps) * 10) / 10, direction: direction(t), moving: moving(t), confidence: Math.round(t.confidence * 100) / 100,
        zones: [...new Set(o.zones.filter((z) => t.points.some((p) => inZone(p.box, z))).map((z) => z.name ?? ''))].filter(Boolean),
      }
    }),
    selected: selectFrames(kept, tracks, count),
    cost,
  }
}

/** Frames at given moments, with the masks applied, for a person or a model to look at. */
export async function framesAt(ffmpeg: string, file: string, times: number[], masks: Zone[], width = 1280): Promise<Array<{ offsetSeconds: number; jpeg: Buffer }>> {
  const out = []
  for (const t of times) {
    const filter = [maskFilter(masks), `scale='min(${width},iw)':-2`].filter(Boolean).join(',')
    const { stdout } = await run(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-ss', t.toFixed(2), '-i', file, '-frames:v', '1', '-vf', filter, '-q:v', '4', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'], { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 30_000 })
    if (stdout.length) out.push({ offsetSeconds: t, jpeg: stdout })
  }
  return out
}
