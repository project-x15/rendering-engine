import { toError } from './errors.js'
import type { AppConfig, ConfigStore, Logger } from './types.js'

/**
 * Minimal Redis client surface. ioredis, node-redis v4, and Bun.redis all
 * satisfy it, so the engine takes no client dependency and no connection
 * handling: the app owns the client and its lifecycle.
 */
export interface RedisClientLike {
  get: (key: string) => Promise<string | null>
  /** ioredis, node-redis, and Bun.redis all return 'OK' (or void); ignored. */
  set: (key: string, value: string) => Promise<string | null | void>
}

export interface RedisConfigStoreOptions {
  /** A connected client. Cast your env binding or client instance to this. */
  client: Partial<RedisClientLike> | undefined
  /**
   * Prefix for stored keys. Default: 'x15:'.
   * The loader's cacheKey is appended to it, so one Redis instance can host
   * several apps without collisions.
   */
  keyPrefix?: string
  logger?: Logger
}

/**
 * L2 store backed by Redis or Valkey. Both speak the same protocol, so this
 * one implementation serves both.
 *
 * The store holds no expiry of its own: entries are overwritten on every
 * fetch, and `configTtl` on the loader governs app-level freshness. Use the
 * server's eviction policy if you need a hard ceiling.
 */
export function createRedisConfigStore(options: RedisConfigStoreOptions): ConfigStore {
  const client = options.client
  if (client?.get === undefined || client.set === undefined) {
    throw new Error(
      'config store: client is not a Redis client ' +
      '(expected a connected client with get and set)'
    )
  }
  // SAFETY: both members were checked above; narrowed view for the calls below.
  const redis = client as RedisClientLike
  const keyPrefix = options.keyPrefix ?? 'x15:'
  const logger = options.logger ?? console

  return {
    async get(key) {
      const raw = await redis.get(keyPrefix + key)
      // An empty value is not valid JSON, so treat it as a miss like a null.
      if (raw === null || raw === '') return null
      try {
        // SAFETY: the only writer is put() below, which stores
        // JSON.stringify(AppConfig).
        return JSON.parse(raw) as AppConfig
      } catch (err) {
        // Corrupt or hand-edited value: a miss, so load falls through to the
        // fetcher and overwrites it.
        logger.warn('[x15/engine] config: Redis entry unreadable — ignoring', {
          error: toError(err),
        })
        return null
      }
    },

    async put(key, value) {
      await redis.set(keyPrefix + key, JSON.stringify(value))
    },
  }
}

/** Valkey is a Redis-protocol fork, so it uses the same store. */
export const createValkeyConfigStore = createRedisConfigStore

export type ValkeyConfigStoreOptions = RedisConfigStoreOptions
