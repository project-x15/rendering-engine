# Bun example

The same app as `examples/node`, served by Bun. Bun runs TypeScript and JSX directly, so there is no transpile step. `@hono/node-server/serve-static` works on Bun, which keeps the static asset setup identical to Node.js.

## Run locally

From the repository root:

```sh
pnpm install
cd examples/bun
bun server.tsx
```

Open `http://localhost:3161`. Override the port with `PORT=4000 bun server.tsx`.

The example imports the package by name (`@project-x15/rendering-engine`). Bun resolves that through the repo's package self-reference. In your own app, install the package and keep the same import.

## What to look at

- `server.tsx` — the same `createApp` call as the Node.js example. Bun reads the default export (`port`, `fetch`) instead of calling `serve`. Components use Preact JSX; `tsconfig.json` sets `jsxImportSource` to `preact`.
- `assets/` — the static files the engine expects at `assetsRoot`. The directory layout mirrors the request paths: `web/assets/style.css` and `tv/assets/app.js`.
- `configLoader` — returns a fixed config so the example runs offline. On Bun the L1 in-memory cache is the only config cache; the process persists across requests.

## Try these

| Request | Shows |
|---|---|
| `/` | SSR page with `__DATA__` |
| `/show/42` | Route params and `getData` |
| `/show/0` | `onError` fallback data |
| `/show/abc` | `validateParams` rejects with a 404 |
| `/api/data/show/42` | The JSON the TV client fetches |
| `/api/config` | The cached global config |
| `/tv` | The TV CSR shell |
| `/?tv=1` | Mode detection forces CSR |

`assetsRoot` is resolved from `import.meta.url`, so the server works from any working directory.

## Node.js vs Bun

The only difference is the server entry point:

```ts
// Node.js
serve({ fetch: app.fetch, port })

// Bun
export default { port, fetch: app.fetch }
```

Everything else (routes, config loader, `serveStatic`, assets) is identical.
