import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../src/app.js'
import { createConfigLoader } from '../src/config.js'
import type { RequestContext } from '../src/types.js'
import { ensureLargeConfig, TestPage } from './large-config-utils.js'

const { config: largeConfig } = ensureLargeConfig()

// ═══════════════════════════════════════════════════════════════════════
//  11. configTimeout — AbortController wrapper
// ═══════════════════════════════════════════════════════════════════════

test('large-config: configTimeout rejects when fetcher is slow', async () => {
  const loader = createConfigLoader(
    async () => {
      await new Promise((r) => setTimeout(r, 200)) // slow
      return { theme: 'dark' }
    },
    { configTimeout: 50 }, // 50ms timeout
  )

  await assert.rejects(
    () => loader.load(),
    (err: Error) => {
      assert.ok(err.message.includes('timed out'), `message should mention timed out: ${err.message}`)
      assert.ok(err.message.includes('50ms'), `message should mention timeout duration: ${err.message}`)
      return true
    },
  )
})

test('large-config: configTimeout fast fetcher loads normally', async () => {
  const loader = createConfigLoader(
    async () => ({ theme: 'dark' }),
    { configTimeout: 5000 }, // 5s timeout — our fetcher is instant
  )

  const cfg = await loader.load()
  assert.deepEqual(cfg, { theme: 'dark' })
})

test('large-config: configTimeout not set loads normally (backward compat)', async () => {
  const loader = createConfigLoader(async () => largeConfig)

  const cfg = await loader.load()
  // SAFETY: cfg is AppConfig; catalog is the 15000-entry array the test builds.
  assert.equal((cfg as any).catalog.length, 15000)
})

test('large-config: configTimeout clears pending so retry works', async () => {
  let calls = 0
  const loader = createConfigLoader(
    async () => {
      calls++
      if (calls === 1) await new Promise((r) => setTimeout(r, 200)) // slow
      return { theme: 'dark' }
    },
    { configTimeout: 50, circuitBreakerCooldownMs: 0 },
  )

  // First call — timeout
  await assert.rejects(() => loader.load())
  assert.equal(calls, 1)

  // Second call — should retry (pending was cleared)
  const cfg = await loader.load()
  assert.equal(calls, 2)
  assert.deepEqual(cfg, { theme: 'dark' })
})

// ═══════════════════════════════════════════════════════════════════════
//  12. configSelector — selective /api/config response
// ═══════════════════════════════════════════════════════════════════════

test('large-config: configSelector filters /api/config response', async () => {
  const app = createApp({
    routes: [{ path: '/', component: TestPage }],
    configLoader: async () => largeConfig,
    configSelector: (cfg) => {
      // SAFETY: cfg is AppConfig; theme is a key the test's config sets.
      const theme = (cfg as any).theme
      // SAFETY: cfg is AppConfig; metadata is a key the test's config sets.
      const metadata = (cfg as any).metadata
      return { theme, metadata }
    },
  })

  const res = await app.fetch(new Request('http://localhost/api/config'))
  assert.equal(res.status, 200)

  const json: any = await res.json()
  // Should only have selected keys
  assert.ok(json.theme, 'theme should be present')
  assert.ok(json.metadata, 'metadata should be present')
  assert.ok(!json.catalog, 'catalog should NOT be in response')
  assert.ok(!json.features, 'features should NOT be in response')
  assert.equal(Object.keys(json).length, 2, 'should only have 2 selected keys')
})

test('large-config: configSelector omitted returns full config (backward compat)', async () => {
  const app = createApp({
    routes: [{ path: '/', component: TestPage }],
    configLoader: async () => largeConfig,
  })

  const res = await app.fetch(new Request('http://localhost/api/config'))
  assert.equal(res.status, 200)

  const json: any = await res.json()
  assert.ok(json.catalog, 'catalog should be present')
  assert.ok(json.features, 'features should be present')
  assert.ok(json.theme, 'theme should be present')
  assert.equal(json.catalog.length, 15000)
})

test('large-config: configSelector does NOT affect ctx.config in getData', async () => {
  const app = createApp({
    routes: [
      {
        path: '/',
        component: TestPage,
        getData: (ctx: RequestContext) => ({
          // SAFETY: ctx.config is AppConfig; catalog is the array the test builds.
          catalogCount: ((ctx.config as any)?.catalog ?? []).length,
        }),
      },
    ],
    configLoader: async () => largeConfig,
    // SAFETY: cfg is AppConfig; theme is the key the test's config sets.
    configSelector: (cfg) => ({ theme: (cfg as any).theme }), // only theme for TV
  })

  // SSR — getData should see full config
  const res = await app.fetch(
    new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0' } }),
  )
  assert.equal(res.status, 200)
  const html = await res.text()
  const dataMatch = html.match(/<script id="__DATA__" type="application\/json">([\s\S]*?)<\/script>/)
  assert.ok(dataMatch, '__DATA__ must exist')
  const data = JSON.parse(dataMatch![1])
  assert.equal(data.catalogCount, 15000, 'getData should see full config with catalog')

  // /api/config — should only have selected keys
  const apiRes = await app.fetch(new Request('http://localhost/api/config'))
  const apiJson: any = await apiRes.json()
  assert.ok(apiJson.theme, 'theme should be present')
  assert.ok(!apiJson.catalog, 'catalog should NOT be in /api/config')
})
