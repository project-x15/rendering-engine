import { h } from 'preact'
import { Hono } from 'hono'
import { renderToString } from 'preact-render-to-string'
import { detectMode } from './mode.js'
import { ssrTemplate, csrShell } from './html.js'
import { createConfigLoader, type ConfigLoader } from './config.js'
import { registerRequestId, registerStaticAssets, registerTvShell } from './builders.js'
import { toError } from './errors.js'
import type { AppConfig, AppOptions, AppEnv, HonoApp, JsonValue, Logger, Mode, PageData, Route, RequestContext, RuntimeBindings } from './types.js'
import type { Context } from 'hono'

// Client-facing message for internal errors. Error detail (upstream messages,
// stack fragments, file paths) must never reach responses — it goes to the
// structured log keyed by requestId instead. Apps that want meaningful error
// data on the page use route.onError (app-authored, not sanitized).
const GENERIC_ERROR_MESSAGE = 'Internal Server Error'

/**
 * Create a dual-mode rendering app.
 *
 * Handles:
 *   - Mode detection (TV -> CSR shell, Web -> SSR)
 *   - SSR rendering with __DATA__ serialization
 *   - TV CSR shell serving
 *   - /api/data/* endpoint (TV client fetches page data)
 *   - /api/config endpoint (TV client fetches global config)
 *   - Static asset serving (when serveStatic option is provided)
 *   - Global config loading with cache + dedup
 *   - Error handling (onError fallback)
 */
export function createApp(options: AppOptions): HonoApp {
  const app = new Hono<AppEnv>()
  const { routes } = options
  const assetsRoot = options.assetsRoot ?? './dist'
  const modeDetector = options.detectMode ?? detectMode
  const renderMode = options.renderMode ?? 'auto'
  const title = options.title ?? ''
  const tvPath = options.tvPath ?? '/tv'
  const headContent = options.headContent ?? ''
  const logger: Logger = options.logger ?? console
  const cacheControl = options.cacheControl
  const dev = options.dev ?? false

  const webCss = options.webCssPath ?? '/web/assets/style.css'
  const webJs = options.webJsPath ?? '/web/assets/client.js'
  const tvCss = options.tvCssPath ?? '/tv/assets/style.css'
  const tvJs = options.tvJsPath ?? '/tv/assets/app.js'
  // Default 512KB — catches accidental config leaks without breaking
  // legitimate large page data. Set to Infinity to disable.
  const maxDataSize = options.maxDataSize ?? 524_288

  // Config loader with cache (persists across requests on same isolate/process).
  // L2 is resolved per request from c.env, so Durable Object bindings work.
  const config: ConfigLoader<AppConfig> | null = options.configLoader
    ? createConfigLoader(options.configLoader, {
        maxConfigSize: options.maxConfigSize,
        configTimeout: options.configTimeout,
        circuitBreakerCooldownMs: options.circuitBreakerCooldownMs,
        configTtl: options.configTtl,
        storeResolver: options.configStore,
        logger,
      })
    : null

  function resolveEnv(c: Context): Record<string, JsonValue> {
    return options.getEnv ? options.getEnv(c) : {}
  }

  // Hono types c.env as unknown until the app declares its Bindings generic.
  // The engine never reads bindings: it only hands them to the app's
  // configStore resolver, so passing the opaque value through is the contract.
  function resolveBindings(c: Context): RuntimeBindings {
    // SAFETY: c.env holds the runtime's per-request bindings on Workers and is
    // undefined elsewhere. Nothing in the engine dereferences it.
    return (c.env ?? {}) as RuntimeBindings
  }

  // Load config with graceful degradation: a failed load must not take down
  // the request, but it also must not be hidden. Degrade to an empty config
  // and log the failure with context (per Logging Rules) so the missing
  // config is observable in production instead of silently swallowed.
  async function loadConfig(c: Context, rid: string, phase: string): Promise<AppConfig> {
    if (!config) return {}
    try {
      return await config.load(resolveBindings(c))
    } catch (err) {
      logger.warn('[x15/engine] config: load failed', { requestId: rid, phase, error: toError(err) })
      return {}
    }
  }

  // beforeRender is a side-effect hook (analytics, tracking): fire-and-forget.
  // It may be sync or async. A failure — sync throw or a rejected promise —
  // must never break the render or surface as an unhandled rejection. The
  // hook is NOT awaited, so a slow hook cannot delay the SSR response.
  //
  // The data object is frozen before passing to the hook so mutations in
  // beforeRender cannot silently corrupt the __DATA__ payload. If the hook
  // needs to transform data, it must return a new object — not mutate the
  // received reference.
  function fireAndForgetBeforeRender(
    route: Route,
    rid: string,
    hookData: Partial<PageData>,
    phase: string,
  ): void {
    if (!route.beforeRender) return
    try {
      // Sync throws are caught below. A rejected promise must not surface as an
      // unhandled rejection — it gets its own catch (fire-and-forget contract).
      const result = route.beforeRender(Object.freeze(hookData))
      if (result instanceof Promise) {
        void result.catch((e) => {
          logger.warn('[x15/engine] beforeRender failed', { requestId: rid, route: route.path, phase, error: toError(e) })
        })
      }
    } catch (e) {
      logger.warn('[x15/engine] beforeRender failed', { requestId: rid, route: route.path, phase, error: toError(e) })
    }
  }

  // ── Request ID middleware — propagate or generate x-request-id ──
  registerRequestId(app)

  // ── Security headers middleware — set on all responses ──
  const securityHeaders = options.securityHeaders === false
    ? null
    : { 'X-Content-Type-Options': 'nosniff', ...options.securityHeaders }
  if (securityHeaders) {
    app.use('*', async (c, next) => {
      await next()
      for (const [key, value] of Object.entries(securityHeaders)) {
        if (value) c.header(key, value)
      }
    })
  }

  // Optional: Workers uses wrangler for assets, so serveStatic is omitted there
  registerStaticAssets(app, options.serveStatic, assetsRoot)

  // ── Direct TV access ──
  registerTvShell(app, { tvPath, tvCss, tvJs, title, headContent })

  // ── /api/config — cached global config for TV CSR ──
  if (config) {
    app.get('/api/config', async (c) => {
      const start = performance.now()
      const rid = c.get('requestId')
      try {
        const cfg = await config.load(resolveBindings(c))
        logger.info('[x15/engine] /api/config served', { requestId: rid, durationMs: performance.now() - start })
        // Apply configSelector if provided — TV clients get trimmed payload.
        // Plain Response return: c.json()'s JSONStringify<T> mapping over the
        // recursive AppConfig type instantiates past TS's depth limit.
        const selected = options.configSelector ? options.configSelector(cfg) : cfg
        return new Response(JSON.stringify(selected), {
          headers: { 'content-type': 'application/json' },
        })
      } catch (err) {
        logger.error('[x15/engine] /api/config failed', { requestId: rid, error: toError(err) })
        return c.json({ error: GENERIC_ERROR_MESSAGE }, 500)
      }
    })
  }

  // Guard shared by the data and page handlers: detect if getData returned
  // the full config object reference. Catches the common mistake:
  // getData: (ctx) => ctx.config
  // Does not catch spread ({ ...ctx.config }) — maxDataSize handles that.
  function rejectFullConfigData(route: Route, data: Partial<PageData>, cfg: AppConfig, sink: string): void {
    if (data !== cfg) return
    throw new Error(
      `[x15/engine] getData for route "${route.path}" returned the full config object. ` +
      `This embeds megabytes into every ${sink}. ` +
      `Return only the config values the page needs, e.g. { theme: ctx.config.theme }.`
    )
  }

  // ── /api/data/* — page data endpoint for TV CSR ──
  //
  // Each route is registered as /api/data{route.path} on Hono's router
  // (O(1) matching via SmartRouter/RegExpRouter) instead of a single
  // /api/data/* wildcard with a linear-scan matchRoute. This eliminates
  // the dual routing system — one router for both page and data routes.
  //
  // The catch-all /api/data/* (registered after all specific routes) returns
  // 404 for unknown paths.
  function createDataHandler(route: Route) {
    return async (c: Context<AppEnv>) => {
      const start = performance.now()
      const rid = c.get('requestId')
      const params = c.req.param() ?? {}

      try {
        // validateParams: reject malformed params (treat as 404, same as
        // the old matchRoute behavior where validation failure = no match).
        // A throwing validator or a throwing getEnv lands in the catch below
        // instead of escaping to Hono's default handler.
        if (route.validateParams && !route.validateParams(params)) {
          return c.json({ error: 'Not found' }, 404)
        }

        const env = resolveEnv(c)
        const cfg = await loadConfig(c, rid, 'serving data without config')
        const ctx: RequestContext = {
          params,
          request: c.req.raw,
          mode: 'csr',
          env,
          config: cfg,
        }
        const getData = route.getData
        const data = getData ? await getData(ctx) : {}

        rejectFullConfigData(route, data, cfg, 'API response')
        // Analytics/side-effect parity with SSR: TV clients consume page data
        // exclusively through this endpoint, so the hook fires here too.
        fireAndForgetBeforeRender(route, rid, data, '')
        const pathname = c.req.path.slice('/api/data'.length) || '/'
        logger.info('[x15/engine] /api/data served', { requestId: rid, path: pathname, durationMs: performance.now() - start })
        // Plain Response return: c.json()'s JSONStringify<T> mapping over the
        // recursive PageData type instantiates past TS's depth limit.
        return new Response(JSON.stringify(data), {
          headers: { 'content-type': 'application/json' },
        })
      } catch (err) {
        const pathname = c.req.path.slice('/api/data'.length) || '/'
        logger.error('[x15/engine] /api/data failed', { requestId: rid, path: pathname, error: toError(err) })
        return c.json({ error: GENERIC_ERROR_MESSAGE }, 500)
      }
    }
  }

  // ── Page routes + data routes ──
  for (const route of routes) {
    // Data route: register on Hono's router (replaces /api/data/* wildcard)
    const dataPath = '/api/data' + route.path
    app.get(dataPath, createDataHandler(route))
    // Root route also needs /api/data without trailing slash — Hono does not
    // normalize trailing slashes by default, so /api/data and /api/data/ are
    // different routes. Both must resolve to the root route's data.
    if (route.path === '/') {
      app.get('/api/data', createDataHandler(route))
    }

    // Page route — mode detection + SSR
    app.get(route.path, async (c) => {
      const rid = c.get('requestId')
      let mode: Mode
      if (renderMode === 'auto') {
        try {
          mode = modeDetector(c.req.raw)
        } catch (err) {
          // A throwing detector is app code — it must not escape to Hono's
          // bare 500. Log it and fall back to the engine default ('ssr').
          logger.warn('[x15/engine] detectMode failed', { requestId: rid, route: route.path, error: toError(err) })
          mode = 'ssr'
        }
      } else {
        mode = renderMode
      }
      if (mode === 'csr') {
        return c.html(csrShell({ cssPath: tvCss, jsPath: tvJs, title, headContent }))
      }

      const start = performance.now()
      const cfg = await loadConfig(c, rid, 'rendering without config')

      try {
        const params = c.req.param() ?? {}
        // Same contract as /api/data: invalid params = no match = 404.
        // A throwing validator is handled by the catch below.
        if (route.validateParams && !route.validateParams(params)) {
          return c.json({ error: 'Not found' }, 404)
        }
        const ctx: RequestContext = {
          params,
          request: c.req.raw,
          mode: 'ssr',
          env: resolveEnv(c),
          config: cfg,
        }
        const getData = route.getData
        const data = getData ? await getData(ctx) : {}

        rejectFullConfigData(route, data, cfg, 'SSR response')
        fireAndForgetBeforeRender(route, rid, data, '')
        const html = renderToString(h(route.component, { data }))
        // SSR data URL: tells client JS where to re-fetch data if it
        // discards the server-rendered HTML. Client reads #app[data-ssr-url]
        // and calls fetch() to get fresh __DATA__-equivalent JSON.
        const ssrDataUrl = '/api/data' + c.req.path
        const res = c.html(ssrTemplate({ html, data, cssPath: webCss, jsPath: webJs, title, headContent, routePath: route.path, maxDataSize, ssrDataUrl, dev, logger }))
        if (cacheControl) res.headers.set('Cache-Control', cacheControl)
        logger.info('[x15/engine] SSR completed', { requestId: rid, route: route.path, durationMs: performance.now() - start })
        return res
      } catch (err) {
        // Error path: render with fallback data. The detail goes to the log
        // (keyed by requestId); the client gets the app's onError data or the
        // generic message — never raw err.message, which can leak internals.
        // The catch binding is unknown; Route.onError's contract is (err: Error),
        // so coerce before handing it to app code.
        const error = toError(err)
        logger.error('[x15/engine] SSR getData failed', { requestId: rid, route: route.path, error })
        try {
          const errorData = route.onError ? route.onError(error) : { error: GENERIC_ERROR_MESSAGE }
          fireAndForgetBeforeRender(route, rid, errorData, ' in error path')
          const html = renderToString(h(route.component, { data: errorData }))
          const ssrDataUrl = '/api/data' + c.req.path
          const res = c.html(ssrTemplate({ html, data: errorData, cssPath: webCss, jsPath: webJs, title, headContent, routePath: route.path, maxDataSize, ssrDataUrl, dev, logger }))
          if (cacheControl) res.headers.set('Cache-Control', cacheControl)
          logger.info('[x15/engine] SSR completed (error fallback)', { requestId: rid, route: route.path, durationMs: performance.now() - start })
          return res
        } catch (renderErr) {
          // Final fallback: renderToString failed in the error path.
          // Produce a minimal HTML page so the client gets something.
          logger.error('[x15/engine] SSR error fallback also failed', { requestId: rid, route: route.path, error: toError(renderErr) })
          const fallbackHtml = ssrTemplate({
            html: '<p>Render error</p>',
            data: { error: GENERIC_ERROR_MESSAGE },
            cssPath: webCss,
            jsPath: webJs,
            title,
            headContent,
            routePath: route.path,
            maxDataSize,
            ssrDataUrl: '/api/data' + c.req.path,
            dev,
            logger,
          })
          const res = c.html(fallbackHtml, 500)
          if (cacheControl) res.headers.set('Cache-Control', cacheControl)
          return res
        }
      }
    })
  }

  // Catch-all for unknown /api/data paths (must be after specific routes
  // so Hono's router matches specific routes first).
  app.get('/api/data/*', (c) => c.json({ error: 'Not found' }, 404))

  return app
}