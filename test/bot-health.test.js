import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'bot-health-'))
const { openRegistry, closeRegistry, createSession, setSessionStatus } = await import('../src/registry.js')
const { botHealth } = await import('../src/webhook.js')

openRegistry(join(dir, '_registry.sqlite'))
const SID = 'owner'
createSession({ id: SID, label: 'Owner', adminNohp: '', status: 'off' })

// `ready` HARUS mencerminkan socket WA nyata (health.open), bukan proses hidup.
test('botHealth: socket open → ready true, wa online', () => {
  globalThis.__waRuntime = { health: new Map([[SID, { open: true, since: Date.now() }]]) }
  const h = botHealth()
  assert.equal(h.ready, true)
  assert.equal(h.pusat.wa, 'online')
  assert.equal(h.pusat.open, true)
})

test('botHealth: klien ada tapi socket belum open → ready false, wa offline', () => {
  globalThis.__waRuntime = { health: new Map([[SID, { open: false }]]), clients: new Map([[SID, {}]]) }
  const h = botHealth()
  assert.equal(h.ready, false)
  assert.equal(h.pusat.wa, 'offline')
})

test('botHealth: status pairing tanpa socket open → wa pairing, ready false', () => {
  globalThis.__waRuntime = { health: new Map() }
  setSessionStatus(SID, 'pairing')
  const h = botHealth()
  assert.equal(h.ready, false)
  assert.equal(h.pusat.wa, 'pairing')
  assert.equal(h.pusat.status, 'pairing')
})

test('botHealth: runtime tak ada (proses baru) → ready false, tidak melempar', () => {
  globalThis.__waRuntime = undefined
  setSessionStatus(SID, 'off')
  const h = botHealth()
  assert.equal(h.ready, false)
  assert.equal(h.pusat.wa, 'offline')
})

test('botHealth: pairing_hold → wa pairing', () => {
  globalThis.__waRuntime = { health: new Map() }
  setSessionStatus(SID, 'pairing_hold')
  assert.equal(botHealth().pusat.wa, 'pairing')
  closeRegistry()
})
