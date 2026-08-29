// ── Seeded PRNG / virtual clock / promise bag (DST infrastructure) ─────
import type { AppConfig } from "../../src/types.js"
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return function () {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ── Virtual Clock (DST Strategy 1: virtualize the clock) ───────────────
// The config loader calls Date.now() in 7 places (circuit breaker cooldown,
// cache freshness, stale-while-revalidate) and setTimeout/clearTimeout for
// configTimeout. The app calls performance.now() for duration logging and
// crypto.randomUUID() for request IDs. All are live entropy sources that
// must be replaced with a controllable virtual time for true DST.
//
// Without this, three significant code paths are untestable under DST:
//   • Circuit breaker open → cooldown → close cycle (Date.now)
//   • Stale-while-revalidate / configTtl (Date.now - cachedAt >= ttl)
//   • Config timeout (setTimeout → AbortController.abort)
// The existing test sidesteps all three by hardcoding circuitBreakerCooldownMs: 0
// and never setting configTtl or configTimeout.

interface SavedGlobals {
  dateNow: typeof Date.now
  setTimeout: typeof globalThis.setTimeout
  clearTimeout: typeof globalThis.clearTimeout
  perfNow: typeof performance.now
  randomUUID: typeof crypto.randomUUID
}

export class VirtualClock {
  private now = 0
  private timers = new Map<number, { time: number; fn: () => void }>()
  private nextTimerId = 1
  private uuidCounter = 0
  private saved!: SavedGlobals

  install(): void {
    this.saved = {
      dateNow: Date.now,
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      perfNow: performance.now,
      randomUUID: crypto.randomUUID,
    }
    Date.now = () => this.now
    performance.now = () => this.now
    crypto.randomUUID = () => {
      const n = this.uuidCounter++
      const hex = n.toString(16).padStart(12, '0')
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-a000-b000-000000000000`
    }
    // SAFETY: the virtual clock owns both setTimeout and clearTimeout, so the
    // numeric id returned here is the exact handle clearTimeout expects; the
    // real Node Timeout type is irrelevant under virtualization.
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = this.nextTimerId++
      this.timers.set(id, { time: this.now + (ms ?? 0), fn })
      return id
    }) as any
    // SAFETY: clearTimeout consumes the same numeric id produced by the
    // virtual setTimeout above; the Node Timeout signature is bypassed.
    globalThis.clearTimeout = ((id: number) => {
      this.timers.delete(id)
    }) as any
  }

  restore(): void {
    Date.now = this.saved.dateNow
    performance.now = this.saved.perfNow
    crypto.randomUUID = this.saved.randomUUID
    globalThis.setTimeout = this.saved.setTimeout
    globalThis.clearTimeout = this.saved.clearTimeout
    this.timers.clear()
    this.now = 0
    this.nextTimerId = 1
    this.uuidCounter = 0
  }

  // Advance the virtual clock by ms milliseconds, firing any scheduled
  // setTimeout callbacks at their virtual time, in chronological order.
  advance(ms: number): void {
    const target = this.now + ms
    while (this.timers.size > 0) {
      const sorted = [...this.timers.entries()].sort((a, b) => a[1].time - b[1].time)
      const [id, timer] = sorted[0]
      if (timer.time > target) break
      this.now = timer.time
      this.timers.delete(id)
      timer.fn()
    }
    this.now = target
  }

  get time(): number { return this.now }
}

// ── Microtask drain helper ─────────────────────────────────────────────
// After resolving a promise or firing a virtual timer, we must let the
// microtask queue drain before making the next PRNG-driven decision. This
// ensures cascading effects (.then handlers, IIFE continuations) fully
// propagate before we observe or assert state.
export async function drainMicrotasks(rounds = 32): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

// ── Scoped clock helper ────────────────────────────────────────────────
// Eliminates clock.install()/clock.restore() boilerplate and guarantees
// cleanup even if the test body throws (assertion failures, unexpected
// rejections). The clock is restored in the finally block no matter what.
export async function withClock<T>(fn: (clock: VirtualClock) => Promise<T>): Promise<T> {
  const clock = new VirtualClock()
  clock.install()
  try {
    return await fn(clock)
  } finally {
    clock.restore()
  }
}

// ── Adaptive bag wait ──────────────────────────────────────────────────
// Polls until the PromiseBag reaches the expected number of entries (the
// IIFEs have run far enough to call the fetcher), or exhausts maxRounds.
// Adapts to arbitrary promise chain depth instead of guessing a fixed
// microtask count. The expected parameter handles cases where entries from
// previous operations are still pending (e.g., reset during in-flight fetch).
export async function waitForBag(bag: PromiseBag, expected = 1, maxRounds = 100): Promise<void> {
  for (let i = 0; i < maxRounds && bag.size < expected; i++) await Promise.resolve()
}

// ── Pending Promise Bag (DST Strategy 2: PRNG-driven I/O resolution) ──────
// The sequential simulate() never has two requests in flight at once —
// each op is fully awaited before the next. The Promise Bag traps the
// fetcher's resolution so the PRNG controls which in-flight operation
// resolves first, exercising dedup, concurrent cache fills, and the
// reset-during-in-flight race condition under deterministic interleaving.

export class PromiseBag {
  private pending: Array<{
    resolve: (v: AppConfig) => void
    reject: (e: Error) => void
  }> = []
  private version = 0

  makeFetcher(): (signal?: AbortSignal) => Promise<AppConfig> {
    return (_signal?: AbortSignal): Promise<AppConfig> => {
      return new Promise((resolve, reject) => {
        this.pending.push({
          resolve,
          reject,
        })
      })
    }
  }

  get size(): number { return this.pending.length }

  // PRNG picks a random pending entry and resolves it. The value is
  // auto-incremented (version++) unless explicitly provided.
  async resolveOne(
    rng: () => number,
    value?: AppConfig,
  ): Promise<boolean> {
    if (this.pending.length === 0) return false
    const idx = Math.floor(rng() * this.pending.length)
    const entry = this.pending.splice(idx, 1)[0]
    entry.resolve(value ?? { theme: 'dark', version: ++this.version })
    await drainMicrotasks()
    return true
  }

  // Deterministic resolution by index (for controlled race-condition tests).
  async resolveByIndex(idx: number, value: AppConfig): Promise<boolean> {
    if (idx < 0 || idx >= this.pending.length) return false
    const entry = this.pending.splice(idx, 1)[0]
    entry.resolve(value)
    await drainMicrotasks()
    return true
  }

  async rejectOne(rng: () => number, err: Error): Promise<boolean> {
    if (this.pending.length === 0) return false
    const idx = Math.floor(rng() * this.pending.length)
    const entry = this.pending.splice(idx, 1)[0]
    entry.reject(err)
    await drainMicrotasks()
    return true
  }
}
