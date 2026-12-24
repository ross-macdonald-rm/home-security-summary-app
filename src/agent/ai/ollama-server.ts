import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'

const BINARIES = ['/Applications/Ollama.app/Contents/Resources/ollama', '/opt/homebrew/bin/ollama', '/usr/local/bin/ollama']

const answers = async (baseUrl: string): Promise<boolean> => {
  try {
    return (await fetch(new URL('/api/version', baseUrl), { signal: AbortSignal.timeout(2000), redirect: 'error' })).ok
  } catch {
    return false
  }
}

/**
 * Run `work` with Ollama available on this Mac. An Ollama that is already running is used and left
 * alone. Otherwise one is started for this call only, so nothing extra sits in memory between events.
 */
export async function withOllama<T>(baseUrl: string, work: () => Promise<T>, binaries = BINARIES, startMs = 20_000): Promise<T> {
  if (await answers(baseUrl)) return work()
  const binary = binaries.find((b) => existsSync(b))
  if (!binary) throw new Error('Ollama is not running and is not installed')
  const child = spawn(binary, ['serve'], {
    stdio: 'ignore',
    // Only what it needs: no tokens or settings from this process, and no cloud models.
    env: { HOME: os.homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: os.tmpdir(), OLLAMA_HOST: new URL(baseUrl).host, OLLAMA_NO_CLOUD: '1', OLLAMA_NUM_PARALLEL: '1', OLLAMA_MAX_LOADED_MODELS: '1' },
  })
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve())
    child.once('error', () => resolve())
  })
  let gone = false
  void exited.then(() => (gone = true))
  const killOnExit = () => child.kill('SIGTERM')
  process.once('exit', killOnExit)
  try {
    const deadline = Date.now() + startMs
    while (!(await answers(baseUrl))) {
      if (gone || Date.now() > deadline) throw new Error('Ollama did not start')
      await new Promise((r) => setTimeout(r, 250))
    }
    return await work()
  } finally {
    process.removeListener('exit', killOnExit)
    child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 5000)
    await exited
    clearTimeout(force)
  }
}
