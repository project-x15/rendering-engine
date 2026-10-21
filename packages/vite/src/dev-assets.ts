import path from 'node:path'
import type { ResolvedOptions } from './types.js'

export const WEB_LOADER_PATH = '/@x15/web.js'
export const TV_LOADER_PATH = '/@x15/tv.js'
export const EMPTY_CSS_PATH = '/@x15/empty.css'

export interface DevAsset {
  type: 'text/javascript' | 'text/css'
  body: string
}

export function sourceUrl(root: string, entry: string): string {
  const absolute = path.resolve(root, entry)
  const relative = path.relative(root, absolute)
  if (relative.startsWith('..') || relative.startsWith('/')) {
    throw new Error(`[x15] entry must be inside the Vite root: ${entry}`)
  }
  return '/' + relative.split(path.sep).join('/')
}

function loader(entryUrl: string): string {
  // A classic script can dynamic-import an ES module. The engine's web shell
  // emits a classic script today, so this is the no-engine-change bridge.
  return 'import(' + JSON.stringify(entryUrl) + ')\n'
}

export function resolveDevAsset(
  pathname: string,
  root: string,
  options: ResolvedOptions,
): DevAsset | null {
  if (pathname === WEB_LOADER_PATH) {
    return { type: 'text/javascript', body: loader(sourceUrl(root, options.web)) }
  }
  if (pathname === TV_LOADER_PATH) {
    return { type: 'text/javascript', body: loader(sourceUrl(root, options.tv)) }
  }
  if (pathname === EMPTY_CSS_PATH) {
    return { type: 'text/css', body: '' }
  }
  return null
}
