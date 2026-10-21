import { h, render } from 'preact'
import { bootClientRouter } from '@project-x15/rendering-engine/client'

const root = document.getElementById('app')
if (root) {
  render(<main><h1>TV fixture</h1></main>, root)
  bootClientRouter(root, [])
}

import('./lazy.js').then((module) => {
  document.body.dataset.lazy = module.lazyValue
})