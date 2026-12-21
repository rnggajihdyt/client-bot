import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'icsuser-faseG-'))
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')

const { openDb } = await import('../src/db.js')
const { ensureBotSchema } = await import('../src/icsuser/ledger.js')
const { confirmDeposit } = await import('../src/icsuser/deposit.js')
const { notifyDeposit } = await import('../src/webhook.js')
const { openIcsDb } = await import('../src/icsuser/db.js')

const db = openDb(join(dir, 'sessions', 'pusat.sqlite'))
ensureBotSchema(db)
const d1 = db.createAgen({ nama: 'D1', kota: '', nohp: '0811', seniorId: null, markup: 0, pin: '1234' })

function seedTicket(refid, transfer, agenId = d1.id) {
  db.raw
    .prepare(
      `INSERT INTO deposit_ticket (refid, ics_user_id, agen_id, base_amount, transfer_amount, method, status, created_at, expires_at)
       VALUES (?, 'U1', ?, ?, ?, 'bca', 'pending', ?, '')`
    )
    .run(refid, agenId, transfer, transfer, new Date().toISOString())
}

test('konfirmasi sukses kredit penuh + mutasi', () => {
  seedTicket('DEP-A', 10000)
  const r = confirmDeposit(db, { refid: 'DEP-A', amount: 10000, status: 'success' })
  assert.ok(r.ok)
  assert.equal(r.duplicate, false)
  assert.equal(db.findAgenById(d1.id).saldo, 10000)
})

test('konfirmasi idempoten: refid sama tidak dobel kredit', () => {
  seedTicket('DEP-B', 5000)
  const r1 = confirmDeposit(db, { refid: 'DEP-B', amount: 5000, status: 'success' })
  assert.equal(r1.ok, true)
  const r2 = confirmDeposit(db, { refid: 'DEP-B', amount: 5000, status: 'success' })
  assert.equal(r2.duplicate, true)
  assert.equal(db.findAgenById(d1.id).saldo, 15000) // 10000 + 5000
})

test('konfirmasi gagal tidak menambah saldo', () => {
  seedTicket('DEP-C', 7000)
  const before = db.findAgenById(d1.id).saldo
  const r = confirmDeposit(db, { refid: 'DEP-C', amount: 7000, status: 'failed' })
  assert.equal(r.ok, true)
  assert.equal(r.credit, 0)
  assert.equal(db.findAgenById(d1.id).saldo, before)
  const row = db.raw.prepare(`SELECT status FROM deposit_ticket WHERE refid = 'DEP-C'`).get()
  assert.equal(row.status, 'failed')
})

test('refid tak dikenal ditolak', () => {
  const r = confirmDeposit(db, { refid: 'NOPE', amount: 1, status: 'success' })
  assert.equal(r.ok, false)
})

test('deposit uplink (agen_id 0) tidak mengkredit saldo bot', () => {
  seedTicket('DEP-UP', 25000, 0)
  const before = db.findAgenById(d1.id).saldo
  const r = confirmDeposit(db, { refid: 'DEP-UP', amount: 25000, status: 'success' })
  assert.equal(r.ok, true)
  assert.equal(r.credit, 25000) // tercatat masuk (saldo ICS U), tapi...
  assert.equal(db.findAgenById(d1.id).saldo, before) // ...saldo bot downline tak berubah
})

test('listPendingDeposits: hanya pending yang belum kedaluwarsa, per pemilik (agen_id)', async () => {
  const { listPendingDeposits } = await import('../src/icsuser/deposit.js')
  seedTicket('DEP-P1', 11000, 0)
  db.raw.prepare(`UPDATE deposit_ticket SET expires_at = '' WHERE refid = 'DEP-P1'`).run()
  // tiket tanpa expires_at dianggap masih hidup
  let rows = listPendingDeposits(db, 0)
  assert.ok(rows.some((r) => r.refid === 'DEP-P1'))
  // pemilik lain (downline d1) tak melihatnya
  assert.equal(listPendingDeposits(db, d1.id).length, 0)
  // downline lain juga tak melihat tiket uplink
  seedTicket('DEP-P1B', 11500, d1.id)
  assert.equal(listPendingDeposits(db, 0).some((r) => r.refid === 'DEP-P1B'), false)

  // tiket kedaluwarsa diabaikan (expires_at sudah lewat)
  seedTicket('DEP-P2', 12000, 0)
  db.raw.prepare(`UPDATE deposit_ticket SET expires_at = ? WHERE refid = 'DEP-P2'`).run(
    new Date(Date.now() - 60_000).toISOString()
  )
  rows = listPendingDeposits(db, 0)
  assert.ok(rows.some((r) => r.refid === 'DEP-P1'))
  assert.ok(!rows.some((r) => r.refid === 'DEP-P2'))

  // tiket yang sudah success tak dihitung pending
  assert.ok(!rows.some((r) => r.refid === 'DEP-A'))
})

test('markDepositFailed menutup tiket pending', async () => {
  const { markDepositFailed } = await import('../src/icsuser/deposit.js')
  seedTicket('DEP-CANCEL', 13000, 0)
  markDepositFailed(db, 'DEP-CANCEL')
  const row = db.raw.prepare(`SELECT status FROM deposit_ticket WHERE refid = 'DEP-CANCEL'`).get()
  assert.equal(row.status, 'failed')
})

test('withDepositLock menserialkan guard+create per akun (race dua DEPO)', async () => {
  const { withDepositLock } = await import('../src/icsuser/deposit.js')
  // Simulasi dua request bersamaan untuk akun yang sama. Fungsi mengambil
  // giliran secara serial: yang kedua baru melihat tiket buatan yang pertama.
  const log = []
  const fakeCreate = async (tag) => {
    await new Promise((r) => setTimeout(r, 10))
    log.push(`create:${tag}`)
  }
  const fakeGuard = (tag) => {
    // guard melihat log sebagai pengganti tabel
    return withDepositLock('U-RACE', async () => {
      if (log.includes('create:A')) {
        log.push(`blocked:${tag}`)
        return
      }
      await fakeCreate(tag)
    })
  }
  await Promise.all([fakeGuard('A'), fakeGuard('B')])
  assert.deepEqual(log, ['create:A', 'blocked:B'])
})

test('notifyDeposit: uplink lihat mitra + layer (sukses & gagal)', async () => {
  const sent = []
  const clients = new Map()
  clients.set('owner', { message: { send: async (jid, text) => { sent.push({ jid, text }) } } })
  const prevRuntime = globalThis.__waRuntime
  globalThis.__waRuntime = { clients }
  try {
    // Uplink di ics_users.sqlite
    const icsDb = openIcsDb(process.env.ICS_USERS_PATH)
    icsDb.upsertUser({ icsUserId: 'U1', nama: 'Up', nohp: '0812', pinHash: '$2b$10$x', tokenRef: '' })

    // chain: root (seniorId null) -> A (seniorId root) -> B (seniorId A) → B layer 2
    const root = db.createAgen({ nama: 'Root', kota: '', nohp: '0801', seniorId: null, markup: 0, pin: '1234' })
    const A = db.createAgen({ nama: 'A', kota: '', nohp: '0802', seniorId: root.id, markup: 100, pin: '1234' })
    const B = db.createAgen({ nama: 'B', kota: '', nohp: '0803', seniorId: A.id, markup: 50, pin: '1234' })

    // tiket atas nama downline B
    const refid = 'DEP-L1'
    db.raw
      .prepare(
        `INSERT INTO deposit_ticket (refid, ics_user_id, agen_id, base_amount, transfer_amount, method, status, created_at, expires_at)
         VALUES (?, 'U1', ?, 1000, 1015, 'bca', 'failed', ?, '')`
      )
      .run(refid, B.id, new Date().toISOString())

    const rFail = confirmDeposit(db, { refid, amount: 1015, status: 'failed' })
    notifyDeposit({}, db, rFail)
    const upFail = sent.find((s) => s.jid.includes('62812')).text
    assert.match(upFail, /GAGAL/)
    assert.match(upFail, /RS0002/)
    assert.match(upFail, /B/)
    assert.match(upFail, /layer 2/)

    // sukses → sebut kode + nama + layer
    sent.length = 0
    const refid2 = 'DEP-L2'
    db.raw
      .prepare(
        `INSERT INTO deposit_ticket (refid, ics_user_id, agen_id, base_amount, transfer_amount, method, status, created_at, expires_at)
         VALUES (?, 'U1', ?, 1000, 1015, 'bca', 'pending', ?, '')`
      )
      .run(refid2, B.id, new Date().toISOString())
    const rOk = confirmDeposit(db, { refid: refid2, amount: 1015, status: 'success' })
    notifyDeposit({}, db, rOk)
    const upOk = sent.find((s) => s.jid.includes('62812')).text
    assert.match(upOk, /masuk/)
    assert.match(upOk, /RS0002/)
    assert.match(upOk, /layer 2/)
    // Notifikasi depositor sama persis dengan format TDEP kubu penyewa.
    const mitraOk = sent.find((s) => /^Saldo Anda ditambahkan/.test(s.text)).text
    assert.match(
      mitraOk,
      /^Saldo Anda ditambahkan Rp\. 1\.015 \(Tiket deposit bca\)\.\nTotal Saldo 0 \+ 1\.015 = 1\.015\.\n\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/
    )

    // Deposit uplink (agen_id 0): wajib gaya yang sama, bukan "(layer 0)".
    sent.length = 0
    const refid3 = 'DEP-UP-1'
    db.raw
      .prepare(
        `INSERT INTO deposit_ticket (refid, ics_user_id, agen_id, base_amount, transfer_amount, method, status, created_at, expires_at)
         VALUES (?, 'U1', 0, 1000, 1015, 'bca', 'pending', ?, '')`
      )
      .run(refid3, new Date().toISOString())
    const rUp = confirmDeposit(db, { refid: refid3, amount: 1015, status: 'success' })
    notifyDeposit({}, db, rUp)
    await new Promise((r) => setTimeout(r, 20))
    const upText = sent.find((s) => s.jid.includes('62812')).text
    assert.match(upText, /^Saldo Anda ditambahkan Rp\. 1\.015 \(Tiket deposit bca\)\./)
    assert.doesNotMatch(upText, /layer 0/)
    assert.match(upText, /\n\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/)
  } finally {
    globalThis.__waRuntime = prevRuntime
  }
})
