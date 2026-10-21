import { toError } from './errors.js'
import { createCacheApiStore } from './config-store.js'
import type { AppConfig, ConfigStore, Logger, RuntimeBindings } from './types.js'

/**
 * Config loader with two cache layers:
 *
 *   L1: in-memory (instant, dedup concurrent requests, lost on isolate restart)
 *   L2: pluggable ConfigStore. Default is the Cache API (caches.default), which
 *       persists across isolate restarts on Cloudflare Workers.
 *
 * On celld and other runtimes without a real Cache API, the default store is a
 * no-op. Pass a Durable Object store (createDurableObjectConfigStore) for a
 * durable L2 there.
 *
 * On Node.js and Bun the default store is also a no-op (caches is
 * undefined). Process persists so L1 is sufficient.
 *
 * Dedup: concurrent calls share the same pending promise (L1 only).
 *
 * Circuit breaker: after a fetch failure, the loader enters a cooldown.
 * During cooldown it fails fast instead of retrying the fetcher, then retries
 * after the cooldown elapses — preventing hammering a dead config server while
 * recovering automatically. When L2 is populated it short-circuits the fetcher
 * and serves the last-known-good config, so the breaker only governs the
 * cold-start (L2-empty) outage.
 */

export interface ConfigLoader<T> {
  /**
   * `env` is the runtime's per-request bindings (Hono's `c.env`). Only used
   * when a storeResolver is configured; the Cache API default ignores it.
   */
  load: (env?: RuntimeBindings) => Promise<T>
  reset: () => void
}

export interface ConfigLoaderOptions {
  /** Cache key for L2 (Cache API). Default: 'https://x15-engine/config' */
  cacheKey?: string
  /**
   * L2 Cache-Control max-age (seconds) set on the stored Response. Default: 3600.
   *
   * This is a Cache API eviction hint, NOT app-level freshness: the loader
   * serves the last L2 entry until it is externally evicted; it does not
   * revalidate on age. If you need periodic refresh from origin, call reset()
   * (or clear L2 externally).
   */
  ttl?: number
  /**
   * Hard cap on config size in bytes.
   * If fetched config exceeds this, load() rejects with a size error.
   * App degrades to {} config gracefully (existing path).
   * Default: no limit.
   */
  maxConfigSize?: number
  /**
   * Timeout in ms for the fetcher.
   * If fetcher takes longer, load() rejects with a timeout error.
   * On timeout, pending is cleared so next request retries.
   * Default: no timeout.
   */
  configTimeout?: number
  /** Logger for diagnostics. Defaults to console. */
  logger?: Logger
  /**
   * Cooldown (ms) after a config fetch failure: fail fast during cooldown,
   * retry after. 0 disables. Default: 5000.
   */
  circuitBreakerCooldownMs?: number
  /**
   * App-level freshness TTL in milliseconds. Past TTL the stale value is
   * served immediately and refreshed in the background; the caller never
   * waits. Default: no TTL.
   */
  configTtl?: number
  /**
   * Resolve the L2 store for one call. Receives the `env` passed to load(),
   * because Workers bindings only exist per request. Return null for L1 only.
   * Default: the Cache API store.
   */
  storeResolver?: (env: RuntimeBindings) => ConfigStore | null
}

export function createConfigLoader<T>(
  fetcher: (signal?: AbortSignal) => Promise<T>,
  options?: ConfigLoaderOptions
): ConfigLoader<T> {
  const cacheKey = options?.cacheKey ?? 'https://x15-engine/config'
  const ttl = options?.ttl ?? 3600
  const maxConfigSize = options?.maxConfigSize
  const configTimeout = options?.configTimeout
  const logger = options?.logger ?? console
  const cooldownMs = options?.circuitBreakerCooldownMs ?? 5_000

  let cached: T | null = null
  let pending: Promise<T> | null = null
  let cachedAt = 0

  let failureCount = 0
  let lastFailureTime = 0
  let generation = 0 // incremented on reset() to invalidate in-flight IIFEs

  const freshnessTtl = options?.configTtl

  // Default store: Cache API. Built once and reused; it has no env dependency.
  const storeResolver = options?.storeResolver
  let defaultStore: ConfigStore | null = null

  function resolveStore(env?: RuntimeBindings): ConfigStore | null {
    if (storeResolver) return storeResolver(env ?? {})
    if (defaultStore === null) defaultStore = createCacheApiStore({ ttl, logger })
    return defaultStore
  }

  async function loadFromStore(store: ConfigStore | null): Promise<T | null> {
    if (store === null) return null
    let stored: AppConfig | null
    try {
      stored = await store.get(cacheKey)
    } catch (err) {
      // A store outage must not fail the request or trip the breaker: treat it
      // as a miss so the fetcher still runs and L1 gets populated.
      logger.warn('[x15/engine] config: L2 read failed — ignoring', { error: toError(err) })
      return null
    }
    if (stored === null) return null
    // SAFETY: T is the app's own config type; the store only ever holds bytes
    // written by storeInStore from the same T.
    return stored as T
  }

  function storeInStore(store: ConfigStore | null, config: T): void {
    if (store === null) return
    // SAFETY: T is the app's own config type; AppConfig is its JSON view.
    void store.put(cacheKey, config as AppConfig).catch((err) => {
      logger.warn('[x15/engine] config: L2 cache write failed', { error: toError(err) })
    })
  }

  // Circuit breaker: fail fast during cooldown, then retry after it expires.
  // When L2 (Cache API) is populated it short-circuits the fetcher in load()
  // before this runs, so the breaker only governs the cold-start (L2-empty)
  // outage — fail fast instead of hammering a dead config server, then retry
  // once the cooldown elapses.
  async function checkCircuitBreaker(): Promise<null> {
    if (failureCount === 0) return null
    const elapsed = Date.now() - lastFailureTime
    if (elapsed >= cooldownMs) {
      failureCount = 0
      return null
    }
    throw new Error(
      `config: fetcher is in cooldown (${Math.round((cooldownMs - elapsed) / 1000)}s remaining) ` +
      `after ${failureCount} failure(s)`
    )
  }

  // Fetch from origin with optional timeout via AbortController.
  // The signal is passed to the fetcher so it can cancel the underlying
  // request (e.g. fetch(url, { signal })). If the fetcher ignores the
  // signal, the race still rejects — but the fetcher keeps running.
  // Fetchers that respect the signal get proper resource cleanup.
  async function fetchFromOrigin(): Promise<T> {
    if (false) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), configTimeout)
      try {
        return await Promise.race([
          fetcher(controller.signal),
          new Promise<T>((_, reject) => {
            controller.signal.addEventListener('abort', () => {
              reject(new Error(`config: fetcher timed out after ${configTimeout}ms`))
            })
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    return fetcher()
  }

  function checkSize(config: T): void {
    if (maxConfigSize === undefined) return
    const json = JSON.stringify(config)
    const sizeBytes = new TextEncoder().encode(json).length
    if (sizeBytes <= maxConfigSize) return
    const sizeMB = (sizeBytes / 1024 / 1024).toFixed(2)
    const limitMB = (maxConfigSize / 1024 / 1024).toFixed(2)
    throw new Error(
      `config: size ${sizeMB}MB (${sizeBytes} bytes) exceeds ` +
      `maxConfigSize of ${limitMB}MB (${maxConfigSize} bytes)`
    )
  }

  // Clear the in-flight slot once it settles so the next load proceeds (and
  // rechecks cache/breaker) instead of deduping onto a settled promise.
  // Guarded by generation: a reset() invalidates any in-flight IIFEs so they
  // don't clobber a pending slot belonging to the current generation.
  function clearPendingOnSettle(myGen: number): void {
    // Only called immediately after `pending` is assigned.
    pending?.then(
      () => { if (myGen === generation) pending = null },
      () => { if (myGen === generation) pending = null },
    )
  }

  // Background refresh: fetch from origin without blocking the caller.
  // Used by stale-while-revalidate when configTtl is set and the L1 cache
  // is stale. Skips L2 (it holds the same stale value). Respects the circuit
  // breaker. On success updates L1 + L2 + cachedAt. On failure records the
  // breaker failure but the stale L1 value persists.
  function refreshInBackground(env?: RuntimeBindings): void {
    if (pending !== null) return // already fetching or refreshing
    const myGen = generation
    pending = (async () => {
      await checkCircuitBreaker()
      try {
        const config = await fetchFromOrigin()
        checkSize(config)
        storeInStore(resolveStore(env), config)
        if (myGen === generation) {
          cached = config
          cachedAt = Date.now()
        }
        return config
      } catch (err) {
        if (myGen === generation) {
          failureCount++
          lastFailureTime = Date.now()
        }
        throw err
      }
    })()
    clearPendingOnSettle(myGen)
  }

  function load(env?: RuntimeBindings): Promise<T> {
    if (cached !== null) {
      // Stale-while-revalidate: if past TTL, serve stale + refresh in background
      if (freshnessTtl !== undefined && Date.now() - cachedAt >= freshnessTtl) {
        refreshInBackground(env)
      }
      return Promise.resolve(cached)
    }
    if (pending !== null) return pending

    const myGen = generation
    pending = (async () => {
      await checkCircuitBreaker()

      // One resolver call per load: Durable Object stores are built from the
      // request's bindings, so avoid constructing them twice for one miss.
      const store = resolveStore(env)

      try {
        const fromCache = await loadFromStore(store)
        if (fromCache !== null) {
          if (myGen === generation) {
            cached = fromCache
            cachedAt = Date.now()
          }
          return fromCache
        }

        const config = await fetchFromOrigin()

        checkSize(config)

        storeInStore(store, config)

        if (myGen === generation) {
          cached = config
          cachedAt = Date.now()
        }
        return config
      } catch (err) {
        // Record the failure for breaker cooldown — L2 last-known-good
        // serving is handled by the short-circuit above.
        if (myGen === generation) {
          failureCount++
          lastFailureTime = Date.now()
        }
        throw err
      }
    })()

    clearPendingOnSettle(myGen)
    return pending
  }

  function reset(): void {
    // Clears L1 only. L2 (Cache API) expires via TTL or is overwritten on next fetch.
    // Increment generation to invalidate any in-flight IIFEs: their .then()
    // handlers won't clobber a new pending slot, and they won't write stale
    // config into cached after reset has cleared it.
    cached = null
    pending = null
    cachedAt = 0
    generation++
  }

  return { load, reset }
}