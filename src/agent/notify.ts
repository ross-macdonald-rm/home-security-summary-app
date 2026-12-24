import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createTransport } from 'nodemailer'
import type { AgentConfig, NotificationChannel } from './config.js'
import type { AgentSecrets } from './crypto.js'
import type { AgentDb } from './db.js'

const run = promisify(execFile)
const TIMEOUT_MS = 20_000

export interface Message {
  /** Identifies the subject, for deduplication and cooldowns */
  key: string
  title: string
  /** Text only. Camera images are never attached. */
  body: string
  urgent?: boolean
}

export type Sender = (m: Message) => Promise<void>
export type TextSender = (to: string, text: string) => Promise<void>

/** Sends through this Mac's Messages app. Success means Messages accepted it, not that it was delivered. */
export const sendIMessage: TextSender = async (to, text) => {
  const script = ['on run argv', 'tell application "Messages" to send (item 2 of argv) to participant (item 1 of argv) of (1st account whose service type = iMessage)', 'end run']
  try {
    // Long enough to answer the permission question that macOS asks the first time.
    await run('/usr/bin/osascript', [...script.flatMap((l) => ['-e', l]), to, text], { timeout: 60_000 })
  } catch (e) {
    // The original error repeats the whole command, including the phone number.
    const { stderr = '', killed } = e as { stderr?: string; killed?: boolean }
    // eslint-disable-next-line preserve-caught-error -- attaching it would carry the phone number along
    throw new Error(killed ? 'Messages did not answer in time' : /-1743/.test(stderr) ? 'macOS has not allowed this app to control Messages' : `Messages refused it (${/\((-?\d+)\)\s*$/.exec(stderr)?.[1] ?? 'unknown error'})`)
  }
}

async function post(url: string, body: Record<string, unknown>, what: string): Promise<void> {
  let res: Response
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' })
  } catch {
    // The original error can contain the URL, and Telegram URLs contain the bot token.
    throw new Error(`${what} could not be reached`)
  }
  if (!res.ok) throw new Error(`${what} returned HTTP ${res.status}`)
}

export function createSenders(config: () => AgentConfig, secrets: AgentSecrets): Record<NotificationChannel, Sender> {
  const need = async (name: Parameters<AgentSecrets['get']>[0]) => {
    const v = await secrets.get(name)
    if (!v) throw new Error(`Secret "${name}" is not set`)
    return v
  }
  return {
    // Text is passed as arguments, never spliced into the script.
    macos: async (m) => {
      const script = ['on run argv', 'display notification (item 2 of argv) with title (item 1 of argv)', 'end run']
      await run('/usr/bin/osascript', [...script.flatMap((l) => ['-e', l]), m.title, m.body.slice(0, 240)], { timeout: TIMEOUT_MS })
    },
    email: async (m) => {
      const e = config().notifications.email
      if (!e) throw new Error('E-mail is not configured')
      const secure = e.port === 465
      const transport = createTransport({ host: e.host, port: e.port, secure, requireTLS: !secure, auth: { user: e.user, pass: await need('email-password') }, connectionTimeout: TIMEOUT_MS, socketTimeout: TIMEOUT_MS })
      try {
        await transport.sendMail({ from: e.from, to: e.to, subject: m.title, text: m.body })
      } finally {
        transport.close()
      }
    },
    telegram: async (m) => {
      const t = config().notifications.telegram
      if (!t) throw new Error('Telegram is not configured')
      await post(`https://api.telegram.org/bot${await need('telegram-bot-token')}/sendMessage`, { chat_id: t.chatId, text: `${m.title}\n\n${m.body}`.slice(0, 4000) }, 'Telegram')
    },
    pushover: async (m) => {
      await post('https://api.pushover.net/1/messages.json', { token: await need('pushover-app-token'), user: await need('pushover-user-key'), title: m.title.slice(0, 250), message: m.body.slice(0, 1024), priority: m.urgent ? 1 : 0 }, 'Pushover')
    },
  }
}

export class Notifier {
  constructor(
    private readonly db: AgentDb,
    private readonly config: () => AgentConfig,
    private readonly senders: Record<NotificationChannel, Sender>,
    private readonly now: () => number = Date.now,
    private readonly text: TextSender = sendIMessage,
  ) {}

  private log(m: Message, channel: string, status: 'sent' | 'failed' | 'held', reason: string | null): void {
    this.db.run('INSERT INTO notifications (ts, key, title, channel, status, reason) VALUES (?, ?, ?, ?, ?, ?)', this.now(), m.key, m.title, channel, status, reason)
  }

  /** Record that an alert was deliberately not sent, and why. */
  hold(m: Message, reason: string): void {
    this.log(m, '-', 'held', reason)
  }

  lastSent(keyPrefix: string): number | null {
    return this.db.get<{ ts: number | null }>("SELECT max(ts) AS ts FROM notifications WHERE status = 'sent' AND substr(key, 1, ?) = ?", keyPrefix.length, keyPrefix)?.ts ?? null
  }

  sentSince(since: number, keyPrefix: string): number {
    return this.db.get<{ n: number }>("SELECT count(DISTINCT key) AS n FROM notifications WHERE status = 'sent' AND ts > ? AND substr(key, 1, ?) = ?", since, keyPrefix.length, keyPrefix)?.n ?? 0
  }

  /** Send a night alert to each person. Recipients are logged by position only. */
  sendNight(m: Message): Promise<boolean> {
    const { to, pushover } = this.config().notifications.night
    return this.sendTexts(m, to, pushover)
  }

  /** Send an iMessage to each person, and to the owner's Pushover if asked. Returns true if any succeeded. */
  async sendTexts(m: Message, to: string[], pushover = false): Promise<boolean> {
    let ok = false
    const routes: Array<[string, () => Promise<void>]> = to.map((n, i) => [`imessage ${i + 1}`, () => this.text(n, `${m.title}. ${m.body}`)])
    // First, because it is the quicker of the two. Urgent, so that Pushover's own quiet hours do not silence it.
    if (pushover) routes.unshift(['pushover', () => this.senders.pushover({ ...m, urgent: true })])
    for (const [route, deliver] of routes) {
      try {
        await deliver()
        this.log(m, route, 'sent', null)
        ok = true
      } catch (e) {
        this.log(m, route, 'failed', (e as Error).message.slice(0, 200))
      }
    }
    this.db.audit('agent', 'notification', `${m.key}: ${ok ? 'sent' : 'not delivered'}`, this.now())
    return ok
  }

  /** Send on every configured channel. One failing channel does not stop the others. Returns true if any succeeded. */
  async send(m: Message): Promise<boolean> {
    let ok = false
    for (const channel of this.config().notifications.channels) {
      try {
        await this.senders[channel](m)
        this.log(m, channel, 'sent', null)
        ok = true
      } catch (e) {
        this.log(m, channel, 'failed', (e as Error).message.slice(0, 200))
      }
    }
    this.db.audit('agent', 'notification', `${m.key}: ${ok ? 'sent' : 'not delivered'}`, this.now())
    return ok
  }
}

/** Is a local "HH:MM" inside a window that may cross midnight? */
export function inQuietHours(time: string, q: { start: string; end: string } | null): boolean {
  if (!q || q.start === q.end) return false
  return q.start < q.end ? time >= q.start && time < q.end : time >= q.start || time < q.end
}
