import { promises as fs } from 'node:fs'
import type { RingGateway } from '../../ring/gateway.js'
import { probeDurationSeconds, resolveFfmpeg, type MediaStore } from '../../util/media.js'
import { RECORDINGS_SCOPE } from '../ai/analyse.js'
import type { VisionProvider } from '../ai/provider.js'
import { ObservationSchema } from '../ai/provider.js'
import { BENCHMARK_SCOPE, detectorAnswers, type Answer, type Benchmark, type Method } from '../bench.js'
import type { AgentConfig } from '../config.js'
import type { AgentDb, EventRow } from '../db.js'
import type { CameraProfile } from '../engine.js'
import { buildDetector, detect, framesAt, summarise, type VisionOptions, type VisionResult } from './worker.js'

export interface LabDeps {
  db: AgentDb
  config: () => AgentConfig
  cameras: () => CameraProfile[]
  bench: Benchmark
  media: MediaStore
  visionDir: string
  maxRecordingBytes: number
  ring: () => Promise<RingGateway>
  say: (line: string) => void
}

/**
 * The experiment. Runs only when a person starts it, in its own process, and never touches a
 * category or a score: results go to the observations and benchmark tables.
 */
export class VisionLab {
  constructor(private readonly d: LabDeps) {}

  private options(cam: CameraProfile): VisionOptions {
    const v = this.d.config().vision
    const s = this.d.config().cameras[cam.name]
    return { ...v, masks: s?.masks ?? [], zones: s?.zones ?? [] }
  }
  private camera(e: EventRow): CameraProfile {
    const cam = this.d.cameras().find((c) => c.id === e.camera_id)
    if (!cam?.imagery) throw new Error(`Images from ${e.camera_name} are not used. Indoor cameras are excluded unless you allow them.`)
    return cam
  }
  private async tools() {
    const ffmpeg = await resolveFfmpeg()
    if (!ffmpeg) throw new Error('ffmpeg is not installed')
    return { ffmpeg, detector: await buildDetector(this.d.visionDir) }
  }

  /** Look at one recording and delete it again. */
  async one(id: string): Promise<VisionResult> {
    const e = this.d.db.event(id)
    if (!e) throw new Error('No such event')
    const cam = this.camera(e)
    if (!this.d.db.hasConsent(RECORDINGS_SCOPE, 'ring')) throw new Error('Fetching recordings is not allowed. Run: npm run agent -- allow recordings')
    const min = this.d.config().media.minScore
    if ((e.score ?? 0) < min) throw new Error(`Your permission covers events scoring ${min} or more, and this one scored ${e.score ?? 0}. Add it to the benchmark instead.`)
    const { ffmpeg, detector } = await this.tools()
    const file = await this.d.media.newPath('vision', 'mp4')
    try {
      await (await this.d.ring()).downloadRecording(e.camera_id, e.id, file, this.d.maxRecordingBytes)
      const o = this.options(cam)
      const { frames, cost } = await detect(ffmpeg, detector, file, o)
      const r = summarise(frames, cost, o)
      this.d.db.addObservation(id, 'experiment', r.model, r)
      this.d.db.audit('user', 'vision.experiment', `event ${id}, ${e.camera_name}, on this computer, recording deleted`)
      return r
    } finally {
      await fs.rm(file, { force: true })
    }
  }

  /** Bring in the recordings the owner chose. They stay encrypted until they expire. */
  async fetch(): Promise<number> {
    const { db, bench, config } = this.d
    if (!db.hasConsent(BENCHMARK_SCOPE, 'ring')) throw new Error('Keeping recordings for the benchmark is not allowed. Run: npm run agent -- allow benchmark')
    await bench.purge(config().vision.clipDays)
    const have = await bench.stored()
    const todo = bench.clips().filter((c) => !have.has(c.event_id)).slice(0, config().vision.maxClips)
    const ffmpeg = await resolveFfmpeg()
    let n = 0
    for (const c of todo) {
      const e = db.event(c.event_id)
      if (!e) continue
      this.camera(e)
      const file = await this.d.media.newPath('bench', 'mp4')
      try {
        await (await this.d.ring()).downloadRecording(e.camera_id, e.id, file, this.d.maxRecordingBytes)
        await bench.store(e.id, await fs.readFile(file), ffmpeg ? await probeDurationSeconds(ffmpeg, file) : null)
        db.audit('user', 'bench.fetched', `event ${e.id}, ${e.camera_name}`)
        n++
        this.d.say(`${n} of ${todo.length}: ${e.camera_name}`)
      } catch (err) {
        this.d.say(`Skipped one at ${e.camera_name}: ${(err as Error).message}`)
      } finally {
        await fs.rm(file, { force: true })
      }
    }
    return n
  }

  /** Run methods over the stored recordings. Qwen joins only when asked for, because it is slow and needs a lot of memory. */
  async run(methods: Method[], provider: VisionProvider | null): Promise<void> {
    const { db, bench, config } = this.d
    const have = await bench.stored()
    const clips = bench.clips().filter((c) => have.has(c.event_id)).slice(0, config().vision.maxClips)
    if (!clips.length) throw new Error('No recordings are stored. The page for choosing them has been removed')
    const { ffmpeg, detector } = await this.tools()
    if (provider && !provider.local) throw new Error('The benchmark only uses models on this computer')
    const queue = [...clips]
    const work = async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        const e = db.event(c.event_id)
        const mp4 = await bench.clip(c.event_id)
        if (!e || !mp4) continue
        const file = await this.d.media.newPath('bench', 'mp4')
        try {
          await fs.writeFile(file, mp4, { mode: 0o600 })
          const o = this.options(this.camera(e))
          const { frames, cost } = await detect(ffmpeg, detector, file, o)
          const r = summarise(frames, cost, o)
          const a = detectorAnswers(r)
          bench.save(e.id, 'detector', a.detector)
          bench.save(e.id, 'tracker', a.tracker)
          const length = c.duration_s ?? frames.length / o.fps
          if (provider && methods.includes('qwen')) bench.save(e.id, 'qwen', await this.ask(provider, ffmpeg, file, [0, 1, 2, 3].map((i) => (i * length) / 4), o))
          if (provider && methods.includes('qwen-smart')) bench.save(e.id, 'qwen-smart', await this.ask(provider, ffmpeg, file, r.selected, o))
          this.d.say(`${e.camera_name}: ${r.people ? `${r.people} person(s)` : 'nobody'} found in ${cost.seconds.toFixed(1)} s`)
        } catch (err) {
          for (const m of ['detector', 'tracker'] as const) bench.save(c.event_id, m, { person: null, vehicle: null, error: (err as Error).message.slice(0, 200) })
          this.d.say(`${e.camera_name}: ${(err as Error).message}`)
        } finally {
          await fs.rm(file, { force: true })
        }
      }
    }
    await Promise.all(Array.from({ length: config().vision.concurrency }, work))
    db.audit('user', 'bench.run', `${clips.length} recordings, on this computer`)
  }

  private async ask(provider: VisionProvider, ffmpeg: string, file: string, times: number[], o: VisionOptions): Promise<Answer> {
    const started = Date.now()
    try {
      const frames = await framesAt(ffmpeg, file, times, o.masks)
      const r = await provider.analyse({ frames, context: 'Camera: residential outdoor camera.' }, this.d.config().ai.timeoutSeconds * 2000)
      const x = ObservationSchema.parse(r.raw)
      return { person: x.people_count > 0 || x.category === 'person' || x.category === 'delivery', vehicle: x.category === 'vehicle' || x.vehicles.length > 0, seconds: (Date.now() - started) / 1000 }
    } catch (e) {
      return { person: null, vehicle: null, error: (e as Error).message.slice(0, 200) }
    }
  }
}
