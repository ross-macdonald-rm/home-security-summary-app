import { existsSync } from 'node:fs'
import path from 'node:path'
import { createRefreshTokenStore, loadRefreshToken } from '../auth/token-store.js'
import type { Config } from '../config.js'
import type { RingGateway } from '../ring/gateway.js'
import { agentPaths, ConfigStore, type AgentPaths } from './config.js'
import { AgentSecrets, FieldCipher } from './crypto.js'
import { AgentDb } from './db.js'

export interface Runtime {
  paths: AgentPaths
  config: ConfigStore
  secrets: AgentSecrets
  cipher: FieldCipher
  db: AgentDb
}

/** Open the agent's settings, key and database. */
export async function openRuntime(ring: Config, opts: { readOnly?: boolean } = {}): Promise<Runtime> {
  const paths = agentPaths(ring)
  const exists = existsSync(paths.db)
  if (opts.readOnly && !exists) throw new Error('The agent has not run yet, so there is no data')
  const secrets = AgentSecrets.fromConfig(ring, path.join(paths.dir, 'secrets'))
  const cipher = new FieldCipher(await secrets.masterKey({ create: !exists }))
  return { paths, secrets, cipher, config: new ConfigStore(paths.config), db: new AgentDb(paths.db, cipher, opts) }
}

export async function connectRing(ring: Config): Promise<RingGateway | null> {
  if (ring.mock) {
    const { MockRingGateway } = await import('../ring/mock-gateway.js')
    return new MockRingGateway()
  }
  const store = createRefreshTokenStore(ring)
  const token = await loadRefreshToken(ring, store)
  if (!token) return null
  const { RealRingGateway } = await import('../ring/real-gateway.js')
  return RealRingGateway.create(ring, store, token)
}
