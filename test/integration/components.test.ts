import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Agent } from '../../src/agent/agent.js'
import { Engine } from '../../src/agent/engine.js'
import { VisionLab } from '../../src/agent/vision/lab.js'
import { buildDetector, detect, framesAt, probeDevices } from '../../src/agent/vision/worker.js'
import { Benchmark } from '../../src/agent/bench.js'
import { MOCK_JPEG } from '../../src/ring/mock-gateway.js'
import { MediaStore, resolveFfmpeg } from '../../src/util/media.js'
import { agentHarness, at, cipher, tmp, ZONE } from '../helpers/agent.js'

const NIGHT = at('2026-12-21T02:50')
const MIN = 60_000

describe('downtime', () => {
  it('records when the agent was not running, and not ordinary pauses', async () => {
    const h = agentHarness(NIGHT, { days: 5 })
    await h.pass(10)
    expect(h.db.all('SELECT * FROM gaps')).toEqual([])
    h.clock.now += 90 * MIN
    await h.pass(1)
    const [g] = h.db.all<{ kind: string; start_ts: number; end_ts: number }>('SELECT * FROM gaps')
    expect(g?.kind).toBe('agent')
    expect((g?.end_ts ?? 0) - (g?.start_ts ?? 0)).toBeGreaterThanOrEqual(90 * MIN)
  })
  it('records when Ring could not be reached', async () => {
    const h = agentHarness(NIGHT, { days: 5 })
    await h.pass(10)
    h.net.up = false
    h.ring.failing = true
    await h.pass(30)
    h.net.up = true
    h.ring.failing = false
    await h.pass(70)
    expect(h.db.all<{ kind: string }>("SELECT kind FROM gaps WHERE kind = 'ring'").length).toBe(1)
  })
})

describe('separate components', () => {
  it('gives the same result whether collection and analysis share a process or not', async () => {
    const one = agentHarness(NIGHT, { days: 30 })
    await one.pass(12)
    const two = agentHarness(NIGHT, { days: 30 })
    const deps = { db: two.db, config: two.config, notifier: two.notifier, timezone: ZONE, now: two.now, connect: async () => two.ring, provider: () => null, media: new MediaStore(tmp(), 24), log: { info: () => undefined, warn: () => undefined, error: () => undefined } as never, backupsDir: path.join(tmp(), 'b'), maxRecordingBytes: 1e6, isOnline: async () => true }
    const collector = new Agent({ ...deps, components: ['collector'] })
    const analytics = new Agent({ ...deps, components: ['analytics'] })
    for (let i = 0; i < 24; i++) {
      await collector.runDue()
      await analytics.runDue()
      two.clock.now += 30_000
    }
    const q = 'SELECT id, category, score, incident_id IS NOT NULL AS grouped FROM events ORDER BY id'
    expect(two.db.all(q)).toEqual(one.db.all(q))
    expect(two.db.all('SELECT * FROM events WHERE score IS NULL')).toEqual([])
  })
})

describe('private areas', () => {
  it('applies them to the frames the agent keeps', async () => {
    const d = agentHarness(NIGHT, { days: 40 })
    await d.pass(12)
    await d.config.patch({ cameras: { Carport: { masks: [{ x: 0.5, y: 0, w: 0.5, h: 1 }] } } })
    await expect(d.config.patch({ cameras: { Carport: { masks: [{ x: 2, y: 0, w: 1, h: 1 }] } } })).rejects.toThrow()
    let filter: unknown = null
    const agent = new Agent({ ...((d.agent as unknown as { d: ConstructorParameters<typeof Agent>[0] }).d), tools: { resolveFfmpeg: async () => '/fake', probeDuration: async () => 28, extractFrames: async (...a) => { filter = a[5]; return [{ offsetSeconds: 0, jpeg: MOCK_JPEG }] } } })
    d.db.grantConsent('recordings', 'ring', 'test')
    d.ring.add(2, d.clock.now)
    await d.config.patch({ scoring: { reviewThreshold: 20 } } as never)
    d.config.value.media.minScore = 1
    for (let i = 0; i < 10; i++) { await agent.runDue(); d.clock.now += MIN }
    expect(filter).toBe('drawbox=x=iw*0.5000:y=ih*0.0000:w=iw*0.5000:h=ih*1.0000:color=black:t=fill')
  })
})

describe('vision worker', async () => {
  const ffmpeg = await resolveFfmpeg()
  const able = process.platform === 'darwin' && existsSync('/usr/bin/xcrun') && Boolean(ffmpeg)
  const options = { fps: 2, width: 640, minConfidence: 0.4, maxRssMb: 600, timeoutSeconds: 60, modelPath: '', masks: [], zones: [] }
  const video = () => {
    const file = path.join(tmp(), 'v.mp4')
    execFileSync(ffmpeg as string, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=white:s=640x360:d=4:r=10', '-pix_fmt', 'yuv420p', file])
    return file
  }
  it.skipIf(!able)('decodes, detects and stays within its limits', async () => {
    const bin = await buildDetector(path.join(tmp(), 'vision'))
    expect(Object.keys((await probeDevices(bin)).msPerFrame)).toContain('cpu')
    const file = video()
    const r = await detect(ffmpeg as string, bin, file, options)
    expect(r.frames).toHaveLength(8)
    expect(r.frames.flatMap((f) => f.boxes)).toEqual([])
    expect(r.cost.peakMb).toBeGreaterThan(10)
    // Masks are applied before the detector sees anything.
    const half = await detect(ffmpeg as string, bin, file, { ...options, masks: [{ x: 0, y: 0, w: 0.5, h: 1 }] })
    expect(half.frames[0]?.luma).toBeLessThan((r.frames[0]?.luma ?? 0) * 0.6)
    expect((await framesAt(ffmpeg as string, file, [1], [{ x: 0, y: 0, w: 1, h: 1 }]))[0]?.jpeg.length).toBeGreaterThan(100)
    await expect(detect(ffmpeg as string, bin, file, { ...options, fps: 10, maxRssMb: 1 })).rejects.toThrow(/more than 1 MB/)
  }, 60_000)
  it('refuses indoor cameras, low scores and missing permission', async () => {
    const h = agentHarness(NIGHT, { days: 20 })
    await h.pass(12)
    const engine = new Engine(h.db, () => h.config.value, ZONE, h.now)
    const lab = new VisionLab({ db: h.db, config: () => h.config.value, cameras: () => engine.cameras(), bench: new Benchmark(h.db, tmp(), cipher()), media: new MediaStore(tmp(), 1), visionDir: tmp(), maxRecordingBytes: 1e6, ring: async () => h.ring, say: () => undefined })
    const id = (c: number) => h.db.get<{ id: string }>('SELECT id FROM events WHERE camera_id = ? ORDER BY score LIMIT 1', c)?.id as string
    await expect(lab.one(id(3))).rejects.toThrow(/Indoor cameras are excluded/)
    await expect(lab.one(id(2))).rejects.toThrow(/not allowed/)
    h.db.grantConsent('recordings', 'ring', 'test')
    await expect(lab.one(id(2))).rejects.toThrow(/covers events scoring/)
    await expect(lab.fetch()).rejects.toThrow(/not allowed/)
    expect(h.ring.calls.filter((c) => c.startsWith('download'))).toEqual([])
  })
})
