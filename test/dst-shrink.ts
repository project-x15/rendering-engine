// DST failure response: shrink failing seeds to minimal repros, persist them
// to test/dst-failures.json, diff traces on divergence. Generic on purpose —
// no imports from dst.test.ts.

import * as fs from 'node:fs'
import * as crypto from 'node:crypto'

export type OpRunner = (ops: unknown[]) => Promise<void>

/** Any throw counts as failure. */
export async function runFails(run: OpRunner, ops: unknown[]): Promise<boolean> {
  try {
    await run(ops)
    return false
  } catch {
    return true
  }
}

/** Delta-debug; keeps any removal that preserves the failure. Budget-capped. */
export async function shrinkOps(
  run: OpRunner,
  ops: unknown[],
  maxSeconds = 30,
): Promise<unknown[]> {
  let current = ops
  const deadline = Date.now() + maxSeconds * 1000

  let chunk = Math.floor(current.length / 2)
  while (chunk >= 1) {
    let i = 0
    while (i < current.length) {
      if (Date.now() > deadline) return current
      const candidate = current.slice(0, i).concat(current.slice(i + chunk))
      if (await runFails(run, candidate)) {
        current = candidate
      } else {
        i += chunk
      }
    }
    chunk = Math.floor(chunk / 2)
  }
  return current
}

export function traceDiff(a: unknown[], b: unknown[]): { index: number; a: unknown; b: unknown } | null {
  const n = Math.max(a.length, b.length)
  for (let i = 0; i < n; i++) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) {
      return { index: i, a: a[i], b: b[i] }
    }
  }
  return null
}

export function assertTracesIdentical(a: unknown[], b: unknown[], label: string): void {
  const diff = traceDiff(a, b)
  if (!diff) return
  throw new Error(
    `${label}: traces diverge at step ${diff.index}\n` +
    `  run1: ${JSON.stringify(diff.a)}\n` +
    `  run2: ${JSON.stringify(diff.b)}`,
  )
}

export interface CorpusEntry {
  seed: number
  renderMode?: string
  opCount: number
  generator: string
  minimalOps?: unknown[]
  reason: string
  recordedAt: string
}

const CORPUS_PATH = new URL('./dst-failures.json', import.meta.url).pathname

export function loadCorpus(): CorpusEntry[] {
  try {
    // SAFETY: dst-failures.json is only written by recordFailure()
    // with a `{ version: 1, failures: CorpusEntry[] }` envelope.
    return JSON.parse(fs.readFileSync(CORPUS_PATH, 'utf8')).failures as CorpusEntry[] ?? []
  } catch {
    return []
  }
}

/** Merge into the corpus; dedupe by (seed, renderMode). */
export function recordFailure(entry: CorpusEntry): void {
  const existing = loadCorpus().filter(
    (e) => !(e.seed === entry.seed && e.renderMode === entry.renderMode),
  )
  existing.push(entry)
  fs.writeFileSync(
    CORPUS_PATH,
    JSON.stringify({ version: 1, failures: existing }, null, 2) + '\n',
  )
}

// PR gate: 32 seeds × 200 ops. Nightly cron: DST_NIGHTLY=1 → 200 × 400.
interface SweepBudget {
  seedCount: number
  opCount: number
}

export function sweepBudget(): SweepBudget {
  if (process.env.DST_NIGHTLY === '1') return { seedCount: 200, opCount: 400 }
  return { seedCount: 32, opCount: 200 }
}

// Golden traces: behavior of fixed seeds pinned to sha256. A hash change means
// model/engine/generator drift; updates are explicit via DST_UPDATE_GOLDEN=1.

const GOLDEN_PATH = new URL('./dst-golden.json', import.meta.url).pathname

export function traceHash(steps: unknown[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(steps)).digest('hex')
}

export function loadGolden(): { version: number; traces: Record<string, string> } | null {
  if (!fs.existsSync(GOLDEN_PATH)) return null
  return JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'))
}

export function goldenPath(): string {
  return GOLDEN_PATH
}

export function updateGoldenEnabled(): boolean {
  return process.env.DST_UPDATE_GOLDEN === '1'
}
