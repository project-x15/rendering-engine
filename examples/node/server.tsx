import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { createApp } from '@project-x15/rendering-engine'
import type { PageData } from '@project-x15/rendering-engine'

const Home = ({ data }: { data: Partial<PageData> }) => {
  const title = String(data.title ?? 'Home')
  const theme = String(data.theme ?? 'light')
  return (
    <main data-theme={theme}>
      <h1>{title}</h1>
      <p>Server-rendered on Node.js.</p>
      <a href="/show/42">Open show 42</a>
    </main>
  )
}

const Show = ({ data }: { data: Partial<PageData> }) => {
  const id = String(data.id ?? '')
  const title = String(data.title ?? `Show ${id}`)
  return (
    <main>
      <h1>{title}</h1>
      <p>Route param id: {id}</p>
      <a href="/">Back home</a>
    </main>
  )
}

const app = createApp({
  routes: [
    {
      path: '/',
      component: Home,
      getData: (ctx) => ({
        title: ctx.config.siteName,
        theme: ctx.config.theme,
      }),
    },
    {
      path: '/show/:id',
      component: Show,
      validateParams: (params) => /^\d+$/.test(params.id),
      getData: (ctx) => {
        if (ctx.params.id === '0') throw new Error('No show with id 0')
        return { id: ctx.params.id, title: `Show ${ctx.params.id}` }
      },
      // App-authored fallback. Engine error detail stays in the log.
      onError: () => ({ title: 'Show unavailable', id: 'unknown' }),
    },
  ],
  title: 'X15 Node example',
  configLoader: async () => ({ siteName: 'X15 on Node.js', theme: 'dark' }),
  assetsRoot: fileURLToPath(new URL('./assets', import.meta.url)),
  serveStatic,
  cacheControl: 'public, max-age=60',
  dev: true,
})

const port = Number(process.env.PORT ?? 3160)

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`Node example: http://localhost:${info.port}`)
})
