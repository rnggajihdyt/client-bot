import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { nohpVariants, normalizeNohp } from '../utils.js'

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
  pin_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

const STATE_TTL_MS = 10 * 60 * 1000

export function openIcsDb(path) {
  mkdirSync(dirname(path), { recursive: true })
  const raw = new DatabaseSync(path)
  raw.exec(SCHEMA)

  const db = { raw, path, close: () => raw.close() }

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

  // ---- OAuth state: sekali pakai, TTL 10 menit ----
  db.createState = (pinHash, ttlMs = STATE_TTL_MS) => {
    const state = randomBytes(32).toString('hex')
    const now = Date.now()
    raw
      .prepare(`INSERT INTO oauth_state (state, pin_hash, created_at, expires_at) VALUES (?, ?, ?, ?)`)
      .run(state, pinHash, new Date(now).toISOString(), new Date(now + ttlMs).toISOString())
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

  return db
}
