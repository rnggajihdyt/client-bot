import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hashPin, verifyPin } from '../src/auth.js'

const dir = mkdtempSync(join(tmpdir(), 'icsuser-prd-'))
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')
process.env.OWNERS = '08120001,08120002'

const { openDb } = await import('../src/db.js')
const { ensureBotSchema } = await import('../src/icsuser/ledger.js')
const { handlePusatCommand } = await import('../src/icsuser/commands.js')
const { openIcsDb } = await import('../src/icsuser/db.js')
const { encryptToken } = await import('../src/icsuser/tokenStore.js')
const { ics } = await import('../src/ics.js')
const { parsePpob } = await import('../src/parse.js')

const db = openDb(join(dir, 'sessions', 'pusat.sqlite'))
ensureBotSchema(db)
const icsDb = openIcsDb(process.env.ICS_USERS_PATH)
icsDb.upsertUser({
  icsUserId: 'UPI',
  nama: 'Uplink',
  nohp: '08130001',
  pinHash: hashPin('1234'),
  tokenRef: encryptToken('tok'),
})
icsDb.setBotKatalogSyncedAt(Date.now())
icsDb.upsertBotKatalog({ kode: 'PULSA10', nama: 'Pulsa 10', hargaModal: 9500, kategori: 'PULSA', status: 'available', stok: 10 })

const iso = (d) => new Date(d).toISOString()
const user = () => icsDb.findByIcsUserId('UPI')
const uplinkCtx = () => ({ pusatIdentity: { kind: 'uplink', user: user(), nohp: '08130001' }, icsUser: user() })
const downlineCtx = (agen) => ({ pusatIdentity: { kind: 'downline', agen: db.findAgenById(agen.id), nohp: agen.nohp }, icsUser: null })

async function run(ctx, cmd, args = [], extra = {}) {
  const sent = []
  const client = { message: { send: async (jid, t) => sent.push({ jid, text: t }) } }
  await handlePusatCommand({
    client,
    event: { key: { remoteJid: 'x' } },
    args,
    rawText: '',
    log: null,
    sessionId: 'owner',
    db,
    icsDb,
    cmd,
    pusatReply: (t) => t,
    owners: ['08120001', '08120002'],
    ...ctx,
    ...extra,
  })
  return { text: sent.map((s) => s.text).join('\n'), sent }
}

const wibDate = (isoStr) => {
  const d = new Date(new Date(isoStr).getTime() + 7 * 60 * 60 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`
}

test('pusat: REG/DAFTAR, MP, SD, CEKMARKUP, CMP, fallback markup, data kosong', async () => {
  const reg = await run(uplinkCtx(), 'reg', ['Budi Santoso', 'Bandung', '08135001', '500', '1234'])
  assert.match(reg.text, /Mitra baru: Budi Santoso \(RS0001\) 08135001 berhasil ditambahkan sebagai downline Anda \(induk ADM001\)/)
  assert.match(reg.sent.find((s) => s.jid === '628135001@s.whatsapp.net').text, /PIN: 1234, Saldo sekarang 0/)
  assert.equal(db.findAgenByNohp('08135001').markup, 500)
  assert.equal(await run(uplinkCtx(), 'daftar', ['X', 'Y', '08135001', '1234']).then((r) => r.text), 'Nomor sudah terdaftar')

  assert.match((await run(uplinkCtx(), 'mp', ['RS0001', 'PULSA10=1200', '1234'])).text, /1\.200/)
  const sd = await run(uplinkCtx(), 'sd', ['RS0001'])
  assert.equal(sd.text, 'Downline Anda Budi Santoso, ID RS0001, Upline ADM001, Saldo 0')
  assert.doesNotMatch(sd.text, /Level/)
  const cm = await run(uplinkCtx(), 'cekmarkup', ['RS0001', '1234'])
  assert.match(cm.text, /Markup Umum: 500/)
  assert.doesNotMatch(cm.text, /Level/)

  const cmp = await run(uplinkCtx(), 'cmp', ['RS0001', 'PULSA10', '1234'])
  assert.match(cmp.text, /Markup: 1\.200/)
  assert.match(cmp.text, /Sumber: MP/)
  assert.match(cmp.text, /Harga Upline: 9\.500/)
  assert.match(cmp.text, /Harga Downline: 10\.700/)
  const all = await run(uplinkCtx(), 'cmp', ['RS0001', '1234'])
  assert.match(all.text, /^Semua Markup\nRS0001 Budi Santoso\nPULSA10: 1\.200$/m)

  await run(uplinkCtx(), 'mp2', ['PULSA10=400', '1234'])
  await run(uplinkCtx(), 'delmp', ['RS0001', 'PULSA10', '1234'])
  const fb = await run(uplinkCtx(), 'cmp', ['RS0001', 'PULSA10', '1234'])
  assert.match(fb.text, /Markup: 400/)
  assert.match(fb.text, /Sumber: MP2/)
  assert.match(fb.text, /Harga Downline: 9\.900/)

  assert.match((await run(uplinkCtx(), 'reg', ['Anak', 'Jakarta', '08135002', '300', '1234'])).text, /RS0002/)
  const kosong = await run(uplinkCtx(), 'cmp', ['RS0002', '1234'])
  assert.equal(kosong.text, 'Tidak ada data. Saldo 0.')
})

test('pusat: TOPUP owner tanpa PIN, non-owner ditolak, KSAL tidak ada, mutasi tercatat REK2', async () => {
  const target = db.findAgenByNohp('08135001')
  const before = target.saldo
  assert.equal((await run(downlineCtx(target), 'topup', ['RS0001', '5000'])).text, 'Khusus owner')
  assert.equal((await run({ pusatIdentity: { kind: 'foreign' } }, 'ksal', ['RS0001', '5000'], { isSuper: true })).text, '')
  const r = await run({ pusatIdentity: { kind: 'foreign' } }, 'topup', ['RS0001', '5000'], { isSuper: true })
  assert.match(r.text, /Saldo Budi Santoso \(RS0001\) ditambah 5\.000/)
  assert.equal(db.findAgenByNohp('08135001').saldo, before + 5000)
  assert.match(r.sent.find((s) => s.jid === '628135001@s.whatsapp.net').text, /Saldo Anda telah ditambah 5\.000/)
  assert.equal((await run({ pusatIdentity: { kind: 'foreign' } }, 'topup', ['RS9999', '5000'], { isSuper: true })).text, 'Agen tidak ditemukan dalam sesi ini')
  const rek2 = await run(downlineCtx(target), 'rek2')
  assert.match(rek2.text, /TOPUP RS0001 oleh OWNER \+5\.000 saldo 5\.000/)
})

test('pusat: transfer downline, uplink ditolak, batal transfer, saldo tidak cukup', async () => {
  assert.match((await run(uplinkCtx(), 'add', ['RS0001', '1000', '1234'])).text, /Uplink tidak memiliki saldo bot/)
  assert.match((await run(uplinkCtx(), 'trans', ['RS0001', '1000', 'x', '1234'])).text, /Uplink tidak memiliki saldo bot/)
  assert.match((await run(uplinkCtx(), 'bataltrans', ['RS0001', '1000', '1234'])).text, /Uplink tidak memiliki saldo bot/)

  const a = db.findAgenByNohp('08135001')
  db.setSaldoKomisi(a.id, 5000, a.komisi)
  const tgt = db.createAgen({ nama: 'Transfer', kota: '', nohp: '08135005', seniorId: a.id, markup: 0, pin: '1234' })
  const tk = tgt.kode
  assert.equal((await run(downlineCtx(a), 'add', [tk, '1000', '9999'])).text, 'PIN salah')
  assert.equal((await run(downlineCtx(a), 'add', [tk, '0', '1234'])).text, 'Nominal harus bilangan bulat > 0')
  const add = await run(downlineCtx(a), 'add', [tk, '1.000', '1234'])
  assert.match(add.text, new RegExp(`Transfer 1\\.000 ke ${tk} berhasil\\. Saldo Anda: 4\\.000`))
  assert.match(add.sent.find((s) => s.jid === '628135005@s.whatsapp.net').text, /Saldo Anda bertambah 1\.000 dari RS0001/)
  const tr = await run(downlineCtx(a), 'trans', [tk, '500', 'modal usaha', '1234'])
  assert.match(tr.text, new RegExp(`Transfer 500 ke ${tk} berhasil`))
  assert.match(tr.sent.find((s) => s.jid === '628135005@s.whatsapp.net').text, /\(modal usaha\)/)
  const rek2 = await run(downlineCtx(tgt), 'rek2')
  assert.match(rek2.text, /Transfer dari RS0001 \(modal usaha\) \+500 saldo 1\.500/)

  const batal = await run(downlineCtx(a), 'bataltrans', [tk, '500', '1234'])
  assert.match(batal.text, new RegExp(`Transfer 500 ke ${tk} dibatalkan\\. Saldo Anda: 4\\.000`))
  assert.equal((await run(downlineCtx(a), 'bataltrans', [tk, '500', '1234'])).text, 'Transfer tidak ditemukan')

  db.setSaldoKomisi(tgt.id, 0, db.findAgenById(tgt.id).komisi)
  assert.match((await run(downlineCtx(a), 'bataltrans', [tk, '1000', '1234'])).text, new RegExp(`Saldo ${tk} tidak cukup`))
  assert.equal(db.findAgenById(a.id).saldo, 4000)
})

test('pusat: A/NA/RPIN/HAPUS, AWA/HWA/LIST, K ke semua owner, tanpa teks ICS', async () => {
  assert.equal((await run(uplinkCtx(), 'a', ['RS0002', '9999'])).text, 'PIN salah')
  assert.match((await run(uplinkCtx(), 'na', ['RS0002', '1234'])).text, /RS0002 dinonaktifkan/)
  assert.match((await run(uplinkCtx(), 'a', ['RS0002', '1234'])).text, /RS0002 diaktifkan/)
  assert.match((await run(uplinkCtx(), 'rpin', ['RS0002', '1234'])).text, /PIN RS0002 direset menjadi 1234/)
  assert.ok((await run(uplinkCtx(), 'rpin', ['RS0002', '1234'])).sent.some((s) => s.jid === '628135002@s.whatsapp.net' && /direset menjadi 1234/.test(s.text)))
  assert.match((await run(uplinkCtx(), 'hapus', ['RS0002', '1234'])).text, /RS0002 dihapus/)

  assert.match((await run(uplinkCtx(), 'awa', ['08135009', '1234'])).text, /Nomor 08135009 ditambahkan/)
  assert.match((await run(uplinkCtx(), 'list')).text, /^LIST ADM001-Uplink:\n08130001\n08135009$/m)
  assert.match((await run(uplinkCtx(), 'hwa', ['08135009', '1234'])).text, /Nomor 08135009 dihapus/)
  assert.equal((await run(uplinkCtx(), 'hwa', ['08135009', '1234'])).text, 'Nomor paralel tidak ditemukan')

  const parsed = parsePpob('K.halo. apa kabar 10.000')
  const k = await run(uplinkCtx(), 'k', parsed.args)
  assert.match(k.text, /Pesan Anda telah kami teruskan ke owner/)
  assert.match(k.text, /Pesan: "halo\. apa kabar 10\.000"/)
  assert.equal(k.sent.length, 3)
  assert.ok(k.sent.some((s) => s.jid === '628120001@s.whatsapp.net' && /Pesan Mitra/.test(s.text)))
  assert.ok(k.sent.some((s) => s.jid === '628120002@s.whatsapp.net' && /Pesan Mitra/.test(s.text)))
  for (const s of k.sent) assert.doesNotMatch(s.text, /ICS/)

  const un = await run(uplinkCtx(), 'un', ['Uplink Baru', '1234'])
  assert.match(un.text, /Nama diubah menjadi "Uplink Baru"/)
  assert.equal(icsDb.findByIcsUserId('UPI').nama, 'Uplink Baru')
  assert.match((await run(uplinkCtx(), 'gp', ['9999', '5678'])).text, /PIN salah/)
  assert.match((await run(uplinkCtx(), 'gp', ['1234', '5678'])).text, /PIN berhasil diganti/)
  assert.ok(verifyPin('5678', user().pin_hash))
})

test('pusat: LAP, LAP.tgl invalid/valid, REK.tgl, REK2', async () => {
  const child = db.createAgen({ nama: 'Laporan', kota: '', nohp: '08135003', seniorId: db.findAgenByNohp('08135001').id, markup: 0, pin: '1234' })
  db.raw
    .prepare(
      `INSERT INTO order_queue (refid, ics_user_id, agen_id, produk_kode, tujuan, modal_bot, harga_akhir, markup_amount, chain_snapshot, komisi_snapshot, status, created_at, expires_at, settled_at)
       VALUES ('PRD1', 'UPI', ?, 'X', '0811', 5000, 6000, 1000, '[]', '[]', 'settled', ?, ?, ?)`
    )
    .run(child.id, iso(Date.UTC(2026, 11, 15)), iso(Date.UTC(2026, 11, 15)), iso(Date.UTC(2026, 11, 15)))
  db.addMutasi(child.id, 'debit', 500, 0, 'Beli X 0811')
  db.addMutasi(child.id, 'tiket_deposit', 2000, 2000, 'Tiket deposit BCA (REF1)')
  db.addMutasi(child.id, 'topup_manual', 1000, 3000, 'TOPUP RS0003 oleh OWNER')
  db.raw
    .prepare(`UPDATE mutasi SET created_at = ? WHERE agen_id = ?`)
    .run(iso(Date.UTC(2026, 11, 15, 2)), child.id)

  const ctx = downlineCtx(child)
  assert.match((await run(ctx, 'lap', ['31-02-2026'])).text, /^Tanggal tidak valid\. Gunakan format DD, DD-MM-YYYY, atau DD\/MM\/YYYY/)
  assert.match((await run(ctx, 'lap', ['99'])).text, /^Tanggal tidak valid/)
  const lap = await run(ctx, 'lap', ['15-12-2026'])
  assert.match(lap.text, /^Tgl\. 15\/12\/26\nX\.0811 Rp6\.000 @15\/12 07:00:00 =Sukses$/m)
  assert.doesNotMatch(lap.text, /Omzet:|Modal:|Komisi/)
  const lapNow = await run(ctx, 'lap', ['15'])
  assert.match(lapNow.text, /^Tgl\. 15\/12\/26\n/)
  assert.match((await run(ctx, 'lap', ['15/12/2026'])).text, /^Tgl\. 15\/12\/26\n/)

  const rek = await run(ctx, 'rek', ['15-12-2026'])
  assert.match(rek.text, /Beli X 0811 -500 saldo 0/)
  assert.match(rek.text, /Tiket deposit BCA \(REF1\) \+2\.000 saldo 2\.000/)
  assert.match(rek.text, /TOPUP RS0003 oleh OWNER \+1\.000 saldo 3\.000/)
  assert.match(rek.text, /Saldo akhir 0/)
  const rekToday = await run(ctx, 'rek', [wibDate(new Date())])
  assert.doesNotMatch(rekToday.text, /Beli X 0811/)
  const rek2 = await run(ctx, 'rek2')
  assert.doesNotMatch(rek2.text, /Beli X 0811/)
  assert.match(rek2.text, /Tiket deposit BCA \(REF1\)/)
  assert.match(rek2.text, /TOPUP RS0003 oleh OWNER/)
  assert.match((await run(ctx, 'rek', ['31-02-2026'])).text, /^Tanggal tidak valid/)

  // Uplink pusat: REK format lama + REK2 hanya deposit/transfer.
  db.raw
    .prepare(
      `INSERT INTO deposit_seen (refid, ics_user_id, agen_id, amount, status, handled_at)
       VALUES ('BCA777', 'UPI', ?, 10000, 'success', ?)`
    )
    .run(child.id, iso(Date.UTC(2026, 11, 15, 1)))
  const upRek = await run(uplinkCtx(), 'rek', ['15-12-2026'])
  assert.match(upRek.text, /Beli X 0811/)
  assert.match(upRek.text, new RegExp(`Deposit BCA777 \\(${child.kode}\\)`))
  const upRek2 = await run(uplinkCtx(), 'rek2')
  assert.doesNotMatch(upRek2.text, /Beli X 0811/)
  assert.match(upRek2.text, /Deposit BCA777/)
})

test('pusat: TUKAR sebagian dan semua, gagal tidak mengurangi komisi', async () => {
  const m = db.createAgen({ nama: 'Tukar', kota: '', nohp: '08135004', seniorId: null, markup: 0, pin: '1234' })
  db.setSaldoKomisi(m.id, 0, 5000)
  const ctx = downlineCtx(m)
  assert.equal((await run(ctx, 'tukar', ['1000', '9999'])).text, 'PIN salah')
  assert.equal((await run(ctx, 'tukar', ['9000', '1234'])).text, 'Komisi Anda hanya 5.000')
  assert.equal(db.findAgenById(m.id).komisi, 5000)
  assert.match((await run(ctx, 'tukar', ['2.000', '1234'])).text, /Sejumlah 2\.000 telah ditambahkan ke saldo Anda/)
  assert.equal(db.findAgenById(m.id).saldo, 2000)
  assert.equal(db.findAgenById(m.id).komisi, 3000)
  assert.match((await run(ctx, 'tukar')).text, /Sejumlah 3\.000 telah ditambahkan/)
  assert.equal(db.findAgenById(m.id).komisi, 0)
  assert.equal(db.findAgenById(m.id).saldo, 5000)
})

test('pusat: deposit TIKET bank, status, batal, tolak QRIS, balasan tanpa teks ICS', async () => {
  const prevMethods = ics.bot.depositBankMethods
  const prevCreate = ics.bot.createDeposit
  const prevCancel = ics.bot.cancelBankDeposit
  ics.bot.depositBankMethods = async () => ({
    data: [
      { code: 'bca', bank_name: 'BCA', account_number: '123456', account_name: 'PT Contoh', type: 'BANK', min_amount: 10000, max_amount: 0 },
      { code: 'qris', bank_name: 'QRIS', account_number: '', account_name: 'PT Contoh', type: 'QRIS' },
    ],
  })
  ics.bot.createDeposit = async (_base, _token, payload) => ({
    data: {
      ref_id_custom: payload.ref_id_custom,
      amount: 10050,
      base_amount: 10000,
      bank_code: 'bca',
      bank_name: 'BCA',
      account_no: '123456',
      account_name: 'PT Contoh',
      expires_at: iso(Date.now() + 3600_000),
    },
  })
  ics.bot.cancelBankDeposit = async () => ({ ok: true })
  try {
    const list = await run(uplinkCtx(), 'tiket')
    assert.match(list.text, /Metode deposit/)
    assert.match(list.text, /•  BCA 123456/)
    assert.doesNotMatch(list.text, /QRIS/)
    assert.match(list.text, /Buat tiket: TIKET\.<jmlh>\.<bank>/)

    assert.match((await run(uplinkCtx(), 'tiket', ['10000', 'qris'])).text, /Metode QRIS sudah tidak tersedia/)
    assert.match((await run(uplinkCtx(), 'tiket', ['10000'])).text, /Gunakan format: TIKET\.<jmlh>\.<bank>/)
    assert.match((await run(uplinkCtx(), 'tiket', ['100', '00', 'bca'])).text, /Format nominal salah/)
    assert.match((await run(uplinkCtx(), 'tiket', ['5000', 'bca'])).text, /Nominal minimal deposit bca Rp10\.000/)

    const t = await run(uplinkCtx(), 'tiket', ['10000', 'bca'])
    assert.match(t.text, /^Tiket dibuat pada Tanggal \d\d\/\d\d \d\d:\d\d:\d\d WIB\nSilahkan Transfer Rp\. 10\.050\nBCA 123456\nA\.N PT Contoh\n\nSaldo bertambah otomatis setelah pembayaran terkonfirmasi\.\nBerlaku s\/d \d\d\/\d\d \d\d:\d\d:\d\d WIB$/)
    assert.doesNotMatch(t.text, /ICS/)
    const row = db.raw.prepare(`SELECT * FROM deposit_ticket WHERE agen_id = 0`).get()
    assert.ok(row?.refid)
    const status = await run(uplinkCtx(), 'tiket', [row.refid])
    assert.match(status.text, new RegExp(`^Tiket ${row.refid}\\nStatus: pending\\nNominal: 10\\.000 \\+ kode 50 = 10\\.050`))
    assert.match((await run(uplinkCtx(), 'tiket', ['99900', 'bca'])).text, /Masih ada deposit menunggu pembayaran/)

    const batal = await run(uplinkCtx(), 'batal', ['tiket'])
    assert.match(batal.text, new RegExp(`Tiket deposit ${row.refid} dibatalkan\\.`))
    assert.equal(db.raw.prepare(`SELECT status FROM deposit_ticket WHERE refid = ?`).get(row.refid).status, 'failed')
    assert.match((await run(uplinkCtx(), 'tiket', [row.refid])).text, /Status: failed/)
    assert.equal((await run(uplinkCtx(), 'batal', ['tiket'])).text, 'Tidak ada deposit menunggu pembayaran.')
  } finally {
    ics.bot.depositBankMethods = prevMethods
    ics.bot.createDeposit = prevCreate
    ics.bot.cancelBankDeposit = prevCancel
  }
})
