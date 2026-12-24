import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import path from 'node:path'
import { redact } from '../logger.js'

type Level = 'info' | 'warn' | 'error'
const MAX_BYTES = 5 * 1024 * 1024
const KEEP = 3

/** One JSON object per line, redacted like all other output, rotated by size. */
export class AgentLog {
  constructor(private readonly file: string | null) {
    if (file) mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  }

  private write(level: Level, event: string, fields: Record<string, unknown>): void {
    if (!this.file) return
    try {
      if (existsSync(this.file) && statSync(this.file).size > MAX_BYTES) {
        for (let i = KEEP - 1; i >= 1; i--) if (existsSync(`${this.file}.${i}`)) renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`)
        renameSync(this.file, `${this.file}.1`)
      }
      const fresh = !existsSync(this.file)
      appendFileSync(this.file, `${redact(JSON.stringify({ time: new Date().toISOString(), level, event, ...fields }))}\n`, { mode: 0o600 })
      if (fresh) chmodSync(this.file, 0o600)
    } catch {
      /* a full disk must not take the agent down */
    }
  }
  info(event: string, fields: Record<string, unknown> = {}) {
    this.write('info', event, fields)
  }
  warn(event: string, fields: Record<string, unknown> = {}) {
    this.write('warn', event, fields)
  }
  error(event: string, fields: Record<string, unknown> = {}) {
    this.write('error', event, fields)
  }
}
