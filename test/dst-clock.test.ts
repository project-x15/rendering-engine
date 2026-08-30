import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConfigLoader } from '../src/config.js'
import {
  mulberry32,
  makeFetcher,
  withClock, PromiseBag, drainMicrotasks, waitForBag,
  type World,
} from './dst/index.js'

// ── DST Strategy 1: Virtual Clock tests ──────────────────────────────
// The existing test hardcodes circuitBreakerCooldownMs: 0 and never sets
// configTtl or configTimeout, sidestepping all Date.now()/setTimeout code
// paths. These tests use VirtualClock to exercise them deterministically.

test('DST Strategy 1: circuit breaker cooldown is deterministic under virtual clock', async () => {
  await withClock(async (clock) => {
    const world: World = { fetchCount: 0, failNext: true, loaded: false, beforeRenderCalls: 0 }
    const fetcher = makeFetcher(world)
    const loader = createConfigLoader(fetcher, { circuitBreakerCooldownMs: 5000 })

    // First load fails (failNext) — breaker opens, failureCount=1
    await assert.rejects(() => loader.load(), /config-down/)
    assert.equal(world.fetchCount, 1)

    // Breaker open at t=0 — fails fast, no fetcher call
    await assert.rejects(() => loader.load(), /cooldown/)
    assert.equal(world.fetchCount, 1, 'breaker must fail fast without calling fetcher')

    // Advance to t=3000 — still in cooldown (5000ms)
    clock.advance(3000)
    await assert.rejects(() => loader.load(), /cooldown/)
    assert.equal(world.fetchCount, 1)

    // Advance to t=6000 — past cooldown, breaker closes, fetcher succeeds
    clock.advance(3000)
    const cfg = await loader.load()
    assert.deepEqual(cfg, { theme: 'dark', version: 2 })
    assert.equal(world.fetchCount, 2, 'breaker closes after cooldown, fetcher succeeds')

    // Subsequent loads serve L1 cache — no new fetch
    const cfg2 = await loader.load()
    assert.deepEqual(cfg2, { theme: 'dark', version: 2 })
    assert.equal(world.fetchCount, 2)
  })
})

test('DST Strategy 1: configTtl stale-while-revalidate is deterministic', async () => {
  await withClock(async (clock) => {
    const rng = mulberry32(42)
    const bag = new PromiseBag()
    const fetcher = bag.makeFetcher()
    const loader = createConfigLoader(fetcher, {
      circuitBreakerCooldownMs: 0,
      configTtl: 1000, // 1 second freshness
    })

    // Initial load — fetcher trapped in bag
    const loadA = loader.load()
    await waitForBag(bag)
    assert.equal(bag.size, 1, 'initial load traps a fetch')

    // PRNG resolves it
    await bag.resolveOne(rng)
    const cfg = await loadA
    assert.deepEqual(cfg, { theme: 'dark', version: 1 })

    // Within TTL (t=500) — serves cached, no new fetch
    clock.advance(500)
    const cfg2 = await loader.load()
    assert.deepEqual(cfg2, { theme: 'dark', version: 1 })
    assert.equal(bag.size, 0, 'within TTL: no background refresh')

    // Past TTL (t=1100) — serves stale immediately, triggers background refresh
    clock.advance(600)
    const cfg3 = await loader.load()
    assert.deepEqual(cfg3, { theme: 'dark', version: 1 }, 'stale value served instantly')
    await waitForBag(bag)
    assert.equal(bag.size, 1, 'past TTL: background refresh traps a new fetch')

    // Resolve background refresh — updates cached to fresh value
    await bag.resolveOne(rng)

    // Next load gets fresh value (version 2)
    const cfg4 = await loader.load()
    assert.deepEqual(cfg4, { theme: 'dark', version: 2 }, 'fresh value after background refresh')
  })
})

test('DST Strategy 1: configTimeout fires deterministically via virtual setTimeout', async () => {
  await withClock(async (clock) => {
    const rng = mulberry32(7)
    const bag = new PromiseBag()
    const fetcher = bag.makeFetcher()
    const loader = createConfigLoader(fetcher, {
      circuitBreakerCooldownMs: 0,
      configTimeout: 500, // 500ms timeout
    })

    // Load — fetcher trapped in bag (won't resolve on its own)
    const loadPromise = loader.load()
    await waitForBag(bag)
    assert.equal(bag.size, 1, 'fetcher trapped in bag')

    // Advance clock past timeout — virtual setTimeout fires AbortController.abort
    clock.advance(600)
    await drainMicrotasks() // let the abort rejection propagate through microtasks

    // The load should reject with timeout error
    await assert.rejects(() => loadPromise, /timed out/)

    // The bag entry leaks — the test's PromiseBag fetcher doesn't respond to
    // AbortSignal (a real fetch() would cancel). Clean up manually.
    assert.equal(bag.size, 1, 'bag entry leaks (test fetcher ignores AbortSignal)')
    await bag.rejectOne(rng, new Error('aborted'))

    // Next request retries — new fetch trapped in bag
    const loadPromise2 = loader.load()
    await waitForBag(bag)
    assert.equal(bag.size, 1, 'retry creates new fetch')

    // Resolve before timeout — succeeds
    await bag.resolveOne(rng)
    const cfg = await loadPromise2
    assert.deepEqual(cfg, { theme: 'dark', version: 1 })
  })
})

// ── DST Strategy 2: Promise Bag tests ──────────────────────────────────

test('DST: timeout boundary — fetch resolves at timeout-1ms succeeds', async () => {
  await withClock(async (clock) => {
    const bag = new PromiseBag()
    const loader = createConfigLoader(bag.makeFetcher(), {
      circuitBreakerCooldownMs: 0,
      configTimeout: 500,
    })
    const loadPromise = loader.load()
    await waitForBag(bag)
    clock.advance(499)
    await bag.resolveOne(mulberry32(1), { theme: 'dark', version: 1 })
    const cfg = await loadPromise
    assert.deepEqual(cfg, { theme: 'dark', version: 1 })
  })
})

test('DST: timeout boundary — fetch resolves at timeout+1ms → timed out', async () => {
  await withClock(async (clock) => {
    const rng = mulberry32(2)
    const bag = new PromiseBag()
    const loader = createConfigLoader(bag.makeFetcher(), {
      circuitBreakerCooldownMs: 0,
      configTimeout: 500,
    })
    const loadPromise = loader.load()
    await waitForBag(bag)
    clock.advance(501)
    await drainMicrotasks()
    await assert.rejects(() => loadPromise, /timed out/)
    await bag.rejectOne(rng, new Error('aborted')) // test fetcher ignores AbortSignal
  })
})

test('DST: timeout boundary — resolve exactly at deadline → abort wins', async () => {
  await withClock(async (clock) => {
    const rng = mulberry32(3)
    const bag = new PromiseBag()
    const loader = createConfigLoader(bag.makeFetcher(), {
      circuitBreakerCooldownMs: 0,
      configTimeout: 500,
    })
    const loadPromise = loader.load()
    await waitForBag(bag)
    clock.advance(500)
    await drainMicrotasks()
    await assert.rejects(() => loadPromise, /timed out/)
    await bag.rejectOne(rng, new Error('aborted'))
  })
})
