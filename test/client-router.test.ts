import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isPlainClick, linkTarget } from '../src/client-router.js'

const here = { origin: 'http://localhost:3170', pathname: '/' }

/**
 * Stub matching the HTMLAnchorElement surface linkTarget reads: href,
 * target, and hasAttribute('download').
 */
function anchor(href: string, target = '', download = false): HTMLAnchorElement {
  const stub = {
    href,
    target,
    hasAttribute: (name: string) => name === 'download' && download,
  }
  // SAFETY: duck-typed stub — linkTarget reads only href, target, and hasAttribute.
  return stub as HTMLAnchorElement
}

test('router: plain left-click navigates', () => {
  assert.equal(isPlainClick({ defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }), true)
})

test('router: modified or non-left clicks keep default behavior', () => {
  for (const event of [
    { defaultPrevented: true, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
    { defaultPrevented: false, button: 1, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false },
    { defaultPrevented: false, button: 0, metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
    { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
    { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: true, altKey: false },
    { defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: true },
  ]) {
    assert.equal(isPlainClick(event), false, JSON.stringify(event))
  }
})

test('router: same-origin links navigate', () => {
  assert.equal(linkTarget(anchor('http://localhost:3170/show/42'), here), '/show/42')
  assert.equal(linkTarget(anchor('http://localhost:3170/'), here), '/')
})

test('router: external links, new tabs, and downloads keep default behavior', () => {
  assert.equal(linkTarget(anchor('https://example.com/show/42'), here), null)
  assert.equal(linkTarget(anchor('http://localhost:3170/show/42', '_blank'), here), null)
  assert.equal(linkTarget(anchor('http://localhost:3170/report.pdf', '', true), here), null)
})

test('router: query strings and same-page hashes keep default behavior', () => {
  assert.equal(linkTarget(anchor('http://localhost:3170/show/42?tv=1'), here), null)
  assert.equal(linkTarget(anchor('http://localhost:3170/#section'), here), null)
})

test('router: hash on a different page still navigates to that page', () => {
  assert.equal(linkTarget(anchor('http://localhost:3170/show/42#top'), here), '/show/42')
})