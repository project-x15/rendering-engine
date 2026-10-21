import { h } from 'preact'
import { createApp, createDurableObjectConfigStore } from '@project-x15/rendering-engine'
import { ConfigDurableObject } from '@project-x15/rendering-engine/durable-object'
import type { ConfigStoreNamespace, RuntimeBindings } from '@project-x15/rendering-engine'

// Wrangler and celld both bind the class from the Worker entry.
export { ConfigDurableObject }

const Home = ({ data }: { data: { title?: string; theme?: string } }) =>
  h('main', { 'data-theme': data.theme ?? 'light' }, h('h1', null, data.title ?? 'Home'))

export default createApp({
  routes: [
    {
      path: '/',
      component: Home,
      getData: (ctx) => ({ title: 'Home', theme: ctx.config.theme }),
    },
  ],
  title: 'Durable config example',
  configLoader: async (signal) => {
    const res = await fetch('https://example.com/config.json', { signal })
    // SAFETY: the config endpoint is the app's own, and its response shape is
    // the config contract this app declares.
    return (await res.json()) as { theme: string }
  },
  configStore: (env: RuntimeBindings) => {
    const binding: unknown = env.X15_CONFIG
    // SAFETY: wrangler.jsonc binds X15_CONFIG to ConfigDurableObject, so the
    // value at this name is that namespace. The store validates idFromName and
    // get at runtime, and throws if the binding is not a namespace.
    return createDurableObjectConfigStore({
      namespace: binding as ConfigStoreNamespace,
    })
  },
})
