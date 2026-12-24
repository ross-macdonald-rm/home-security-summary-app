/**
 * Defence-in-depth sanitiser for any Ring object that is passed through to an
 * MCP response. Removes keys that may carry credentials, personal data,
 * precise location or signed media URLs.
 */
const SENSITIVE_KEY =
  /token|secret|password|passwd|auth|cookie|session|email|owner|first_name|last_name|phone|address|latitude|longitude|geo|coordinates|ssid|wifi_name|mac_addr|serial|_url$|^url$|uri$|key$|hardware_id|device_id|ring_net_id/i

/** Short words that must match a whole key segment (so "ice" does not match "deviceSettings"). */
const SENSITIVE_SEGMENT = /^(ice|stun|turn|sip)(_|$|servers?)/i

function isSensitiveKey(k: string): boolean {
  if (SENSITIVE_KEY.test(k)) return true
  const segments = k.split(/_|(?=[A-Z])/)
  return segments.some((seg) => SENSITIVE_SEGMENT.test(seg))
}

export function sanitizeDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[truncated]'
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string' && /^https?:\/\//i.test(value)) return '[url removed]'
    return value
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => sanitizeDeep(v, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k)) continue
    out[k] = sanitizeDeep(v, depth + 1)
  }
  return out
}
