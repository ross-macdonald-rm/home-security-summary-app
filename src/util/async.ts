export class TimeoutError extends Error {
  override name = 'TimeoutError'
}

/** Reject if `promise` does not settle within `ms`. The timer never keeps the process alive. */
export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** Map with bounded concurrency, collecting per-item success/failure. */
export async function mapSettled<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<Array<{ item: T; ok: true; value: R } | { item: T; ok: false; error: Error }>> {
  const results: Array<{ item: T; ok: true; value: R } | { item: T; ok: false; error: Error }> = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      const item = items[i] as T
      try {
        results[i] = { item, ok: true, value: await fn(item) }
      } catch (e) {
        results[i] = { item, ok: false, error: e instanceof Error ? e : new Error(String(e)) }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker))
  return results
}
