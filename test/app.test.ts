import { test } from 'node:test'
import assert from 'node:assert/strict'
import { h } from 'preact'
import { createApp } from '../src/app.js'
import type { MiddlewareHandler } from 'hono'
import type { AppConfig, Route, AppOptions, PageData } from '../src/types.js'
import { captureWarn, captureLogger, extractData } from './helpers.js'

const TestPage = ({ data }: { data: Partial<PageData> }) => h('div', null, String(data.title ?? 'empty'))

const routes: Route[] = [
  {
    path: '/',
    component: TestPage,
    getData: (ctx) => ({ title: 'Test Show', theme: ctx.config.theme ?? 'none' }),
    onError: (err) => ({ title: 'Error: ' + err.message }),
  },
  {
    path: '/show/:id',
    component: TestPage,
    getData: (ctx) => ({ title: 'Show ' + ctx.params.id }),
  },
]

function makeApp(overrides: Partial<AppOptions> = {}): ReturnType<typeof createApp> {
  return createApp({
    routes,
    title: 'TestApp',
    headContent: '<meta name="test" content="engine">',
    getEnv: () => ({ MOCK_MODE: 'test' }),
    configLoader: async () => ({ theme: 'dark' }),
    circuitBreakerCooldownMs: 0,
    ...overrides,
  })
}

async function fetchHtml(app: ReturnType<typeof createApp>, path: string, headers: Record<string, string> = {}): Promise<string> {
  const res = await app.fetch(new Request('http://localhost' + path, { headers }))
  return res.text()
}

// ── SSR ──

test('SSR: web UA gets rendered HTML with data', async () => {
  const html = await fetchHtml(makeApp(), '/')
  assert.ok(html.includes('Test Show'))
  assert.ok(html.includes('__DATA__'))
})

test('SSR: headContent injected into HTML head', async () => {
  const html = await fetchHtml(makeApp(), '/')
  assert.ok(html.includes('<meta name="test" content="engine">'))
})

test('SSR: title appears in HTML', async () => {
  const html = await fetchHtml(makeApp(), '/')
  assert.ok(html.includes('<title>TestApp</title>'))
})

test('SSR: env passed to getData via ctx.env', async () => {
  const app = makeApp({
    routes: [{
      path: '/env',
      component: TestPage,
      getData: (ctx) => ({ title: ctx.env.MOCK_MODE === 'test' ? 'Env Works' : 'No Env' }),
    }],
  })
  const html = await fetchHtml(app, '/env')
  assert.ok(html.includes('Env Works'))
})

// ── CSR ──

test('CSR: TV UA gets empty shell', async () => {
  const html = await fetchHtml(makeApp(), '/', { 'user-agent': 'Mozilla/5.0 (Tizen 2.4)' })
  assert.ok(html.includes('<div id="app"></div>'))
  assert.ok(!html.includes('Test Show'))
})

test('CSR: ?tv=1 gets empty shell', async () => {
  const html = await fetchHtml(makeApp(), '/?tv=1')
  assert.ok(html.includes('<div id="app"></div>'))
})

test('/tv: direct TV access serves CSR shell', async () => {
  const html = await fetchHtml(makeApp(), '/tv')
  assert.ok(html.includes('<div id="app"></div>'))
  assert.ok(html.includes('tv-mode'))
})

// ── renderMode override ──

test('renderMode: ssr forces SSR even with TV UA', async () => {
  const html = await fetchHtml(makeApp({ renderMode: 'ssr' }), '/', { 'user-agent': 'Mozilla/5.0 (Tizen 2.4)' })
  assert.ok(html.includes('__DATA__'), 'SSR: must have __DATA__')
  assert.ok(!html.includes('<div id="app"></div>'), 'SSR: must not be CSR shell')
})

test('renderMode: csr forces CSR even with web UA', async () => {
  const html = await fetchHtml(makeApp({ renderMode: 'csr' }), '/', { 'user-agent': 'Mozilla/5.0 Chrome/120.0' })
  assert.ok(html.includes('<div id="app"></div>'), 'CSR: must be empty shell')
  assert.ok(!html.includes('__DATA__'), 'CSR: must not leak __DATA__')
})

test('renderMode: auto (default) preserves per-request detection', async () => {
  const web = await fetchHtml(makeApp(), '/', { 'user-agent': 'Mozilla/5.0 Chrome/120.0' })
  assert.ok(web.includes('__DATA__'), 'auto: web UA → SSR')
  const tv = await fetchHtml(makeApp(), '/', { 'user-agent': 'Mozilla/5.0 (Tizen 2.4)' })
  assert.ok(tv.includes('<div id="app"></div>'), 'auto: TV UA → CSR')
})

// ── /api/data ──

test('/api/data/: returns JSON with page data', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/api/data/'))
  const json: any = await res.json()
  assert.equal(json.title, 'Test Show')
})

test('/api/data/show/123: extracts params', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/api/data/show/123'))
  const json: any = await res.json()
  assert.equal(json.title, 'Show 123')
})

test('/api/data/unknown: 404', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/api/data/unknown'))
  assert.equal(res.status, 404)
})

test('/api/data: root path resolves to / after prefix strip', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/api/data'))
  const json: any = await res.json()
  assert.equal(json.title, 'Test Show', 'stripping /api/data prefix should resolve to / route')
})

test('/api/data: prefix strip is anchored — does not strip substring later in path', async () => {
  const app = makeApp({
    routes: [
      { path: '/data-check/:id', component: TestPage, getData: (ctx) => ({ title: 'Check ' + ctx.params.id }) },
    ],
    configLoader: async () => ({ theme: 'dark' }),
  })
  const res = await app.fetch(new Request('http://localhost/api/data/data-check/42'))
  const json: any = await res.json()
  assert.equal(json.title, 'Check 42', 'must resolve to /data-check/42, not /data/42 or similar')
})

test('/api/data/unknown/deep/path: catch-all returns JSON 404 (not Hono default text)', async () => {
  // After migrating from matchRoute to Hono's router, unknown /api/data paths
  // fall through to the catch-all handler. It must return JSON, not Hono's
  // default text 404, so TV clients can parse the error.
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/api/data/unknown/deep/path'))
  assert.equal(res.status, 404)
  assert.equal(res.headers.get('content-type'), 'application/json')
  const json: any = await res.json()
  assert.equal(json.error, 'Not found')
})

test('/api/data uses Hono router — validateParams rejection returns 404', async () => {
  const app = makeApp({
    routes: [{
      path: '/guarded/:id',
      component: TestPage,
      getData: (ctx) => ({ title: 'Guarded ' + ctx.params.id }),
      validateParams: (p) => /^\d+$/.test(p.id),
    }],
    configLoader: async () => ({}),
  })
  const ok = await app.fetch(new Request('http://localhost/api/data/guarded/42'))
  assert.equal(ok.status, 200)
  const bad = await app.fetch(new Request('http://localhost/api/data/guarded/abc'))
  assert.equal(bad.status, 404)
})

test('page route: validateParams rejection returns 404 (SSR parity with /api/data)', async () => {
  const app = makeApp({
    routes: [{
      path: '/guarded/:id',
      component: TestPage,
      getData: (ctx) => ({ title: 'Guarded ' + ctx.params.id }),
      validateParams: (p) => /^\d+$/.test(p.id),
    }],
    configLoader: async () => ({}),
  })
  const ok = await fetchHtml(app, '/guarded/42')
  assert.ok(ok.includes('Guarded 42'), 'valid params render normally')
  const bad = await app.fetch(new Request('http://localhost/guarded/abc'))
  assert.equal(bad.status, 404)
  assert.equal(bad.headers.get('content-type'), 'application/json')
  const json: any = await bad.json()
  assert.equal(json.error, 'Not found')
})

test('page route: throwing validateParams lands in the error path, not a bare 500', async () => {
  const app = makeApp({
    routes: [{
      path: '/guarded/:id',
      component: TestPage,
      getData: (ctx) => ({ title: 'Guarded ' + ctx.params.id }),
      onError: () => ({ title: 'Recovered' }),
      validateParams: () => { throw new Error('validator boom') },
    }],
    configLoader: async () => ({}),
  })
  const html = await fetchHtml(app, '/guarded/42')
  assert.ok(html.includes('Recovered'), 'throwing validator goes through onError fallback')
})

test('/api/data: beforeRender fires (TV analytics parity with SSR)', async () => {
  let calls = 0
  const app = makeApp({
    routes: [{
      path: '/counted',
      component: TestPage,
      getData: () => ({ title: 'Counted' }),
      beforeRender: () => { calls++ },
    }],
  })
  const res = await app.fetch(new Request('http://localhost/api/data/counted'))
  assert.equal(res.status, 200)
  assert.equal(calls, 1, 'beforeRender must fire for /api/data responses')
})

test('/api/data: beforeRender receives the same frozen data payload as the response', async () => {
  const seen: unknown[] = []
  const app = makeApp({
    routes: [{
      path: '/counted',
      component: TestPage,
      getData: () => ({ title: 'Counted' }),
      beforeRender: (data) => { seen.push(data) },
    }],
  })
  const res = await app.fetch(new Request('http://localhost/api/data/counted'))
  const json: any = await res.json()
  assert.equal(Object.isFrozen(seen[0]), true, 'hook data is frozen')
  assert.deepEqual(seen[0], json, 'hook data equals served payload')
})

test('getEnv: throwing degrades through the error path — onError fallback + structured log', async () => {
  const { logger, logs } = captureLogger()
  const app = makeApp({ getEnv: () => { throw new Error('env boom') }, logger })
  const res = await app.fetch(new Request('http://localhost/'))
  assert.equal(res.status, 200, 'error path renders the onError fallback page')
  const html = await res.text()
  assert.ok(html.includes('Error: env boom'), 'onError data rendered')
  assert.ok(
    logs.some((l) => l.level === 'error' && /SSR getData failed/.test(l.message)),
    'failure must be logged with structured context, not escape to Hono',
  )
})

test('getEnv: throwing on /api/data returns a structured 500, not Hono default', async () => {
  const { logger, logs } = captureLogger()
  const app = makeApp({ getEnv: () => { throw new Error('env boom') }, logger })
  const res = await app.fetch(new Request('http://localhost/api/data'))
  assert.equal(res.status, 500)
  const json: any = await res.json()
  assert.equal(json.error, 'Internal Server Error')
  assert.ok(
    logs.some((l) => l.level === 'error' && /\/api\/data failed/.test(l.message)),
    'failure must be logged with structured context',
  )
})

test('detectMode: throwing detector degrades to SSR with a warn log', async () => {
  const { logger, logs } = captureLogger()
  const app = makeApp({ detectMode: () => { throw new Error('detector boom') }, logger })
  const html = await fetchHtml(app, '/')
  assert.ok(html.includes('__DATA__'), 'must fall back to SSR, not a bare 500')
  assert.ok(
    logs.some((l) => l.level === 'warn' && /detectMode failed/.test(l.message)),
    'detector failure must be logged as warn',
  )
})

// ── Config ──

test('config: passed to getData via ctx.config', async () => {
  const html = await fetchHtml(makeApp(), '/')
  assert.ok(html.includes('dark'), 'config.theme should reach rendered HTML')
})

test('config: cached — configLoader called once across requests', async () => {
  let calls = 0
  const app = makeApp({
    configLoader: async () => { calls++; return { theme: 'dark' } },
  })
  await fetchHtml(app, '/')
  await fetchHtml(app, '/')
  await fetchHtml(app, '/')
  assert.equal(calls, 1, 'configLoader should only be called once')
})

test('/api/config: returns cached config JSON', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/api/config'))
  const json: any = await res.json()
  assert.equal(json.theme, 'dark')
})

test('/api/config: cached across requests', async () => {
  let calls = 0
  const app = makeApp({
    configLoader: async () => { calls++; return { theme: 'dark' } },
  })
  await app.fetch(new Request('http://localhost/api/config'))
  await app.fetch(new Request('http://localhost/api/config'))
  assert.equal(calls, 1)
})

// ── Error handling ──

test('SSR: getData error triggers onError fallback', async () => {
  const app = makeApp({
    routes: [{
      path: '/fail',
      component: TestPage,
      getData: () => { throw new Error('fetch failed') },
      onError: (err) => ({ title: 'Error: ' + err.message }),
    }],
  })
  const html = await fetchHtml(app, '/fail')
  assert.ok(html.includes('Error: fetch failed'))
  assert.ok(html.includes('__DATA__'))
})

test('SSR: default error fallback is sanitized — generic to client, detail in logs', async () => {
  const { logger, logs } = captureLogger()
  const app = makeApp({
    logger,
    routes: [{
      path: '/fail',
      component: TestPage,
      getData: () => { throw new Error('secret db details') },
    }],
  })
  const html = await fetchHtml(app, '/fail')
  // Client sees only the generic message — internal detail must not leak.
  assert.deepEqual(extractData(html), { error: 'Internal Server Error' })
  assert.ok(!html.includes('secret db details'), 'raw error message must not appear in HTML')
  // The full error goes to the log, keyed by requestId for debugging.
  const entry = logs.find((l) => l.level === 'error' && /getData failed/.test(l.message))
  assert.ok(entry, 'original error must be logged')
  assert.ok(String(entry!.fields!.error).includes('secret db details'),
    'logged error must keep the original detail')
})

test('/api/data: 500 error response is sanitized — detail in logs only', async () => {
  const { logger, logs } = captureLogger()
  const app = makeApp({
    logger,
    routes: [{
      path: '/fail',
      component: TestPage,
      getData: () => { throw new Error('secret db details') },
    }],
  })
  const res = await app.fetch(new Request('http://localhost/api/data/fail'))
  assert.equal(res.status, 500)
  const json: any = await res.json()
  assert.deepEqual(json, { error: 'Internal Server Error' })
  const entry = logs.find((l) => l.level === 'error' && /api\/data.*failed/.test(l.message))
  assert.ok(entry, 'original error must be logged')
  assert.ok(String(entry!.fields!.error).includes('secret db details'),
    'logged error must keep the original detail')
})

test('SSR: onError receives a coerced Error even when getData throws a non-Error', async () => {
  // getData may throw anything (a string, a plain object). The Route.onError
  // contract is (err: Error) — the engine must coerce before calling.
  const received: unknown[] = []
  const app = makeApp({
    routes: [{
      path: '/str',
      component: TestPage,
      getData: () => { throw 'plain string' },
      onError: (err) => { received.push(err); return { recovered: true } },
    }],
  })
  const html = await fetchHtml(app, '/str')
  assert.ok(html.includes('__DATA__'))
  assert.equal(received.length, 1)
  assert.ok(received[0] instanceof Error, 'onError must receive an Error instance')
  assert.equal((received[0] as Error).message, 'plain string', 'coerced message must preserve the thrown value')
})

// ── Config load failure: graceful degradation, not silent swallow ──
//
// Reproduces the cold-start "first request fails" symptom: config.load() rejects
// (e.g. IPv6 DNS race against the config server). The SSR/data chain must keep
// rendering with an empty config instead of hitting onError — but the failure
// must be observable (logged with context), never silently swallowed.

function failingConfigLoader(): () => Promise<AppConfig> {
  return async () => { throw new Error('fetch failed') }
}

test('SSR: config load failure degrades gracefully (renders, no error state)', async () => {
  const app = makeApp({ configLoader: failingConfigLoader() })
  const html = await fetchHtml(app, '/')
  assert.ok(html.includes('Test Show'), 'page renders without config')
  assert.ok(!html.includes('Error: fetch failed'), 'config failure must not trigger onError')
  assert.ok(html.includes('none'), 'ctx.config degraded to {}')
})

test('SSR: config load failure is logged (not silently swallowed)', async () => {
  const cap = captureWarn()
  try {
    const app = makeApp({ configLoader: failingConfigLoader() })
    await fetchHtml(app, '/')
    const warned = cap.messages.some((args) => /config: load failed/.test(String(args[0])))
    assert.ok(warned, 'config load failure must be logged with context')
  } finally {
    cap.restore()
  }
})

test('/api/data: config load failure degrades gracefully', async () => {
  const app = makeApp({ configLoader: failingConfigLoader() })
  const res = await app.fetch(new Request('http://localhost/api/data/'))
  assert.equal(res.status, 200)
  const json: any = await res.json()
  assert.equal(json.title, 'Test Show', 'data endpoint still serves page data')
  assert.equal(json.theme, 'none', 'ctx.config degraded to {}')
})

test('/api/config: config load failure still surfaces 500 to TV clients', async () => {
  // The degradation is SSR/data-only; /api/config must keep surfacing errors
  // so TV clients know config is unavailable (no silent swallowing here).
  const app = makeApp({ configLoader: failingConfigLoader() })
  const res = await app.fetch(new Request('http://localhost/api/config'))
  assert.equal(res.status, 500)
  const json: any = await res.json()
  // Detail goes to logs; TV clients see the generic message only.
  assert.equal(json.error, 'Internal Server Error')
})

test('SSR: config failure retries on next request (failure not cached)', async () => {
  // Mirrors config.ts: a rejected load clears `pending` so the next request
  // retries. Once the config server recovers, SSR picks up real config.
  let calls = 0
  let broken = true
  const app = makeApp({
    configLoader: async () => {
      calls++
      if (broken) throw new Error('fetch failed')
      return { theme: 'dark' }
    },
  })
  const first = await fetchHtml(app, '/')
  assert.ok(first.includes('none'), 'first request degrades')
  broken = false
  const second = await fetchHtml(app, '/')
  assert.ok(second.includes('dark'), 'second request uses recovered config')
  assert.equal(calls, 2, 'config loader retried after failure')
})

// ── beforeRender: async-safe fire-and-forget ────────────────────────────
//
// beforeRender is a side-effect hook (analytics, tracking). It may be sync
// or async. The engine must never let a failing hook break the render, and
// an async rejection must never become an unhandled rejection. The hook is
// fire-and-forget: its result is not awaited on the SSR response path.

test('SSR: sync-throwing beforeRender is caught (render continues)', async () => {
  const app = makeApp({
    routes: [{
      path: '/sync-hook',
      component: TestPage,
      getData: () => ({ title: 'Sync Hook' }),
      beforeRender: () => { throw new Error('sync hook boom') },
    }],
  })
  const html = await fetchHtml(app, '/sync-hook')
  assert.ok(html.includes('Sync Hook'), 'render succeeds despite sync beforeRender throw')
  assert.ok(html.includes('__DATA__'))
})

test('SSR: async beforeRender rejection is caught (no unhandled rejection)', async () => {
  let unhandled = false
  const handler = () => { unhandled = true }
  process.on('unhandledRejection', handler)
  try {
    const app = makeApp({
      routes: [{
        path: '/async-hook',
 component: TestPage,
        getData: () => ({ title: 'Async Hook' }),
        beforeRender: async () => { throw new Error('async hook boom') },
      }],
    })
    const html = await fetchHtml(app, '/async-hook')
    // Let the rejected promise settle so an unhandled rejection would surface.
    await new Promise((r) => setTimeout(r, 10))
    assert.ok(html.includes('Async Hook'), 'render succeeds despite async beforeRender rejection')
    assert.equal(unhandled, false, 'async beforeRender rejection must not become an unhandled rejection')
  } finally {
    process.off('unhandledRejection', handler)
  }
})

test('SSR: async beforeRender does not block the response', async () => {
  let hookFinished = false
  const app = makeApp({
    routes: [{
      path: '/slow-hook',
      component: TestPage,
      getData: () => ({ title: 'Slow Hook' }),
      beforeRender: async () => {
        await new Promise((r) => setTimeout(r, 100))
        hookFinished = true
      },
    }],
  })
  const start = performance.now()
  const html = await fetchHtml(app, '/slow-hook')
  const elapsed = performance.now() - start
  assert.ok(html.includes('Slow Hook'))
  assert.ok(elapsed < 80, `SSR response must not wait for async beforeRender (took ${elapsed.toFixed(0)}ms)`)
  assert.equal(hookFinished, false, 'response returned before the slow hook completed')
})

// ── dev option: large __DATA__ warning wired through the app ────────────

test('SSR: dev option surfaces large __DATA__ warning through the app', async () => {
  const { logger, logs } = captureLogger()
  const app = makeApp({
    dev: true,
    logger,
    routes: [{
      path: '/big',
      component: TestPage,
      getData: () => ({ title: 'x'.repeat(150_000) }),
    }],
  })
  await fetchHtml(app, '/big')
  const warn = logs.find((l) => l.level === 'warn' && /__DATA__ large/.test(l.message))
  assert.ok(warn, 'dev:true app should warn on large __DATA__ via the injected logger')
  assert.equal(warn!.fields!.route, '/big')
})

test('SSR: dev unset (default) does not warn on large __DATA__', async () => {
  const { logger, logs } = captureLogger()
  const app = makeApp({
    logger,
    routes: [{
      path: '/big',
      component: TestPage,
      getData: () => ({ title: 'x'.repeat(150_000) }),
    }],
  })
  await fetchHtml(app, '/big')
  const warn = logs.find((l) => l.level === 'warn' && /__DATA__ large/.test(l.message))
  assert.ok(!warn, 'default (dev off) must not warn on large __DATA__')
})

// ── Concurrent SSR: data via props, not shared state (race condition fix) ──
//
// Before the fix, components received null props and data was passed via
// beforeRender setting module-level mutable state. Under concurrent SSR
// requests on the same isolate, requests would clobber each other's data.
// Now data is passed as props — each request has its own props closure.

test('SSR: concurrent requests do not clobber each other data (props, not shared state)', async () => {
  const ConcurrentPage = ({ data }: { data: Partial<PageData> }) =>
    h('div', { 'data-testid': 'content' }, String(data.title ?? 'empty'))

  const app = createApp({
    routes: [
      { path: '/page-a', component: ConcurrentPage, getData: () => ({ title: 'AAA' }) },
      { path: '/page-b', component: ConcurrentPage, getData: () => ({ title: 'BBB' }) },
    ],
    configLoader: async () => ({}),
  })

  const [resA, resB] = await Promise.all([
    app.fetch(new Request('http://localhost/page-a', { headers: { 'user-agent': 'Mozilla/5.0' } })),
    app.fetch(new Request('http://localhost/page-b', { headers: { 'user-agent': 'Mozilla/5.0' } })),
  ])

  const htmlA = await resA.text()
  const htmlB = await resB.text()

  assert.ok(htmlA.includes('AAA'), 'page A must render its own data')
  assert.ok(htmlB.includes('BBB'), 'page B must render its own data')
  assert.ok(!htmlA.includes('BBB'), 'page A must not have page B data')
  assert.ok(!htmlB.includes('AAA'), 'page B must not have page A data')
})

// ── Structured logging ──────────────────────────────────────────────────
//
// The engine must pass structured fields to the logger (requestId, route,
// durationMs, error) instead of interpolating them into free-text strings.
// This makes logs parseable by log pipelines (Logpush, Datadog, etc.).

test('logging: SSR completion passes structured fields', async () => {
  const { logger, logs } = captureLogger()
  const app = createApp({
    routes: [{ path: '/', component: TestPage, getData: () => ({ title: 'Test' }) }],
    configLoader: async () => ({}),
    logger,
  })
  await app.fetch(new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  const entry = logs.find((l) => l.level === 'info' && /SSR.*completed/.test(l.message))
  assert.ok(entry, 'SSR completion must be logged')
  assert.ok(entry.fields, 'must have structured fields')
  assert.equal(String(entry.fields!.requestId), entry.fields!.requestId, 'requestId must be a string')
  assert.ok(Number.isFinite(entry.fields!.durationMs), 'durationMs must be a number')
})

test('logging: /api/config passes structured fields with durationMs', async () => {
  const { logger, logs } = captureLogger()
  const app = createApp({
    routes: [{ path: '/', component: TestPage }],
    configLoader: async () => ({ theme: 'dark' }),
    logger,
  })
  await app.fetch(new Request('http://localhost/api/config'))
  const entry = logs.find((l) => l.level === 'info' && /api\/config.*served/.test(l.message))
  assert.ok(entry, '/api/config served must be logged')
  assert.ok(entry.fields, 'must have structured fields')
  assert.equal(String(entry.fields!.requestId), entry.fields!.requestId, 'requestId must be present')
  assert.ok(Number.isFinite(entry.fields!.durationMs), 'durationMs must be present')
})

test('logging: /api/data passes structured fields with path and durationMs', async () => {
  const { logger, logs } = captureLogger()
  const app = createApp({
    routes: [{ path: '/show/:id', component: TestPage, getData: (ctx) => ({ title: ctx.params.id }) }],
    configLoader: async () => ({}),
    logger,
  })
  await app.fetch(new Request('http://localhost/api/data/show/42'))
  const entry = logs.find((l) => l.level === 'info' && /api\/data.*served/.test(l.message))
  assert.ok(entry, '/api/data served must be logged')
  assert.ok(entry.fields, 'must have structured fields')
  assert.equal(entry.fields!.path, '/show/42', 'path field must be the resolved route path')
  assert.ok(Number.isFinite(entry.fields!.durationMs), 'durationMs must be present')
})

test('logging: config load failure passes error as structured field', async () => {
  const { logger, logs } = captureLogger()
  const app = createApp({
    routes: [{ path: '/', component: TestPage }],
    configLoader: async () => { throw new Error('config down') },
    circuitBreakerCooldownMs: 0,
    logger,
  })
  await app.fetch(new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  const entry = logs.find((l) => l.level === 'warn' && /config.*load failed/.test(l.message))
  assert.ok(entry, 'config load failure must be logged as warn')
  assert.ok(entry.fields, 'must have structured fields')
  assert.ok(entry.fields!.error instanceof Error, 'error must be an Error object in fields')
  assert.equal(String(entry.fields!.requestId), entry.fields!.requestId, 'requestId must be present')
})

test('logging: /api/config error passes error as structured field', async () => {
  const { logger, logs } = captureLogger()
  const app = createApp({
    routes: [{ path: '/', component: TestPage }],
    configLoader: async () => { throw new Error('config down') },
    circuitBreakerCooldownMs: 0,
    logger,
  })
  await app.fetch(new Request('http://localhost/api/config'))
  const entry = logs.find((l) => l.level === 'error' && /api\/config.*failed/.test(l.message))
  assert.ok(entry, '/api/config failure must be logged as error')
  assert.ok(entry.fields, 'must have structured fields')
  assert.ok(entry.fields!.error instanceof Error, 'error must be an Error object in fields')
})

test('logging: beforeRender failure passes error as structured field', async () => {
  const { logger, logs } = captureLogger()
  const app = createApp({
    routes: [{
      path: '/hook',
      component: TestPage,
      getData: () => ({ title: 'Hook' }),
      beforeRender: () => { throw new Error('hook boom') },
    }],
    configLoader: async () => ({}),
    logger,
  })
  await app.fetch(new Request('http://localhost/hook', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  const entry = logs.find((l) => l.level === 'warn' && /beforeRender.*failed/.test(l.message))
  assert.ok(entry, 'beforeRender failure must be logged as warn')
  assert.ok(entry.fields, 'must have structured fields')
  assert.ok(entry.fields!.error instanceof Error, 'error must be an Error object in fields')
})

// ── Security headers ───────────────────────────────────────────────────
//
// The engine sets X-Content-Type-Options: nosniff on all responses by default.
// The securityHeaders option allows customizing or disabling them.

test('security: SSR HTML response has X-Content-Type-Options: nosniff', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
})

test('security: /api/data response has X-Content-Type-Options: nosniff', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/api/data/'))
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
})

test('security: /api/config response has X-Content-Type-Options: nosniff', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/api/config'))
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
})

test('security: CSR shell response has X-Content-Type-Options: nosniff', async () => {
  const app = makeApp()
  const res = await app.fetch(new Request('http://localhost/tv'))
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
})

test('security: securityHeaders false disables all headers', async () => {
  const app = makeApp({ securityHeaders: false })
  const res = await app.fetch(new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  assert.equal(res.headers.get('x-content-type-options'), null)
})

test('security: custom securityHeaders merge with defaults', async () => {
  const app = makeApp({
    securityHeaders: { 'X-Frame-Options': 'DENY' },
  })
  const res = await app.fetch(new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', 'default header must persist')
  assert.equal(res.headers.get('x-frame-options'), 'DENY', 'custom header must be added')
})

test('security: custom securityHeaders can override default', async () => {
  const app = makeApp({
    securityHeaders: { 'X-Content-Type-Options': '' },
  })
  const res = await app.fetch(new Request('http://localhost/', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  assert.equal(res.headers.get('x-content-type-options'), null, 'empty string removes the default')
})

// ── /api/data: config-leak guard ─────────────────────────────────────────
//
// The SSR page handler has a guard: if getData returns the full config object
// reference (getData: (ctx) => ctx.config), it throws to prevent megabytes
// being inlined into the HTML. The /api/data handler has the same guard for
// the TV JSON endpoint. The SSR guard is tested above; the data guard is
// tested here.

test('/api/data: getData returning full config object returns 500', async () => {
  const app = makeApp({
    routes: [{
      path: '/leak',
      component: TestPage,
      getData: (ctx) => ctx.config,
    }],
    configLoader: async () => ({ theme: 'dark' }),
  })
  const res = await app.fetch(new Request('http://localhost/api/data/leak'))
  assert.equal(res.status, 500)
  const json: any = await res.json()
  // Guard detail goes to the log; the API response is sanitized.
  assert.equal(json.error, 'Internal Server Error')
  assert.ok(!JSON.stringify(json).includes('theme'), 'config must not leak into the response')
})

// ── serveStatic: asset route registration ──────────────────────────────
//
// On Workers, serveStatic is omitted (wrangler handles assets). On Node,
// Bun, and Deno, the consumer passes a serveStatic factory. The engine
// registers /tv/assets/* and /web/assets/* when it's provided. Both paths
// must be registered — not just one.

test('serveStatic: both /tv/assets/* and /web/assets/* registered when provided', async () => {
  const mockServeStatic = (): MiddlewareHandler => async (c) => c.body('asset:' + c.req.path)
  // SAFETY: mockServeStatic is a stand-in for the consumer-provided serveStatic factory;
  // `as any` bridges the type mismatch for the test.
  const app = makeApp({ serveStatic: mockServeStatic as any })

  const tvRes = await app.fetch(new Request('http://localhost/tv/assets/style.css'))
  assert.equal(tvRes.status, 200)
  assert.ok((await tvRes.text()).includes('asset:'), 'TV asset route must be served')

  const webRes = await app.fetch(new Request('http://localhost/web/assets/style.css'))
  assert.equal(webRes.status, 200)
  assert.ok((await webRes.text()).includes('asset:'), 'Web asset route must be served')
})

// ── SSR: config-leak guard (SSR path) ───────────────────────────────────
//
// The /api/data handler's config-leak guard is tested above. The SSR page
// handler has the same guard — if getData returns the full config object
// reference, it throws. The SSR error handler catches it and renders with
// onError (or default error data). This tests the SSR-specific guard path.

test('SSR: getData returning full config object triggers error fallback', async () => {
  const app = makeApp({
    routes: [{
      path: '/leak',
      component: TestPage,
      getData: (ctx) => ctx.config,
      onError: (err) => ({ title: 'Leaked: ' + err.message }),
    }],
    configLoader: async () => ({ theme: 'dark' }),
  })
  const html = await fetchHtml(app, '/leak')
  assert.ok(html.includes('Leaked:'), 'SSR config-leak guard should trigger onError')
  assert.ok(html.includes('__DATA__'))
})

// ── /api/data: error logging with root path ────────────────────────────
//
// The data handler catch block computes pathname from c.req.path. When the
// path is exactly /api/data (root), the slice returns '' and || '/' fires.
// The error log must show path: '/' not path: ''.

test('/api/data: error on root path logs pathname as /', async () => {
  const { logger, logs } = captureLogger()
  const app = createApp({
    routes: [{ path: '/', component: TestPage, getData: () => { throw new Error('boom') } }],
    configLoader: async () => ({}),
    logger,
  })
  await app.fetch(new Request('http://localhost/api/data'))
  const entry = logs.find((l) => l.level === 'error' && /api\/data.*failed/.test(l.message))
  assert.ok(entry, 'data handler error must be logged')
  assert.equal(entry!.fields!.path, '/', 'root path must resolve to / in error log')
})

// ── cacheControl on error paths ──────────────────────────────────────
//
// cacheControl is set on both the normal SSR response and the error
// fallback response. The final render fallback (renderToString fails in
// the error path) must also include it.

test('SSR: error fallback response includes Cache-Control when set', async () => {
  const app = makeApp({
    cacheControl: 'public, max-age=60',
    routes: [{
      path: '/fail',
      component: TestPage,
      getData: () => { throw new Error('boom') },
      onError: (err) => ({ title: 'Error: ' + err.message }),
    }],
  })
  const res = await app.fetch(new Request('http://localhost/fail', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  assert.equal(res.headers.get('cache-control'), 'public, max-age=60',
    'error fallback must include Cache-Control when set')
})

// ── Final render fallback ──────────────────────────────────────────────
//
// When renderToString throws even in the error path (component is broken
// regardless of data), the engine must produce a minimal HTML 500 page,
// not an unhandled exception. This is the last line of defense.

test('SSR: final fallback when renderToString fails in error path', async () => {
  const AlwaysThrow = () => { throw new Error('component broken') }
  const app = makeApp({
    // SAFETY: AlwaysThrow is a component that always throws; `as any` lets the test
    // pass a throwing function where a Preact component type is expected.
    routes: [{ path: '/broken', component: AlwaysThrow as any }],
  })
  const res = await app.fetch(new Request('http://localhost/broken', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  assert.equal(res.status, 500)
  const html = await res.text()
  assert.ok(html.includes('Render error'), 'must produce minimal fallback HTML')
})

test('SSR: final fallback response includes Cache-Control when set', async () => {
  const AlwaysThrow = () => { throw new Error('broken') }
  const app = makeApp({
    cacheControl: 'no-cache',
    // SAFETY: AlwaysThrow is a component that always throws; `as any` lets the test
    // pass a throwing function where a Preact component type is expected.
    routes: [{ path: '/broken', component: AlwaysThrow as any }],
  })
  const res = await app.fetch(new Request('http://localhost/broken', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  assert.equal(res.status, 500)
  assert.equal(res.headers.get('cache-control'), 'no-cache')
})

test('SSR: final fallback handles non-Error throw from component', async () => {
  // Component throws a string, not an Error — the final fallback must
  // coerce it via String(renderErr), not crash on .message access.
  const ThrowString = () => { throw 'string error' }
  const app = makeApp({
    // SAFETY: ThrowString throws a string (not an Error); `as any` lets the test pass
    // it where a Preact component type is expected.
    routes: [{ path: '/throw-string', component: ThrowString as any }],
  })
  const res = await app.fetch(new Request('http://localhost/throw-string', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  assert.equal(res.status, 500)
  const html = await res.text()
  assert.ok(html.includes('Render error'), 'must produce fallback HTML for non-Error throws')
})