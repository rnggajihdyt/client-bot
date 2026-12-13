import { test } from 'node:test'
import assert from 'node:assert/strict'
import { nearestCommand, unknownCommandText, listCommands } from '../src/commands/registry.js'
import { register } from '../src/commands/registry.js'

// Daftar command dummy untuk uji nearestCommand.
register({ name: 'beli', handler: () => {} })
register({ name: 'ch', handler: () => {} })
register({ name: 'sal', handler: () => {} })
register({ name: 'rek', handler: () => {} })
register({ name: 'lap', handler: () => {} })
register({ name: 'depo', handler: () => {} })

test('nearestCommand: saran terdekat', () => {
  assert.equal(nearestCommand('bel', ['beli', 'ch', 'sal']), 'beli')
  assert.equal(nearestCommand('ssal', ['beli', 'ch', 'sal']), 'sal')
  assert.equal(nearestCommand('rek', ['rek', 'lap']), 'rek')
})

test('nearestCommand: input kosong / terlalu jauh → null', () => {
  assert.equal(nearestCommand('', ['beli']), null)
  assert.equal(nearestCommand('asdfghjkl', ['beli', 'ch']), null)
})

test('unknownCommandText: sebut saran spesifik bila dekat', () => {
  const t = unknownCommandText('', 'bel')
  assert.match(t, /beli/i)
  // Tanpa input / jauh → saran generik CH/FORMAT
  assert.match(unknownCommandText('', ''), /CH/)
})

test('listCommands: urut alfabetis', () => {
  const names = listCommands().map((c) => c.name)
  assert.ok(names.includes('beli'))
  assert.ok(names.includes('ch'))
  assert.deepEqual(names, [...names].sort())
})
