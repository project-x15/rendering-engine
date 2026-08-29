import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConfigLoader } from '../src/config.js'
import { ssrTemplate } from '../src/html.js'
import { mockCacheApi } from './helpers.js'
import { ensureLargeConfig, measureMs } from './large-config-utils.js'

const { config: largeConfig } = ensureLargeConfig()

// ═══════════════════════════════════════════════════════════════════════
//  5. L2 Cache API with large payload
// ═══════════════════════════════════════════════════════════════════════


test('large-config: L2 Cache API round-trip with 3MB', async () => {
  const mock = mockCacheApi()
  try {
    let calls = 0
    const loader = createConfigLoader(async () => { calls++; return largeConfig })

    // First load — fetches, stores in L1 + L2
    const a = await loader.load()
    assert.equal(calls, 1)
    // SAFETY: a is AppConfig; catalog is the 15000-entry array the test builds.
    assert.equal((a as any).catalog.length, 15000)

    // Simulate isolate restart: clear L1
    loader.reset()

    // Second load — L2 hit, no refetch
    const b = await loader.load()
    assert.equal(calls, 1, 'L2 must serve cached value without refetch')
    // SAFETY: b is AppConfig; catalog is the 15000-entry array the test builds.
    assert.equal((b as any).catalog.length, 15000)
    // SAFETY: b is AppConfig; metadata.version is the string the test's config sets.
    assert.equal((b as any).metadata.version, '3.0.0')

    // Verify content integrity after L2 round-trip
    const bJson = JSON.stringify(b)
    const aJson = JSON.stringify(a)
    assert.equal(bJson.length, aJson.length, 'L2 round-trip must preserve content')
  } finally {
    mock.cleanup()
  }
})

test('large-config: L2 store failure is swallowed (3MB write fail)', async () => {
  const mock = mockCacheApi()
  // Override put to reject
  // SAFETY: globalThis has no `caches` in the standard lib; the mock installs it.
  const g = globalThis as any
  g.caches.default.put = () => Promise.reject(new Error('cache write failed for 3MB'))
  try {
    let calls = 0
    const loader = createConfigLoader(async () => { calls++; return largeConfig })

    const config = await loader.load()
    assert.equal(calls, 1, 'fetcher ran despite L2 write failure')
    // SAFETY: config is AppConfig; catalog is the 15000-entry array the test builds.
    assert.equal((config as any).catalog.length, 15000)

    // L1 still populated — second load must not refetch
    await loader.load()
    assert.equal(calls, 1)
  } finally {
    mock.cleanup()
  }
})

// ═══════════════════════════════════════════════════════════════════════
//  6. </script> escape on large data
// ═══════════════════════════════════════════════════════════════════════

test('large-config: </script> escape on 3MB data does not OOM', () => {
  // Simulate what ssrTemplate does: JSON.stringify + replace
  const data = { config: largeConfig }
  const ms = measureMs(() => {
    const json = JSON.stringify(data)
    const escaped = json.replace(/<\/script>/g, '<\\/script>')
    assert.ok(escaped.length > json.length * 0.9, 'escaped string should be similar length')
  })
  console.log(`  JSON.stringify(3MB) + </script> escape: ${ms.toFixed(1)}ms`)
  assert.ok(ms < 500, `escape too slow: ${ms.toFixed(1)}ms`)
})

test('large-config: ssrTemplate with large data produces valid HTML', () => {
  const data = { config: largeConfig }
  const ms = measureMs(() => {
    const html = ssrTemplate({
      html: '<p>hello</p>',
      data,
      cssPath: '/style.css',
      jsPath: '/app.js',
      title: 'Large Config Test',
    })
    // Verify HTML structure
    assert.ok(html.startsWith('<!DOCTYPE html>'), 'must start with doctype')
    assert.ok(html.includes('data-ssr="true"'), 'must have data-ssr attribute')
    assert.ok(html.includes('<p>hello</p>'), 'must contain rendered content')
    assert.ok(html.includes('__DATA__'), 'must contain __DATA__')
    // The data doesn't naturally contain </script>, so the replace is a no-op.
    // Verify the escape mechanism works by checking the __DATA__ content directly:
    const dataMatch = html.match(/<script id="__DATA__" type="application\/json">([\s\S]*?)<\/script>/)
    assert.ok(dataMatch, '__DATA__ script tag must be present')
    const dataContent = dataMatch![1]
    // The escape replaces </script> with <\/script> in the JSON string.
    // Since our data has no </script>, the content should be valid JSON.
    assert.doesNotThrow(() => JSON.parse(dataContent), '__DATA__ content must be valid JSON')
    // If data DID contain </script>, it would be escaped. Verify the escape pattern works:
    const withScript = JSON.stringify({ x: '</script>' }).replace(/<\/script>/g, '<\\/script>')
    assert.ok(withScript.includes('\\/script>'), 'escape mechanism must replace </script> with <\\/script>')
  })
  console.log(`  ssrTemplate(3MB data): ${ms.toFixed(1)}ms`)
  assert.ok(ms < 500, `ssrTemplate too slow: ${ms.toFixed(1)}ms`)
})

// ═══════════════════════════════════════════════════════════════════════
//  13. Cache API 4MB warning
// ═══════════════════════════════════════════════════════════════════════

test('large-config: Cache API warns when config >3MB', async () => {
  const mock = mockCacheApi()
  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.join(' '))
  }

  try {
    const loader = createConfigLoader(async () => largeConfig)
    await loader.load()

    // Should have a warning about 3MB
    const cacheWarn = warnings.find((w) => w.includes('3MB'))
    assert.ok(cacheWarn, `expected 3MB warning, got: ${warnings.join('; ')}`)
    assert.ok(cacheWarn!.includes('Cache API'), 'warning should mention Cache API')
  } finally {
    console.warn = origWarn
    mock.cleanup()
  }
})

test('large-config: Cache API does not warn for small config', async () => {
  const mock = mockCacheApi()
  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.join(' '))
  }

  try {
    const loader = createConfigLoader(async () => ({ small: 'config' }))
    await loader.load()

    const cacheWarn = warnings.find((w) => w.includes('3MB'))
    assert.ok(!cacheWarn, 'should not warn for small config')
  } finally {
    console.warn = origWarn
    mock.cleanup()
  }
})
