import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConfigLoader } from '../src/config.js'
import type { AppConfig } from '../src/types.js'
import { extractData } from './helpers.js'
import { ensureLargeConfig, makeApp } from './large-config-utils.js'

const { config: largeConfig } = ensureLargeConfig()

// ═══════════════════════════════════════════════════════════════════════
//  7. End-to-end: concurrent requests with large config
// ═══════════════════════════════════════════════════════════════════════

test('large-config: concurrent SSR + API + config with 3MB', async () => {
  let calls = 0
  const app = makeApp({
    configLoader: async () => { calls++; return largeConfig },
  })

  const batch = [
    // SSR page
    app.fetch(new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0' } })),
    // /api/config
    app.fetch(new Request('http://localhost/api/config')),
    // /api/data
    app.fetch(new Request('http://localhost/api/data/')),
    // /api/data with params
    app.fetch(new Request('http://localhost/api/data/show/99')),
    // Another SSR
    app.fetch(new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0)' } })),
    // Another /api/config
    app.fetch(new Request('http://localhost/api/config')),
  ]

  const responses = await Promise.all(batch)
  assert.equal(calls, 1, 'all concurrent requests must share one fetch')

  for (const r of responses) {
    assert.equal(r.status, 200, `status ${r.status}`)
  }

  // Verify SSR responses
  const ssrHtml = await responses[0].text()
  const ssrData = extractData(ssrHtml)
  assert.equal(ssrData.title, 'Home')
  assert.equal(ssrData.catalogCount, 15000)

  // Verify /api/config
  const configJson = await responses[1].json()
  assert.equal(configJson.catalog.length, 15000)

  // Verify /api/data
  const dataJson = await responses[2].json()
  assert.equal(dataJson.title, 'Home')
  assert.equal(dataJson.catalogCount, 15000)
  assert.ok(!dataJson.catalog, 'catalog must not leak into /api/data')
})

// ═══════════════════════════════════════════════════════════════════════
//  8. Edge cases
// ═══════════════════════════════════════════════════════════════════════

test('large-config: deeply nested config (10 levels) still works', async () => {
  // Build a deeply nested config
  let nested: AppConfig = {}
  let ptr = nested
  for (let i = 0; i < 10; i++) {
    ptr[`level${i}`] = { value: `depth-${i}`, data: largeConfig }
    // SAFETY: each level stores a nested object; we descend into it as AppConfig.
    ptr = ptr[`level${i}`] as AppConfig
  }

  const loader = createConfigLoader(async () => nested)
  const cfg = await loader.load()
  // SAFETY: cfg is AppConfig; the test builds 10 nested levels ending in a value string.
  assert.equal((cfg as any).level0.level1.level2.level3.level4.level5.level6.level7.level8.level9.value, 'depth-9')
})

test('large-config: config with null/undefined values survives round-trip', async () => {
  const config = {
    ...largeConfig,
    nullable: null,
    undef: undefined, // JSON.stringify drops undefined
    nested: { a: null, b: undefined },
  }

  const loader = createConfigLoader(async () => config)
  const cfg = await loader.load()
  const json = JSON.stringify(cfg)
  const parsed = JSON.parse(json)

  assert.equal(parsed.nullable, null)
  assert.ok(!('undef' in parsed), 'undefined keys are dropped by JSON.stringify')
  assert.equal(parsed.nested.a, null)
  assert.ok(!('b' in parsed.nested), 'nested undefined keys are dropped')
})

test('large-config: config with circular reference — L1 succeeds, L2 write fails gracefully', async () => {
  // The fetcher returns a circular object. JSON.stringify in storeInCacheApi
  // throws, but that call is fire-and-forget with .catch() — the error is
  // swallowed. L1 still gets the data because the fetcher succeeded.
  type CircularConfig = { data: AppConfig; self?: unknown }
  const circular: CircularConfig = { data: largeConfig }
  circular.self = circular

  let calls = 0
  const loader = createConfigLoader(async () => { calls++; return circular })

  // load() must succeed — the circular reference only breaks L2 serialization,
  // which is fire-and-forget. L1 holds the object directly (no serialization).
  const cfg = await loader.load()
  assert.equal(calls, 1)
  // SAFETY: cfg is AppConfig; data.catalog is the array the test builds.
  assert.equal((cfg as any).data.catalog.length, 15000)
  // SAFETY: cfg is AppConfig; self is the circular reference the test sets.
  assert.strictEqual((cfg as any).self, cfg, 'circular reference preserved in L1')

  // L1 cache hit — second load must not refetch
  const cfg2 = await loader.load()
  assert.equal(calls, 1)
  assert.strictEqual(cfg2, cfg)
})
