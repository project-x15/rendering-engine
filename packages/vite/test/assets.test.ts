import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  resolveAssets,
  virtualAssetsSource,
  VIRTUAL_ASSETS_ID,
} from '../src/assets.js'
import {
  resolveDevAsset,
  EMPTY_CSS_PATH,
  TV_LOADER_PATH,
  WEB_LOADER_PATH,
} from '../src/dev-assets.js'
import { resolveOptions } from '../src/options.js'

const root = path.resolve('/tmp/x15-root')
const options = resolveOptions({
  server: './server.tsx',
  web: './client.tsx',
  tv: './tv.tsx',
})

test('assets: dev without CSS uses empty stylesheet endpoints', () => {
  const assets = resolveAssets({ dev: true })
  assert.deepEqual(assets, {
    isDev: true,
    webJsPath: WEB_LOADER_PATH,
    webCssPath: EMPTY_CSS_PATH,
    tvJsPath: TV_LOADER_PATH,
    tvCssPath: EMPTY_CSS_PATH,
  })
})

test('assets: dev keeps explicit CSS URLs', () => {
  const assets = resolveAssets({
    dev: true,
    webCss: '/src/web.css',
    tvCss: '/src/tv.css',
  })
  assert.equal(assets.webCssPath, '/src/web.css')
  assert.equal(assets.tvCssPath, '/src/tv.css')
})

test('assets: builds use stable engine paths', () => {
  const assets = resolveAssets({ dev: false })
  assert.deepEqual(assets, {
    isDev: false,
    webJsPath: '/web/assets/client.js',
    webCssPath: '/web/assets/style.css',
    tvJsPath: '/tv/assets/app.js',
    tvCssPath: '/tv/assets/style.css',
  })
})

test('assets: virtual module exports the resolved paths', () => {
  const source = virtualAssetsSource(resolveAssets({ dev: true }))
  assert.equal(VIRTUAL_ASSETS_ID, 'virtual:x15/assets')
  assert.match(source, /export const isDev = true/)
  assert.match(source, /"webJsPath":"\/@x15\/web\.js"/)
  assert.match(source, /"tvJsPath":"\/@x15\/tv\.js"/)
})

test('dev assets: loaders import the entry through a JSON-quoted URL', () => {
  const web = resolveDevAsset(WEB_LOADER_PATH, root, options)
  const tv = resolveDevAsset(TV_LOADER_PATH, root, options)
  assert.deepEqual(web, { type: 'text/javascript', body: 'import("/client.tsx")\n' })
  assert.deepEqual(tv, { type: 'text/javascript', body: 'import("/tv.tsx")\n' })
})

test('dev assets: empty stylesheet is served as CSS', () => {
  const empty = resolveDevAsset(EMPTY_CSS_PATH, root, options)
  assert.deepEqual(empty, { type: 'text/css', body: '' })
})

test('dev assets: unknown paths fall through', () => {
  assert.equal(resolveDevAsset('/index.html', root, options), null)
  assert.equal(resolveDevAsset('/@x15/nope.js', root, options), null)
})

test('dev assets: entries outside the Vite root are rejected', () => {
  assert.throws(
    () => resolveDevAsset(WEB_LOADER_PATH, root, { ...options, web: '../client.tsx' }),
    /inside the Vite root/,
  )
})
