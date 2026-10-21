import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, type InlineConfig } from 'vite'
import { x15 } from '../src/index.js'

const fixtureRoot = fileURLToPath(new URL('./fixture', import.meta.url))
const dist = path.join(fixtureRoot, 'dist')

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return []
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...listFiles(full))
    else files.push(full)
  }
  return files
}

function options(mode: 'web' | 'tv' | 'ssr'): InlineConfig {
  return {
    configFile: false,
    root: fixtureRoot,
    mode,
    logLevel: 'silent',
    plugins: [
      x15({
        server: './server.tsx',
        web: './client.tsx',
        tv: './tv.tsx',
        css: { web: './web.css', tv: './tv.css' },
        dev: { injectClientScript: false },
      }),
    ],
  }
}

before(() => {
  fs.rmSync(dist, { recursive: true, force: true })
})

after(() => {
  fs.rmSync(dist, { recursive: true, force: true })
})

test('build: unsupported build mode fails with the valid modes', async () => {
  const config = options('web')
  config.mode = 'production'
  await assert.rejects(build(config), /build mode "production" is not supported/)
})

test('build: web, tv, and ssr produce the stable layout', async () => {
  await build(options('web'))
  await build(options('tv'))
  await build(options('ssr'))

  const webJs = path.join(dist, 'web/assets/client.js')
  const webCss = path.join(dist, 'web/assets/style.css')
  const tvJs = path.join(dist, 'tv/assets/app.js')
  const tvCss = path.join(dist, 'tv/assets/style.css')
  const server = path.join(dist, 'server/index.js')

  for (const file of [webJs, webCss, tvJs, tvCss, server]) {
    assert.ok(fs.existsSync(file), `missing ${file}`)
  }

  assert.match(fs.readFileSync(webCss, 'utf8'), /--fixture-theme:\s*web/)
  assert.match(fs.readFileSync(tvCss, 'utf8'), /--fixture-theme:\s*tv/)

  const tvBundle = fs.readFileSync(tvJs, 'utf8')
  assert.doesNotMatch(tvBundle, /^\s*(import|export)\b/m)
  assert.equal(listFiles(path.join(dist, 'tv')).filter((file) => file.endsWith('.js')).length, 1)
  assert.equal(fs.existsSync(path.join(dist, 'server/style.css')), false)
})

test('build: TV bundle includes the engine client router without hono', async () => {
  // minify:false keeps class and function names, so hono leakage is greppable
  const config = options('tv')
  config.build = { ...config.build, minify: false }
  await build(config)

  const tvBundle = fs.readFileSync(path.join(dist, 'tv/assets/app.js'), 'utf8')
  assert.match(tvBundle, /closestAnchor/)
  assert.doesNotMatch(tvBundle, /HonoRouter|SmartRouter|RegExpRouter/)
})

test('build: public assets are not copied into any build', () => {
  const files = listFiles(dist)
  assert.equal(files.some((file) => file.endsWith('marker.txt')), false)
})

test('build: ssr bundle serves web and tv pages with stable asset paths', async () => {
  const serverFile = path.join(dist, 'server/index.js')
  const loaded = await import(pathToFileURL(serverFile).href + '?t=' + Date.now())
  // SAFETY: the fixture server default-exports createFixtureApp(), which has fetch().
  const app = loaded.default as { fetch: (request: Request) => Promise<Response> }

  const web = await app.fetch(new Request('http://localhost/'))
  const webHtml = await web.text()
  assert.equal(web.status, 200)
  assert.match(webHtml, /\/web\/assets\/client\.js/)
  assert.match(webHtml, /\/web\/assets\/style\.css/)

  const tv = await app.fetch(new Request('http://localhost/?tv=1'))
  const tvHtml = await tv.text()
  assert.equal(tv.status, 200)
  assert.match(tvHtml, /class="tv-mode"/)
  assert.match(tvHtml, /\/tv\/assets\/app\.js/)
  assert.match(tvHtml, /\/tv\/assets\/style\.css/)
})

test('build: emits an empty style.css when the entry has no CSS', async () => {
  await build({
    ...options('web'),
    plugins: [
      x15({
        server: './server.tsx',
        web: './client-empty.tsx',
        tv: './tv.tsx',
        dev: { injectClientScript: false },
      }),
    ],
  })

  const css = fs.readFileSync(path.join(dist, 'web/assets/style.css'), 'utf8')
  assert.equal(css, '')
})

test('build: web and tv sharing one entry both emit the web stylesheet', async () => {
  const shared = {
    server: './server.tsx',
    web: './client.tsx',
    tv: './client.tsx',
    css: { web: './web.css', tv: './tv.css' },
    dev: { injectClientScript: false },
  }
  await build({ ...options('web'), plugins: [x15(shared)] })
  await build({ ...options('tv'), plugins: [x15(shared)] })

  const webCss = fs.readFileSync(path.join(dist, 'web/assets/style.css'), 'utf8')
  const tvCss = fs.readFileSync(path.join(dist, 'tv/assets/style.css'), 'utf8')
  // Web and tv share one entry file; web CSS wins the import.
  assert.match(webCss, /--fixture-theme:\s*web/)
  assert.match(tvCss, /--fixture-theme:\s*web/)
})
