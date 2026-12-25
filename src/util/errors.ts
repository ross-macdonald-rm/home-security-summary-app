const MAX_LENGTH = 400

/**
 * Why something failed, on one line, with the reasons underneath. ring-client-api often leaves the message
 * empty and puts only the HTTP status on the error. Response bodies are left out: they can hold account details.
 */
export function describeError(e: unknown): string {
  const parts: string[] = []
  for (let x = e, depth = 0; x !== undefined && x !== null && depth < 5; depth++) {
    if (!(x instanceof Error)) {
      parts.push(String(x))
      break
    }
    const { code, response } = x as { code?: unknown; response?: { status?: unknown } }
    const extra = [typeof code === 'string' && !x.message.includes(code) ? code : '', typeof response?.status === 'number' ? `HTTP ${response.status}` : ''].filter(Boolean).join(', ')
    const text = [x.message.trim() || (extra ? '' : x.name), extra && x.message.trim() ? `(${extra})` : extra].filter(Boolean).join(' ')
    if (!parts.includes(text)) parts.push(text)
    x = x.cause
  }
  return parts.join(' | ').replace(/\s+/g, ' ').slice(0, MAX_LENGTH)
}
