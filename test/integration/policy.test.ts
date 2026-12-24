import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, it } from 'vitest'
import { authorizeControlAction, FORBIDDEN_OPERATIONS, PolicyError } from '../../src/security/policy.js'

async function pair(elicit?: (approve: boolean) => boolean, approve = true) {
  const server = new McpServer({ name: 't', version: '1' })
  const client = new Client({ name: 'c', version: '1' }, { capabilities: elicit ? { elicitation: { form: {} } } : {} })
  if (elicit) {
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'accept', content: { approve: elicit(approve) } }))
  }
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  return { server, client }
}

const ALLOW = { RING_MCP_ALLOW_CONTROL: 'true' }

describe('control-action policy', () => {
  it('forbidden operations are always refused, even with control enabled and approval', async () => {
    const { server } = await pair((x) => x)
    for (const op of FORBIDDEN_OPERATIONS) {
      await expect(authorizeControlAction(server, op, op, ALLOW)).rejects.toThrow(/permanently disabled/)
    }
  })
  it('unknown operations are denied by default', async () => {
    const { server } = await pair((x) => x)
    await expect(authorizeControlAction(server, 'open_garage', 'x', ALLOW)).rejects.toThrow(/denied by default/)
  })
  it('requires the operator opt-in', async () => {
    const { server } = await pair((x) => x)
    await expect(authorizeControlAction(server, 'set_light', 'Turn on light', {})).rejects.toThrow(/read-only/)
  })
  it('requires a client that can ask the human', async () => {
    const { server } = await pair()
    await expect(authorizeControlAction(server, 'set_light', 'Turn on light', ALLOW)).rejects.toThrow(/elicitation/)
  })
  it('denies when the human declines', async () => {
    const { server } = await pair((x) => x, false)
    await expect(authorizeControlAction(server, 'set_siren', 'Sound siren', ALLOW)).rejects.toBeInstanceOf(PolicyError)
  })
  it('allows only when the human explicitly approves', async () => {
    const { server } = await pair((x) => x, true)
    await expect(authorizeControlAction(server, 'set_light', 'Turn on Carport light', ALLOW)).resolves.toBeUndefined()
  })
})
