import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { assetsDir, FILES, HEADERS, HttpError, TYPES } from '../agent/web.js'

/**
 * The online copy: it stores the reports that the Mac sends and shows them to people who have the
 * private link. It has no Ring sign-in and cannot reach the cameras or the Mac.
 */

const DAY_MS = 86_400_000
const SESSION_DAYS = 365
const COOKIE = '__Host-summary'
const DATE = String.raw`\d{4}-\d{2}-\d{2}`
const MAX_REPORT = 2 * 1024 * 1024
const MAX_IMAGE = 5 * 1024 * 1024

export interface OnlineOptions {
  dir: string
  /** Opens the page. It is in the shared link, after the #, so it never appears in server logs. */
  viewKey: string
  /** Lets the Mac send reports. Never shared. */
  syncKey: string
  imageDays?: number
  reportDays?: number
  now?: () => number
}
interface Picture { images: Array<{ id: string }> }
interface Stored {
  date: string
  title: string
  events: Array<{ unusual: boolean }>
  pictures: Picture[]
  /** Missing from reports sent before this section existed */
  check?: Picture[]
  comparison: { total: { count: number; verdict: string } }
  /** Missing from reports sent before it existed, which is not the same as complete */
  timeline?: { incomplete?: unknown[] }
}

const shown = (r: Stored) => [...(r.check ?? []), ...r.pictures].flatMap((p) => p.images.map((i) => i.id))
const digest = (s: string) => createHash('sha256').update(s).digest()
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b))

async function read(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const parts: Buffer[] = []
  let size = 0
  for await (const c of req as AsyncIterable<Buffer>) {
    if ((size += c.length) > limit) throw new HttpError(413, 'Too large')
    parts.push(c)
  }
  return Buffer.concat(parts)
}

export function createOnline(o: OnlineOptions): http.Server {
  if (o.viewKey.length < 32 || o.syncKey.length < 32 || o.viewKey === o.syncKey) throw new Error('VIEW_KEY and SYNC_KEY must be different and at least 32 characters long')
  const now = o.now ?? Date.now
  const assets = assetsDir()
  const folder = (date: string) => path.join(o.dir, date)
  const sign = (exp: string) => createHmac('sha256', digest(`session:${o.viewKey}`)).update(exp).digest('base64url')

  const dates = async () => (await fs.readdir(o.dir).catch(() => [])).filter((d) => new RegExp(`^${DATE}$`).test(d)).sort().reverse()
  const load = async (date: string): Promise<Stored | null> => {
    const text = await fs.readFile(path.join(folder(date), 'report.json'), 'utf8').catch(() => null)
    return text ? (JSON.parse(text) as Stored) : null
  }
  const write = async (file: string, data: string | Buffer) => {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    await fs.writeFile(`${file}.part`, data, { mode: 0o600 })
    await fs.rename(`${file}.part`, file)
  }

  /** Runs before anything is read, so expired pictures are never shown even if the Mac has stopped sending. */
  let pruned = 0
  async function prune(): Promise<void> {
    if (now() - pruned < DAY_MS / 24 && now() >= pruned) return
    const before = (days: number) => new Date(now() - days * DAY_MS).toISOString().slice(0, 10)
    for (const d of await dates()) {
      if (d < before(o.reportDays ?? 90)) await fs.rm(folder(d), { recursive: true, force: true })
      else if (d < before(o.imageDays ?? 7)) for (const f of await fs.readdir(folder(d))) if (f.endsWith('.jpg')) await fs.rm(path.join(folder(d), f), { force: true })
    }
    pruned = now()
  }

  const signedIn = (req: http.IncomingMessage): boolean => {
    const v = req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1)
    const [exp, mac] = v?.split('.') ?? []
    return Boolean(exp && mac && /^\d+$/.test(exp) && same(mac, sign(exp)) && Number(exp) > now())
  }

  async function sync(req: http.IncomingMessage, send: (body: unknown) => void, pathname: string): Promise<void> {
    if (!same(req.headers.authorization ?? '', `Bearer ${o.syncKey}`)) throw new HttpError(401, 'Not allowed')
    if (pathname === '/sync' && req.method === 'DELETE') {
      for (const d of await dates()) await fs.rm(folder(d), { recursive: true, force: true })
      return send({ ok: true })
    }
    const m = new RegExp(`^/sync/(${DATE})(?:/([0-9a-f]{64}))?$`).exec(pathname)
    if (!m || req.method !== 'PUT') throw new HttpError(404, 'Not found')
    const [, date, image] = m as unknown as [string, string, string | undefined]
    if (image) {
      const jpeg = await read(req, MAX_IMAGE)
      if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || createHash('sha256').update(jpeg).digest('hex') !== image) throw new HttpError(400, 'Not the expected picture')
      const report = await load(date)
      if (!report || !shown(report).includes(`${date}/${image}`)) throw new HttpError(409, 'No report uses this picture')
      await write(path.join(folder(date), `${image}.jpg`), jpeg)
      return send({ ok: true })
    }
    let report: Stored
    try {
      report = JSON.parse((await read(req, MAX_REPORT)).toString('utf8')) as Stored
    } catch (e) {
      if (e instanceof HttpError) throw e
      throw new HttpError(400, 'Not a report')
    }
    if (report?.date !== date || !Array.isArray(report.events) || !Array.isArray(report.pictures) || !Array.isArray(report.check ?? []) || !report.comparison?.total) throw new HttpError(400, 'Not a report')
    await write(path.join(folder(date), 'report.json'), JSON.stringify(report))
    // Pictures that the report no longer uses were deleted on the Mac, so they go here too.
    const ids = new Set(shown(report))
    const have = new Set((await fs.readdir(folder(date))).filter((f) => f.endsWith('.jpg')).map((f) => `${date}/${f.slice(0, -4)}`))
    for (const id of have) if (!ids.has(id)) await fs.rm(path.join(o.dir, `${id}.jpg`), { force: true })
    send({ missing: [...ids].filter((id) => !have.has(id)) })
  }

  async function night(date: string | null): Promise<unknown> {
    const all = await dates()
    const reports = (await Promise.all(all.map(load))).filter((r) => r !== null)
    const report = date ? reports.find((r) => r.date === date) : reports[0]
    if (!report) throw new HttpError(404, date ? 'There is no report for this night' : 'No report has arrived yet')
    const have = new Set((await fs.readdir(folder(report.date))).map((f) => `${report.date}/${f.replace(/\.jpg$/, '')}`))
    const stored = (list: Picture[]) => list.map((p) => ({ ...p, images: p.images.filter((i) => have.has(i.id)) }))
    return {
      ...report,
      pictures: stored(report.pictures).filter((p) => p.images.length),
      ...(report.check ? { check: stored(report.check) } : {}),
      latest: report === reports[0],
      history: reports.map((r) => ({ date: r.date, title: r.title, count: r.comparison.total.count, verdict: r.comparison.total.verdict, unusual: r.events.filter((e) => e.unusual).length, ...(Array.isArray(r.timeline?.incomplete) ? { incomplete: r.timeline.incomplete.length > 0 } : {}) })),
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://online')
    const headers = { ...HEADERS, 'x-robots-tag': 'noindex, nofollow', 'strict-transport-security': 'max-age=31536000' }
    const json = (body: unknown, extra = {}) => {
      res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8', ...extra })
      res.end(JSON.stringify(body))
    }
    await prune()
    if (url.pathname === '/sync' || url.pathname.startsWith('/sync/')) return sync(req, json, url.pathname)
    if (url.pathname === '/open' && req.method === 'POST') {
      if (!same((await read(req, 1024)).toString('utf8'), o.viewKey)) throw new HttpError(403, 'This link no longer works. Ask for a new one.')
      const exp = String(now() + SESSION_DAYS * DAY_MS)
      return json({ ok: true }, { 'set-cookie': `${COOKIE}=${exp}.${sign(exp)}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86_400}` })
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed')
    const file = FILES[url.pathname]
    if (file) {
      res.writeHead(200, { ...headers, 'content-type': TYPES[file.split('.').pop() ?? ''] ?? 'application/octet-stream' })
      return void res.end(await fs.readFile(path.join(assets, file)))
    }
    if (url.pathname === '/robots.txt') {
      res.writeHead(200, { ...headers, 'content-type': 'text/plain' })
      return void res.end('User-agent: *\nDisallow: /\n')
    }
    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found')
    if (!signedIn(req)) throw new HttpError(401, 'This page is private. To see it, open the link that was shared with you.')
    if (url.pathname === '/api/night') return json(await night(url.searchParams.get('date')))
    const image = new RegExp(`^/api/image/(${DATE}/[0-9a-f]{64})$`).exec(url.pathname)?.[1]
    const jpeg = image && (await fs.readFile(path.join(o.dir, `${image}.jpg`)).catch(() => null))
    if (!jpeg) throw new HttpError(404, 'This picture has been deleted')
    res.writeHead(200, { ...headers, 'content-type': 'image/jpeg' })
    res.end(jpeg)
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      const known = e instanceof HttpError
      if (!known) process.stderr.write(`${(e as Error).message}\n`)
      if (res.headersSent) return void res.end()
      res.writeHead(known ? e.status : 500, { ...HEADERS, 'content-type': 'application/json; charset=utf-8', connection: 'close' })
      res.end(JSON.stringify({ error: known ? e.message : 'Internal error' }))
    })
  })
  server.requestTimeout = 60_000
  server.headersTimeout = 10_000
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { VIEW_KEY = '', SYNC_KEY = '', DATA_DIR = '/data', PORT = '8080' } = process.env
  const server = createOnline({ dir: DATA_DIR, viewKey: VIEW_KEY, syncKey: SYNC_KEY }).listen(Number(PORT), '0.0.0.0')
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { server.close(); server.closeAllConnections(); process.exit(0) })
}
