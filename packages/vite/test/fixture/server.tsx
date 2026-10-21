import { createServerApp } from '../../src/runtime.js'
import type { Logger } from '@project-x15/rendering-engine'
import { fixtureOptions } from './app.js'

const silent: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export default createServerApp(fixtureOptions(silent))
