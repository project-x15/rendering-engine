import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isPlainClick } from '@project-x15/rendering-engine/client'

test('example wiring: engine client router subpath resolves', () => {
  assert.equal(
    isPlainClick({ defaultPrevented: false, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }),
    true,
  )
})