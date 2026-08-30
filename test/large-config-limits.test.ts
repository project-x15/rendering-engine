import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from '../src/app.js'
import { createConfigLoader } from '../src/config.js'
import type { Route } from '../src/types.js'
import { extractData } from './helpers.js'
import { ensureLargeConfig, TestPage } from './large-config-utils.js'

const { config: largeConfig } = ensureLargeConfig()

// ═══════════════════════════════════════════════════════════════════════
//  9. maxDataSize hard cap
// ═══════════════════════════════════════════════════════════════════════

test('large-config: maxDataSize throws when __DATA__ exceeds limit', async () => {
  const routes: Route[] = [
    {
      path: '/big',
      component: TestPage,
      getData: () => ({ big: largeConfig }), // intentionally large
    },
  ]
  const app = createApp({
    routes,
    configLoader: async () => ({}),
    maxDataSize: 1024, // 1KB limit — our data is 6MB, should throw
  })

  // The throw from ssrTemplate is caught by the engine's error handler,
  // which renders the fallback page — the size detail goes to logs, the
  // __DATA__ carries the generic message.
  const res = await app.fetch(
    new Request('http://localhost/big', { headers: { 'user-agent': 'Mozilla/5.0' } }),
  )
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.ok(html.includes('__DATA__'), 'error fallback must still produce __DATA__')
  assert.ok(!html.includes('exceeds limit'), 'size-error detail must not reach the client')
  // Error is in __DATA__, not as raw HTML
  const data = extractData(html)
  // SAFETY: the engine serializes the sanitized error message in __DATA__.
  assert.equal(data.error, 'Internal Server Error')
})

test('large-config: maxDataSize allows small __DATA__ through', async () => {
  const routes: Route[] = [
    {
      path: '/small',
      component: TestPage,
      getData: () => ({ title: 'small', count: 42 }),
    },
  ]
  const app = createApp({
    routes,
    configLoader: async () => ({}),
    maxDataSize: 1024, // 1KB limit — our data is tiny, should pass
  })

  const res = await app.fetch(
    new Request('http://localhost/small', { headers: { 'user-agent': 'Mozilla/5.0' } }),
  )
  assert.equal(res.status, 200)
  const html = await res.text()
  assert.ok(html.includes('__DATA__'))
  assert.ok(html.includes('"title"'))
})

test('large-config: maxDataSize error path also checked (onError fallback)', async () => {
  // When getData throws AND the error data exceeds maxDataSize, the error
  // path should also enforce the limit. The throw from ssrTemplate inside
  // the .catch() handler is unhandled — Hono returns 500.
  const routes: Route[] = [
    {
      path: '/fail-big',
      component: TestPage,
      getData: () => { throw new Error('boom') },
      onError: () => ({ big: largeConfig }), // error data is large
    },
  ]
  const app = createApp({
    routes,
    configLoader: async () => ({}),
    maxDataSize: 1024,
  })

  const res = await app.fetch(
    new Request('http://localhost/fail-big', { headers: { 'user-agent': 'Mozilla/5.0' } }),
  )
  assert.equal(res.status, 500)
  const body = await res.text()
  // Hono's default error handler returns 'Internal Server Error'
  assert.ok(body.length > 0)
})

// ═══════════════════════════════════════════════════════════════════════
//  10. maxConfigSize — hard cap on config fetch
// ═══════════════════════════════════════════════════════════════════════

test('large-config: maxConfigSize exceeded rejects with size error', async () => {
  const loader = createConfigLoader(async () => largeConfig, {
    maxConfigSize: 1024, // 1KB — our config is ~3MB, should reject
  })

  await assert.rejects(
    () => loader.load(),
    (err: Error) => {
      assert.ok(err.message.includes('exceeds'), `message should mention exceeds: ${err.message}`)
      assert.ok(err.message.includes('maxConfigSize'), `message should mention maxConfigSize: ${err.message}`)
      assert.ok(err.message.includes('bytes'), `message should include byte count: ${err.message}`)
      return true
    },
  )
})

test('large-config: maxConfigSize under limit loads normally', async () => {
  const loader = createConfigLoader(async () => ({ small: 'config' }), {
    maxConfigSize: 1_000_000, // 1MB — our config is tiny, should pass
  })

  const cfg = await loader.load()
  assert.deepEqual(cfg, { small: 'config' })
})

test('large-config: maxConfigSize not set loads normally (backward compat)', async () => {
  const loader = createConfigLoader(async () => largeConfig)

  const cfg = await loader.load()
  // SAFETY: cfg is AppConfig; catalog is the 15000-entry array the test builds.
  assert.equal((cfg as any).catalog.length, 15000)
})

test('large-config: maxConfigSize error clears pending so retry works', async () => {
  let calls = 0
  const loader = createConfigLoader(async () => {
    calls++
    if (calls === 1) return largeConfig // too big
    return { small: 'config' } // small enough
  }, {
    maxConfigSize: 1024,
    circuitBreakerCooldownMs: 0,
  })

  // First call — rejected (config too big)
  await assert.rejects(() => loader.load())
  assert.equal(calls, 1)

  // Second call — should retry (pending was cleared)
  const cfg = await loader.load()
  assert.equal(calls, 2)
  assert.deepEqual(cfg, { small: 'config' })
})
