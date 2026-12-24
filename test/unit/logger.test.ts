import { describe, expect, it } from 'vitest'
import { redact, registerSecret } from '../../src/logger.js'

describe('redact', () => {
  it('masks bearer tokens and authorization headers', () => {
    expect(redact('Authorization: Bearer abcdefghijklmnop')).not.toMatch(/abcdefghijklmnop/)
    expect(redact('sent bearer abcdefghijklmnop12345')).toBe('sent Bearer [REDACTED]')
  })
  it('masks token fields in JSON', () => {
    const out = redact('{"refresh_token":"r3fr3sh","access_token":"acc","password":"hunter2"}')
    expect(out).not.toMatch(/r3fr3sh|acc"|hunter2/)
  })
  it('strips signed URL query strings', () => {
    expect(redact('GET https://cdn.ring.com/video.mp4?X-Amz-Signature=deadbeef&Expires=1')).toBe('GET https://cdn.ring.com/video.mp4?[REDACTED]')
  })
  it('masks e-mail addresses and long opaque blobs', () => {
    expect(redact('owner jane.doe@example.co.uk')).toBe('owner [REDACTED_EMAIL]')
    expect(redact('x ' + 'A'.repeat(80))).toBe('x [REDACTED_BLOB]')
  })
  it('masks registered runtime secrets even if short-ish', () => {
    registerSecret('s3cr3t-value-123')
    expect(redact('token is s3cr3t-value-123!')).toBe('token is [REDACTED_SECRET]!')
  })
})
