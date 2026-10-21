import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveOptions } from '../src/options.js'

test('options: conventional entries are the default', () => {
  const options = resolveOptions()
  assert.equal(options.server, './src/server.tsx')
  assert.equal(options.web, './src/client.tsx')
  assert.equal(options.tv, './src/tv.tsx')
  assert.equal(options.outDir, 'dist')
  assert.equal(options.preact, true)
  assert.deepEqual(options.dev, {})
  assert.equal(options.webCss, undefined)
  assert.equal(options.tvCss, undefined)
})

test('options: overrides keep entries and CSS together', () => {
  const options = resolveOptions({
    server: './app/server.tsx',
    web: './app/client.tsx',
    tv: './app/tv.tsx',
    css: { web: './app/web.css', tv: './app/tv.css' },
    outDir: 'build',
    preact: false,
    dev: { injectClientScript: false },
  })
  assert.equal(options.server, './app/server.tsx')
  assert.equal(options.web, './app/client.tsx')
  assert.equal(options.tv, './app/tv.tsx')
  assert.equal(options.webCss, './app/web.css')
  assert.equal(options.tvCss, './app/tv.css')
  assert.equal(options.outDir, 'build')
  assert.equal(options.preact, false)
  assert.equal(options.dev.injectClientScript, false)
})

test('options: preact preset options pass through', () => {
  const options = resolveOptions({ preact: { devtoolsInProd: true } })
  assert.deepEqual(options.preact, { devtoolsInProd: true })
})
