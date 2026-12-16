import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hashPin } from '../src/auth.js'

const dir = mkdtempSync(join(tmpdir(), 'icsuser-faseI-'))
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')
process.env.OWNERS = '08120001'

const { openDb } = await import('../src/db.js')
const { ensureBotSchema } = await import('../src/icsuser/ledger.js')
const { handlePusatCommand } = await import('../src/icsuser/commands.js')
const { openIcsDb } = await import('../src/icsuser/db.js')
const { encryptToken } = await import('../src/icsuser/tokenStore.js')
const { ics } = await import('../src/ics.js')

const db = openDb(join(dir, 'sessions', 'pusat.sqlite'))
ensureBotSchema(db)
const icsDb = openIcsDb(process.env.ICS_USERS_PATH)

icsDb.upsertUser({ icsUserId: 'UPI', nama: 'Upi', nohp: '08130001', pinHash: hashPin('1234'), tokenRef: encryptToken('tok') })

const iso = (d) => new Date(d).toISOString()

function run(ctx, cmd, args = []) {
  const sent = []
  const client = { message: { send: async (_j, t) => sent.push(t) } }
  return handlePusatCommand({
    client, event: { key: { remoteJid: 'x' } }, args, rawText: '', log: null,
    sessionId: 'owner', db, icsDb, cmd, pusatReply: (t) => t, ...ctx,
  }).then(() => sent.join('\n'))
}

const uplinkCtx = () => ({ pusatIdentity: { kind: 'uplink', user: icsDb.findByIcsUserId('UPI'), nohp: '08130001' }, icsUser: icsDb.findByIcsUserId('UPI') })

test('TIKET tampilkan metode (format tepat) + tiket pending', async () => {
  const prev = ics.bot.depositBankMethods
  ics.bot.depositBankMethods = async () => ({
    data: [
      { code: 'bca', bank_name: 'BCA', account_number: '0332604811', account_name: 'Sholichul Hadi', type: 'BANK' },
      { code: 'bri', bank_name: 'BRI', account_number: '603901017261535', account_name: 'Sholichul Hadi', type: 'BANK' },
      { code: 'seabank', bank_name: 'SEABANK', account_number: '901576680898', account_name: 'Sholichul Hadi', type: 'BANK' },
    ],
  })
  try {
    const t1 = await run(uplinkCtx(), 'tiket', [])
    assert.equal(
      t1,
      'Metode deposit\n' +
        '•  BCA 0332604811\n' +
        '•  BRI 603901017261535\n' +
        '•  SEABANK 901576680898\n' +
        'A/n Sholichul Hadi\n' +
        '\n' +
        'Buat tiket: TIKET.NOMINAL.BANK'
    )

    db.raw
      .prepare(
        `INSERT INTO deposit_ticket (refid, ics_user_id, agen_id, base_amount, transfer_amount, method, status, created_at, expires_at)
         VALUES ('BCA777', 'UPI', 0, 10000, 10355, 'bca', 'pending', ?, ?)`
      )
      .run(iso(Date.now()), iso(Date.now() + 3600_000))
    const t2 = await run(uplinkCtx(), 'tiket', [])
    assert.match(t2, /Deposit menunggu pembayaran:\n•  BCA777 10\.355/)
    assert.match(t2, /BATAL\.TIKET/)
    assert.match(t2, /Buat tiket: TIKET\.NOMINAL\.BANK/)
  } finally {
    ics.bot.depositBankMethods = prev
  }
})

test('FORMAT 2/3/1/4 memakai nama command baru', async () => {
  const f2 = await run(uplinkCtx(), 'format2')
  assert.match(f2, /• Metode Deposit : TIKET\n/)
  assert.match(f2, /• Buat Tiket : TIKET\.NOMINAL\.METODE/)
  assert.match(f2, /• Batalkan Deposit : BATAL\.TIKET/)

  const f3 = await run(uplinkCtx(), 'format3')
  assert.match(f3, /• Ubah Markup : MP\.KODEPRODUK\.MARKUP\.PIN/)
  assert.match(f3, /• Nonaktifkan : NA\.KODERESELLER\.PIN/)
  assert.match(f3, /• Reset PIN : GPN\.KODERESELLER\.PINBARU\.PIN/)

  const f1 = await run(uplinkCtx(), 'format1')
  assert.match(f1, /• Beli : KODE\.TUJUAN\.PIN/)
  assert.match(f1, /Laporan Hari Ini : LAP\n/)
  assert.match(f1, /Laporan Tanggal : LAP\.TGL\n/)
  assert.match(f1, /Laporan Tanggal Bulan Tahun : LAP\.TGL\.BULAN\.TAHUN/)
  assert.match(f1, /\(Bisa tanpa PIN, spasi, bolak-balik & multi nomor\)/)

  const f4 = await run(uplinkCtx(), 'format4')
  assert.match(f4, /TUKAR\.NOMINAL\.PIN/)
  assert.doesNotMatch(f4, /TARIK/)
})

test('TUKAR uplink tanpa nominal minta format TUKAR.NOMINAL.PIN', async () => {
  const t = await run(uplinkCtx(), 'tukar', [])
  assert.match(t, /Gunakan format: TUKAR\.NOMINAL\.PIN/)
})

test('TUKAR downline memindahkan komisi ke saldo', async () => {
  const m = db.createAgen({ nama: 'M', kota: '', nohp: '08130009', seniorId: null, markup: 0, pin: '1234' })
  db.setSaldoKomisi(m.id, 500, 2000)
  const t = await run(
    { pusatIdentity: { kind: 'downline', agen: db.findAgenById(m.id), nohp: '08130009' }, icsUser: null },
    'tukar',
    []
  )
  assert.match(t, /2\.000 telah ditambahkan ke saldo/)
})

test('CH: urut termurah + kode produk dalam kurung dibuang dari nama', async () => {
  icsDb.setBotKatalogSyncedAt(Date.now()) // pakai cache, jangan tarik ICS
  icsDb.upsertBotKatalog({ kode: 'B2', nama: 'Paket 2 (B2) XL', hargaModal: 2000, kategori: 'XLT', status: 'available', stok: 5 })
  icsDb.upsertBotKatalog({ kode: 'A1', nama: 'Paket 1 (A1) XL', hargaModal: 1000, kategori: 'XLT', status: 'available', stok: 5 })

  const t = await run(uplinkCtx(), 'ch', ['XLT'])
  const lines = t.split('\n')
  assert.match(lines[0], /^Harga:/)
  assert.match(lines[1], /^A1\.Paket 1 XL 1\.000$/)
  assert.match(lines[2], /^B2\.Paket 2 XL 2\.000$/)
})

test('LAP.TGL.BULAN.TAHUN membaca tanggal penuh', async () => {
  db.raw
    .prepare(
      `INSERT INTO order_queue (refid, ics_user_id, agen_id, produk_kode, tujuan, modal_bot, harga_akhir, markup_amount, chain_snapshot, komisi_snapshot, status, created_at, expires_at, settled_at)
       VALUES ('LAPD', 'UPI', 0, 'X', '0811', 5000, 6000, 1000, '[]', '[]', 'settled', ?, ?, ?)`
    )
    .run(iso(Date.UTC(2026, 11, 15)), iso(Date.UTC(2026, 11, 15)), iso(Date.UTC(2026, 11, 15)))
  const t = await run(uplinkCtx(), 'lap', ['15', '12', '2026'])
  assert.match(t, /15\/12/)
  assert.match(t, /Komisi: 1\.000/)
})
