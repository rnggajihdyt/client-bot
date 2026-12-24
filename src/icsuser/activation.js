// Alur aktivasi bot (kontrak 5.3-5.5, PRD 6.3): OTP -> email -> PIN -> token.
// Bot hanya meneruskan ke endpoint service ICS; PIN dan token tidak disimpan
// dalam bentuk polos. Token access/refresh disimpan terenkripsi di link DB.
import { randomBytes } from 'node:crypto'
import { encryptToken, decryptToken } from './tokenStore.js'

const OTP_TTL_MS = 5 * 60 * 1000

function ensureTable(db) {
  db.raw.exec(`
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
  `)
  const have = new Set(db.raw.prepare(`PRAGMA table_info(bot_activations)`).all().map((r) => r.name))
  if (!have.has('sid')) db.raw.exec(`ALTER TABLE bot_activations ADD COLUMN sid TEXT NOT NULL DEFAULT ''`)
  if (!have.has('requires_email')) db.raw.exec(`ALTER TABLE bot_activations ADD COLUMN requires_email INTEGER NOT NULL DEFAULT 0`)
  if (!have.has('requires_pin')) db.raw.exec(`ALTER TABLE bot_activations ADD COLUMN requires_pin INTEGER NOT NULL DEFAULT 0`)
}

function decodeState(row) {
  if (!row) return null
  return { ...row, activation_token: decryptToken(row.activation_token || '') }
}

export function getActivationState(db, userId) {
  ensureTable(db)
  return decodeState(db.raw.prepare(`SELECT * FROM bot_activations WHERE user_id = ?`).get(String(userId)))
}

// Halaman aktivasi web memakai `sid` acak, bukan user_id/challenge_id, supaya
// tautan tidak bisa menebak akun lain. State tetap per user agar aktivasi
// ulang dari bot menimpa challenge lama.
export function getActivationBySid(db, sid) {
  ensureTable(db)
  const value = String(sid ?? '')
  if (!value) return null
  return decodeState(db.raw.prepare(`SELECT * FROM bot_activations WHERE sid = ? LIMIT 1`).get(value))
}

export function isActivationExpired(state, now = Date.now()) {
  const at = Date.parse(state?.expires_at ?? '')
  return Number.isFinite(at) && at < now
}

// Tautan halaman aktivasi memakai domain publik bot yang sama dengan OAuth.
export function activationUrl(sid, env = process.env) {
  const base = (env.BOT_PUBLIC_URL || env.WEBHOOK_BASE_URL || '').replace(/\/+$/, '')
  return base && sid ? `${base}/aktivasi?sid=${encodeURIComponent(sid)}` : ''
}

export function clearActivationState(db, userId) {
  ensureTable(db)
  db.raw.prepare(`DELETE FROM bot_activations WHERE user_id = ?`).run(String(userId))
}

function saveActivationState(db, userId, data) {
  ensureTable(db)
  const now = new Date().toISOString()
  db.raw
    .prepare(
      `INSERT INTO bot_activations (user_id, sid, phone, challenge_id, activation_token, stage, requires_email,
         requires_pin, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET sid = excluded.sid, phone = excluded.phone,
         challenge_id = excluded.challenge_id, activation_token = excluded.activation_token,
         stage = excluded.stage, requires_email = excluded.requires_email,
         requires_pin = excluded.requires_pin, expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`
    )
    .run(
      String(userId),
      data.sid ?? '',
      data.phone ?? '',
      data.challenge_id ?? '',
      encryptToken(data.activation_token ?? ''),
      data.stage ?? 'otp',
      data.requires_email ? 1 : 0,
      data.requires_pin ? 1 : 0,
      data.expires_at ?? '',
      now
    )
}

// Kirim OTP ke WhatsApp nomor terdaftar. `sendOtp(phone, otp)` disediakan bot.
export async function startActivation({ api, db, userId, phone, sendOtp }) {
  const res = await api.startActivation({ user_id: Number(userId), phone })
  const d = res?.data ?? {}
  const sid = randomBytes(32).toString('hex')
  saveActivationState(db, userId, {
    sid,
    phone,
    challenge_id: d.challenge_id,
    stage: 'otp',
    expires_at: d.expires_at || new Date(Date.now() + OTP_TTL_MS).toISOString(),
  })
  const sent = sendOtp ? await sendOtp(phone, d.otp) : false
  return { ok: true, sid, challenge_id: d.challenge_id, expires_at: d.expires_at, cooldown: d.resend_cooldown_seconds ?? 60, otp: d.otp, sent }
}

export async function verifyOtp({ api, db, userId, otp }) {
  const st = getActivationState(db, userId)
  if (!st?.challenge_id) return { ok: false, code: 'ACTIVATION_NOT_FOUND', error: 'Aktivasi tidak ditemukan' }
  const res = await api.verifyActivation(st.challenge_id, otp)
  const d = res?.data ?? {}
  saveActivationState(db, userId, {
    sid: st.sid,
    phone: st.phone,
    challenge_id: st.challenge_id,
    activation_token: d.activation_token,
    stage: 'profile',
    requires_email: d.requires_email,
    requires_pin: d.requires_pin,
    expires_at: new Date(Date.now() + (Number(d.expires_in) || 600) * 1000).toISOString(),
  })
  return {
    ok: true,
    requires_email: Boolean(d.requires_email),
    requires_pin: Boolean(d.requires_pin),
    expires_in: d.expires_in,
  }
}

// Selesaikan aktivasi: ICS menerbitkan access/refresh token. Link akun disimpan
// lokal (token terenkripsi), state challenge dihapus.
export async function completeActivation({ api, db, userId, email, pin }) {
  const st = getActivationState(db, userId)
  if (!st?.challenge_id || !st.activation_token) {
    return { ok: false, code: 'ACTIVATION_NOT_FOUND', error: 'Aktivasi tidak ditemukan' }
  }
  const body = { activation_token: st.activation_token }
  if (email) body.email = email
  if (pin) body.pin = pin
  const res = await api.completeActivation(st.challenge_id, body)
  const d = res?.data ?? {}
  const u = d.user ?? {}
  const uid = d.user_id ?? u.user_id ?? userId
  const linked = db.linkAccount({
    userId: uid,
    phone: u.phone ?? st.phone,
    nama: u.nama ?? '',
    kodeReseller: u.kodereseller ?? '',
    referralCode: u.referral_code ?? '',
    email: u.email ?? email ?? '',
    botActivated: true,
  })
  if (linked?.ok === false) {
    return { ok: false, code: 'PHONE_TAKEN', error: linked.error || 'Nomor sudah terdaftar' }
  }
  db.saveTokens(uid, {
    accessToken: d.access_token,
    refreshToken: d.refresh_token,
    expiresIn: d.expires_in,
  })
  clearActivationState(db, uid)
  return { ok: true, userId: uid, user: u, expires_in: d.expires_in }
}
