import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { nohpVariants, normalizeNohp } from '../utils.js'
import { encryptToken, decryptToken } from './tokenStore.js'

// DB global kubu pengguna ICS (satu file untuk semua uplink). Terpisah dari DB
// sesi karena identitas ICS tidak milik satu tenant.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS ics_users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ics_user_id TEXT UNIQUE NOT NULL,
  nama TEXT NOT NULL DEFAULT '',
  kode_reseller TEXT NOT NULL DEFAULT '',
  wa_nohp TEXT UNIQUE NOT NULL,
  pin_hash TEXT NOT NULL,
  token_ref TEXT NOT NULL DEFAULT '',
  aktif INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ics_user_nomor (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ics_user_id TEXT NOT NULL REFERENCES ics_users(ics_user_id),
  nohp TEXT UNIQUE NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ics_user_nomor_user ON ics_user_nomor(ics_user_id);

CREATE TABLE IF NOT EXISTS oauth_state (
  state TEXT PRIMARY KEY,
  pin_hash TEXT NOT NULL DEFAULT '',
  ics_user_id TEXT NOT NULL DEFAULT '',
  ics_nohp TEXT NOT NULL DEFAULT '',
  nohp TEXT NOT NULL DEFAULT '',
  nama TEXT NOT NULL DEFAULT '',
  kode_reseller TEXT NOT NULL DEFAULT '',
  token_ref TEXT NOT NULL DEFAULT '',
  otp_hash TEXT NOT NULL DEFAULT '',
  otp_until TEXT NOT NULL DEFAULT '',
  otp_try INTEGER NOT NULL DEFAULT 0,
  step TEXT NOT NULL DEFAULT 'start',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Katalog Bot Pusat: harga = price /bot/products (= modal_bot, bukan harga
-- retail tenant). Global & identik untuk semua uplink, jadi satu tarikan.
CREATE TABLE IF NOT EXISTS bot_katalog (
  kode TEXT PRIMARY KEY,
  nama TEXT NOT NULL DEFAULT '',
  harga_modal INTEGER NOT NULL DEFAULT 0,
  kategori TEXT NOT NULL DEFAULT '',
  status_supplier TEXT NOT NULL DEFAULT 'available',
  stok INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bot_katalog_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- State aktivasi bot. Challenge sebenarnya di ICS; di sini hanya tautan
-- user_id -> challenge_id + activation_token singkat untuk lanjut email/PIN.
CREATE TABLE IF NOT EXISTS bot_activations (
  user_id TEXT PRIMARY KEY,
  sid TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  challenge_id TEXT NOT NULL DEFAULT '',
  activation_token TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'otp',
  requires_email INTEGER NOT NULL DEFAULT 0,
  requires_pin INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
`

const STATE_TTL_MS = 10 * 60 * 1000

export function openIcsDb(path) {
  mkdirSync(dirname(path), { recursive: true })
  const raw = new DatabaseSync(path)
  raw.exec(SCHEMA)

  // Kolom link thin-client (token bot scoped + metadata referral). Migrasi
  // ringan aman untuk file ics_users lama.
  const linkCols = {
    referral_code: `TEXT NOT NULL DEFAULT ''`,
    email: `TEXT NOT NULL DEFAULT ''`,
    bot_activated: `INTEGER NOT NULL DEFAULT 0`,
    access_token_ref: `TEXT NOT NULL DEFAULT ''`,
    refresh_token_ref: `TEXT NOT NULL DEFAULT ''`,
    access_expires_at: `TEXT NOT NULL DEFAULT ''`,
    refresh_expires_at: `TEXT NOT NULL DEFAULT ''`,
  }
  try {
    const have = new Set(raw.prepare(`PRAGMA table_info(ics_users)`).all().map((r) => r.name))
    for (const [col, def] of Object.entries(linkCols)) {
      if (!have.has(col)) raw.exec(`ALTER TABLE ics_users ADD COLUMN ${col} ${def}`)
    }
  } catch {
    // lanjut: kolom sudah ada / tabel baru dibuat dari skema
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

  db.getSetting = (key) => raw.prepare(`SELECT value FROM settings WHERE key = ?`).get(key)?.value
  db.setSetting = (key, value) =>
    raw
      .prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(key, String(value))

  // ---- katalog global Bot Pusat (harga = modal_bot dari /bot/products) ----
  db.upsertBotKatalog = ({ kode, nama, hargaModal, kategori, status, stok }) =>
    raw
      .prepare(
        `INSERT INTO bot_katalog (kode, nama, harga_modal, kategori, status_supplier, stok, updated_at)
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

  db.listBotKatalog = (q = '') => {
    const like = `%${String(q).trim().toUpperCase()}%`
    return q
      ? raw
          .prepare(`SELECT * FROM bot_katalog WHERE UPPER(kode) LIKE ? OR UPPER(kategori) LIKE ? ORDER BY kategori, kode`)
          .all(like, like)
      : raw.prepare(`SELECT * FROM bot_katalog ORDER BY kategori, kode`).all()
  }
  db.getBotKatalog = (kode) =>
    raw.prepare(`SELECT * FROM bot_katalog WHERE UPPER(kode) = UPPER(?)`).get(kode)
  db.botKatalogSyncedAt = () =>
    Number(raw.prepare(`SELECT value FROM bot_katalog_meta WHERE key = 'synced_at'`).get()?.value || 0)
  db.setBotKatalogSyncedAt = (at) =>
    raw
      .prepare(
        `INSERT INTO bot_katalog_meta (key, value) VALUES ('synced_at', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(String(at))

  // Produk yang hilang dari ICS ditandai 'removed' agar stok 0 tidak tampil
  // sebagai produk aktif. Baris tetap ada untuk riwayat transaksi.
  db.markBotKatalogRemoved = (activeCodes) => {
    const upd = raw.prepare(
      `UPDATE bot_katalog SET status_supplier = 'removed', stok = 0, updated_at = ? WHERE kode = ? AND status_supplier <> 'removed'`
    )
    const now = new Date().toISOString()
    let n = 0
    for (const r of raw.prepare(`SELECT kode FROM bot_katalog`).all()) {
      if (!activeCodes.has(r.kode)) n += upd.run(now, r.kode).changes
    }
    return n
  }

  // ---- OAuth state: sekali pakai, TTL 10 menit ----
  // Baris 'start' hanya membawa state untuk ditanam di redirect_uri. Setelah
  // callback, bot membuat baris sesi OTP ('otp' → 'pin') yang dipakai form web.
  db.createState = (ttlMs = STATE_TTL_MS) => {
    const state = randomBytes(32).toString('hex')
    const now = Date.now()
    raw
      .prepare(`INSERT INTO oauth_state (state, step, created_at, expires_at) VALUES (?, 'start', ?, ?)`)
      .run(state, new Date(now).toISOString(), new Date(now + ttlMs).toISOString())
    return state
  }

  // Ambil + hapus dalam satu langkah. Kedaluwarsa tetap dihapus lalu ditolak.
  db.consumeState = (state) => {
    const row = raw.prepare(`SELECT * FROM oauth_state WHERE state = ?`).get(String(state ?? ''))
    if (!row) return undefined
    raw.prepare(`DELETE FROM oauth_state WHERE state = ?`).run(row.state)
    if (Date.parse(row.expires_at) < Date.now()) return undefined
    return row
  }

  // Sesi OTP/PIN setelah identitas ICS diketahui (pasca callback).
  db.createOtpSession = ({ icsUserId, nohp, nama = '', kodeReseller = '', tokenRef = '', ttlMs = STATE_TTL_MS }) => {
    const sid = randomBytes(32).toString('hex')
    const now = Date.now()
    raw
      .prepare(
        `INSERT INTO oauth_state (state, step, ics_user_id, ics_nohp, nohp, nama, kode_reseller, token_ref, created_at, expires_at)
         VALUES (?, 'otp', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        sid,
        String(icsUserId ?? ''),
        String(nohp ?? ''),
        String(nohp ?? ''),
        String(nama ?? ''),
        String(kodeReseller ?? ''),
        String(tokenRef ?? ''),
        new Date(now).toISOString(),
        new Date(now + ttlMs).toISOString()
      )
    return sid
  }

  // Baca sesi (tak menghapus). Kedaluwarsa dihapus lalu undefined.
  db.getSession = (sid) => {
    const row = raw.prepare(`SELECT * FROM oauth_state WHERE state = ?`).get(String(sid ?? ''))
    if (!row) return undefined
    if (Date.parse(row.expires_at) < Date.now()) {
      raw.prepare(`DELETE FROM oauth_state WHERE state = ?`).run(row.state)
      return undefined
    }
    return row
  }

  db.setSessionOtp = (sid, otpHash, otpUntil) =>
    raw
      .prepare(`UPDATE oauth_state SET otp_hash = ?, otp_until = ?, otp_try = 0 WHERE state = ?`)
      .run(String(otpHash ?? ''), String(otpUntil ?? ''), String(sid))

  db.incOtpTry = (sid) =>
    raw.prepare(`UPDATE oauth_state SET otp_try = otp_try + 1 WHERE state = ?`).run(String(sid))

  db.setSessionNumber = (sid, nohp) =>
    raw.prepare(`UPDATE oauth_state SET nohp = ? WHERE state = ?`).run(String(nohp ?? ''), String(sid))

  db.setSessionStep = (sid, step, pinHash = '') =>
    raw
      .prepare(`UPDATE oauth_state SET step = ?, pin_hash = ? WHERE state = ?`)
      .run(String(step), String(pinHash ?? ''), String(sid))

  db.deleteSession = (sid) => raw.prepare(`DELETE FROM oauth_state WHERE state = ?`).run(String(sid))


  // ---- identitas ----
  db.findByIcsUserId = (icsUserId) =>
    raw.prepare(`SELECT * FROM ics_users WHERE ics_user_id = ?`).get(String(icsUserId))

  db.findByNohp = (nohp) => {
    const byUtama = raw.prepare(`SELECT * FROM ics_users WHERE wa_nohp = ?`)
    const byNomor = raw
      .prepare(
        `SELECT u.* FROM ics_user_nomor n JOIN ics_users u ON u.ics_user_id = n.ics_user_id WHERE n.nohp = ?`
      )
    for (const d of nohpVariants(nohp)) {
      const row = byUtama.get(d) ?? byNomor.get(d)
      if (row) return row
    }
    return undefined
  }

  db.nomorOf = (icsUserId) =>
    raw
      .prepare(`SELECT nohp FROM ics_user_nomor WHERE ics_user_id = ? ORDER BY id`)
      .all(String(icsUserId))
      .map((r) => r.nohp)

  // Nomor boleh dipakai tepat satu akun ICS: tolak ikatan kedua, jangan timpa.
  // Akun yang sama boleh menambah nomor paralel.
  db.bindNomor = (icsUserId, nohp) => {
    const n = normalizeNohp(nohp)
    if (!n) return { ok: false, error: 'nomor tidak valid' }
    const holder = db.findByNohp(n)
    if (holder && holder.ics_user_id !== String(icsUserId)) {
      return { ok: false, error: 'nomor sudah terikat akun lain' }
    }
    if (holder) return { ok: true }
    raw
      .prepare(`INSERT INTO ics_user_nomor (ics_user_id, nohp, created_at) VALUES (?, ?, ?)`)
      .run(String(icsUserId), n, new Date().toISOString())
    return { ok: true }
  }

  // Buat/perbarui akun dari hasil OAuth verify. OAuth ulang = set PIN baru.
  // `tokenRef` sudah berupa ciphertext dari tokenStore (bukan token polos).
  db.upsertUser = ({ icsUserId, nama = '', kodeReseller = '', nohp, pinHash, tokenRef = '' }) => {
    const n = normalizeNohp(nohp)
    if (!n) return { ok: false, error: 'nomor utama tidak valid' }
    const holder = db.findByNohp(n)
    if (holder && holder.ics_user_id !== String(icsUserId)) {
      return { ok: false, error: 'nomor sudah terikat akun lain' }
    }
    const now = new Date().toISOString()
    return db.tx(() => {
      const existing = db.findByIcsUserId(icsUserId)
      if (existing) {
        // Nomor utama bisa berubah di ICS; lepas nomor lama milik akun ini saja.
        raw.prepare(`DELETE FROM ics_user_nomor WHERE ics_user_id = ? AND nohp = ?`).run(existing.ics_user_id, existing.wa_nohp)
        raw
          .prepare(
            `UPDATE ics_users SET nama = ?, kode_reseller = ?, wa_nohp = ?, pin_hash = ?, token_ref = ?, updated_at = ? WHERE ics_user_id = ?`
          )
          .run(nama, kodeReseller, n, pinHash, tokenRef, now, existing.ics_user_id)
      } else {
        raw
          .prepare(
            `INSERT INTO ics_users (ics_user_id, nama, kode_reseller, wa_nohp, pin_hash, token_ref, aktif, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
          )
          .run(String(icsUserId), nama, kodeReseller, n, pinHash, tokenRef, now, now)
      }
      const bound = db.bindNomor(icsUserId, n)
      if (!bound.ok) throw new Error(bound.error)
      return { ok: true, user: db.findByIcsUserId(icsUserId) }
    })
  }

  // ---- link thin-client: token bot scoped terenkripsi ----
  // `accessRef`/`refreshRef` adalah ciphertext dari tokenStore; token polos
  // tidak pernah ditulis ke DB maupun log.
  db.linkAccount = ({ userId, phone, nama = '', kodeReseller = '', referralCode = '', email = '', botActivated = true }) => {
    const id = String(userId)
    const n = normalizeNohp(phone)
    if (!id || !n) return { ok: false, error: 'nomor tidak valid' }
    const holder = db.findByNohp(n)
    if (holder && String(holder.ics_user_id) !== id) return { ok: false, error: 'nomor sudah terikat akun lain' }
    const now = new Date().toISOString()
    return db.tx(() => {
      const existing = db.findByIcsUserId(id)
      if (existing) {
        raw
          .prepare(
            `UPDATE ics_users SET nama = ?, kode_reseller = ?, wa_nohp = ?, referral_code = ?,
               email = ?, bot_activated = ?, updated_at = ? WHERE ics_user_id = ?`
          )
          .run(nama || existing.nama, kodeReseller || existing.kode_reseller, n, referralCode || existing.referral_code,
            email || existing.email, botActivated ? 1 : 0, now, id)
      } else {
        raw
          .prepare(
            `INSERT INTO ics_users (ics_user_id, nama, kode_reseller, wa_nohp, pin_hash, token_ref, aktif,
               referral_code, email, bot_activated, created_at, updated_at)
             VALUES (?, ?, ?, ?, '', '', 1, ?, ?, ?, ?, ?)`
          )
          .run(id, nama, kodeReseller, n, referralCode, email, botActivated ? 1 : 0, now, now)
      }
      if (!existing || existing.wa_nohp !== n) {
        const bound = db.bindNomor(id, n)
        if (!bound.ok) throw new Error(bound.error)
      }
      return { ok: true, user: db.findByIcsUserId(id) }
    })
  }

  db.saveTokens = (userId, { accessToken, refreshToken, expiresIn, refreshExpiresAt } = {}) => {
    const id = String(userId)
    const now = Date.now()
    const accessExp = new Date(now + Math.max(0, Number(expiresIn) || 900) * 1000).toISOString()
    return raw
      .prepare(
        `UPDATE ics_users SET access_token_ref = ?, refresh_token_ref = ?, access_expires_at = ?,
           refresh_expires_at = ?, updated_at = ? WHERE ics_user_id = ?`
      )
      .run(
        encryptToken(accessToken ?? ''),
        encryptToken(refreshToken ?? ''),
        accessExp,
        refreshExpiresAt ?? new Date(now + 30 * 24 * 3600 * 1000).toISOString(),
        new Date(now).toISOString(),
        id
      ).changes
  }

  db.clearTokens = (userId) =>
    raw
      .prepare(
        `UPDATE ics_users SET access_token_ref = '', refresh_token_ref = '', access_expires_at = '',
           refresh_expires_at = '', updated_at = ? WHERE ics_user_id = ?`
      )
      .run(new Date().toISOString(), String(userId)).changes

  db.getTokens = (userId) => {
    const row = db.findByIcsUserId(userId)
    if (!row) return { access_token: '', refresh_token: '' }
    return {
      access_token: decryptToken(row.access_token_ref || ''),
      refresh_token: decryptToken(row.refresh_token_ref || ''),
      access_expires_at: row.access_expires_at || '',
      refresh_expires_at: row.refresh_expires_at || '',
    }
  }

  db.findByUserId = (userId) => raw.prepare(`SELECT * FROM ics_users WHERE ics_user_id = ?`).get(String(userId))
  db.findByReferralCode = (code) =>
    raw.prepare(`SELECT * FROM ics_users WHERE UPPER(referral_code) = UPPER(?)`).get(String(code ?? ''))

  return db
}

// Satu handle per path per proses. OAuth, router, dan katalog berbagi handle
// yang sama supaya tidak ada dua koneksi menulis file SQLite bersamaan.
const handles = new Map()

export function getIcsDb(path) {
  const h = handles.get(path)
  if (h?.isOpen?.()) return h
  const db = openIcsDb(path)
  handles.set(path, db)
  return db
}
