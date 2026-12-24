import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import net, { BlockList } from 'node:net'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { HttpConfig } from '../config.js'
import { logger } from '../logger.js'

/**
 * Optional Streamable HTTP transport for remote MCP clients. Disabled unless
 * RING_MCP_TRANSPORT=http. Defence in depth:
 *  - TLS required (plain HTTP only on a loopback interface behind a TLS proxy, with explicit opt-in)
 *  - Bearer token (≥32 chars, stored in Keychain/secret file), constant-time comparison
 *  - Client IP allow-list (default: loopback only)
 *  - Host header allow-list and Origin rejection (DNS-rebinding / browser CSRF protection)
 *  - Request body size limit, per-IP auth-failure lockout, stateless sessions
 */

const MAX_BODY = 1024 * 1024
const MIN_TOKEN_LEN = 32

export function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host)
}

export function buildIpAllowList(entries: string[]): BlockList {
  const list = new BlockList()
  const all = entries.length ? entries : ['127.0.0.1', '::1']
  for (const raw of all) {
    const e = raw.trim()
    const [addr, prefix] = e.split('/')
    if (!addr) continue
    const type = net.isIPv6(addr) ? 'ipv6' : 'ipv4'
    if (!net.isIP(addr)) throw new Error(`Invalid IP in RING_MCP_HTTP_ALLOWED_IPS: ${e}`)
    if (prefix !== undefined) list.addSubnet(addr, Number(prefix), type)
    else list.addAddress(addr, type)
  }
  return list
}

export function ipAllowed(list: BlockList, remote: string | undefined): boolean {
  if (!remote) return false
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(remote)
  if (mapped?.[1]) return list.check(mapped[1], 'ipv4')
  return list.check(remote, net.isIPv6(remote) ? 'ipv6' : 'ipv4')
}

function digest(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest()
}

export function tokenMatches(expected: string, header: string | undefined): boolean {
  if (!header) return false
  const m = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!m?.[1]) return false
  return timingSafeEqual(digest(m[1]), digest(expected))
}

class AuthThrottle {
  private failures = new Map<string, { count: number; until: number }>()
  constructor(
    private readonly max = 10,
    private readonly windowMs = 15 * 60_000,
  ) {}
  blocked(ip: string): boolean {
    const f = this.failures.get(ip)
    if (!f) return false
    if (Date.now() > f.until) {
      this.failures.delete(ip)
      return false
    }
    return f.count >= this.max
  }
  fail(ip: string) {
    const f = this.failures.get(ip)
    if (!f || Date.now() > f.until) this.failures.set(ip, { count: 1, until: Date.now() + this.windowMs })
    else f.count++
  }
  succeed(ip: string) {
    this.failures.delete(ip)
  }
}

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json', ...extra })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY) throw Object.assign(new Error('Payload too large'), { status: 413 })
    chunks.push(chunk as Buffer)
  }
  if (!size) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('Invalid JSON'), { status: 400 })
  }
}

export interface HttpServerOptions {
  config: HttpConfig
  bearerToken: string
  /** Creates a fresh McpServer per request (stateless mode). */
  serverFactory: () => McpServer
}

export function validateHttpConfig(c: HttpConfig, bearerToken: string | null): void {
  if (!bearerToken || bearerToken.length < MIN_TOKEN_LEN) {
    throw new Error('HTTP transport requires a bearer token of at least 32 characters. Run `npm run http-token` to generate one.')
  }
  const tls = Boolean(c.tlsCert && c.tlsKey)
  if (!tls) {
    if (!isLoopback(c.host)) {
      throw new Error('Refusing to serve plain HTTP on a non-loopback interface. Set RING_MCP_HTTP_TLS_CERT and RING_MCP_HTTP_TLS_KEY.')
    }
    if (!c.allowInsecureLoopback) {
      throw new Error('HTTP transport requires TLS. Set RING_MCP_HTTP_TLS_CERT/KEY, or set RING_MCP_HTTP_ALLOW_INSECURE_LOOPBACK=true when a TLS-terminating proxy (e.g. Tailscale Serve, Caddy) forwards to 127.0.0.1.')
    }
  }
  if ((c.host === '0.0.0.0' || c.host === '::') && !c.allowedIps.length) {
    throw new Error('Binding to all interfaces requires an explicit RING_MCP_HTTP_ALLOWED_IPS allow-list.')
  }
}

export function createHttpHandler(opts: HttpServerOptions) {
  const { config, bearerToken, serverFactory } = opts
  const ipList = buildIpAllowList(config.allowedIps)
  const throttle = new AuthThrottle()
  // DNS-rebinding protection compares the hostname only (the port is irrelevant to the attack).
  const allowedHosts = new Set([...config.allowedHosts, 'localhost', '127.0.0.1', '[::1]'].map((h) => h.toLowerCase().replace(/:\d+$/, '')))
  const allowedOrigins = new Set(config.allowedOrigins.map((o) => o.toLowerCase()))

  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('cache-control', 'no-store')
    res.setHeader('referrer-policy', 'no-referrer')
    if (config.tlsCert) res.setHeader('strict-transport-security', 'max-age=31536000')

    const ip = req.socket.remoteAddress ?? ''
    const url = new URL(req.url ?? '/', 'http://placeholder')

    if (!ipAllowed(ipList, ip)) {
      logger.warn(`HTTP: rejected client ${ip} (not in allow-list)`)
      return send(res, 403, { error: 'forbidden' })
    }
    const host = (req.headers.host ?? '').toLowerCase()
    if (!allowedHosts.has(host.replace(/:\d+$/, ''))) {
      logger.warn(`HTTP: rejected Host header "${host}"`)
      return send(res, 403, { error: 'forbidden' })
    }
    const origin = req.headers.origin?.toLowerCase()
    if (origin && !allowedOrigins.has(origin)) {
      logger.warn(`HTTP: rejected Origin "${origin}"`)
      return send(res, 403, { error: 'forbidden' })
    }

    if (url.pathname === '/healthz' && req.method === 'GET') return send(res, 200, { ok: true })
    if (url.pathname !== '/mcp') return send(res, 404, { error: 'not_found' })

    if (throttle.blocked(ip)) return send(res, 429, { error: 'too_many_auth_failures' })
    if (!tokenMatches(bearerToken, req.headers.authorization)) {
      throttle.fail(ip)
      logger.warn(`HTTP: authentication failure from ${ip}`)
      return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer realm="ring-mcp"' })
    }
    throttle.succeed(ip)

    if (req.method !== 'POST') {
      // Stateless mode: no server-initiated SSE stream or session deletion.
      return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }, { allow: 'POST' })
    }

    let body: unknown
    try {
      body = await readJson(req)
    } catch (e) {
      const status = (e as { status?: number }).status ?? 400
      return send(res, status, { jsonrpc: '2.0', error: { code: -32700, message: (e as Error).message }, id: null })
    }

    const server = serverFactory()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch (e) {
      logger.error(`HTTP: request failed: ${(e as Error).message}`)
      send(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null })
    }
  }
}

export async function startHttpServer(opts: HttpServerOptions): Promise<http.Server | https.Server> {
  validateHttpConfig(opts.config, opts.bearerToken)
  const handler = createHttpHandler(opts)
  const { config } = opts
  const server =
    config.tlsCert && config.tlsKey
      ? https.createServer({ cert: readFileSync(config.tlsCert), key: readFileSync(config.tlsKey), minVersion: 'TLSv1.2' }, (req, res) => void handler(req, res))
      : http.createServer((req, res) => void handler(req, res))
  server.requestTimeout = 180_000
  server.headersTimeout = 15_000
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.host, () => resolve())
  })
  logger.info(`HTTP transport listening on ${config.tlsCert ? 'https' : 'http'}://${config.host}:${config.port}/mcp`)
  return server
}
