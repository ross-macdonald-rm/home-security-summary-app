import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { logger } from '../logger.js'

const execFileAsync = promisify(execFile)

/**
 * Private media storage. Recordings and live clips are written here (never to a
 * web-served or shared location). Directory 0700, files 0600, owned by the
 * current user, purged after the retention period.
 */
export class MediaStore {
  constructor(
    readonly dir: string,
    private readonly retentionHours: number,
  ) {}

  async ensure(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 })
    await fs.chmod(this.dir, 0o700)
    const st = await fs.stat(this.dir)
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(`Media directory ${this.dir} is not owned by the current user`)
    }
  }

  /** New unguessable file path inside the media dir. */
  async newPath(prefix: string, ext: string): Promise<string> {
    await this.ensure()
    const safe = prefix.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)
    return path.join(this.dir, `${safe}-${Date.now()}-${randomBytes(6).toString('hex')}.${ext}`)
  }

  async purgeExpired(): Promise<number> {
    if (this.retentionHours <= 0) return 0
    let removed = 0
    try {
      const cutoff = Date.now() - this.retentionHours * 3600_000
      for (const name of await fs.readdir(this.dir)) {
        const p = path.join(this.dir, name)
        const st = await fs.stat(p).catch(() => null)
        if (st?.isFile() && st.mtimeMs < cutoff) {
          await fs.rm(p, { force: true })
          removed++
        }
      }
    } catch {
      /* directory may not exist yet */
    }
    if (removed) logger.debug(`Purged ${removed} expired media file(s)`)
    return removed
  }
}

let cachedFfmpeg: string | null | undefined

/** Resolve an ffmpeg binary: explicit config → bundled ffmpeg-for-homebridge → ~/Library/Application Support/ring-mcp/bin → Homebrew → PATH. */
export async function resolveFfmpeg(configured?: string): Promise<string | null> {
  if (configured) return existsSync(configured) ? configured : null
  if (cachedFfmpeg !== undefined) return cachedFfmpeg
  const candidates: string[] = []
  try {
    const require = createRequire(import.meta.url)
    const bundled = require('ffmpeg-for-homebridge') as string | { default?: string } | undefined
    const p = typeof bundled === 'string' ? bundled : bundled?.default
    if (p) candidates.push(p)
  } catch {
    /* not installed */
  }
  candidates.push(
    path.join(os.homedir(), 'Library', 'Application Support', 'ring-mcp', 'bin', 'ffmpeg'),
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/usr/bin/ffmpeg',
    'ffmpeg',
  )
  for (const c of candidates) {
    try {
      await execFileAsync(c, ['-hide_banner', '-version'], { timeout: 5000 })
      cachedFfmpeg = c
      return c
    } catch {
      /* try next */
    }
  }
  cachedFfmpeg = null
  return null
}

export async function probeDurationSeconds(ffmpeg: string, file: string): Promise<number | null> {
  // `ffmpeg -i` with no output exits non-zero but prints the container duration on stderr.
  const stderr: string = await new Promise((resolve) => {
    const child = spawn(ffmpeg, ['-hide_banner', '-i', file], { stdio: ['ignore', 'ignore', 'pipe'] })
    let buf = ''
    child.stderr.on('data', (d: Buffer) => (buf += d.toString()))
    child.on('close', () => resolve(buf))
    child.on('error', () => resolve(''))
  })
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr)
  if (!m) return null
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
}

/**
 * Extract up to `maxFrames` evenly spaced JPEG frames (max 1280px wide) from a
 * video file, for multimodal analysis.
 */
export async function extractFrames(
  ffmpeg: string,
  file: string,
  maxFrames: number,
  durationHint: number | null,
  timeoutMs = 60_000,
  /** ffmpeg filter applied first, e.g. to black out private areas */
  before = '',
): Promise<Array<{ offsetSeconds: number; jpeg: Buffer }>> {
  const duration = durationHint && durationHint > 0 ? durationHint : ((await probeDurationSeconds(ffmpeg, file)) ?? 10)
  const interval = Math.max(duration / maxFrames, 0.5)
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ring-mcp-frames-'))
  try {
    await fs.chmod(tmpDir, 0o700)
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        ffmpeg,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          file,
          '-vf',
          `${before ? `${before},` : ''}fps=1/${interval.toFixed(3)},scale='min(1280,iw)':-2`,
          '-frames:v',
          String(maxFrames),
          '-q:v',
          '4',
          path.join(tmpDir, 'frame-%03d.jpg'),
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      )
      let err = ''
      const t = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('Frame extraction timed out'))
      }, timeoutMs)
      child.stderr.on('data', (d: Buffer) => (err += d.toString()))
      child.on('error', (e) => {
        clearTimeout(t)
        reject(e)
      })
      child.on('close', (code) => {
        clearTimeout(t)
        if (code === 0) resolve()
        else reject(new Error(`ffmpeg failed to extract frames: ${err.slice(0, 300)}`))
      })
    })
    const names = (await fs.readdir(tmpDir)).filter((n) => n.endsWith('.jpg')).sort()
    return Promise.all(
      names.map(async (n, i) => ({
        offsetSeconds: Math.round(i * interval * 10) / 10,
        jpeg: await fs.readFile(path.join(tmpDir, n)),
      })),
    )
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}
