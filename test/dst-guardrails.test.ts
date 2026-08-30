import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectMode } from '../src/mode.js'
import type { RenderMode } from '../src/types.js'
import {
  simulate, buildRun,
  genOps, genOpsWithBatches, mulberry32,
  type Op,
} from './dst/index.js'
import {
  shrinkOps, traceDiff,
  loadCorpus,
  traceHash, loadGolden, goldenPath, updateGoldenEnabled,
} from './dst-shrink.js'

// ── Shrinking helper (not a test; documents reproducibility on failure) ─
// If a DST test fails, copy the failing seed and op count here to reproduce:
//
//   test('DST repro: seed 0xXXXX, N ops', async () => {
//     const ops = genOps(mulberry32(0xXXXX), N)
//     console.log(JSON.stringify(ops, null, 2))
//     await simulate(ops)
//   })

test('DST: regression corpus replay — recorded failing seeds stay fixed', async () => {
  const entries = loadCorpus()
  for (const entry of entries) {
    const gen = entry.generator === 'genOpsWithBatches' ? genOpsWithBatches : genOps
    const ops = gen(mulberry32(entry.seed), entry.opCount)
    // A recorded case that now passes is a SUCCESS: it guards against the
    // bug's recurrence. It only fails when the old bug comes back.
    // SAFETY: corpus renderMode strings are recorded as valid RenderMode
    // values ('auto'|'ssr'|'csr'); the cast narrows the string field.
    await simulate(ops, entry.renderMode as RenderMode | undefined)
  }
})

test('DST: shrinkOps reduces a failing op list to a minimal repro', async () => {
  // Pure synthetic predicate — no engine I/O — verifies the delta-debug loop:
  // only the pair (failNext followed by reset) fails; everything else passes.
  const fails = (ops: Op[]) => {
    for (let i = 0; i < ops.length - 1; i++) {
      if (ops[i].t === 'failNext' && ops[i + 1].t === 'reset') return true
    }
    return false
  }
  const runner = async (candidate: unknown[]) => {
    // SAFETY: the shrinker passes sub-arrays of the original Op[] ops; the
    // predicate only reads .t and .length, so the cast is structural.
    if (fails(candidate as Op[])) throw new Error('synthetic failure')
  }
  const noisy: Op[] = []
  for (let i = 0; i < 40; i++) noisy.push({ t: 'config' })
  noisy.splice(12, 0, { t: 'failNext' })
  noisy.splice(13, 0, { t: 'reset' })
  for (let i = 0; i < 20; i++) noisy.push({ t: 'page', path: '/', sig: { ua: 'Mozilla/5.0', query: '', cookie: '' } })

  const minimal = await shrinkOps(runner, noisy)
  // SAFETY: shrinkOps returns a sub-array of the original Op[] ops, so its
  // elements are Op; the predicate reads .t and .length.
  assert.ok(fails(minimal as Op[]), 'minimal repro must preserve the failure')
  assert.ok(minimal.length <= 4, `shrinker must reduce 62 ops to ≤4, got ${minimal.length}`)
})

test('DST: traceDiff surfaces first diverging step', () => {
  const a = [{ op: { t: 'config' }, status: 200 }, { op: { t: 'api', path: '/' }, status: 200 }]
  const b = [{ op: { t: 'config' }, status: 200 }, { op: { t: 'api', path: '/' }, status: 500 }]
  const diff = traceDiff(a, b)
  assert.ok(diff, 'must detect divergence')
  assert.equal(diff!.index, 1)
  assert.equal(diff!.a, a[1])
  assert.equal(diff!.b, b[1])
  assert.equal(traceDiff(a, structuredClone(a)), null, 'identical traces → null')
})

test('DST: malformed request space never 500s and is byte-stable across runs', async () => {
  const paths = [
    '/show/%zz', '//browse', '/browse/', '/show/' + '9'.repeat(300),
    '/show/%E0%A4%A', '/unknown', '/show/1/extra',
  ]
  const uas = ['Mozilla/5.0 (Windows NT 10.0)', 'Mozilla/5.0 (Tizen 2.4)']
  const queries = ['', '?tv=1', '?web=1']

  // Hono's page router has different fallback semantics than matchRoute on
  // malformed paths, so we assert response-class invariants only (200/404,
  // no __DATA__ leak on a csr-detected shell), not full model prediction.
  async function sweep(): Promise<string[]> {
    const { app } = buildRun()
    const bodies: string[] = []
    for (const path of paths) {
      for (const ua of uas) {
        for (const query of queries) {
          const req = new Request('http://localhost' + path + query, { headers: { 'user-agent': ua } })
          const res = await app.fetch(req)
          assert.ok(res.status === 200 || res.status === 404, `path ${path}${query}: unexpected status ${res.status}`)
          const body = await res.text()
          if (detectMode(req) === 'csr') {
            assert.ok(!body.includes('__DATA__'), `CSR shell leaked __DATA__ for ${path}`)
          }
          bodies.push(`${res.status}:${body}`)
        }
      }
    }
    return bodies
  }

  const run1 = await sweep()
  const run2 = await sweep()
  assert.deepEqual(run1, run2, 'malformed request responses must be deterministic')
})

test('DST: golden traces — fixed seeds pinned to hashes', async () => {
  const goldens: Array<{ seed: number; n: number; mode?: RenderMode }> = [
    { seed: 1013, n: 60, mode: undefined },
    { seed: 2027, n: 60, mode: undefined },
    { seed: 3049, n: 60, mode: 'ssr' },
    { seed: 4061, n: 60, mode: 'csr' },
    { seed: 5077, n: 60 },
    { seed: 6007, n: 60 },
  ]

  const current: Record<string, string> = {}
  for (const { seed, n, mode } of goldens) {
    const { steps } = await simulate(genOps(mulberry32(seed), n), mode)
    current[`${mode ?? 'auto'}:${seed}:${n}`] = traceHash(steps)
  }

  const stored = loadGolden()
  if (!stored) {
    assert.ok(updateGoldenEnabled(), 'test/dst-golden.json missing — run DST_UPDATE_GOLDEN=1 npm test')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(goldenPath(), JSON.stringify({ version: 1, traces: current }, null, 2) + '\n')
    return
  }
  for (const [key, want] of Object.entries(stored.traces)) {
    assert.equal(current[key], want, `golden trace for ${key} changed — regenerate via DST_UPDATE_GOLDEN=1 after verifying the drift is intended`)
  }
})
