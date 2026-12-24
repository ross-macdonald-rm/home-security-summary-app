/**
 * Token-bucket rate limiter. Protects the Ring account from runaway AI loops
 * (Ring rate-limits and may lock accounts that hammer its API) and limits
 * battery drain from repeated snapshot/live-view requests.
 */
export class RateLimitError extends Error {
  override name = 'RateLimitError'
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message)
  }
}

export class TokenBucket {
  private tokens: number
  private last: number

  constructor(
    private readonly capacity: number,
    private readonly refillPerMinute: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity
    this.last = now()
  }

  private refill(): void {
    const t = this.now()
    const elapsedMin = (t - this.last) / 60_000
    this.tokens = Math.min(this.capacity, this.tokens + elapsedMin * this.refillPerMinute)
    this.last = t
  }

  /** Consume `cost` tokens or throw RateLimitError. */
  take(cost = 1, label = 'request'): void {
    this.refill()
    if (this.tokens >= cost) {
      this.tokens -= cost
      return
    }
    const deficit = cost - this.tokens
    const retryAfterSeconds = Math.ceil((deficit / this.refillPerMinute) * 60)
    throw new RateLimitError(
      `Rate limit reached for ${label}. Try again in about ${retryAfterSeconds}s.`,
      retryAfterSeconds,
    )
  }
}
