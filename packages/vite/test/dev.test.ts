import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createServer, type ViteDevServer } from 'vite'
import { x15 } from '../src/index.js'

const fixtureRoot = fileURLToPath(new URL('./fixture', import.meta.url))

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

test('dev default: Vite client is injected into HTML', async () => {
  const response = await fetch(origin + '/')
  const html = await response.text()
  assert.equal(response.status, 200)
  assert.match(html, /import\("\/@vite\/client"\)/)
})

test('dev default: stylesheet link is served as CSS', async () => {
  const htmlResponse = await fetch(origin + '/')
  const html = await htmlResponse.text()
  assert.match(html, /href="\/web\.css\?direct"/)

  const cssResponse = await fetch(origin + '/web.css?direct')
  assert.equal(cssResponse.status, 200)
  assert.match(cssResponse.headers.get('content-type') ?? '', /text\/css/)
})

test('dev default: Preact transform is active', async () => {
  const response = await fetch(origin + '/client.tsx')
  const source = await response.text()
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /text\/javascript/)
  assert.match(source, /@vite\/client/)
  assert.match(source, /preact/)
})
