import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { DateTime } from 'luxon'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync } from 'node:fs'
import { loadConfig, type Config } from '../../src/config.js'
import { MockRingGateway, MOCK_JPEG, type MockOptions } from '../../src/ring/mock-gateway.js'
import { createContext, type ToolContext } from '../../src/tools/context.js'
import { createMcpServer } from '../../src/server.js'

/** Fixed clock: Sunday 20 Dec 2026 09:00 UTC (= 09:00 GMT in London). */
export const FIXED_NOW = '2026-12-20T09:00:00Z'

export function testConfig(env: Record<string, string> = {}): Config {
  const media = mkdtempSync(path.join(os.tmpdir(), 'ring-mcp-test-media-'))
  return loadConfig({ RING_MCP_MOCK: '1', RING_MCP_MEDIA_DIR: media, RING_MCP_STATE_DIR: media, RING_MCP_TOKEN_STORE: 'file', ...env })
}

export interface Harness {
  client: Client
  gateway: MockRingGateway
  ctx: ToolContext
  call: (name: string, args?: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ type: string; text?: string; data?: string; mimeType?: string }> }>
  json: (name: string, args?: Record<string, unknown>) => Promise<any>
  close: () => Promise<void>
}

export async function createHarness(opts: { env?: Record<string, string>; mock?: MockOptions; ctx?: Partial<ToolContext> } = {}): Promise<Harness> {
  const config = testConfig(opts.env)
  const gateway = new MockRingGateway({ now: () => new Date(FIXED_NOW), ...opts.mock })
  const ctx = createContext(gateway, config, {
    now: () => DateTime.fromISO(FIXED_NOW),
    resolveFfmpeg: async () => '/fake/ffmpeg',
    extractFrames: async (_f, _file, max) => Array.from({ length: Math.min(max, 3) }, (_, i) => ({ offsetSeconds: i * 2, jpeg: MOCK_JPEG })),
    ...opts.ctx,
  })
  const { server } = createMcpServer(ctx)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  const client = new Client({ name: 'test-client', version: '1.0.0' })
  await client.connect(b)
  const call = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as any
  const json = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await call(name, args)
    if (r.isError) throw new Error(`Tool error: ${r.content[0]?.text}`)
    return JSON.parse(r.content[0].text)
  }
  return { client, gateway, ctx, call, json, close: async () => { await client.close(); await server.close() } }
}
