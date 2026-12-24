/**
 * Read-only end-to-end validation against a real Ring account.
 * Exercises every tool through a real MCP client ↔ server connection (in-memory transport)
 * using the stored refresh token. Never prints tokens.
 *
 *   npm run smoke                       metadata-only checks (no images, no live view)
 *   npm run smoke -- --snapshots        also fetch one snapshot per camera
 *   npm run smoke -- --recording        also download the latest recording (needs Ring Protect)
 *   npm run smoke -- --live "Front Step"  also record a 4s live clip from that camera
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { hijackConsole } from '../src/logger.js'
import { loadConfig } from '../src/config.js'
import { createRefreshTokenStore, loadRefreshToken } from '../src/auth/token-store.js'
import { RealRingGateway } from '../src/ring/real-gateway.js'
import { createContext } from '../src/tools/context.js'
import { createMcpServer } from '../src/server.js'

const out = (s: string) => process.stdout.write(s + '\n')
hijackConsole()

const args = process.argv.slice(2)
const config = loadConfig()
const store = createRefreshTokenStore(config)
const token = await loadRefreshToken(config, store)
if (!token) {
  out('No refresh token stored. Run `npm run auth` first.')
  process.exit(1)
}
const gateway = await RealRingGateway.create(config, store, token)
const ctx = createContext(gateway, config)
const { server } = createMcpServer(ctx)
const [a, b] = InMemoryTransport.createLinkedPair()
await server.connect(a)
const client = new Client({ name: 'ring-mcp-smoke', version: '1.0.0' })
await client.connect(b)

let failures = 0
async function run(tool: string, input: Record<string, unknown> = {}) {
  const t0 = Date.now()
  const res = (await client.callTool({ name: tool, arguments: input })) as { isError?: boolean; content: Array<{ type: string; text?: string }> }
  const ms = Date.now() - t0
  const images = res.content.filter((c) => c.type === 'image').length
  const text = res.content.find((c) => c.type === 'text')?.text ?? ''
  if (res.isError) {
    failures++
    out(`✗ ${tool} (${ms}ms): ${text}`)
    return null
  }
  out(`✓ ${tool} (${ms}ms)${images ? ` — ${images} image(s)` : ''}`)
  try {
    return JSON.parse(text) as Record<string, any>
  } catch {
    return null
  }
}

const locs = await run('list_locations')
if (locs) out(`   ${locs.count} location(s): ${locs.locations.map((l: { name: string }) => l.name).join(', ')}`)
const cams = await run('list_cameras')
if (cams) for (const c of cams.cameras) out(`   • ${c.name} [${c.type}, ${c.model}] @ ${c.location}`)
const status = await run('get_camera_status')
if (status) for (const s of status.statuses) out(`   • ${s.camera}: ${s.online ? 'online' : 'OFFLINE'}, health=${s.health}${s.battery ? `, battery=${s.battery.percent ?? '?'}%` : ''}, signal=${s.signal.category ?? '?'}`)
const recent = await run('get_recent_events', { since: '24h', limit: 5 })
if (recent) out(`   ${recent.count} event(s) in last 24h (showing ≤5)${recent.events[0] ? `; latest: ${recent.events[0].type} on ${recent.events[0].camera} at ${recent.events[0].timeLocal}` : ''}`)
await run('get_motion_events', { since: '1h' })
await run('get_event_history', { start: 'yesterday', end: 'now', limit: 20 })
const summary = await run('get_security_summary', { since: '24h', timeline_limit: 5 })
if (summary) out(`   ${summary.activity.totalEvents} events; offline: [${summary.cameras.offline.join(', ')}]; low battery: ${summary.cameras.lowBattery.length}`)
const firstCam = cams?.cameras?.[0]?.name as string | undefined
if (firstCam) await run('get_camera_settings', { camera: firstCam })

if (args.includes('--snapshots')) await run('get_all_camera_snapshots')
if (args.includes('--recording') && firstCam) await run('get_event_recording', { camera: firstCam, frames: 2 })
const liveIdx = args.indexOf('--live')
if (liveIdx >= 0 && args[liveIdx + 1]) await run('get_live_view', { camera: args[liveIdx + 1], duration_seconds: 4, frames: 2 })

await client.close()
await gateway.disconnect()
out(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.')
process.exit(failures ? 1 : 0)
