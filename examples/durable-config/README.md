# Durable Object config store example

The engine's default L2 config cache is the Cache API. On [celld](https://celld.dev) the Cache API always misses (no shared edge cache), and the Cache API is per-colo on Cloudflare. This app backs the config cache with a Durable Object instead: one authoritative copy that survives isolate restarts on every node.

## Run locally

```sh
pnpm install
pnpm exec celld dev
```

celld serves the Worker at `http://127.0.0.1:9876` and reads `.dev.vars` beside `wrangler.jsonc`.

## Deploy to celld

```sh
pnpm exec celld deploy
```

## Deploy to Cloudflare Workers

```sh
pnpm exec wrangler deploy
```

`wrangler.jsonc` here is valid on both platforms. Keep it in `.jsonc`/`.json` form: celld rejects `wrangler.toml`, and a top-level `routes` key stops the deploy.

## What to look at

- `index.ts` — `configStore` resolves the `X15_CONFIG` binding per request, and the Worker entry re-exports `ConfigDurableObject` so both runtimes can bind the class.
- `wrangler.jsonc` — the `durable_objects` binding plus the `new_sqlite_classes` migration celld requires.
