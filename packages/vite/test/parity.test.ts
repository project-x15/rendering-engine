import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createServer, type ViteDevServer } from 'vite'
import type { Logger } from '@project-x15/rendering-engine'
import { x15 } from '../src/index.js'
import { resolveAssets } from '../src/assets.js'
import { createFixtureApp } from './fixture/app.js'

const fixtureRoot = fileURLToPath(new URL('./fixture', import.meta.url))
const tvAgent = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/537.36'
const silent: Logger = { info: () => {}, warn: () => {}, error: () => {} }

let dev: ViteDevServer
let origin = ''

before(async () => {
  dev = await createServer({
    configFile: false,
    root: fixtureRoot,
    logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [
      x15({
        server: './server.tsx',
        web: './client.tsx',
        tv: './tv.tsx',
        css: { web: './web.css', tv: './tv.css' },
        dev: { injectClientScript: false },
      }),
    ],
  })
  await dev.listen()
  const url = dev.resolvedUrls?.local[0]
  if (!url) throw new Error('dev server has no local URL')
  origin = url.replace(/\/$/, '')
})

after(async () => {
  await dev.close()
})

interface Case {
  path: string
  headers?: Record<string, string>
}

const cases: Case[] = [
  { path: '/' },
  { path: '/show/42' },
  { path: '/show/abc' },
  { path: '/?tv=1' },
  { path: '/show/42?tv=1' },
  { path: '/', headers: { 'user-agent': tvAgent } },
  { path: '/api/data/show/42' },
  { path: '/api/data/show/abc' },
  { path: '/api/config' },
  { path: '/nope' },
]

test('1:1 parity: direct app and Vite dev server return identical responses', async () => {
  const directApp = createFixtureApp(resolveAssets({ dev: true, webCss: '/web.css?direct', tvCss: '/tv.css?direct' }), silent)

  for (const item of cases) {
    const direct = await directApp.fetch(
      new Request('http://localhost' + item.path, { headers: item.headers }),
    )
    const viaVite = await fetch(origin + item.path, { headers: item.headers })
    const expectedBody = await direct.text()
    const actualBody = await viaVite.text()

    assert.equal(viaVite.status, direct.status, `${item.path}: status`)
    assert.equal(
      viaVite.headers.get('content-type'),
      direct.headers.get('content-type'),
      `${item.path}: content-type`,
    )
    assert.equal(actualBody, expectedBody, `${item.path}: body`)
  }
})
