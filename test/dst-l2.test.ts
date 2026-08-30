import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConfigLoader } from '../src/config.js'
import { mockCacheApi } from './helpers.js'
import {
  makeFetcher,
  type World,
} from './dst/index.js'

// ── L2 (Cache API) determinism ──────────────────────────────────────────

test('DST: L2 cache survives isolate restart deterministically', async () => {
  const mock = mockCacheApi()
  try {
    const world: World = { fetchCount: 0, failNext: false, loaded: false, beforeRenderCalls: 0 }
    const fetcher = makeFetcher(world)
    const loader = createConfigLoader(fetcher)

    const a = await loader.load()
    assert.deepEqual(a, { theme: 'dark', version: 1 })
    assert.equal(world.fetchCount, 1)

    loader.reset()

    const b = await loader.load()
    assert.deepEqual(b, { theme: 'dark', version: 1 })
    assert.equal(world.fetchCount, 1, 'L2 must serve the cached value without refetch')

    const c = await loader.load()
    assert.deepEqual(c, { theme: 'dark', version: 1 })
    assert.equal(world.fetchCount, 1)
  } finally {
    mock.cleanup()
  }
})

test('DST: L2 absent — reset forces refetch (Node.js path)', async () => {
  // SAFETY: globalThis.caches is the standard Cache API (Workers/Node 18+);
  // deleting it simulates an environment without L2 persistence.
  delete (globalThis as any).caches
  const world: World = { fetchCount: 0, failNext: false, loaded: false, beforeRenderCalls: 0 }
  const fetcher = makeFetcher(world)
  const loader = createConfigLoader(fetcher)

  await loader.load()
  assert.equal(world.fetchCount, 1)
  loader.reset()
  await loader.load()
  assert.equal(world.fetchCount, 2, 'without L2, reset forces a refetch')
})

// ── DST Strategy 1: Virtual Clock tests ──────────────────────────────
// The existing test hardcodes circuitBreakerCooldownMs: 0 and never sets
// configTtl or configTimeout, sidestepping all Date.now()/setTimeout code
// paths. These tests use VirtualClock to exercise them deterministically.

test('DST: L2 corruption — garbage cache entry falls through to origin refetch', async () => {
  // SAFETY: globalThis.caches is the standard Cache API; replacing it with a
  // stub whose match() returns garbage simulates a corrupt L2 store.
  (globalThis as any).caches = {
    default: {
      match: () => Promise.resolve(new Response('not json{')),
      put: () => Promise.resolve(),
    },
  }
  try {
    const world: World = { fetchCount: 0, failNext: false, loaded: false, beforeRenderCalls: 0 }
    const loader = createConfigLoader(makeFetcher(world))
    // Corrupt L2 = cache miss: loader falls through to the fetcher, never
    // serves garbage, never trips the breaker on the same bad bytes.
    const cfg = await loader.load()
    assert.deepEqual(cfg, { theme: 'dark', version: 1 })
    assert.equal(world.fetchCount, 1, 'origin fetch ran exactly once')
    assert.deepEqual(await loader.load(), { theme: 'dark', version: 1 }, 'L1 hit after recovery')
    assert.equal(world.fetchCount, 1)
  } finally {
    // SAFETY: globalThis.caches is the standard Cache API (Workers/Node 18+);
    // deleting it restores the environment after the corrupt-L2 simulation.
    delete (globalThis as any).caches
  }
})
