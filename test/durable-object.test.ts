import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ConfigDurableObject } from '../src/durable-object.js'

const URL_ = 'https://config-store/config'

/**
 * Build a ConfigDurableObject over an in-memory storage map, mirroring the
 * DurableObjectStorage surface the class uses. No Worker runtime needed.
 */
function createObject() {
  const data = new Map<string, string>()
  const object = new ConfigDurableObject({
    storage: {
      get: async (key) => data.get(key),
      put: async (key, value) => { data.set(key, value) },
    },
  })
  const request = (method: string, body?: string) =>
    object.fetch(new Request(URL_, body === undefined ? { method } : { method, body }))
  return { data, object, request }
}

test('durableObject: PUT then GET returns the same document', async () => {
  const { request } = createObject()
  const json = JSON.stringify({ theme: 'dark', shows: [{ id: 1 }] })
  const put = await request('PUT', json)
  assert.equal(put.status, 204)

  const res = await request('GET')
  assert.equal(res.status, 200)
  assert.equal(await res.text(), json)
})

test('durableObject: empty config round-trips', async () => {
  const { request } = createObject()
  await request('PUT', '{}')
  const res = await request('GET')
  assert.equal(res.status, 200)
  assert.equal(await res.text(), '{}')
})

test('durableObject: cold object returns 404', async () => {
  const { request } = createObject()
  assert.equal((await request('GET')).status, 404)
})

test('durableObject: a config larger than one chunk is split and reassembled', async () => {
  const { data, request } = createObject()
  // 2.5MB of JSON, past the 512Ki-unit chunk size and past a single cache entry.
  const big = JSON.stringify({ blob: 'x'.repeat(2_500_000) })
  await request('PUT', big)

  const chunkKeys = [...data.keys()].filter((k) => k.startsWith('chunk:'))
  assert.ok(chunkKeys.length > 1, `expected multiple chunks, got ${chunkKeys.length}`)
  assert.ok(data.has('manifest'), 'manifest written')

  const res = await request('GET')
  assert.equal(res.status, 200)
  const body = await res.text()
  assert.equal(body.length, big.length)
  assert.equal(body, big, 'reassembled bytes are identical')
})

test('durableObject: non-ASCII content survives chunk boundaries', async () => {
  const { request } = createObject()
  // Astral-plane characters are surrogate pairs; splitting mid-pair would
  // corrupt the document on write.
  const json = JSON.stringify({ title: '\u{1F3AC} Shōgun — 将軍 '.repeat(60_000) })
  await request('PUT', json)
  const res = await request('GET')
  assert.equal(await res.text(), json)
})

test('durableObject: overwriting a smaller config keeps serving the new one', async () => {
  const { request } = createObject()
  await request('PUT', JSON.stringify({ blob: 'x'.repeat(1_200_000) }))
  await request('PUT', JSON.stringify({ small: true }))
  const res = await request('GET')
  assert.equal(await res.text(), JSON.stringify({ small: true }))
})

test('durableObject: a missing chunk reads as a miss, not a partial document', async () => {
  const { data, request } = createObject()
  await request('PUT', JSON.stringify({ blob: 'x'.repeat(1_200_000) }))
  data.delete('chunk:1')
  assert.equal((await request('GET')).status, 404)
})

test('durableObject: unsupported methods are rejected', async () => {
  const { request } = createObject()
  const res = await request('DELETE')
  assert.equal(res.status, 405)
})
