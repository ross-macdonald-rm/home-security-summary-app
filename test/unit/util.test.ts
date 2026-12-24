import { describe, expect, it } from 'vitest'
import { mapSettled, TimeoutError, withTimeout } from '../../src/util/async.js'
import { RateLimitError, TokenBucket } from '../../src/util/rate-limit.js'
import { sanitizeDeep } from '../../src/util/sanitize.js'
import { deriveHealth } from '../../src/ring/health.js'

describe('TokenBucket', () => {
  it('allows bursts up to capacity then refills', () => {
    let t = 0
    const b = new TokenBucket(2, 60, () => t)
    b.take()
    b.take()
    expect(() => b.take()).toThrow(RateLimitError)
    t += 1000 // 1 token/sec
    expect(() => b.take()).not.toThrow()
  })
  it('reports retry-after', () => {
    const b = new TokenBucket(1, 6, () => 0)
    b.take()
    try {
      b.take()
    } catch (e) {
      expect((e as RateLimitError).retryAfterSeconds).toBe(10)
    }
  })
})

describe('withTimeout / mapSettled', () => {
  it('times out slow promises', async () => {
    await expect(withTimeout(new Promise((r) => setTimeout(r, 500)), 20, 'slow op')).rejects.toBeInstanceOf(TimeoutError)
  })
  it('passes fast promises', async () => {
    await expect(withTimeout(Promise.resolve(7), 1000, 'x')).resolves.toBe(7)
  })
  it('bounds concurrency and collects failures', async () => {
    let active = 0
    let peak = 0
    const res = await mapSettled([1, 2, 3, 4, 5, 6], 2, async (n) => {
      active++
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 5))
      active--
      if (n === 3) throw new Error('boom')
      return n * 2
    })
    expect(peak).toBe(2)
    expect(res.filter((r) => r.ok)).toHaveLength(5)
    expect(res[2]).toMatchObject({ ok: false })
  })
})

describe('sanitizeDeep', () => {
  it('removes credentials, PII, location and URLs', () => {
    const out = sanitizeDeep({
      ok: 1,
      refresh_token: 'x',
      owner: { email: 'a@b.c' },
      latitude: 51.5,
      nested: { wifi_name: 'Home', snapshot_url: 'https://x', note: 'https://y?sig=1', keep: true },
      list: [{ device_id: 'abc', v: 2 }],
    })
    expect(out).toEqual({ ok: 1, nested: { note: '[url removed]', keep: true }, list: [{ v: 2 }] })
  })
  it('does not strip innocent keys that merely contain short sensitive words', () => {
    const out = sanitizeDeep({ deviceSettings: { a: 1 }, notice: 'x', returnPolicy: 1, ice_servers: ['stun:x'], sipSession: 1, turnServer: 'x' })
    expect(out).toEqual({ deviceSettings: { a: 1 }, notice: 'x', returnPolicy: 1 })
  })
})

describe('deriveHealth', () => {
  const base = {
    camera: {} as never,
    online: true,
    connectionAlert: null,
    battery: { present: true, levelPercent: 80, low: false, charging: false, category: null, secondLevelPercent: null },
    power: 'battery' as const,
    signal: { rssi: -50, category: 'good', averageCategory: null, packetLossCategory: 'good', network: null },
    firmware: { version: null, status: null },
    lastHealthUpdate: null,
    snapshotsBlocked: false,
  }
  it('ok / offline / degraded', () => {
    expect(deriveHealth(base).health).toBe('ok')
    expect(deriveHealth({ ...base, online: false }).health).toBe('offline')
    expect(deriveHealth({ ...base, battery: { ...base.battery, levelPercent: 15 } }).healthReasons).toEqual(['Battery at 15%'])
    expect(deriveHealth({ ...base, signal: { ...base.signal, category: 'very_poor' } }).health).toBe('degraded')
    // Real Ring accounts report categories with spaces
    expect(deriveHealth({ ...base, signal: { ...base.signal, category: 'very poor' } }).healthReasons).toEqual(['Signal strength is very poor'])
    expect(deriveHealth({ ...base, signal: { ...base.signal, category: 'okay' } }).health).toBe('ok')
  })
})
