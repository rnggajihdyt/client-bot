import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'icsuser-faseH-'))
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')
process.env.OWNERS = '08120001'

const { openDb } = await import('../src/db.js')
const { ensureBotSchema } = await import('../src/icsuser/ledger.js')
const { rekapBot, teksLapics, lastMonthRange, parseRange } = await import('../src/icsuser/report.js')
const { handlePusatCommand } = await import('../src/icsuser/commands.js')
const { openIcsDb } = await import('../src/icsuser/db.js')

const db = openDb(join(dir, 'sessions', 'pusat.sqlite'))
ensureBotSchema(db)
const d1 = db.createAgen({ nama: 'D1', kota: '', nohp: '0811', seniorId: null, markup: 1000, pin: '1234' })

const iso = (d) => new Date(d).toISOString()
function seedOrder(refid, { ic = 'U1', agenId = null, harga = 6000, modal = 5000, markup = 1000, status = 'settled', created }) {
  db.raw
    .prepare(
      `INSERT INTO order_queue (refid, ics_user_id, agen_id, produk_kode, tujuan, modal_bot, harga_akhir, markup_amount, chain_snapshot, komisi_snapshot, status, created_at, expires_at, settled_at)
       VALUES (?, ?, ?, 'X', '0811', ?, ?, ?, '[]', '[]', ?, ?, ?, ?)`
    )
    .run(refid, ic, agenId, modal, harga, markup, status, iso(created), iso(created), status === 'settled' ? iso(created) : '')
}

test('rekapBot: agregasi per uplink + downline', () => {
  seedOrder('R1', { agenId: d1.id, created: Date.UTC(2026, 10, 5) })
  seedOrder('R2', { agenId: d1.id, created: Date.UTC(2026, 10, 6) })
  seedOrder('R3', { agenId: d1.id, status: 'failed', created: Date.UTC(2026, 10, 7) })
  const { from, to } = { from: '2026-11-01', to: '2026-12-01' }
  const r = rekapBot(db, { from, to })
  assert.equal(r.perUplink.length, 1)
  assert.equal(r.perUplink[0].trx, 3)
  assert.equal(r.perUplink[0].sukses, 2)
  assert.equal(r.perUplink[0].gagal, 1)
  assert.equal(r.perUplink[0].omzet, 18000)
  assert.equal(r.perUplink[0].markup, 3000)
  assert.equal(r.perDownline.length, 1)
  assert.equal(r.perDownline[0].trx, 3)
})

test('teksLapics: memuat baris akun + downline', () => {
  const t = teksLapics(db, { from: '2026-11-01', to: '2026-12-01', label: '2026-11' })
  assert.match(t, /LAPICS 2026-11/)
  assert.match(t, /Akun U1/)
  assert.match(t, /D1/)
})

test('parseRange: LAPICS pakai rentang sama LAP', () => {
  const r = parseRange('bulan')
  assert.ok(r.from && r.to)
})

test('lastMonthRange: bulan lalu', () => {
  const r = lastMonthRange(new Date(Date.UTC(2026, 11, 1))) // Des 2026
  assert.equal(r.from, '2026-11-01')
  assert.equal(r.to, '2026-12-01')
  assert.equal(r.label, '2026-11')
})

test('REK: komisi_masuk tidak sejajar di riwayat saldo, muncul saat TUKAR', async () => {
  // Downline dengan komisi masuk + satu debit beli.
  const mitra = db.createAgen({ nama: 'M', kota: '', nohp: '0899', seniorId: d1.id, markup: 0, pin: '1234' })
  db.addMutasi(mitra.id, 'debit', 500, 0, 'Beli X 0811')
  db.addMutasi(mitra.id, 'komisi_masuk', 200, 0, 'Komisi X dari 0811')
  // TUKAR memindahkan komisi ke saldo (dua baris: komisi_tukar + kredit).
  db.addMutasi(mitra.id, 'komisi_tukar', -200, 0, 'TUKAR komisi')
  db.addMutasi(mitra.id, 'kredit', 200, 200, 'TUKAR komisi ke saldo')

  const sent = []
  const client = { message: { send: async (_j, t) => sent.push(t) } }
  await handlePusatCommand({
    client, event: { key: { remoteJid: 'x' } }, args: [], rawText: '', log: null,
    sessionId: 'owner', db, icsDb: null, cmd: 'rek',
    pusatIdentity: { kind: 'downline', agen: db.findAgenById(mitra.id), nohp: '0899' },
    icsUser: null, pusatReply: (t) => t,
  })
  const text = sent.join('\n')
  // Baris komisi_masuk ("Komisi X dari ...") tidak boleh muncul.
  assert.doesNotMatch(text, /Komisi X dari/)
  // TUKAR tetap tampil sebagai kredit saldo.
  assert.match(text, /TUKAR komisi ke saldo/)
  assert.match(text, /Beli X 0811/)
})

test('REK uplink: menampilkan transaksi jaringan di bawahnya', async () => {
  const icsDb = openIcsDb(process.env.ICS_USERS_PATH)
  icsDb.upsertUser({ icsUserId: 'UP9', nama: 'Uplink9', nohp: '081234', pinHash: '$2b$10$x', tokenRef: '' })
  const now = Date.now()
  // d1 = root rantai; anaknya mitra A. Order milik uplink UP9.
  seedOrder('NET1', { ic: 'UP9', agenId: d1.id, harga: 1100, status: 'settled', created: now })
  seedOrder('NET2', { ic: 'UP9', agenId: d1.id, harga: 1100, status: 'failed', created: now })

  const sent = []
  const client = { message: { send: async (_j, t) => sent.push(t) } }
  await handlePusatCommand({
    client, event: { key: { remoteJid: 'x' } }, args: [], rawText: '', log: null,
    sessionId: 'owner', db, icsDb, cmd: 'rek',
    pusatIdentity: { kind: 'uplink', user: icsDb.findByIcsUserId('UP9'), nohp: '081234' },
    icsUser: icsDb.findByIcsUserId('UP9'), pusatReply: (t) => t,
  })
  const text = sent.join('\n')
  assert.match(text, /Beli X 0811/)
  assert.match(text, /Refund X 0811/)
})

test('REK uplink: deposit ikut tampil sebagai baris kredit', async () => {
  const icsDb = openIcsDb(process.env.ICS_USERS_PATH)
  icsDb.upsertUser({ icsUserId: 'UP-DEP', nama: 'UpDep', nohp: '081299', pinHash: '$2b$10$x', tokenRef: '' })
  const now = Date.now()
  // Deposit uplink (agen_id 0) tidak masuk order_queue/mutasi; disimpan di deposit_seen.
  db.raw
    .prepare(
      `INSERT INTO deposit_seen (refid, ics_user_id, agen_id, amount, status, handled_at)
       VALUES ('BCA123', 'UP-DEP', 0, 10355, 'success', ?)`
    )
    .run(iso(now))
  // Deposit gagal tidak boleh tampil (tidak mengubah saldo).
  db.raw
    .prepare(
      `INSERT INTO deposit_seen (refid, ics_user_id, agen_id, amount, status, handled_at)
       VALUES ('BCA999', 'UP-DEP', 0, 0, 'failed', ?)`
    )
    .run(iso(now))

  const sent = []
  const client = { message: { send: async (_j, t) => sent.push(t) } }
  await handlePusatCommand({
    client, event: { key: { remoteJid: 'x' } }, args: [], rawText: '', log: null,
    sessionId: 'owner', db, icsDb, cmd: 'rek',
    pusatIdentity: { kind: 'uplink', user: icsDb.findByIcsUserId('UP-DEP'), nohp: '081299' },
    icsUser: icsDb.findByIcsUserId('UP-DEP'), pusatReply: (t) => t,
  })
  const text = sent.join('\n')
  assert.match(text, /\+10\.355 Deposit BCA123 \(UP\)/)
  assert.doesNotMatch(text, /BCA999/)
})

test('LAP downline: daftar transaksi seperti LAP tenant', async () => {
  const now = Date.now()
  const { ensureUplinkRoot } = await import('../src/icsuser/ledger.js')
  const r = ensureUplinkRoot(db, { icsUserId: 'U-LAP', nama: 'UpLap' })
  const mid = db.createAgen({ nama: 'Mid2', kota: '', nohp: '0701', seniorId: r.agenId, markup: 500, pin: '1234' })
  seedOrder('LAP1', { ic: 'U-LAP', agenId: mid.id, harga: 6000, status: 'settled', created: now })
  seedOrder('LAP2', { ic: 'U-LAP', agenId: mid.id, harga: 6000, status: 'failed', created: now })
  // Komisi diterima mid (dr downline-nya) pada rentang.
  db.addMutasi(mid.id, 'komisi_masuk', 2000, 0, 'Komisi X dari 0702')

  const sent = []
  const client = { message: { send: async (_j, t) => sent.push(t) } }
  await handlePusatCommand({
    client, event: { key: { remoteJid: 'x' } }, args: [], rawText: '', log: null,
    sessionId: 'owner', db, icsDb: null, cmd: 'lap',
    pusatIdentity: { kind: 'downline', agen: db.findAgenById(mid.id), nohp: '0701' },
    icsUser: null, pusatReply: (t) => t,
  })
  const text = sent.join('\n')
  // Daftar per transaksi seperti LAP tenant: "X.0811 Rp.6.000 @... =Sukses (kode)".
  assert.match(text, /X\.0811 Rp\.6\.000 @\d{2}\/\d{2}/)
  assert.match(text, /=Sukses/)
  assert.match(text, /=Gagal/)
  // Downline dapat ringkasan seperti uplink (Trx/Omzet/Modal/Komisi diterima).
  assert.match(text, /Trx: 2/)
  assert.match(text, /Omzet: 12\.000/)
  // Modal = omzet − komisi diterima → 12000 − 2000 = 10000.
  assert.match(text, /Modal: 10\.000/)
  assert.match(text, /Komisi diterima: 2\.000/)
})
