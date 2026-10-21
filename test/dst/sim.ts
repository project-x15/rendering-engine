import assert from 'node:assert/strict'
import { createApp } from '../../src/app.js'
import { detectMode } from '../../src/mode.js'
import { matchRoute } from '../../src/router.js'
import type { AppConfig, RenderMode, Route, Mode, Logger, JsonValue, ConfigStore, RuntimeBindings } from '../../src/types.js'
import { mulberry32, waitForBag, PromiseBag } from './clock.js'
import { ROUTES, SAMPLE_PATHS } from './routes.js'
import {
  freshSim, predictConfig, applyReset, expectedData, routeTagFor,
  makeFetcher, getEnv, type World,
} from './model.js'
import { type Op } from './ops.js'
import { extractDataJson } from '../helpers.js'
import { shrinkOps, recordFailure } from '../dst-shrink.js'

export interface BuildRunOptions {
  /** Custom config fetcher (defaults to makeFetcher(world)). Pass a PromiseBag
   * fetcher to enable PRNG-controlled concurrent resolution. */
  fetcher?: (signal?: AbortSignal) => Promise<AppConfig>
  circuitBreakerCooldownMs?: number
  configTtl?: number
  configTimeout?: number
  /** Logger to capture structured logs for reproducibility checks. */
  logger?: Logger
  /**
   * L2 config store. Omit for the default Cache API path, which is a no-op in
   * the Node test environment — that is what every pre-store DST trace assumes.
   */
  configStore?: (env: RuntimeBindings) => ConfigStore | null
}

export function buildRun(renderMode?: RenderMode, opts?: BuildRunOptions) {
  const world: World = { fetchCount: 0, failNext: false, loaded: false, beforeRenderCalls: 0 }
  const innerFetcher = opts?.fetcher ?? makeFetcher(world)
  // Hybrid fetcher: in sync mode (default) calls innerFetcher immediately;
  // in batch mode, traps in a PromiseBag so the PRNG controls resolution order.
  const bag = new PromiseBag()
  const bagFetcher = bag.makeFetcher()
  let batchMode = false
  const fetcher = (signal?: AbortSignal) =>
    batchMode ? bagFetcher(signal) : innerFetcher(signal)
  const routes: Route[] = ROUTES.map((r) => {
    if (r.path === '/counted') {
      return { ...r, beforeRender: () => { world.beforeRenderCalls++ } }
    }
    return r
  })
  const app = createApp({
    routes,
    title: 'DST',
    headContent: '<meta name="dst" content="1">',
    configLoader: fetcher,
    configStore: opts?.configStore,
    getEnv,
    circuitBreakerCooldownMs: opts?.circuitBreakerCooldownMs ?? 0,
    configTtl: opts?.configTtl,
    configTimeout: opts?.configTimeout,
    renderMode,
    logger: opts?.logger,
  })
  return {
    app, world, bag,
    setBatchMode: () => { batchMode = true },
    setSyncMode: () => { batchMode = false },
  }
}

// Resolve the effective mode for a page request, considering renderMode override.
export function resolveMode(req: Request, renderMode?: RenderMode): Mode {
  if (renderMode && renderMode !== 'auto') return renderMode
  return detectMode(req)
}

interface RequestHeaders {
  [key: string]: string
}

export function buildRequest(op: Op): Request {
  if (op.t === 'page') {
    const url = 'http://localhost' + op.path + op.sig.query
    const headers: RequestHeaders = { 'user-agent': op.sig.ua }
    if (op.sig.cookie) headers['cookie'] = op.sig.cookie
    return new Request(url, { headers })
  }
  if (op.t === 'api') return new Request('http://localhost/api/data' + op.path)
  return new Request('http://localhost/api/config')
}

// One observable step in the trace
export interface Step {
  op: Op
  status: number
  bodyKind: 'html' | 'json'
  // normalized, comparable payload
  payload: unknown
  // mode the page resolved to (page ops only)
  mode?: Mode
}

// Spec value for sanitized error responses. Deliberately NOT imported from
// the engine — the reference model is an independent spec; sharing the
// constant would let an engine-side typo pass the simulation.
const GENERIC_ERROR = 'Internal Server Error'

// Run a precomputed op list through a fresh app, returning the trace + world
export async function simulate(ops: Op[], renderMode?: RenderMode, opts?: BuildRunOptions): Promise<{ steps: Step[]; world: World }> {
  let { app, world, bag, setBatchMode, setSyncMode } = buildRun(renderMode, opts)
  const sim = freshSim()
  const steps: Step[] = []
  const rng = mulberry32(0) // PRNG for batch resolution order (seed 0 — deterministic)

  for (const op of ops) {
    if (op.t === 'reset') {
      // True isolate restart: the app exposes no reset endpoint, so we rebuild
      // the app + world from scratch. This recreates the config loader with a
      // fresh L1 (empty) and a new fetcher closure (counter → 0), matching what
      // a real isolate restart does on Workers. The reference model is reset to
      // match via applyReset. L2 (Cache API) is not available in the Node.js
      // test env, so the rebuilt loader has nothing to fall back on; the next
      // config-touching op must refetch — exactly what the model predicts.
      const rebuilt = buildRun(renderMode, opts)
      app = rebuilt.app
      world = rebuilt.world
      bag = rebuilt.bag
      setBatchMode = rebuilt.setBatchMode
      setSyncMode = rebuilt.setSyncMode
      applyReset(sim)
      steps.push({ op, status: -1, bodyKind: 'json', payload: { reset: true } })
      continue
    }
    if (op.t === 'failNext') {
      sim.failNext = true
      world.failNext = true
      steps.push({ op, status: -1, bodyKind: 'json', payload: { failNext: true } })
      continue
    }

    if (op.t === 'batch') {
      // ── Concurrent batch: fire all sub-ops simultaneously ──
      // The hybrid fetcher is in batch mode, so config.load() traps in the
      // PromiseBag. Due to dedup, N concurrent requests produce 1 bag entry
      // (if L1 is empty) or 0 (if L1 is populated). The PRNG resolves the bag
      // entry, and all requests proceed with the same config. The reference
      // model predicts the config once; any response that disagrees is a bug.
      setBatchMode()

      const subReqs = op.subOps.map((subOp) => ({ subOp, req: buildRequest(subOp) }))

      const responsePromises = subReqs.map(({ req }) => app.fetch(req))

      // Wait for the fetcher to be called (L1 empty → dedup → 1 bag entry)
      await waitForBag(bag)

      // Resolve the fetch via PRNG; predictConfig advances the model once
      let batchCfg: AppConfig = {}
      let batchCfgOk = true
      if (bag.size > 0) {
        const cfgRes = predictConfig(sim)
        // Sync world with model: the bag fetcher bypasses makeFetcher(world),
        // so world.fetchCount/loaded don't update automatically. Without this,
        // a later sequential op's makeFetcher(world) returns a different version
        // than the model predicts — a harness bug the DST sweep discovered.
        world.fetchCount = sim.fetchCount
        world.loaded = sim.loaded
        if (cfgRes.ok) {
          batchCfg = cfgRes.cfg
          await bag.resolveOne(rng, batchCfg)
        } else {
          batchCfgOk = false
          world.failNext = false // consume the flag (inner fetcher would have)
          await bag.rejectOne(rng, new Error(cfgRes.err))
        }
      } else {
        // L1 hit — config is cached, no fetch needed
        const cfgRes = predictConfig(sim)
        batchCfgOk = cfgRes.ok
        batchCfg = cfgRes.ok ? cfgRes.cfg : {}
      }

      const responses = await Promise.all(responsePromises)

      for (let i = 0; i < responses.length; i++) {
        const { subOp } = subReqs[i]
        const res = responses[i]

        if (subOp.t === 'page') {
          const req = subReqs[i].req
          const mode = resolveMode(req, renderMode)
          const html = await res.text()
          let payload: JsonValue = null
          if (mode === 'csr') {
            assert.ok(html.includes('<div id="app"></div>'), 'batch CSR: empty #app')
            assert.ok(!html.includes('__DATA__'), 'batch CSR: no __DATA__')
            payload = { shell: true }
          } else {
            assert.equal(res.status, 200, 'batch SSR: status 200')
            assert.ok(html.includes('__DATA__'), 'batch SSR: has __DATA__')
            const matched = matchRoute(ROUTES, subOp.path)
            assert.ok(matched, 'batch SSR: path must match')
            const tag = routeTagFor(subOp.path)!
            const cfg = batchCfgOk ? batchCfg : {}
            if (tag === 'flaky' || tag === 'guarded') {
              payload = tag === 'guarded' ? { recovered: true, msg: 'nope' } : { error: GENERIC_ERROR }
            } else if (tag === 'static') {
              payload = {}
            } else {
              payload = expectedData(tag, matched.params, 'ssr', cfg, subOp.path.length)
            }
            if (tag === 'counted') sim.beforeRenderCalls++
            const actual = extractDataJson(html)
            assert.deepEqual(actual, payload, `batch SSR __DATA__ mismatch for ${subOp.path}`)
          }
          steps.push({ op: subOp, status: res.status, bodyKind: 'html', payload, mode })
        } else if (subOp.t === 'api') {
          const json: any = await res.json()
          const matched = matchRoute(ROUTES, subOp.path)
          let payload: JsonValue
          if (!matched) {
            assert.equal(res.status, 404, 'batch api: unknown route → 404')
            payload = { error: 'Not found' }
          } else {
            const tag = routeTagFor(subOp.path)!
            const cfg = batchCfgOk ? batchCfg : {}
            if (tag === 'flaky' || tag === 'guarded') {
              assert.equal(res.status, 500, 'batch api: throwing getData → 500')
              payload = { error: GENERIC_ERROR }
            } else if (tag === 'static') {
              assert.equal(res.status, 200)
              payload = {}
            } else {
              assert.equal(res.status, 200)
              payload = expectedData(tag, matched.params, 'csr', cfg, ('/api/data' + subOp.path).length)
              if (tag === 'counted') sim.beforeRenderCalls++ // hook fires on /api/data too
            }
          }
          assert.deepEqual(json, payload, `batch api /api/data${subOp.path} payload mismatch`)
          steps.push({ op: subOp, status: res.status, bodyKind: 'json', payload })
        } else {
          const json: any = await res.json()
          if (!batchCfgOk) {
            assert.equal(res.status, 500, 'batch /api/config down → 500')
            assert.deepEqual(json, { error: GENERIC_ERROR })
            steps.push({ op: subOp, status: res.status, bodyKind: 'json', payload: { error: GENERIC_ERROR } })
          } else {
            assert.equal(res.status, 200)
            assert.deepEqual(json, batchCfg, 'batch /api/config payload mismatch')
            steps.push({ op: subOp, status: res.status, bodyKind: 'json', payload: batchCfg })
          }
        }
      }

      setSyncMode()
      continue
    }

    const req = buildRequest(op)
    const res = await app.fetch(req)

    if (op.t === 'page') {
      const mode = resolveMode(req, renderMode)
      const html = await res.text()
      let payload: JsonValue = null
      if (mode === 'csr') {
        // CSR shell invariants
        assert.ok(html.includes('<div id="app"></div>'), 'CSR: empty #app')
        assert.ok(html.includes('tv-mode'), 'CSR: tv-mode body class')
        assert.ok(!html.includes('__DATA__'), 'CSR: must not leak __DATA__')
        payload = { shell: true }
      } else {
        // SSR invariants
        assert.equal(res.status, 200, 'SSR: status 200')
        assert.ok(html.includes('__DATA__'), 'SSR: has __DATA__')
        assert.ok(html.includes('<meta name="dst" content="1">'), 'SSR: headContent injected')
        assert.ok(html.includes('<title>DST</title>'), 'SSR: title present')
        assert.ok(!html.includes('secret'), 'no secret leakage')
        const matched = matchRoute(ROUTES, op.path)
        assert.ok(matched, 'SSR: sampled path must match a route')
        const tag = routeTagFor(op.path)!
        const cfgRes = predictConfig(sim)
        // Config is optional data: a failed load degrades to {} and getData
        // still runs (graceful degradation). Only a throwing getData reaches
        // the onError/catch path — a config failure no longer does. The
        // failure is logged (not swallowed) but the page still renders.
        const cfg = cfgRes.ok ? cfgRes.cfg : {}
        if (tag === 'flaky' || tag === 'guarded') {
          // getData throws → error path
          if (tag === 'guarded') {
            payload = { recovered: true, msg: 'nope' }
          } else {
            payload = { error: GENERIC_ERROR }
          }
        } else if (tag === 'static') {
          payload = {}
        } else {
          payload = expectedData(tag, matched.params, 'ssr', cfg, op.path.length)
        }
        if (tag === 'counted') {
          sim.beforeRenderCalls++
        }
        const actual = extractDataJson(html)
        assert.deepEqual(actual, payload, `SSR __DATA__ mismatch for path ${op.path} (cfg ${JSON.stringify(cfgRes)})`)
      }
      steps.push({ op, status: res.status, bodyKind: 'html', payload, mode })
      continue
    }

    if (op.t === 'api') {
      const json: any = await res.json()
      const matched = matchRoute(ROUTES, op.path)
      let payload: JsonValue
      if (!matched) {
        assert.equal(res.status, 404, 'api: unknown route → 404')
        payload = { error: 'Not found' }
      } else {
        const tag = routeTagFor(op.path)!
        const cfgRes = predictConfig(sim)
        // Config failure degrades to {} — /api/data still serves page data
        // (200), unlike /api/config which surfaces the 500 to TV clients.
        const cfg = cfgRes.ok ? cfgRes.cfg : {}
        if (tag === 'flaky' || tag === 'guarded') {
          assert.equal(res.status, 500, 'api: throwing getData → 500')
          payload = { error: GENERIC_ERROR }
        } else if (tag === 'static') {
          assert.equal(res.status, 200)
          payload = {}
        } else {
          assert.equal(res.status, 200)
          // /api/data uses mode 'csr'; getEnv uses c.req.path which is '/api/data' + op.path
          payload = expectedData(tag, matched.params, 'csr', cfg, ('/api/data' + op.path).length)
          if (tag === 'counted') sim.beforeRenderCalls++ // hook fires on /api/data too
        }
      }
      assert.deepEqual(json, payload, `api /api/data${op.path} payload mismatch`)
      steps.push({ op, status: res.status, bodyKind: 'json', payload })
      continue
    }

    const cfgRes = predictConfig(sim)
    const json: any = await res.json()
    if (!cfgRes.ok) {
      assert.equal(res.status, 500, '/api/config down → 500')
      assert.deepEqual(json, { error: GENERIC_ERROR })
      steps.push({ op, status: res.status, bodyKind: 'json', payload: { error: GENERIC_ERROR } })
    } else {
      assert.equal(res.status, 200)
      assert.deepEqual(json, cfgRes.cfg, '/api/config payload mismatch')
      steps.push({ op, status: res.status, bodyKind: 'json', payload: cfgRes.cfg })
    }
  }

  return { steps, world }
}

// ── Failure capture wrapper ───────────────────────────────────────────
// On failure: shrink to a minimal repro, merge into dst-failures.json, rethrow.
export interface SweepMeta {
  seed: number
  generator: string
  opCount: number
  renderMode?: RenderMode
}

export async function guardedSimulate(ops: Op[], meta: SweepMeta): Promise<{ steps: Step[]; world: World }> {
  try {
    return await simulate(ops, meta.renderMode)
  } catch (err) {
    // SAFETY: shrinkOps is generic over unknown[] but the ops here are always
    // Op[] (they originate from the typed ops parameter); the casts only bridge
    // the generic shrinker signature and pass back slices of the same array.
    const minimal = await shrinkOps(
      (candidate) => simulate(candidate as Op[], meta.renderMode).then(() => {}),
      ops as unknown[],
    )
    recordFailure({
      seed: meta.seed,
      renderMode: meta.renderMode,
      opCount: meta.opCount,
      generator: meta.generator,
      minimalOps: minimal,
      reason: err instanceof Error ? err.message : String(err),
      recordedAt: new Date().toISOString(),
    })
    console.error(
      `[dst] seed ${meta.seed} (generator ${meta.generator}) FAILED\n` +
      `[dst] minimal ${minimal.length}-op repro written to test/dst-failures.json:\n` +
      JSON.stringify(minimal),
    )
    throw err
  }
}

// ── Concurrent simulation (Strategy 2 integrated into the harness) ─────
// The sequential simulate() never has two requests in flight at once. This
// function fires a batch of N requests concurrently through the full app
// (routes, mode detection, SSR, error paths), traps their config fetcher calls
// in a PromiseBag, and uses the PRNG to control resolution order. The existing
// invariant checks (reference model, __DATA__ shape, SSR/CSR invariants) run
// against every concurrent batch — the harness itself is now concurrency-aware.

export interface ConcurrentStep {
  path: string
  status: number
  payload: unknown
  mode: Mode
}

export async function simulateConcurrent(
  batchSize: number,
  seed: number,
  renderMode?: RenderMode,
): Promise<{ steps: ConcurrentStep[]; fetchCount: number }> {
  const rng = mulberry32(seed)
  const bag = new PromiseBag()
  const { app } = buildRun(renderMode, { fetcher: bag.makeFetcher() })
  const sim = freshSim()

  // Generate random paths (same distribution as genOps page requests)
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rng() * arr.length)]
  const int = (max: number) => Math.floor(rng() * max)
  const paths = Array.from({ length: batchSize }, () => {
    const tmpl = pick(SAMPLE_PATHS)
    return tmpl.replace(':id', String(int(9000) + 100)).replace(':s', String(int(9) + 1))
  })

  // Build requests (web UA → SSR mode so config is exercised)
  const requests = paths.map(
    (path) => new Request('http://localhost' + path, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0)' } }),
  )

  // Fire all requests concurrently — their config.load() calls dedup to 1 fetch
  const responsePromises = requests.map((req) => app.fetch(req))

  // Wait for the fetcher to be called (L1 empty → dedup → 1 bag entry)
  await waitForBag(bag)
  const fetchCount = bag.size // capture before resolution (dedup: 1, L1 hit: 0)

  // Resolve the fetch via PRNG; predictConfig advances the reference model once
  let cfg: AppConfig = {}
  if (bag.size > 0) {
    const cfgRes = predictConfig(sim)
    cfg = cfgRes.ok ? cfgRes.cfg : {}
    await bag.resolveOne(rng, cfg)
  }

  const responses = await Promise.all(responsePromises)

  const steps: ConcurrentStep[] = []
  for (let i = 0; i < responses.length; i++) {
    const path = paths[i]
    const req = requests[i]
    const res = responses[i]
    const mode = resolveMode(req, renderMode)

    if (mode === 'csr') {
      const html = await res.text()
      assert.ok(html.includes('<div id="app"></div>'), `concurrent CSR: empty #app for ${path}`)
      assert.ok(!html.includes('__DATA__'), `concurrent CSR: no __DATA__ for ${path}`)
      steps.push({ path, status: res.status, payload: { shell: true }, mode })
    } else {
      const html = await res.text()
      assert.ok(html.includes('__DATA__'), `concurrent SSR: has __DATA__ for ${path}`)
      const matched = matchRoute(ROUTES, path)
      assert.ok(matched, `concurrent: path ${path} must match a route`)
      const tag = routeTagFor(path)!

      let payload: JsonValue
      if (tag === 'flaky' || tag === 'guarded') {
        payload = tag === 'guarded' ? { recovered: true, msg: 'nope' } : { error: GENERIC_ERROR }
      } else if (tag === 'static') {
        payload = {}
      } else {
        payload = expectedData(tag, matched.params, 'ssr', cfg, path.length)
      }
      if (tag === 'counted') sim.beforeRenderCalls++

      const actual = extractDataJson(html)
      assert.deepEqual(actual, payload, `concurrent SSR __DATA__ mismatch for ${path}`)
      steps.push({ path, status: res.status, payload, mode })
    }
  }

  return { steps, fetchCount }
}
