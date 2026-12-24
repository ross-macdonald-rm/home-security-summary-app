import { describe, expect, it } from 'vitest'
import { MockRingGateway } from '../../src/ring/mock-gateway.js'
import { RealRingGateway } from '../../src/ring/real-gateway.js'

const WRITE_RE = /^(set|enable|disable|arm|disarm|trigger|sound|silence|delete|remove|update|start(?!$)|toggle|snooze)/i

describe('gateways are read-only', () => {
  for (const [name, cls] of [['RealRingGateway', RealRingGateway], ['MockRingGateway', MockRingGateway]] as const) {
    it(`${name} exposes no state-changing methods`, () => {
      const methods = Object.getOwnPropertyNames(cls.prototype).filter((m) => m !== 'constructor')
      expect(methods.filter((m) => WRITE_RE.test(m))).toEqual([])
    })
  }
})
