import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryStore } from '../../src/auth/token-store.js'
import { loadConfig } from '../../src/config.js'

const fake = vi.hoisted(() => ({ valid: new Set<string>(), used: [] as string[], transient: false }))
vi.mock('ring-client-api', async (original) => ({
  ...(await original<object>()),
  RingApi: class {
    onRefreshTokenUpdated = { subscribe: () => ({ unsubscribe() {} }) }
    constructor(private readonly o: { refreshToken: string }) {}
    async getLocations() {
      fake.used.push(this.o.refreshToken)
      if (fake.transient) throw new Error('Failed to refresh Ring access token (503). The existing refresh token has been kept.')
      if (!fake.valid.has(this.o.refreshToken)) throw new Error('Refresh token is not valid')
      return []
    }
    getCameras() {
      return this.getLocations()
    }
    disconnect() {}
  },
}))

const [ONE, TWO] = ['1'.repeat(40), '2'.repeat(40)] as [string, string]

describe('sharing one Ring sign-in between processes', () => {
  beforeEach(() => {
    fake.valid = new Set([ONE])
    fake.used = []
    fake.transient = false
  })
  const open = async (store: MemoryStore) => {
    const { RealRingGateway } = await import('../../src/ring/real-gateway.js')
    return RealRingGateway.create(loadConfig({}), store, ONE)
  }
  it('adopts a newer token stored by the other process', async () => {
    const store = new MemoryStore(ONE)
    const g = await open(store)
    await store.set(TWO)
    fake.valid = new Set([TWO])
    await expect(g.listLocations()).resolves.toEqual([])
    expect(fake.used.at(-1)).toBe(TWO)
  })
  it('reports being signed out when no newer token exists', async () => {
    const g = await open(new MemoryStore(ONE))
    fake.valid.clear()
    await expect(g.listLocations()).rejects.toMatchObject({ name: 'RingAuthError' })
  })
  it('does not mistake a Ring server error for being signed out', async () => {
    const g = await open(new MemoryStore(ONE))
    fake.transient = true
    const e = await g.listLocations().catch((x: unknown) => x as Error)
    expect((e as Error).name).not.toBe('RingAuthError')
    fake.transient = false
    await expect(g.listLocations()).resolves.toEqual([])
  })
})
