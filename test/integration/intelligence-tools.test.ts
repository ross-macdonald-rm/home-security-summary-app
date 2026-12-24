import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { agentPaths } from '../../src/agent/config.js'
import { openRuntime } from '../../src/agent/runtime.js'
import { loadConfig } from '../../src/config.js'
import { intelligenceTools, agentHasData } from '../../src/tools/intelligence.js'
import type { ToolContext } from '../../src/tools/context.js'
import { DateTime } from 'luxon'
import { tmp } from '../helpers/agent.js'

describe('agent data for Claude', () => {
  const config = loadConfig({ RING_MCP_MOCK: '1', RING_MCP_STATE_DIR: tmp(), RING_MCP_TOKEN_STORE: 'file' })
  const ctx = { config, now: () => DateTime.now() } as unknown as ToolContext

  it('keeps demo data apart from real data', () => {
    expect(path.basename(agentPaths({ stateDir: '/x', mock: true }).dir)).toBe('agent-mock')
    expect(path.basename(agentPaths({ stateDir: '/x', mock: false }).dir)).toBe('agent')
  })
  it('offers read-only answers with the caveats attached', async () => {
    expect(agentHasData(ctx)).toBe(false)
    const rt = await openRuntime(config)
    const ts = Date.now() - 60_000
    rt.db.upsertEvent({ id: '1', cameraId: 2, cameraName: 'Carport', locationId: 'h', kind: 'motion', ts, ringType: 'human', ringPerson: true, recordingStatus: 'ready', durationS: null, category: 'person', confidence: 0.8 })
    rt.db.setScore('1', { score: 70, learning: false, components: [{ key: 'rarity', label: 'Rarity', points: 25, max: 25, why: 'Never seen at this hour' }], adjustments: [] })
    rt.db.saveReport({ id: 'daily-x', type: 'daily', start: 0, end: 1, body: { title: 'T' } })
    rt.db.close()
    expect(agentHasData(ctx)).toBe(true)
    const call = async (name: string, args: object) => {
      const r = await intelligenceTools(ctx).find((t) => t.name === name)?.run({ limit: 20, ...args })
      return JSON.parse((r?.content[0] as { text: string }).text) as Record<string, unknown>
    }
    expect(await call('get_unusual_events', {})).toMatchObject({ count: 1, note: expect.stringMatching(/not the likelihood of a crime/) as string, events: [{ score: 70, reasons: ['Rarity +25: Never seen at this hour'] }] })
    expect(await call('get_intelligence_report', { type: 'daily' })).toMatchObject({ report: { title: 'T' } })
    expect(await call('get_activity_patterns', {})).toMatchObject({ count: 0 })
  })
})
