import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConfigLoader } from '../src/config.js'
import { createApp } from '../src/app.js'
import type { Route, RequestContext } from '../src/types.js'
import { extractData, extractDataJson } from './helpers.js'
import { ensureLargeConfig, makeApp, measureMs, TestPage } from './large-config-utils.js'

const { config: largeConfig, sizeBytes: configSizeBytes } = ensureLargeConfig()


// ── Build config once (ensureLargeConfig also asserts plausible size) ──

test('setup: build 3MB config and measure size', () => {
  const json = JSON.stringify(largeConfig)
  console.log(`  config object size: ${(configSizeBytes / 1024 / 1024).toFixed(2)} MB`)
  console.log(`  JSON string length: ${(json.length / 1024 / 1024).toFixed(2)} MB`)
  assert.ok(configSizeBytes >= 2_500_000, `config too small: ${configSizeBytes} bytes`)
  assert.ok(configSizeBytes <= 7_000_000, `config too large: ${configSizeBytes} bytes`)
})

// ═══════════════════════════════════════════════════════════════════════
//  1. Config loader — large payload
// ═══════════════════════════════════════════════════════════════════════

test('large-config: config loader handles 3MB payload', async () => {
  let calls = 0
  const loader = createConfigLoader(async () => { calls++; return largeConfig })

  const cfg = await loader.load()
  assert.equal(calls, 1)
  assert.equal(cfg, largeConfig) // same reference (L1)
  // SAFETY: cfg is AppConfig; metadata.version is the string the test's config sets.
  assert.equal((cfg as any).metadata.version, '3.0.0')
  // SAFETY: cfg is AppConfig; catalog is the 15000-entry array the test builds.
  assert.equal((cfg as any).catalog.length, 15000)
})

test('large-config: L1 cache returns same reference (no copy)', async () => {
  let calls = 0
  const loader = createConfigLoader(async () => { calls++; return largeConfig })

  const a = await loader.load()
  const b = await loader.load()
  const c = await loader.load()
  assert.equal(calls, 1)
  assert.strictEqual(a, b) // same object reference
  assert.strictEqual(b, c)
})

test('large-config: reset + reload refetches', async () => {
  let calls = 0
  const loader = createConfigLoader(async () => { calls++; return largeConfig })

  await loader.load()
  loader.reset()
  await loader.load()
  assert.equal(calls, 2)
})

test('large-config: concurrent dedup with large payload', async () => {
  let calls = 0
  const loader = createConfigLoader(async () => {
    calls++
    return largeConfig
  })

  const [a, b, c] = await Promise.all([loader.load(), loader.load(), loader.load()])
  assert.equal(calls, 1)
  assert.strictEqual(a, b)
  assert.strictEqual(b, c)
})

test('large-config: JSON.stringify timing baseline', () => {
  const ms = measureMs(() => JSON.stringify(largeConfig))
  console.log(`  JSON.stringify(3MB): ${ms.toFixed(1)}ms`)
  // On modern Node.js, 3MB stringify should be <50ms
  assert.ok(ms < 200, `stringify too slow: ${ms.toFixed(1)}ms`)
})

test('large-config: JSON.parse timing baseline', () => {
  const json = JSON.stringify(largeConfig)
  const ms = measureMs(() => JSON.parse(json))
  console.log(`  JSON.parse(3MB): ${ms.toFixed(1)}ms`)
  assert.ok(ms < 200, `parse too slow: ${ms.toFixed(1)}ms`)
})

// ═══════════════════════════════════════════════════════════════════════
//  2. /api/config — returns full 3MB
// ═══════════════════════════════════════════════════════════════════════

test('large-config: /api/config returns full 3MB payload', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/api/config'))
  assert.equal(res.status, 200)

  const body = await res.text()
  const bodyBytes = new TextEncoder().encode(body).length
  console.log(`  /api/config response: ${(bodyBytes / 1024 / 1024).toFixed(2)} MB`)

  // Should be close to the original config size
  assert.ok(bodyBytes >= configSizeBytes * 0.9, `response too small: ${bodyBytes} vs ${configSizeBytes}`)
  assert.ok(bodyBytes <= configSizeBytes * 1.1, `response too large: ${bodyBytes} vs ${configSizeBytes}`)

  // Verify content integrity
  const json = JSON.parse(body)
  assert.equal(json.metadata.version, '3.0.0')
  assert.equal(json.catalog.length, 15000)
  assert.equal(json.catalog[0].id, 'content-0')
  assert.equal(json.catalog[14999].id, 'content-14999')
})

test('large-config: /api/config cached across requests', async () => {
  let calls = 0
  const app = makeApp({
    configLoader: async () => { calls++; return largeConfig },
  })

  await app.fetch(new Request('http://localhost/api/config'))
  await app.fetch(new Request('http://localhost/api/config'))
  await app.fetch(new Request('http://localhost/api/config'))
  assert.equal(calls, 1)
})

// ═══════════════════════════════════════════════════════════════════════
//  3. SSR — __DATA__ must NOT contain full config
// ═══════════════════════════════════════════════════════════════════════

test('large-config: SSR __DATA__ stays small (config NOT inlined)', async () => {
  const app = makeApp()
  const res = await app.fetch(
    new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0' } }),
  )
  const html = await res.text()
  const data = extractData(html)

  // __DATA__ should only contain the getData return value, not the full config
  assert.equal(data.title, 'Home')
  assert.equal(data.theme, 'hsl(0, 50%, 40%)')
  assert.equal(data.catalogCount, 15000)

  // Verify __DATA__ is small (< 1KB for this simple getData)
  const dataMatch = html.match(/<script id="__DATA__" type="application\/json">([\s\S]*?)<\/script>/)
  assert.ok(dataMatch, '__DATA__ script tag must exist')
  const dataJson = dataMatch![1]
  assert.ok(dataJson.length < 1000, `__DATA__ too large: ${dataJson.length} bytes (config leaked into SSR!)`)
})

test('large-config: SSR with config-pass-through getData warns but works', async () => {
  // This simulates a getData that accidentally returns the full config
  const routes: Route[] = [
    {
      path: '/leak',
      component: TestPage,
      getData: (ctx: RequestContext) => ({
        title: 'Leaky',
        // App developer accidentally passes config through
        config: ctx.config,
      }),
    },
  ]
  const app = createApp({
    routes,
    configLoader: async () => largeConfig,
    maxDataSize: 10_000_000, // allow passthrough — default 512KB would catch this
  })
  const res = await app.fetch(
    new Request('http://localhost/leak', { headers: { 'user-agent': 'Mozilla/5.0' } }),
  )
  const html = await res.text()
  const data = extractData(html)

  assert.equal(data.title, 'Leaky')
  // The config IS in __DATA__ because getData returned it
  const dataMatch = html.match(/<script id="__DATA__" type="application\/json">([\s\S]*?)<\/script>/)
  assert.ok(dataMatch, '__DATA__ script tag must exist')
  const dataJson = dataMatch![1]
  const dataBytes = new TextEncoder().encode(dataJson).length
  console.log(`  SSR with config passthrough: __DATA__ = ${(dataBytes / 1024 / 1024).toFixed(2)} MB`)

  // This is the bloat scenario — warn if > 100KB
  if (dataBytes > 100_000) {
    console.log(`  ⚠️  WARNING: getData returned large config (${(dataBytes / 1024 / 1024).toFixed(2)} MB in __DATA__)`)
    console.log(`  ⚠️  This bloats every SSR response. Recommend getData returns only page-specific data.`)
  }
})

test('large-config: SSR with no getData still works (config not inlined)', async () => {
  const routes: Route[] = [
    { path: '/static', component: TestPage },
  ]
  const app = createApp({
    routes,
    configLoader: async () => largeConfig,
  })

  const res = await app.fetch(
    new Request('http://localhost/static', { headers: { 'user-agent': 'Mozilla/5.0' } }),
  )
  const html = await res.text()
  const data = extractDataJson(html)
  assert.deepEqual(data, {}) // no getData → {} in __DATA__
  assert.ok(html.includes('test')) // component rendered
})

// ═══════════════════════════════════════════════════════════════════════
//  4. /api/data/* — must NOT inline full config
// ═══════════════════════════════════════════════════════════════════════

test('large-config: /api/data returns only page data, not full config', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/api/data/'))
  const json: any = await res.json()

  // Should only contain getData return value
  assert.equal(json.title, 'Home')
  assert.equal(json.theme, 'hsl(0, 50%, 40%)')
  assert.equal(json.catalogCount, 15000)

  // Verify no config keys leaked
  assert.equal(Object.keys(json).length, 3, 'should only have 3 keys from getData')
  assert.ok(!json.catalog, 'catalog should not be in response')
  assert.ok(!json.features, 'features should not be in response')
})

test('large-config: /api/data with params still works', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/api/data/show/42'))
  const json: any = await res.json()

  assert.equal(json.id, '42')
  assert.equal(json.title, 'Show')
  assert.equal(Object.keys(json).length, 2) // only getData return
})
