import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Agent } from '../../src/agent/agent.js'
import { nightSummary } from '../../src/agent/night.js'
import { action, movement, pickMoments, pickStills } from '../../src/agent/stills.js'
import type { Box, Frame } from '../../src/agent/vision/track.js'
import { buildDetector } from '../../src/agent/vision/worker.js'
import { MOCK_JPEG } from '../../src/ring/mock-gateway.js'
import { resolveFfmpeg } from '../../src/util/media.js'
import { agentHarness, at, tmp } from '../helpers/agent.js'

const person = (x: number, confidence = 0.8): Box => ({ kind: 'person', confidence, x, y: 0.4, w: 0.1, h: 0.4 })
/** 30 seconds at 3 pictures a second. `cells` changes that many parts of the picture. */
const recording = (at: (t: number) => { boxes?: Box[]; cells?: number; light?: number }): Frame[] =>
  Array.from({ length: 90 }, (_, i) => {
    const { boxes = [], cells = 0, light = 0 } = at(i / 3)
    return { t: i / 3, luma: 90, sharp: 100, boxes, grid: Array.from({ length: 200 }, (_, c) => 80 + light + (c < cells ? 60 : 0)) }
  })

describe('picking stills', async () => {
  it('finds someone who passes between evenly spaced pictures', () => {
    const { times, best } = pickMoments(recording((t) => ({ boxes: t >= 9 && t < 11 ? [person((t - 9) / 2.5)] : [] })), 4, 0.4)
    expect(times.length).toBeGreaterThan(0)
    expect(times.every((t) => t >= 9 && t < 11)).toBe(true)
    expect(times).toContain(best)
  })
  it('believes a single sighting only if something was moving', () => {
    const once = (cells: number) => pickMoments(recording((t) => ({ boxes: t === 5 ? [person(0.3, 0.6)] : [], cells: t >= 4 && t < 7 ? cells : 0 })), 4, 0.4).best
    expect([once(20), once(0)]).toEqual([5, null])
  })
  it('spreads pictures across the action, and measures it against constant flicker', () => {
    const frames = recording((t) => ({ cells: t >= 10 && t < 20 ? 40 : Math.round(t * 3) % 2 ? 9 : 0 }))
    const { times } = pickMoments(frames, 4, 0.4)
    expect(action(frames).every((m) => m.t >= 10 && m.t < 20)).toBe(true)
    expect(times.every((t) => t >= 10 && t < 20)).toBe(true)
    expect((times.at(-1) as number) - (times[0] as number)).toBeGreaterThan(8)
  })
  it('prefers someone who moves to something that never does', () => {
    const { best } = pickMoments(recording((t) => ({ boxes: [person(0.8, 0.9), ...(t >= 20 && t < 22 ? [person((t - 20) / 4)] : [])] })), 4, 0.4)
    expect(best).toBeGreaterThanOrEqual(20)
    expect(best).toBeLessThan(22)
  })
  it('uses movement when nobody is found, as for a car', () => {
    const { times, best } = pickMoments(recording((t) => ({ cells: t >= 14 && t < 16 ? 30 : 0 })), 4, 0.4)
    expect(times.every((t) => t >= 14 && t < 16)).toBe(true)
    expect(best).toBeGreaterThanOrEqual(14)
  })
  it('ignores changes in overall light and tiny changes, and then spaces pictures evenly', () => {
    const frames = recording((t) => ({ light: t > 25 ? 40 : 0, cells: t === 3 ? 2 : 0 }))
    expect(Math.max(...movement(frames).map((m) => m.cells))).toBeLessThan(4)
    const { times, best } = pickMoments(frames, 4, 0.4)
    expect([times.length, best]).toEqual([4, null])
  })
  const ffmpeg = await resolveFfmpeg()
  it.skipIf(!ffmpeg || process.platform !== 'darwin' || !existsSync('/usr/bin/xcrun'))('works on a real video file', async () => {
    const file = path.join(tmp(), 'v.mp4')
    execFileSync(ffmpeg as string, ['-loglevel', 'error', '-f', 'lavfi', '-i', "color=c=gray:s=640x360:d=12:r=10,drawbox=x=200:y=150:w=120:h=60:color=white:t=fill:enable='between(t,7,8)'", '-pix_fmt', 'yuv420p', file])
    const stills = await pickStills(ffmpeg as string, await buildDetector(path.join(tmp(), 'vision')), file, 4, { fps: 3, width: 640, minConfidence: 0.4, maxRssMb: 600, timeoutSeconds: 60, modelPath: '', masks: [], zones: [] })
    expect(stills.length).toBeGreaterThan(0)
    for (const s of stills) expect(Math.abs(s.offsetSeconds - 7.5)).toBeLessThan(0.8)
    expect(stills.filter((s) => s.best)).toHaveLength(1)
  }, 60_000)
})

describe('the agent', () => {
  const run = async (pickStills: () => Promise<Array<{ offsetSeconds: number; jpeg: Buffer; best?: boolean }>>) => {
    const h = agentHarness(at('2026-12-21T06:30'), { days: 20 })
    const id = h.ring.add(2, at('2026-12-21T02:00'))
    for (const s of ['recordings', 'night-pictures']) h.db.grantConsent(s, 'ring', 'test')
    const deps = (h.agent as unknown as { d: ConstructorParameters<typeof Agent>[0] }).d
    const agent = new Agent({ ...deps, tools: { ...(deps.tools as NonNullable<typeof deps.tools>), pickStills } })
    const pass = async () => { for (let i = 0; i < 30; i++) { await agent.runDue(); h.clock.now += 30_000 } }
    await pass()
    return { h, id, pass, agent }
  }
  const picked = async () => [{ offsetSeconds: 3, jpeg: MOCK_JPEG }, { offsetSeconds: 9, jpeg: MOCK_JPEG, best: true }]
  it('keeps the picked stills, marks the best, and replaces older ones when it looks again', async () => {
    const { h, id, pass, agent } = await run(picked)
    expect(h.db.imagesFor(id).map((i) => [i.offset_s, i.best])).toEqual([[3, 0], [9, 1]])
    expect(nightSummary(h.db, agent.engine, h.config.value, h.clock.now).pictures[0]?.images.map((i) => i.best)).toEqual([false, true])
    h.db.run('UPDATE events SET media_at = NULL WHERE id = ?', id)
    await pass()
    expect(h.db.imagesFor(id)).toHaveLength(2)
  })
  it('falls back to evenly spaced stills if the detector fails', async () => {
    const { h, id } = await run(async () => { throw new Error('no detector') })
    expect(h.db.imagesFor(id).map((i) => i.offset_s)).toEqual([0, 7])
  })
})
