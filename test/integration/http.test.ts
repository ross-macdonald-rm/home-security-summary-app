import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHttpHandler, ipAllowed, buildIpAllowList, tokenMatches, validateHttpConfig, startHttpServer } from '../../src/transports/http.js'
import { createMcpServer } from '../../src/server.js'
import { createContext } from '../../src/tools/context.js'
import { MockRingGateway } from '../../src/ring/mock-gateway.js'
import { testConfig } from '../helpers/harness.js'

const TOKEN = 'x'.repeat(40)

describe('HTTP transport configuration guards', () => {
  const base = testConfig().http
  it('requires a strong bearer token', () => {
    expect(() => validateHttpConfig({ ...base, allowInsecureLoopback: true }, 'short')).toThrow(/32 characters/)
  })
  it('refuses plain HTTP on non-loopback interfaces', () => {
    expect(() => validateHttpConfig({ ...base, host: '192.168.1.10', allowInsecureLoopback: true }, TOKEN)).toThrow(/non-loopback/)
  })
  it('requires TLS or an explicit loopback-proxy opt-in', () => {
    expect(() => validateHttpConfig(base, TOKEN)).toThrow(/requires TLS/)
    expect(() => validateHttpConfig({ ...base, allowInsecureLoopback: true }, TOKEN)).not.toThrow()
  })
  it('refuses 0.0.0.0 without an allow-list', () => {
    expect(() => validateHttpConfig({ ...base, host: '0.0.0.0', tlsCert: 'c', tlsKey: 'k' }, TOKEN)).toThrow(/allow-list/)
  })
  it('token comparison and IP allow-list', () => {
    expect(tokenMatches(TOKEN, `Bearer ${TOKEN}`)).toBe(true)
    expect(tokenMatches(TOKEN, `Bearer ${TOKEN}x`)).toBe(false)
    expect(tokenMatches(TOKEN, undefined)).toBe(false)
    const def = buildIpAllowList([])
    expect(ipAllowed(def, '127.0.0.1')).toBe(true)
    expect(ipAllowed(def, '::ffff:127.0.0.1')).toBe(true)
    expect(ipAllowed(def, '10.0.0.5')).toBe(false)
    const tail = buildIpAllowList(['100.64.0.0/10'])
    expect(ipAllowed(tail, '100.101.102.103')).toBe(true)
    expect(ipAllowed(tail, '8.8.8.8')).toBe(false)
  })
})

describe('HTTP transport end-to-end (loopback)', () => {
  let server: Server
  let base: string
  let port: number
  beforeAll(async () => {
    const config = testConfig({ RING_MCP_HTTP_ALLOW_INSECURE_LOOPBACK: 'true' })
    const ctx = createContext(new MockRingGateway(), config)
    server = (await startHttpServer({ config: { ...config.http, port: 0 }, bearerToken: TOKEN, serverFactory: () => createMcpServer(ctx).server })) as Server
    port = (server.address() as AddressInfo).port
    base = `http://127.0.0.1:${port}`
  })
  afterAll(() => new Promise<void>((r) => server.close(() => r())))

  const rpc = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify(body),
    })
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }

  it('rejects missing and wrong tokens', async () => {
    expect((await rpc(init)).status).toBe(401)
    expect((await rpc(init, { authorization: 'Bearer nope' })).status).toBe(401)
  })
  it('rejects browser origins (DNS rebinding / CSRF)', async () => {
    expect((await rpc(init, { authorization: `Bearer ${TOKEN}`, origin: 'https://evil.example' })).status).toBe(403)
  })
  it('serves MCP with a valid token', async () => {
    const r = await rpc(init, { authorization: `Bearer ${TOKEN}` })
    expect(r.status).toBe(200)
    const body = (await r.json()) as any
    expect(body.result.serverInfo.name).toBe('ring-mcp')
    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { authorization: `Bearer ${TOKEN}`, 'mcp-protocol-version': '2025-06-18' })
    const tools = ((await list.json()) as any).result.tools
    expect(tools).toHaveLength(12)
  })
  it('only GET /healthz is unauthenticated, and leaks nothing', async () => {
    const r = await fetch(`${base}/healthz`)
    expect(await r.json()).toEqual({ ok: true })
    expect((await fetch(`${base}/other`)).status).toBe(404)
  })
  it('exports a handler factory for embedding', () => {
    expect(typeof createHttpHandler).toBe('function')
  })
})

describe('HTTP Host header validation', () => {
  it('rejects unexpected Host headers (DNS rebinding)', async () => {
    const config = testConfig({ RING_MCP_HTTP_ALLOW_INSECURE_LOOPBACK: 'true' })
    const handler = createHttpHandler({ config: config.http, bearerToken: TOKEN, serverFactory: () => createMcpServer(createContext(new MockRingGateway(), config)).server })
    let status = 0
    const res: any = { setHeader() {}, writeHead(s: number) { status = s }, end() {}, headersSent: false }
    await handler({ socket: { remoteAddress: '127.0.0.1' }, url: '/mcp', headers: { host: 'attacker.example:8443' }, method: 'POST' } as any, res)
    expect(status).toBe(403)
  })
})
