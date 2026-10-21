import type { AssetState } from './types.js'
import { EMPTY_CSS_PATH, TV_LOADER_PATH, WEB_LOADER_PATH } from './dev-assets.js'

export const VIRTUAL_ASSETS_ID = 'virtual:x15/assets'
export const RESOLVED_ASSETS_ID = '\0' + VIRTUAL_ASSETS_ID

export interface AssetInput {
  dev: boolean
  webCss?: string
  tvCss?: string
}

/**
 * Resolve the asset paths the engine bakes into HTML.
 *
 * Dev uses small loader endpoints so a classic script can dynamic-import the
 * real TSX entry. Build uses stable paths that match the engine defaults.
 */
export function resolveAssets(input: AssetInput): AssetState {
  if (input.dev) {
    return {
      isDev: true,
      webJsPath: WEB_LOADER_PATH,
      webCssPath: input.webCss ?? EMPTY_CSS_PATH,
      tvJsPath: TV_LOADER_PATH,
      tvCssPath: input.tvCss ?? EMPTY_CSS_PATH,
    }
  }

  return {
    isDev: false,
    webJsPath: '/web/assets/client.js',
    webCssPath: '/web/assets/style.css',
    tvJsPath: '/tv/assets/app.js',
    tvCssPath: '/tv/assets/style.css',
  }
}

export function virtualAssetsSource(state: AssetState): string {
  const assets = {
    webJsPath: state.webJsPath,
    webCssPath: state.webCssPath,
    tvJsPath: state.tvJsPath,
    tvCssPath: state.tvCssPath,
  }
  return [
    `export const isDev = ${JSON.stringify(state.isDev)}`,
    `export const assets = ${JSON.stringify(assets)}`,
  ].join('\n') + '\n'
}