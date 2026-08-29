import { SAMPLE_PATHS } from './routes.js'

// ── Operation model ────────────────────────────────────────────────────
export type Signals = { ua: string; query: string; cookie: string }
export type Op =
  | { t: 'page'; path: string; sig: Signals }
  | { t: 'api'; path: string }
  | { t: 'config' }
  | { t: 'reset' }       // config.reset() — clears L1
  | { t: 'failNext' }    // inject failure into the next fetcher invocation
  | { t: 'batch'; subOps: Op[] }  // concurrent batch — PRNG controls resolution order

export const TV_UAS = [
  'Mozilla/5.0 (Tizen 2.4)',
  'Mozilla/5.0 (WebOS/1.0)',
  'Roku/10.0',
  'Mozilla/5.0 (AppleCoreMedia)',
]
export const WEB_UAS = [
  'Mozilla/5.0 (Windows NT 10.0)',
  'Mozilla/5.0 (Macintosh)',
  'Mozilla/5.0 (X11; Linux)',
]

export function genOps(rng: () => number, n: number): Op[] {
  const ops: Op[] = []
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rng() * arr.length)]
  const int = (max: number) => Math.floor(rng() * max)
  for (let i = 0; i < n; i++) {
    const roll = rng()
    if (roll < 0.5) {
      // page request — sample a path + mode signals
      const tmpl = pick(SAMPLE_PATHS)
      const path = tmpl
        .replace(':id', String(int(9000) + 100))
        .replace(':s', String(int(9) + 1))
      const r2 = rng()
      const sig: Signals = {
        ua: r2 < 0.35 ? pick(TV_UAS) : pick(WEB_UAS),
        query: r2 < 0.12 ? '?tv=1' : r2 < 0.24 ? '?web=1' : '',
        cookie: r2 < 0.05 ? 'tv-mode=1' : r2 < 0.10 ? 'tv-mode=0' : '',
      }
      ops.push({ t: 'page', path, sig })
    } else if (roll < 0.75) {
      const tmpl = pick(SAMPLE_PATHS)
      const path = tmpl.replace(':id', String(int(9000) + 100)).replace(':s', String(int(9) + 1))
      ops.push({ t: 'api', path })
    } else if (roll < 0.88) {
      ops.push({ t: 'config' })
    } else if (roll < 0.94) {
      ops.push({ t: 'reset' })
    } else {
      ops.push({ t: 'failNext' })
    }
  }
  return ops
}

// ── Op generator with concurrent batches ────────────────────────────────
// Generates the same sequential ops as genOps(), but ~15% of ops are concurrent
// batches of 3-8 sub-ops (page, api, config). Batches do NOT include reset or
// failNext — those remain sequential to keep the reference model order-independent.
// When simulate() encounters a batch, it fires all sub-ops concurrently through
// the app, traps their config fetcher calls in a PromiseBag, and uses the PRNG
// to control resolution order. The reference model predicts the config once
// (dedup); any response that disagrees is a bug the simulation discovered.
export function genOpsWithBatches(rng: () => number, n: number): Op[] {
  const ops: Op[] = []
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rng() * arr.length)]
  const int = (max: number) => Math.floor(rng() * max)
  for (let i = 0; i < n; i++) {
    const roll = rng()
    if (roll < 0.15) {
      // ~10% batches are 12-32 ops — dedup under TV-client burst load.
      const bigBatch = rng() < 0.1
      const batchSize = bigBatch ? 12 + int(21) : 3 + int(6)
      const subOps: Op[] = []
      for (let j = 0; j < batchSize; j++) {
        const subRoll = rng()
        if (subRoll < 0.5) {
          const tmpl = pick(SAMPLE_PATHS)
          const path = tmpl.replace(':id', String(int(9000) + 100)).replace(':s', String(int(9) + 1))
          const r2 = rng()
          const sig: Signals = {
            ua: r2 < 0.35 ? pick(TV_UAS) : pick(WEB_UAS),
            query: r2 < 0.12 ? '?tv=1' : r2 < 0.24 ? '?web=1' : '',
            cookie: r2 < 0.05 ? 'tv-mode=1' : r2 < 0.10 ? 'tv-mode=0' : '',
          }
          subOps.push({ t: 'page', path, sig })
        } else if (subRoll < 0.8) {
          const tmpl = pick(SAMPLE_PATHS)
          const path = tmpl.replace(':id', String(int(9000) + 100)).replace(':s', String(int(9) + 1))
          subOps.push({ t: 'api', path })
        } else {
          subOps.push({ t: 'config' })
        }
      }
      ops.push({ t: 'batch', subOps })
    } else {
      // sequential op (same distribution as genOps)
      const seqRoll = rng()
      if (seqRoll < 0.5) {
        const tmpl = pick(SAMPLE_PATHS)
        const path = tmpl.replace(':id', String(int(9000) + 100)).replace(':s', String(int(9) + 1))
        const r2 = rng()
        const sig: Signals = {
          ua: r2 < 0.35 ? pick(TV_UAS) : pick(WEB_UAS),
          query: r2 < 0.12 ? '?tv=1' : r2 < 0.24 ? '?web=1' : '',
          cookie: r2 < 0.05 ? 'tv-mode=1' : r2 < 0.10 ? 'tv-mode=0' : '',
        }
        ops.push({ t: 'page', path, sig })
      } else if (seqRoll < 0.75) {
        const tmpl = pick(SAMPLE_PATHS)
        const path = tmpl.replace(':id', String(int(9000) + 100)).replace(':s', String(int(9) + 1))
        ops.push({ t: 'api', path })
      } else if (seqRoll < 0.88) {
        ops.push({ t: 'config' })
      } else if (seqRoll < 0.94) {
        ops.push({ t: 'reset' })
      } else {
        ops.push({ t: 'failNext' })
      }
    }
  }
  return ops
}

