import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['./src/index.ts', './src/runtime.ts'],
  format: 'esm',
  dts: true,
  clean: true,
  // Resolved at runtime by the plugin's Vite resolveId hook
  deps: { neverBundle: ['virtual:x15/assets'] },
})
