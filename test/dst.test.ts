import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectMode } from '../src/mode.js'
import { matchRoute } from '../src/router.js'
import { extractDataJson, captureLogger, type CapturedLog } from './helpers.js'
import {
  simulate, guardedSimulate, buildRun, genOps,
  mulberry32, freshSim, predictConfig, applyReset,
  withClock, ROUTES, TV_UAS, WEB_UAS,
  type Signals, type Step,
} from './dst/index.js'
import { assertTracesIdentical, sweepBudget } from './dst-shrink.js'

test('DST: reproducibility — same seed yields byte-identical traces', async () => {
  const seed = 0xc0ffee
  const ops = genOps(mulberry32(seed), 200)
  const run1 = await simulate(ops)
  const run2 = await simulate(ops)
  assertTracesIdentical(run1.steps, run2.steps, 'seed 0xc0ffee')
  assert.equal(run1.world.fetchCount, run2.world.fetchCount)
  assert.equal(run1.world.beforeRenderCalls, run2.world.beforeRenderCalls)
})

test('DST: reproducibility with renderMode=ssr', async () => {
  const seed = 0xbeef
  const ops = genOps(mulberry32(seed), 200)
  const run1 = await simulate(ops, 'ssr')
  const run2 = await simulate(ops, 'ssr')
  assertTracesIdentical(run1.steps, run2.steps, 'ssr: seed 0xbeef')
})

test('DST: reproducibility with renderMode=csr', async () => {
  const seed = 0xdead
  const ops = genOps(mulberry32(seed), 200)
  const run1 = await simulate(ops, 'csr')
  const run2 = await simulate(ops, 'csr')
  assertTracesIdentical(run1.steps, run2.steps, 'csr: seed 0xdead')
})

test('DST: model sync — real fetchCount matches reference prediction across seeds', async () => {
  // The reference model predicts exactly when the fetcher is invoked. The real
  // world's fetchCount must equal the model's at every point — verified by the
  // per-op assertions, and here in aggregate across many seeds.
  const seeds = [1, 2, 3, 7, 42, 100, 256, 777, 1337, 47806]
  for (const seed of seeds) {
    const ops = genOps(mulberry32(seed), 150)
    const { world } = await simulate(ops)
    const sim = freshSim()
    for (const op of ops) {
      if (op.t === 'reset') applyReset(sim)
      else if (op.t === 'failNext') sim.failNext = true
      else if (op.t === 'page') {
        const headers = new Headers({ 'user-agent': op.sig.ua })
        if (op.sig.cookie) headers.set('cookie', op.sig.cookie)
        const req = new Request('http://localhost' + op.path + op.sig.query, { headers })
        if (detectMode(req) === 'ssr') {
          const m = matchRoute(ROUTES, op.path)
          if (m) predictConfig(sim) // config touched only by SSR pages
        }
      } else if (op.t === 'api') {
        if (matchRoute(ROUTES, op.path)) predictConfig(sim)
      } else if (op.t === 'config') {
        predictConfig(sim)
      }
    }
    assert.equal(world.fetchCount, sim.fetchCount, `seed ${seed}: fetchCount drift (real=${world.fetchCount} model=${sim.fetchCount})`)
  }
})

test('DST: model sync with renderMode=ssr — all pages touch config', async () => {
  const seeds = [5, 13, 99, 500]
  for (const seed of seeds) {
    const ops = genOps(mulberry32(seed), 100)
    const { world } = await simulate(ops, 'ssr')
    const sim = freshSim()
    for (const op of ops) {
      if (op.t === 'reset') applyReset(sim)
      else if (op.t === 'failNext') sim.failNext = true
      else if (op.t === 'page') {
        // ssr mode: all pages touch config
        const m = matchRoute(ROUTES, op.path)
        if (m) predictConfig(sim)
      } else if (op.t === 'api') {
        if (matchRoute(ROUTES, op.path)) predictConfig(sim)
      } else if (op.t === 'config') {
        predictConfig(sim)
      }
    }
    assert.equal(world.fetchCount, sim.fetchCount, `seed ${seed} ssr: fetchCount drift`)
  }
})

test('DST: model sync with renderMode=csr — no pages touch config', async () => {
  const seeds = [8, 21, 77, 333]
  for (const seed of seeds) {
    const ops = genOps(mulberry32(seed), 100)
    const { world } = await simulate(ops, 'csr')
    const sim = freshSim()
    for (const op of ops) {
      if (op.t === 'reset') applyReset(sim)
      else if (op.t === 'failNext') sim.failNext = true
      else if (op.t === 'page') {
        // csr mode: pages are CSR shell, no config touched
      } else if (op.t === 'api') {
        if (matchRoute(ROUTES, op.path)) predictConfig(sim)
      } else if (op.t === 'config') {
        predictConfig(sim)
      }
    }
    assert.equal(world.fetchCount, sim.fetchCount, `seed ${seed} csr: fetchCount drift`)
  }
})

test('DST: invariant sweep — every step valid across many seeds × 200 ops', async () => {
  // Each simulate() call already asserts per-step invariants. Budget is
  // env-tiered: 32 seeds on PR, DST_NIGHTLY=1 → 200 seeds × 400 ops.
  const { seedCount, opCount } = sweepBudget()
  const seeds = Array.from({ length: seedCount }, (_, i) => (i + 1) * 1013)
  let totalOps = 0
  for (const seed of seeds) {
    const ops = genOps(mulberry32(seed), opCount)
    await guardedSimulate(ops, { seed, generator: 'genOps', opCount })
    totalOps += ops.length
  }
  assert.ok(totalOps >= seeds.length * 200 * 0.9, `exercised ${totalOps} ops`)
})

test('DST: invariant sweep with renderMode=ssr', async () => {
  const seeds = Array.from({ length: 8 }, (_, i) => (i + 1) * 2027)
  for (const seed of seeds) {
    const ops = genOps(mulberry32(seed), 100)
    await guardedSimulate(ops, { seed, generator: 'genOps', opCount: 100, renderMode: 'ssr' })
  }
})

test('DST: invariant sweep with renderMode=csr', async () => {
  const seeds = Array.from({ length: 8 }, (_, i) => (i + 1) * 3049)
  for (const seed of seeds) {
    const ops = genOps(mulberry32(seed), 100)
    await guardedSimulate(ops, { seed, generator: 'genOps', opCount: 100, renderMode: 'csr' })
  }
})

test('DST: config failure does not poison cache — retry succeeds', async () => {
  const { app, world } = buildRun()
  world.failNext = true
  const r1 = await app.fetch(new Request('http://localhost/api/config'))
  assert.equal(r1.status, 500)
  const j1: any = await r1.json()
  // Detail goes to logs; TV clients see the generic message only.
  assert.equal(j1.error, 'Internal Server Error')
  assert.equal(world.fetchCount, 1)
  // Failure must NOT be cached — next request refetches and succeeds
  const r2 = await app.fetch(new Request('http://localhost/api/config'))
  assert.equal(r2.status, 200)
  const j2: any = await r2.json()
  assert.deepEqual(j2, { theme: 'dark', version: 2 })
  assert.equal(world.fetchCount, 2, 'failed fetch must not cache; success refetches')
})

test('DST: error routes are deterministic — flaky always 500/generic error, guarded always recovers', async () => {
  const { app } = buildRun()
  const r1 = await app.fetch(new Request('http://localhost/api/data/flaky'))
  assert.equal(r1.status, 500)
  assert.deepEqual(await r1.json(), { error: 'Internal Server Error' })
  const r2 = await app.fetch(new Request('http://localhost/flaky', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  const d2 = extractDataJson(await r2.text())
  assert.deepEqual(d2, { error: 'Internal Server Error' })
  const r3 = await app.fetch(new Request('http://localhost/guarded', { headers: { 'user-agent': 'Mozilla/5.0' } }))
  const d3 = extractDataJson(await r3.text())
  assert.deepEqual(d3, { recovered: true, msg: 'nope' })
})

test('DST: mode detection is a pure function of the request (no hidden state)', async () => {
  // detectMode must be stateless: the same request always yields the same mode
  // regardless of what ran before it. Verified across the full signal matrix.
  const matrix: Signals[] = []
  // Malformed cookies included: %-encoding that throws (catch branch), and
  // segments without '=' (continue branch). detectMode stays a pure function.
  const cookies = [
    'tv-mode=1', 'tv-mode=0', '',
    'tv-mode=%zz',
    'flag; tv-mode=1',
    'flag; tv-mode=0',
  ]
  for (const ua of [...TV_UAS, ...WEB_UAS]) {
    for (const query of ['?tv=1', '?web=1', '']) {
      for (const cookie of cookies) {
        matrix.push({ ua, query, cookie })
      }
    }
  }
  const { app } = buildRun()
  for (const sig of matrix) {
    const headers = new Headers({ 'user-agent': sig.ua })
    if (sig.cookie) headers.set('cookie', sig.cookie)
    const req = new Request('http://localhost/show/1' + sig.query, { headers })
    const mode = detectMode(req)
    const res = await app.fetch(req)
    const body = await res.text()
    if (mode === 'csr') {
      assert.ok(body.includes('<div id="app"></div>'), `CSR shell for ${JSON.stringify(sig)} (mode=${mode})`)
      assert.ok(!body.includes('__DATA__'))
    } else {
      assert.ok(body.includes('__DATA__'), `SSR for ${JSON.stringify(sig)} (mode=${mode})`)
    }
  }
})

test('DST: full determinism — logs and request IDs are reproducible with virtual clock', async () => {
  async function runOnce(): Promise<{ steps: Step[]; logs: CapturedLog[] }> {
    const { logger, logs } = captureLogger()
    const steps = await withClock(async () => {
      const ops = genOps(mulberry32(0xf11ec0de), 50)
      const result = await simulate(ops, 'auto', { logger })
      return result.steps
    })
    return { steps, logs }
  }

  const run1 = await runOnce()
  const run2 = await runOnce()

  assertTracesIdentical(run1.steps, run2.steps, 'steps')
  assert.deepEqual(
    run1.logs, run2.logs,
    'logs identical — performance.now() and crypto.randomUUID() are deterministic under VirtualClock',
  )
})