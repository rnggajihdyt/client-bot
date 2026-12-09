import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'icsuser-faseE-'))
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')

const { openDb } = await import('../src/db.js')
const { openIcsDb } = await import('../src/icsuser/db.js')
const { ensureUplinkRoot, findUplinkIdByAgen } = await import('../src/icsuser/ledger.js')
const { buildAncestors } = await import('../src/icsuser/order.js')

const db = openDb(join(dir, 'sessions', 'pusat.sqlite'))
const icsDb = openIcsDb(process.env.ICS_USERS_PATH)

// phoneink user histor (via direct insert, session db is separate).
icsDb.upsertUser({
  icsUserId: 'U1',
  nama: 'Pak Usman',
  nohp: '0812345678',
  pinHash: '$2b$10$invalid', // not used in these tests
  tokenRef: '',
})

test('ensureUplinkRoot: root agen per uplink + mapping', () => {
  const r1 = ensureUplinkRoot(db, { icsUserId: 'U1', nama: 'Pak Usman' })
  assert.ok(r1.agenId)
  const r2 = ensureUplinkRoot(db, { icsUserId: 'U1', nama: 'Pak Usman' })
  assert.equal(r1.agenId, r2.agenId) // idempoten
  const root = db.findAgenById(r1.agenId)
  assert.equal(root.senior_id, null)
  assert.equal(root.kode.startsWith('ADM'), true)
  assert.equal(findUplinkIdByAgen(db, r1.agenId), 'U1')
})

test('buildAncestors parent-attribution: profit dari anak root, komisi dari anak', () => {
  const root = ensureUplinkRoot(db, { icsUserId: 'U1', nama: 'Pak Usman' })
  // D1 (anak root) markup 1000 → profit root. D2 (anak D1) markup 500 → komisi D1.
  const d1 = db.createAgen({ nama: 'D1', kota: '', nohp: '0811', seniorId: root.agenId, markup: 1000, pin: '1234' })
  const d2 = db.createAgen({ nama: 'D2', kota: '', nohp: '0812', seniorId: d1.id, markup: 500, pin: '1234' })

  const anc = buildAncestors(db, d2.id)
  // [D1 (komisi 500 from D2.markup), root (profit 1000 from D1.markup)]
  assert.equal(anc.length, 2)
  assert.equal(anc[0].kode, d1.kode)
  assert.equal(anc[0].isUplink, false)
  assert.equal(anc[0].markup, 500) // dari D2.markup
  assert.equal(anc[1].isUplink, true)
  assert.equal(anc[1].markup, 1000) // dari D1.markup
})

test('findUplinkIdByAgen walk dari agen turun ke root', () => {
  const root = ensureUplinkRoot(db, { icsUserId: 'U1', nama: 'Pak Usman' })
  const d1 = db.createAgen({ nama: 'D1b', kota: '', nohp: '08131', seniorId: root.agenId, markup: 0, pin: '1234' })
  const d2 = db.createAgen({ nama: 'D2b', kota: '', nohp: '08132', seniorId: d1.id, markup: 0, pin: '1234' })
  assert.equal(findUplinkIdByAgen(db, d2.id), 'U1')
  assert.equal(findUplinkIdByAgen(db, d1.id), 'U1')
})
