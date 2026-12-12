import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hashPin } from '../src/auth.js'

const dir = mkdtempSync(join(tmpdir(), 'icsuser-faseF-'))
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')

const { openDb } = await import('../src/db.js')
const { openIcsDb } = await import('../src/icsuser/db.js')
const { recordProfit, profitTotal, profitAvailable, lastRekening } = await import('../src/icsuser/ledger.js')
const { wdSettings, requestWithdraw, settleWithdraw, rejectWithdraw, expireWithdraws } = await import(
  '../src/icsuser/withdraw.js'
)
const { handlePusatCommand } = await import('../src/icsuser/commands.js')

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

test('whitelist bank: kosong = bebas, terisi = hanya bank terdaftar (case-insensitive)', () => {
  recordProfit(db, { icsUserId: U, amount: 10_000 }) // sediakan profit untuk tes ini
  db.setSetting('wd_min', 0)
  db.setSetting('wd_banks', '')
  assert.deepEqual(wdSettings(db).banks, [])
  // bebas: bank apa pun diterima, termasuk kosong
  assert.ok(requestWithdraw(db, { icsUserId: U, nominal: 200, bank: 'GOPAY', norek: '999' }).ok)

  db.setSetting('wd_banks', 'BCA,BNI')
  assert.deepEqual(wdSettings(db).banks, ['BCA', 'BNI'])
  // bank diizinkan (huruf kecil dinormalkan)
  assert.ok(requestWithdraw(db, { icsUserId: U, nominal: 200, bank: 'bca', norek: '999' }).ok)
  // bank tak terdaftar ditolak
  const bad = requestWithdraw(db, { icsUserId: U, nominal: 200, bank: 'DANA', norek: '999' })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /tidak diizinkan/)
  // bank kosong ditolak saat whitelist aktif
  const empty = requestWithdraw(db, { icsUserId: U, nominal: 200, norek: '999' })
  assert.equal(empty.ok, false)
  assert.match(empty.error, /wajib/i)
  db.setSetting('wd_banks', '')
})

test('DAFTAR: balasan sebut kode induk (uplink & downline)', async () => {
  const U2 = 'UF2'
  icsDb.upsertUser({ icsUserId: U2, nama: 'Up2', nohp: '08159999', pinHash: hashPin('1234'), tokenRef: '' })
  const uplink = icsDb.findByIcsUserId(U2)
  const sent = []
  const client = { message: { send: async (_j, t) => { sent.push(t) } } }
  const ev = { key: { remoteJid: 'x' } }
  const base = { client, event: ev, rawText: '', log: null, sessionId: 'owner', db, icsDb, pusatReply: (t) => t }

  // uplink daftarkan A
  await handlePusatCommand({
    ...base, cmd: 'daftar', args: ['Ana', 'K', '08251111', '1000', '1234'],
    pusatIdentity: { kind: 'uplink', user: uplink, nohp: '08159999' }, icsUser: uplink,
  })
  const A = db.findAgenByNohp('08251111')
  assert.ok(A)
  assert.match(sent.find((s) => s.includes('Mitra baru')), /induk ADM001/)

  // downline A daftarkan B → senior harus A, induk disebut
  sent.length = 0
  await handlePusatCommand({
    ...base, cmd: 'daftar', args: ['Budi', 'K', '08252222', '200', '1234'],
    pusatIdentity: { kind: 'downline', agen: A, nohp: '08251111' }, icsUser: null,
  })
  const B = db.findAgenByNohp('08252222')
  assert.ok(B)
  assert.equal(B.senior_id, A.id)
  assert.match(sent.find((s) => s.includes('Mitra baru')), /induk RS0001/)
})
