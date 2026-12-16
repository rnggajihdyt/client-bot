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
const { recordProfit, profitTotal, profitAvailable } = await import('../src/icsuser/ledger.js')
const { requestWithdraw } = await import('../src/icsuser/withdraw.js')
const { handlePusatCommand } = await import('../src/icsuser/commands.js')

const db = openDb(join(dir, 'sessions', 'pusat.sqlite'))
const icsDb = openIcsDb(process.env.ICS_USERS_PATH)

db.setSetting('wd_min', 0)

test('TUKAR uplink menukar komisi jadi saldo ICS (instant settle)', async () => {
  const uid = 'TW1'
  recordProfit(db, { icsUserId: uid, amount: 5000 })
  const calls = []
  const r = await requestWithdraw(db, {
    icsUserId: uid, nominal: 3000,
    convert: async (p) => { calls.push(p) },
  })
  assert.ok(r.ok)
  assert.equal(r.net, 3000)
  assert.deepEqual(calls, [{ refid: r.idTarik, amount: 3000 }])
  assert.equal(profitTotal(db, uid), 2000) // profit langsung didebit
  assert.equal(profitAvailable(db, uid), 2000)
  const row = db.raw.prepare(`SELECT * FROM tarik_hold WHERE id_tarik = ?`).get(r.idTarik)
  assert.equal(row.status, 'settled')
  assert.equal(row.bank, 'SALDO-ICS')
})

test('TUKAR melebihi komisi tersedia ditolak', async () => {
  const uid = 'TW2'
  recordProfit(db, { icsUserId: uid, amount: 1000 })
  const r = await requestWithdraw(db, { icsUserId: uid, nominal: 9000, convert: async () => {} })
  assert.equal(r.ok, false)
  assert.match(r.error, /tersedia/)
})

test('di bawah minimum ditolak', async () => {
  const uid = 'TW3'
  recordProfit(db, { icsUserId: uid, amount: 5000 })
  db.setSetting('wd_min', 10000)
  const r = await requestWithdraw(db, { icsUserId: uid, nominal: 100, convert: async () => {} })
  db.setSetting('wd_min', 0)
  assert.equal(r.ok, false)
  assert.match(r.error, /Minimum/)
})

test('fee dipotong, saldo ICS masuk = net, profit turun penuh', async () => {
  const uid = 'TW4'
  recordProfit(db, { icsUserId: uid, amount: 10000 })
  db.setSetting('wd_fee', 2500)
  db.setSetting('wd_min', 1000)
  const calls = []
  const r = await requestWithdraw(db, {
    icsUserId: uid, nominal: 3000,
    convert: async (p) => { calls.push(p) },
  })
  assert.ok(r.ok)
  assert.equal(r.fee, 2500)
  assert.equal(r.net, 500)
  assert.equal(calls[0].amount, 500) // ICS hanya dikredit net
  assert.equal(profitTotal(db, uid), 7000) // 10000 - 3000
  db.setSetting('wd_fee', 0)
})

test('gagal kredit ICS: hold dilepas, profit utuh', async () => {
  const uid = 'TW5'
  recordProfit(db, { icsUserId: uid, amount: 5000 })
  const r = await requestWithdraw(db, {
    icsUserId: uid, nominal: 3000,
    convert: async () => { throw new Error('jaringan') },
  })
  assert.equal(r.ok, false)
  assert.match(r.error, /Gagal menukar/)
  assert.equal(profitTotal(db, uid), 5000)
  const rows = db.raw.prepare(`SELECT * FROM tarik_hold WHERE ics_user_id = ?`).all(uid)
  assert.equal(rows.length, 0) // baris hold dibuang, id/refid dipakai ulang
})

test('ulang TUKAR setelah gagal memakai refid sama (idempoten)', async () => {
  const uid = 'TW6'
  recordProfit(db, { icsUserId: uid, amount: 5000 })
  const seen = []
  let first = true
  const convert = async (p) => {
    seen.push(p.refid)
    if (first) { first = false; throw new Error('timeout') }
    return { success: true }
  }
  const bad = await requestWithdraw(db, { icsUserId: uid, nominal: 2000, convert })
  assert.equal(bad.ok, false)
  const good = await requestWithdraw(db, { icsUserId: uid, nominal: 2000, convert })
  assert.ok(good.ok)
  assert.deepEqual(seen, [good.idTarik, good.idTarik]) // refid sama → ICS tak kredit dua kali
  assert.equal(profitTotal(db, uid), 3000) // debit sekali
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
