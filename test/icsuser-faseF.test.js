import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'icsuser-faseF-'))
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')

const { openDb } = await import('../src/db.js')
const { openIcsDb } = await import('../src/icsuser/db.js')
const { recordProfit, profitTotal, profitAvailable, lastRekening } = await import('../src/icsuser/ledger.js')
const { wdSettings, requestWithdraw, settleWithdraw, rejectWithdraw, expireWithdraws } = await import(
  '../src/icsuser/withdraw.js'
)

const db = openDb(join(dir, 'sessions', 'pusat.sqlite'))
const icsDb = openIcsDb(process.env.ICS_USERS_PATH)

const U = 'UF1'
icsDb.upsertUser({ icsUserId: U, nama: 'Up', nohp: '08121111', pinHash: '$2b$10$x', tokenRef: '' })
db.setSetting('wd_min', 0)

test('saldo hold: TARIK men-hold profit, profitAvailable turun', () => {
  recordProfit(db, { icsUserId: U, amount: 5000 })
  assert.equal(profitTotal(db, U), 5000)
  assert.equal(profitAvailable(db, U), 5000)
  const r = requestWithdraw(db, { icsUserId: U, nominal: 3000, norek: '1234567890' })
  assert.ok(r.ok)
  assert.equal(r.net, 3000)
  assert.equal(profitAvailable(db, U), 2000) // 5000 - 3000 hold
  assert.equal(profitTotal(db, U), 5000) // belum turun sampai KTARIK
  assert.equal(lastRekening(db, U).norek, '1234567890')
})

test('TARIK melebihi profit tersedia ditolak', () => {
  const r = requestWithdraw(db, { icsUserId: U, nominal: 9000, norek: '1234567890' })
  assert.equal(r.ok, false)
  assert.match(r.error, /tersedia/)
})

test('di bawah minimum ditolak', () => {
  db.setSetting('wd_min', 10000)
  const r = requestWithdraw(db, { icsUserId: U, nominal: 100, norek: '1234567890' })
  db.setSetting('wd_min', 0)
  assert.equal(r.ok, false)
  assert.match(r.error, /Minimum/)
})

test('KTARIK: profit turun + hold lepas', () => {
  const r = requestWithdraw(db, { icsUserId: U, nominal: 1000, bank: 'BCA', norek: '999' })
  assert.ok(r.ok)
  const s = settleWithdraw(db, r.idTarik)
  assert.ok(s.ok)
  assert.equal(profitTotal(db, U), 4000) // 5000 - 1000
  // hold 3000 awal + hold 1000 baru; yg 1000 sudah settled, sisa pending 3000
  assert.equal(profitAvailable(db, U), 1000)
})

test('BTARIK: hold lepas tanpa turunkan profit', () => {
  const r = requestWithdraw(db, { icsUserId: U, nominal: 500, norek: '999' })
  assert.ok(r.ok)
  const before = profitTotal(db, U)
  const j = rejectWithdraw(db, r.idTarik)
  assert.ok(j.ok)
  assert.equal(profitTotal(db, U), before)
})

test('kedaluwarsa: hold lepas tanpa turunkan profit', () => {
  const r = requestWithdraw(db, { icsUserId: U, nominal: 200, norek: '999' })
  assert.ok(r.ok)
  const before = profitTotal(db, U)
  const future = Date.now() + wdSettings(db).expireMs + 1000
  const exp = expireWithdraws(db, { now: () => future })
  assert.ok(exp.length >= 1)
  assert.equal(profitTotal(db, U), before)
  // semua pending kedaluwarsa → hold lepas semua, tersedia = total = 4000
  assert.equal(profitAvailable(db, U), 4000)
})

test('fee dipotong, net = nominal - fee', () => {
  db.setSetting('wd_fee', 2500)
  db.setSetting('wd_min', 1000)
  const r = requestWithdraw(db, { icsUserId: U, nominal: 3000, norek: '999' })
  assert.ok(r.ok)
  assert.equal(r.fee, 2500)
  assert.equal(r.net, 500)
  db.setSetting('wd_fee', 0)
})
