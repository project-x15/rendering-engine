import type { DevServerOptions } from '@hono/vite-dev-server'
import type { PreactPluginOptions } from '@preact/preset-vite'

export type BuildMode = 'web' | 'tv' | 'ssr'
export type PluginMode = 'dev' | BuildMode

export interface CssOptions {
  /** Stylesheet imported by the web client build and linked in dev. */
  web?: string
  /** Stylesheet imported by the TV client build and linked in dev. */
  tv?: string
}

export interface DevOptions {
  /** Set to false to skip the injected Vite HMR client. Defaults to true. */
  injectClientScript?: boolean
  /** Adapter passed to `@hono/vite-dev-server`. */
  adapter?: DevServerOptions['adapter']
}

export interface X15Options {
  /** Server entry that default-exports the Hono app. Default: `./src/server.tsx`. */
  server?: string
  /** Web client entry. Default: `./src/client.tsx`. */
  web?: string
  /** TV client entry. Default: `./src/tv.tsx`. */
  tv?: string
  /** Stylesheets. When set, the plugin imports them for the matching build. */
  css?: CssOptions
  /** Build output root. Default: `dist`. */
  outDir?: string
  /** Preact preset options, or false to add no Preact plugin. Defaults to on. */
  preact?: boolean | PreactPluginOptions
  dev?: DevOptions
}

export interface ResolvedOptions {
  server: string
  web: string
  tv: string
  webCss?: string
  tvCss?: string
  outDir: string
  preact: boolean | PreactPluginOptions
  dev: DevOptions
}

export interface AssetPaths {
  webJsPath: string
  webCssPath: string
  tvJsPath: string
  tvCssPath: string
}

export interface AssetState extends AssetPaths {
  isDev: boolean
}