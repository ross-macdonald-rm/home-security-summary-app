import { execFile, spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Config } from '../config.js'
import { logger } from '../logger.js'

const execFileAsync = promisify(execFile)

/**
 * Secret storage abstraction. Implementations must never log secret values.
 */
export interface SecretStore {
  readonly description: string
  get(): Promise<string | null>
  set(value: string): Promise<void>
  delete(): Promise<void>
}

/** Ring refresh tokens are base64 / base64url strings. Anything else is rejected. */
const TOKEN_RE = /^[A-Za-z0-9+/=_.:-]{16,8192}$/

export function assertTokenShape(value: string): void {
  if (!TOKEN_RE.test(value)) {
    throw new Error('Refusing to store secret: unexpected characters or length')
  }
}

/**
 * macOS Keychain store using the system `security` tool.
 *
 * Writes go through `security -i` with the command on STDIN, so the secret never
 * appears in a process argument list (visible to other local users via `ps`).
 */
export class KeychainStore implements SecretStore {
  readonly description: string
  constructor(
    private readonly service: string,
    private readonly account: string,
    private readonly securityBin = '/usr/bin/security',
  ) {
    this.description = `macOS Keychain (service "${service}", account "${account}")`
    if (!/^[A-Za-z0-9._-]+$/.test(service) || !/^[A-Za-z0-9._-]+$/.test(account)) {
      throw new Error('Keychain service/account names may only contain letters, digits, ".", "_" and "-"')
    }
  }

  async get(): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(
        this.securityBin,
        ['find-generic-password', '-s', this.service, '-a', this.account, '-w'],
        { timeout: 10_000 },
      )
      const v = stdout.trim()
      return v.length ? v : null
    } catch (err) {
      const code = (err as { code?: number }).code
      if (code === 44) return null // errSecItemNotFound
      throw new Error(`Unable to read from macOS Keychain (exit ${String(code)})`, { cause: err })
    }
  }

  async set(value: string): Promise<void> {
    assertTokenShape(value)
    const cmd = `add-generic-password -U -s "${this.service}" -a "${this.account}" -l "${this.service} ${this.account}" -w "${value}"\n`
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.securityBin, ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] })
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('Timed out writing to macOS Keychain'))
      }, 10_000)
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString()))
      child.on('error', (e) => {
        clearTimeout(timer)
        reject(new Error(`Unable to run security tool: ${e.message}`))
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        // `security -i` exits 0 even if a command fails; failures are reported on stderr.
        if (code === 0 && !/error|fail/i.test(stderr)) resolve()
        else reject(new Error('Unable to write to macOS Keychain'))
      })
      child.stdin.end(cmd)
    })
  }

  async delete(): Promise<void> {
    try {
      await execFileAsync(this.securityBin, ['delete-generic-password', '-s', this.service, '-a', this.account], {
        timeout: 10_000,
      })
    } catch (err) {
      if ((err as { code?: number }).code === 44) return
      throw new Error('Unable to delete item from macOS Keychain', { cause: err })
    }
  }
}

/**
 * File-based store for non-macOS environments (Linux, Docker). The file is
 * created with mode 0600 inside a 0700 directory and written atomically.
 * Reading refuses group/world-readable files.
 */
export class FileStore implements SecretStore {
  readonly description: string
  constructor(
    private readonly filePath: string,
    private readonly readOnly = false,
  ) {
    this.description = `file ${filePath}${readOnly ? ' (read-only)' : ''}`
  }

  async get(): Promise<string | null> {
    let stat
    try {
      stat = await fs.stat(this.filePath)
    } catch {
      return null
    }
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0 && !this.readOnly) {
      throw new Error(`Token file ${this.filePath} is accessible by other users; run: chmod 600 "${this.filePath}"`)
    }
    const v = (await fs.readFile(this.filePath, 'utf8')).trim()
    return v.length ? v : null
  }

  async set(value: string): Promise<void> {
    if (this.readOnly) throw new Error('Token file is read-only')
    assertTokenShape(value)
    const dir = path.dirname(this.filePath)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(tmp, value, { mode: 0o600 })
    await fs.rename(tmp, this.filePath)
    await fs.chmod(this.filePath, 0o600)
  }

  async delete(): Promise<void> {
    if (this.readOnly) return
    await fs.rm(this.filePath, { force: true })
  }
}

/** In-memory store (tests only). */
export class MemoryStore implements SecretStore {
  readonly description = 'memory'
  constructor(private value: string | null = null) {}
  async get() {
    return this.value
  }
  async set(v: string) {
    assertTokenShape(v)
    this.value = v
  }
  async delete() {
    this.value = null
  }
}

export function createRefreshTokenStore(config: Config): SecretStore {
  if (config.tokenStore === 'keychain') {
    if (process.platform !== 'darwin') throw new Error('RING_MCP_TOKEN_STORE=keychain requires macOS')
    return new KeychainStore(config.keychainService, 'refresh-token')
  }
  return new FileStore(config.tokenFile)
}

export function createHttpTokenStore(config: Config): SecretStore {
  if (config.http.tokenFile) return new FileStore(config.http.tokenFile, true)
  if (config.tokenStore === 'keychain') return new KeychainStore(config.keychainService, 'http-bearer-token')
  return new FileStore(path.join(config.stateDir, 'http-bearer-token'))
}

/**
 * Load the refresh token: primary store first, then the optional read-only
 * bootstrap file (Docker secret). A bootstrap token is copied into the primary
 * store so rotated tokens survive restarts.
 */
export async function loadRefreshToken(config: Config, store: SecretStore): Promise<string | null> {
  const primary = await store.get()
  if (primary) return primary
  if (config.bootstrapTokenFile) {
    const boot = await new FileStore(config.bootstrapTokenFile, true).get()
    if (boot) {
      try {
        await store.set(boot)
        logger.info(`Bootstrap refresh token copied into ${store.description}`)
      } catch (e) {
        logger.warn(`Could not persist bootstrap token: ${(e as Error).message}`)
      }
      return boot
    }
  }
  return null
}
