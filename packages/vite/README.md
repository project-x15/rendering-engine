# @project-x15/vite

Vite 8 integration for `@project-x15/rendering-engine`.

It adds a dev server, web and TV client entry loading, and stable production builds.
It does not add routing, hydration, or client-side data fetching. Those stay app-owned.

## Install

```sh
pnpm add @project-x15/vite
pnpm add -D vite
```

## Configure

The defaults match the conventional layout:

- `./src/server.tsx`
- `./src/client.tsx`
- `./src/tv.tsx`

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

Override entries only when they differ:

```ts
x15({
  server: './app/server.tsx',
  web: './app/client.tsx',
  tv: './app/tv.tsx',
  outDir: 'dist',
})
```

The plugin adds `@preact/preset-vite` by default. Set `preact: false` to manage it yourself, or pass preset options through:

```ts
x15({ preact: { devtoolsInProd: true } })
```

## Server entry

Use `createServerApp` instead of the engine's `createApp`:

```tsx
import { createServerApp } from '@project-x15/vite/runtime'
import { routes } from './routes.js'

export default createServerApp({
  routes,
  title: 'My app',
  configLoader: loadConfig,
})
```

`createServerApp` injects the asset paths chosen by the plugin. No virtual module, no asset spreading.
If you pass an asset path explicitly, your value wins.

The plugin also exposes a `virtual:x15/assets` module (`isDev`, `assets`) for client code that needs the resolved paths directly.

## CSS

`css.web` and `css.tv` are the source stylesheets for each client.

- Dev: the engine links the stylesheet so SSR and the TV shell render styled on first paint. The plugin also imports it into the entry so edits hot-update through Vite's HMR client.
- Build: the plugin imports the stylesheet into the matching client entry, so Vite emits `style.css`.

When `css` is set, do not import the same stylesheet from the client entry again.
When it is omitted, import the stylesheet from the entry yourself.
In dev, a missing entry or stylesheet fails late: the server entry loads on the
first request and the `?direct` link only 404s when the page loads. The plugin
warns at startup for any configured path that does not exist.
When no CSS is emitted, the build still writes an empty `style.css` so the SSR
shell's asset path always resolves.

## Development

```sh
vite
```

The Hono app runs through `@hono/vite-dev-server`.
Server module changes trigger a full reload. Client modules get Vite HMR.
The dev server uses Node. It is not `workerd`.

The web shell emits a classic script tag. The plugin serves a small classic loader that dynamic-imports the real TSX entry. No engine change is required.

Advanced dev options:

```ts
x15({
  dev: {
    injectClientScript: false,
    adapter: cloudflareAdapter,
  },
})
```

## Build

Run three modes:

```sh
vite build --mode web
vite build --mode tv
vite build --mode ssr
```

Output:

```text
dist/
  web/assets/client.js
  web/assets/style.css
  tv/assets/app.js
  tv/assets/style.css
  server/index.js
```

- Web is ESM with an `esnext` target.
- TV is one classic IIFE with an `es2015` target. No modules, no code splitting.
- SSR is the server entry.
- Public assets are not copied into these outputs.

Run the modes in that order. The server build references the stable client paths.
Point the engine's `assetsRoot` at `dist` on Node/Bun, or at the Worker assets directory on Cloudflare.

## Limits

- `base` must stay `/`.
- Asset names are stable, not hashed.
- The plugin targets Node during development.
- The TV bundle must stay a single classic script. Dynamic imports are inlined.

## Tests

```sh
pnpm test:vite
```

The suite includes unit tests, a direct-app to dev-server 1:1 parity test, a seeded DST suite, and real web/TV/SSR builds.
