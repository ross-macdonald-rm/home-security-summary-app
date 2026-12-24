import { clamp, quantile } from './clock.js'

/** Small, well-known statistics. Each returns what it needs to be explained honestly on screen. */

/** Repeatable random numbers (mulberry32), so that the same data always gives the same interval. */
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

/** 95% interval for the ratio of two daily means, resampling whole days. Null when a side has no events to compare. */
export function ratioInterval(current: number[], previous: number[], rounds = 600): { ratio: number; lo: number; hi: number } | null {
  const [a, b] = [mean(current), mean(previous)]
  if (current.length < 2 || previous.length < 2 || b === 0) return null
  const rand = rng(current.length * 7919 + previous.length * 104729 + Math.round(a * 1000) + Math.round(b * 1000) * 31)
  const draw = (xs: number[]) => {
    let t = 0
    for (let i = 0; i < xs.length; i++) t += xs[Math.floor(rand() * xs.length)] as number
    return t / xs.length
  }
  const rs: number[] = []
  for (let i = 0; i < rounds; i++) {
    const d = draw(previous)
    const n = draw(current)
    // A resample without any earlier events would divide by zero; half an event a period keeps it finite.
    rs.push(n / Math.max(d, 0.5 / previous.length))
  }
  return { ratio: a / b, lo: quantile(rs, 0.025), hi: quantile(rs, 0.975) }
}

/** Wilson 95% interval for a proportion: sensible even for 0 of 5. */
export function wilson(k: number, n: number): { p: number; lo: number; hi: number } | null {
  if (!n) return null
  const z = 1.96
  const p = k / n
  const d = 1 + (z * z) / n
  const mid = (p + (z * z) / (2 * n)) / d
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d
  return { p, lo: clamp(mid - half), hi: clamp(mid + half) }
}

/** Standard normal tail, two-sided (Abramowitz & Stegun 26.2.17). */
export function twoSided(z: number): number {
  const x = Math.abs(z)
  const t = 1 / (1 + 0.2316419 * x)
  const q = Math.exp((-x * x) / 2) * 0.3989422804 * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  return Math.min(1, 2 * q)
}

/** Mann–Whitney U test (normal approximation with tie correction): are values in `a` generally higher than in `b`? */
export function mannWhitney(a: number[], b: number[]): { z: number; p: number } | null {
  const [n, m] = [a.length, b.length]
  if (n < 5 || m < 5) return null
  const all = [...a.map((v) => ({ v, a: true })), ...b.map((v) => ({ v, a: false }))].sort((x, y) => x.v - y.v)
  let rankA = 0
  let ties = 0
  for (let i = 0; i < all.length; ) {
    let j = i
    while (j < all.length && all[j]?.v === all[i]?.v) j++
    const rank = (i + j + 1) / 2
    for (let k = i; k < j; k++) if (all[k]?.a) rankA += rank
    ties += (j - i) ** 3 - (j - i)
    i = j
  }
  const N = n + m
  const sd = Math.sqrt(((n * m) / 12) * (N + 1 - ties / (N * (N - 1))))
  if (!sd) return { z: 0, p: 1 }
  const z = (rankA - (n * (n + 1)) / 2 - (n * m) / 2) / sd
  return { z, p: twoSided(z) }
}

/** Mann–Kendall trend test with Sen's slope per step. */
export function trend(xs: number[]): { slope: number; p: number } | null {
  const n = xs.length
  if (n < 10) return null
  let s = 0
  const slopes: number[] = []
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const d = (xs[j] as number) - (xs[i] as number)
    s += Math.sign(d)
    slopes.push(d / (j - i))
  }
  const groups = new Map<number, number>()
  for (const x of xs) groups.set(x, (groups.get(x) ?? 0) + 1)
  let v = n * (n - 1) * (2 * n + 5)
  for (const t of groups.values()) v -= t * (t - 1) * (2 * t + 5)
  const sd = Math.sqrt(v / 18)
  const z = !sd || !s ? 0 : (s - Math.sign(s)) / sd
  slopes.sort((a, b) => a - b)
  const mid = slopes.length >> 1
  return { slope: slopes.length % 2 ? (slopes[mid] as number) : ((slopes[mid - 1] as number) + (slopes[mid] as number)) / 2, p: twoSided(z) }
}
