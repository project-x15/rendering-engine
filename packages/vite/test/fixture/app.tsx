import { h } from 'preact'
import { createApp, type AppOptions, type Logger } from '@project-x15/rendering-engine'

export interface FixtureAssets {
  webJsPath: string
  webCssPath: string
  tvJsPath: string
  tvCssPath: string
}

interface HomeData {
  route: 'home'
  mode: 'ssr' | 'csr'
  theme: string
}

interface ShowData {
  route: 'show'
  id: string
  theme: string
}

const Home = ({ data }: { data: Partial<HomeData> }) =>
  h('main', null,
    h('h1', null, 'Fixture'),
    h('p', null, data.route ?? ''),
    h('p', null, data.mode ?? ''),
  )

const Show = ({ data }: { data: Partial<ShowData> }) =>
  h('main', null,
    h('h1', null, 'Show ' + (data.id ?? '')),
    h('p', null, data.theme ?? ''),
  )

export function fixtureOptions(logger?: Logger): AppOptions {
  return {
    routes: [
      {
        path: '/',
        component: Home,
        getData: (ctx) => ({
          route: 'home',
          mode: ctx.mode,
          theme: ctx.config.theme,
        }),
      },
      {
        path: '/show/:id',
        component: Show,
        validateParams: (params) => /^\d+$/.test(params.id),
        getData: (ctx) => ({
          route: 'show',
          id: ctx.params.id,
          theme: ctx.config.theme,
        }),
      },
    ],
    title: 'Fixture',
    headContent: '<meta name="fixture" content="1">',
    configLoader: async () => ({ theme: 'dark' }),
    assetsRoot: './public',
    logger,
  }
}

export function createFixtureApp(assets: FixtureAssets, logger?: Logger) {
  return createApp({ ...fixtureOptions(logger), ...assets })
}

export const FIXTURE_ROUTES = ['/', '/show/42'] as const
