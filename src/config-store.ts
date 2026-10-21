import { toError } from './errors.js'
import type { AppConfig, ConfigStore, Logger } from './types.js'

// ── Cache API store (default) ──────────────────────────────────────────

// Cloudflare Workers extends CacheStorage with a 'default' Cache instance.
// Standard DOM lib doesn't include it, so we cast at the access point.
interface WorkerCacheStorage extends CacheStorage {
  default: Cache
}

/**
 * Returns the Workers default Cache, or null when caches.default does not
 * exist (Node, plain ServiceWorker global, celld).
 *
 * Probed lazily inside get/put, never at construction: tests install a mock
 * `caches` global around loader calls, and celld exposes a cache that always
 * misses (`put` stores nothing, `match` returns undefined).
 */
function getWorkerCache(): Cache | null {
  // SAFETY: runtimes without a caches global must still reach the null
  // branch — the optional-property view of globalThis is only a runtime probe.
  const storage = (globalThis as { caches?: CacheStorage }).caches
  if (storage === undefined) return null
  if (!('default' in storage)) return null
  // SAFETY: the `default` member exists only on the Workers-extended CacheStorage;
  // the check above confirms this runtime is Cloudflare Workers, where it is a Cache.
  return (storage as WorkerCacheStorage).default
}

export interface CacheApiStoreOptions {
  /**
   * Cache-Control max-age (seconds) on the stored Response. Default: 3600.
   * This is a Cache API eviction hint, NOT app-level freshness — the loader
   * serves the last entry until it is externally evicted.
   */
  ttl?: number
  logger?: Logger
}

/** L2 store backed by the Workers Cache API. No-op on runtimes without it. */
export function createCacheApiStore(options?: CacheApiStoreOptions): ConfigStore {
  const ttl = options?.ttl ?? 3600
  const logger = options?.logger ?? console

  return {
    async get(key) {
      const cache = getWorkerCache()
      if (cache === null) return null
      try {
        const res = await cache.match(key)
        if (!res) return null
        // SAFETY: AppConfig is the app's own config type. The bytes were
        // written by put() from the same AppConfig; unreadable entries are
        // caught below and treated as absent.
        return (await res.json()) as AppConfig
      } catch (err) {
        // Corrupt entry (truncated write, schema change, manual tampering):
        // treat as absent so load falls through to the fetcher.
        logger.warn('[x15/engine] config: L2 cache entry unreadable — ignoring', {
          error: toError(err),
        })
        return null
      }
    },

    async put(key, value) {
      const cache = getWorkerCache()
      if (cache === null) return

      const json = JSON.stringify(value)
      const sizeBytes = new TextEncoder().encode(json).length
      if (sizeBytes > 3_000_000) {
        logger.warn(
          '[x15/engine] config: size exceeds 3MB — Cache API (L2) may reject entries >4MB',
          { sizeMB: Number((sizeBytes / 1024 / 1024).toFixed(2)) }
        )
      }

      await cache.put(key, new Response(json, {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'max-age=' + ttl,
        },
      }))
    },
  }
}

// ── Durable Object store ───────────────────────────────────────────────

/**
 * The slice of DurableObjectNamespace / DurableObjectStub the store needs.
 * Declared structurally so the engine never imports Worker runtime types and
 * stays buildable on Node and Bun.
 */
interface DurableObjectIdLike {
  toString: () => string
}

interface DurableObjectStubLike {
  fetch: (input: string, init?: { method?: string; body?: string }) => Promise<Response>
}

interface DurableObjectNamespaceLike {
  idFromName: (name: string) => DurableObjectIdLike
  get: (id: DurableObjectIdLike) => DurableObjectStubLike
}

/**
 * Shape of the namespace binding an app passes in. Exported so apps can cast
 * their env binding once at the configStore call site.
 */
export type ConfigStoreNamespace = DurableObjectNamespaceLike

export interface DurableObjectConfigStoreOptions {
  /** The env binding, e.g. `env.X15_CONFIG`. One object per cache key. */
  namespace: Partial<DurableObjectNamespaceLike> | undefined
  /** DO endpoint path. Default: 'https://config-store/config' */
  url?: string
}

/**
 * L2 store backed by a Durable Object. Unlike the Cache API it is a single
 * authoritative copy that survives isolate restarts and is the same on every
 * colo — the reason to use it on celld, where the Cache API always misses.
 *
 * One object per key (`idFromName(key)`), so each cache key gets its own
 * serialized writer. Chunking happens inside the object; this client always
 * sends and receives the whole JSON document.
 */
export function createDurableObjectConfigStore(
  options: DurableObjectConfigStoreOptions
): ConfigStore {
  const namespace = options.namespace
  if (namespace?.idFromName === undefined || namespace.get === undefined) {
    throw new Error(
      'config store: namespace is not a Durable Object namespace ' +
      '(expected an env binding with idFromName and get)'
    )
  }
  // SAFETY: both members were checked above; narrowed view for the calls below.
  const ns = namespace as DurableObjectNamespaceLike
  const url = options.url ?? 'https://config-store/config'

  return {
    async get(key) {
      const res = await ns.get(ns.idFromName(key)).fetch(url)
      if (res.status === 404) return null
      if (!res.ok) throw new Error(`config store: GET failed with ${res.status}`)
      // SAFETY: the Durable Object only ever stores bytes produced by
      // JSON.stringify(AppConfig) in put() below.
      return (await res.json()) as AppConfig
    },

    async put(key, value) {
      const res = await ns.get(ns.idFromName(key)).fetch(url, {
        method: 'PUT',
        body: JSON.stringify(value),
      })
      if (!res.ok) throw new Error(`config store: PUT failed with ${res.status}`)
    },
  }
}
