import { serve } from '@hono/node-server'
import app from './dist/server/index.js'

const port = Number(process.env.PORT ?? 3170)

app.get('/', (c) => c.text('Hello from X15 Vite example!'))

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`X15 Vite example: http://localhost:${info.port}`)
})
