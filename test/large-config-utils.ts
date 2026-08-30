// Shared helpers for the large-config stress tests.
import assert from 'node:assert/strict'
import { h } from 'preact'
import { createApp } from '../src/app.js'
import type { AppConfig, AppOptions, Route, RequestContext } from '../src/types.js'

/**
 * Shape: nested theme tokens + feature flags + catalog metadata.
 * Realistic for a streaming app with per-content-type theme overrides.
 */
function buildLargeConfig(): AppConfig {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const config: any = {
    theme: {
      colors: {},
      typography: {},
      spacing: {},
      breakpoints: {},
      animations: {},
    },
    features: {},
    catalog: [],
    metadata: {
      version: '3.0.0',
      environment: 'production',
      deployedAt: '2026-07-06T00:00:00Z',
      region: 'us-east-1',
    },
  }

  // Fill theme colors (1000 entries × ~50 bytes each = ~50KB)
  for (let i = 0; i < 1000; i++) {
    config.theme.colors[`brand-${i}`] = `hsl(${i % 360}, 50%, ${40 + (i % 20)}%)`
    config.theme.typography[`font-size-${i}`] = `${0.5 + (i % 50) * 0.1}rem`
    config.theme.spacing[`space-${i}`] = `${(i % 100) * 4}px`
  }

  // Fill features (5000 flags × ~30 bytes = ~150KB)
  for (let i = 0; i < 5000; i++) {
    config.features[`feature-${i}-enabled`] = i % 3 !== 0
  }

  // Fill catalog with rich metadata entries (each ~200 bytes)
  // Need ~15,000 entries × 200 bytes = ~3MB
  const genres = ['action', 'drama', 'comedy', 'sci-fi', 'thriller', 'horror', 'romance', 'documentary']
  const ratings = ['TV-Y', 'TV-Y7', 'TV-G', 'TV-PG', 'TV-14', 'TV-MA', 'R', 'PG-13']
  const tags = ['exclusive', 'trending', 'new', 'popular', 'critically-acclaimed', 'award-winning', 'binge-worthy', 'family-friendly', 'adult', 'international']

  for (let i = 0; i < 15000; i++) {
    const entry = {
      id: `content-${i}`,
      title: `Sample Content Title ${i} - The Extended Edition with Subtitle`,
      genre: genres[i % genres.length],
      rating: ratings[i % ratings.length],
      year: 2015 + (i % 10),
      duration: 45 + (i % 60),
      tags: [tags[i % tags.length], tags[(i + 3) % tags.length]],
      available: i % 100 !== 42, // 1% unavailable
      description: `A ${genres[i % genres.length]} film about content item number ${i}. This is a longer description string that simulates realistic metadata for a streaming catalog entry with multiple sentences of descriptive text.`,
    }
    config.catalog.push(entry)
  }

  return config
}

export function measureMs(fn: () => void): number {
  const start = performance.now()
  fn()
  return performance.now() - start
}

export async function measureMsAsync(fn: () => Promise<void>): Promise<number> {
  const start = performance.now()
  await fn()
  return performance.now() - start
}

let shared: { config: AppConfig; sizeBytes: number } | undefined

/**
 * Build the ~3MB config once per process and assert a plausible size.
 * Each split large-config test file calls this at module level.
 */
export function ensureLargeConfig(): { config: AppConfig; sizeBytes: number } {
  if (!shared) {
    const config = buildLargeConfig()
    const sizeBytes = new TextEncoder().encode(JSON.stringify(config)).length
    assert.ok(sizeBytes >= 2_500_000, `config too small: ${sizeBytes} bytes`)
    assert.ok(sizeBytes <= 7_000_000, `config too large: ${sizeBytes} bytes`)
    shared = { config, sizeBytes }
  }
  return shared!
}
export const TestPage = () => h('div', null, 'test')

export function makeApp(overrides: Partial<AppOptions> = {}): ReturnType<typeof createApp> {
  const routes: Route[] = [
    {
      path: '/',
      component: TestPage,
      getData: (ctx: RequestContext) => ({
        title: 'Home',
        // SAFETY: config is AppConfig; navigate the nested theme.colors shape the test builds.
        theme: (ctx.config as any)?.theme?.colors?.['brand-0'] ?? 'none',
        // SAFETY: config is AppConfig; catalog is the array the test builds.
        catalogCount: (ctx.config as any)?.catalog?.length ?? 0,
      }),
    },
    {
      path: '/show/:id',
      component: TestPage,
      getData: (ctx: RequestContext) => ({
        id: ctx.params.id,
        title: 'Show',
        // Intentionally NOT returning the full config
      }),
    },
  ]

  return createApp({
    routes,
    title: 'LargeConfig',
    configLoader: async () => ensureLargeConfig().config,
    ...overrides,
  })
}
