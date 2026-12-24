import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const LABEL = 'local.ring-mcp.agent'
export const plistPath = () => path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
const domain = () => `gui/${process.getuid?.() ?? 501}`

const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export interface ServiceOptions {
  node: string
  script: string
  heapMb: number
  stderrLog: string
  env: Record<string, string>
}

/** A per-user LaunchAgent: it needs the login session to read the Keychain and to show notifications. */
export function buildPlist(o: ServiceOptions): string {
  const str = (s: string) => `<string>${esc(s)}</string>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(LABEL)}
  <key>ProgramArguments</key>
  <array>${[o.node, `--max-old-space-size=${o.heapMb}`, o.script, 'run'].map(str).join('')}</array>
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(o.env).map(([k, v]) => `<key>${esc(k)}</key>${str(v)}`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>15</integer>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>5</integer>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key>${str(o.stderrLog)}
</dict>
</plist>
`
}

export async function serviceState(): Promise<{ loaded: boolean; pid: number | null }> {
  try {
    const { stdout } = await run('/bin/launchctl', ['print', `${domain()}/${LABEL}`])
    const pid = /^\s*pid = (\d+)/m.exec(stdout)
    return { loaded: true, pid: pid ? Number(pid[1]) : null }
  } catch {
    return { loaded: false, pid: null }
  }
}

async function unload(): Promise<void> {
  if (!(await serviceState()).loaded) return
  await run('/bin/launchctl', ['bootout', `${domain()}/${LABEL}`]).catch(() => undefined)
  // bootout returns before the process has gone, and loading again too early fails.
  for (let i = 0; i < 40 && (await serviceState()).loaded; i++) await new Promise((r) => setTimeout(r, 500))
}

export async function install(o: ServiceOptions): Promise<void> {
  const file = plistPath()
  await fs.mkdir(path.dirname(file), { recursive: true })
  await unload()
  await fs.writeFile(file, buildPlist(o), { mode: 0o600 })
  await run('/usr/bin/plutil', ['-lint', file])
  await run('/bin/launchctl', ['bootstrap', domain(), file])
}

export async function uninstall(): Promise<void> {
  await unload()
  await fs.rm(plistPath(), { force: true })
}
