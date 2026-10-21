import fs from 'node:fs'
import path from 'node:path'
import preact from '@preact/preset-vite'
import devServer from '@hono/vite-dev-server'
import type { Logger, Plugin, PluginOption, UserConfig } from 'vite'
import {
  RESOLVED_ASSETS_ID,
  VIRTUAL_ASSETS_ID,
  resolveAssets,
  virtualAssetsSource,
} from './assets.js'
import {
  EMPTY_CSS_PATH,
  TV_LOADER_PATH,
  WEB_LOADER_PATH,
  resolveDevAsset,
  sourceUrl,
  type DevAsset,
} from './dev-assets.js'
import { buildPreset } from './build.js'
import { resolveOptions } from './options.js'
import type { AssetState, BuildMode, PluginMode, ResolvedOptions, X15Options } from './types.js'

const ENGINE_PACKAGE = '@project-x15/rendering-engine'
const PLUGIN_PACKAGE = '@project-x15/vite'
const DEV_ASSET_PATHS = [WEB_LOADER_PATH, TV_LOADER_PATH, EMPTY_CSS_PATH]

function parseBuildMode(mode: string): BuildMode {
  if (mode === 'web' || mode === 'tv' || mode === 'ssr') return mode
  throw new Error(
    `[x15] build mode "${mode}" is not supported. ` +
      'Use --mode web, --mode tv, or --mode ssr.',
  )
}

function mergeNoExternal(
  existing: NonNullable<UserConfig['ssr']>['noExternal'],
): NonNullable<NonNullable<UserConfig['ssr']>['noExternal']> {
  if (existing === true) return true
  const packages = [ENGINE_PACKAGE, PLUGIN_PACKAGE]
  if (Array.isArray(existing)) return [...existing, ...packages]
  if (existing === undefined) return packages
  return [existing, ...packages]
}

// Rollup virtual ids (e.g. virtual:x15/assets) have no file behind them, and
// another plugin may resolve an entry id itself.
const VIRTUAL_ID = /^(?:\0|[a-zA-Z][\w+.-]*:)/

function isMissingFile(root: string, id: string): boolean {
  if (VIRTUAL_ID.test(id) && !/^[a-zA-Z]:[\\/]/.test(id)) return false
  return !fs.existsSync(path.resolve(root, id))
}

function warnMissingSources(logger: Logger, options: ResolvedOptions, root: string): void {
  const sources: Array<[string, string | undefined]> = [
    ['server', options.server],
    ['web', options.web],
    ['tv', options.tv],
    ['css.web', options.webCss],
    ['css.tv', options.tvCss],
  ]
  for (const [name, id] of sources) {
    if (id === undefined || !isMissingFile(root, id)) continue
    logger.warnOnce(
      `[x15] ${name} "${id}" not found. Dev picks it up on the first request that needs it.`,
    )
  }
}

function cssUrl(root: string, file: string | undefined): string | undefined {
  if (!file) return undefined
  // ?direct makes Vite serve plain CSS to a <link> instead of the JS module
  // it returns for stylesheet imports.
  return sourceUrl(root, file) + '?direct'
}

export function x15(options: X15Options = {}): PluginOption[] {
  const resolved: ResolvedOptions = resolveOptions(options)
  let root = process.cwd()
  // Settled once in the config hook; configResolved only refines root.
  let mode: PluginMode = 'dev'
  let assets: AssetState = resolveAssets({ dev: true })
  // Precomputed per root; transform runs for every module.
  const cssEntries = new Map<string, string>()

  function refreshAssets(dev: boolean): void {
    assets = resolveAssets({
      dev,
      webCss: cssUrl(root, resolved.webCss),
      tvCss: cssUrl(root, resolved.tvCss),
    })
    cssEntries.clear()
    if (resolved.webCss) {
      cssEntries.set(path.resolve(root, resolved.web), path.resolve(root, resolved.webCss))
    }
    if (resolved.tvCss) {
      // Web and tv may share one entry file; web CSS wins.
      const tvEntry = path.resolve(root, resolved.tv)
      if (!cssEntries.has(tvEntry)) {
        cssEntries.set(tvEntry, path.resolve(root, resolved.tvCss))
      }
    }
  }

  const core: Plugin = {
    name: 'x15:core',
    enforce: 'pre',

    config(config, env) {
      root = config.root ?? process.cwd()
      const buildMode = env.command === 'build' ? parseBuildMode(env.mode) : null
      mode = buildMode ?? 'dev'

      const existingNoExternal = config.ssr?.noExternal
      const existingExclude = config.optimizeDeps?.exclude
      const next: UserConfig = {
        ssr: {
          ...config.ssr,
          noExternal: mergeNoExternal(existingNoExternal),
        },
        optimizeDeps: {
          ...config.optimizeDeps,
          exclude: [...(existingExclude ?? []), ENGINE_PACKAGE, PLUGIN_PACKAGE],
        },
      }

      if (buildMode !== null) {
        next.build = buildPreset(buildMode, resolved, root)
      }

      return next
    },

    configResolved(config) {
      root = config.root
      refreshAssets(config.command === 'serve')
      // Dev loads the server entry on the first request and links stylesheets
      // as ?direct, so bad paths stay silent until the page fails.
      if (config.command === 'serve') {
        warnMissingSources(config.logger, resolved, root)
      }
    },

    resolveId(id) {
      if (id === VIRTUAL_ASSETS_ID) return RESOLVED_ASSETS_ID
      return null
    },

    load(id) {
      if (id === RESOLVED_ASSETS_ID) return virtualAssetsSource(assets)
      return null
    },

    transform(code, id) {
      if (cssEntries.size === 0) return null
      const css = cssEntries.get(path.resolve(id.split('?')[0]))
      if (!css) return null

      // In dev this import is the CSS HMR carrier: the engine's <link> uses
      // ?direct, which Vite serves outside the module graph. In build it is
      // what makes Vite emit style.css.
      return {
        code: `import ${JSON.stringify(css)};\n` + code,
        map: null,
      }
    },

    configureServer(server) {
      // Computed here so requests stay a Map lookup and bad entries fail fast.
      const devAssets = new Map<string, DevAsset>()
      for (const pathname of DEV_ASSET_PATHS) {
        const asset = resolveDevAsset(pathname, server.config.root, resolved)
        if (asset === null) throw new Error(`[x15] missing dev asset for ${pathname}`)
        devAssets.set(pathname, asset)
      }
      server.middlewares.use((req, res, next) => {
        const asset = devAssets.get((req.url ?? '').split('?')[0])
        if (asset === undefined) {
          next()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', asset.type)
        res.setHeader('Cache-Control', 'no-cache')
        res.end(asset.body)
      })
    },

    // generateBundle runs for build({ write: false }) too; writeBundle does not.
    generateBundle(_outputOptions, bundle) {
      if (mode !== 'web' && mode !== 'tv') return
      const hasCss = Object.keys(bundle).some((fileName) => fileName.endsWith('.css'))
      if (hasCss) return
      this.warn(
        `[x15] no CSS emitted for the ${mode} build. ` +
          `Set css.${mode} or import a stylesheet from the entry.`,
      )
      this.emitFile({ type: 'asset', fileName: 'style.css', source: '' })
    },
  }

  const plugins: PluginOption[] = [core]
  if (resolved.preact !== false) {
    const preactOptions = resolved.preact === true ? undefined : resolved.preact
    plugins.push(preact(preactOptions))
  }
  plugins.push(
    devServer({
      entry: resolved.server,
      injectClientScript: resolved.dev.injectClientScript ?? true,
      adapter: resolved.dev.adapter,
    }),
  )
  return plugins
}