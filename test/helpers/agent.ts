import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DateTime } from 'luxon'
import { MemoryStore } from '../../src/auth/token-store.js'
import { Agent, type AgentDeps } from '../../src/agent/agent.js'
import type { VisionProvider } from '../../src/agent/ai/provider.js'
import { ConfigStore, type AgentConfigSchema } from '../../src/agent/config.js'
import { AgentSecrets, FieldCipher } from '../../src/agent/crypto.js'
import { AgentDb } from '../../src/agent/db.js'
import { AgentLog } from '../../src/agent/log.js'
import { Notifier, type Message } from '../../src/agent/notify.js'
import { RingAuthError, type CameraInfo, type EventPage, type EventQuery, type RingEvent, type RingGateway } from '../../src/ring/gateway.js'
import { MOCK_JPEG, MockRingGateway } from '../../src/ring/mock-gateway.js'
import { MediaStore } from '../../src/util/media.js'
import type { z } from 'zod'

export const ZONE = 'Europe/London'
export const at = (iso: string) => DateTime.fromISO(iso, { zone: ZONE }).toMillis()
export const cipher = () => new FieldCipher(Buffer.alloc(32, 7))
export const memoryDb = () => new AgentDb(':memory:', cipher())
export const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'ring-agent-test-'))
export const memorySecrets = () => {
  const stores = new Map<string, MemoryStore>()
  return new AgentSecrets((n) => stores.get(n) ?? (stores.set(n, new MemoryStore()), stores.get(n) as MemoryStore))
}

const cam = (id: number, name: string, kind: string, isDoorbell = false): CameraInfo => ({ id, name, kind, isDoorbell, locationId: 'home', locationName: 'Home', model: kind, hasBattery: true, hasLight: false, hasSiren: false })
export const CAMS = [cam(1, 'Front Step', 'cocoa_doorbell_v2', true), cam(2, 'Carport', 'cocoa_camera'), cam(3, 'Kitchen', 'stickup_cam_mini')]

/** A Ring account whose events, availability and sign-in state the test controls. */
export class FakeRing extends MockRingGateway {
  events: RingEvent[] = []
  now: () => number = Date.now
  offline = new Set<number>()
  signedOut = false
  failing = false
  requests = 0
  private n = 0
  listener?: (id: number) => void

  add(camera: number, ts: number, type: string | null = 'human', kind = 'motion'): string {
    const c = CAMS.find((x) => x.id === camera) as CameraInfo
    const id = String(7_000_000_000 + this.n++)
    this.events.push({ id, cameraId: c.id, cameraName: c.name, locationId: 'home', locationName: 'Home', kind, createdAt: new Date(ts).toISOString(), ringDetectionType: type, ringPersonDetected: type === 'human' ? true : null, recordingStatus: 'ready', state: 'completed', favorite: false, durationSeconds: null })
    return id
  }
  private check() {
    this.requests++
    if (this.signedOut) throw new RingAuthError('signed out')
    if (this.failing) throw new Error('HTTP 503')
  }
  override async listLocations() {
    this.check()
    return [{ id: 'home', name: 'Home', cameraCount: CAMS.length }]
  }
  override async listCameras() {
    this.check()
    return CAMS
  }
  override async getCameraStatus(id: number) {
    this.check()
    const base = await new MockRingGateway().getCameraStatus(101)
    const online = !this.offline.has(id)
    return { ...base, camera: CAMS.find((c) => c.id === id) as CameraInfo, online, health: online ? ('ok' as const) : ('offline' as const), healthReasons: [], lastHealthUpdate: null }
  }
  override async getEvents(q: EventQuery): Promise<EventPage> {
    this.check()
    const all = this.events.filter((e) => Date.parse(e.createdAt) <= this.now()).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const from = Number(q.pageKey ?? 0)
    return { events: all.slice(from, from + q.limit), nextPageKey: from + q.limit < all.length ? String(from + q.limit) : null }
  }
  override async downloadRecording(_c: number, _e: string, dest: string) {
    this.check()
    this.calls.push(`download:${_e}`)
    const { promises: fs } = await import('node:fs')
    await fs.writeFile(dest, 'video')
    return { path: dest, bytes: 5, mimeType: 'video/mp4' }
  }
  onActivity(fn: (id: number) => void) {
    this.listener = fn
    return () => undefined
  }
}

/** Ordinary life: people at the door mid-morning and early evening, cars at 8 and 18. */
export function normalLife(ring: FakeRing, until: number, days: number): void {
  for (let d = 1; d <= days; d++) {
    const day = DateTime.fromMillis(until, { zone: ZONE }).startOf('day').minus({ days: d })
    const t = (h: number, m: number) => day.set({ hour: h, minute: (m + d * 7) % 60 }).toMillis()
    ring.add(1, t(10, 5))
    ring.add(1, t(18, 20))
    ring.add(2, t(8, 10), 'vehicle')
    ring.add(2, t(18, 0), 'vehicle')
    ring.add(2, t(13, 30))
    ring.add(3, t(19, 0))
  }
}

export function agentHarness(start: number, opts: { config?: z.input<typeof AgentConfigSchema>; provider?: VisionProvider | null; days?: number } = {}) {
  const ring = new FakeRing()
  const clock = { now: start }
  const now = () => clock.now
  ring.now = now
  if (opts.days) normalLife(ring, start, opts.days)
  const db = memoryDb()
  const config = new ConfigStore(null, opts.config ?? {})
  const sent: Message[] = []
  const texts: Array<{ to: string; text: string }> = []
  const channel = { fail: false }
  const send = async (m: Message) => {
    if (channel.fail) throw new Error('unreachable')
    sent.push(m)
  }
  const notifier = new Notifier(db, () => config.value, { macos: send, email: send, telegram: send, pushover: send }, now, async (to, text) => {
    if (channel.fail) throw new Error('unreachable')
    texts.push({ to, text })
  })
  const net = { up: true }
  const dir = tmp()
  const deps: AgentDeps = {
    db, config, notifier, timezone: ZONE, now,
    connect: async () => ring as RingGateway,
    provider: () => opts.provider ?? null,
    media: new MediaStore(dir, 24),
    log: new AgentLog(null),
    backupsDir: path.join(dir, 'backups'),
    maxRecordingBytes: 1e6,
    isOnline: async () => net.up,
    viewKey: async () => 'v'.repeat(43),
    tools: { resolveFfmpeg: async () => '/fake', probeDuration: async () => 28, extractFrames: async () => [{ offsetSeconds: 0, jpeg: MOCK_JPEG }, { offsetSeconds: 7, jpeg: MOCK_JPEG }] },
  }
  const agent = new Agent(deps)
  /** Let simulated time pass, running due tasks every `step` seconds. */
  const pass = async (minutes: number, step = 30) => {
    const end = clock.now + minutes * 60_000
    while (clock.now < end) {
      await agent.runDue()
      clock.now += step * 1000
    }
  }
  return { agent, ring, db, config, clock, sent, texts, channel, net, pass, dir, notifier, now }
}
