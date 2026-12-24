import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { describe, expect, it } from 'vitest'

const entry = path.resolve('dist/src/index.js')

describe.runIf(existsSync(entry))('built server over real STDIO (mock mode)', () => {
  it('starts, lists tools, answers a call, and keeps stdout clean', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: { ...process.env, RING_MCP_MOCK: '1', RING_MCP_LOG_LEVEL: 'debug', RING_MCP_MEDIA_DIR: path.join(os.tmpdir(), 'ring-mcp-stdio-test') } as Record<string, string>,
      stderr: 'pipe',
    })
    let stderr = ''
    transport.stderr?.on('data', (d) => (stderr += d.toString()))
    const client = new Client({ name: 'stdio-test', version: '1' })
    await client.connect(transport) // fails if anything non-JSON-RPC is written to stdout
    const { tools } = await client.listTools()
    expect(tools).toHaveLength(12)
    const res = (await client.callTool({ name: 'get_camera_status', arguments: { filter: 'offline' } })) as any
    expect(JSON.parse(res.content[0].text).statuses[0].camera).toBe('Garage')
    await client.close()
    expect(stderr).toMatch(/MOCK mode/)
  })

  it('without a token, tools explain how to sign in instead of crashing', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: { ...process.env, RING_MCP_TOKEN_STORE: 'file', RING_MCP_STATE_DIR: path.join(os.tmpdir(), `ring-mcp-empty-${process.pid}`), RING_MCP_LOG_LEVEL: 'silent' } as Record<string, string>,
      stderr: 'pipe',
    })
    const client = new Client({ name: 'stdio-test', version: '1' })
    await client.connect(transport)
    const res = (await client.callTool({ name: 'list_cameras', arguments: {} })) as any
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toMatch(/npm run auth/)
    await client.close()
  })
})
