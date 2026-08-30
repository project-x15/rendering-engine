import { h } from 'preact'
import type { PageData, Route, RequestContext } from '../../src/types.js'

// ── Deterministic route table ──────────────────────────────────────────
// Components render a route-tagged CONSTANT so concurrent requests cannot
// race on shared mutable state. Per-request state lives only in __DATA__,
// which the engine captures in a per-request closure (safe under interleaving).
export const Cmp = (tag: string) => () => h('div', { 'data-route': tag }, tag.toUpperCase())

export function makeData(routeTag: string) {
  return (ctx: RequestContext): Partial<PageData> => ({
    route: routeTag,
    id: ctx.params.id ?? null,
    season: ctx.params.s ?? null,
    mode: ctx.mode,
    theme: ctx.config.theme ?? 'none',
    version: ctx.config.version ?? 0,
    envKey: ctx.env.key ?? 'no-env',
  })
}

export const ROUTES: Route[] = [
  { path: '/',                       component: Cmp('home'),   getData: makeData('home') },
  { path: '/browse',                 component: Cmp('browse'), getData: makeData('browse') },
  { path: '/show/:id',               component: Cmp('show'),   getData: makeData('show') },
  { path: '/watch/:id/season/:s',    component: Cmp('watch'), getData: makeData('watch') },
  { path: '/static',                 component: Cmp('static') },                  // no getData → {}
  { path: '/flaky',                  component: Cmp('flaky'),
    getData: () => { throw new Error('boom') } },                                // always throws
  { path: '/guarded',                component: Cmp('guarded'),
    getData: () => { throw new Error('nope') },
    onError: (err) => ({ recovered: true, msg: err.message }) },               // has onError
  { path: '/counted',                component: Cmp('counted'),
    getData: makeData('counted'),
    beforeRender: () => { /* counted in world; set externally */ } },
]

// Paths we sample for page requests (with param substitution)
export const SAMPLE_PATHS = ['/', '/browse', '/show/:id', '/watch/:id/season/:s', '/static', '/flaky', '/guarded', '/counted']

