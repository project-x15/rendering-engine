import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { buildPreset } from '../src/build.js'
import { resolveOptions } from '../src/options.js'

const root = path.resolve('/tmp/x15-root')
const options = resolveOptions({
  server: './server.tsx',
  web: './client.tsx',
  tv: './tv.tsx',
})

test('build preset: web emits a modern stable client bundle', () => {
  const preset = buildPreset('web', options, root)
  assert.equal(preset.outDir, path.join(root, 'dist/web/assets'))
  assert.equal(preset.emptyOutDir, true)
  assert.equal(preset.copyPublicDir, false)
  assert.equal(preset.cssCodeSplit, false)
  assert.equal(preset.target, 'esnext')
  assert.equal(preset.rollupOptions.input, path.join(root, 'client.tsx'))
  assert.equal(preset.rollupOptions.output.entryFileNames, 'client.js')
  assert.equal(preset.rollupOptions.output.format, undefined)
})

test('build preset: tv emits one classic IIFE', () => {
  const preset = buildPreset('tv', options, root)
  assert.equal(preset.outDir, path.join(root, 'dist/tv/assets'))
  assert.equal(preset.target, 'es2015')
  assert.equal(preset.rollupOptions.input, path.join(root, 'tv.tsx'))
  assert.equal(preset.rollupOptions.output.entryFileNames, 'app.js')
  assert.equal(preset.rollupOptions.output.format, 'iife')
})

test('build preset: ssr emits one server entry without public assets', () => {
  const preset = buildPreset('ssr', options, root)
  assert.equal(preset.outDir, path.join(root, 'dist/server'))
  assert.equal(preset.copyPublicDir, false)
  assert.equal(preset.ssr, path.join(root, 'server.tsx'))
  assert.equal(preset.rollupOptions.output.entryFileNames, 'index.js')
})

test('build preset: custom output root is honored', () => {
  const preset = buildPreset('web', { ...options, outDir: 'build' }, root)
  assert.equal(preset.outDir, path.join(root, 'build/web/assets'))
})
