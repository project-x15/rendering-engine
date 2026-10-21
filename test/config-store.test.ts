import { test } from 'node:test'
import assert from 'node:assert/strict'
import { h } from 'preact'
import { createApp } from '../src/app.js'
import { createConfigLoader } from '../src/config.js'
import { createCacheApiStore, createDurableObjectConfigStore } from '../src/config-store.js'
import { ConfigDurableObject } from '../src/durable-object.js'
import * as engine from '../src/index.js'
import { createRedisConfigStore } from '../src/config-store-redis.js'
import { captureLogger, mockCacheApi } from './helpers.js'

// ── Cache API store ────────────────────────────────────────────────────

test('cacheApiStore: put then get round-trips the config', async () => {
  const mock = mockCacheApi()
  try {
    const store = createCacheApiStore()
    await store.put('k', { theme: 'dark', n: 1 })
    assert.deepEqual(await store.get('k'), { theme: 'dark', n: 1 })
  } finally {
    mock.cleanup()
  }
})

test('cacheApiStore: without a cache global, get is a miss and put is a no-op', async () => {
  // SAFETY: deleting the global simulates Node/Bun and celld's no-op cache.
  delete (globalThis as any).caches
  const store = createCacheApiStore()
  await store.put('k', { theme: 'dark' })
  assert.equal(await store.get('k'), null)
})

/** Serve raw bytes from the mocked cache, as a truncated entry would. */
function serveRawCacheEntry(raw: string): void {
  // SAFETY: mockCacheApi installs the global cache; overriding match simulates
  // a corrupt entry without standing up a second Cache implementation.
  (globalThis as any).caches.default.match = () => Promise.resolve(new Response(raw))
}

test('cacheApiStore: unreadable entry is treated as a miss, not a throw', async () => {
  const mock = mockCacheApi()
  const { logger, logs } = captureLogger()
  try {
    serveRawCacheEntry('not json')
    const store = createCacheApiStore({ logger })
    assert.equal(await store.get('k'), null)
    assert.equal(logs.length, 1)
    assert.match(logs[0].message, /L2 cache entry unreadable/)
  } finally {
    mock.cleanup()
  }
})

// ── Durable Object store client ────────────────────────────────────────

/** Namespace + object pair backed by one in-memory storage, as in a Worker. */
function createFakeNamespace() {
  const objects = new Map<string, ConfigDurableObject>()
  return {
    idFromName: (name: string) => name,
    get: (id: { toString: () => string }) => {
      const name = String(id)
      let object = objects.get(name)
      if (!object) {
        const data = new Map<string, string>()
        object = new ConfigDurableObject({
          storage: {
            get: async (key) => data.get(key),
            put: async (key, value) => { data.set(key, value) },
          },
        })
        objects.set(name, object)
      }
      return { fetch: (url: string, init?: { method?: string; body?: string }) => object.fetch(new Request(url, init)) }
    },
  }
}

test('durableObjectStore: put then get round-trips through the object', async () => {
  const store = createDurableObjectConfigStore({ namespace: createFakeNamespace() })
  await store.put('https://x15-engine/config', { theme: 'light', shows: ['a', 'b'] })
  assert.deepEqual(await store.get('https://x15-engine/config'), { theme: 'light', shows: ['a', 'b'] })
})

test('durableObjectStore: cold object reads as a miss', async () => {
  const store = createDurableObjectConfigStore({ namespace: createFakeNamespace() })
  assert.equal(await store.get('never-written'), null)
})

test('durableObjectStore: separate cache keys use separate objects', async () => {
  const namespace = createFakeNamespace()
  const store = createDurableObjectConfigStore({ namespace })
  await store.put('a', { v: 1 })
  await store.put('b', { v: 2 })
  assert.deepEqual(await store.get('a'), { v: 1 })
  assert.deepEqual(await store.get('b'), { v: 2 })
})

test('durableObjectStore: rejects a binding that is not a namespace', () => {
  assert.throws(
    () => createDurableObjectConfigStore({ namespace: {} }),
    /not a Durable Object namespace/,
  )
})

test('durableObjectStore: a failing GET surfaces as an error', async () => {
  const namespace = {
    idFromName: (name: string) => name,
    get: () => ({ fetch: () => Promise.resolve(new Response('boom', { status: 500 })) }),
  }
  const store = createDurableObjectConfigStore({ namespace })
  await assert.rejects(() => store.get('k'), /GET failed with 500/)
})

// ── Loader with a custom store ─────────────────────────────────────────

function createCountingStore(initial: { value: any } | null) {
  const state = { value: initial?.value ?? null, puts: 0 }
  return {
    state,
    store: {
      get: async () => state.value,
      put: async (_key: string, value: any) => { state.value = value; state.puts++ },
    },
  }
}

test('configLoader: custom store survives a simulated isolate restart', async () => {
  const { state, store } = createCountingStore(null)
  let calls = 0
  const fetcher = async () => { calls++; return { theme: 'dark' } }

  await createConfigLoader(fetcher, { storeResolver: () => store }).load()
  assert.equal(calls, 1)
  assert.equal(state.puts, 1)

  // New loader = new isolate: L1 empty, only the store can serve.
  const restarted = createConfigLoader(fetcher, { storeResolver: () => store })
  assert.deepEqual(await restarted.load(), { theme: 'dark' })
  assert.equal(calls, 1, 'store served the config, no refetch')
})

test('configLoader: storeResolver returning null leaves L1-only behavior', async () => {
  let calls = 0
  const loader = createConfigLoader(async () => { calls++; return { v: calls } }, {
    storeResolver: () => null,
  })
  await loader.load()
  loader.reset()
  await loader.load()
  assert.equal(calls, 2, 'no L2, so reset forces a refetch')
})

test('configLoader: resolver receives the env passed to load()', async () => {
  const seen: unknown[] = []
  const { store } = createCountingStore(null)
  const loader = createConfigLoader(async () => ({ v: 1 }), {
    storeResolver: (env) => { seen.push(env); return store },
  })
  await loader.load({ X15_CONFIG: 'binding' })
  assert.deepEqual(seen[0], { X15_CONFIG: 'binding' })
})

test('configLoader: a failing store read is a miss, not a failed load', async () => {
  const { logger, logs } = captureLogger()
  let calls = 0
  const loader = createConfigLoader(async () => { calls++; return { theme: 'dark' } }, {
    storeResolver: () => ({ get: () => Promise.reject(new Error('do down')), put: async () => {} }),
    logger,
  })
  assert.deepEqual(await loader.load(), { theme: 'dark' })
  assert.equal(calls, 1, 'fetcher ran after the store read failed')
  assert.equal(logs.length, 1)
  assert.match(logs[0].message, /L2 read failed/)
})

test('configLoader: a failing store write does not fail the load', async () => {
  const { logger, logs } = captureLogger()
  const loader = createConfigLoader(async () => ({ theme: 'dark' }), {
    storeResolver: () => ({ get: async () => null, put: () => Promise.reject(new Error('quota')) }),
    logger,
  })
  assert.deepEqual(await loader.load(), { theme: 'dark' })
  await new Promise((r) => setTimeout(r, 10))
  assert.match(logs[0].message, /L2 cache write failed/)
})

// ── createApp wiring ───────────────────────────────────────────────────

test('createApp: configStore is resolved per request and survives a restart', async () => {
  const { state, store } = createCountingStore(null)
  let calls = 0
  const options = {
    routes: [{ path: '/', component: () => h('div', null, 'home') }],
    configLoader: async () => { calls++; return { theme: 'dark' } },
    configStore: () => store,
  }

  const first = await createApp(options).request('/api/config')
  assert.deepEqual(await first.json(), { theme: 'dark' })
  assert.equal(calls, 1)
  assert.equal(state.puts, 1)

  // Second app instance = new isolate: L1 empty, the store answers.
  const second = await createApp(options).request('/api/config')
  assert.deepEqual(await second.json(), { theme: 'dark' })
  assert.equal(calls, 1, 'store served the config, no refetch')
})

test('createApp: configStore receives the request bindings', async () => {
  const seen: unknown[] = []
  const { store } = createCountingStore(null)
  const app = createApp({
    routes: [{ path: '/', component: () => h('div', null, 'home') }],
    configLoader: async () => ({ theme: 'dark' }),
    configStore: (env) => { seen.push(env); return store },
  })
  await app.request('/api/config')
  assert.equal(seen.length, 1, 'resolver runs once per load')
  // Node has no bindings, so the engine hands the resolver an empty object.
  assert.deepEqual(seen[0], {})
})

test('root export: every store ships from the package root', () => {
  assert.equal(engine.createCacheApiStore, createCacheApiStore)
  assert.equal(engine.createDurableObjectConfigStore, createDurableObjectConfigStore)
  assert.equal(engine.createValkeyConfigStore, createRedisConfigStore)
  // The Durable Object class stays off the root so Node and Bun builds stay clean.
  assert.equal('ConfigDurableObject' in engine, false)
})
