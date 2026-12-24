import { describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'
import { matchCamera, matchesDetection, normaliseKinds, UserInputError } from '../../src/tools/context.js'
import { MOCK_CAMERAS } from '../../src/ring/mock-gateway.js'
import type { RingEvent } from '../../src/ring/gateway.js'

describe('config defaults are secure', () => {
  it('stdio, loopback, Europe/London, no address exposure', () => {
    const c = loadConfig({})
    expect(c.transport).toBe('stdio')
    expect(c.http.host).toBe('127.0.0.1')
    expect(c.http.allowInsecureLoopback).toBe(false)
    expect(c.timezone).toBe('Europe/London')
    expect(c.exposeLocationAddress).toBe(false)
    expect(c.mock).toBe(false)
    if (process.platform === 'darwin') expect(c.tokenStore).toBe('keychain')
  })
  it('rejects invalid time zones and out-of-range numbers', () => {
    expect(() => loadConfig({ RING_MCP_TIMEZONE: 'Mars/Olympus' })).toThrow(/time zone/)
    expect(() => loadConfig({ RING_MCP_MAX_LIVE_SECONDS: '600' })).toThrow(/Invalid configuration/)
  })
})

describe('camera matching', () => {
  it('exact id, exact name, unique partial, ambiguity', () => {
    expect(matchCamera(MOCK_CAMERAS, '102').name).toBe('Carport')
    expect(matchCamera(MOCK_CAMERAS, 'FRONT step').name).toBe('Front Step')
    expect(matchCamera(MOCK_CAMERAS, 'porch').name).toBe('Cottage Porch')
    expect(() => matchCamera(MOCK_CAMERAS, 'a')).toThrow(UserInputError)
  })
})

describe('event filters', () => {
  it('normalises friendly event types', () => {
    expect(normaliseKinds(['doorbell', 'live_view', 'motion'])).toEqual(['ding', 'on_demand', 'motion'])
    expect(() => normaliseKinds(['explosion'])).toThrow(/Unknown event type/)
  })
  it('matches Ring detection tags', () => {
    const e = (t: string | null, p: boolean | null) => ({ ringDetectionType: t, ringPersonDetected: p }) as RingEvent
    expect(matchesDetection(e('human', null), ['person'])).toBe(true)
    expect(matchesDetection(e(null, true), ['person'])).toBe(true)
    expect(matchesDetection(e('vehicle', false), ['person'])).toBe(false)
    expect(matchesDetection(e(null, null), ['vehicle', 'person', 'other'])).toBe(false)
    expect(matchesDetection(e('other_motion', false), ['other'])).toBe(true)
  })
})
