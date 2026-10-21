import path from 'node:path'
import type { BuildMode, ResolvedOptions } from './types.js'

export interface BuildPreset {
  outDir: string
  emptyOutDir: boolean
  copyPublicDir: boolean
  cssCodeSplit: boolean
  target?: string
  ssr?: string
  rollupOptions: {
    input?: string
    output: {
      entryFileNames: string
      assetFileNames: string
      format?: 'iife'
    }
  }
}

/**
 * Build settings for one mode. Stable output names match the engine's
 * defaults, so SSR HTML works without a manifest or a filesystem read.
 */
export function buildPreset(
  mode: BuildMode,
  options: ResolvedOptions,
  root: string,
): BuildPreset {
  const dist = path.resolve(root, options.outDir)

  if (mode === 'ssr') {
    return {
      outDir: path.join(dist, 'server'),
      emptyOutDir: true,
      copyPublicDir: false,
      cssCodeSplit: false,
      ssr: path.resolve(root, options.server),
      rollupOptions: {
        output: {
          entryFileNames: 'index.js',
          assetFileNames: '[name][extname]',
        },
      },
    }
  }

  const isTv = mode === 'tv'
  const entry = path.resolve(root, isTv ? options.tv : options.web)
  const preset: BuildPreset = {
    outDir: path.join(dist, isTv ? 'tv' : 'web', 'assets'),
    emptyOutDir: true,
    copyPublicDir: false,
    cssCodeSplit: false,
    target: isTv ? 'es2015' : 'esnext',
    rollupOptions: {
      input: entry,
      output: {
        entryFileNames: isTv ? 'app.js' : 'client.js',
        assetFileNames: '[name][extname]',
      },
    },
  }

  if (isTv) {
    preset.rollupOptions.output.format = 'iife'
  }

  return preset
}
