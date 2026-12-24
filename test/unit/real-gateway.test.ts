import { describe, expect, it } from 'vitest'
import { MemoryStore } from '../../src/auth/token-store.js'
import { describeModel, RealRingGateway } from '../../src/ring/real-gateway.js'
import { RingAuthError } from '../../src/ring/gateway.js'
import { testConfig } from '../helpers/harness.js'

describe('RealRingGateway against the real ring-client-api (no network)', () => {
  it('maps an invalid refresh token to an actionable RingAuthError and then short-circuits', async () => {
    // A malformed token is rejected by ring-client-api locally (parseAuthConfig), before any request to Ring.
    const gw = await RealRingGateway.create(testConfig({ RING_MCP_MOCK: '0' }), new MemoryStore(), 'not-a-valid-ring-token-0000')
    await expect(gw.listCameras()).rejects.toBeInstanceOf(RingAuthError)
    await expect(gw.listCameras()).rejects.toThrow(/npm run auth/)
    await gw.disconnect()
  })
})

describe('describeModel', () => {
  it('keeps known models and exposes the Ring kind for unknown ones', () => {
    expect(describeModel('Indoor Cam', 'stickup_cam_mini')).toBe('Indoor Cam')
    expect(describeModel('Unknown Model', 'stickup_cam_mini_v3')).toBe('Unknown model (stickup_cam_mini_v3)')
    expect(describeModel(undefined, 'x')).toBe('Unknown model (x)')
  })
})
