import { mkdtempSync, statSync, writeFileSync, chmodSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { assertTokenShape, FileStore, KeychainStore, loadRefreshToken, MemoryStore } from '../../src/auth/token-store.js'
import { loadConfig } from '../../src/config.js'

const TOKEN = 'eyJydCI6ImFiYyIsImhpZCI6IjEyMyJ9' + 'A'.repeat(20)
const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'ring-mcp-ts-'))

describe('assertTokenShape', () => {
  it('rejects characters that could inject into the security(1) command line', () => {
    for (const bad of ['abc"; rm -rf ~', 'line\nbreak' + 'x'.repeat(20), "quote'" + 'x'.repeat(20), 'short']) {
      expect(() => assertTokenShape(bad)).toThrow()
    }
    expect(() => assertTokenShape(TOKEN)).not.toThrow()
  })
})

describe('FileStore', () => {
  it('writes atomically with 0600 inside a 0700 dir', async () => {
    const dir = path.join(tmp(), 'nested')
    const f = path.join(dir, 'refresh-token')
    const s = new FileStore(f)
    await s.set(TOKEN)
    expect(statSync(f).mode & 0o777).toBe(0o600)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(await s.get()).toBe(TOKEN)
    await s.delete()
    expect(await s.get()).toBeNull()
  })
  it('refuses group/world-readable token files', async () => {
    const f = path.join(tmp(), 't')
    writeFileSync(f, TOKEN)
    chmodSync(f, 0o644)
    await expect(new FileStore(f).get()).rejects.toThrow(/chmod 600/)
  })
  it('read-only stores cannot be written', async () => {
    await expect(new FileStore(path.join(tmp(), 'x'), true).set(TOKEN)).rejects.toThrow(/read-only/)
  })
})

describe('loadRefreshToken', () => {
  it('copies a bootstrap (Docker secret) token into the primary store', async () => {
    const d = tmp()
    const boot = path.join(d, 'boot')
    writeFileSync(boot, TOKEN + '\n')
    const config = loadConfig({ RING_MCP_TOKEN_STORE: 'file', RING_MCP_STATE_DIR: d, RING_REFRESH_TOKEN_FILE: boot })
    const store = new MemoryStore()
    expect(await loadRefreshToken(config, store)).toBe(TOKEN)
    expect(await store.get()).toBe(TOKEN)
  })
})

describe.runIf(process.platform === 'darwin' && process.env.RING_MCP_TEST_KEYCHAIN === '1')('KeychainStore (real macOS Keychain)', () => {
  it('round-trips without exposing the secret on argv', async () => {
    const s = new KeychainStore('ring-mcp-test', 'selftest')
    await s.set(TOKEN)
    expect(await s.get()).toBe(TOKEN)
    await s.set(TOKEN + 'B') // update in place (-U)
    expect(await s.get()).toBe(TOKEN + 'B')
    await s.delete()
    expect(await s.get()).toBeNull()
  })
})

describe('KeychainStore input validation', () => {
  it('rejects unsafe service names', () => {
    expect(() => new KeychainStore('bad"name', 'x')).toThrow()
  })
})
