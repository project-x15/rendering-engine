import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createServer, type ViteDevServer } from 'vite'
import { x15 } from '../src/index.js'
import { resolveAssets } from '../src/assets.js'
import type { AssetPaths } from '../src/types.js'

const fixtureRoot = fileURLToPath(new URL('./fixture', import.meta.url))
const assets = resolveAssets({ dev: true, webCss: '/web.css?direct', tvCss: '/tv.css?direct' })
const tvAgent = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/537.36'

type Signal = 'web' | 'tv-query' | 'tv-cookie' | 'tv-ua' | 'tv-hint' | 'web-cookie'

type Op =
  | { t: 'page'; path: string; signal: Signal }
  | { t: 'api'; path: string }
  | { t: 'config' }

interface Trace {
  op: Op
  status: number
  kind: 'ssr' | 'csr' | 'json' | 'text'
  data: TraceData
  asset: string | null
}

interface HomeData {
  route: 'home'
  mode: 'ssr' | 'csr'
  theme: string
}

interface ShowData {
  route: 'show'
  id: string
  theme: string
}

interface ErrorData {
  error: string
}

interface ConfigData {
  theme: string
}

type FixtureData = HomeData | ShowData
type TraceData = FixtureData | ConfigData | ErrorData | null

interface RequestSpec {
  path: string
  headers: Record<string, string>
}

type RouteMatch =
  | { tag: 'home'; id: null }
  | { tag: 'show'; id: string }

const pagePaths = ['/', '/show/42', '/show/abc', '/missing']
const apiPaths = [
  '/api/data',
  '/api/data/',
  '/api/data/show/42',
  '/api/data/show/abc',
  '/api/data/missing',
]

function mulberry32(seed: number): () => number {
  let state = seed
  return () => {
    state |= 0
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]
}

function genOps(rng: () => number, count: number): Op[] {
  const signals: Signal[] = ['web', 'tv-query', 'tv-cookie', 'tv-ua', 'tv-hint', 'web-cookie']
  const ops: Op[] = []
  for (let i = 0; i < count; i++) {
    const roll = rng()
    if (roll < 0.62) {
      ops.push({ t: 'page', path: pick(rng, pagePaths), signal: pick(rng, signals) })
    } else if (roll < 0.9) {
      ops.push({ t: 'api', path: pick(rng, apiPaths) })
    } else {
      ops.push({ t: 'config' })
    }
  }
  return ops
}

function modeFor(signal: Signal): 'ssr' | 'csr' {
  return signal === 'web' || signal === 'web-cookie' ? 'ssr' : 'csr'
}

function requestFor(op: Op): RequestSpec {
  if (op.t === 'config') return { path: '/api/config', headers: {} }
  if (op.t === 'api') return { path: op.path, headers: {} }

  const headers: Record<string, string> = {}
  let path = op.path
  if (op.signal === 'tv-query') path += '?tv=1'
  if (op.signal === 'tv-cookie') headers.cookie = 'tv-mode=1'
  if (op.signal === 'web-cookie') headers.cookie = 'tv-mode=0'
  if (op.signal === 'tv-ua') headers['user-agent'] = tvAgent
  if (op.signal === 'tv-hint') headers['sec-ch-ua-platform'] = '"TV"'
  return { path, headers }
}

function extractData(html: string): FixtureData | null {
  const match = html.match(
    /<script id="__DATA__" type="application\/json">([\s\S]*?)<\/script>/,
  )
  if (!match) return null
  // SAFETY: __DATA__ is produced by the fixture routes, whose shape this test owns.
  return JSON.parse(match[1].replace(/<\\\/script>/g, '</script>')) as FixtureData
}

function classify(
  op: Op,
  status: number,
  contentType: string,
  body: string,
  paths: AssetPaths,
): Trace {
  if (contentType.includes('text/html')) {
    if (body.includes('data-ssr="true"')) {
      return { op, status, kind: 'ssr', data: extractData(body), asset: paths.webJsPath }
    }
    if (body.includes('class="tv-mode"')) {
      return { op, status, kind: 'csr', data: null, asset: paths.tvJsPath }
    }
  }
  if (contentType.includes('application/json')) {
    // SAFETY: the fixture's JSON responses are the data shapes predicted by the model.
    const parsed = JSON.parse(body) as TraceData
    return { op, status, kind: 'json', data: parsed, asset: null }
  }
  return { op, status, kind: 'text', data: null, asset: null }
}

async function run(origin: string, ops: Op[], paths: AssetPaths): Promise<Trace[]> {
  const traces: Trace[] = []
  for (const op of ops) {
    const { path, headers } = requestFor(op)
    const response = await fetch(origin + path, { headers })
    const body = await response.text()
    traces.push(
      classify(op, response.status, response.headers.get('content-type') ?? '', body, paths),
    )
  }
  return traces
}

function routeFor(path: string): RouteMatch | null {
  if (path === '/') return { tag: 'home', id: null }
  const match = path.match(/^\/show\/(.+)$/)
  if (match) return { tag: 'show', id: match[1] }
  return null
}

function expectedData(route: RouteMatch, mode: 'ssr' | 'csr'): FixtureData {
  if (route.tag === 'home') return { route: 'home', mode, theme: 'dark' }
  return { route: 'show', id: route.id, theme: 'dark' }
}

function expectedTrace(op: Op, paths: AssetPaths): Trace {
  if (op.t === 'config') {
    return { op, status: 200, kind: 'json', data: { theme: 'dark' }, asset: null }
  }

  if (op.t === 'api') {
    const pagePath = op.path === '/api/data' ? '/' : op.path.slice('/api/data'.length)
    const route = routeFor(pagePath)
    if (route === null || (route.tag === 'show' && !/^\d+$/.test(route.id ?? ''))) {
      return { op, status: 404, kind: 'json', data: { error: 'Not found' }, asset: null }
    }
    return {
      op,
      status: 200,
      kind: 'json',
      data: expectedData(route, 'csr'),
      asset: null,
    }
  }

  const mode = modeFor(op.signal)
  const route = routeFor(op.path)
  if (route === null) {
    return { op, status: 404, kind: 'text', data: null, asset: null }
  }
  if (mode === 'csr') {
    return { op, status: 200, kind: 'csr', data: null, asset: paths.tvJsPath }
  }
  if (route.tag === 'show' && !/^\d+$/.test(route.id ?? '')) {
    return { op, status: 404, kind: 'json', data: { error: 'Not found' }, asset: null }
  }
  return {
    op,
    status: 200,
    kind: 'ssr',
    data: expectedData(route, 'ssr'),
    asset: paths.webJsPath,
  }
}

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

test('DST: same seed and ops produce byte-identical traces', async () => {
  const ops = genOps(mulberry32(0xc0ffee), 120)
  const first = await run(origin, ops, assets)
  const second = await run(origin, ops, assets)
  assert.deepEqual(second, first)
})

test('DST: every step matches the independent reference model', async () => {
  const seedCount = process.env.DST_NIGHTLY === '1' ? 20 : 6
  const opCount = process.env.DST_NIGHTLY === '1' ? 250 : 120
  const seeds = Array.from({ length: seedCount }, (_, i) => (i + 1) * 7919)

  for (const seed of seeds) {
    const ops = genOps(mulberry32(seed), opCount)
    const traces = await run(origin, ops, assets)
    for (let i = 0; i < ops.length; i++) {
      assert.deepEqual(traces[i], expectedTrace(ops[i], assets), `seed ${seed} op ${i}`)
    }
  }
})
