# @project-x15/rendering-engine

**Alpha.** The API will change. Don't build a product on this yet.

Dual-mode rendering engine for streaming apps. Serves server-rendered HTML to web browsers and a client-side shell to 2015-era smart TVs.

Runs as a Hono app. Uses Preact for components and `preact-render-to-string` for SSR. Works on Cloudflare Workers out of the box, on self-hosted Workers via [celld](https://celld.dev), and on Node.js and Bun with one extra line.

Deno support was removed: Deno is retiring. The engine still uses nothing runtime-specific beyond static assets and an optional Cache API.

Not published to npm. Install from GitHub:

Pin to a tagged release (recommended for consumers):

```
pnpm add github:project-x15/rendering-engine#v0.1.0
```

Or float on the default branch (for co-development):

```
pnpm add github:project-x15/rendering-engine
```

> **Toolchain requirement:** the package ships raw TypeScript (`main: ./src/index.ts`).
> Your build tool must import `.ts` directly — Vite, esbuild, Bun, and tsx all do.
> Plain Node and plain `tsc` will **not** work without a transpile step.

For private repos, git auth (SSH key or HTTPS token) is required. For local development:

```
git clone https://github.com/project-x15/rendering-engine.git
cd rendering-engine
pnpm install
```

---

## How it works

The engine detects the client on every request. Web browsers get fully rendered HTML with serialized page data. TV browsers (Tizen, WebOS, Roku, Apple TV) get an empty shell that loads a client-side JavaScript app.

Detection checks four signals, in order: a query param, a cookie, a client hint, and the User-Agent string. You can swap in your own detection function.

Every route can define a `getData` function that fetches page-specific data. The engine calls it during SSR and serializes the result into the HTML. The same function powers the `/api/data/*` endpoint for TV clients that need to fetch data after the shell loads.

---

## Quick start

The engine doesn't pick a runtime for you. `createApp` returns a Hono app. You hand it to whichever server you're running.

### Cloudflare Workers (default)

No `serveStatic` needed. Wrangler serves static assets from the `[assets]` directory in your `wrangler.toml`.

```ts
import { h } from 'preact'
import { createApp } from '@project-x15/rendering-engine'

const Home = () => h('div', null, 'Hello')

export default createApp({
  routes: [
    {
      path: '/',
      component: Home,
      getData: (ctx) => ({ title: 'Home', theme: ctx.config.theme }),
    },
  ],
  title: 'My App',
  configLoader: async () => ({ theme: 'dark' }),
})
```

```toml
# wrangler.toml
name = "my-app"
compatibility_date = "2025-07-01"

[assets]
directory = "./dist"
binding = "ASSETS"
```

Workers also gets the L2 cache layer for free. The config loader stores fetched config in the Cache API, so it survives isolate restarts. Node.js and Bun only get L1 (in-memory).

### Self-hosted Workers (celld)

The same Worker runs on [celld](https://celld.dev), a self-hosted Durable Objects runtime. Two things change:

1. **The Cache API always misses.** celld has no shared edge cache: `put()` stores nothing and `match()` returns `undefined`. The default L2 store is therefore a no-op. Pass a Durable Object store for a config cache that actually persists (see [Durable Object config store](#durable-object-config-store)).
2. **Configuration format.** `celld deploy` accepts `wrangler.jsonc` or `wrangler.json`, never `wrangler.toml`. A top-level `routes` key stops the deploy. `name` must be 1-63 lowercase letters, digits, or internal hyphens.

```jsonc
{
  "name": "my-app",
  "main": "index.ts",
  "compatibility_date": "2026-01-01",
  "durable_objects": {
    "bindings": [{ "name": "X15_CONFIG", "class_name": "ConfigDurableObject" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ConfigDurableObject"] }],
  "assets": { "directory": "./dist" }
}
```

`celld dev` runs one node locally at `http://127.0.0.1:9876` and reads `.dev.vars` beside the config. `celld deploy` ships it to your own object storage. See `examples/durable-config` for a complete app.

### Node.js

Pass `serveStatic` from `@hono/node-server`. The engine uses it to register the `/tv/assets/*` and `/web/assets/*` routes.

```ts
import { h } from 'preact'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { createApp } from '@project-x15/rendering-engine'

const Home = () => h('div', null, 'Hello')

const app = createApp({
  routes: [
    {
      path: '/',
      component: Home,
      getData: (ctx) => ({ title: 'Home', theme: ctx.config.theme }),
    },
  ],
  title: 'My App',
  configLoader: async () => ({ theme: 'dark' }),
  serveStatic,
})

serve(app)
```

Install the peer dep: `npm install @hono/node-server` (or `bun add @hono/node-server`).

See `examples/node` for a runnable app with static assets, route params, and a cached config.

Node has no Cache API, so the engine's L2 layer is a no-op and L1 lives only as long as the process. Point it at Redis or Valkey to keep config warm across restarts and across replicas:

```ts
import { createApp, createRedisConfigStore } from '@project-x15/rendering-engine'
import Redis from 'ioredis'

const redis = new Redis(process.env.REDIS_URL)

const app = createApp({
  // ...routes, title, serveStatic
  configLoader: async (signal) => (await fetch(CONFIG_URL, { signal })).json(),
  configStore: () => createRedisConfigStore({ client: redis, keyPrefix: 'showtv:' }),
})
```

The app owns the client: connect, retry, and close it yourself. `node-redis` v4 fits the same interface.

### Bun

Bun supports `@hono/node-server` out of the box, so the Node.js example works as-is. Swap `serve` for `Bun.serve`:

```ts
import { h } from 'preact'
import { serveStatic } from '@hono/node-server/serve-static'
import { createApp } from '@project-x15/rendering-engine'

const app = createApp({
  routes: [{ path: '/', component: () => h('div', null, 'Hello') }],
  title: 'My App',
  configLoader: async () => ({ theme: 'dark' }),
  serveStatic,
})

export default {
  port: 3000,
  fetch: app.fetch,
}
```

Run with `bun run server.ts`.

See `examples/bun` for the same app served by Bun. Only the entry point differs from Node.js.

Bun ships a Redis client, so durable config needs no install:

```ts
import { RedisClient } from 'bun'
import { createApp, createRedisConfigStore } from '@project-x15/rendering-engine'

const redis = new RedisClient(process.env.REDIS_URL ?? 'redis://localhost:6379')

const app = createApp({
  // ...routes, title, serveStatic
  configLoader: async (signal) => (await fetch(CONFIG_URL, { signal })).json(),
  configStore: () => createRedisConfigStore({ client: redis, keyPrefix: 'showtv:' }),
})
```

`Bun.redis` works too when `REDIS_URL` is set. Valkey speaks the same protocol, so `createValkeyConfigStore` is available if you run that instead.

---

## Vite plugin

`@project-x15/vite` adds a dev server, web/TV client entries, and production builds without changing the engine. It lives in `packages/vite`.

```ts
// vite.config.ts
import { defineConfig } from 'vite'
import { x15 } from '@project-x15/vite'

export default defineConfig({
  plugins: [
    x15({
      css: {
        web: './src/web.css',
        tv: './src/tv.css',
      },
    }),
  ],
})
```

Entries default to `./src/server.tsx`, `./src/client.tsx`, and `./src/tv.tsx`. The server entry uses `createServerApp` from `@project-x15/vite/runtime`, which injects the asset paths chosen by the plugin. Dev serves the Hono app through Vite. Builds run as `vite build --mode web`, `--mode tv`, and `--mode ssr`. TV output is one classic IIFE for old browsers. See `packages/vite/README.md` for the full contract.

---

## API

### `createApp(options)`

Returns a Hono app. The app handles four kinds of requests.

**Page routes** render your Preact components. Web clients get SSR with `__DATA__` for hydration. TV clients get the CSR shell.

**`/api/data/*`** returns JSON from a route's `getData` function. TV clients use this after the shell loads.

**`/api/config`** returns the cached global config as JSON. Only registered when you provide a `configLoader`.

**Static assets** are served when you provide a `serveStatic` option. The engine registers `/tv/assets/*` and `/web/assets/*` using your handler. On Workers, skip this and let wrangler handle it.

### Options

| Option | Default | What it does |
|---|---|---|
| `routes` | required | Array of route objects |
| `title` | `''` | HTML `<title>` |
| `headContent` | `''` | Extra `<head>` content (fonts, meta, analytics). Interpolated **raw** — app-controlled build-time content only; never user-derived (XSS) |
| `assetsRoot` | `'./dist'` | Root directory for static assets |
| `webCssPath` | `'/web/assets/style.css'` | Web CSS path |
| `webJsPath` | `'/web/assets/client.js'` | Web JS path |
| `tvCssPath` | `'/tv/assets/style.css'` | TV CSS path |
| `tvJsPath` | `'/tv/assets/app.js'` | TV JS path |
| `tvPath` | `'/tv'` | Direct TV shell URL |
| `detectMode` | built-in detector | Override mode detection |
| `renderMode` | `'auto'` | Force render mode: `'auto'` (per-request), `'ssr'` (always SSR), `'csr'` (always CSR shell) |
| `getEnv` | `() => ({})` | Resolve per-request env |
| `configLoader` | none | Async config fetcher; receives an optional `AbortSignal` for timeout cancellation |
| `configTtl` | undefined | App-level config freshness TTL in ms. When stale, serves cached + background refresh |
| `configStore` | Cache API (no-op on Node, Bun, celld) | Resolver `(env) => ConfigStore \| null` for the L2 layer. Return `null` for L1 only. Use it for the Durable Object store or Redis/Valkey |
| `maxDataSize` | 524288 (512KB) | Hard cap on `__DATA__` in bytes. Set to `Infinity` to disable |
| `dev` | `false` | When true, warns on `__DATA__` over 100KB. Environment-agnostic (no `process.env` check) |
| `serveStatic` | none | Static asset middleware factory (Node, Bun) |
| `securityHeaders` | `{ 'X-Content-Type-Options': 'nosniff' }` | Security headers on all responses. Set `false` to disable. Provide a record to merge with defaults |
| `logger` | `console` | Structured logger. Interface: `info/warn/error(message, fields?)`. Fields: `requestId`, `route`, `path`, `durationMs`, `error` |

### Route object

```ts
{
  path: '/show/:id',
  component: ShowPage,  // receives { data: Partial<TState> } as props
  getData: (ctx) => fetchShow(ctx.params.id),
  beforeRender: (data) => trackAnalytics(data),  // side effects only
  onError: (err) => ({ error: err.message }),
}
```

`component` receives the data from `getData` as props: `{ data }`. This is the only data-passing mechanism during SSR. Each request has its own props closure, so concurrent requests on the same isolate cannot clobber each other's data. Do not use `beforeRender` to set module-level state that the component reads during render.

`getData` receives a `RequestContext` with `params`, `request`, `mode`, `env`, and `config`. Return only the data the page needs. Returning the full config object embeds megabytes into every HTML response.

`beforeRender` runs after data is fetched but before the component renders. It fires on both data-serving paths: SSR page responses and `/api/data/*` responses (the TV client's only data path), so analytics hooks fire once per served payload in either mode. Use it for side effects like analytics. It may be sync or async — the engine does **not** await it (fire-and-forget), so a slow hook cannot delay the response. A sync throw or a rejected promise is logged and isolated; the render always continues. On serverless runtimes the isolate may be torn down once the response is flushed, so don't rely on async work completing after the response.

`onError` catches errors from `getData`. Return a fallback data object. Without it, the engine renders `{ error: 'Internal Server Error' }`. Error responses never include raw `err.message` — internal details (upstream errors, paths) go to the structured log keyed by `requestId`, and clients get the generic message. Apps that need meaningful error states use `onError` (app-authored, passed through unsanitized).

### `createConfigLoader(fetcher, options?)`

Creates a config loader with two cache layers. L1 is an in-memory cache that deduplicates concurrent calls, and L2 is the Cache API, which survives isolate restarts on Cloudflare Workers. On Node.js and Bun, only L1 is available.

```ts
const loader = createConfigLoader(
  async (signal) => fetchConfig(signal),
  { configTtl: 60_000 }  // refresh after 60s (stale-while-revalidate)
)
const config = await loader.load()  // cached after first call
loader.reset()                       // clear L1, force refetch
```

Options: `cacheKey`, `ttl` (L2 max-age), `maxConfigSize`, `configTimeout`, `circuitBreakerCooldownMs`, `configTtl`, `storeResolver`, `logger`.

### `detectMode(req)`

Returns `'ssr'` or `'csr'`. Checks query params, cookies, client hints, and User-Agent in that order. Defaults to `'ssr'`.

### `matchRoute(routes, pathname)`

Matches a pathname against the route table. Supports exact paths, static paths, and `:param` segments, and returns `{ route, params }` or `null`. Trailing slashes are normalized, and malformed percent-encoding returns `null` instead of crashing.

### Client router (`@project-x15/rendering-engine/client`)

The client half of the CSR loop: `attach(routes)` is the whole entry. It mounts on `#app`, hydrating from `__DATA__` when the page was server-rendered (`#app[data-ssr]`) and otherwise booting the initial view from `/api/data/*` (CSR shell) — so SSR pages and the TV shell share one entry file. `bootClientRouter(root, routes)` (always fetch) and `installClientRouter(root, routes)` (attach to an already rendered view) stay available for custom mounts. Link clicks and the back button fetch page data and swap the Preact tree with no reload. Modified clicks, external origins, new tabs, downloads, query strings, and same-page hashes keep default browser behavior; unknown paths and failed fetches fall back to a full load so the server answers with its own 404. Ships through its own subpath so importing it never pulls the server (Hono) code into a client bundle.

### `ssrTemplate(opts)` / `csrShell(opts)`

Low-level HTML template functions. `ssrTemplate` wraps rendered HTML with `__DATA__` and asset links, and `csrShell` produces the empty TV shell. Both escape `</script>` in data to prevent XSS.

---

## Config caching

The config loader uses a two-layer cache. L1 is an in-memory reference that makes repeated reads instant. L2 is the Cache API, which persists across Worker restarts.

Concurrent calls to `load()` share a single pending promise. The first call fetches, the rest wait for the same result. If the fetch fails, the pending promise is cleared so the next call retries instead of returning a stale rejection.

The `reset()` method clears L1 only. L2 serves the last-known-good entry until it is externally evicted. The `ttl` option is a Cache API eviction hint, not app-level freshness. When `configTtl` is set, the loader serves stale cached config immediately and triggers a non-blocking background refresh from origin after the TTL expires — stale-while-revalidate. A fetch failure during the cooldown fails fast instead of hammering the origin; when L2 is populated it serves the last-known-good config through outages.

### Durable Object config store

The Cache API is per-colo and absent on celld. A Durable Object gives one authoritative copy of the config that survives isolate restarts and is identical on every node.

```ts
import { createApp, createDurableObjectConfigStore } from '@project-x15/rendering-engine'
import { ConfigDurableObject } from '@project-x15/rendering-engine/durable-object'

// Wrangler and celld both bind the class from the Worker entry.
export { ConfigDurableObject }

export default createApp({
  routes: [...],
  configLoader: async (signal) => (await fetch(CONFIG_URL, { signal })).json(),
  configStore: (env) => createDurableObjectConfigStore({
    namespace: env.X15_CONFIG as ConfigStoreNamespace,
  }),
})
```

The object stores one document per cache key, chunked internally (512Ki code units per chunk) so configs past the 2MB Durable Object value cap still persist. Apps re-export `ConfigDurableObject`; the engine never imports it, so Node and Bun builds stay clean.

The object is a durable cache, not a fetch coordinator: each isolate still fetches on a cold L2, and L1 deduplicates within the isolate. `storeResolver` receives the request's bindings, so one app can vary its store per request.

### Redis / Valkey

`createRedisConfigStore` takes a connected client, so the package stays dependency-free — ioredis, node-redis v4, and Bun.redis all fit. `createValkeyConfigStore` is the same store: Valkey speaks the Redis protocol.

```ts
import { createConfigLoader, createRedisConfigStore } from '@project-x15/rendering-engine'

const loader = createConfigLoader(fetchConfig, {
  storeResolver: () => createRedisConfigStore({
    client: redis,            // app-owned, already connected
    keyPrefix: 'showtv:',     // default: 'x15:'
  }),
})
```

Keys are `keyPrefix` + the loader's `cacheKey`. The store sets no expiry: entries are overwritten on every fetch, and `configTtl` governs app-level freshness. Use the server's eviction policy if you need a hard ceiling. A corrupt value reads as a miss and is overwritten on the next fetch.

### Custom stores

`ConfigStore` is two methods. Anything durable works — KV, R2, a service binding, a second cache:

```ts
interface ConfigStore {
  get: (key: string) => Promise<AppConfig | null>
  put: (key: string, value: AppConfig) => Promise<void>
}
```

A store read failure is treated as a miss (the fetcher still runs, the request still succeeds). A store write failure is logged and ignored.

---

## Testing

The test suite uses Node's built-in test runner. Run it with `npm test`.

The engine has a Deterministic Simulation Testing suite. It generates random sequences of page requests, API calls, config resets, and failure injections from a fixed seed. Every scenario runs twice, traces are deep-compared, and invariants are checked on every step against an independent reference model.

`dst-store.test.ts` runs the same treatment over the config store seam: random sequences of config requests, restarts, and store read/write faults against a real external store, with the reference model tracking store contents and write counts alongside fetch counts.

This catches bugs that unit tests miss: race conditions in the config dedup, state leaks across requests, and subtle interactions between mode detection and error handling.

---

## What the engine doesn't do

It doesn't build your client bundle, handle auth or sessions, or give you a CLI, dev server, or plugin system. It renders pages and serves data. That's it.

The engine is ~1,660 lines across twelve files, plus a 108-line Durable Object store in its own entry point. Every line earns its keep.