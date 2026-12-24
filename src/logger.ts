/**
 * Redacting logger.
 *
 * - Writes ONLY to stderr. stdout is reserved for the MCP STDIO protocol stream.
 * - Every message passes through `redact()` so tokens, auth headers, signed URLs,
 *   e-mail addresses and registered secrets never reach a log file.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent'

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 }

const registeredSecrets = new Set<string>()

/** Register a runtime secret (e.g. the current refresh token) so it is always masked. */
export function registerSecret(secret: string | undefined | null): void {
  if (secret && secret.length >= 8) registeredSecrets.add(secret)
}

export function unregisterSecret(secret: string | undefined | null): void {
  if (secret) registeredSecrets.delete(secret)
}

const PATTERNS: Array<[RegExp, string]> = [
  // Authorization / bearer headers
  [/(authorization\s*[:=]\s*)(bearer\s+)?[^\s,;"']+/gi, '$1[REDACTED]'],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]'],
  // OAuth-ish JSON fields
  [/("?(?:refresh_token|access_token|refreshToken|accessToken|id_token|password|2fa-code|token|secret)"?\s*[:=]\s*)"[^"]*"/gi, '$1"[REDACTED]"'],
  [/((?:refresh_token|access_token|refreshToken|password|token)=)[^&\s]+/gi, '$1[REDACTED]'],
  // Signed URL query strings (Ring recordings are served from signed CDN URLs)
  [/(https?:\/\/[^\s?"']+)\?[^\s"']*/gi, '$1?[REDACTED]'],
  // JWT-like strings
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]'],
  // E-mail addresses (Ring device data includes owner e-mail)
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]'],
  // Long opaque base64/hex blobs (refresh tokens are long base64 strings)
  [/\b[A-Za-z0-9+/_-]{60,}={0,2}/g, '[REDACTED_BLOB]'],
]

export function redact(input: string): string {
  let out = input
  for (const secret of registeredSecrets) {
    if (out.includes(secret)) out = out.split(secret).join('[REDACTED_SECRET]')
  }
  for (const [re, repl] of PATTERNS) out = out.replace(re, repl)
  return out
}

function format(args: unknown[]): string {
  return args
    .map((a) => {
      if (a instanceof Error) return `${a.name}: ${a.message}`
      if (typeof a === 'string') return a
      try {
        return JSON.stringify(a)
      } catch {
        return String(a)
      }
    })
    .join(' ')
}

function currentLevel(): LogLevel {
  const env = (process.env.RING_MCP_LOG_LEVEL ?? 'info').toLowerCase()
  return (env in LEVELS ? env : 'info') as LogLevel
}

function write(level: Exclude<LogLevel, 'silent'>, args: unknown[]): void {
  if (LEVELS[level] < LEVELS[currentLevel()]) return
  const line = `${new Date().toISOString()} [ring-mcp] ${level.toUpperCase()} ${redact(format(args))}\n`
  process.stderr.write(line)
}

export const logger = {
  debug: (...args: unknown[]) => write('debug', args),
  info: (...args: unknown[]) => write('info', args),
  warn: (...args: unknown[]) => write('warn', args),
  error: (...args: unknown[]) => write('error', args),
}

/**
 * Third-party code (including ring-client-api) may call console.log, which would
 * corrupt the STDIO protocol stream. Route all console output to the redacting
 * stderr logger.
 */
export function hijackConsole(): void {
  /* eslint-disable no-console */
  console.log = (...a: unknown[]) => logger.info(...a)
  console.info = (...a: unknown[]) => logger.info(...a)
  console.debug = (...a: unknown[]) => logger.debug(...a)
  console.warn = (...a: unknown[]) => logger.warn(...a)
  console.error = (...a: unknown[]) => logger.error(...a)
  /* eslint-enable no-console */
}
