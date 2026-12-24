#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, promises as fs, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import readline from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { DateTime } from 'luxon'
import { loadConfig, type Config } from '../config.js'
import { logger, registerSecret } from '../logger.js'
import { MediaStore } from '../util/media.js'
import { formatLocal, parseTimeInput } from '../util/time.js'
import { Agent, COMPONENTS, type Component } from './agent.js'
import { CLOUD_AI_SCOPE, RECORDINGS_SCOPE } from './ai/analyse.js'
import { createProvider } from './ai/provider.js'
import { Benchmark, BENCHMARK_SCOPE, METHODS, type Method } from './bench.js'
import { ConfigStore } from './config.js'
import { AGENT_SECRETS, ONLINE_KEYS, type AgentSecret } from './crypto.js'
import { Dashboard, DashboardAuth } from './dashboard.js'
import type { EventRow } from './db.js'
import { Engine } from './engine.js'
import { install, LABEL, serviceState, uninstall } from './launchd.js'
import { AgentLog } from './log.js'
import { NIGHT_PICTURES_SCOPE } from './night.js'
import { callOnline, ONLINE_SCOPE } from './online.js'
import { createSenders, Notifier } from './notify.js'
import { Reporter, toMarkdown, type ReportType } from './reports.js'
import { connectRing, openRuntime, type Runtime } from './runtime.js'
import { VisionLab } from './vision/lab.js'
import { writeNote } from './ai/notes.js'
import { buildDetector, probeDevices } from './vision/worker.js'

const HELP = `Home security summary: the background agent

  install                      Start the agent now and at every login
  uninstall                    Stop it and remove the login item (data is kept)
  status                       Is it running and collecting?
  dashboard                    Open the dashboard in your browser
  report daily|weekly|monthly  Print a report for the period up to now
  test-notification            Send a test on every configured channel
  send-daily-message           Have the running agent send today's message now, even if it was already sent
  test-night-alert             Have the running agent send a test to everyone on the night list

  allow recordings             Let the agent keep pictures of notable events
  allow cloud-ai               Let it send frames to the configured cloud AI (asks first)
  revoke recordings|cloud-ai             Withdraw that permission
  share link                   Copy the private link to the online copy
  share new-link               Replace the link, so that the old one stops working (then deploy again)
  share off                    Delete everything online and stop sending
  secret <name>                Store a password or key in the Keychain
  config [path] [value]        Show or change a setting, e.g. config notifications.minScore 70

  vision probe                 Time the built-in detector on this Mac
  vision <event>               Try the experimental detector on one unusual event

  backup                       Back up the database now
  verify                       Check the database and the audit log
  export <from> <to> <folder>  Export events and images, e.g. for an access request
  erase <from> <to> [camera]   Permanently delete events and images from a period
  run [collector|analytics]    Run in the foreground (this is what the service does)
  serve                        Run only the dashboard

Secrets: ${AGENT_SECRETS.join(', ')}
Times: 2026-12-20T18:00, "yesterday 18:00", today, now`

const say = (s: string): void => void process.stdout.write(`${s}\n`)

class UsageError extends Error {}

async function confirm(question: string, expected: string): Promise<boolean> {
  if (!process.stdin.isTTY) throw new UsageError('This needs a person to confirm it. Run it in a terminal.')
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(`${question}\nType "${expected}" to continue: `)
  rl.close()
  return answer.trim().toLowerCase() === expected
}

async function readHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) throw new UsageError('Secrets can only be typed in a terminal.')
  process.stdout.write(prompt)
  process.stdin.setRawMode(true)
  let value = ''
  try {
    for await (const chunk of process.stdin) {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n') return value
        if (ch === '\u0003') throw new UsageError('Cancelled')
        value = ch === '\u007f' ? value.slice(0, -1) : value + ch
      }
    }
    return value
  } finally {
    process.stdin.setRawMode(false)
    process.stdout.write('\n')
  }
}

/** Refuse to run twice on one database. A stale lock from a crash or a reused pid is ignored. */
function acquireLock(file: string): () => void {
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, 'utf8'))
    if (pid && pid !== process.pid) {
      let command = ''
      try {
        command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' })
      } catch {
        /* no such process */
      }
      if (/agent\/cli\.js.* run/.test(command)) throw new Error(`The agent is already running (pid ${pid})`)
    }
  }
  writeFileSync(file, String(process.pid), { mode: 0o600 })
  return () => rmSync(file, { force: true })
}

function parts(ring: Config, rt: Runtime) {
  const engine = new Engine(rt.db, () => rt.config.value, ring.timezone)
  const notifier = new Notifier(rt.db, () => rt.config.value, createSenders(() => rt.config.value, rt.secrets))
  return { engine, notifier, reporter: new Reporter(rt.db, engine, () => rt.config.value), auth: new DashboardAuth(rt.cipher.derive('dashboard')) }
}

const stderrLog = (rt: Pick<Runtime, 'paths'>) => path.join(rt.paths.dir, 'agent.stderr.log')

function dashboardFor(rt: Runtime, engine: Engine, auth: DashboardAuth): Dashboard {
  return new Dashboard({ db: rt.db, engine, config: rt.config, auth })
}

/** Only the dashboard, as its own process on the same database. */
async function serve(ring: Config): Promise<void> {
  const rt = await openRuntime(ring)
  const { engine, auth } = parts(ring, rt)
  const server = await dashboardFor(rt, engine, auth).listen(rt.config.value.dashboard.port)
  const timer = setInterval(() => void rt.config.reloadIfChanged().then((c) => c && engine.invalidate()).catch(() => undefined), 10_000)
  const end = () => {
    clearInterval(timer)
    server.close()
    server.closeAllConnections()
    rt.db.close()
    process.exit(0)
  }
  process.on('SIGINT', end)
  process.on('SIGTERM', end)
  say(`Dashboard on http://127.0.0.1:${rt.config.value.dashboard.port}. Sign in with: npm run agent -- dashboard`)
}

async function runAgent(ring: Config, only: Component[]): Promise<void> {
  const rt = await openRuntime(ring)
  // One lock per half, so that each half runs once whether together or apart.
  const locks = (only.length ? only : COMPONENTS).map((c) => acquireLock(c === 'collector' ? rt.paths.lock : `${rt.paths.lock}.analytics`))
  const release = () => locks.forEach((f) => f())
  const errLog = stderrLog(rt)
  // launchd appends to this file for ever; the structured log rotates itself.
  if (existsSync(errLog) && statSync(errLog).size > 5 * 1024 * 1024) await fs.truncate(errLog)
  const log = new AgentLog(rt.paths.log)
  const { notifier, auth } = parts(ring, rt)

  let ending = false
  const end = async (code: number) => {
    if (ending) return
    ending = true
    setTimeout(() => process.exit(code), 12_000).unref()
    server?.close()
    await agent.stop()
    rt.db.close()
    release()
    process.exit(code)
  }
  const provider = (ai: Parameters<typeof createProvider>[0]) => createProvider(ai, rt.secrets)
  const agent = new Agent({
    db: rt.db,
    config: rt.config,
    timezone: ring.timezone,
    connect: () => connectRing(ring),
    provider,
    onlineKey: () => rt.secrets.get('online-sync-key'),
    viewKey: () => rt.secrets.get('online-view-key'),
    notifier,
    ...(only.length ? { components: only } : {}),
    media: new MediaStore(ring.mediaDir, ring.mediaRetentionHours),
    log,
    backupsDir: rt.paths.backups,
    purgeClips: (days) => new Benchmark(rt.db, rt.paths.bench, rt.cipher).purge(days),
    maxRecordingBytes: ring.maxRecordingBytes,
    visionDir: rt.paths.vision,
    writeNote,
    ...(ring.mock ? { isOnline: async () => true } : {}),
    restart: (reason) => {
      log.error('agent.restarting', { reason })
      // Exit even if a stuck task prevents an orderly stop; launchd starts a new process.
      void end(1)
    },
  })
  const { dashboard } = rt.config.value
  let server: Awaited<ReturnType<Dashboard['listen']>> | undefined
  if (dashboard.enabled && !only.length) {
    try {
      server = await dashboardFor(rt, agent.engine, auth).listen(dashboard.port)
    } catch (e) {
      // Monitoring matters more than the dashboard.
      log.error('dashboard.failed', { error: (e as Error).message })
    }
  }
  process.on('SIGINT', () => void end(0))
  process.on('SIGTERM', () => void end(0))
  process.on('unhandledRejection', (e) => log.error('unhandled.rejection', { error: e instanceof Error ? e.message : String(e) }))
  process.on('uncaughtException', (e) => {
    log.error('uncaught.exception', { error: e.message, stack: e.stack })
    process.exit(1)
  })
  agent.start()
}

async function status(ring: Config, rt: Runtime): Promise<void> {
  const s = await serviceState()
  const get = (k: string) => rt.db.getState(k)
  const when = (k: string) => (Number(get(k) ?? 0) ? formatLocal(Number(get(k)), ring.timezone) : 'not yet')
  const beat = Date.now() - Number(get('heartbeat') ?? 0)
  const { engine } = parts(ring, rt)
  const pending = rt.db.all<{ location_id: string }>('SELECT DISTINCT location_id FROM cameras').some((l) => get(`backfill:${l.location_id}`) !== 'done')
  const events = rt.db.get<{ n: number; first: number | null }>('SELECT count(*) AS n, min(ts) AS first FROM events')
  say(`Service:      ${s.loaded ? (s.pid ? `running (pid ${s.pid})` : 'installed, not running') : 'not installed'}`)
  say(`Responding:   ${beat < 5 * 60_000 ? 'yes' : 'no'} (last sign of life: ${when('heartbeat')})`)
  say(`Ring:         ${get('ring_state') ?? 'never connected'}${get('ring_error') ? `: ${get('ring_error')}` : ''}`)
  say(`Last events:  ${when('last_event_poll')}`)
  say(`History:      ${events?.n ?? 0} events${events?.first ? ` since ${formatLocal(events.first, ring.timezone)}` : ''}${pending ? ' (still loading)' : ''}`)
  say(`Recordings:   ${rt.db.hasConsent(RECORDINGS_SCOPE, 'ring') ? 'allowed' : 'not allowed'}`)
  const online = rt.config.value.online.url
  say(`Online copy:  ${online && rt.db.hasConsent(ONLINE_SCOPE, online) ? `${online} (last sent: ${when('online_sent')})` : 'off'}`)
  say(`Image AI:     ${rt.config.value.ai.provider === 'none' ? 'off' : rt.config.value.ai.provider}`)
  say('Cameras:')
  for (const c of engine.cameras()) {
    const h = rt.db.get<{ online: number; state: string }>('SELECT online, state FROM health WHERE camera_id = ? ORDER BY ts DESC LIMIT 1', c.id)
    say(`  ${c.name.padEnd(18)} ${h ? (h.online ? h.state : 'offline') : 'unknown'} · ${c.role}${c.roleSource === 'inferred' ? ' (guessed)' : ''}`)
  }
}

/** The online copy: reports and pictures that other people can open with a private link. */
async function share(rt: Runtime, what: string | undefined, address: string | undefined): Promise<void> {
  const { url } = rt.config.value.online
  const key = async (name: (typeof ONLINE_KEYS)[number], replace = false) => {
    const old = replace ? null : await rt.secrets.get(name)
    if (old) return old
    const made = randomBytes(32).toString('base64url')
    await rt.secrets.set(name, made)
    rt.db.audit('user', 'secret.stored', name)
    return made
  }
  if (what === 'keys') {
    if (process.stdout.isTTY) throw new UsageError('This is only for the deploy script, so that the keys are never shown on screen.')
    return say(`VIEW_KEY=${await key('online-view-key')}\nSYNC_KEY=${await key('online-sync-key')}`)
  }
  if (what === 'on') {
    if (!address) throw new UsageError('Use: share on <https address>')
    const { origin } = new URL(address)
    await rt.config.save({ ...rt.config.value, online: { url: origin } })
    rt.db.grantConsent(ONLINE_SCOPE, origin, `Keep a copy of each night's report at ${origin} for 90 days, with its pictures for 7 days, for anyone who has the private link`)
    return say(`Reports and pictures will be sent to ${origin} within a few minutes.\nTo copy the private link: npm run agent -- share link`)
  }
  if (!url) throw new UsageError('There is no online copy yet. See docs/AGENT.md')
  if (what === 'link') {
    execFileSync('/usr/bin/pbcopy', { input: `${url}/#${await key('online-view-key')}` })
    return say('The private link is on your clipboard. Anyone who has it can see the reports and pictures, so send it only to people you trust.')
  }
  if (what === 'new-link') {
    await key('online-view-key', true)
    return say('A new link is ready. Deploy again to switch to it: the old link and everyone signed in with it will stop working.')
  }
  if (what === 'off') {
    // Stop sending first, so that nothing is sent again after it has been deleted.
    rt.db.revokeConsent(ONLINE_SCOPE)
    await callOnline(url, await key('online-sync-key'), 'DELETE', '/sync')
    await rt.config.save({ ...rt.config.value, online: { url: '' } })
    return say('Everything online has been deleted, and nothing more will be sent.')
  }
  throw new UsageError('Use: share link, share new-link or share off')
}

async function allow(rt: Runtime, what: string | undefined): Promise<void> {
  if (what === 'recordings') {
    const c = rt.config.value
    const hours = `between ${c.media.pictureHours.startHour}:00 and ${c.media.pictureHours.endHour}:00`
    rt.db.grantConsent(RECORDINGS_SCOPE, 'ring', `Fetch recordings of events scoring ${c.media.minScore}+ and keep frames, encrypted, for ${c.retention.imageDays} days`)
    rt.db.grantConsent(NIGHT_PICTURES_SCOPE, 'ring', `Each morning, fetch recordings of every event ${hours}, whatever it scores, from the cameras that allow pictures, and keep frames, encrypted, for ${c.retention.imageDays} days`)
    return say(`Allowed. Recordings are fetched from outdoor cameras, and any others you have added, for every event ${hours}, and for any other event scoring ${c.media.minScore} or more: at most ${c.media.maxPerDay} a day.\nOnly a few frames are kept, encrypted on this Mac, for ${c.retention.imageDays} days.`)
  }
  if (what === 'benchmark') {
    const days = rt.config.value.vision.clipDays
    const statement = `Whole recordings picked for the benchmark will be kept on this Mac, encrypted, for up to ${days} days.
They can show neighbours, visitors and passers-by. Nothing is sent anywhere.`
    if (!(await confirm(statement, 'i agree'))) return say('Nothing was changed.')
    rt.db.grantConsent(BENCHMARK_SCOPE, 'ring', statement)
    return say('Allowed.')
  }
  if (what !== 'cloud-ai') throw new UsageError('Use: allow recordings, allow benchmark or allow cloud-ai')
  const p = createProvider(rt.config.value.ai, rt.secrets)
  if (!p) throw new UsageError('No AI provider is configured. See docs/AGENT.md')
  if (p.local) return say('This provider runs on your Mac, so no permission is needed.')
  const statement = `Camera frames from the cameras that allow pictures will be sent to: ${p.target}
They can show neighbours, visitors and passers-by. At most ${rt.config.value.ai.maxCallsPerDay} events a day are sent.
Permission applies to this provider and model only, and you can withdraw it at any time.`
  if (!(await confirm(statement, 'i agree'))) return say('Nothing was changed.')
  rt.db.grantConsent(CLOUD_AI_SCOPE, p.target, statement)
  say('Allowed.')
}

async function configCommand(rt: Runtime, key?: string, value?: string): Promise<void> {
  const root = structuredClone(rt.config.value) as unknown as Record<string, unknown>
  if (!key) return say(JSON.stringify(root, null, 2))
  const keys = key.split('.')
  if (keys.some((k) => ['__proto__', 'constructor', 'prototype'].includes(k))) throw new UsageError('Invalid setting name')
  let node = root
  for (const k of keys.slice(0, -1)) node = (node[k] ??= {}) as Record<string, unknown>
  const last = keys.at(-1) as string
  if (value === undefined) return say(JSON.stringify(node[last], null, 2) ?? 'not set')
  try {
    node[last] = JSON.parse(value)
  } catch {
    node[last] = value
  }
  await rt.config.save(root)
  rt.db.audit('user', 'settings.changed', key)
  say(`${key} = ${JSON.stringify(node[last])}\nA running agent picks this up within a few minutes.`)
}

async function exportData(ring: Config, rt: Runtime, from: number, to: number, dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  if ((await fs.readdir(dir)).length) throw new UsageError('The export folder must be empty')
  const events = rt.db.eventsBetween(from, to)
  let images = 0
  const out = []
  for (const e of events) {
    const files = []
    for (const i of rt.db.imagesFor(e.id)) {
      const name = `${e.id}-${i.offset_s}s.jpg`
      await fs.writeFile(path.join(dir, name), rt.db.image(i.id) as Buffer, { mode: 0o600 })
      files.push(name)
      images++
    }
    out.push({ id: e.id, time: formatLocal(e.ts, ring.timezone), camera: e.camera_name, kind: e.kind, category: e.category, categorySource: e.category_source, confidence: e.confidence, score: e.score, label: e.label, note: rt.db.note(e), imageAnalysis: rt.db.description(e), images: files })
  }
  await fs.writeFile(path.join(dir, 'events.json'), JSON.stringify(out, null, 2), { mode: 0o600 })
  rt.db.audit('user', 'data.exported', `${events.length} events, ${images} images`)
  say(`Exported ${events.length} events and ${images} images to ${dir}\nThese files are NOT encrypted. Delete them when you no longer need them. Videos are in the Ring app.`)
}

async function erase(ring: Config, rt: Runtime, from: number, to: number, camera?: string): Promise<void> {
  const cam = camera ? parts(ring, rt).engine.cameras().find((c) => c.name.toLowerCase() === camera.toLowerCase()) : undefined
  if (camera && !cam) throw new UsageError(`No camera called "${camera}"`)
  const n = rt.db.eventsBetween(from, to).filter((e: EventRow) => !cam || e.camera_id === cam.id).length
  const question = `Permanently delete ${n} events with their images, from ${formatLocal(from, ring.timezone)} to ${formatLocal(to, ring.timezone)}${cam ? ` on ${cam.name}` : ''}?
Reports covering that time and all database backups are deleted too. This cannot be undone.
Videos in your Ring account are not affected: delete those in the Ring app.`
  if (!(await confirm(question, 'erase'))) return say('Nothing was deleted.')
  const ranges = JSON.parse(rt.db.getState('erased') ?? '[]') as unknown[]
  rt.db.setState('erased', JSON.stringify([...ranges, { start: from, end: to, cameraId: cam?.id ?? null }]))
  const r = rt.db.erase(from, to, cam?.id)
  await fs.rm(rt.paths.backups, { recursive: true, force: true })
  // Also removes stored benchmark recordings whose event is gone.
  await new Benchmark(rt.db, rt.paths.bench, rt.cipher).purge(rt.config.value.vision.clipDays)
  say(`Deleted ${r.events} events, ${r.images} images and ${r.reports} reports. They will not be collected again.`)
  const { url } = rt.config.value.online
  const key = url && (await rt.secrets.get('online-sync-key'))
  if (!url || !key) return
  // Emptied and sent again, so that nothing erased here is left online.
  await callOnline(url, key, 'DELETE', '/sync').catch((e: unknown) => { throw new Error(`Deleted on this Mac, but not online: ${(e as Error).message}. Run this again, or use: share off`) })
  rt.db.setState('online_reset', Date.now())
  say('The online copy was emptied too. What is left is sent again within a few minutes.')
}

async function lab(ring: Config, rt: Runtime, cmd: 'vision' | 'bench', args: string[]): Promise<void> {
  if (cmd === 'vision' && args[0] === 'probe') return say(JSON.stringify(await probeDevices(await buildDetector(rt.paths.vision)), null, 2))
  const { engine } = parts(ring, rt)
  let gateway: Awaited<ReturnType<typeof connectRing>> = null
  const l = new VisionLab({
    db: rt.db, config: () => rt.config.value, cameras: () => engine.cameras(), bench: new Benchmark(rt.db, rt.paths.bench, rt.cipher),
    media: new MediaStore(ring.mediaDir, ring.mediaRetentionHours), visionDir: rt.paths.vision, maxRecordingBytes: ring.maxRecordingBytes, say,
    ring: async () => {
      gateway ??= await connectRing(ring)
      if (!gateway) throw new Error('Not signed in to Ring. Run: npm run auth')
      return gateway
    },
  })
  try {
    if (cmd === 'vision') {
      if (!args[0]) throw new UsageError('Use: vision probe, or: vision <event number>')
      return say(JSON.stringify(await l.one(args[0]), null, 2))
    }
    if (args[0] === 'fetch') return say(`${await l.fetch()} recording(s) stored, encrypted.`)
    if (args[0] === 'run') {
      const methods = args.slice(1)
      if (methods.some((m) => m !== 'qwen' && m !== 'qwen-smart')) throw new UsageError(`Use: bench run, optionally with qwen or qwen-smart (${METHODS.qwen}; ${METHODS['qwen-smart']})`)
      // Named here on purpose: this does not switch image AI on for the agent.
      const provider = methods.length ? createProvider({ ...rt.config.value.ai, provider: 'ollama', model: '', baseUrl: undefined }, rt.secrets) : null
      await l.run(methods as Method[], provider)
      return say('Done.')
    }
    throw new UsageError('Use: bench fetch, or: bench run')
  } finally {
    await (gateway as Awaited<ReturnType<typeof connectRing>>)?.disconnect().catch(() => undefined)
  }
}

async function main(): Promise<void> {
  const [cmd = 'help', ...args] = process.argv.slice(2)
  if (cmd === 'help' || cmd === '--help') return say(HELP)
  const ring = loadConfig()
  if (cmd === 'run') {
    if (args.some((a) => !(COMPONENTS as readonly string[]).includes(a))) throw new UsageError('Use: run, run collector or run analytics')
    return runAgent(ring, args.length === COMPONENTS.length ? [] : (args as Component[]))
  }
  if (cmd === 'serve') return serve(ring)
  if (cmd === 'uninstall') {
    await uninstall()
    return say('The agent is stopped and will not start again. Its data is kept in case you reinstall it.')
  }
  const time = (s: string | undefined) => {
    if (!s) throw new UsageError('Give a start and an end time')
    return parseTimeInput(s, ring.timezone).toMillis()
  }

  const rt = await openRuntime(ring)
  try {
    switch (cmd) {
      case 'install': {
        if (process.platform !== 'darwin') throw new UsageError('install uses launchd, which only macOS has')
        const store = new ConfigStore(rt.paths.config)
        if (!existsSync(rt.paths.config)) await store.save(store.value)
        const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => k.startsWith('RING_MCP_') && v)) as Record<string, string>
        await install({ node: process.execPath, script: fileURLToPath(import.meta.url), heapMb: store.value.limits.heapMb, stderrLog: stderrLog(rt), env: { RING_MCP_LOG_LEVEL: 'warn', ...env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } })
        rt.db.audit('user', 'service.installed', LABEL)
        return say('The agent is running, and starts again at every login.\nOpen the dashboard with: npm run agent -- dashboard')
      }
      case 'status':
        return await status(ring, rt)
      case 'dashboard': {
        const url = `http://127.0.0.1:${rt.config.value.dashboard.port}/login?code=${encodeURIComponent(parts(ring, rt).auth.loginCode())}`
        await promisify(execFile)('/usr/bin/open', [url])
        return say('Opening the dashboard. The link works once and expires after two minutes.')
      }
      case 'report': {
        const type = args[0] as ReportType
        if (!['daily', 'weekly', 'monthly'].includes(type)) throw new UsageError('Use: report daily, weekly or monthly')
        return say(toMarkdown(parts(ring, rt).reporter.build(type)))
      }
      case 'test-notification': {
        const ok = await parts(ring, rt).notifier.send({ key: `test:${Date.now()}`, title: 'Ring agent test', body: 'Notifications are working.' })
        for (const r of rt.db.all<{ channel: string; status: string; reason: string | null }>('SELECT channel, status, reason FROM notifications ORDER BY id DESC LIMIT ?', rt.config.value.notifications.channels.length)) say(`${r.channel}: ${r.status}${r.reason ? ` (${r.reason})` : ''}`)
        if (!ok) process.exitCode = 1
        return
      }
      case 'send-daily-message': {
        const { enabled, to } = rt.config.value.notifications.daily
        if (!enabled || !to.length) throw new UsageError('The daily message is off. Set notifications.daily first.')
        rt.db.setState('daily_message_now', 1)
        return say(`The running agent will send it to ${to.length} ${to.length === 1 ? 'person' : 'people'} once last night's report is online.`)
      }
      case 'test-night-alert': {
        const { to, pushover } = rt.config.value.notifications.night
        const n = to.length + Number(pushover)
        if (!n) throw new UsageError('Nobody is on the night list. Set notifications.night.to or notifications.night.pushover first.')
        rt.db.setState('night_test', 1)
        return say(`The running agent will send a test to ${n} ${n === 1 ? 'person' : 'people'} shortly.`)
      }
      case 'allow':
        return await allow(rt, args[0])
      case 'revoke': {
        if (args[0] !== RECORDINGS_SCOPE && args[0] !== CLOUD_AI_SCOPE && args[0] !== BENCHMARK_SCOPE) throw new UsageError('Use: revoke recordings, benchmark or cloud-ai')
        // Withdrawing the permission also removes what was kept under it.
        if (args[0] === BENCHMARK_SCOPE) await fs.rm(rt.paths.bench, { recursive: true, force: true })
        if (args[0] === RECORDINGS_SCOPE) rt.db.revokeConsent(NIGHT_PICTURES_SCOPE)
        return say(rt.db.revokeConsent(args[0]) ? 'Permission withdrawn. It takes effect at once.' : 'That was not allowed in the first place.')
      }
      case 'secret': {
        const name = args[0] as AgentSecret
        if (!(AGENT_SECRETS as readonly string[]).includes(name)) throw new UsageError(`Choose one of: ${AGENT_SECRETS.join(', ')}`)
        const v = (await readHidden(`${name} (hidden, leave empty to delete): `)).trim()
        registerSecret(v)
        if (v) await rt.secrets.set(name, v)
        else await rt.secrets.delete(name)
        rt.db.audit('user', v ? 'secret.stored' : 'secret.deleted', name)
        return say(v ? 'Stored in the Keychain.' : 'Deleted.')
      }
      case 'share':
        return await share(rt, args[0], args[1])
      case 'config':
        return await configCommand(rt, args[0], args[1])
      case 'vision':
      case 'bench':
        return await lab(ring, rt, cmd, args)
      case 'backup': {
        const f = await rt.db.backupTo(rt.paths.backups, Math.max(1, rt.config.value.retention.backupsKept), DateTime.now().toFormat('yyyy-MM-dd-HHmm'))
        return say(`Backup written and checked: ${f}`)
      }
      case 'verify': {
        const check = rt.db.get<{ integrity_check: string }>('PRAGMA integrity_check')?.integrity_check
        const a = rt.db.verifyAudit()
        say(`Database: ${check}\nAudit log: ${a.ok ? 'intact' : `ALTERED at entry ${a.brokenAt}`} (${a.entries} entries)`)
        if (check !== 'ok' || !a.ok) process.exitCode = 1
        return
      }
      case 'export': {
        if (!args[2]) throw new UsageError('Use: export <from> <to> <folder>')
        return await exportData(ring, rt, time(args[0]), time(args[1]), path.resolve(args[2]))
      }
      case 'erase':
        return await erase(ring, rt, time(args[0]), time(args[1]), args[2])
      default:
        throw new UsageError(`Unknown command "${cmd}".\n\n${HELP}`)
    }
  } finally {
    rt.db.close()
  }
}

// Output piped into a program that stops reading, such as `head`, is not an error.
process.stdout.on('error', (e: NodeJS.ErrnoException) => process.exit(e.code === 'EPIPE' ? 0 : 1))

main().catch((e: unknown) => {
  if (process.argv[2] === 'run') logger.error(`Agent could not start: ${(e as Error).message}`)
  else process.stderr.write(`${(e as Error).message}\n`)
  process.exit(1)
})

