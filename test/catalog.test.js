import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

const dir = mkdtempSync(join(tmpdir(), 'catalog-test-'))
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.KATALOG_PATH = join(dir, 'katalog.sqlite')

const { openDb, openKatalogDb } = await import('../src/db.js')
const { ensureFreshCatalog, resetCatalogCache, syncAllSessions, syncCatalog } = await import('../src/catalog.js')

// File katalog dibuat lebih dulu: openDb() meng-ATTACH path ini.
openKatalogDb(process.env.KATALOG_PATH)

// TTL diambil dari env kalau ada; test butuh TTL eksplisit 0 supaya tidak
// bergantung pada .env mesin yang menjalankan.
process.env.PRODUCT_CACHE_TTL_SEC = '0'

let fetchCalls = 0
let ready = []
let empty = []
let failNext = false
let fetchDelayMs = 0

const origFetch = globalThis.fetch
globalThis.fetch = async () => {
  fetchCalls += 1
  if (fetchDelayMs > 0) await new Promise((r) => setTimeout(r, fetchDelayMs))
  if (failNext) {
    return { ok: false, status: 500, text: async () => JSON.stringify({ success: false, message: 'ICS down' }) }
  }
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ success: true, data: { ready, empty } }),
  }
}

const prod = (kode, harga, { stok = 5, gangguan = 0, tipe = 'XDA' } = {}) => ({
  kode_produk: kode,
  nama_produk: kode,
  harga_final: harga,
  tipe,
  type: tipe.toLowerCase(),
  stok,
  gangguan,
})

// Jam logis yang selalu maju: kolom `updated_at` beresolusi milidetik, jadi
// dua sync berurutan harus diberi jarak walau test berjalan < 1 ms.
let clock = Date.now()
const now = () => clock
const tick = (ms = 1_000) => (clock += ms)

test('TTL global: hit dalam 60 dtk tidak fetch ulang, miss setelah TTL menarik status terbaru', async () => {
  const db = openDb(join(dir, 'sessions', 'shop1.sqlite'))
  db.createAgen({ nama: 'Admin', kota: '', nohp: '628111', seniorId: null, markup: 0, pin: '1234' })

  resetCatalogCache()
  fetchCalls = 0
  ready = [prod('XDA40', 76000)]
  empty = []

  tick(100_000)
  const r1 = await ensureFreshCatalog(db, { ttlMs: 60_000, now, syncMirrors: false })
  assert.equal(r1.synced, true)
  assert.equal(fetchCalls, 1)
  assert.equal(db.effectivePrice(1, 'XDA40').status_supplier, 'available')

  tick(30_000)
  ready = []
  empty = [prod('XDA40', 77000, { stok: 0, gangguan: 1 })]
  const r2 = await ensureFreshCatalog(db, { ttlMs: 60_000, now, syncMirrors: false })
  assert.equal(r2.synced, false)
  assert.equal(r2.fresh, true)
  assert.equal(fetchCalls, 1)
  assert.equal(db.effectivePrice(1, 'XDA40').status_supplier, 'available')

  tick(31_000)
  const r3 = await ensureFreshCatalog(db, { ttlMs: 60_000, now, syncMirrors: false })
  assert.equal(r3.synced, true)
  assert.equal(fetchCalls, 2)
  const p = db.effectivePrice(1, 'XDA40')
  assert.equal(p.status_supplier, 'gangguan')
  assert.equal(p.harga_modal, 77000)
  db.close()
})

test('single-flight: 5 panggilan paralel saat cache basi hanya memicu 1 request ICS', async () => {
  const db = openDb(join(dir, 'sessions', 'shop2.sqlite'))
  resetCatalogCache()
  clock += 120_000
  fetchCalls = 0
  fetchDelayMs = 40
  failNext = false
  ready = [prod('PULSA10', 9500)]
  empty = []
  // `now` hanya menentukan kesegaran (kolom updated_at pakai jam nyata, jadi
  // dua sync berturut-turut tidak boleh tampak "stale" karena selisih ms).
  const results = await Promise.all(
    Array.from({ length: 5 }, () => ensureFreshCatalog(db, { ttlMs: 60_000, now, syncMirrors: false }))
  )
  fetchDelayMs = 0
  assert.equal(fetchCalls, 1, 'harus single-flight 1 request saja')
  assert.ok(results.every((r) => r.total === 1))
  db.close()
})

test('produk hilang dari ICS ditandai removed tanpa menghapus markup produk agen', async () => {
  const db = openDb(join(dir, 'sessions', 'shop3.sqlite'))
  const root = db.createAgen({ nama: 'Admin', kota: '', nohp: '628111', seniorId: null, markup: 0, pin: '1234' })
  const child = db.createAgen({ nama: 'Mitra', kota: '', nohp: '628112', seniorId: root.id, markup: 0, pin: '1234' })
  resetCatalogCache()
  tick()
  ready = [prod('P1', 1000), prod('P2', 2000)]
  empty = []
  await syncCatalog()
  db.upsertProdukIcs({ code: 'P1', name: 'P1', price: 1000, type: 'XDA', status: 'available', stock: 5 })
  db.setAgenMarkup(child.id, 'P1', 350)
  await ensureFreshCatalog(db, { ttlMs: 0, now, syncMirrors: true })

  tick()
  ready = [prod('P1', 1100, { stok: 4 })]
  const stats = await syncCatalog()
  assert.equal(stats.removed, 1)
  const p1 = db.effectivePrice(child.id, 'P1')
  assert.equal(p1.markupTotal, 350, 'markup P1 tetap terjaga')
  assert.equal(p1.hargaEfektif, 1100 + 350)
  assert.equal(db.effectivePrice(child.id, 'P2').status_supplier, 'removed')
  db.close()
})

test('fallback ke katalog lama saat ICS error sementara', async () => {
  const db = openDb(join(dir, 'sessions', 'shop4.sqlite'))
  resetCatalogCache()
  const kb = openKatalogDb(process.env.KATALOG_PATH)
  kb.upsertKatalog({ kode: 'OLD1', nama: 'Old', hargaModal: 5000, kategori: 'XDA', status: 'available', stok: 3 })
  failNext = true

  const r = await ensureFreshCatalog(db, { ttlMs: 60_000, now, syncMirrors: false })
  failNext = false
  assert.equal(r.synced, false)
  assert.ok(r.error)
  assert.ok(db.effectivePrice(1, 'OLD1'), 'data katalog lama tetap ada')
  db.close()
})

test('gagal ICS menahan percobaan berikutnya selama masa tunggu', async () => {
  const db = openDb(join(dir, 'sessions', 'shop5.sqlite'))
  resetCatalogCache()

  failNext = true
  const r1 = await ensureFreshCatalog(db, { ttlMs: 0, now, syncMirrors: false })
  assert.equal(r1.synced, false)

  failNext = false
  ready = [prod('WAIT1', 1000, { stok: 1 })]
  fetchCalls = 0
  const r2 = await ensureFreshCatalog(db, { ttlMs: 0, now, syncMirrors: false })
  assert.equal(fetchCalls, 0)
  assert.equal(r2.synced, false)

  tick(6_000)
  const r3 = await ensureFreshCatalog(db, { ttlMs: 0, now, syncMirrors: false })
  assert.equal(fetchCalls, 1)
  assert.equal(r3.synced, true)
  db.close()
})

test('cron menarik katalog sekali untuk semua sesi', async () => {
  const tokoDb = openDb(join(dir, 'sessions', 'toko_cron.sqlite'))
  tokoDb.setSetting('ics_apikey', 'keyok')
  tokoDb.close()

  resetCatalogCache()
  fetchCalls = 0
  failNext = false
  ready = [prod('CRON1', 3000, { stok: 2 })]
  empty = []

  const logs = []
  const mockLogger = { info: (msg, meta) => logs.push({ msg, meta }), warn: (msg) => logs.push({ msg }) }
  const res = await syncAllSessions(mockLogger, ['toko_cron', 'other'])
  assert.equal(fetchCalls, 1)
  assert.equal(res[0].sessionId, 'global')
  assert.equal(res[0].total, 1)
  assert.match(logs.at(-1).msg, /\[cron-sync\] katalog global: 1 produk/)
})

test('ttlMs 0 memaksa sync; CND tidak disimpan; markup produk agen tetap; mirror sesi ikut', async () => {
  const db = openDb(join(dir, 'sessions', 'shop6.sqlite'))
  const root = db.createAgen({ nama: 'Admin', kota: '', nohp: '628111', seniorId: null, markup: 0, pin: '1234' })
  const child = db.createAgen({ nama: 'Mitra', kota: '', nohp: '628112', seniorId: root.id, markup: 0, pin: '1234' })
  db.upsertProdukIcs({ code: 'P1', name: 'P1', price: 1000, type: 'XDA', status: 'available', stock: 5 })
  db.setAgenMarkup(child.id, 'P1', 250)
  resetCatalogCache()
  tick()
  ready = [prod('P1', 1000), prod('P2', 2000, { stok: 7 }), prod('CNDNEW', 500)]
  empty = []

  const r = await ensureFreshCatalog(db, { ttlMs: 0, now })
  assert.equal(r.synced, true)
  assert.equal(r.total, 2, 'CND tidak disimpan')
  const p1 = db.effectivePrice(child.id, 'P1')
  assert.equal(p1.markupTotal, 250)
  assert.equal(p1.hargaEfektif, 1250)
  assert.equal(db.effectivePrice(child.id, 'P2').stok, 7)
  assert.equal(db.raw.prepare(`SELECT 1 FROM katalog_db.katalog WHERE kode = 'CNDNEW'`).get(), undefined)

  // mirror: baris produk sesi ikut harga katalog terbaru, markup tetap
  tick()
  ready = [prod('P1', 1500)]
  await ensureFreshCatalog(db, { ttlMs: 0, now })
  // mirror dijalankan lewat setImmediate supaya balasan user tidak tertahan
  await new Promise((r) => setImmediate(r))
  assert.equal(db.listProduk().find((p) => p.kode === 'P1').harga_modal, 1500)
  assert.equal(db.effectivePrice(child.id, 'P1').hargaEfektif, 1750)
  db.close()
})

after(() => {
  globalThis.fetch = origFetch
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // ignore Windows temp lock
  }
})
