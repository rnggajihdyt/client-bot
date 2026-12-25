import { test, after } from 'node:test'
import assert from 'node:assert'
import { verifyPin } from '../src/auth.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'ppob-int-'))
process.env.OWNERS = '628111'
process.env.COMMAND_PREFIX = ''
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.KATALOG_PATH = join(dir, 'katalog.sqlite')
process.env.STORE_PATH = join(dir, 'state.sqlite')
// Order memakai TTL 3600 di produksi, tapi test perlu melihat seed baru segera.
process.env.PRODUCT_CACHE_TTL_SEC = '3600'

const { openDb, openKatalogDb } = await import('../src/db.js')
const { ensureFreshCatalog, resetCatalogCache } = await import('../src/catalog.js')
const { config } = await import('../src/config.js')
const { openRegistry } = await import('../src/registry.js')
const { attachHandlers } = await import('../src/handler.js')
await import('../src/commands/demo.js')
await import('../src/commands/ppob.js')
await import('../src/commands/ppob-core.js')
await import('../src/commands/supplier.js')
const { expireTickets } = await import('../src/commands/deposit.js')
await import('../src/commands/owner.js')
const { finalize, settledText, cleanSupplierReason } = await import('../src/orders.js')
openRegistry(join(dir, 'registry.sqlite'))

const dbPath = join(dir, 'sessions', 'default.sqlite')
// Katalog harus ada lebih dulu: openDb hanya ATTACH ke file yang sudah dibuka
// handle katalog proses ini.
openKatalogDb(process.env.KATALOG_PATH)
const db = openDb(dbPath)

// Katalog sekarang global: seed harus masuk ke fake ICS + DB katalog, bukan
// hanya ke tabel `produk` sesi. TTL dimatikan supaya tiap seed terlihat.
async function seedIcs(p) {
  if (!icsCatalog.some((x) => x.code === p.code)) icsCatalog.push(p)
  // Seed langsung ke katalog global lewat handle proses (sync ICS akan
  // menandai produk yang tidak ada di fake ICS sebagai `removed`).
  const kb = openKatalogDb(config.katalogPath)
  kb.upsertKatalog({
    kode: p.code,
    nama: p.name,
    hargaModal: p.price,
    kategori: String(p.type ?? p.category ?? '').toUpperCase(),
    status: p.status === 'available' ? 'available' : 'empty',
    stok: p.stock ?? 0,
  })
  db.upsertProdukIcs({
    code: p.code,
    name: p.name,
    price: p.price,
    type: p.type,
    category: p.category,
    status: p.status,
    stock: p.stock,
  })
}
db.createAgen({ nama: 'Admin', kota: '', nohp: '628111', seniorId: null, markup: 0, pin: '1234' })
db.setSetting('ics_apikey', 'ICS_sk_testok')
resetCatalogCache()

// Fake ICS: order always accepted, status stays pending until a test resolves it.
let icsOrders = []
// Katalog versi fake ICS. Test menambah produk lewat seedIcs(), bukan langsung
// ke tabel `produk` sesi (CH/BELI membaca katalog global).
const icsCatalog = [
  { code: 'PULSA10', name: 'Pulsa 10', price: 9500, category: 'Pulsa', status: 'available', stock: 10 },
]
globalThis.fetch = async (url, opts = {}) => {
  const body = opts.body ? JSON.parse(opts.body) : {}
  const u = String(url)
  // Katalog global publik: tanpa auth, bentuk ICS yang asli (data.ready/empty).
  if (u.includes('/api/products?type=all')) {
    const rows = icsCatalog.map((p) => ({
      kode_produk: p.code,
      nama_produk: p.name,
      harga_final: p.price,
      tipe: p.category ?? p.type ?? '',
      type: p.type ?? '',
      stok: p.stock ?? 0,
      gangguan: p.status === 'available' ? 0 : 1,
    }))
    const ready = rows.filter((r) => r.gangguan === 0)
    const empty = rows.filter((r) => r.gangguan !== 0)
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ success: true, type: 'all', data: { ready, empty } }),
    }
  }
  // Any key not ending in "ok" is rejected, like a real 401.
  if (!/Bearer .*ok$/.test(opts.headers?.Authorization ?? '')) {
    return { ok: false, status: 401, text: async () => JSON.stringify({ success: false, message: 'API key tidak valid' }) }
  }
  if (u.includes('/api/reseller/products')) {
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ success: true, data: icsCatalog }),
    }
  }
  icsOrders.push({ url: u, body })
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ success: true, data: { refid: body.ref_id_custom, status: 'pending' } }),
  }
}

const sent = []
const handlers = {}
const client = {
  on: (ev, fn) => (handlers[ev] = fn),
  message: {
    send: async (jid, text) => {
      sent.push({ jid, text })
      return { id: 'x' }
    },
    downloadBytes: async () => new Uint8Array([1, 2, 3]),
    sendReceipt: async () => {},
  },
}
const logger = {
  child: () => logger,
  info: () => {},
  warn: () => {},
  error: () => {},
}

const runtimeCalls = []
const fakeRuntime = {
  startSession: async (id, opts) => {
    runtimeCalls.push({ id, opts })
    await opts?.notify?.(`KODE PAIRING ${id}`)
  },
  stopSession: async (id) => {
    runtimeCalls.push({ id, stop: true })
  },
  clients: new Map(),
}
globalThis.__waRuntime = fakeRuntime

attachHandlers(client, 'default', logger, fakeRuntime)

const last = () => sent[sent.length - 1]?.text

async function say(nohp, text, extra = {}) {
  sent.length = 0
  await handlers.message({
    key: { remoteJid: `${nohp}@s.whatsapp.net`, fromMe: false, ...extra },
    message: { conversation: text },
    pushName: 'tester',
  })
  return last()
}

// Katalog awal = fake ICS saat start (produk PULSA10 dari icsCatalog).
await ensureFreshCatalog(db, { ttlMs: 0, syncMirrors: false })

test('nomor asing chat pribadi dibalas ditolak, pesan grup (@g.us) diabaikan diam-diam', async () => {
  // Default UNKNOWN_SENDER_MODE=always: chat pribadi non-mitra dibalas "Anda bukan mitra kami"
  assert.equal(await say('629999', 'SAL'), 'Anda bukan mitra kami')

  // Default IGNORE_GROUPS=true: pesan grup (@g.us) diabaikan diam-diam (baik non-mitra maupun owner)
  sent.length = 0
  await handlers.message({
    key: { remoteJid: '12036300000@g.us', participant: '629999@s.whatsapp.net', fromMe: false },
    message: { conversation: 'SAL' },
  })
  await handlers.message({
    key: { remoteJid: '12036300000@g.us', participant: '628111@s.whatsapp.net', fromMe: false },
    message: { conversation: 'SAL' },
  })
  assert.equal(sent.length, 0)

  // Mode once: balas sekali saja untuk nomor asing
  process.env.UNKNOWN_SENDER_MODE = 'once'
  assert.equal(await say('629998', 'SAL'), 'Anda bukan mitra kami')
  assert.equal(await say('629998', 'SAL'), undefined)

  // Mode ignore: abaikan diam-diam
  process.env.UNKNOWN_SENDER_MODE = 'ignore'
  assert.equal(await say('629997', 'SAL'), undefined)
  delete process.env.UNKNOWN_SENDER_MODE
})

test('SAL format (admin tanpa komisi/TUKAR)', async () => {
  const r = await say('628111', 'SAL')
  assert.match(r, /^Hai kak Admin\nID Anda ADM001\n/)
  assert.match(r, /Saldo anda 0\n/)
  assert.doesNotMatch(r, /Limit|Laporan web|report/i)
  assert.match(r, /Ketik LAP utk lihat laporan profit/)
  assert.match(await say('628111', 'TUKAR'), /Akun admin tidak berhak menukar komisi\./)
})

test('menu FORMAT1 tetap jalan', async () => {
  const r = await say('628111', 'format1')
  assert.match(r, /^Transaksi: <produk>\.<nomor>\.<pin>/)
  assert.equal(r, await say('628111', 'format'))
})

test('FORMAT2-10 dan footer FORMAT8 sesuai role', async () => {
  // 628111 = admin sesi DAN owner pusat (OWNERS)
  assert.match(await say('628111', 'format2'), /Tiket Deposit: TIKET\.<jmlh>\nDeposit QRIS: QRIS\.<jmlh>/)
  assert.match(await say('628111', 'format8'), /lanjut FORMAT9\nlanjut FORMAT10$/)
  assert.match(await say('628111', 'format9'), /^Topup Saldo: TOPUP\.<kodeRS>\.<jmlh>\.<pin>/)
  const f10 = await say('628111', 'format10')
  assert.match(f10, /^Topup Saldo: TOPUP\.<kodeRS>\.<jmlh>\n/)
  assert.match(f10, /SESIBUAT\.<id>\.<nomoradmin>\.<nomorwa>\.<label>/)
  assert.match(f10, /Laporan Bot: LAPPUSAT\.<periode>/)
  assert.doesNotMatch(f10, /ICS/)
})

test('info uplink/mitra tanpa section admin', async () => {
  // DAFTAR admin ? uplink RS0001 + welcome ke downline (butuh 628222 jadi mitra)
  sent.length = 0
  await say('628111', 'REG.Ani.Bandung.628222.500.1234')
  const ack = sent.find((s) => s.jid === '628111@s.whatsapp.net')
  assert.match(ack.text, /sebagai uplink Anda/)
  assert.match(ack.text, /RS0001/)
  // welcome goes to the new downline's number, not the uplink
  const welcome = sent.find((s) => s.jid === '628222@s.whatsapp.net')
  assert.ok(welcome, 'welcome message sent to downline')
  assert.equal(
    welcome.text,
    'Yth. Kak Ani, Selamat bergabung! Kode Agen anda adalah RS0001, PIN: 1234, Saldo sekarang 0. Ketik FORMAT untuk mengetahui format-format transaksi.'
  )

  // LDL memuat nomor WA downline
  const ldl = await say('628111', 'LDL')
  assert.match(ldl, /RS0001 — Ani \(Bandung\) \| 08222 \|/)

  // mitra biasa: menu tanpa FORMAT9/10, FORMAT8 tanpa footer role
  assert.match(await say('628222', 'format'), /^Transaksi: <produk>\.<nomor>\.<pin>/)
  assert.match(await say('628222', 'format8'), /Hapus Markup Produk: DELMP3\.<produk>\.<pin>$/)
  assert.equal(await say('628222', 'format9'), 'Khusus admin')
  assert.equal(await say('628222', 'format10'), 'Khusus owner')
  // CEK/REK/BTL pindah ke FORMAT1
  assert.match(await say('628222', 'format1'), /Cek Status: CEK\.<nomor>/)
  assert.doesNotMatch(await say('628222', 'format'), /KHUSUS ADMIN|FORMAT9|FORMAT10/)

  // INFO sudah tidak ada: dibalas saran format
  assert.match(await say('628222', 'info'), /^"info", Format tdk dikenal\./)
})

test('CH untuk downline: modal + markup', async () => {
  const r = await say('628222', 'CH.PULSA10')
  assert.match(r, /^PULSA10 = 10\.000 /) // 9500 + 500
  assert.doesNotMatch(r, /\[K\]|\[G\]/)

  // produk kosong/empty tetap tampil di CH dengan penanda [K]
  await seedIcs({ code: 'XDA40', name: 'XL AXIS Data 40Gb', price: 76000, type: 'xda', category: 'BEST', status: 'empty', stock: 0 })
  const chEmpty = await say('628222', 'CH.XDA40')
  assert.match(chEmpty, /^XDA40 = 76\.500 XL AXIS Data 40Gb  \[K\]$/)
  // Produk `empty` diteruskan ke ICS: keputusan tersedia/tidak di ICS, bukan lokal.
  db.raw.prepare(`UPDATE agen SET saldo = 500000 WHERE nohp = '08222'`).run()
  const beliEmpty = await say('628222', 'BELI.XDA40.08123456')
  assert.match(beliEmpty, /^#T\d+ XDA40\.08123456 akan diproses @\d\d:\d\d\. Sisa Saldo 500\.000 - 76\.500 = 423\.500$/)
  db.raw.prepare(`UPDATE agen SET saldo = 0 WHERE nohp = '08222'`).run()

  // daftar kategori: satu baris per produk, penanda hanya untuk kosong/gangguan.
  // Produk baru juga masuk katalog fake ICS: CH menyegarkan cache kalau TTL basi.
  const newProducts = []
  for (let i = 1; i <= 17; i++) {
    newProducts.push({
      code: `XDA${String(i).padStart(2, '0')}`,
      name: `XL Data ${i}GB`,
      price: 10000 + i * 1000,
      type: 'xda',
      category: 'PROMO',
      status: 'available',
      stock: 10,
    })
  }
  newProducts.push(
    { code: 'AXLK9', name: 'Axis Lite 9', price: 9000, type: 'ax', category: 'General', status: 'available', stock: 5 },
    { code: 'AXP14', name: 'Axis Pro 14', price: 14000, type: 'axp', category: 'General', status: 'available', stock: 5 },
    { code: 'M19', name: 'Smartfren 19', price: 19000, type: 'sm', category: 'General', status: 'available', stock: 5 }
  )
  for (const p of newProducts) await seedIcs(p)
  icsCatalog.push(...newProducts)

  const list = await say('628222', 'CH.XDA')
  assert.match(list, /^Harga:\n/)
  assert.match(list, /\nXDA01 = 11\.500 XL Data 1GB\n/)
  assert.match(list, /\nXDA40 = 76\.500 XL AXIS Data 40Gb  \[K\]/)
  assert.match(list, /\*K=kosong, G=Gangguan$/)
  assert.doesNotMatch(list, /Halaman berikutnya/)

  // exact kategori `AX` tidak tercampur `AXP`, dan `SM` menemukan kode yang tidak berawalan SM (`M19`)
  const axOnly = await say('628222', 'CH.AX')
  assert.match(axOnly, /\nAXLK9 = /)
  assert.doesNotMatch(axOnly, /AXP14/)

  const smList = await say('628222', 'CH.SM')
  assert.match(smList, /\nM19 = /)
})

test('MP ubah markup dan harga ikut berubah', async () => {
  const r = await say('628111', 'MP.RS0001.PULSA10=1000.1234')
  assert.match(r, /1\.000/)
  const h = await say('628222', 'CH.PULSA10')
  assert.match(h, /10\.500/) // 9500 + 1000
})

test('MP ditolak untuk bukan downline', async () => {
  const r = await say('628222', 'MP.ADM001.PULSA10=999.1234')
  assert.equal(r, 'Bukan downline Anda')
})

test('TUKAR dengan komisi 0', async () => {
  const r = await say('628222', 'TUKAR')
  assert.equal(r, 'Komisi Anda 0')
})

test('nomor paralel jadi mitra yang sama', async () => {
  const add = await say('628111', 'AWA.628333.1234')
  assert.match(add, /Nomor 08333 ditambahkan/)
  const r = await say('628333', 'SAL')
  assert.match(r, /ID Anda ADM001/)
})

test('PIN salah ditolak', async () => {
  const r = await say('628111', 'MP.RS0001.PULSA10=1.9999')
  assert.equal(r, 'PIN salah')
})

test('nonaktif: SAL & info boleh dengan keterangan, sisanya diblokir', async () => {
  await say('628111', 'NA.RS0001.1234') // naikkan: A nonaktif
  const sal = await say('628222', 'SAL')
  assert.match(sal, /^Hai kak Ani\nID Anda RS0001\n/)
  assert.match(sal, /Akun Anda sedang DINONAKTIFKAN/)
  assert.match(await say('628222', 'format'), /^Transaksi: <produk>\.<nomor>\.<pin>/)
  assert.match(await say('628222', 'format4'), /Lap Trx Terakhir: LAP/)
  assert.equal(await say('628222', 'LDL'), 'Akun Anda nonaktif')
  assert.equal(await say('628222', 'CH.PULSA10'), 'Akun Anda nonaktif')
  await say('628111', 'A.RS0001.1234') // pulihkan untuk test berikutnya
  assert.doesNotMatch(await say('628222', 'SAL'), /DINONAKTIFKAN/)
})

test('nonaktif A: B tetap transaksi, A dapat komisi, A tak bisa TUKAR', async () => {
  // A (RS0001 / 628222, markup 1000) mendaftarkan B
  const r = await say('628222', 'REG.Budi.Solo.628444.500.1234')
  assert.match(r, /RS0002/)
  assert.match(r, /RS0002/)

  // beri saldo B
  db.raw.prepare(`UPDATE agen SET saldo = 50000 WHERE nohp = '08444'`).run()

  // A dinonaktifkan oleh uplink (admin)
  assert.match(await say('628111', 'NA.RS0001.1234'), /DINONAKTIFKAN/)

  // A hanya bisa baca status, bukan transaksi
  assert.match(await say('628222', 'SAL'), /DINONAKTIFKAN/)

  // B tetap bisa transaksi dengan harga penuh (modal 9500 + 1000 + 500 = 11000)
  const beli = await say('628444', 'PULSA10.081234567')
  assert.match(beli, /^#T\d+ PULSA10\.081234567 akan diproses @\d\d:\d\d\. Sisa Saldo 50\.000 - 11\.000 = 39\.000$/)
  assert.equal(icsOrders.at(-1).body.dest_number, '081234567')
  const idTrx = beli.match(/^#(T\d+) /)[1]
  assert.equal(icsOrders.at(-1).body.ref_id_custom, idTrx)

  // saldo ditahan dulu, komisi belum dibayar selama masih proses
  const b0 = db.raw.prepare(`SELECT saldo FROM agen WHERE nohp = '08444'`).get()
  assert.equal(b0.saldo, 39000)
  assert.equal(db.raw.prepare(`SELECT komisi FROM agen WHERE nohp = '08222'`).get().komisi, 0)

  // supplier settle -> komisi A masuk walau nonaktif (markup yg A set pada B = 500;
  // sedangkan markup A = 1000 yg diset Admin masuk profit admin, bukan komisi!)
  finalize(db, idTrx, { status: 'sukses', sn: 'SN123' })
  const a = db.raw.prepare(`SELECT komisi FROM agen WHERE nohp = '08222'`).get()
  assert.equal(a.komisi, 500)
  assert.equal(db.findAgenByNohp('628111').komisi, 0, 'admin tidak menerima komisi')

  // A tidak bisa mencairkan komisi
  assert.equal(await say('628222', 'TUKAR'), 'Akun Anda nonaktif')

  // aktifkan lagi -> komisi bisa dicairkan
  assert.match(await say('628111', 'A.RS0001.1234'), /DIAKTIFKAN/i)
  const tukar = await say('628222', 'TUKAR')
  assert.match(tukar, /500/)
  const a2 = db.raw.prepare(`SELECT komisi, saldo FROM agen WHERE nohp = '08222'`).get()
  assert.equal(a2.komisi, 0)
  assert.equal(a2.saldo, 500)
})

test('BELI ditolak saat saldo kurang', async () => {
  db.raw.prepare(`UPDATE agen SET saldo = 100 WHERE nohp = '08444'`).run()
  assert.match(await say('628444', 'PULSA10.0812'), /^Pulsa 10 PULSA10\.0812 GAGAL\. Saldo tidak cukup\. Sal 100 @\d\d:\d\d$/)
})

test('transaksi menyimpan harga modal & markup admin saat itu', async () => {
  db.raw.prepare(`UPDATE agen SET saldo = 50000 WHERE nohp = '08444'`).run()
  const r = await say('628444', 'PULSA10.08123')
  assert.match(r, /PULSA10\.08123 akan diproses @\d\d:\d\d\./)
  const idTrx = r.match(/^#(T\d+) /)[1]
  finalize(db, idTrx, { status: 'sukses' })

  const trx = db.raw.prepare(`SELECT * FROM transaksi WHERE tujuan = '08123' ORDER BY id DESC`).get()
  assert.equal(trx.produk_kode, 'PULSA10')
  assert.equal(trx.harga_modal, 9500)
  assert.equal(trx.markup_admin, 1000) // MKP 0 + markup A (1000) yg diset Admin
  assert.equal(trx.harga_efektif, 11000)
  assert.equal(trx.markup_total, 1500)

  // ubah harga modal produk — transaksi lama tidak boleh berubah
  db.raw.prepare(`UPDATE produk SET harga_modal = 12000 WHERE kode = 'PULSA10'`).run()
  const after = db.raw.prepare(`SELECT * FROM transaksi WHERE id = ?`).get(trx.id)
  assert.equal(after.harga_modal, 9500)

  const sum = db.profitSummary({ from: '2000-01-01', to: '2100-01-01' })
  assert.equal(sum.trx, 2)
  assert.equal(sum.modal, 19000) // 9500 x 2
  assert.equal(sum.profit, 2000) // 1000 x 2
  assert.equal(sum.komisi, 1000) // 500 x 2
  assert.equal(sum.markup, 3000) // 1500 x 2
  assert.equal(sum.omzet, sum.modal + sum.profit + sum.komisi)

  db.raw.prepare(`UPDATE produk SET harga_modal = 9500 WHERE kode = 'PULSA10'`).run()
})

test('kirim gagal (nack 401) tidak menjatuhkan handler', async () => {
  const orig = client.message.send
  client.message.send = async () => {
    const e = new Error('publish ack error=401')
    e.name = 'MessagePublishNackError'
    throw e
  }
  try {
    await say('628444', 'SAL') // must not throw
  } finally {
    client.message.send = orig
  }
})

// ---- multi-session: admin role, per-product markup, LAP, super admin ----

test('PRDK & SYNC dihapus: katalog disinkron otomatis lewat cron + cache TTL', async () => {
  const before = db.listProduk().length
  assert.match(await say('628111', 'PRDK.X.X.100'), /^Topup Saldo:/) // tak dikenal: menu owner
  assert.match(await say('628111', 'SYNC'), /^Topup Saldo:/) // SYNC dihapus
  // mitra: teks tak dikenal kini dibalas saran format
  assert.match(await say('628222', 'SYNC'), /^"sync", Format tdk dikenal\. Saran : <kodeproduk>\.<tujuan>\.<pin> \/ ketik FORMAT$/)
  assert.equal(db.listProduk().length, before)
})

test('MP menimpa MP2 dan markup umum; DELMP fallback ke MP2 lalu umum', async () => {
  // Markup umum A = 500 (REG). MP PULSA10=2000 menang atas umum.
  assert.match(await say('628111', 'MP.RS0001.PULSA10=2000.1234'), /Markup produk PULSA10 untuk RS0001 diubah menjadi 2\.000/)
  assert.match(await say('628222', 'CH.PULSA10'), /11\.500/) // 9500 + 2000
  // MP2 admin 700 kalah oleh MP
  assert.match(await say('628111', 'MP2.PULSA10=700.1234'), /Markup produk PULSA10 untuk semua downline diubah menjadi 700/)
  assert.match(await say('628222', 'CH.PULSA10'), /11\.500/)
  // hapus MP -> jatuh ke MP2 700 (bukan umum 500)
  assert.match(await say('628111', 'DELMP.RS0001.PULSA10.1234'), /dihapus/)
  assert.match(await say('628222', 'CH.PULSA10'), /10\.200/)
  // hapus MP2 -> jatuh ke markup umum 500
  assert.match(await say('628111', 'DELMP3.PULSA10.1234'), /dihapus/)
  assert.match(await say('628222', 'CH.PULSA10'), /10\.000/)
  // kembalikan MP 1000 untuk test berikutnya
  assert.match(await say('628111', 'MP.RS0001.PULSA10=1000.1234'), /1\.000/)
})

test('DELMP2 menghapus markup umum downline', async () => {
  assert.match(await say('628111', 'DELMP2.RS0001.1234'), /Markup umum RS0001 dihapus/)
  assert.match(await say('628222', 'CH.XDA40'), /76\.000/) // XDA40 modal 76000 tanpa markup
  assert.match(await say('628111', 'MARKUP.RS0001.500.1234'), /500/)
})

test('LPRDK list produk', async () => {
  const r = await say('628111', 'LPRDK')
  assert.match(r, /PULSA10/)
  assert.match(r, /available/)
})

test('TOPUP: admin tambah saldo mitra via kodeRS + mutasi + notifikasi', async () => {
  const target = db.findAgenByNohp('628222')
  const saldoAwal = target.saldo

  // mitra biasa ditolak
  assert.equal(await say('628222', 'TOPUP.RS0001.10000.1234'), 'Khusus admin')
  // PIN salah & nominal invalid ditolak
  assert.equal(await say('628111', 'TOPUP.RS0001.10000.9999'), 'PIN salah')
  assert.match(await say('628111', 'TOPUP.RS0001.0.1234'), /Nominal harus bilangan bulat > 0/)
  assert.match(await say('628111', 'TOPUP.RS0001.-5000.1234'), /Nominal harus bilangan bulat > 0/)
  assert.match(await say('628111', 'TOPUP.RS9999.10000.1234'), /tidak ditemukan/)

  // admin isi saldo mitra
  await say('628111', 'TOPUP.RS0001.25000.1234')
  assert.equal(db.findAgenById(target.id).saldo, saldoAwal + 25000)
  // admin dapat konfirmasi & user tujuan dapat notifikasi
  assert.ok(
    sent.some((m) => m.jid === '628111@s.whatsapp.net' && /ditambah 25\.000/.test(m.text)),
    'konfirmasi ke admin'
  )
  assert.ok(
    sent.some((m) => m.jid === '628222@s.whatsapp.net' && /Saldo Anda telah ditambah 25\.000/.test(m.text)),
    'notifikasi ke user tujuan'
  )
  // tercatat di mutasi (REK)
  const rek = await say('628222', 'REK')
  assert.match(rek, /TOPUP RS0001 oleh ADM001 \+25\.000/)
  assert.match(rek, /Saldo akhir Rp\. /)
  // admin isi saldo sendiri: saldo bertambah tanpa notifikasi ganda
  const adminAwal = db.findAgenByNohp('628111').saldo
  await say('628111', 'TOPUP.ADM001.10000.1234')
  assert.equal(db.findAgenByNohp('628111').saldo, adminAwal + 10000)
  assert.equal(sent.length, 1, 'isi saldo sendiri tidak kirim pesan ganda')
})

test('KSAL: admin kurang saldo mitra via kodeRS + guard saldo cukup + mutasi', async () => {
  const target = db.findAgenByNohp('628222')
  const saldoAwal = target.saldo

  // mitra biasa & PIN salah ditolak
  assert.equal(await say('628222', 'KSAL.RS0001.5000.1234'), 'Khusus admin')
  assert.equal(await say('628111', 'KSAL.RS0001.5000.9999'), 'PIN salah')

  // nominal melebihi saldo ditolak (tidak boleh minus)
  const over = await say('628111', `KSAL.RS0001.${saldoAwal + 1000}.1234`)
  assert.match(over, /tidak cukup/)
  assert.equal(db.findAgenById(target.id).saldo, saldoAwal)

  // kurangi saldo mitra
  await say('628111', 'KSAL.RS0001.10000.1234')
  assert.equal(db.findAgenById(target.id).saldo, saldoAwal - 10000)
  assert.ok(
    sent.some((m) => m.jid === '628111@s.whatsapp.net' && /dikurangi 10\.000/.test(m.text)),
    'konfirmasi ke admin'
  )
  assert.ok(
    sent.some((m) => m.jid === '628222@s.whatsapp.net' && /Saldo Anda dikurangi 10\.000/.test(m.text)),
    'notifikasi ke user tujuan'
  )
  const rek = await say('628222', 'REK')
  assert.match(rek, /KSAL RS0001 oleh ADM001 -10\.000/)
  assert.match(rek, /Saldo akhir Rp\. /)

  // admin kurangi saldo sendiri tanpa notifikasi ganda
  const adminAwal = db.findAgenByNohp('628111').saldo
  await say('628111', 'KSAL.ADM001.5000.1234')
  assert.equal(db.findAgenByNohp('628111').saldo, adminAwal - 5000)
  assert.equal(sent.length, 1)
})

test('admin sesi membeli dengan harga modal katalog', async () => {
  db.raw.prepare(`UPDATE agen SET saldo = 50000 WHERE nohp = '08111'`).run()
  const r = await say('628111', 'PULSA10.0811999')
  assert.match(r, /Sisa Saldo 50\.000 - 9\.500 = 40\.500$/)
  const idTrx = r.match(/^#(T\d+) /)[1]
  finalize(db, idTrx, { status: 'sukses' })
})

test('tujuan masih proses: order kedua ke nomor sama ditolak, tidak kirim ke supplier', async () => {
  db.raw.prepare(`UPDATE agen SET saldo = 50000 WHERE nohp = '08222'`).run()
  const first = await say('628222', 'PULSA10.0813001')
  assert.match(first, /akan diproses/)
  const saldoSetelahPertama = db.findAgenByNohp('628222').saldo

  const second = await say('628222', 'PULSA10.0813001')
  assert.match(second, /Tujuan masih diproses/)
  assert.equal(db.findAgenByNohp('628222').saldo, saldoSetelahPertama, 'saldo tidak terpotong lagi')

  const other = await say('628222', 'PULSA10.0813002')
  assert.match(other, /akan diproses/, 'nomor tujuan lain tetap bisa')

  finalize(db, first.match(/^#(T\d+) /)[1], { status: 'gagal' })
  finalize(db, other.match(/^#(T\d+) /)[1], { status: 'gagal' })
  db.raw.prepare(`DELETE FROM transaksi WHERE tujuan IN ('0813001','0813002')`).run()
})

test('LAP admin: seluruh session 6 jam, format baris baru tanpa ringkasan', async () => {
  const r = await say('628111', 'LAP')
  assert.doesNotMatch(r, /^Tgl\./)
  assert.match(r, /PULSA10\.0811999 Rp9\.500 @\d\d\/\d\d \d\d:\d\d:\d\d =Sukses/)
  assert.match(r, /PULSA10\.081234567 Rp11\.000 @\d\d\/\d\d \d\d:\d\d:\d\d =Sukses/)
  assert.doesNotMatch(r, /Omzet:|Modal:|Komisi Jaringan:|Profit:/)
})

test('LAP uplink: jaringannya sendiri & TUKAR tidak menghapus histori komisi di LAP', async () => {
  const r = await say('628222', 'LAP')
  assert.doesNotMatch(r, /^Tgl\./) // tanpa header untuk LAP 6 jam
  assert.match(r, /PULSA10\.081234567 Rp11\.000 @\d\d\/\d\d \d\d:\d\d:\d\d =Sukses/)
})

test('berjenjang tak terbatas: Admin -> A -> B -> C (profit admin, komisi tiap level, LAP jaringan B)', async () => {
  // B (628444, markup 500 dari A) mendaftarkan C (6285551) dengan markup 300
  assert.match(await say('628444', 'REG.Citra.Depok.6285551.300.1234'), /RS0003/)
  db.raw.prepare(`UPDATE agen SET saldo = 50000 WHERE nohp = '085551'`).run()
  // MP2 admin = 200 (kalah oleh MP A = 1000), B.umum = 500 (dr A), C.umum = 300 (dr B)
  assert.match(await say('628111', 'MP2.PULSA10=200.1234'), /Markup produk PULSA10 untuk semua downline/)

  const komABefore = db.findAgenByNohp('628222').komisi
  const komBBefore = db.findAgenByNohp('628444').komisi

  // C beli PULSA10 (modal 9500): bayar 9500 + 1000 + 500 + 300 = 11.300
  const beliC = await say('6285551', 'PULSA10.08991234')
  assert.match(beliC, / Sisa Saldo [\d.]+ - 11\.300 = [\d.]+$/)
  const idTrx = beliC.match(/^#(T\d+) /)[1]
  finalize(db, idTrx, { status: 'sukses', sn: 'SN-C' })

  const trx = db.getTransaksi(idTrx)
  assert.equal(trx.harga_modal, 9500)
  assert.equal(trx.markup_admin, 1000) // edge root->A (MP 1000 menang atas MP2 200)
  assert.equal(trx.markup_total, 1800) // 1000 + 500 + 300
  assert.equal(trx.harga_efektif, 11300)

  // Admin: komisi tetap 0 (masuk Profit), A dapat B.markup (500), B dapat C.markup (300)
  assert.equal(db.findAgenByNohp('628111').komisi, 0)
  assert.equal(db.findAgenByNohp('628222').komisi, komABefore + 500)
  assert.equal(db.findAgenByNohp('628444').komisi, komBBefore + 300)

  // Level B yang punya downline C: LAP memuat transaksi jaringan (termasuk milik C)
  const lapB = await say('628444', 'LAP')
  assert.match(lapB, /PULSA10\.08991234 Rp11\.300 @\d\d\/\d\d \d\d:\d\d:\d\d =Sukses/)

  // Uji juga saat A.markup = 0 (admin tanpa markup per-reseller): A TETAP dapat komisi 500 dari B!
  assert.match(await say('628111', 'DELMP.RS0001.PULSA10.1234'), /dihapus/) // jatuh ke MP2 200
  const beliC2 = await say('6285551', 'PULSA10.08991235')
  assert.match(beliC2, /- 10\.500 =/) // 9500 + 200 (MP2) + 500 + 300
  const idTrx2 = beliC2.match(/^#(T\d+) /)[1]
  finalize(db, idTrx2, { status: 'sukses', sn: 'SN-C2' })
  assert.equal(db.findAgenByNohp('628222').komisi, komABefore + 1000, 'A tetap dapat 500 meski A.markup = 0')
  assert.equal(db.findAgenByNohp('628444').komisi, komBBefore + 600, 'B tetap dapat 300')
  assert.equal(db.findAgenByNohp('628111').komisi, 0)

  // Kembalikan state untuk test selanjutnya
  assert.match(await say('628111', 'MP.RS0001.PULSA10=1000.1234'), /1\.000/)
  assert.match(await say('628111', 'DELMP3.PULSA10.1234'), /dihapus/)
})

test('TIKET deposit: tiket dengan kode unik, BATAL.TIKET batalkan, TDEP konfirmasi saldo, TPAY atur rekening', async () => {
  db.raw.prepare(`UPDATE agen SET saldo = 0 WHERE nohp = '08222'`).run()
  // admin atur rekening + jam
  assert.match(await say('628111', 'TPAY.BCA.2390922089.Muhammad.Tasin'), /BCA 2390922089/)

  const t1 = await say('628222', 'TIKET.1700000')
  assert.match(t1, /Tiket dibuat pada Tanggal \d\d\/\d\d \d\d:\d\d:\d\d WIB/)
  assert.match(t1, /Silahkan Transfer Rp\. 1\.700\.\d{3}/) // nominal + kode unik 3 digit
  assert.match(t1, /BCA 2390922089/)
  assert.match(t1, /A\.N Muhammad Tasin/)
  assert.match(t1, /Ketik K\.<pesan>\nTiket Open jam 08\.00 - 23\.00$/)
  assert.match(t1, /Jika 10 menit Saldo tidak bertambah silahkan lapor CS/)
  assert.doesNotMatch(t1, /bukti transfer/)
  const depRow = db.pendingDepositOf(db.findAgenByNohp('628222').id)
  assert.ok(depRow, 'tiket pending tersimpan')
  assert.match(depRow.id_deposit, /^D\d{4}$/, 'id deposit pendek')
  assert.equal(depRow.nominal, 1700000)
  assert.equal(depRow.total, 1700000 + depRow.kode_unik)

  // tiket kedua diblokir selama pending
  assert.match(
    await say('628222', 'TIKET.50000'),
    new RegExp(`^Masih ada tiket Rp1\\.700\\.\\d{3} dengan id ${depRow.id_deposit} yang belum di bayar\\.`)
  )
  // TIKET tanpa argumen memakai kalimat yang sama
  assert.equal(await say('628222', 'TIKET'), await say('628222', 'TIKET.50000'))

  // BTL milik orang lain ditolak; milik sendiri dibatalkan
  assert.match(await say('628111', `BATAL.TIKET.${depRow.id_deposit}`), /Tidak ada tiket pending|Tiket tidak ditemukan/)
  assert.match(await say('628222', `BATAL.TIKET.${depRow.id_deposit}`), /dibatalkan/)
  assert.equal(db.getDeposit(depRow.id_deposit).status, 'batal')

  // buat tiket baru lagi, lalu TDEP oleh admin (id lowercase + kredit penuh termasuk kode unik)
  const t2 = await say('628222', 'TIKET.1700000')
  assert.match(t2, /Silahkan Transfer/)
  const dep2 = db.pendingDepositOf(db.findAgenByNohp('628222').id)
  assert.match(await say('628222', `TDEP.${dep2.id_deposit}.1234`), /Khusus admin/)
  await say('628111', `TDEP.${dep2.id_deposit.toLowerCase()}.1234`)
  assert.ok(
    sent.some((s) => s.jid === '628111@s.whatsapp.net' && /lunas/.test(s.text)),
    'admin dapat konfirmasi lunas'
  )
  // saldo = total (nominal + kode unik), bukan nominal saja
  assert.equal(db.findAgenByNohp('628222').saldo, dep2.total)
  assert.equal(db.findAgenByNohp('628222').saldo, 1700000 + dep2.kode_unik)
  // mitra dapat notifikasi
  assert.ok(
    sent.some((s) => s.jid === '628222@s.whatsapp.net' && /Saldo Anda ditambahkan Rp\. 1\.700\./.test(s.text)),
    'notifikasi deposit ke mitra'
  )
  // TDEP kedua kali ditolak
  assert.match(await say('628111', `TDEP.${dep2.id_deposit}.1234`), /sudah sukses/)

  // Tiket baru: footer otomatis, tanpa instruksi bukti transfer
  const t3 = await say('628222', 'TIKET.50000')
  const dep3 = db.pendingDepositOf(db.findAgenByNohp('628222').id)
  assert.match(t3, /Ketik K\.<pesan>\nTiket Open jam 08\.00 - 23\.00$/)

  // K.<pesan> meneruskan pesan ke admin sesi; K dengan ID tiket deteksi konfirmasi
  sent.length = 0
  await say('628222', 'K.tolong cek harga paket')
  assert.match(sent.find((s) => s.jid === '628111@s.whatsapp.net').text, /Pesan Mitra/)
  assert.match(sent.find((s) => s.jid === '628222@s.whatsapp.net').text, /teruskan ke Admin/)

  sent.length = 0
  await handlers.message({
    key: { remoteJid: '628222@s.whatsapp.net', fromMe: false },
    message: {
      imageMessage: { caption: `K.${dep3.id_deposit} sudah saya transfer`, mimetype: 'image/jpeg' },
    },
    pushName: 'tester',
  })
  const toAdmin = sent.find((s) => s.jid === '628111@s.whatsapp.net')
  assert.ok(toAdmin, 'konfirmasi diteruskan ke admin')
  assert.equal(toAdmin.text.type, undefined, 'bukti transfer tidak lagi diunggah')
  assert.match(toAdmin.text, /Konfirmasi Transfer/)
  assert.match(toAdmin.text, /pending/)
  assert.match(sent[sent.length - 1].text, /sudah diteruskan ke Admin/)

  // tanpa kata "konfirmasi" tetap terdeteksi; ID tidak ada tetap diteruskan
  sent.length = 0
  await handlers.message({
    key: { remoteJid: '628222@s.whatsapp.net', fromMe: false },
    message: { conversation: 'K.transfer d9999 cek ya' },
    pushName: 'tester',
  })
  assert.match(sent.find((s) => s.jid === '628111@s.whatsapp.net').text, /tiket tidak ditemukan/)

  // HPAY hapus rekening
  assert.match(await say('628111', 'HPAY.BCA'), /dihapus/)
  assert.equal(db.depositSettings().channels.length, 0)

  // ---- QRIS: metode kedua di samping transfer bank, gambar maksimal 1 ----
  // Tanpa metode sama sekali: tiket ditolak (batalkan dulu tiket pending dep3)
  await say('628222', `BATAL.TIKET.${dep3.id_deposit}`)
  assert.match(await say('628222', 'TIKET.50000'), /Admin belum mengatur rekening deposit/)
  assert.match(await say('628222', 'QRIS.50000'), /Method QRIS belum di atur oleh admin/)
  // Semua bentuk QRIS kena pesan sama: tanpa parameter & PIN salah
  assert.match(await say('628222', 'QRIS'), /Method QRIS belum di atur oleh admin/)
  assert.match(await say('628222', 'QRIS.50000.9999'), /Method QRIS belum di atur oleh admin/)

  // TQRIS tanpa gambar ditolak; mitra ditolak
  assert.match(await say('628111', 'TQRIS'), /kirim gambar QRIS/)
  assert.match(await say('628222', 'TQRIS'), /Khusus admin/)

  // TQRIS + gambar -> tersimpan
  sent.length = 0
  await handlers.message({
    key: { remoteJid: '628111@s.whatsapp.net', fromMe: false },
    message: { imageMessage: { caption: 'TQRIS', mimetype: 'image/jpeg' } },
    pushName: 'tester',
  })
  assert.match(sent.at(-1).text, /Gambar QRIS disimpan/)
  assert.ok(db.getSetting('qris_image'))

  // Gambar QRIS maksimal 1: kirim lagi ditolak sampai HQRIS
  sent.length = 0
  await handlers.message({
    key: { remoteJid: '628111@s.whatsapp.net', fromMe: false },
    message: { imageMessage: { caption: 'TQRIS', mimetype: 'image/jpeg' } },
    pushName: 'tester',
  })
  assert.match(sent.at(-1).text, /QRIS sudah ada \(maksimal 1\)/)

  // Kedua metode aktif bersamaan: QRIS jalan & gambar dikirim
  sent.length = 0
  await say('628222', 'QRIS.50000')
  const qrisMsg = sent.find((s) => s.jid === '628222@s.whatsapp.net')
  assert.equal(qrisMsg.text.type, 'image')
  assert.match(qrisMsg.text.caption, /Silahkan Scan QRIS Rp\. 50\.\d{3}/)
  const qrisDep = db.pendingDepositOf(db.findAgenByNohp('628222').id)
  assert.equal(qrisDep.method, 'qris')
  assert.match(await say('628222', 'TIKET'), new RegExp(`Masih ada tiket Rp50\\.\\d{3} dengan id ${qrisDep.id_deposit}`))

  // TDEP tetap bisa menutup tiket QRIS
  sent.length = 0
  await say('628111', `TDEP.${qrisDep.id_deposit}.1234`)
  assert.match(sent.find((s) => s.jid === '628111@s.whatsapp.net').text, /lunas/)
  assert.equal(db.getDeposit(qrisDep.id_deposit).status, 'sukses')

  // HQRIS: hapus gambar QRIS, tiket bank tetap jalan
  assert.match(await say('628222', 'HQRIS'), /Khusus admin/)
  assert.match(await say('628111', 'HQRIS'), /QRIS dihapus/)
  assert.equal(db.getSetting('qris_image'), '')
  assert.match(await say('628111', 'HQRIS'), /QRIS belum diatur/)
  assert.match(await say('628222', 'QRIS.50000'), /Method QRIS belum di atur oleh admin/)
  assert.match(await say('628111', 'TPAY.BCA.2390922089.Muhammad.Tasin'), /BCA 2390922089/)
  assert.match(await say('628222', 'TIKET.50000'), /^Tiket dibuat pada Tanggal/)
  await say('628222', `BATAL.TIKET.${db.pendingDepositOf(db.findAgenByNohp('628222').id).id_deposit}`)

  // TIKET.ID — cek status tiket (batal maupun sukses)
  assert.match(await say('628222', `TIKET.${dep3.id_deposit}`), /Status: batal/)
  assert.match(await say('628222', `TIKET.${dep2.id_deposit}`), /Status: sukses/)
  assert.match(await say('628222', 'TIKET.D9999'), /Tiket tidak ditemukan/)

  // TLIST — tiket pending baru (QRIS sudah TDEP, dep3 batal); mitra ditolak
  assert.match(await say('628222', 'TLIST'), /Khusus admin/)
  const pend = await say('628222', 'TIKET.50000')
  const pendId = pend.match(/Tiket dibuat/) ? db.pendingDepositOf(db.findAgenByNohp('628222').id).id_deposit : ''
  const tlist = await say('628111', 'TLIST')
  assert.match(tlist, new RegExp(`${pendId} — RS0001`))
  assert.match(tlist, /50\.000 \+ \d{3}/)
  assert.match(tlist, /sisa \d+j \d+m/)

  // Tiket lewat 12 jam otomatis kedaluwarsa + mitra dinotifikasi
  db.raw
    .prepare(`UPDATE deposit SET created_at = ? WHERE id_deposit = ?`)
    .run(new Date(Date.now() - 12 * 60 * 60 * 1000 - 60 * 1000).toISOString(), pendId)
  sent.length = 0
  const expired = await expireTickets(db, {
    notify: (d) => sent.push({ jid: `${d.agen_nohp}@s.whatsapp.net`, text: `expired ${d.id_deposit}` }),
  })
  assert.equal(expired.length, 1)
  assert.equal(db.getDeposit(pendId).status, 'expired')
  assert.equal(db.pendingDepositOf(db.findAgenByNohp('628222').id), undefined)
  assert.match(await say('628222', `TIKET.${pendId}`), /Status: expired/)
  assert.match(await say('628222', `BATAL.TIKET.${pendId}`), /kedaluwarsa/)
  assert.match(await say('628111', `TDEP.${pendId}.1234`), /kedaluwarsa/)
  // tiket baru tidak lagi diblokir tiket yang sudah kedaluwarsa (rekening bank sudah diatur lagi)
  assert.match(await say('628222', 'TIKET.50000'), /^Tiket dibuat pada Tanggal/)
  await say('628222', `BATAL.TIKET.${db.pendingDepositOf(db.findAgenByNohp('628222').id).id_deposit}`)

  // RPIN - admin reset PIN downline menjadi 1234
  assert.match(await say('628222', 'RPIN.RS0001'), /Gunakan format: RPIN\.<kodeRS>\.<pin>/)
  assert.match(await say('628111', 'RPIN.RS0001.9999'), /PIN salah/)
  // A ganti PIN sendiri dulu ke 5678, lalu admin reset ke 1234
  assert.match(await say('628222', 'GP.1234.5678'), /PIN berhasil diganti/)
  assert.ok(verifyPin('5678', db.findAgenByNohp('628222').pin_hash))
  sent.length = 0
  await say('628111', 'RPIN.RS0001.1234')
  assert.ok(sent.some((s) => s.jid === '628111@s.whatsapp.net' && /PIN RS0001 direset menjadi 1234/.test(s.text)))
  assert.ok(verifyPin('1234', db.findAgenByNohp('628222').pin_hash))
  const notice = sent.find((s) => s.jid === '628222@s.whatsapp.net')
  assert.match(notice.text, /direset menjadi 1234/)
})

test('CEK/REK: format CEK baru, mutasi tercatat; order tidak bisa dibatalkan', async () => {
  db.raw.prepare(`UPDATE agen SET saldo = 50000 WHERE nohp = '08222'`).run()
  const r = await say('628222', 'PULSA10.0811777')
  const idTrx = r.match(/^#(T\d+) /)[1]

  assert.equal(await say('628222', 'CEK'), 'Gunakan format: CEK.<nomor>')
  const cek = await say('628222', 'CEK.0811777')
  assert.match(cek, /^@\d\d\/\d\d\/\d\d\nRS0001 PULSA10\.0811777 \d\d:\d\d Pending SN: $/)
  // keterangan mutasi: kode produk + nomor tujuan (tanpa id trx)
  assert.match(await say('628222', 'REK'), /Beli PULSA10 0811777/)

  // BTL kini untuk tiket deposit; transaksi order tidak bisa dibatalkan
  assert.match(await say('628222', `BATAL.TIKET.${idTrx}`), /Tidak ada tiket pending|Tiket tidak ditemukan/)
  assert.equal(db.getTransaksi(idTrx).status, 'proses')

  finalize(db, idTrx, { status: 'gagal' })
  assert.equal(db.getTransaksi(idTrx).status, 'gagal')
  assert.equal(db.raw.prepare(`SELECT saldo FROM agen WHERE nohp = '08222'`).get().saldo, 50000)
  // webhook telat untuk baris terminal diabaikan
  assert.equal(finalize(db, idTrx, { status: 'sukses' }), null)
})

test('REK: 100 baris per pesan, sisa ke bubble berikutnya, saldo akhir di pesan terakhir', async () => {
  const mitra = db.findAgenByNohp('628222')
  db.raw.prepare(`DELETE FROM mutasi WHERE agen_id = ?`).run(mitra.id)
  for (let i = 1; i <= 130; i++) {
    db.addMutasi(mitra.id, 'debit', 1000, 0, `Beli uji ${i}`)
  }
  sent.length = 0
  await say('628222', 'REK')
  const bubbles = sent.filter((s) => s.jid === '628222@s.whatsapp.net').map((s) => s.text)
  assert.equal(bubbles.length, 2, '130 baris -> 2 bubble')
  assert.equal(bubbles[0].split('\n').length, 100)
  assert.match(bubbles[0], /Beli uji 1 -1\.000 saldo 0\n/) // urut lama -> baru
  assert.match(bubbles[0], /Beli uji 100 -1\.000 saldo 0$/)
  assert.doesNotMatch(bubbles[0], /Saldo akhir/)
  assert.equal(bubbles[1].split('\n').length, 31) // 30 baris + saldo akhir
  assert.match(bubbles[1], /Beli uji 130/)
  assert.match(bubbles[1], /Saldo akhir Rp\. /)
  db.raw.prepare(`DELETE FROM mutasi WHERE agen_id = ?`).run(mitra.id)
})

test('LAP: transaksi gagal langsung ikut tampil', async () => {
  const r = await say('628111', 'LAP')
  assert.doesNotMatch(r, /^Tgl\./)
  assert.match(r, /=Gagal/)
})

test('beli singkat tanpa BELI/PIN, bolak-balik, multi baris, multi nomor & CEK nomor (ambil terakhir)', async () => {
  await seedIcs({ code: 'XDA13', name: 'XL Data 13GB', price: 20000, type: 'xda', status: 'available', stock: 10 })
  await seedIcs({ code: 'XDA40', name: 'XL Data 40GB', price: 30000, type: 'xda', status: 'available', stock: 10 })
  db.raw.prepare(`UPDATE agen SET saldo = 200000 WHERE nohp = '08222'`).run()

  // 1) Beli singkat tunggal tanpa BELI dan tanpa PIN: KODE.TUJUAN
  icsOrders.length = 0
  const r1 = await say('628222', 'xda13.08777777')
  assert.match(r1, /^#T\d+ XDA13\.08777777 akan diproses @\d\d:\d\d\. Sisa Saldo 200\.000 - 20\.500 = 179\.500$/)
  assert.match(icsOrders[0]?.url ?? '', /\/api\/reseller\/trx$/)
  assert.equal(icsOrders[0].body.dest_number, '08777777')
  const id1 = r1.match(/^#(T\d+) /)[1]
  finalize(db, id1, { status: 'sukses', sn: 'SN-PERTAMA' })

  // 2) Format bolak-balik tunggal: TUJUAN.KODE
  const r2 = await say('628222', '08777777.xda40')
  assert.match(r2, /^#T\d+ XDA40\.08777777 akan diproses @\d\d:\d\d\. Sisa Saldo 179\.500 - 30\.500 = 149\.000$/)
  const id2 = r2.match(/^#(T\d+) /)[1]
  finalize(db, id2, { status: 'sukses', sn: 'SN-TERAKHIR' })

  // 3) CEK.TUJUAN memilih transaksi paling terakhir (id2, bukan id1) + dukung 628 <-> 08
  const cek1 = await say('628222', 'CEK.08777777')
  assert.match(cek1, /^@\d\d\/\d\d\/\d\d\nRS0001 XDA40\.08777777 \d\d:\d\d Sukses SN: SN-TERAKHIR$/)
  const cekAlt = await say('628222', 'CEK.628777777')
  assert.equal(cekAlt, cek1)

  // 4) Multi baris campuran (normal, bolak-balik, dan kode tidak ada)
  const batch = await say(
    '628222',
    'xda13.08777777\nxda999.087878767\n0887878.xda40'
  )
  const batchLines = batch.split('\n')
  assert.equal(batchLines.length, 3)
  assert.match(batchLines[0], /^#T\d+ XDA13\.08777777 akan diproses @\d\d:\d\d\./)
  assert.match(batchLines[1], /^XDA999\.087878767 GAGAL\. Produk tidak ditemukan\. Sal /)
  assert.match(batchLines[2], /^#T\d+ XDA40\.0887878 akan diproses @\d\d:\d\d\./)

  // 5) Multi nomor dipisah koma dalam 1 baris
  const multiComma = await say('628222', 'xda13.08111111,08222222')
  const commaLines = multiComma.split('\n')
  assert.equal(commaLines.length, 2)
  assert.match(commaLines[0], /^#T\d+ XDA13\.08111111 akan diproses @\d\d:\d\d\./)
  assert.match(commaLines[1], /^#T\d+ XDA13\.08222222 akan diproses @\d\d:\d\d\./)

  // 6) Teks acak bukan produk dibalas saran format
  assert.equal(
    await say('628222', 'kamar.1234567'),
    '"kamar", Format tdk dikenal. Saran : <kodeproduk>.<tujuan>.<pin> / ketik FORMAT'
  )
})

test('sensor error supplier ICS & saldo operasional habis untuk downline/uplink (+ alert ke admin)', async () => {
  const origFetch = globalThis.fetch
  await seedIcs({
    code: 'XDA38',
    name: 'XL AXIS Data 38Gb Reguler + Lokal (XDA38)',
    price: 61000,
    type: 'xda',
    status: 'available',
    stock: 10,
  })
  db.raw.prepare(`UPDATE agen SET saldo = 1911411 WHERE nohp = '08222'`).run()
  db.raw.prepare(`UPDATE agen SET saldo = 100000 WHERE nohp = '08111'`).run()

  try {
    // 1) Saldo operasional ICS habis: downline/uplink TIDAK boleh melihat kata "ICS" maupun saldo admin
    globalThis.fetch = async () => ({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({
          success: false,
          message: 'Saldo operasional tidak cukup. Saldo Anda: Rp 0, Dibutuhkan: Rp 100',
        }),
    })
    await say('628222', 'xda13.08555999')
    const mitraMsg = sent.find((m) => m.jid === '628222@s.whatsapp.net')?.text ?? ''
    assert.match(
      mitraMsg,
      /^XL Data 13GB XDA13\.08555999 GAGAL\. Sistem sedang gangguan sementara.*Sal 1\.911\.411 @\d\d:\d\d$/
    )
    assert.doesNotMatch(mitraMsg, /ICS/i)
    assert.doesNotMatch(mitraMsg, /Saldo operasional|Saldo Anda|Dibutuhkan|Rp 0|Rp 100/i)
    // saldo mitra tetap penuh (refunded)
    assert.equal(db.findAgenByNohp('628222').saldo, 1911411)
    // admin menerima peringatan saldo supplier habis
    const adminAlert = sent.find((m) => m.jid === '628111@s.whatsapp.net')?.text ?? ''
    assert.match(adminAlert, /Peringatan Saldo Supplier/)
    assert.match(adminAlert, /Saldo operasional tidak cukup/)
    assert.doesNotMatch(adminAlert, /ICS/i)

    // Admin sendiri yang transaksi tetap melihat detail aslinya
    const adminReply = await say('628111', 'xda13.08777777')
    assert.match(adminReply, /Saldo operasional tidak cukup/)

    // 2) Format persis seperti contoh user: "XDA38.085731409131 GAGAL. Nomor tujuan salah. Sal 1.911.411 @HH:MM"
    globalThis.fetch = async () => ({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ success: false, message: 'Nomor tujuan salah' }),
    })
    const errExact = await say('628222', 'XDA38.085731409131')
    assert.match(errExact, /^XL AXIS Data 38Gb Reguler \+ Lokal XDA38\.085731409131 GAGAL\. Nomor tujuan salah\. Sal 1\.911\.411 @\d\d:\d\d$/)
    assert.doesNotMatch(errExact, /ICS/i)

    // 3) Error bisnis biasa yang menyebut ICS tetap disensor untuk downline/uplink
    globalThis.fetch = async () => ({
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ success: false, message: 'Nomor tujuan tidak valid di ICS Store' }),
    })
    const errMitra = await say('628222', 'xda13.08555997')
    assert.match(errMitra, /Nomor tujuan tidak valid/)
    assert.doesNotMatch(errMitra, /ICS/i)

    // 3b) Pesan panjang ICS saat POST: "Saldo dikembalikan: —" ikut dibuang
    globalThis.fetch = async () => ({
      ok: false,
      status: 400,
      text: async () =>
        JSON.stringify({
          success: false,
          message:
            'Transaksi XDA25 ke 085731409131 (RefID:T1795652125413689) GAGAL. Nomor tujuan salah. Saldo dikembalikan: 52615 + 52000 = 104615 @2026-11-26 00:15:27',
        }),
    })
    await seedIcs({ code: 'XDA25', name: 'XL AXIS Data 25Gb', price: 52000, type: 'xda', status: 'available', stock: 10 })
    const errPanjang = await say('628222', 'xda25.085731409131')
    assert.match(errPanjang, /^XL AXIS Data 25Gb XDA25\.085731409131 GAGAL\. Nomor tujuan salah\. Sal [\d.]+ @\d\d:\d\d$/)
    assert.doesNotMatch(errPanjang, /RefID|Saldo dikembalikan|Transaksi XDA25 ke/)

    // 3c) "Transaksi gagal diproses" bukan alasan berguna: cukup "Silakan coba
    // lagi nanti", dan label ICS tidak boleh muncul di jalur admin maupun mitra.
    const rawDiproses =
      'Transaksi SM0 ke 6281804291973 (RefID:T1795927370470486) GAGAL. Transaksi gagal diproses. Silakan coba lagi nanti. Saldo dikembalikan: 3530 + 49000 = 52530 @2026-11-29 04:42:57'
    assert.equal(cleanSupplierReason(rawDiproses, { forMitra: true }), 'Silakan coba lagi nanti.')
    assert.equal(cleanSupplierReason(rawDiproses), 'Silakan coba lagi nanti.')
    assert.equal(cleanSupplierReason('ICS: Transaksi diproses. Silakan coba lagi nanti.', { forMitra: true }), 'Silakan coba lagi nanti.')
    assert.doesNotMatch(cleanSupplierReason('ICS: Transaksi diproses. Silakan coba lagi nanti.'), /ICS/i)
  } finally {
    globalThis.fetch = origFetch
  }

  // 4) Gagal dari poll (bukan POST): pesan supplier panjang diringkas jadi satu baris
  const beli = await say('628222', 'XDA38.085731409131')
  const idTrx = beli.match(/^#(T\d+) /)[1]
  const done = finalize(db, idTrx, {
    status: 'gagal',
    reason: `Transaksi XDA38 ke 085731409131 (RefID:${idTrx}) GAGAL. Nomor tujuan salah.`,
  })
  const text = settledText({ ...done, at: new Date() })
  assert.match(text, /^XL AXIS Data 38Gb Reguler \+ Lokal XDA38\.085731409131 GAGAL\. Nomor tujuan salah\. Sal [\d.]+ @\d\d:\d\d$/)
  assert.doesNotMatch(text, /RefID|Transaksi XDA38 ke/)

  // 5) Poll gagal tanpa alasan jelas: pakai alasan umum, bukan "Saldo dikembalikan"
  const beli2 = await say('628222', 'XDA38.085731409132')
  const idTrx2 = beli2.match(/^#(T\d+) /)[1]
  const done2 = finalize(db, idTrx2, {
    status: 'gagal',
    reason: `Transaksi XDA38 ke 085731409132 (RefID:${idTrx2}) GAGAL. Saldo dikembalikan: 61000 + 0 = 61000 @2026-11-26 00:15:27`,
  })
  const text2 = settledText({ ...done2, at: new Date() })
  assert.match(
    text2,
    /^XL AXIS Data 38Gb Reguler \+ Lokal XDA38\.085731409132 GAGAL\. Silakan dicoba kembali nanti\. Sal [\d.]+ @\d\d:\d\d$/
  )
  assert.doesNotMatch(text2, /Saldo dikembalikan|RefID/)
})

test('super admin: SESIBUAT + SESI + LAPTRX lintas session', async () => {
  await say('628111', 'SESIBUAT.toko2.628555.62856429274736.Toko Dua')
  const mk = sent.find((s) => /terdaftar/.test(s.text))?.text ?? ''
  assert.match(mk, /Session \*toko2\* terdaftar/)
  assert.match(mk, /Menyambungkan/)
  // pairing code diumumkan balik ke chat super admin via notify(text)
  assert.ok(runtimeCalls.some((c) => c.id === 'toko2'), 'runtime.startSession dipanggil')
  assert.ok(
    sent.some((s) => s.jid === '628111@s.whatsapp.net' && s.text === 'KODE PAIRING toko2'),
    'pairing code harus terkirim ke chat owner dengan text valid'
  )

  const list = await say('628111', 'SESI')
  assert.match(list, /toko2/)
  assert.match(list, /0856429274736/)

  // seed a transaction in toko2 directly through its DB
  const sdb = openDb(join(dir, 'sessions', 'toko2.sqlite'))
  const admin = sdb.findAgenByNohp('628555')
  assert.ok(admin, 'admin toko2 di-seed')
  openKatalogDb(process.env.KATALOG_PATH).upsertKatalog({
    kode: 'KUOTA',
    nama: 'Kuota',
    hargaModal: 10000,
    kategori: 'KUOTA',
    status: 'available',
    stok: 10,
  })
  sdb.upsertProdukIcs({ code: 'KUOTA', name: 'Kuota', price: 10000, type: 'kuota', status: 'available', stock: 10 })
  sdb.createAgen({ nama: 'M', kota: '', nohp: '628666', seniorId: admin.id, markup: 500, pin: '1234' })
  sdb.raw.prepare(`UPDATE agen SET saldo = 50000 WHERE nohp = '08666'`).run()
  sdb.tx(() => {
    const p = sdb.effectivePrice(sdb.findAgenByNohp('628666').id, 'KUOTA')
    sdb.addSaldo(sdb.findAgenByNohp('628666').id, -p.hargaEfektif)
    sdb.insertTransaksi({
      idTrx: 'TTEST1',
      agenId: sdb.findAgenByNohp('628666').id,
      produkId: p.id,
      produkKode: p.kode,
      tujuan: '0812',
      hargaModal: p.harga_modal,
      markupAdmin: p.adminMarkup,
      markupTotal: p.markupTotal,
      hargaEfektif: p.hargaEfektif,
      komisiDibagikan: [],
      status: 'sukses',
    })
  })
  sdb.close()

  const lap = await say('628111', 'LAPTRX.toko2.BULAN')
  assert.match(lap, /\*Transaksi toko2\*/)
  assert.match(lap, /Trx: 1/)
  assert.match(lap, /KUOTA/)
})

test('super admin nomor asing tetap ditolak', async () => {
  const r = await say('628999', 'SESI')
  assert.equal(r, 'Anda bukan mitra kami')
})

test('super admin: SESIBUAT wajib NOMORWA + admin beda dengan nomor bot', async () => {
  const noWa = await say('628111', 'SESIBUAT.toko4.628555')
  assert.match(noWa, /SESIBUAT\.<id>\.<nomoradmin>\.<nomorwa>/)

  const same = await say('628111', 'SESIBUAT.toko4.628555123.628555123')
  assert.match(same, /tidak boleh sama/)
  assert.ok(!(await say('628111', 'SESI')).includes('toko4'), 'session tidak terdaftar')
})

test('onboarding: prompt apikey dikirim ke nomor admin, bukan nomor bot', async () => {
  // Test berjalan berurutan dan katalog global dipakai bersama: pakai katalog
  // kecil buatan sendiri supaya hitungan tidak bergantung test sebelumnya.
  const origFetch = globalThis.fetch
  const seed = [
    { code: 'P1', name: 'P1', price: 1000, type: 'pulsa', status: 'available', stock: 5 },
    { code: 'P2', name: 'P2', price: 2000, type: 'pulsa', status: 'unavailable', stock: 0 },
  ]
  // Katalog global: sinkronkan ke fake ICS kecil ini sebelum onboarding membaca
  // hitungannya (runOnboarding sendiri tidak menarik katalog).
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/products?type=all')) {
      // Katalog publik tetap terbuka untuk key salah; cek key memakai endpoint reseller.
      if (opts.headers?.Authorization) {
        if (!/Bearer .*ok$/.test(opts.headers.Authorization)) {
          return { ok: false, status: 401, text: async () => JSON.stringify({ success: false, message: 'API key tidak valid' }) }
        }
      }
      const rows = seed.map((p) => ({
        kode_produk: p.code,
        nama_produk: p.name,
        harga_final: p.price,
        tipe: p.type,
        stok: p.stock,
        gangguan: p.status === 'available' ? 0 : 1,
      }))
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            type: 'all',
            data: { ready: rows.filter((r) => r.gangguan === 0), empty: rows.filter((r) => r.gangguan !== 0) },
          }),
      }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: {} }) }
  }
  try {
    resetCatalogCache()
    await ensureFreshCatalog(db, { ttlMs: 0, syncMirrors: false })
  const { runOnboarding } = await import('../src/apikey.js')
  const { createSession } = await import('../src/registry.js')
  const pushed = []
  const notify = (jid, text) => pushed.push({ jid, text })

  await say('628111', 'SESIBUAT.toko9.628997.6289980000.Toko Sembilan')
  await runOnboarding(logger, 'toko9', notify)
  assert.equal(pushed[0].jid, '628997@s.whatsapp.net')
  assert.match(pushed[0].text, /API Key server belum diisi/)
  // bot's own number never receives the prompt
  assert.ok(!pushed.some((p) => p.jid.startsWith('6289980000')))

  // legacy misconfigured session (admin == bot): onboarding must not message itself
  pushed.length = 0
  createSession({ id: 'toko_bad', label: 'Bad', adminNohp: '6284440000', pairingPhone: '6284440000', status: 'on' })
  await runOnboarding(logger, 'toko_bad', notify)
  assert.equal(pushed.length, 0)

  // sesi yang sudah punya apikey & produk -> pesan siap (dengan jumlah tersimpan & online) hanya dikirim sekali
  const db9 = openDb(join(dir, 'sessions', 'toko9.sqlite'))
  db9.setSetting('ics_apikey', '816c461e02197c4650f8c4cf393753ab8195309628b2b94619c60f271d8e0aok')
  db9.close()

  // Hitungan produk = katalog global (satu sumber semua sesi) = seed di atas.
  const nCatalog = seed.length
  const nOnline = seed.filter((p) => p.status === 'available').length

  pushed.length = 0
  await runOnboarding(logger, 'toko9', notify)
  assert.equal(pushed.length, 1)
  assert.match(pushed[0].text, /\*Sesi toko9 siap\.\*/)
  assert.match(pushed[0].text, /Produk: \d+ tersimpan/)

  // panggilan berikutnya (reconnect/restart) tidak lagi mengirim pesan siap
  pushed.length = 0
  await runOnboarding(logger, 'toko9', notify)
  assert.equal(pushed.length, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('gate apikey: admin tanpa key di-prompt terus, key salah ditolak, key benar tersimpan', async () => {
  // Test berurutan memakai katalog global bersama: pakai katalog kecil sendiri.
  const origFetch = globalThis.fetch
  const seed = [
    { code: 'P1', name: 'P1', price: 1000, type: 'pulsa', status: 'available', stock: 5 },
    { code: 'P2', name: 'P2', price: 2000, type: 'pulsa', status: 'unavailable', stock: 0 },
  ]
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes('/api/products?type=all')) {
      // Katalog publik tetap terbuka untuk key salah; cek key memakai endpoint reseller.
      if (opts.headers?.Authorization && !/Bearer .*ok$/.test(opts.headers.Authorization)) {
        return { ok: false, status: 401, text: async () => JSON.stringify({ success: false, message: 'API key tidak valid' }) }
      }
      const rows = seed.map((p) => ({
        kode_produk: p.code,
        nama_produk: p.name,
        harga_final: p.price,
        tipe: p.type,
        stok: p.stock,
        gangguan: p.status === 'available' ? 0 : 1,
      }))
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            type: 'all',
            data: { ready: rows.filter((r) => r.gangguan === 0), empty: rows.filter((r) => r.gangguan !== 0) },
          }),
      }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: seed }) }
  }
  try {
    const { getCommand } = await import('../src/commands/registry.js')
    const { parsePpob } = await import('../src/parse.js')
    // session baru: admin 628777 (bukan OWNERS) -> kena gate onboarding
    await say('628111', 'SESIBUAT.toko3.628777.628777888.Toko Tiga')
    const sdb = openDb(join(dir, 'sessions', 'toko3.sqlite'))
    const shopHandlers = {}
    const shopSent = []
    const shopClient = {
      on: (ev, fn) => (shopHandlers[ev] = fn),
      message: { send: async (jid, text) => (shopSent.push({ jid, text }), { id: 'y' }) },
    }
    attachHandlers(shopClient, 'toko3', logger, fakeRuntime)
    const sayShop = async (text) => {
      shopSent.length = 0
      await shopHandlers.message({
        key: { remoteJid: '628777@s.whatsapp.net', fromMe: false },
        message: { conversation: text },
      })
      return shopSent[shopSent.length - 1]?.text
    }

    // perintah uang diblokir, diganti prompt singkat
    assert.match(await sayShop('SAL'), /API Key server belum diisi/)
    assert.match(await sayShop('BELI.PULSA10.0812'), /API Key server belum diisi/)
    // info/menu tetap boleh
    assert.doesNotMatch(await sayShop('format'), /API Key server belum diisi/)

    // key salah format -> prompt lagi
    assert.match(await sayShop('APIKEY.salah'), /API Key server belum diisi/)

    // Cek key = tarikan katalog publik (/api/products?type=all) yang menyertakan
    // Authorization: Bearer KEY. Fake ICS membalas 401 untuk key selain *ok.
    const badHex = '816c461e02197c4650f8c4cf393753ab8195309628b2b94619c60f271d8e0cc6'
    const badReply = await sayShop(`APIKEY.${badHex}`)
    assert.match(badReply, /API key belum benar/)
    assert.equal(sdb.getSetting('ics_apikey'), undefined)

    // key benar (hex 64-karakter, mock menerima yang berakhiran "ok") -> tersimpan
    // + sinkron katalog + pesan siap sekali
    const goodHex1 = '816c461e02197c4650f8c4cf393753ab8195309628b2b94619c60f271d8e0aok'
    const readyMsg = await sayShop(goodHex1)
    assert.match(readyMsg, /\*Sesi toko3 siap\.\*/)
    // Hitungan "Produk:" = katalog global bersama (bisa memuat sisa test lain).
    assert.match(readyMsg, /Produk: \d+ tersimpan \(\d+ online\)/)
    assert.match(readyMsg, /Status transaksi dicek otomatis; cek manual dengan CEK\./)
    assert.doesNotMatch(readyMsg, /Webhook/)
    assert.equal(sdb.getSetting('ics_apikey'), goodHex1)
    assert.equal(sdb.getSetting('ready_notified'), '1')
    // Mirror `produk` sesi hanya memuat baris yang sudah ada (markup pemiliknya).
    assert.equal(sdb.listProduk().length, 0)

    // reconnect / restart setelah siap -> runOnboarding TIDAK mengirim ulang pesan siap
    const { runOnboarding } = await import('../src/apikey.js')
    const pushedAgain = []
    await runOnboarding(logger, 'toko3', (jid, text) => pushedAgain.push({ jid, text }))
    assert.equal(pushedAgain.length, 0, 'pesan siap tidak boleh muncul ulang saat reconnect')

    // APIKEY kedua diterima command APIKEY (key sudah tersimpan, bukan gate lagi)
    const goodHex2 = '816c461e02197c4650f8c4cf393753ab8195309628b2b94619c60f271d8e0bok'
    assert.match(await sayShop(`APIKEY.${goodHex2}`), /API key tersimpan\. Produk: \d+ tersimpan \(\d+ online\)/)
    assert.equal(sdb.getSetting('ics_apikey'), goodHex2)

    // setelah ada key, SAL & LPRDK tidak lagi di-prompt
    assert.doesNotMatch(await sayShop('SAL'), /API Key server belum diisi/)
    assert.match(await sayShop('LPRDK'), /P1/)
    sdb.close()
  } finally {
    globalThis.fetch = origFetch
  }
})

test('utilitas owner: STATUS / CMD / ENV', async () => {
  const prevStarted = process.env.SUPERVISOR_STARTED_AT
  process.env.SUPERVISOR_STARTED_AT = String(Date.now() - (2 * 3_600_000 + 15 * 60_000))
  const st = await say('628111', 'STATUS')
  if (prevStarted === undefined) delete process.env.SUPERVISOR_STARTED_AT
  else process.env.SUPERVISOR_STARTED_AT = prevStarted
  assert.match(st, /\*Status Server\*/)
  assert.match(st, /Uptime proses: 2j 15m/)
  assert.match(st, /Node: v\d+/)

  const cmd = await say('628111', 'CMD')
  assert.match(cmd, /• status — Owner: status proses & server/)
  assert.match(cmd, /• beli — /)
  assert.match(cmd, /• restart — /)
  assert.doesNotMatch(cmd, /ICS/i)

  const env = await say('628111', 'ENV')
  assert.match(env, /\*Config\*/)
  assert.match(env, /Owners: 6281\*\*\*/) // masked
  assert.doesNotMatch(env, /628111/)
})

test('utilitas owner: SESSIONS + RESTART memakai runtime', async () => {
  fakeRuntime.clients.set('toko2', {})
  const s = await say('628111', 'SESSIONS')
  assert.match(s, /\*Sessions:\*/)
  assert.match(s, /• toko2 — 🟢 live/)
  assert.match(s, /admin 08555/)

  runtimeCalls.length = 0
  const r = await say('628111', 'RESTART.toko2')
  assert.match(r, /di-restart/)
  assert.ok(runtimeCalls.some((c) => c.id === 'toko2' && c.stop), 'stopSession dipanggil')
  assert.ok(runtimeCalls.some((c) => c.id === 'toko2' && !c.stop), 'startSession dipanggil')
})

test('bootstrap QR: sesi owner tampil sebagai owner di SESI/SESSIONS dan bisa di-adopsi SESIBUAT', async () => {
  // Default bootstrap session adalah 'owner' saat env SESSIONS/DEFAULT_SESSION kosong.
  const { isBootstrapSession, isOwnerSession, createSession, getSession } = await import('../src/registry.js')
  const { store } = await import('../src/store.js')
  delete process.env.SESSIONS
  delete process.env.DEFAULT_SESSION
  assert.ok(isBootstrapSession('owner'), 'default bootstrap session adalah owner')

  // Simulasi bootstrap: baris registry dibuat saat auth_paired (sesi owner, tanpa admin toko).
  process.env.SESSIONS = 'pusat'
  assert.ok(isBootstrapSession('pusat'), 'pusat adalah bootstrap session')

  createSession({ id: 'pusat', label: 'Owner (QR)', adminNohp: '', pairingPhone: '', waNohp: '6281230999', status: 'on' })
  assert.ok(isOwnerSession(getSession('pusat')), 'sesi bootstrap tanpa admin adalah sesi owner')

  // Di SESI & SESSIONS, sesi bootstrap tampil sebagai owner (bukan admin)
  const sesiList = await say('628111', 'SESI')
  assert.match(sesiList, /• pusat — (?:owner 08111 — WA 081230999 — on — |🟡 on \(belum live\) — owner 08111 — WA 081230999 — )Owner \(QR\)/)
  const sessionsList = await say('628111', 'SESSIONS')
  assert.match(sessionsList, /• pusat — .* — owner 08111 — WA 081230999 — Owner \(QR\)/)

  const k = new Uint8Array(32)
  await store.session('pusat').auth.save({
    noiseKeyPair: { pubKey: k, privKey: k },
    registrationInfo: { registrationId: 1, identityKeyPair: { pubKey: k, privKey: k } },
    signedPreKey: { keyId: 1, keyPair: { pubKey: k, privKey: k }, signature: new Uint8Array(64) },
    advSecretKey: k,
    meJid: '6281230999@s.whatsapp.net',
  })

  // owner adopt: admin = owner, WA = nomor bot pusat (beda dari admin)
  await say('628111', 'SESIBUAT.pusat.628111.6281230999.Pusat')
  const row = getSession('pusat')
  assert.equal(row.admin_nohp, '08111')
  assert.equal(row.pairing_phone, '081230999')
  assert.ok(!isOwnerSession(row), 'setelah diadopsi jadi sesi admin, bukan lagi owner-only')
  assert.ok(runtimeCalls.some((c) => c.id === 'pusat'), 'connect dipanggil untuk sesi teradopsi')
  // kredensial bootstrap tidak boleh terhapus saat adopsi
  const creds = await store.session('pusat').auth.load()
  assert.equal(creds?.meJid, '6281230999@s.whatsapp.net')

  // guard: sesi utama tidak boleh dinonaktifkan atau dihapus
  runtimeCalls.length = 0
  assert.match(await say('628111', 'SESIOFF.pusat'), /tidak boleh dinonaktifkan/)
  assert.match(await say('628111', 'SESIHAPUS.pusat'), /tidak boleh dihapus/)
  assert.ok(!runtimeCalls.some((c) => c.id === 'pusat' && c.stop), 'stopSession tidak boleh dipanggil untuk sesi utama')
  assert.ok(getSession('pusat'), 'sesi utama tetap ada di registry')

  delete process.env.SESSIONS
})

test('utilitas owner jalan di session tanpa agen owner (nomor pusat)', async () => {
  // Mirip sesi pusat sebelum adopsi: OWNERS ada, tanpa baris agen di DB sesi.
  const h = {}
  const c = { on: (ev, fn) => (h[ev] = fn), message: { send: async (jid, text) => (sent.push({ jid, text }), { id: 'p' }) } }
  const { openDb: open } = await import('../src/db.js')
  open(join(dir, 'sessions', 'kosong.sqlite')).close()
  attachHandlers(c, 'kosong', logger, fakeRuntime)
  sent.length = 0
  await h.message({ key: { remoteJid: '628111@s.whatsapp.net', fromMe: false }, message: { conversation: 'STATUS' } })
  assert.match(last(), /\*Status Server\*/)

  sent.length = 0
  await h.message({ key: { remoteJid: '628111@s.whatsapp.net', fromMe: false }, message: { conversation: 'SESSIONS' } })
  assert.match(last(), /\*Sessions:\*/)

  sent.length = 0
  await h.message({ key: { remoteJid: '628111@s.whatsapp.net', fromMe: false }, message: { conversation: 'format' } })
  // session ini tak punya agen owner: perintah non-owner jatuh ke menu super admin
  assert.match(last(), /^Topup Saldo:/)

  // perintah tak dikenal: tidak diam, menu super admin
  sent.length = 0
  await h.message({ key: { remoteJid: '628111@s.whatsapp.net', fromMe: false }, message: { conversation: 'apa ini' } })
  assert.match(last(), /^Topup Saldo:/)
})

test('utilitas owner ditolak untuk mitra', async () => {
  assert.equal(await say('628222', 'STATUS'), 'Khusus owner')
  assert.equal(await say('628222', 'ENV'), 'Khusus owner')
  assert.equal(await say('628222', 'RESTART.toko2'), 'Khusus owner')
})

test('nomor yang didaftarkan tanpa 0/62 tetap ditemukan (kasus FUAD)', async () => {
  const { openDb: open } = await import('../src/db.js')
  const sdb = open(join(dir, 'sessions', 'nohpvar.sqlite'))
  sdb.createAgen({ nama: 'Lama', kota: '', nohp: '85940800009', seniorId: null, markup: 0, pin: '1234' })
  assert.equal(sdb.findAgenByNohp('6285940800009')?.nama, 'Lama')
  assert.equal(sdb.findAgenByNohp('085940800009')?.nama, 'Lama')
  sdb.close()
})

test('PRD: DAFTAR/REG spasi, MARKUP, GP/UN, AWA/HWA/LIST, HAPUS, command lama ditolak', async () => {
  sent.length = 0
  await say('628111', 'DAFTAR.Budi Santoso.Jl Melati No 5.628701.1234')
  const ack = sent.find((s) => s.jid === '628111@s.whatsapp.net')
  assert.match(ack.text, /^Mitra baru: Budi Santoso \(RS\d+\) 08701 berhasil ditambahkan sebagai uplink Anda\.$/)
  const budi = db.findAgenByNohp('628701')
  assert.equal(budi.kota, 'Jl Melati No 5')
  assert.equal(budi.markup, 0)
  const welcome = sent.find((s) => s.jid === '628701@s.whatsapp.net')
  assert.match(welcome.text, new RegExp(`Kode Agen anda adalah ${budi.kode}, PIN: 1234, Saldo sekarang 0`))
  assert.equal(await say('628111', 'DAFTAR.X.Y.628702.9999'), 'PIN salah')

  sent.length = 0
  await say('628111', `REG.Siti Aminah.Jl Mawar 2.628702.750.1234`)
  assert.match(sent.find((s) => s.jid === '628111@s.whatsapp.net').text, /^Mitra baru: Siti Aminah \(RS\d+\) 08702/)
  const siti = db.findAgenByNohp('628702')
  assert.equal(siti.markup, 750)

  assert.match(await say('628111', `MARKUP.${budi.kode}.600.1234`), /Markup RS\d+ diubah menjadi 600\./)
  assert.equal(db.findAgenByNohp('628701').markup, 600)
  assert.equal(await say('628111', `MARKUP.${budi.kode}.600.9999`), 'PIN salah')

  assert.equal(await say('628701', 'GP.9999.5678'), 'PIN salah')
  assert.equal(await say('628701', 'GP.1234.5678'), 'PIN berhasil diganti.')
  assert.equal(await say('628701', 'UN.Budi Baru.1234'), 'PIN salah')
  assert.equal(await say('628701', 'UN.Budi Baru.5678'), 'Nama diubah menjadi "Budi Baru".')

  assert.match(await say('628701', 'AWA.628703.5678'), /Nomor 08703 ditambahkan/)
  assert.equal(await say('628701', 'LIST'), `LIST ${budi.kode}-Budi Baru:\n08701\n08703`)
  assert.match(await say('628701', 'HWA.628703.5678'), /Nomor 08703 dihapus/)
  assert.equal(await say('628701', 'HWA.628703.5678'), 'Nomor paralel tidak ditemukan')

  assert.match(await say('628111', `HAPUS.${siti.kode}.1234`), /dihapus\./)
  assert.equal(db.findAgenByNohp('628702'), undefined)
  for (const cmd of ['MPN', 'LMPN', 'AKTIF', 'GPN', 'TNO', 'HNO', 'LNO', 'BTIKET', 'TSAL', 'MKP', 'CS', 'CS.halo']) {
    assert.match(await say('628222', cmd), /Format tdk dikenal\./, cmd)
  }
})

test('PRD: ADD/TRANS/BATALTRANS penyewa, REK2, REK.tgl/LAP.tgl invalid dan valid', async () => {
  const admin = db.findAgenByNohp('628111')
  db.setSaldoKomisi(admin.id, 100000, admin.komisi)
  await say('628111', 'DAFTAR.Transfer Target.Kota.628704.1234')
  const tgt = db.findAgenByNohp('628704')
  const tk = tgt.kode

  assert.equal(await say('628111', `ADD.${tk}.1000.9999`), 'PIN salah')
  assert.equal(await say('628111', 'ADD.ADM001.1000.1234'), 'Bukan downline Anda')
  assert.match(await say('628111', `ADD.${tk}.0.1234`), /Nominal harus bilangan bulat > 0/)
  sent.length = 0
  await say('628111', `ADD.${tk}.10.000.1234`)
  const addAck = sent.find((s) => s.jid === '628111@s.whatsapp.net')
  assert.match(addAck.text, new RegExp(`Transfer 10\\.000 ke ${tk} berhasil\\. Saldo Anda: 90\\.000\\.`))
  assert.equal(db.findAgenById(tgt.id).saldo, 10000)
  assert.ok(sent.some((s) => s.jid === '628704@s.whatsapp.net' && /Saldo Anda bertambah 10\.000 dari ADM001/.test(s.text)))

  sent.length = 0
  await say('628111', `TRANS.${tk}.5.000.modal usaha.1234`)
  assert.match(sent.find((s) => s.jid === '628111@s.whatsapp.net').text, new RegExp(`Transfer 5\\.000 ke ${tk} berhasil`))
  assert.ok(sent.some((s) => s.jid === '628704@s.whatsapp.net' && /\(modal usaha\)/.test(s.text)))
  assert.equal(db.findAgenById(tgt.id).saldo, 15000)

  assert.match(await say('628111', `BATALTRANS.${tk}.5.000.1234`), /dibatalkan\. Saldo Anda: 90\.000\./)
  assert.equal(db.findAgenById(tgt.id).saldo, 10000)
  assert.equal(await say('628111', `BATALTRANS.${tk}.5.000.1234`), 'Transfer tidak ditemukan')

  await say('628111', `ADD.${tk}.3.000.1234`)
  const adminSaldo = db.findAgenById(admin.id).saldo
  db.setSaldoKomisi(tgt.id, 0, db.findAgenById(tgt.id).komisi)
  assert.match(await say('628111', `BATALTRANS.${tk}.3.000.1234`), new RegExp(`Saldo ${tk} tidak cukup`))
  assert.equal(db.findAgenById(admin.id).saldo, adminSaldo)

  const rek2 = await say('628704', 'REK2')
  assert.match(rek2, /Transfer dari ADM001 \(modal usaha\) \+5\.000 saldo 15\.000/)
  assert.doesNotMatch(rek2, /Beli /)

  assert.match(await say('628111', 'REK.31-02-2026'), /^Tanggal tidak valid\. Gunakan format DD, DD-MM-YYYY, atau DD\/MM\/YYYY/)
  assert.match(await say('628111', 'LAP.31-02-2026'), /^Tanggal tidak valid/)
  assert.match(await say('628111', 'LAP.99'), /^Tanggal tidak valid/)
  const w = new Date(Date.now() + 7 * 60 * 60 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  const dd = p(w.getUTCDate())
  const header = `Tgl. ${dd}/${p(w.getUTCMonth() + 1)}/${String(w.getUTCFullYear()).slice(-2)}`
  const lap = await say('628222', `LAP.${dd}`)
  assert.match(lap, new RegExp(`^${header.replace(/[.]/g, '\\.')}\\n`))
  assert.match(lap, / Rp[\d.]+ @\d\d\/\d\d \d\d:\d\d:\d\d =(Sukses|Gagal)/)
  assert.doesNotMatch(lap, /Omzet:|Modal:|Komisi|Level/)
})

test('PRD: SD/CEKMARKUP/CMP dan fallback MP > MP2 > umum, TUKAR sebagian', async () => {
  await say('628111', 'DAFTAR.Cek Markup.Kota.628705.1234')
  const t = db.findAgenByNohp('628705')
  assert.match(await say('628111', `MARKUP.${t.kode}.400.1234`), /400/)
  assert.match(await say('628111', `MP.${t.kode}.PULSA10=1200.1234`), /1\.200/)

  const sd = await say('628111', `SD.${t.kode}`)
  assert.equal(sd, `Downline Anda Cek Markup, ID ${t.kode}, Upline ADM001, Saldo 0`)
  assert.doesNotMatch(sd, /Level/)
  const cm = await say('628111', `CEKMARKUP.${t.kode}.1234`)
  assert.match(cm, /Markup Umum: 400/)
  assert.doesNotMatch(cm, /Level/)

  const cmp = await say('628111', `CMP.${t.kode}.PULSA10.1234`)
  assert.match(cmp, /Markup: 1\.200/)
  assert.match(cmp, /Sumber: MP/)
  assert.match(cmp, /Harga Upline: 9\.500/)
  assert.match(cmp, /Harga Downline: 10\.700/)
  assert.match(await say('628111', `CMP.${t.kode}.1234`), new RegExp(`Semua Markup\\n${t.kode} Cek Markup\\nPULSA10: 1\\.200`))

  await say('628111', 'MP2.PULSA10=700.1234')
  await say('628111', `DELMP.${t.kode}.PULSA10.1234`)
  const fbMp2 = await say('628111', `CMP.${t.kode}.PULSA10.1234`)
  assert.match(fbMp2, /Markup: 700/)
  assert.match(fbMp2, /Sumber: MP2/)
  assert.match(fbMp2, /Harga Downline: 10\.200/)

  await say('628111', 'DELMP3.PULSA10.1234')
  const fbUmum = await say('628111', `CMP.${t.kode}.PULSA10.1234`)
  assert.match(fbUmum, /Markup: 400/)
  assert.match(fbUmum, /Sumber: Markup Umum/)
  assert.match(fbUmum, /Harga Downline: 9\.900/)
  assert.match(await say('628111', `CMP.${t.kode}.1234`), /^Tidak ada data\. Saldo [\d.]+\.$/)

  db.setSaldoKomisi(t.id, 0, 5000)
  assert.equal(await say('628705', 'TUKAR.1.000.9999'), 'PIN salah')
  assert.match(await say('628705', 'TUKAR.9.000.1234'), /Komisi Anda hanya 5\.000/)
  assert.equal(db.findAgenById(t.id).komisi, 5000)
  assert.equal(await say('628705', 'TUKAR.2.000.1234'), 'Sejumlah 2.000 telah ditambahkan ke saldo Anda.')
  assert.equal(db.findAgenById(t.id).saldo, 2000)
  assert.equal(db.findAgenById(t.id).komisi, 3000)
  assert.equal(await say('628705', 'TUKAR'), 'Sejumlah 3.000 telah ditambahkan ke saldo Anda.')
  assert.equal(db.findAgenById(t.id).saldo, 5000)
  assert.equal(db.findAgenById(t.id).komisi, 0)
})

test('PRD: LAPPUSAT jalan untuk owner, LAPICS lama dihapus, non-owner ditolak', async () => {
  const out = await say('628111', 'LAPPUSAT')
  assert.match(out, /^\*Laporan Bot hari ini /)
  assert.match(out, /Belum ada transaksi di rentang ini\.|Per akun/)
  assert.match(await say('628111', 'LAPPUSAT.BULAN'), /^\*Laporan Bot \d{4}-\d{2}/)
  assert.match(await say('628222', 'LAPICS'), /Format tdk dikenal\./)
  assert.match(await say('628222', 'LAPPUSAT'), /Format tdk dikenal\./)
})

test('PRD: balasan command utama tanpa teks ICS', async () => {
  const cmds = ['SAL', 'FORMAT', 'FORMAT2', 'FORMAT3', 'FORMAT4', 'FORMAT5', 'FORMAT6', 'FORMAT7', 'FORMAT8', 'FORMAT9', 'FORMAT10', 'LPRDK', 'LAP', 'REK', 'REK2', 'LIST', 'CEK.089999', 'TIKET', 'QRIS', 'LAPPUSAT']
  for (const c of cmds) {
    const r = await say('628111', c)
    assert.doesNotMatch(r ?? '', /ICS/, c)
  }
  for (const c of ['SAL', 'CH.PULSA10', 'LAP', 'REK', 'TIKET.50000', 'QRIS.50000']) {
    const r = await say('628222', c)
    assert.doesNotMatch(r ?? '', /ICS/, c)
  }
})

after(() => {
  db.close()
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Windows keeps temp DB handles briefly; the dir is disposable.
  }
})
