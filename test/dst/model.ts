import type { Context } from 'hono'
import { matchRoute } from '../../src/router.js'
import type { AppConfig, Mode } from '../../src/types.js'
import { ROUTES } from './routes.js'

// ── Reference model (independent of the code under test) ───────────────
// Mirrors the engine's config cache state machine so we can predict, for
// each op, exactly what the response should be — without trusting the app.
export interface Sim {
  fetchCount: number   // how many times the fetcher should have been invoked
  loaded: boolean       // L1 populated?
  cachedVersion: number // version captured at last successful load
  failNext: boolean     // next fetch must throw (then consume)
  beforeRenderCalls: number
}

export function freshSim(): Sim {
  return { fetchCount: 0, loaded: false, cachedVersion: 0, failNext: false, beforeRenderCalls: 0 }
}

// Predict the config a config-touching op will observe (and advance the model).
export function predictConfig(sim: Sim): { ok: true; cfg: AppConfig } | { ok: false; err: string } {
  if (sim.loaded) return { ok: true, cfg: { theme: 'dark', version: sim.cachedVersion } }
  // L1 empty — must fetch
  sim.fetchCount++
  if (sim.failNext) {
    sim.failNext = false
    sim.loaded = false
    return { ok: false, err: 'config-down' }
  }
  sim.loaded = true
  sim.cachedVersion = sim.fetchCount
  return { ok: true, cfg: { theme: 'dark', version: sim.fetchCount } }
}

export function applyReset(sim: Sim): void {
  // True isolate restart: L1 is cleared (new in-memory state), the fetcher
  // closure is recreated (counter → 0), and all transient flags reset. L2
  // (Cache API) is unavailable in the Node.js test environment, so nothing
  // persists across the restart. The model must mirror this exactly — a partial
  // reset (clearing only loaded/cachedVersion) is what caused the model/engine
  // divergence: the model predicted a refetch while the real engine served L1.
  sim.fetchCount = 0
  sim.loaded = false
  sim.cachedVersion = 0
  sim.failNext = false
  sim.beforeRenderCalls = 0
}

// Expected getData result for a matched route (pure, recomputed independently)
export function expectedData(
  routeTag: string,
  params: Record<string, string>,
  mode: Mode,
  cfg: AppConfig,
  pathLen: number,
): AppConfig {
  return {
    route: routeTag,
    id: params.id ?? null,
    season: params.s ?? null,
    mode,
    theme: cfg.theme ?? 'none',
    version: cfg.version ?? 0,
    envKey: 'k' + pathLen,
  }
}

export function routeTagFor(path: string): string | null {
  const m = matchRoute(ROUTES, path)
  if (!m) return null
  const r = m.route
  if (r.path === '/') return 'home'
  if (r.path === '/browse') return 'browse'
  if (r.path === '/show/:id') return 'show'
  if (r.path === '/watch/:id/season/:s') return 'watch'
  if (r.path === '/static') return 'static'
  if (r.path === '/flaky') return 'flaky'
  if (r.path === '/guarded') return 'guarded'
  if (r.path === '/counted') return 'counted'
  return null
}

// ── The world (mutable, deterministic) ──────────────────────────────────
export interface World {
  fetchCount: number
  failNext: boolean
  loaded: boolean
  beforeRenderCalls: number
}

export function makeFetcher(world: World) {
  return async (): Promise<AppConfig> => {
    world.fetchCount++
    if (world.failNext) {
      world.failNext = false
      world.loaded = false
      throw new Error('config-down')
    }
    world.loaded = true
    return { theme: 'dark', version: world.fetchCount }
  }
}

// Deterministic getEnv — pure function of the request path length
export function getEnv(c: Context) {
  return { key: 'k' + c.req.path.length }
}

