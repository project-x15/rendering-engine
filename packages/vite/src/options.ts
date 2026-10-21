import type { ResolvedOptions, X15Options } from './types.js'

export function resolveOptions(options: X15Options = {}): ResolvedOptions {
  return {
    server: options.server ?? './src/server.tsx',
    web: options.web ?? './src/client.tsx',
    tv: options.tv ?? './src/tv.tsx',
    webCss: options.css?.web,
    tvCss: options.css?.tv,
    outDir: options.outDir ?? 'dist',
    preact: options.preact ?? true,
    dev: options.dev ?? {},
  }
}
