import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RECORDINGS_SCOPE } from '../../src/agent/ai/analyse.js'
import { NIGHT_PICTURES_SCOPE } from '../../src/agent/night.js'
import { ONLINE_SCOPE, OnlineCopy } from '../../src/agent/online.js'
import { createOnline } from '../../src/online/server.js'
import { DAY_MS } from '../../src/agent/db.js'
import { agentHarness, at } from '../helpers/agent.js'

const MORNING = at('2026-12-21T06:30')
const URL_ = 'https://summary.example'
const VIEW = 'v'.repeat(43)
const SYNC = 's'.repeat(43)
const real = globalThis.fetch
let close: (() => void) | undefined
afterEach(() => { close?.(); vi.unstubAllGlobals() })

async function open(o: { consent?: boolean; unusual?: boolean } = {}) {
  const h = agentHarness(MORNING, { days: 20, config: { online: { url: URL_ }, media: { minScore: o.unusual ? 1 : 100 }, scoring: { reviewThreshold: o.unusual ? 1 : 100 } } })
  h.ring.add(2, at('2026-12-20T22:30'))
  const id = h.ring.add(2, at('2026-12-21T01:30'))
  h.db.grantConsent(RECORDINGS_SCOPE, 'ring', 'test')
  h.db.grantConsent(NIGHT_PICTURES_SCOPE, 'ring', 'test')
  await h.pass(15)
  if (o.consent !== false) h.db.grantConsent(ONLINE_SCOPE, URL_, 'test')
  const dir = mkdtempSync(path.join(os.tmpdir(), 'online-test-'))
  const clock = { offset: 0 }
  const server = createOnline({ dir, viewKey: VIEW, syncKey: SYNC, now: () => h.clock.now + clock.offset }).listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  close = () => { server.close(); server.closeAllConnections() }
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const requests: string[] = []
  vi.stubGlobal('fetch', (u: URL, init: RequestInit) => { requests.push(`${init.method} ${u.origin}${u.pathname}`); return real(local + u.pathname, init) })
  const copy = new OnlineCopy({ db: h.db, engine: h.agent.engine, config: () => h.config.value, key: async () => SYNC, now: h.now })
  const all = async () => { for (let i = 0; i < 40; i++) await copy.run() }
  const get = (p: string, cookie?: string, init: RequestInit = {}) => real(local + p, { ...init, headers: { ...(cookie ? { cookie } : {}), ...(init.headers as Record<string, string>) } })
  const signIn = async (key = VIEW) => (await get('/open', undefined, { method: 'POST', body: key })).headers.get('set-cookie')?.split(';')[0]
  return { ...h, id, dir, serverClock: clock, copy, all, get, signIn, requests }
}
type Night = { date: string; latest: boolean; pictures: Array<{ time: string; images: Array<{ id: string }> }>; events: unknown[]; history: Array<{ date: string; count: number }> }

describe('the online copy', () => {
  it('sends nothing without permission for that address', async () => {
    const h = await open({ consent: false })
    h.db.grantConsent(ONLINE_SCOPE, 'https://other.example', 'test')
    await h.all()
    expect(h.requests).toEqual([])
  })
  it('opens on the latest report, with its pictures and a history', async () => {
    const h = await open()
    await h.all()
    const cookie = await h.signIn()
    const n = (await (await h.get('/api/night', cookie)).json()) as Night
    expect([n.date, n.latest, n.events.length]).toEqual(['2026-12-21', true, 2])
    expect(n.pictures.map((p) => p.time)).toEqual(['01:30'])
    expect(n.history.length).toBeGreaterThan(14)
    expect(n.history.slice(0, 2)).toMatchObject([{ date: '2026-12-21', count: 2 }, { date: '2026-12-20', count: 0 }])
    const image = await h.get(`/api/image/${n.pictures[0]?.images[0]?.id}`, cookie)
    expect([image.status, image.headers.get('content-type')]).toEqual([200, 'image/jpeg'])
    const older = (await (await h.get('/api/night?date=2026-12-15', cookie)).json()) as Night
    expect([older.date, older.latest]).toEqual(['2026-12-15', false])
    expect((await h.get('/api/night?date=2020-01-01', cookie)).status).toBe(404)
    // Nothing changed, so nothing is sent again.
    const before = h.requests.length
    await h.all()
    expect(h.requests.length).toBe(before)
  })
  it('says once each morning that the report is ready, and only when it is complete', async () => {
    const h = await open()
    h.config.value.notifications.daily = { enabled: true, to: ['+440000000001', '+440000000002'], after: '07:00', privateLink: false }
    // A picture that is still to come, before the earliest time
    h.db.run('UPDATE events SET media_at = NULL WHERE id = ?', h.id)
    await h.copy.run()
    expect(h.db.getState('online_ready')).toBeNull()
    h.db.run('UPDATE events SET media_at = 1 WHERE id = ?', h.id)
    await h.copy.run()
    expect(JSON.parse(h.db.getState('online_ready') as string)).toEqual({ date: '2026-12-21', events: 2, check: 0, missed: [] })
    await h.pass(5)
    expect(h.texts).toEqual([])
    h.clock.now = at('2026-12-21T07:00')
    h.channel.fail = true
    await h.pass(2)
    h.channel.fail = false
    await h.pass(20)
    const text = `🤖🏠 𝗛𝗼𝗺𝗲 𝗦𝘂𝗺𝗺𝗮𝗿𝘆: Last night's report is ready. 2 events, none worth checking. ${URL_}`
    expect(h.texts).toEqual([{ to: '+440000000001', text }, { to: '+440000000002', text }])
    expect(JSON.stringify(h.texts)).not.toContain(VIEW)
    // Yesterday's report is not announced as today's, and nothing goes out in the afternoon unless asked for.
    h.db.setState('daily_message', '')
    h.clock.now = at('2026-12-21T13:00')
    await h.pass(2)
    expect(h.texts).toHaveLength(2)
    h.db.setState('daily_message_now', 1)
    await h.pass(2)
    expect(h.texts).toHaveLength(4)
  })
  it('says which cameras were off, naming two at most', async () => {
    const h = await open()
    h.config.value.notifications.daily = { enabled: true, to: ['+440000000001'], after: '07:00', privateLink: false }
    const send = async (missed?: string[]) => {
      h.db.setState('online_ready', JSON.stringify({ date: '2026-12-21', events: 0, check: 0, missed }))
      h.db.setState('daily_message', '')
      h.clock.now = Math.max(h.clock.now, at('2026-12-21T07:00'))
      await h.pass(1)
      return h.texts.at(-1)?.text.split('ready. ')[1]
    }
    expect(await send()).toBe(`No events. ${URL_}`)
    expect(await send(['A was offline.'])).toBe(`No events. A was offline. ${URL_}`)
    expect(await send(['A was offline.', 'B was offline.', 'C was offline.'])).toBe(`No events. A was offline. B was offline. 1 more camera may have missed something too. ${URL_}`)
  })
  it('sends the private link only when asked, and never records it', async () => {
    const h = await open()
    h.config.value.notifications.daily = { enabled: true, to: ['+440000000001'], after: '07:00', privateLink: true }
    await h.copy.run()
    h.clock.now = at('2026-12-21T07:00')
    h.channel.fail = true
    await h.pass(2)
    h.channel.fail = false
    await h.pass(10)
    expect(h.texts.map((t) => t.text.split(' ').at(-1))).toEqual([`${URL_}/#${VIEW}`])
    expect(JSON.stringify(['notifications', 'audit', 'state'].map((t) => h.db.all(`SELECT * FROM ${t}`)))).not.toContain(VIEW)
  })
  it('does not wait more than an hour for a picture', async () => {
    const h = await open()
    h.db.run('UPDATE events SET media_at = NULL WHERE id = ?', h.id)
    await h.copy.run()
    h.clock.now += 61 * 60_000
    await h.copy.run()
    expect(h.db.getState('online_ready')).not.toBeNull()
  })
  it('keeps AI notes on the Mac unless they are allowed online too', async () => {
    const h = await open({ unusual: true })
    h.db.addObservation(h.id, 'note', 'test', { text: 'a SECRET-NOTE' }, h.clock.now)
    h.config.value.ai.notes = true
    await h.all()
    const cookie = await h.signIn()
    const night = async () => (await h.get('/api/night', cookie)).text()
    expect(await night()).toContain('01:30')
    expect(await night()).not.toContain('SECRET-NOTE')
    h.config.value.online.notes = true
    await h.all()
    expect(await night()).toContain('SECRET-NOTE')
    h.config.value.online.notes = false
    await h.all()
    expect(await night()).not.toContain('SECRET-NOTE')
  })
  it('includes what is worth checking, with pictures from before midnight too', async () => {
    const h = await open({ unusual: true })
    await h.all()
    const cookie = await h.signIn()
    const n = (await (await h.get('/api/night', cookie)).json()) as Night & { check: Night['pictures'] }
    expect(n.check.map((e) => e.time).sort()).toEqual(['01:30', '22:30'])
    const ids = n.check.flatMap((e) => e.images.map((i) => i.id))
    expect(ids.length).toBeGreaterThan(1)
    for (const id of ids) expect((await h.get(`/api/image/${id}`, cookie)).status).toBe(200)
    expect((await h.get(`/api/image/${ids[0]}`)).status).toBe(401)
  })
  it('shows nothing without the link, and never accepts the wrong key', async () => {
    const h = await open()
    await h.all()
    const cookie = (await h.signIn()) as string
    const id = ((await (await h.get('/api/night', cookie)).json()) as Night).pictures[0]?.images[0]?.id
    for (const p of ['/api/night', '/api/night?date=2026-12-21', `/api/image/${id}`]) {
      expect((await h.get(p)).status).toBe(401)
      expect((await h.get(p, `${cookie.slice(0, -4)}AAAA`)).status).toBe(401)
      expect((await h.get(p, cookie.replace(/=\d+/, '=9999999999999'))).status).toBe(401)
    }
    expect(await h.signIn('wrong')).toBeUndefined()
    expect(await h.signIn(SYNC)).toBeUndefined()
    // The key in the shared link cannot be used to send or delete.
    for (const auth of ['', `Bearer ${VIEW}`]) expect((await h.get('/sync', cookie, { method: 'DELETE', headers: { authorization: auth } })).status).toBe(401)
    const page = await h.get('/')
    expect(await page.text()).not.toMatch(/Carport|2026/)
    expect(page.headers.get('x-robots-tag')).toContain('noindex')
    h.serverClock.offset = 366 * DAY_MS
    expect((await h.get('/api/night', cookie)).status).toBe(401)
  })
  it('refuses odd paths and files that are not pictures', async () => {
    const h = await open()
    await h.all()
    const cookie = await h.signIn()
    const put = (p: string, body: string) => h.get(p, undefined, { method: 'PUT', body, headers: { authorization: `Bearer ${SYNC}` } }).then((r) => r.status)
    expect(await put('/sync/..%2f..%2fx', '{}')).toBe(404)
    expect(await put('/sync/2026-12-21', '{"date":"2026-12-20"}')).toBe(400)
    expect(await put('/sync/2026-12-21', 'null')).toBe(400)
    expect(await put(`/sync/2026-12-21/${'a'.repeat(64)}`, 'hello')).toBe(400)
    expect(await put('/sync/2026-12-21', 'x'.repeat(3 * 1024 * 1024)).catch(() => 413)).toBe(413)
    expect((await h.get('/api/image/2026-12-21/..%2freport.json', cookie)).status).toBe(404)
  })
  it('removes a picture that was deleted on the Mac', async () => {
    const h = await open()
    await h.all()
    h.db.run('DELETE FROM images WHERE event_id = ?', h.id)
    await h.all()
    expect(readdirSync(path.join(h.dir, '2026-12-21'))).toEqual(['report.json'])
  })
  it('deletes pictures after 7 days and reports after 90, even if the Mac sends nothing', async () => {
    const h = await open()
    await h.all()
    expect(readdirSync(path.join(h.dir, '2026-12-21')).some((f) => f.endsWith('.jpg'))).toBe(true)
    h.serverClock.offset = 9 * DAY_MS
    await h.get('/')
    expect(readdirSync(path.join(h.dir, '2026-12-21'))).toEqual(['report.json'])
    h.serverClock.offset = 120 * DAY_MS
    await h.get('/')
    expect(readdirSync(h.dir)).toEqual([])
  })
  it('sends everything again after the online copy was emptied', async () => {
    const h = await open()
    await h.all()
    const nights = readdirSync(h.dir).length
    await h.get('/sync', undefined, { method: 'DELETE', headers: { authorization: `Bearer ${SYNC}` } })
    expect(readdirSync(h.dir)).toEqual([])
    h.db.setState('online_reset', 1)
    await h.all()
    expect(readdirSync(h.dir)).toHaveLength(nights)
  })
  it('stores no camera ids, scores or other details that the page does not show', async () => {
    const h = await open()
    await h.all()
    const report = readFileSync(path.join(h.dir, '2026-12-21', 'report.json'), 'utf8')
    expect(report).not.toMatch(/camera_id|location|score|refresh|token/i)
  })
  it('will not start with weak or shared keys', () => {
    expect(() => createOnline({ dir: '/tmp', viewKey: 'short', syncKey: SYNC })).toThrow()
    expect(() => createOnline({ dir: '/tmp', viewKey: SYNC, syncKey: SYNC })).toThrow()
  })
})
