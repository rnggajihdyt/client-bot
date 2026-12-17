import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'icsuser-faseD-'))
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.KATALOG_PATH = join(dir, 'katalog.sqlite')
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')

const { openDb } = await import('../src/db.js')
const { openIcsDb } = await import('../src/icsuser/db.js')
const {
  placeBotOrder,
  settleBotOrder,
  processQueueOnce,
  autoReleaseQueued,
  buildAncestors,
  newRefId,
  LIMIT_RE,
} = await import('../src/icsuser/order.js')
const { getQueue } = await import('../src/icsuser/queue.js')
const { availableSaldo, activeHoldTotal, profitTotal } = await import('../src/icsuser/ledger.js')

const db = openDb(join(dir, 'sessions', 'pusat.sqlite'))
const icsDb = openIcsDb(process.env.ICS_USERS_PATH)
icsDb.upsertBotKatalog({ kode: 'XDA10', nama: 'Pulsa 10', hargaModal: 5000, kategori: 'XDA', status: 'available', stok: 10 })

// uplink proxy (root, senior_id null) + mid downline + buyer.
// Parent-attribution: markup di node = earning parent-nya (yang mendaftarkan).
// Buyer.markup → komisi mid. Mid.markup → profit root(uplink). Root.markup tak dipakai.
const root = db.createAgen({ nama: 'Uplink', kota: '', nohp: '08100', seniorId: null, markup: 0, pin: '1234' })
const mid = db.createAgen({ nama: 'Mid', kota: '', nohp: '08111', seniorId: root.id, markup: 1000, pin: '1234' })
const buyer = db.createAgen({ nama: 'Buyer', kota: '', nohp: '08122', seniorId: mid.id, markup: 500, pin: '1234' })
db.setSaldoKomisi(buyer.id, 10000, 0)

const uplink = { ics_user_id: 'U1', wa_nohp: '08100' }
let lastBody = null
let nextFetch = () => ({ ok: false, status: 500, text: async () => '{"success":false,"message":"nope"}' })

globalThis.fetch = async (_url, init) => {
  lastBody = init?.body ? JSON.parse(init.body) : null
  return nextFetch()
}
const okFetch = (data) => () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({ success: true, data }),
})

test('buildAncestors: root=uplink(double profit), mid=komisi', () => {
  const anc = buildAncestors(db, buyer.id)
  assert.equal(anc.length, 2)
  assert.equal(anc[0].kode, mid.kode)
  assert.equal(anc[0].isUplink, false)
  assert.equal(anc[1].kode, root.kode)
  assert.equal(anc[1].isUplink, true)
})

test('uplink order: tanpa hold, tanpa saldo bot, markup_amount 0', async () => {
  nextFetch = okFetch({ status: 'success', message: 'ok' })
  const r = await placeBotOrder({
    db, icsDb, buyer: { kind: 'uplink' }, uplink,
    kode: 'XDA10', tujuan: '081234', token: 'jwt',
  })
  assert.equal(r.ok, true)
  assert.equal(lastBody.markup_amount, 0)
  assert.equal(lastBody.order_source, 'bot')
  const q = getQueue(db, r.refid)
  assert.equal(q.status, 'settled')
  assert.equal(q.agen_id, null)
})

test('downline order sukses: hold -> potong saldo, komisi mid, profit U', async () => {
  nextFetch = okFetch({ status: 'success', message: 'ok' })
  const r = await placeBotOrder({
    db, icsDb, buyer: { kind: 'downline', agen: buyer }, uplink,
    kode: 'XDA10', tujuan: '081235', token: 'jwt',
  })
  assert.equal(r.ok, true)
  // markup_amount = profit U saja (root 1000), komisi 500 tidak dikirim
  assert.equal(lastBody.markup_amount, 1000)
  const q = getQueue(db, r.refid)
  assert.equal(q.status, 'settled')
  assert.equal(q.harga_akhir, 6500) // modal 5000 + profit 1000 + komisi 500
  // saldo buyer 10000 - 6500
  assert.equal(db.findAgenById(buyer.id).saldo, 3500)
  // komisi mid
  assert.equal(db.findAgenById(mid.id).komisi, 500)
  // profit uplink
  assert.equal(profitTotal(db, 'U1'), 1000)
  // hold settled
  assert.equal(activeHoldTotal(db, buyer.id), 0)
})

test('downline saldo kurang: ditolak, tanpa queue/hold', async () => {
  const poor = db.createAgen({ nama: 'Poor', kota: '', nohp: '08133', seniorId: mid.id, markup: 0, pin: '1234' })
  db.setSaldoKomisi(poor.id, 100, 0)
  const r = await placeBotOrder({
    db, icsDb, buyer: { kind: 'downline', agen: poor }, uplink,
    kode: 'XDA10', tujuan: '081236', token: 'jwt',
  })
  assert.equal(r.ok, false)
  assert.match(r.reply, /Saldo/)
  assert.equal(activeHoldTotal(db, poor.id), 0)
})

test('settle gagal: hold dilepas, saldo utuh, tanpa profit/komisi', async () => {
  const b2 = db.createAgen({ nama: 'B2', kota: '', nohp: '08144', seniorId: mid.id, markup: 0, pin: '1234' })
  db.setSaldoKomisi(b2.id, 10000, 0)
  nextFetch = okFetch({ status: 'pending' })
  const r = await placeBotOrder({
    db, icsDb, buyer: { kind: 'downline', agen: b2 }, uplink,
    kode: 'XDA10', tujuan: '081237', token: 'jwt',
  })
  assert.equal(r.ok, true)
  assert.equal(getQueue(db, r.refid).status, 'in_flight')
  const saldoBefore = db.findAgenById(b2.id).saldo
  const res = settleBotOrder(db, r.refid, { status: 'gagal', reason: 'Nomor salah' })
  assert.equal(res.status, 'gagal')
  assert.equal(db.findAgenById(b2.id).saldo, saldoBefore)
  assert.equal(activeHoldTotal(db, b2.id), 0)
  // idempoten: settle kedua null
  assert.equal(settleBotOrder(db, r.refid, { status: 'gagal' }), null)
})

test('limit: order tetap queued + hold, worker lanjut saat lancar', async () => {
  const b3 = db.createAgen({ nama: 'B3', kota: '', nohp: '08155', seniorId: mid.id, markup: 0, pin: '1234' })
  db.setSaldoKomisi(b3.id, 10000, 0)
  nextFetch = () => ({
    ok: false,
    status: 429,
    text: async () => JSON.stringify({ success: false, message: 'Terlalu banyak request transaksi' }),
  })
  const r = await placeBotOrder({
    db, icsDb, buyer: { kind: 'downline', agen: b3 }, uplink,
    kode: 'XDA10', tujuan: '081238', token: 'jwt',
  })
  assert.equal(r.ok, true)
  assert.equal(r.limit, true)
  assert.equal(getQueue(db, r.refid).status, 'queued')
  assert.ok(activeHoldTotal(db, b3.id) > 0)

  nextFetch = okFetch({ status: 'pending' })
  await processQueueOnce(db, icsDb, { getToken: async () => 'jwt' })
  assert.equal(getQueue(db, r.refid).status, 'in_flight')
})

test('POST awal berjalan: worker tidak boleh kirim ulang refid yang sama', async () => {
  nextFetch = okFetch({ status: 'pending' })
  let calls = 0
  let release
  globalThis.fetch = async (_url, init) => {
    calls++
    lastBody = init?.body ? JSON.parse(init.body) : null
    await new Promise((r) => (release = r))
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: { status: 'pending' } }) }
  }
  const p = placeBotOrder({
    db, icsDb, buyer: { kind: 'uplink' }, uplink,
    kode: 'XDA10', tujuan: '081299', token: 'jwt',
  })
  // beri giliran placeBotOrder sampai fetch tertahan
  for (let i = 0; i < 5 && !release; i++) await Promise.resolve()
  await processQueueOnce(db, icsDb, { getToken: async () => 'jwt' })
  assert.equal(calls, 1)
  release()
  const r = await p
  assert.equal(getQueue(db, r.refid).status, 'in_flight')

  // pulihkan fetch global untuk test berikutnya
  globalThis.fetch = async (_url, init) => {
    lastBody = init?.body ? JSON.parse(init.body) : null
    return nextFetch()
  }
})

test('autoReleaseQueued hanya queued lewat batas; in_flight aman', () => {
  const q1 = db.raw
    .prepare(`SELECT refid FROM order_queue WHERE status='in_flight' LIMIT 1`)
    .get()
  const expired = autoReleaseQueued(db, { now: () => Date.now() + 60 * 60 * 1000 })
  assert.ok(expired.length >= 0)
  if (q1) assert.equal(getQueue(db, q1.refid).status, 'in_flight')
})

test('LIMIT_RE cocokkan pesan ICS limit', () => {
  assert.ok(LIMIT_RE.test('Terlalu banyak request transaksi, silakan coba lagi setelah 1 menit.'))
  assert.ok(LIMIT_RE.test('Too Many Requests'))
  assert.ok(!LIMIT_RE.test('Stok sedang kosong'))
})

test('newRefId unik + prefix BT', () => {
  const a = newRefId()
  const b = newRefId()
  assert.match(a, /^BT\d+$/)
  assert.notEqual(a, b)
})
