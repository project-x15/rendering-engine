import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildRun, applyReset, predictConfig, freshSim, mulberry32,
  type Sim,
} from './dst/index.js'
import { captureLogger } from './helpers.js'
import type { AppConfig, ConfigStore } from '../src/types.js'

// ── DST for the ConfigStore seam ───────────────────────────────────────
//
// The main DST suite assumes L2 is absent (Cache API, a no-op in Node), so
// every trace it records ends at "L1 empty → refetch". This suite gives the
// reference model an L2 dimension and drives random op sequences through the
// app with a real, external store.
//
// Properties under test:
//   1. Same seed → byte-identical trace, with a store configured.
//   2. reset() clears L1 only; a warm store still serves without a refetch.
//   3. A throwing store read is a miss: the fetch happens, the request is 200.
//   4. A throwing store write never fails a request and leaves the store empty.
//   5. Concurrent cold requests share one fetch and one write (L1 dedup holds
//      across the seam).
//   6. Model parity on every step: fetch count and write count match prediction.

type StoreOp =
  | { t: 'config' }
  | { t: 'staticPage' }
  | { t: 'staticApi' }
  | { t: 'reset' }
  | { t: 'readFail' }
  | { t: 'writeFail' }
  | { t: 'batch'; n: number }

function genStoreOps(rng: () => number, n: number): StoreOp[] {
  const ops: StoreOp[] = []
  for (let i = 0; i < n; i++) {
    const roll = rng()
    if (roll < 0.45) ops.push({ t: 'config' })
    else if (roll < 0.65) ops.push({ t: 'staticPage' })
    else if (roll < 0.78) ops.push({ t: 'staticApi' })
    else if (roll < 0.86) ops.push({ t: 'reset' })
    else if (roll < 0.92) ops.push({ t: 'readFail' })
    else if (roll < 0.97) ops.push({ t: 'writeFail' })
    else ops.push({ t: 'batch', n: 3 + Math.floor(rng() * 6) })
  }
  return ops
}

interface DstStoreState {
  value: AppConfig | null
  puts: number
  gets: number
  readFail: boolean
  writeFail: boolean
}

function createDstStore() {
  const state: DstStoreState = {
    value: null,
    puts: 0,
    gets: 0,
    readFail: false,
    writeFail: false,
  }
  const store: ConfigStore = {
    async get() {
      state.gets++
      if (state.readFail) {
        state.readFail = false
        throw new Error('store read down')
      }
      return state.value === null ? null : structuredClone(state.value)
    },
    async put(_key, value) {
      if (state.writeFail) {
        state.writeFail = false
        throw new Error('store write down')
      }
      state.value = structuredClone(value)
      state.puts++
    },
  }
  return { state, store }
}

/** Let fire-and-forget writes land before comparing counters. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

const GENERIC_ERROR = 'Internal Server Error'

async function runStore(ops: StoreOp[]) {
  const { logger, logs } = captureLogger()
  const dst = createDstStore()
  const build = () => buildRun(undefined, { configStore: () => dst.store, logger })

  let run = build()
  const sim: Sim = freshSim()
  sim.hasStore = true
  const steps: string[] = []

  for (const op of ops) {
    if (op.t === 'reset') {
      // Isolate restart: new app + loader, same store. L2 must survive.
      run = build()
      applyReset(sim)
      steps.push('reset')
      continue
    }
    if (op.t === 'readFail') {
      dst.state.readFail = true
      sim.storeReadFail = true
      steps.push('readFail')
      continue
    }
    if (op.t === 'writeFail') {
      dst.state.writeFail = true
      sim.storeWriteFail = true
      steps.push('writeFail')
      continue
    }

    if (op.t === 'batch') {
      const predicted = predictConfig(sim)
      const responses = await Promise.all(
        Array.from({ length: op.n }, () => run.app.request('/api/config')),
      )
      for (const res of responses) {
        if (!predicted.ok) {
          assert.equal(res.status, 500, 'batch: config down → 500')
          assert.deepEqual(await res.json(), { error: GENERIC_ERROR })
        } else {
          assert.equal(res.status, 200, 'batch: status 200')
          assert.deepEqual(await res.json(), predicted.cfg, 'batch: every response carries the same config')
        }
      }
      steps.push(`batch:${op.n}:${predicted.ok ? JSON.stringify(predicted.cfg) : 'err'}`)
      await settle()
      assert.equal(run.world.fetchCount, sim.fetchCount, 'batch: fetcher calls match the model')
      assert.equal(dst.state.puts, sim.storePuts, 'batch: store writes match the model')
      continue
    }

    const predicted = predictConfig(sim)
    if (op.t === 'config') {
      const res = await run.app.request('/api/config')
      if (!predicted.ok) {
        assert.equal(res.status, 500, 'config: outage → 500')
        assert.deepEqual(await res.json(), { error: GENERIC_ERROR })
        steps.push('config:err')
      } else {
        assert.equal(res.status, 200, 'config: status 200')
        assert.deepEqual(await res.json(), predicted.cfg, 'config: payload matches the model')
        steps.push('config:' + JSON.stringify(predicted.cfg))
      }
    } else {
      // Static routes carry no config-derived data, so a store failure must
      // still produce a 200 page or payload.
      const path = op.t === 'staticPage' ? '/static' : '/api/data/static'
      const res = await run.app.request(path)
      assert.equal(res.status, 200, op.t + ': status 200 regardless of store state')
      steps.push(op.t + ':ok')
    }

    await settle()
    assert.equal(run.world.fetchCount, sim.fetchCount, 'fetcher calls match the model')
    assert.equal(dst.state.puts, sim.storePuts, 'store writes match the model')
  }

  return { steps, sim, dst, world: run.world, logs }
}

// ── Properties ─────────────────────────────────────────────────────────

test('DST store: reproducible traces with a store configured', async () => {
  const ops = genStoreOps(mulberry32(0x5701e), 150)
  const a = await runStore(ops)
  const b = await runStore(ops)
  assert.deepEqual(a.steps, b.steps, 'same seed must produce an identical trace')
  assert.equal(a.world.fetchCount, b.world.fetchCount)
  assert.equal(a.dst.state.puts, b.dst.state.puts)
  assert.deepEqual(a.dst.state.value, b.dst.state.value)
})

test('DST store: model parity across seeds', async () => {
  for (const seed of [1, 7, 42, 99, 256, 777, 1337]) {
    const { sim, dst } = await runStore(genStoreOps(mulberry32(seed), 120))
    assert.equal(dst.state.puts, sim.storePuts, `seed ${seed}: write count`)
    assert.deepEqual(dst.state.value, sim.storeValue, `seed ${seed}: store contents`)
  }
})

test('DST store: reset clears L1 only — a warm store serves without refetch', async () => {
  const { world, dst } = await runStore([{ t: 'config' }, { t: 'reset' }, { t: 'config' }])
  assert.equal(world.fetchCount, 0, 'the rebuilt loader must read the store, not origin')
  assert.equal(dst.state.puts, 1, 'exactly one write, from the first load')
  assert.deepEqual(dst.state.value, { theme: 'dark', version: 1 })
})

test('DST store: a throwing read is a miss — request succeeds and refetches', async () => {
  const { world, dst, logs } = await runStore([
    { t: 'config' },
    { t: 'reset' },
    { t: 'readFail' },
    { t: 'config' },
  ])
  assert.equal(world.fetchCount, 1, 'store miss must fall through to the fetcher')
  assert.equal(dst.state.puts, 2, 'the refetch rewrites the store')
  assert.ok(
    logs.some((l) => /L2 read failed/.test(l.message)),
    'a store outage is logged, not swallowed',
  )
})

test('DST store: a throwing write never fails a request and leaves the store empty', async () => {
  const { dst, logs } = await runStore([{ t: 'writeFail' }, { t: 'config' }])
  assert.equal(dst.state.puts, 0, 'the failed write must not persist')
  assert.equal(dst.state.value, null, 'store stays empty')
  assert.ok(
    logs.some((l) => /L2 cache write failed/.test(l.message)),
    'a write failure is logged',
  )
})

test('DST store: after a failed write, the next load refetches and persists', async () => {
  const { world, dst } = await runStore([
    { t: 'writeFail' },
    { t: 'config' },
    { t: 'reset' },
    { t: 'config' },
  ])
  assert.equal(world.fetchCount, 1, 'empty store after restart forces one refetch')
  assert.equal(dst.state.puts, 1, 'the recovery load writes successfully')
  // The rebuilt world starts its counter at 0, so the recovery fetch is version 1.
  assert.deepEqual(dst.state.value, { theme: 'dark', version: 1 })
})

test('DST store: concurrent cold requests share one fetch and one write', async () => {
  const { world, dst } = await runStore([{ t: 'batch', n: 8 }])
  assert.equal(world.fetchCount, 1, 'L1 dedup must hold across the store seam')
  assert.equal(dst.state.puts, 1, 'one write for one fetch')
})

test('DST store: concurrent warm requests skip origin entirely', async () => {
  const { world } = await runStore([{ t: 'config' }, { t: 'reset' }, { t: 'batch', n: 8 }])
  assert.equal(world.fetchCount, 0, 'a warm store means zero origin calls')
})

test('DST store: no store configured keeps the pre-store behavior', async () => {
  // Guardrail: the main DST suite relies on L2 being absent. A run without a
  // configStore must never invent one.
  const { logger } = captureLogger()
  const run = buildRun(undefined, { logger })
  await run.app.request('/api/config')
  const sim = freshSim()
  assert.equal(sim.hasStore, false, 'freshSim defaults to no L2')
  assert.equal(run.world.fetchCount, 1)
})
