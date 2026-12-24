import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import path from 'node:path'
import { FileStore, KeychainStore, type SecretStore } from '../auth/token-store.js'
import type { Config } from '../config.js'

/**
 * Field-level encryption (AES-256-GCM) for sensitive content in the database: images,
 * descriptions, notes and reports. The key lives in the Keychain, so a copied database
 * or backup reveals only event times and camera names.
 */
export class FieldCipher {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error('Encryption key must be 32 bytes')
  }

  /** `context` binds the ciphertext to its row, so values cannot be swapped between rows. */
  seal(data: Buffer | string, context: string): Buffer {
    const iv = randomBytes(12)
    const c = createCipheriv('aes-256-gcm', this.key, iv)
    c.setAAD(Buffer.from(context))
    const body = Buffer.concat([c.update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data), c.final()])
    return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), body])
  }

  open(sealed: Uint8Array, context: string): Buffer {
    const b = Buffer.from(sealed)
    if (b[0] !== 1 || b.length < 29) throw new Error('Unrecognised encrypted value')
    const d = createDecipheriv('aes-256-gcm', this.key, b.subarray(1, 13))
    d.setAAD(Buffer.from(context))
    d.setAuthTag(b.subarray(13, 29))
    return Buffer.concat([d.update(b.subarray(29)), d.final()])
  }

  openText(sealed: Uint8Array | null | undefined, context: string): string | null {
    return sealed ? this.open(sealed, context).toString('utf8') : null
  }

  /** Independent key for another purpose (dashboard sessions). */
  derive(purpose: string): Buffer {
    return Buffer.from(hkdfSync('sha256', this.key, Buffer.alloc(0), purpose, 32))
  }
}

/** Named secrets of the agent, in the same kind of store as the Ring token. */
export const AGENT_SECRETS = ['email-password', 'telegram-bot-token', 'pushover-app-token', 'pushover-user-key', 'anthropic-api-key', 'openai-api-key'] as const
/** Made by the agent itself, so nobody types them */
export const ONLINE_KEYS = ['online-view-key', 'online-sync-key'] as const
export type AgentSecret = (typeof AGENT_SECRETS)[number] | (typeof ONLINE_KEYS)[number]

export class AgentSecrets {
  constructor(private readonly storeFor: (name: string) => SecretStore) {}

  static fromConfig(config: Config, secretsDir: string): AgentSecrets {
    return new AgentSecrets((name) =>
      config.tokenStore === 'keychain' ? new KeychainStore(`${config.keychainService}-agent`, name) : new FileStore(path.join(secretsDir, name)),
    )
  }

  /** Values are wrapped in base64 so that passwords with any characters can be stored. */
  async get(name: AgentSecret): Promise<string | null> {
    const raw = await this.storeFor(name).get()
    if (!raw) return null
    return (JSON.parse(Buffer.from(raw, 'base64').toString('utf8')) as { value: string }).value
  }

  set(name: AgentSecret, value: string): Promise<void> {
    return this.storeFor(name).set(Buffer.from(JSON.stringify({ value })).toString('base64'))
  }

  delete(name: AgentSecret): Promise<void> {
    return this.storeFor(name).delete()
  }

  /**
   * Load the database key, creating it only for a brand-new database: silently making a new
   * key for an existing one would orphan everything already encrypted.
   */
  async masterKey(opts: { create: boolean }): Promise<Buffer> {
    const store = this.storeFor('database-key')
    const existing = await store.get()
    if (existing) return Buffer.from(existing, 'base64')
    if (!opts.create) throw new Error(`The agent database exists but its encryption key is missing from ${store.description}`)
    const key = randomBytes(32)
    await store.set(key.toString('base64'))
    return key
  }
}
