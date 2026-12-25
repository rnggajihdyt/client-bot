import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { hashPin } from './auth.js'
import { nohpVariants, normalizeNohp } from './utils.js'
import { config } from './config.js'

// Produk CND (paket ribuan/token) tidak masuk database: bot fokus akrab dulu.
// Satu definisi, dipakai saat sync dan saat membersihkan baris lama.
export function isCndCode(code) {
  return String(code ?? '')
    .toUpperCase()
    .startsWith('CND')
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agen (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kode TEXT UNIQUE NOT NULL,
  nama TEXT NOT NULL,
  kota TEXT NOT NULL DEFAULT '',
  nohp TEXT UNIQUE NOT NULL,
  senior_id INTEGER REFERENCES agen(id),
  markup INTEGER NOT NULL DEFAULT 0,
  saldo INTEGER NOT NULL DEFAULT 0,
  komisi INTEGER NOT NULL DEFAULT 0,
  pin_hash TEXT NOT NULL,
  aktif INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agen_senior ON agen(senior_id);

CREATE TABLE IF NOT EXISTS agen_nomor (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agen_id INTEGER NOT NULL REFERENCES agen(id),
  nohp TEXT UNIQUE NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agen_nomor_nohp ON agen_nomor(nohp);

-- Markup produk per-jaringan: setelan pemilik (agen) berlaku untuk SEMUA anak
-- langsungnya, menggantikan markup DAFTAR (per-downline) mereka. Nilai dipakai
-- di edge parent->child saat menghitung harga. Kolom kode disimpan UPPER.
CREATE TABLE IF NOT EXISTS agen_jaringan_markup (
  agen_id INTEGER NOT NULL REFERENCES agen(id),
  kode TEXT NOT NULL,
  markup INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agen_id, kode)
);

-- MP: markup produk untuk satu downline (target child). Prioritas MP > MP2 > umum.
CREATE TABLE IF NOT EXISTS agen_markup_produk (
  agen_id INTEGER NOT NULL REFERENCES agen(id),
  kode TEXT NOT NULL,
  markup INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agen_id, kode)
);

CREATE TABLE IF NOT EXISTS agen_transfer (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pengirim_id INTEGER NOT NULL REFERENCES agen(id),
  penerima_id INTEGER NOT NULL REFERENCES agen(id),
  nominal INTEGER NOT NULL,
  keterangan TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'aktif',
  created_at TEXT NOT NULL,
  batal_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_agen_transfer_cari ON agen_transfer(pengirim_id, penerima_id, nominal, status);

CREATE TABLE IF NOT EXISTS produk (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kode TEXT UNIQUE NOT NULL,
  nama TEXT NOT NULL,
  harga_modal INTEGER NOT NULL,
  markup INTEGER,
  kategori TEXT NOT NULL DEFAULT '',
  aktif INTEGER NOT NULL DEFAULT 1,
  stok INTEGER NOT NULL DEFAULT 0,
  status_supplier TEXT NOT NULL DEFAULT 'available',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS transaksi (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_trx TEXT UNIQUE NOT NULL,
  agen_id INTEGER NOT NULL REFERENCES agen(id),
  produk_id INTEGER REFERENCES produk(id),
  produk_kode TEXT NOT NULL DEFAULT '',
  tujuan TEXT NOT NULL DEFAULT '',
  harga_modal INTEGER NOT NULL DEFAULT 0,
  markup_admin INTEGER NOT NULL DEFAULT 0,
  markup_total INTEGER NOT NULL DEFAULT 0,
  harga_efektif INTEGER NOT NULL DEFAULT 0,
  komisi_dibagikan TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transaksi_agen ON transaksi(agen_id);
CREATE INDEX IF NOT EXISTS idx_transaksi_status ON transaksi(status);

CREATE TABLE IF NOT EXISTS mutasi (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agen_id INTEGER NOT NULL REFERENCES agen(id),
  tipe TEXT NOT NULL,
  nominal INTEGER NOT NULL,
  saldo_akhir INTEGER NOT NULL,
  keterangan TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mutasi_agen ON mutasi(agen_id);

CREATE TABLE IF NOT EXISTS deposit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_deposit TEXT UNIQUE NOT NULL,
  agen_id INTEGER NOT NULL REFERENCES agen(id),
  nominal INTEGER NOT NULL,
  kode_unik INTEGER NOT NULL,
  total INTEGER NOT NULL,
  bank TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  selesai_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_deposit_agen ON deposit(agen_id);
CREATE INDEX IF NOT EXISTS idx_deposit_status ON deposit(status);
`

// Katalog ICS bersifat global: satu tarikan dipakai semua sesi. Harga per mitra
// dihitung saat dibaca (modal global + markup milik sesi masing-masing).
const KATALOG_SCHEMA = `
CREATE TABLE IF NOT EXISTS katalog (
  kode TEXT PRIMARY KEY,
  nama TEXT NOT NULL DEFAULT '',
  harga_modal INTEGER NOT NULL DEFAULT 0,
  kategori TEXT NOT NULL DEFAULT '',
  status_supplier TEXT NOT NULL DEFAULT 'available',
  stok INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS katalog_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

// Additive migrations: SQLite has no "ADD COLUMN IF NOT EXISTS".
const MIGRATIONS = {
  transaksi: {
    produk_kode: `ALTER TABLE transaksi ADD COLUMN produk_kode TEXT NOT NULL DEFAULT ''`,
    harga_modal: `ALTER TABLE transaksi ADD COLUMN harga_modal INTEGER NOT NULL DEFAULT 0`,
    markup_admin: `ALTER TABLE transaksi ADD COLUMN markup_admin INTEGER NOT NULL DEFAULT 0`,
    markup_total: `ALTER TABLE transaksi ADD COLUMN markup_total INTEGER NOT NULL DEFAULT 0`,
    sn: `ALTER TABLE transaksi ADD COLUMN sn TEXT NOT NULL DEFAULT ''`,
    supplier_trxid: `ALTER TABLE transaksi ADD COLUMN supplier_trxid TEXT NOT NULL DEFAULT ''`,
    selesai_at: `ALTER TABLE transaksi ADD COLUMN selesai_at TEXT NOT NULL DEFAULT ''`,
  },
  produk: {
    markup: `ALTER TABLE produk ADD COLUMN markup INTEGER`,
    stok: `ALTER TABLE produk ADD COLUMN stok INTEGER NOT NULL DEFAULT 0`,
    status_supplier: `ALTER TABLE produk ADD COLUMN status_supplier TEXT NOT NULL DEFAULT 'available'`,
    updated_at: `ALTER TABLE produk ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''`,
  },
  deposit: {
    bank: `ALTER TABLE deposit ADD COLUMN bank TEXT NOT NULL DEFAULT ''`,
    selesai_at: `ALTER TABLE deposit ADD COLUMN selesai_at TEXT NOT NULL DEFAULT ''`,
    method: `ALTER TABLE deposit ADD COLUMN method TEXT NOT NULL DEFAULT 'bank'`,
  },
}

// Nomor disimpan dalam bentuk lokal "08...". Baris lama berbentuk "62..." (atau
// tanpa awalan) dimigrasi sekali per DB.
function migrateNohpZero(raw) {
  const done = raw.prepare(`SELECT value FROM settings WHERE key = ?`).get('nohp_zero_migrated')
  if (done?.value === '1') return
  for (const [table, col] of [
    ['agen', 'nohp'],
    ['agen_nomor', 'nohp'],
    ['transaksi', 'tujuan'],
  ]) {
    const rows = raw.prepare(`SELECT id, ${col} v FROM ${table}`).all()
    const upd = raw.prepare(`UPDATE ${table} SET ${col} = ? WHERE id = ?`)
    const clash = raw.prepare(`SELECT 1 FROM ${table} WHERE ${col} = ? AND id <> ?`)
    for (const r of rows) {
      const n = normalizeNohp(r.v)
      if (!n || n === r.v || clash.get(n, r.id)) continue
      upd.run(n, r.id)
    }
  }
  raw
    .prepare(`INSERT INTO settings (key, value) VALUES ('nohp_zero_migrated', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`)
    .run()
}

function migrate(raw) {
  for (const [table, cols] of Object.entries(MIGRATIONS)) {
    const have = raw.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
    for (const [name, sql] of Object.entries(cols)) {
      if (!have.includes(name)) raw.exec(sql)
    }
  }
  migrateNohpZero(raw)
}

// One DB handle per session (`.data/sessions/<id>.sqlite`). Nothing is shared
// between sessions, so a per-session filter can never be forgotten.
export function openDb(path) {
  mkdirSync(dirname(path), { recursive: true })
  const raw = new DatabaseSync(path)
  raw.exec(SCHEMA)
  migrate(raw)
  // Katalog global: satu file, dibuka sekali oleh proses ini. `openDb` tidak
  // pernah menutup/meng-ATTACH ulang handle itu (ATTACH ke file yang sudah
  // dipegang handle lain gagal diam-diam di Windows dan membuat `katalog` hilang).
  const kb = katalogHandle(config.katalogPath)
  if (kb && !raw.prepare(`PRAGMA database_list`).all().some((d) => d.name === 'katalog_db')) {
    try {
      raw.exec(`ATTACH DATABASE '${config.katalogPath.replace(/'/g, "''")}' AS katalog_db`)
    } catch {
      // path tidak valid: katalog kosong, sync akan mencoba lagi
    }
  }

  const db = { raw, path, close: () => raw.close() }

  db.isOpen = () => {
    try {
      raw.prepare('SELECT 1').get()
      return true
    } catch {
      return false
    }
  }

  db.tx = (fn) => {
    raw.exec('BEGIN IMMEDIATE')
    try {
      const r = fn()
      raw.exec('COMMIT')
      return r
    } catch (e) {
      raw.exec('ROLLBACK')
      throw e
    }
  }

  // ---- katalog global (dibaca dari DB bersama) ----
  db.listKatalog = () =>
    withKatalog(() => raw.prepare(`SELECT * FROM katalog_db.katalog ORDER BY kategori, kode`).all())
  db.getKatalog = (kode) =>
    withKatalog(() => raw.prepare(`SELECT * FROM katalog_db.katalog WHERE UPPER(kode) = UPPER(?)`).get(kode))
  db.countKatalog = () => {
    try {
      return withKatalog(() => raw.prepare(`SELECT COUNT(*) n FROM katalog_db.katalog`).get().n)
    } catch {
      return 0
    }
  }
  db.countKatalogAvailable = () => {
    try {
      return withKatalog(() =>
        raw.prepare(`SELECT COUNT(*) n FROM katalog_db.katalog WHERE status_supplier = 'available'`).get().n
      )
    } catch {
      return 0
    }
  }
  db.searchKatalog = (q) => {
    const query = String(q ?? '').trim().toUpperCase()
    if (!query) return db.listKatalog()
    const like = `%${query}%`
    return withKatalog(() =>
      raw
        .prepare(`SELECT * FROM katalog_db.katalog WHERE UPPER(kode) LIKE ? OR kategori LIKE ? ORDER BY kategori, kode`)
        .all(like, like)
    )
  }

  // ---- kode generator: 'ADM' (root/admin sesi, 3 digit) | 'RS' (mitra, 4 digit) ----
  db.nextKode = (type) => {
    const prefix = type === 'ADM' ? 'ADM' : 'RS'
    const width = type === 'ADM' ? 3 : 4
    const row = raw
      .prepare(`SELECT kode FROM agen WHERE kode LIKE ? ORDER BY kode DESC LIMIT 1`)
      .get(prefix + '%')
    let n = 0
    if (row) {
      const m = row.kode.match(new RegExp(`^${prefix}(\\d+)$`))
      if (m) n = parseInt(m[1], 10)
    }
    return prefix + String(n + 1).padStart(width, '0')
  }

  db.createAgen = ({ nama, kota, nohp, seniorId, markup, pin }) => {
    const nohpD = normalizeNohp(nohp)
    const kode = db.nextKode(seniorId == null ? 'ADM' : 'RS')
    const { lastInsertRowid } = raw
      .prepare(
        `INSERT INTO agen (kode, nama, kota, nohp, senior_id, markup, pin_hash, aktif, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
      )
      .run(kode, nama, kota, nohpD, seniorId, markup, hashPin(pin), new Date().toISOString())
    return { id: lastInsertRowid, kode }
  }

  // ---- lookup ----
  // Cocokkan juga variasi "0..."/"8..."/"62..." supaya baris lama tetap ketemu.
  db.findAgenByNohp = (nohp) => {
    const variants = nohpVariants(nohp)
    if (!variants.length) return undefined
    const byUtama = raw.prepare(`SELECT * FROM agen WHERE nohp = ?`)
    const byNomor = raw.prepare(
      `SELECT a.* FROM agen_nomor n JOIN agen a ON a.id = n.agen_id WHERE n.nohp = ?`
    )
    for (const d of variants) {
      const row = byUtama.get(d) ?? byNomor.get(d)
      if (row) return row
    }
    return undefined
  }

  db.findAgenById = (id) => raw.prepare(`SELECT * FROM agen WHERE id = ?`).get(id)
  db.findAgenByKode = (kode) => raw.prepare(`SELECT * FROM agen WHERE kode = ?`).get(kode)

  db.downlines = (agenId) =>
    raw.prepare(`SELECT * FROM agen WHERE senior_id = ? ORDER BY kode`).all(agenId)

  db.countDownlines = (agenId) =>
    raw.prepare(`SELECT COUNT(*) AS c FROM agen WHERE senior_id = ?`).get(agenId).c

  // Self-first chain up to the root.
  db.chain = (agenId) =>
    raw
      .prepare(
        `WITH RECURSIVE anc(id, senior_id, kode, markup, saldo) AS (
           SELECT id, senior_id, kode, markup, saldo FROM agen WHERE id = ?
           UNION ALL
           SELECT a.id, a.senior_id, a.kode, a.markup, a.saldo
           FROM agen a JOIN anc ON a.id = anc.senior_id
         )
         SELECT * FROM anc`
      )
      .all(agenId)

  db.ancestors = (agenId) => db.chain(agenId).filter((a) => a.id !== agenId)

  // Every mitra below `agenId`, any depth.
  db.descendants = (agenId) =>
    raw
      .prepare(
        `WITH RECURSIVE d(id) AS (
           SELECT id FROM agen WHERE senior_id = ?
           UNION ALL
           SELECT a.id FROM agen a JOIN d ON a.senior_id = d.id
         )
         SELECT id FROM d`
      )
      .all(agenId)
      .map((r) => r.id)

  db.root = () => raw.prepare(`SELECT * FROM agen WHERE senior_id IS NULL ORDER BY id LIMIT 1`).get()

  // Peta MP (per target child) + MP2 (per penyetel/parent) untuk satu produk.
  db.markupMaps = (agenIds, kode) => {
    const ids = (agenIds ?? []).filter((x) => Number.isInteger(x))
    const mp = new Map()
    const mp2 = new Map()
    if (!ids.length || !kode) return { mp, mp2 }
    const ph = ids.map(() => '?').join(',')
    const k = String(kode)
    for (const r of raw
      .prepare(`SELECT agen_id, markup FROM agen_markup_produk WHERE UPPER(kode) = UPPER(?) AND agen_id IN (${ph})`)
      .all(k, ...ids)) {
      mp.set(r.agen_id, Number(r.markup) || 0)
    }
    for (const r of raw
      .prepare(`SELECT agen_id, markup FROM agen_jaringan_markup WHERE UPPER(kode) = UPPER(?) AND agen_id IN (${ph})`)
      .all(k, ...ids)) {
      mp2.set(r.agen_id, Number(r.markup) || 0)
    }
    return { mp, mp2 }
  }

  // Satu edge parent->child: MP child > MP2 parent > markup umum child.
  db.edgeMarkupFor = (parent, child, maps) => {
    if (!child) return 0
    if (maps?.mp?.has?.(child.id)) return Math.max(0, Number(maps.mp.get(child.id)) || 0)
    if (parent && maps?.mp2?.has?.(parent.id)) return Math.max(0, Number(maps.mp2.get(parent.id)) || 0)
    return Math.max(0, Number(child?.markup) || 0)
  }

  // Total markup of the mitra (root excluded), memakai prioritas baru.
  db.markupTotal = (agenId) => {
    const nodes = db.chain(agenId)
    if (nodes.length < 2) return 0
    let s = 0
    for (let i = 0; i + 1 < nodes.length; i++) s += Math.max(0, Number(nodes[i].markup) || 0)
    return s
  }

  function priceWithNodes(p, nodes, maps) {
    // Kompatibilitas: Map lama (MP2) diperlakukan sebagai peta MP2.
    const m = maps?.mp instanceof Map ? maps : { mp: new Map(), mp2: maps instanceof Map ? maps : new Map() }
    const root = nodes[nodes.length - 1]
    let markupTotal = 0
    let adminMarkup = 0
    for (let i = 0; i + 1 < nodes.length; i++) {
      const child = nodes[i]
      const parent = nodes[i + 1]
      const edge = db.edgeMarkupFor(parent, child, m)
      markupTotal += edge
      // Edge ke root/admin = profit admin (root tidak punya senior).
      if (root && root.senior_id == null && parent.id === root.id) adminMarkup += edge
    }
    const baseAdminMarkup = 0
    const resellerMarkup = adminMarkup
    const networkMarkup = markupTotal - adminMarkup
    return {
      ...p,
      baseAdminMarkup,
      resellerMarkup,
      adminMarkup,
      networkMarkup,
      markupTotal,
      hargaEfektif: p.harga_modal + markupTotal,
    }
  }

  // Dipakai juga oleh LPRDK (baris katalog mentah + markup sesi).
  db.priceWithNodes = (p, nodes, maps) => priceWithNodes(p, nodes, maps)

  // Katalog global hidup di file terpisah yang bisa tertutup (openDb lain).
  // Dibuka ulang di sini supaya baca harga tidak pernah kena "no such table".
  function withKatalog(fn) {
    try {
      return fn()
    } catch (err) {
      if (!/no such table|not open/i.test(String(err?.message))) throw err
      try {
        raw.exec(`ATTACH DATABASE '${config.katalogPath.replace(/'/g, "''")}' AS katalog_db`)
      } catch {
        // biarkan error asli naik
      }
      return fn()
    }
  }

  // Effective price = modal + admin markup (per-product override, else general)
  // + sum of markup along the non-root path. Sumber produk = katalog global
  // (`katalog`), markup per produk tetap milik sesi ini (`produk.markup`).
  db.effectivePrice = (agenId, kodeProduk) =>
    withKatalog(() => {
      const p = raw.prepare(`SELECT * FROM katalog WHERE UPPER(kode) = UPPER(?)`).get(kodeProduk)
      if (!p) return undefined
      const nodes = db.chain(agenId)
      const maps = db.markupMaps(nodes.map((n) => n.id), kodeProduk)
      return priceWithNodes(
        { ...p, id: null, aktif: p.status_supplier === 'available' ? 1 : 0 },
        nodes,
        maps
      )
    })

  // Search products: exact category match (from ICS `tipe`) takes priority so
  // e.g. CH.AX.1 returns only `AX` (not `AXP`), then falls back to prefix match
  // on `kode` or `kategori` (e.g. CH.CNDPLN.1, CH.AXLK.1).
  db.searchEffectivePrices = (agenId, query) => withKatalog(() => {
    const q = String(query ?? '').trim().toUpperCase()
    if (!q) return []
    let rows = raw
      .prepare(`SELECT * FROM katalog WHERE UPPER(kategori) = ? ORDER BY harga_modal ASC, kode ASC`)
      .all(q)
    if (!rows.length) {
      const escaped = q.replace(/[\\%_]/g, '\\$&')
      const prefix = `${escaped}%`
      rows = raw
        .prepare(
          `SELECT * FROM katalog
           WHERE UPPER(kode) LIKE ? ESCAPE '\\' OR UPPER(kategori) LIKE ? ESCAPE '\\'
           ORDER BY harga_modal ASC, kode ASC`
        )
        .all(prefix, prefix)
    }
    if (!rows.length) return []
    const nodes = db.chain(agenId)
    return rows.map((p) => {
      const maps = db.markupMaps(nodes.map((n) => n.id), p.kode)
      return priceWithNodes(
        { ...p, id: null, aktif: p.status_supplier === 'available' ? 1 : 0 },
        nodes,
        maps
      )
    })
  })

  db.listKategori = () =>
    withKatalog(() =>
      raw
        .prepare(`SELECT DISTINCT kategori FROM katalog WHERE kategori != '' ORDER BY kategori`)
        .all()
        .map((r) => r.kategori)
    )

  // ---- produk ----
  // Semua baris (termasuk `removed`) ikut: kalau baris hilang dari tabel, produk
  // yang sudah dihapus ICS akan muncul lagi sebagai produk "baru" pada sync
  // berikutnya. Baris CND (bukan produk jualan) tidak ikut disimpan.
  db.pruneCndProduk = () => {
    const rows = raw.prepare(`SELECT kode FROM produk`).all()
    const del = raw.prepare(`DELETE FROM produk WHERE kode = ?`)
    let n = 0
    for (const r of rows) {
      if (isCndCode(r.kode)) {
        del.run(r.kode)
        n += 1
      }
    }
    return n
  }

  db.upsertProduk = ({ kode, nama, hargaModal, kategori = '' }) => {
    raw
      .prepare(
        `INSERT INTO produk (kode, nama, harga_modal, kategori) VALUES (?, ?, ?, ?)
         ON CONFLICT(kode) DO UPDATE SET nama = excluded.nama, harga_modal = excluded.harga_modal, kategori = excluded.kategori`
      )
      .run(kode, nama, hargaModal, kategori)
  }

  db.setProdukMarkup = (kode, markup) =>
    raw.prepare(`UPDATE produk SET markup = ? WHERE kode = ?`).run(markup, kode).changes

  db.listProduk = () => raw.prepare(`SELECT * FROM produk ORDER BY kategori, kode`).all()
  db.listMarkup = () =>
    raw
      .prepare(`SELECT kode, markup FROM produk WHERE markup IS NOT NULL`)
      .all()
      .map((r) => [r.kode, r.markup])

  // Upsert from a supplier sync: price/status/stock follow ICS, kategori follows
  // ICS `tipe` (uppercase, fallback to `type`), markup stays untouched.
  // `aktif` dipertahankan sebagai cermin status untuk kompatibilitas lama.
  db.upsertProdukIcs = ({ code, name, price, type, category, status, stock }) => {
    const kat = String(type || category || '')
      .trim()
      .toUpperCase()
    raw
      .prepare(
        `INSERT INTO produk (kode, nama, harga_modal, kategori, aktif, stok, status_supplier, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(kode) DO UPDATE SET
           nama = excluded.nama,
           harga_modal = excluded.harga_modal,
           kategori = excluded.kategori,
           aktif = excluded.aktif,
           stok = excluded.stok,
           status_supplier = excluded.status_supplier,
           updated_at = excluded.updated_at`
      )
      .run(code, name, price, kat, status === 'available' ? 1 : 0, stock ?? 0, status ?? 'available', new Date().toISOString())
  }

  // Sinkron cermin katalog global ke tabel `produk` sesi ini. Hanya baris yang
  // sudah ada (pemilik markup) yang disentuh: produk tanpa markup tidak perlu
  // salinan di tiap sesi, harganya dibaca langsung dari katalog global.
  // Cermin 230 baris kecil tapi 8 detik kalau tiap UPDATE disinkron ke disk.
  // Satu transaksi = 1 fsync, bukan 230.
  db.refreshProdukMirror = () => {
    const rows = raw.prepare(`SELECT DISTINCT kode FROM produk`).all()
    const get = raw.prepare(`SELECT * FROM katalog WHERE kode = ?`)
    const upd = raw.prepare(
      `UPDATE produk SET nama = ?, harga_modal = ?, kategori = ?, aktif = ?, stok = ?, status_supplier = ?, updated_at = ? WHERE kode = ?`
    )
    let n = 0
    raw.exec('BEGIN')
    try {
      for (const r of rows) {
        const p = get.get(r.kode)
        if (!p) continue
        n += upd.run(
          p.nama,
          p.harga_modal,
          p.kategori,
          p.status_supplier === 'available' ? 1 : 0,
          p.stok,
          p.status_supplier,
          p.updated_at,
          r.kode
        ).changes
      }
      raw.exec('COMMIT')
    } catch (err) {
      try {
        raw.exec('ROLLBACK')
      } catch {}
      throw err
    }
    return n
  }

  // Mark products that vanished from ICS as inactive/removed without deleting
  // rows so historical transaksi foreign keys remain intact.
  db.markRemovedProduk = (activeCodes) => {
    const now = new Date().toISOString()
    const rows = raw.prepare(`SELECT kode, aktif, status_supplier FROM produk`).all()
    const upd = raw.prepare(`UPDATE produk SET aktif = 0, stok = 0, status_supplier = 'removed', updated_at = ? WHERE kode = ?`)
    let count = 0
    for (const r of rows) {
      if (!activeCodes.has(r.kode) && (r.aktif !== 0 || r.status_supplier !== 'removed')) {
        upd.run(now, r.kode)
        count += 1
      }
    }
    return count
  }

  // ---- per-session settings (ICS apikey, webhook token) ----
  db.getSetting = (key) => raw.prepare(`SELECT value FROM settings WHERE key = ?`).get(key)?.value
  db.setSetting = (key, value) =>
    raw
      .prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(key, String(value))

  // ---- deposit tickets (TIKET / TPAY / BTL) ----
  db.insertDeposit = ({ idDeposit, agenId, nominal, kodeUnik, total, bank = '', method = 'bank', status = 'pending' }) => {
    const { lastInsertRowid } = raw
      .prepare(
        `INSERT INTO deposit (id_deposit, agen_id, nominal, kode_unik, total, bank, method, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(idDeposit, agenId, nominal, kodeUnik, total, bank, method, status, new Date().toISOString())
    return lastInsertRowid
  }

  db.getDeposit = (idDeposit) => raw.prepare(`SELECT d.*, a.nohp AS agen_nohp, a.kode AS agen_kode FROM deposit d JOIN agen a ON a.id = d.agen_id WHERE d.id_deposit = ?`).get(idDeposit)

  // The mitra's still-open ticket (at most one at a time).
  db.pendingDepositOf = (agenId) =>
    raw.prepare(`SELECT * FROM deposit WHERE agen_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1`).get(agenId)

  // All open tickets in the session — admin's matching list.
  db.pendingDeposits = () =>
    raw
      .prepare(
        `SELECT d.*, a.kode AS agen_kode, a.nohp AS agen_nohp, a.nama AS agen_nama
           FROM deposit d JOIN agen a ON a.id = d.agen_id
          WHERE d.status = 'pending' ORDER BY d.id`
      )
      .all()

  db.setDepositStatus = (idDeposit, status) =>
    raw
      .prepare(`UPDATE deposit SET status = ?, selesai_at = ? WHERE id_deposit = ?`)
      .run(status, new Date().toISOString(), idDeposit).changes

  // Ticket kedaluwarsa: pending lebih tua dari `ttlMs` ditandai 'expired'.
  // Mengembalikan tiket yang baru ditutup agar mitra bisa dinotifikasi.
  db.expireDeposits = (ttlMs) => {
    const cutoff = new Date(Date.now() - ttlMs).toISOString()
    const rows = raw
      .prepare(
        `SELECT d.*, a.nohp AS agen_nohp, a.kode AS agen_kode
           FROM deposit d JOIN agen a ON a.id = d.agen_id
          WHERE d.status = 'pending' AND d.created_at < ?`
      )
      .all(cutoff)
    for (const r of rows) db.setDepositStatus(r.id_deposit, 'expired')
    return rows
  }

  db.depositSettings = () => ({
    // Admin-configurable payment channels: "BCA|2390922089|Muhammad Tasin, BRI|011...|..."
    channels: (db.getSetting('deposit_channels') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const [bank = '', no = '', an = ''] = s.split('|').map((x) => x.trim())
        return { bank, no, an }
      })
      .filter((c) => c.bank && c.no),
  })

  // ---- mutasi ----
  db.addMutasi = (agenId, tipe, nominal, saldoAkhir, keterangan = '') =>
    raw
      .prepare(`INSERT INTO mutasi (agen_id, tipe, nominal, saldo_akhir, keterangan, created_at) VALUES (?,?,?,?,?,?)`)
      .run(agenId, tipe, nominal, saldoAkhir, keterangan, new Date().toISOString())

  db.mutasiOf = (agenId, limit = 20) =>
    raw.prepare(`SELECT * FROM mutasi WHERE agen_id = ? ORDER BY id DESC LIMIT ?`).all(agenId, limit)

  db.listMutasi = ({ agenId, from = '', to = '', types = null, limit = 1000 } = {}) => {
    const where = ['agen_id = ?']
    const params = [agenId]
    if (from) {
      where.push('created_at >= ?')
      params.push(from)
    }
    if (to) {
      where.push('created_at < ?')
      params.push(to)
    }
    if (types?.length) {
      where.push(`tipe IN (${types.map(() => '?').join(',')})`)
      params.push(...types)
    }
    return raw
      .prepare(`SELECT * FROM mutasi WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit)
  }

  // ---- agen mutations ----
  const ALLOWED_FIELDS = ['nama', 'kota', 'markup', 'aktif', 'pin_hash']

  db.updateAgen = (id, fields) => {
    const entries = Object.entries(fields).filter(([k]) => ALLOWED_FIELDS.includes(k))
    if (!entries.length) return
    const set = entries.map(([k]) => `${k} = ?`).join(', ')
    raw.prepare(`UPDATE agen SET ${set} WHERE id = ?`).run(...entries.map(([, v]) => v), id)
  }

  // ---- markup produk per-jaringan ----
  // `markup` 0 = hapus (kembali ke markup DAFTAR anak). Nilai >0 menimpa edge
  // parent->child untuk produk itu di seluruh jaringan setter.
  db.setJaringanMarkup = (agenId, kode, markup) => {
    const k = String(kode).toUpperCase()
    if (!(Number(markup) > 0)) return db.clearJaringanMarkup(agenId, k)
    return raw
      .prepare(
        `INSERT INTO agen_jaringan_markup (agen_id, kode, markup, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(agen_id, kode) DO UPDATE SET markup = excluded.markup, updated_at = excluded.updated_at`
      )
      .run(agenId, k, Number(markup), new Date().toISOString())
  }

  db.clearJaringanMarkup = (agenId, kode) =>
    raw
      .prepare(`DELETE FROM agen_jaringan_markup WHERE agen_id = ? AND UPPER(kode) = UPPER(?)`)
      .run(agenId, String(kode)).changes

  db.listJaringanMarkup = (agenId) =>
    raw.prepare(`SELECT kode, markup FROM agen_jaringan_markup WHERE agen_id = ? ORDER BY kode`).all(agenId)

  // Map agen_id -> markup jaringan untuk satu produk, dibatasi ke id rantai.
  db.jaringanMarkupMap = (agenIds, kode) => {
    const ids = (agenIds ?? []).filter((x) => Number.isInteger(x))
    if (!ids.length || !kode) return new Map()
    const ph = ids.map(() => '?').join(',')
    return new Map(
      raw
        .prepare(
          `SELECT agen_id, markup FROM agen_jaringan_markup
           WHERE UPPER(kode) = UPPER(?) AND agen_id IN (${ph})`
        )
        .all(String(kode), ...ids)
        .map((r) => [r.agen_id, Number(r.markup) || 0])
    )
  }

  // MP: markup produk untuk satu downline (target child). 0 = hapus.
  db.setAgenMarkup = (agenId, kode, markup) => {
    const k = String(kode).toUpperCase()
    if (!(Number(markup) > 0)) return db.clearAgenMarkup(agenId, k)
    return raw
      .prepare(
        `INSERT INTO agen_markup_produk (agen_id, kode, markup, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(agen_id, kode) DO UPDATE SET markup = excluded.markup, updated_at = excluded.updated_at`
      )
      .run(agenId, k, Number(markup), new Date().toISOString())
  }

  db.clearAgenMarkup = (agenId, kode) =>
    raw
      .prepare(`DELETE FROM agen_markup_produk WHERE agen_id = ? AND UPPER(kode) = UPPER(?)`)
      .run(agenId, String(kode)).changes

  db.getAgenMarkup = (agenId, kode) =>
    raw
      .prepare(`SELECT markup FROM agen_markup_produk WHERE agen_id = ? AND UPPER(kode) = UPPER(?)`)
      .get(agenId, String(kode))?.markup

  db.listAgenMarkup = (agenId) =>
    raw.prepare(`SELECT kode, markup FROM agen_markup_produk WHERE agen_id = ? ORDER BY kode`).all(agenId)

  // ---- transfer saldo & koreksi manual (atomik, saldo tak boleh negatif) ----
  db.transferSaldo = ({ pengirimId, penerimaId, nominal, keterangan = '' }) => {
    const n = Number(nominal)
    return db.tx(() => {
      const s = db.findAgenById(pengirimId)
      const r = db.findAgenById(penerimaId)
      if (!s || !r) return { ok: false, error: 'Agen tidak ditemukan' }
      if (r.senior_id !== s.id) return { ok: false, error: 'Bukan downline langsung Anda' }
      if (!Number.isInteger(n) || n <= 0) return { ok: false, error: 'Nominal harus bilangan bulat > 0' }
      // Saldo tersedia memperhitungkan hold aktif.
      const hold = activeHoldOf(s.id)
      if (s.saldo - hold < n) return { ok: false, error: 'Saldo tidak cukup' }
      const ket = String(keterangan ?? '').trim()
      const saldoS = s.saldo - n
      const saldoR = r.saldo + n
      db.addSaldo(s.id, -n)
      db.addSaldo(r.id, n)
      db.addMutasi(s.id, 'transfer_keluar', n, saldoS, `Transfer ke ${r.kode}${ket ? ` (${ket})` : ''}`)
      db.addMutasi(r.id, 'transfer_masuk', n, saldoR, `Transfer dari ${s.kode}${ket ? ` (${ket})` : ''}`)
      const info = raw
        .prepare(
          `INSERT INTO agen_transfer (pengirim_id, penerima_id, nominal, keterangan, status, created_at)
           VALUES (?, ?, ?, ?, 'aktif', ?)`
        )
        .run(s.id, r.id, n, ket, new Date().toISOString())
      return { ok: true, id: info.lastInsertRowid, saldoPengirim: saldoS, saldoPenerima: saldoR, target: r }
    })
  }

  db.cancelTransfer = ({ pengirimId, penerimaId, nominal }) => {
    const n = Number(nominal)
    return db.tx(() => {
      if (!Number.isInteger(n) || n <= 0) return { ok: false, error: 'Nominal harus bilangan bulat > 0' }
      const tr = raw
        .prepare(
          `SELECT * FROM agen_transfer
            WHERE pengirim_id = ? AND penerima_id = ? AND nominal = ? AND status = 'aktif'
            ORDER BY id DESC LIMIT 1`
        )
        .get(pengirimId, penerimaId, n)
      if (!tr) return { ok: false, error: 'Transfer tidak ditemukan' }
      const s = db.findAgenById(pengirimId)
      const r = db.findAgenById(penerimaId)
      if (!s || !r) return { ok: false, error: 'Agen tidak ditemukan' }
      if (r.saldo < n) {
        return { ok: false, error: `Saldo ${r.kode} tidak cukup (saldo ${r.saldo})` }
      }
      const now = new Date().toISOString()
      raw.prepare(`UPDATE agen_transfer SET status = 'batal', batal_at = ? WHERE id = ?`).run(now, tr.id)
      const saldoR = r.saldo - n
      const saldoS = s.saldo + n
      db.addSaldo(r.id, -n)
      db.addSaldo(s.id, n)
      db.addMutasi(r.id, 'transfer_keluar', n, saldoR, `Batal transfer dari ${s.kode}`)
      db.addMutasi(s.id, 'transfer_masuk', n, saldoS, `Batal transfer ke ${r.kode}`)
      return { ok: true, saldoPengirim: saldoS, saldoPenerima: saldoR, target: r }
    })
  }

  db.manualSaldo = ({ targetId, nominal, arah, adminKode }) => {
    const n = Number(nominal)
    return db.tx(() => {
      const t = db.findAgenById(targetId)
      if (!t) return { ok: false, error: 'Agen tidak ditemukan' }
      if (!Number.isInteger(n) || n <= 0) return { ok: false, error: 'Nominal harus bilangan bulat > 0' }
      const tambah = arah === 'tambah'
      if (!tambah && t.saldo < n) return { ok: false, error: `Saldo tidak cukup (saldo ${t.saldo})` }
      const saldoAkhir = tambah ? t.saldo + n : t.saldo - n
      db.addSaldo(t.id, tambah ? n : -n)
      db.addMutasi(
        t.id,
        tambah ? 'topup_manual' : 'kurang_saldo_manual',
        n,
        saldoAkhir,
        `${tambah ? 'TOPUP' : 'KSAL'} ${t.kode} oleh ${adminKode || 'admin'}`
      )
      return { ok: true, saldoAkhir, target: t }
    })
  }

  function activeHoldOf(agenId) {
    try {
      return raw
        .prepare(`SELECT COALESCE(SUM(nominal), 0) AS s FROM saldo_hold WHERE agen_id = ? AND status IN ('held','in_flight')`)
        .get(agenId).s
    } catch {
      return 0
    }
  }

  db.setSaldoKomisi = (id, saldo, komisi) =>
    raw.prepare(`UPDATE agen SET saldo = ?, komisi = ? WHERE id = ?`).run(saldo, komisi, id)

  db.addSaldo = (id, delta) => raw.prepare(`UPDATE agen SET saldo = saldo + ? WHERE id = ?`).run(delta, id)
  db.addKomisi = (id, delta) => raw.prepare(`UPDATE agen SET komisi = komisi + ? WHERE id = ?`).run(delta, id)

  db.insertTransaksi = ({
    idTrx,
    agenId,
    produkId,
    produkKode,
    tujuan,
    hargaModal,
    markupAdmin,
    markupTotal,
    hargaEfektif,
    komisiDibagikan,
    status,
  }) =>
    raw
      .prepare(
        `INSERT INTO transaksi (id_trx, agen_id, produk_id, produk_kode, tujuan, harga_modal, markup_admin, markup_total, harga_efektif, komisi_dibagikan, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        idTrx,
        agenId,
        produkId,
        produkKode,
        tujuan,
        hargaModal,
        markupAdmin,
        markupTotal,
        hargaEfektif,
        JSON.stringify(komisiDibagikan),
        status,
        new Date().toISOString()
      )

  // Successful transactions in [from, to). `agenIds` null = whole session.
  db.profitSummary = ({ agenIds = null, from, to } = {}) => {
    const ids = agenIds?.length ? agenIds : null
    const scope = ids ? `AND agen_id IN (${ids.map(() => '?').join(',')})` : ''
    const params = ids ? [from, to, ...ids] : [from, to]
    return raw
      .prepare(
        `SELECT COUNT(*) AS trx,
                COALESCE(SUM(harga_efektif), 0) AS omzet,
                COALESCE(SUM(harga_modal), 0) AS modal,
                COALESCE(SUM(markup_admin), 0) AS profit,
                COALESCE(SUM(markup_total - markup_admin), 0) AS komisi,
                COALESCE(SUM(markup_total), 0) AS markup
         FROM transaksi
         WHERE status = 'sukses' AND created_at >= ? AND created_at < ? ${scope}`
      )
      .get(...params)
  }

  // Baris transaksi untuk LAP. `agenIds` null = seluruh session.
  //   status: 'sukses' | 'semua' (sukses + gagal)
  //   idTrx:  id spesifik, atau awalan `T` + tanggal (T25/11) = semua id hari itu
  //           (id transaksi diawali T<epoch ms>, jadi rentang waktu dipakai).
  db.listTransaksi = ({ agenIds = null, from, to, status = 'sukses', idTrx = '', limit = 100 } = {}) => {
    const ids = agenIds?.length ? agenIds : null
    const scope = ids ? `AND t.agen_id IN (${ids.map(() => '?').join(',')})` : ''
    const st = status === 'semua' ? `t.status IN ('sukses','gagal')` : `t.status = 'sukses'`
    let idScope = ''
    let idParams = []
    const day = String(idTrx).match(/^[Tt](\d{1,2})\/(\d{1,2})$/)
    if (day) {
      const [d, m] = [Number(day[1]), Number(day[2])]
      const year = new Date().getFullYear()
      const start = new Date(year, m - 1, d)
      const end = new Date(year, m - 1, d + 1)
      idScope = 'AND t.created_at >= ? AND t.created_at < ?'
      idParams = [start.toISOString(), end.toISOString()]
    } else if (idTrx) {
      idScope = 'AND t.id_trx = ?'
      idParams = [String(idTrx).toUpperCase()]
    }
    const params = ids ? [from, to, ...ids, ...idParams, limit] : [from, to, ...idParams, limit]
    return raw
      .prepare(
        `SELECT t.*, a.kode AS agen_kode FROM transaksi t
         LEFT JOIN agen a ON a.id = t.agen_id
         WHERE ${st} AND t.created_at >= ? AND t.created_at < ? ${scope} ${idScope}
         ORDER BY t.id ASC LIMIT ?`
      )
      .all(...params)
  }

  // Commission credited to one agen (used for uplink network reports).
  db.commissionEarned = (agenId, from, to) =>
    raw
      .prepare(
        `SELECT COALESCE(SUM(nominal), 0) AS s FROM mutasi
         WHERE agen_id = ? AND tipe = 'komisi_masuk' AND created_at >= ? AND created_at < ?`
      )
      .get(agenId, from, to).s

  db.deleteAgen = (id) => {
    raw.prepare(`DELETE FROM agen_nomor WHERE agen_id = ?`).run(id)
    raw.prepare(`DELETE FROM agen WHERE id = ?`).run(id)
  }

  db.addNomor = (agenId, nohp) =>
    raw.prepare(`INSERT INTO agen_nomor (agen_id, nohp) VALUES (?, ?)`).run(agenId, normalizeNohp(nohp))

  db.removeNomor = (agenId, nohp) =>
    raw.prepare(`DELETE FROM agen_nomor WHERE agen_id = ? AND nohp = ?`).run(agenId, normalizeNohp(nohp)).changes

  db.nomorOf = (agenId) =>
    raw.prepare(`SELECT nohp FROM agen_nomor WHERE agen_id = ? ORDER BY id`).all(agenId).map((r) => r.nohp)

  db.nomorTaken = (nohp) => {
    const byUtama = raw.prepare(`SELECT 1 FROM agen WHERE nohp = ?`)
    const byNomor = raw.prepare(`SELECT 1 FROM agen_nomor WHERE nohp = ?`)
    return nohpVariants(nohp).some((d) => Boolean(byUtama.get(d) ?? byNomor.get(d)))
  }

  db.transaksiStats = (agenId) => {
    // Batas hari pakai WIB; created_at tersimpan ISO UTC.
    const wib = new Date(Date.now() + 7 * 60 * 60 * 1000)
    const start = new Date(
      Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth(), wib.getUTCDate()) - 7 * 60 * 60 * 1000
    ).toISOString()
    const end = new Date(Date.parse(start) + 24 * 60 * 60 * 1000).toISOString()
    const proses = raw
      .prepare(`SELECT COALESCE(SUM(harga_efektif), 0) AS s FROM transaksi WHERE agen_id = ? AND status = 'proses'`)
      .get(agenId).s
    const hariIni = raw
      .prepare(
        `SELECT COALESCE(SUM(harga_efektif), 0) AS s FROM transaksi
          WHERE agen_id = ? AND created_at >= ? AND created_at < ? AND status IN ('sukses','proses')`
      )
      .get(agenId, start, end).s
    return { proses, hariIni }
  }

  // ---- supplier transaction lifecycle ----
  // Nama produk diambil dari katalog global: `transaksi.produk_id` bisa NULL
  // untuk produk yang hanya ada di katalog (tanpa baris `produk` sesi).
  db.getTransaksi = (idTrx) =>
    withKatalog(() =>
      raw
        .prepare(
          `SELECT t.*, a.nohp AS agen_nohp, a.kode AS agen_kode, a.senior_id AS agen_senior_id,
                  COALESCE(p.nama, k.nama) AS produk_nama
           FROM transaksi t
           LEFT JOIN agen a ON a.id = t.agen_id
           LEFT JOIN produk p ON p.id = t.produk_id
           LEFT JOIN katalog_db.katalog k ON UPPER(k.kode) = UPPER(t.produk_kode)
           WHERE t.id_trx = ?`
        )
        .get(idTrx)
    )

  // Latest transaction matching a destination number (with 08 <-> 628 fallback).
  // `agenIds` null = whole session (for admin); array = scoped to those agents.
  db.getLatestTransaksiByTujuan = (tujuan, agenIds = null) => {
    const rawTujuan = String(tujuan ?? '').trim()
    if (!rawTujuan) return undefined
    const ids = agenIds?.length ? agenIds : null
    const scope = ids ? `AND t.agen_id IN (${ids.map(() => '?').join(',')})` : ''
    const queryBy = (val) => {
      const params = ids ? [val, ...ids] : [val]
      return raw
        .prepare(
          `SELECT t.*, a.nohp AS agen_nohp, a.kode AS agen_kode
           FROM transaksi t LEFT JOIN agen a ON a.id = t.agen_id
           WHERE t.tujuan = ? ${scope}
           ORDER BY t.id DESC LIMIT 1`
        )
        .get(...params)
    }
    const exact = queryBy(rawTujuan)
    if (exact) return exact
    const digits = rawTujuan.replace(/\D/g, '')
    if (!digits) return undefined
    if (digits !== rawTujuan) {
      const byDigits = queryBy(digits)
      if (byDigits) return byDigits
    }
    const alt = digits.startsWith('0') ? '62' + digits.slice(1) : digits.startsWith('62') ? '0' + digits.slice(2) : ''
    return alt ? queryBy(alt) : undefined
  }

  db.setTransaksiStatus = (idTrx, status) =>
    raw.prepare(`UPDATE transaksi SET status = ? WHERE id_trx = ?`).run(status, idTrx).changes

  db.setTransaksiSupplier = (idTrx, { supplierTrxId = '', sn = '', selesaiAt = '' }) =>
    raw
      .prepare(
        `UPDATE transaksi SET supplier_trxid = ?, sn = ?, selesai_at = ? WHERE id_trx = ?`
      )
      .run(supplierTrxId, sn, selesaiAt, idTrx).changes

  // Pending rows the cron polls against ICS.
  db.pendingTransaksi = (olderThanMs = 60_000, limit = 25) => {
    const cut = new Date(Date.now() - olderThanMs).toISOString()
    return raw
      .prepare(`SELECT * FROM transaksi WHERE status = 'proses' AND created_at <= ? ORDER BY id LIMIT ?`)
      .all(cut, limit)
  }

  db.pendingTransaksiOf = (agenId, limit = 20) =>
    raw
      .prepare(`SELECT * FROM transaksi WHERE agen_id = ? AND status = 'proses' ORDER BY id DESC LIMIT ?`)
      .all(agenId, limit)

  return db
}

// ---- katalog global (dipakai semua sesi) ----
// Satu handle per proses. `openDb` hanya ATTACH ke file yang sudah ada; handle
// ini tidak pernah ditutup oleh sesi lain (SQLite di Windows gagal membuka file
// yang sedang dipegang handle lain).
let katalogDb = null

export function katalogHandle(path) {
  if (katalogDb?.isOpen?.()) return katalogDb
  return null
}

// Handle katalog hidup satu per proses. Dipanggil berulang (mis. tiap
// setupApiKey) TIDAK membuka handle baru: menutup handle lama membuat sesi lain
// yang sudah ATTACH ke file yang sama kehilangan tabel `katalog` (Windows).
export function openKatalogDb(path) {
  if (katalogDb?.isOpen?.()) return katalogDb
  mkdirSync(dirname(path), { recursive: true })
  const raw = new DatabaseSync(path)
  raw.exec(KATALOG_SCHEMA)
  const db = { raw, path, close: () => raw.close() }
  katalogDb = db

  db.isOpen = () => {
    try {
      raw.prepare('SELECT 1').get()
      return true
    } catch {
      return false
    }
  }

  db.tx = (fn) => {
    raw.exec('BEGIN IMMEDIATE')
    try {
      const r = fn()
      raw.exec('COMMIT')
      return r
    } catch (e) {
      raw.exec('ROLLBACK')
      throw e
    }
  }

  db.upsertKatalog = ({ kode, nama, hargaModal, kategori, status, stok }) =>
    raw
      .prepare(
        `INSERT INTO katalog (kode, nama, harga_modal, kategori, status_supplier, stok, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(kode) DO UPDATE SET
           nama = excluded.nama,
           harga_modal = excluded.harga_modal,
           kategori = excluded.kategori,
           status_supplier = excluded.status_supplier,
           stok = excluded.stok,
           updated_at = excluded.updated_at`
      )
      .run(kode, nama, hargaModal, kategori, status, stok, new Date().toISOString())

  // Produk yang hilang dari ICS ditandai 'removed' agar riwayat & markup sesi
  // tetap bisa dicocokkan, tetapi tidak tampil sebagai produk aktif.
  db.markKatalogRemoved = (activeCodes) => {
    const now = new Date().toISOString()
    const upd = raw.prepare(
      `UPDATE katalog SET status_supplier = 'removed', stok = 0, updated_at = ? WHERE kode = ? AND status_supplier <> 'removed'`
    )
    let n = 0
    for (const r of raw.prepare(`SELECT kode FROM katalog`).all()) {
      if (!activeCodes.has(r.kode)) n += upd.run(now, r.kode).changes
    }
    return n
  }

  db.pruneKatalogCnd = () => {
    const del = raw.prepare(`DELETE FROM katalog WHERE kode = ?`)
    let n = 0
    for (const r of raw.prepare(`SELECT kode FROM katalog`).all()) {
      if (isCndCode(r.kode)) n += del.run(r.kode).changes
    }
    return n
  }

  db.listKatalog = () => raw.prepare(`SELECT * FROM katalog ORDER BY kategori, kode`).all()
  db.getKatalog = (kode) => raw.prepare(`SELECT * FROM katalog WHERE kode = ?`).get(kode)
  db.countKatalog = () => raw.prepare(`SELECT COUNT(*) n FROM katalog`).get().n
  db.searchKatalog = (q) => {
    const like = `%${String(q ?? '').toUpperCase()}%`
    return raw
      .prepare(`SELECT * FROM katalog WHERE kode LIKE ? OR kategori LIKE ? ORDER BY kategori, kode`)
      .all(like, like)
  }

  db.katalogSyncedAt = () => Number(raw.prepare(`SELECT value FROM katalog_meta WHERE key = 'synced_at'`).get()?.value || 0)
  db.setKatalogSyncedAt = (at) =>
    raw
      .prepare(`INSERT INTO katalog_meta (key, value) VALUES ('synced_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(String(at))

  return db
}
