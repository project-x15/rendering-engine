# Node.js example

A complete app on Node.js with server-rendered pages, a TV CSR shell, the `/api/data/*` endpoints, a cached config loader, and static assets served by `@hono/node-server`.

## Run locally

From the repository root:

```sh
pnpm install
cd examples/node
node --import tsx server.tsx
```

Open `http://localhost:3160`. Override the port with `PORT=4000 node --import tsx server.tsx`.

The example imports the package by name (`@project-x15/rendering-engine`). Node resolves that through the repo's package self-reference. In your own app, install the package and keep the same import.

## What to look at

- `server.tsx` — `createApp` plus `serve` from `@hono/node-server`. `serveStatic` registers the engine's `/web/assets/*` and `/tv/assets/*` routes. Components use Preact JSX; `tsconfig.json` sets `jsxImportSource` to `preact`.
- `assets/` — the static files the engine expects at `assetsRoot`. The directory layout mirrors the request paths: `web/assets/style.css` and `tv/assets/app.js`.
- `configLoader` — returns a fixed config so the example runs offline. On Node.js the L1 in-memory cache is the only config cache; the process persists across requests.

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
