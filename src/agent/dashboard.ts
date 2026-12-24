import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import type { ConfigStore } from './config.js'
import { DAY_MS, type AgentDb } from './db.js'
import type { Engine } from './engine.js'
import { nightSummary } from './night.js'
import { assetsDir, FILES, HEADERS, HttpError, TYPES } from './web.js'

const SESSION_DAYS = 30
const CODE_TTL_MS = 2 * 60_000
const COOKIE = 'ring_agent_session'

/** Signed, expiring values: a short-lived login code made by the CLI, and the session cookie it is exchanged for. */
export class DashboardAuth {
  private readonly used = new Map<string, number>()
  constructor(
    private readonly key: Buffer,
    private readonly now: () => number = Date.now,
  ) {}

  private sign(purpose: string, payload: string): string {
    return createHmac('sha256', this.key).update(`${purpose}:${payload}`).digest('base64url')
  }
  private issue(purpose: string, ttl: number): string {
    const payload = `${this.now() + ttl}.${randomBytes(12).toString('base64url')}`
    return `${payload}.${this.sign(purpose, payload)}`
  }
  private verify(purpose: string, value: string): boolean {
    const [exp, nonce, mac] = value.split('.')
    if (!exp || !nonce || !mac || !/^\d+$/.test(exp)) return false
    const want = Buffer.from(this.sign(purpose, `${exp}.${nonce}`))
    const got = Buffer.from(mac)
    return want.length === got.length && timingSafeEqual(want, got) && Number(exp) > this.now()
  }

  loginCode(): string {
    return this.issue('login', CODE_TTL_MS)
  }
  /** Exchange a login code for a session. Each code works once. */
  redeem(code: string): string | null {
    for (const [k, exp] of this.used) if (exp < this.now()) this.used.delete(k)
    if (!this.verify('login', code) || this.used.has(code)) return null
    this.used.set(code, this.now() + CODE_TTL_MS)
    return this.issue('session', SESSION_DAYS * DAY_MS)
  }
  session(cookieHeader: string | undefined): boolean {
    const v = cookieHeader?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1)
    return v ? this.verify('session', v) : false
  }
}

export interface DashboardDeps {
  db: AgentDb
  engine: Engine
  config: ConfigStore
  auth: DashboardAuth
  now?: () => number
}

export class Dashboard {
  private readonly now: () => number
  constructor(private readonly d: DashboardDeps) {
    this.now = d.now ?? Date.now
  }

  /** Listens on the loopback interface only. There is no setting to change that. */
  async listen(port: number): Promise<http.Server> {
    const dir = assetsDir()
    const server = http.createServer((req, res) => {
      this.handle(req, res, dir).catch((e: unknown) => {
        const status = e instanceof HttpError ? e.status : 500
        const message = e instanceof HttpError ? e.message : 'Internal error'
        if (!res.headersSent) this.json(res, { error: message }, status)
        else res.end()
      })
    })
    server.requestTimeout = 15_000
    server.headersTimeout = 10_000
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', resolve)
    })
    return server
  }

  private json(res: http.ServerResponse, body: unknown, status = 200): void {
    res.writeHead(status, { ...HEADERS, 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body))
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, dir: string): Promise<void> {
    // Checking Host defeats DNS rebinding: another website cannot reach this server under its own name.
    const host = req.headers.host ?? ''
    if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new HttpError(421, 'Unknown host')
    const url = new URL(req.url ?? '/', `http://${host}`)

    if (url.pathname === '/login' && req.method === 'GET') {
      const session = this.d.auth.redeem(url.searchParams.get('code') ?? '')
      if (!session) {
        res.writeHead(403, { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' })
        return void res.end('This sign-in link has expired or was already used.\n\nIn the project folder, run: npm run agent -- dashboard\n')
      }
      this.d.db.audit('dashboard', 'dashboard.login', '', this.now())
      res.writeHead(303, { ...HEADERS, location: '/', 'set-cookie': `${COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86_400}` })
      return void res.end()
    }

    const file = FILES[url.pathname]
    if (file && req.method === 'GET') {
      const type = TYPES[file.split('.').pop() ?? ''] ?? 'application/octet-stream'
      res.writeHead(200, { ...HEADERS, 'content-type': type })
      return void res.end(await fs.readFile(path.join(dir, file)))
    }

    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found')
    if (!this.d.auth.session(req.headers.cookie)) throw new HttpError(401, 'You are not signed in. In the project folder, run: npm run agent -- dashboard')
    // The page only reads. Settings are changed from the command line.
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed')
    const image = /^\/api\/image\/(\d+)$/.exec(url.pathname)
    if (image) {
      const jpeg = this.d.db.image(Number(image[1]))
      if (!jpeg) throw new HttpError(404, 'This image has been deleted')
      res.writeHead(200, { ...HEADERS, 'content-type': 'image/jpeg' })
      return void res.end(jpeg)
    }
    if (url.pathname !== '/api/night') throw new HttpError(404, 'Not found')
    const { db, engine, config } = this.d
    const night = nightSummary(db, engine, config.value, this.now())
    if (night.pictures.length) db.audit('dashboard', 'images.viewed', `night of ${night.title}`, this.now())
    this.json(res, night)
  }
}
