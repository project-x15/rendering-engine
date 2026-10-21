import { h } from 'preact'

if (document.getElementById('app')) {
  document.body.dataset.emptyClient = String(h('span', null, 'empty') !== null)
}
