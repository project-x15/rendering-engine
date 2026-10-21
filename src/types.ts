import type { ComponentType } from 'preact'
import type { Context, Hono, MiddlewareHandler } from 'hono'

/**
 * JSON-serializable value. The engine's data contracts (SSR __DATA__, global
 * config, env, page data) are serialized with JSON.stringify, so the value
 * types below state exactly what can survive that boundary. Object recursion
 * goes through the JsonObject interface — alias indirection keeps TS from
 * blowing up on Partial/ComponentType instantiation depth.
 */
export interface JsonObject {
  [key: string]: JsonValue
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | JsonObject

/** Key/value config produced by configLoader and exposed via ctx.config. */
export type AppConfig = Record<string, JsonValue>

/**
 * Durable backing store for the config loader's L2 layer. `key` is the
 * loader's cacheKey. `get` returns null on a miss; `put` overwrites.
 *
 * L1 (in-memory) sits in front of this, so a store call happens at most once
 * per isolate until reset() or a restart.
 */
export interface ConfigStore {
  get: (key: string) => Promise<AppConfig | null>
  put: (key: string, value: AppConfig) => Promise<void>
}

/**
 * Per-request runtime bindings: Workers `env`, exposed by Hono as `c.env`.
 * Opaque to the engine, which never dereferences it. Only the app's
 * configStore resolver reads bindings out of it, casting to its own env shape.
 */
export interface RuntimeBindings {
  readonly [binding: string]: RuntimeBindingValue
}

/** A Workers binding: namespace object, service, secret string, or var. */
export type RuntimeBindingValue = JsonValue | BindingNamespace

/** Opaque binding object (Durable Object namespace, KV, D1, service). */
export interface BindingNamespace {
  readonly [member: string]: JsonValue | BindingNamespace | BindingMethod
}

/** Callable member on a binding object. */
export type BindingMethod = (...args: never[]) => JsonValue | BindingNamespace | undefined

/**
 * Field values the engine passes to log calls: scalar metadata or an Error on
 * the `error` key. Not restricted to JSON because Error instances are logged
 * directly (the logger decides how to serialize them).
 */
export type LogFieldValue = string | number | boolean | null | Error
export type LogFields = { readonly [key: string]: LogFieldValue }

/**
 * Structured logger interface. The message is a short human-readable label
 * (stable, grep-able). Structured fields (requestId, route, durationMs, error,
 * etc.) are passed as a separate object so log pipelines can index them without
 * parsing free-text strings.
 *
 * The default logger is `console`, which passes fields as the second argument
 * to `console.info` / `console.warn` / `console.error`. For production, provide
 * a custom logger that serializes to JSON or your log pipeline's format.
 */
export interface Logger {
  info: (message: string, fields?: LogFields) => void
  warn: (message: string, fields?: LogFields) => void
  error: (message: string, fields?: LogFields) => void
}

export type Mode = 'ssr' | 'csr'

/**
 * Render mode override.
 *   'auto' — detect per-request (TV → CSR, Web → SSR)
 *   'ssr'  — always server-render, even for TV clients
 *   'csr'  — always serve CSR shell, for all clients
 */
export type RenderMode = 'auto' | 'ssr' | 'csr'

/** Default page-data contract: JSON-serializable key/value state. */
export type PageData = { [key: string]: JsonValue }

export interface Route<TState = PageData> {
  path: string
  /**
   * Data from getData arrives as props (`{ data: Partial<TState> }`) — safe
   * under concurrent requests because each request's data lives in its own
   * props closure.
   */
  component: ComponentType<{ data: Partial<TState> }>
  /**
   * Return ONLY the data this page needs to render — the value is inlined
   * into SSR __DATA__, so large payloads bloat every SSR response. Config is
   * NOT inlined: pluck keys explicitly, e.g.
   *
   *   getData: (ctx) => ({ theme: ctx.config.theme })
   *
   * Never return the full ctx.config — that embeds megabytes into HTML.
   */
  getData?: (ctx: RequestContext) => Promise<Partial<TState>> | Partial<TState>
  /**
   * Side-effect hook fired whenever route data is served: on SSR page
   * responses (before the component renders) and on /api/data responses
   * (the TV client's only data path). Analytics hooks therefore fire once
   * per served payload in both modes.
   *
   * Fire-and-forget: the engine does NOT await the return value. A sync throw or
   * a rejected promise is logged and isolated — it never breaks the render or
   * surfaces as an unhandled rejection. Because it is not awaited, a slow hook
   * does not delay the SSR response. On serverless runtimes the isolate may be
   * torn down once the response is flushed, so do not rely on async work
   * completing after the response — prefer sync hooks or kick work off
   * before returning.
   *
   * The `data` object is FROZEN (Object.freeze) before being passed to this
   * hook. Any attempt to mutate it will throw in strict mode (ESM default).
   * If you need to transform data, return a new object — do not mutate the
   * received reference, as it is the same object that will be serialized into
   * SSR __DATA__.
   *
   * This hook is for SIDE EFFECTS only. Data is passed to the component as
   * props (`{ data }`). Do not use beforeRender to set mutable state that the
   * component reads during render — that creates a race condition under
   * concurrent SSR requests on the same isolate.
   */
  beforeRender?: (data: Partial<TState>) => void | Promise<void>
  onError?: (err: Error) => Partial<TState>
  /**
   * Optional validator for extracted route params.
   * Called after params are decoded. Return false to reject the request as
   * 404 (createApp handlers) / fall through to the next route (matchRoute).
   *
   *   validateParams: (p) => /^\d+$/.test(p.id)
   */
  validateParams?: (params: Record<string, string>) => boolean
}

export interface RequestContext {
  params: Record<string, string>
  request: Request
  mode: Mode
  /** App-specific environment (API keys, URLs, feature flags) */
  env: Record<string, JsonValue>
  /**
   * Cached global config from configLoader. Not inlined into SSR __DATA__ —
   * pluck only what the page needs (see getData).
   */
  config: AppConfig
}

export interface AppOptions {
  routes: Route[]
  assetsRoot?: string
  webCssPath?: string
  webJsPath?: string
  tvCssPath?: string
  tvJsPath?: string
  /** HTML <title>. Default: app must provide. */
  title?: string
  /**
   * Extra <head> content (fonts, meta tags, analytics). Default: empty.
   *
   * SECURITY: interpolated into the HTML <head> RAW (not escaped) — it must be
   * build-time, app-controlled content. Never interpolate user- or
   * request-derived values here, or it becomes an XSS vector.
   */
  headContent?: string
  tvPath?: string
  detectMode?: (req: Request) => Mode
  /** Render mode override. Default: 'auto' (per-request detection). */
  renderMode?: RenderMode
  /** Resolve app-specific env from the request (API keys, headers, etc.) */
  getEnv?: (c: Context) => Record<string, JsonValue>
  /**
   * Global config fetcher. Result is cached and passed to every getData via ctx.config.
   * Receives an optional AbortSignal — use it to cancel long-running fetches when
   * configTimeout fires. If ignored, the engine still rejects via race, but the
   * underlying request keeps running.
   */
  configLoader?: (signal?: AbortSignal) => Promise<AppConfig>
  /**
   * Optional selector to filter which config keys /api/config exposes to TV clients.
   * `ctx.config` in getData still gets the full config (unchanged).
   * Only the /api/config endpoint uses the selector.
   * No selector → returns full config (backward compat).
   */
  configSelector?: (config: AppConfig) => AppConfig
  /**
   * Resolve the L2 config store for one request. Called with Hono's `c.env`,
   * because Workers bindings (Durable Object namespaces) only exist per
   * request — a static store can be supplied as `() => store`.
   *
   * Return null to disable L2 (L1 only). Default: the Cache API store, which
   * is a no-op on runtimes without `caches.default` (Node, Bun, celld).
   */
  configStore?: (env: RuntimeBindings) => ConfigStore | null
  /** Hard cap on config size in bytes; load() rejects when exceeded. Default: no limit. */
  maxConfigSize?: number
  /** Timeout in ms for the config fetcher; next request retries. Default: no timeout. */
  configTimeout?: number
  /**
   * Cooldown (ms) after a config fetch failure: fail fast during cooldown,
   * retry after. 0 disables. Default: 5000.
   */
  circuitBreakerCooldownMs?: number
  /**
   * App-level freshness TTL (ms) for config cache. Past TTL the stale value
   * is served immediately and refreshed in the background. Default: no TTL
   * (cached until isolate restart or reset()).
   */
  configTtl?: number
  /**
   * Max allowed size (bytes) for SSR __DATA__ on any single route.
   * When exceeded, the engine logs a warning (dev) or throws (production).
   * Default: 524288 (512KB). Set to Infinity to disable.
   */
  maxDataSize?: number

  /**
   * Development mode. When true, the engine warns on large `__DATA__` payloads
   * (over 100KB). Environment-agnostic — no process.env check. Default: false.
   */
  dev?: boolean

  /**
   * Logger for engine-internal diagnostics.
   * Defaults to console if not provided.
   */
  logger?: Logger
  /**
   * Cache-Control header value for SSR responses.
   * Not set by default. Example: 'public, max-age=60, stale-while-revalidate=30'
   */
  cacheControl?: string

  /** Static asset middleware. Omit on Workers (wrangler handles assets). */
  serveStatic?: (opts: { root: string }) => MiddlewareHandler
  /**
   * Security headers set on all responses.
   *
   * Default: { 'X-Content-Type-Options': 'nosniff' }.
   * Set to false to disable all security headers.
   * Provide a record to merge with defaults — use an empty string value
   * to remove a specific default header.
   */
  securityHeaders?: false | Record<string, string>
}

export interface SsrTemplateOpts {
  html: string
  data: unknown
  cssPath: string
  jsPath: string
  title?: string
  headContent?: string
  /** Route path for warning messages (e.g. '/show/:id') */
  routePath?: string
  /**
   * URL the client can fetch to re-hydrate data if SSR HTML is discarded.
   * Example: '/api/data/show/42'
   * Set by the engine automatically.
   */
  ssrDataUrl?: string
  /** Max __DATA__ size in bytes; throws when exceeded. Omit for unlimited. */
  maxDataSize?: number
  /** Warn on large __DATA__ (over 100KB). Default: false. */
  dev?: boolean
  /**
   * Logger for the dev __DATA__ warning. Defaults to console when omitted
   * (the package-wide default); the engine passes its injected logger through.
   */
  logger?: Logger
}

export interface CsrShellOpts {
  cssPath: string
  jsPath: string
  title?: string
  headContent?: string
}

export type AppEnv = { Variables: { requestId: string } }
export type HonoApp = Hono<AppEnv>

export interface MatchedRoute {
  route: Route
  params: Record<string, string>
}

