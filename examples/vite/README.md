# Vite example

A complete app using `@project-x15/vite`: SSR for browsers, a CSR shell for TVs, Vite dev transforms, and stable web/TV/server builds.

## Run locally

From the repository root:

```sh
pnpm install
pnpm --filter x15-vite-example dev
```

Open `http://localhost:5173`.

| Request | Shows |
|---|---|
| `/` | SSR page with `__DATA__` |
| `/show/42` | Route params |
| `/show/abc` | 404 |
| `/?tv=1` | TV CSR shell |
| `/api/data/show/42` | TV data endpoint |
| `/api/config` | Cached config |

The dev server runs the engine's Hono app through Vite. Server changes trigger a full reload. Client changes use Vite HMR.

## Client routing

The server owns the first load (SSR HTML for web, CSR shell for TV). Both entries are the same call: `attach(routes)` from `@project-x15/rendering-engine/client` mounts on `#app`, hydrates `__DATA__` when the page was server-rendered, and otherwise boots from `/api/data/*`. After that the client router takes over: link clicks and the back button fetch `/api/data/*` and swap the Preact tree, with no page reload. The home page makes the takeover visible: it renders "Rendered in ssr mode" on first load, then "Rendered in csr mode" after a client navigation.

Fallback rules — a link keeps its default browser behavior when it is: an external origin, a modified click (cmd/ctrl/shift/alt or non-left button), a new tab/window, a download, a query string, or a same-page hash jump. Unknown paths and failed data fetches fall back to a full load so the server answers with its own 404. The TV entry boots through the same `/api/data/*` protocol, so TV navigation is client-side too.

## Build

```sh
pnpm --filter x15-vite-example build
pnpm --filter x15-vite-example start
```

Open `http://localhost:3170`.

Output:

```text
dist/
  web/assets/client.js
  web/assets/style.css
  tv/assets/app.js
  tv/assets/style.css
  server/index.js
```

The TV bundle is one classic IIFE targeting old Tizen/WebOS browsers. It has no modules and no code splitting.

## Files

- `vite.config.ts` - the `x15()` plugin. Entries use the defaults; CSS is configured explicitly.
- `src/server.tsx` - Hono app created with `createServerApp` from `@project-x15/vite/runtime`.
- `src/routes.tsx` - engine route table and `getData`.
- `src/components.tsx` - components shared by SSR, web hydration, and TV.
- `src/client.tsx` - web entry: `attach(routes)` hydrates `__DATA__`, then hands over to the engine's client router.
- `src/tv.tsx` - TV entry: `attach(routes)` boots the initial view from `/api/data/*` because the shell has no server HTML to hydrate.
- `serve.mjs` - serves the built server bundle on Node.
