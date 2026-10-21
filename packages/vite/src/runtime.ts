import { createApp } from '@project-x15/rendering-engine'
import type { AppOptions, HonoApp } from '@project-x15/rendering-engine'
import { assets } from 'virtual:x15/assets'

/**
 * Create the engine app with the asset paths chosen by the Vite plugin.
 *
 * App options win, so a deployment can still override a path explicitly.
 */
export function createServerApp(options: AppOptions): HonoApp {
  return createApp({ ...assets, ...options })
}
