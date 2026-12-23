import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildMigrationPayload } from '../scripts/export-migrasi-pusat.mjs'

function seedDb(dir) {
  const sessionPath = join(dir, 'ICS.sqlite')
  const db = new DatabaseSync(sessionPath)
  db.exec(`
    CREATE TABLE agen (
      id INTEGER PRIMARY KEY, kode TEXT, nama TEXT, kota TEXT, nohp TEXT,
      senior_id INTEGER, markup INTEGER, saldo INTEGER, komisi INTEGER, pin_hash TEXT, aktif INTEGER
    );
    CREATE TABLE agen_nomor (id INTEGER PRIMARY KEY, agen_id INTEGER, nohp TEXT);
    CREATE TABLE agen_jaringan_markup (agen_id INTEGER, kode TEXT, markup INTEGER, updated_at TEXT);
    CREATE TABLE agen_markup_produk (agen_id INTEGER, kode TEXT, markup INTEGER, updated_at TEXT);
    CREATE TABLE uplink_root (ics_user_id TEXT, agen_id INTEGER, created_at TEXT);
  `)
  db.prepare('INSERT INTO agen (id,kode,nama,kota,nohp,senior_id,markup,saldo,komisi,aktif) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(1, 'ADM001', 'Ahyancell Store', '', '0136', null, 0, 0, 0, 1)
  db.prepare('INSERT INTO agen (id,kode,nama,kota,nohp,senior_id,markup,saldo,komisi,aktif) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(3, 'ADM003', 'pusatdataku', '', '0786', null, 0, 0, 0, 1)
  db.prepare('INSERT INTO agen (id,kode,nama,kota,nohp,senior_id,markup,saldo,komisi,aktif) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(2, 'RS0001', 'BERKAHKUOTA', 'WAJO', '087768736447', 1, 5000, 0, 0, 1)
  db.prepare('INSERT INTO agen_nomor (agen_id,nohp) VALUES (?,?)').run(2, '081211112222')
  db.prepare('INSERT INTO uplink_root (ics_user_id,agen_id,created_at) VALUES (?,?,?)').run('136', 1, '2026-12-16')
  db.prepare('INSERT INTO uplink_root (ics_user_id,agen_id,created_at) VALUES (?,?,?)').run('2', 3, '2026-12-21')
  db.prepare('INSERT INTO agen_jaringan_markup (agen_id,kode,markup) VALUES (?,?,?)').run(1, 'xla65', 9000)
  db.prepare('INSERT INTO agen_jaringan_markup (agen_id,kode,markup) VALUES (?,?,?)').run(3, 'XDA13', 5000)
  db.close()

  const icsPath = join(dir, 'ics_users.sqlite')
  const ics = new DatabaseSync(icsPath)
  ics.exec('CREATE TABLE ics_users (ics_user_id TEXT, nama TEXT, kode_reseller TEXT, wa_nohp TEXT, aktif INTEGER)')
  ics.prepare('INSERT INTO ics_users VALUES (?,?,?,?,?)').run('136', 'Ahyancell Store', 'RS00135', '085298329046', 1)
  ics.prepare('INSERT INTO ics_users VALUES (?,?,?,?,?)').run('2', 'Luna cell', 'RS00002', '085731409131', 1)
  ics.close()
  return { sessionPath, icsPath }
}

test('ekspor migrasi pusat menghasilkan akun, uplink, dan markup yang diharapkan', () => {
  const dir = mkdtempSync(join(tmpdir(), 'migrasi-export-'))
  try {
    const { sessionPath, icsPath } = seedDb(dir)
    const db = new DatabaseSync(sessionPath, { readOnly: true })
    let payload
    try {
      payload = buildMigrationPayload(db, {
        batchId: 'mig-test-001',
        icsUsersDb: icsPath,
      })
    } finally {
      db.close()
    }

    assert.equal(payload.batch_id, 'mig-test-001')
    assert.equal(payload.uplinks.length, 2)
    assert.deepEqual(payload.uplinks.map((row) => [row.legacy_code, row.ics_user_id]), [['ADM001', 136], ['ADM003', 2]])

    assert.equal(payload.accounts.length, 1)
    const account = payload.accounts[0]
    assert.equal(account.legacy_code, 'RS0001')
    assert.equal(account.legacy_parent_code, 'ADM001')
    assert.equal(account.sponsor_ics_user_id, 136)
    assert.equal(account.phone, '087768736447')
    assert.deepEqual(account.nomor_lain, ['081211112222'])
    assert.equal(account.status, 'active')
    assert.equal(account.pin_hash_legacy, null)
    assert.equal(Object.hasOwn(account, 'pin_hash'), false)

    assert.equal(payload.markups.length, 3)
    const edge = payload.markups.find((row) => row.scope === 'edge')
    assert.deepEqual(edge, {
      legacy_parent_code: 'ADM001',
      legacy_child_code: 'RS0001',
      sponsor_ics_user_id: 136,
      product_code: null,
      scope: 'edge',
      markup: 5000,
    })
    const bulk = payload.markups.filter((row) => row.scope === 'bulk')
    assert.deepEqual(bulk.map((row) => [row.sponsor_ics_user_id, row.product_code, row.markup]), [
      [136, 'XLA65', 9000],
      [2, 'XDA13', 5000],
    ])
    assert.ok(bulk.every((row) => row.legacy_child_code === undefined))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
