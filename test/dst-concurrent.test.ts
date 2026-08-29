import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConfigLoader } from '../src/config.js'
import { extractDataJson } from './helpers.js'
import {
  simulate, buildRun, simulateConcurrent,
  genOpsWithBatches, mulberry32,
  withClock, PromiseBag, waitForBag,
} from './dst/index.js'
import { assertTracesIdentical, sweepBudget } from './dst-shrink.js'

test('DST: config dedup — concurrent config-touching requests share one fetch', async () => {
  const { app, world } = buildRun()
  // Fire a batch of identical /api/config requests concurrently right after
  // creation (L1 empty). Dedup must collapse them to a single fetcher call.
  const N = 16
  const reqs = Array.from({ length: N }, () => new Request('http://localhost/api/config'))
  const responses = await Promise.all(reqs.map((r) => app.fetch(r)))
  assert.equal(world.fetchCount, 1, `${N} concurrent /api/config must dedup to 1 fetch`)
  const bodies = await Promise.all(responses.map((r) => r.json()))
  for (const b of bodies) assert.deepEqual(b, { theme: 'dark', version: 1 })
})

test('DST: concurrent mixed batch after reset — single fetch, consistent config', async () => {
  const { app, world } = buildRun()
  await app.fetch(new Request('http://localhost/api/config'))
  assert.equal(world.fetchCount, 1)
  // Reset L1 by rebuilding world? The app's loader is internal; to clear L1
  // we rebuild a fresh app (isolate-restart semantics).
  const { app: app2, world: world2 } = buildRun()
  const batch = [
    app2.fetch(new Request('http://localhost/api/config')),
    app2.fetch(new Request('http://localhost/api/data/show/42')),
    app2.fetch(new Request('http://localhost/api/config')),
    app2.fetch(new Request('http://localhost/api/data/browse')), // no-op: /browse has no :id but matches
    app2.fetch(new Request('http://localhost/api/data/')), // matches /
    app2.fetch(new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0' } })), // SSR
    app2.fetch(new Request('http://localhost/api/config')),
  ] as const
  const responses = await Promise.all(batch)
  assert.equal(world2.fetchCount, 1, 'all concurrent requests must share one fetch')
  const ssr = await responses[5].text()
  // SAFETY: the SSR __DATA__ payload is a JSON object carrying version/theme;
  // extractDataJson returns JsonValue, so we assert the object shape.
  const data = extractDataJson(ssr) as { version: number; theme: string }
  assert.equal(data.version, 1, 'SSR must observe config version 1')
  assert.equal(data.theme, 'dark')
  for (const r of responses) assert.ok(r.status === 200, `status ${r.status}`)
})

// ── DST Strategy 2: Promise Bag tests ──────────────────────────────────

test('DST Strategy 2: concurrent dedup — 4 loads share 1 fetch, PRNG resolves it', async () => {
  await withClock(async () => {
    const seed = 0xdead1
    const rng1 = mulberry32(seed)
    const rng2 = mulberry32(seed)

    // Run 1
    const bag1 = new PromiseBag()
    const loader1 = createConfigLoader(bag1.makeFetcher(), { circuitBreakerCooldownMs: 0 })
    const loads1 = [loader1.load(), loader1.load(), loader1.load(), loader1.load()]
    await waitForBag(bag1)
    assert.equal(bag1.size, 1, 'dedup: 4 concurrent loads → 1 fetch in bag')
    await bag1.resolveOne(rng1)
    const results1 = await Promise.all(loads1)

    // Run 2 — same seed, must produce same result
    const bag2 = new PromiseBag()
    const loader2 = createConfigLoader(bag2.makeFetcher(), { circuitBreakerCooldownMs: 0 })
    const loads2 = [loader2.load(), loader2.load(), loader2.load(), loader2.load()]
    await waitForBag(bag2)
    assert.equal(bag2.size, 1)
    await bag2.resolveOne(rng2)
    const results2 = await Promise.all(loads2)

    for (const r of results1) assert.deepEqual(r, { theme: 'dark', version: 1 })
    for (const r of results2) assert.deepEqual(r, { theme: 'dark', version: 1 })
    assert.deepEqual(results1, results2, 'same seed → identical results')
  })
})

test('DST: reset during in-flight fetch — stale config must not overwrite fresh', async () => {
  // Regression guard: reset() increments a generation counter that invalidates
  // in-flight IIFEs. Before the fix, a stale fetch could overwrite cached after
  // reset. Now the generation check prevents it — regardless of resolution order.
  await withClock(async () => {
    const bag = new PromiseBag()
    const loader = createConfigLoader(bag.makeFetcher(), { circuitBreakerCooldownMs: 0 })

    // Load A starts → fetch trapped at bag index 0 (stale)
    const loadAPromise = loader.load()
    await waitForBag(bag)
    assert.equal(bag.size, 1)

    // Reset while fetch A is in-flight — generation++ invalidates A's IIFE
    loader.reset()

    // Load B starts → new fetch trapped at bag index 1 (fresh)
    const loadBPromise = loader.load()
    await waitForBag(bag, 2) // wait for BOTH entries (A's is still pending)
    assert.equal(bag.size, 2, 'reset + new load creates second in-flight fetch')

    // Resolve B (fresh) first, then A (stale) second.
    // A's IIFE resumes but the generation check (myGen !== generation) prevents
    // it from writing cached. B's IIFE already set cached = version 2.
    await bag.resolveByIndex(1, { theme: 'dark', version: 2 })
    await bag.resolveByIndex(0, { theme: 'dark', version: 1 })
    await Promise.allSettled([loadAPromise, loadBPromise])

    const final = await loader.load()
    assert.equal(
      final.version, 2,
      'fresh config must win after reset — generation guard prevents stale overwrite',
    )
  })
})

// ── Concurrent simulation (Strategy 2 integrated into the harness) ─────
// The sequential simulate() never has two requests in flight at once. This
// function fires a batch of N requests concurrently through the full app
// (routes, mode detection, SSR, error paths), traps their config fetcher calls
// in a PromiseBag, and uses the PRNG to control resolution order. The existing
// invariant checks (reference model, __DATA__ shape, SSR/CSR invariants) run
// against every concurrent batch — the harness itself is now concurrency-aware.


test('DST: concurrent simulation — PRNG-controlled resolution, reproducible across seeds', async () => {
  await withClock(async () => {
    const seeds = [1, 2, 3, 7, 42, 100, 256, 777, 1337, 47806]
    for (const seed of seeds) {
    const run1 = await simulateConcurrent(8, seed)
      const run2 = await simulateConcurrent(8, seed)
      assertTracesIdentical(
        run1.steps, run2.steps,
        `seed ${seed}: concurrent`,
      )
      assert.equal(run1.fetchCount, 1, `seed ${seed}: dedup → 1 fetch for batch of 8`)
    }
  })
})

// ── Full Determinism ──────────────────────────────────────────────────
// The existing reproducibility tests compare Step traces but NOT logs.
// Logs include request IDs (crypto.randomUUID) and duration measurements
// (performance.now), both of which are live entropy sources. With the
// VirtualClock, even logs become byte-identical across runs.

// ── Bug discovery sweep (the real DST) ────────────────────────────────
// This is where DST earns its keep. Instead of confirming bugs we already
// know about, this sweep explores the state space by mixing sequential ops
// (resets, failures, page/api/config requests) with concurrent batches
// (3-8 sub-ops fired simultaneously, PRNG controls resolution order).
//
// The reference model predicts the intended behavior. The implementation
// processes batch sub-ops concurrently with PRNG-controlled I/O resolution.
// If any interleaving produces a response the model doesn't predict, the
// test fails — and we've discovered a bug we didn't know existed.
//
// The generation counter fix in config.ts is exercised here: batches that
// fire after a reset have L1 empty, triggering a dedup fetch. If the fix
// were removed, some seeds would produce stale-config responses and the
// model would catch the discrepancy.

test('DST: bug discovery sweep — concurrent batches + sequential ops across 50 seeds', async () => {
  const { seedCount, opCount } = sweepBudget()
  const sweepSeeds = Array.from({ length: seedCount }, (_, i) => (i + 1) * 1013)
  const batchOpCount = Math.max(100, Math.floor(opCount / 2))
  let totalOps = 0
  for (const seed of sweepSeeds) {
    const ops = genOpsWithBatches(mulberry32(seed), batchOpCount)
    // Run twice — reproducibility check (same seed => identical trace),
    // with first-divergence reporting instead of a full-array dump
    const run1 = await simulate(ops)
    const run2 = await simulate(ops)
    assertTracesIdentical(run1.steps, run2.steps, `seed ${seed}`)
    totalOps += ops.length
  }
  assert.ok(totalOps >= sweepSeeds.length * 100 * 0.9, `exercised ${totalOps} ops across ${sweepSeeds.length} seeds`)
})

// ── Shrinking helper (not a test; documents reproducibility on failure) ─
// If a DST test fails, copy the failing seed and op count here to reproduce:
//
//   test('DST repro: seed 0xXXXX, N ops', async () => {
//     const ops = genOps(mulberry32(0xXXXX), N)
//     console.log(JSON.stringify(ops, null, 2))
//     await simulate(ops)
//   })
