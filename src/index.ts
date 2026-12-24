#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { hijackConsole, logger } from './logger.js'

// Must run before anything else can write to stdout (the STDIO protocol channel).
hijackConsole()

const { loadConfig } = await import('./config.js')
const { createRefreshTokenStore, createHttpTokenStore, loadRefreshToken } = await import('./auth/token-store.js')
const { createContext } = await import('./tools/context.js')
const { createMcpServer } = await import('./server.js')
const { RingAuthError } = await import('./ring/gateway.js')
type RingGateway = import('./ring/gateway.js').RingGateway

/** Gateway used when no refresh token is stored: every tool explains how to sign in. */
function unauthenticatedGateway(): RingGateway {
  const fail = async (): Promise<never> => {
    throw new RingAuthError('Ring account not connected. Run `npm run auth` in a terminal (in the ring-mcp folder) to sign in with your Ring e-mail, password and 2FA code, then restart the MCP client.')
  }
  return {
    listLocations: fail,
    listCameras: fail,
    getCameraStatus: fail,
    getSnapshot: fail,
    getEvents: fail,
    downloadRecording: fail,
    recordLiveClip: fail,
    getCameraSettings: fail,
    disconnect: async () => undefined,
  }
}

async function main() {
  const config = loadConfig()
  let gateway: RingGateway

  if (config.mock) {
    const { MockRingGateway } = await import('./ring/mock-gateway.js')
    gateway = new MockRingGateway()
    logger.warn('Running in MOCK mode: responses are fixtures, not real cameras.')
  } else {
    const store = createRefreshTokenStore(config)
    const token = await loadRefreshToken(config, store)
    if (!token) {
      logger.warn(`No Ring refresh token found in ${store.description}. Run \`npm run auth\`.`)
      gateway = unauthenticatedGateway()
    } else {
      const { RealRingGateway } = await import('./ring/real-gateway.js')
      gateway = await RealRingGateway.create(config, store, token)
    }
  }

  const ctx = createContext(gateway, config)
  void ctx.media.purgeExpired()

  let closeTransport: () => Promise<void>
  if (config.transport === 'http') {
    const { startHttpServer } = await import('./transports/http.js')
    const bearer = await createHttpTokenStore(config).get()
    const srv = await startHttpServer({ config: config.http, bearerToken: bearer ?? '', serverFactory: () => createMcpServer(ctx).server })
    closeTransport = () => new Promise((r) => srv.close(() => r()))
  } else {
    const { server, tools } = createMcpServer(ctx)
    const transport = new StdioServerTransport()
    await server.connect(transport)
    logger.info(`ring-mcp ready on STDIO (${tools.length} read-only tools, timezone ${config.timezone})`)
    closeTransport = () => server.close()
  }

  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info(`Shutting down (${signal})`)
    await Promise.race([
      (async () => {
        await closeTransport().catch(() => undefined)
        await gateway.disconnect().catch(() => undefined)
      })(),
      new Promise((r) => setTimeout(r, 5000).unref()),
    ])
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.stdin.on('close', () => {
    if (config.transport === 'stdio') void shutdown('stdin closed')
  })
}

process.on('unhandledRejection', (e) => logger.error('Unhandled rejection:', e instanceof Error ? e.message : String(e)))

main().catch((e: unknown) => {
  logger.error(`Fatal: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
