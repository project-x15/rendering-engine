import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConfigLoader } from '../src/config.js'
import { createRedisConfigStore, createValkeyConfigStore } from '../src/config-store-redis.js'
import { captureLogger } from './helpers.js'

/** In-memory stand-in for a connected Redis client. */
function createFakeRedis() {
  const data = new Map<string, string>()
  return {
    data,
    client: {
      get: async (key: string) => data.get(key) ?? null,
      set: async (key: string, value: string) => { data.set(key, value); return 'OK' },
    },
  }
}

test('redisStore: put then get round-trips the config', async () => {
  const { client } = createFakeRedis()
  const store = createRedisConfigStore({ client })
  await store.put('config', { theme: 'dark', shows: [1, 2] })
  assert.deepEqual(await store.get('config'), { theme: 'dark', shows: [1, 2] })
})

test('redisStore: keys carry the default prefix so apps on one instance do not collide', async () => {
  const { data, client } = createFakeRedis()
  await createRedisConfigStore({ client }).put('config', { v: 1 })
  assert.deepEqual([...data.keys()], ['x15:config'])
})

test('redisStore: a custom prefix replaces the default', async () => {
  const { data, client } = createFakeRedis()
  await createRedisConfigStore({ client, keyPrefix: 'app-b:' }).put('config', { v: 1 })
  assert.deepEqual([...data.keys()], ['app-b:config'])
})

test('redisStore: an absent key is a miss', async () => {
  const { client } = createFakeRedis()
  assert.equal(await createRedisConfigStore({ client }).get('never-written'), null)
})

test('redisStore: an empty value is a miss, not a JSON error', async () => {
  const { data, client } = createFakeRedis()
  data.set('x15:config', '')
  assert.equal(await createRedisConfigStore({ client }).get('config'), null)
})

test('redisStore: an unreadable value is a miss and is logged', async () => {
  const { data, client } = createFakeRedis()
  const { logger, logs } = captureLogger()
  data.set('x15:config', 'not json')
  assert.equal(await createRedisConfigStore({ client, logger }).get('config'), null)
  assert.equal(logs.length, 1)
  assert.match(logs[0].message, /Redis entry unreadable/)
})

test('redisStore: a binding that is not a client is rejected', () => {
  assert.throws(() => createRedisConfigStore({ client: {} }), /not a Redis client/)
  assert.throws(() => createRedisConfigStore({ client: undefined }), /not a Redis client/)
})

test('redisStore: a failed write surfaces to the loader, which logs it', async () => {
  const { logger, logs } = captureLogger()
  const loader = createConfigLoader(async () => ({ theme: 'dark' }), {
    logger,
    storeResolver: () => createRedisConfigStore({
      client: { get: async () => null, set: () => Promise.reject(new Error('READONLY')) },
      logger,
    }),
  })
  assert.deepEqual(await loader.load(), { theme: 'dark' })
  await new Promise((r) => setTimeout(r, 10))
  assert.match(logs[0].message, /L2 cache write failed/)
})

test('redisStore: loader survives an isolate restart through Redis', async () => {
  const { client } = createFakeRedis()
  let calls = 0
  const fetcher = async () => { calls++; return { theme: 'dark' } }
  const store = createRedisConfigStore({ client })

  await createConfigLoader(fetcher, { storeResolver: () => store }).load()
  assert.equal(calls, 1)

  // New loader = new isolate: L1 empty, Redis answers.
  assert.deepEqual(await createConfigLoader(fetcher, { storeResolver: () => store }).load(), { theme: 'dark' })
  assert.equal(calls, 1, 'Redis served the config, no refetch')
})

test('valkeyStore: same store, same behavior', async () => {
  const { data, client } = createFakeRedis()
  const store = createValkeyConfigStore({ client, keyPrefix: 'vk:' })
  await store.put('config', { theme: 'light' })
  assert.deepEqual(await store.get('config'), { theme: 'light' })
  assert.deepEqual([...data.keys()], ['vk:config'])
})
