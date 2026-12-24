// Halaman web aktivasi bot pusat: OTP, lalu email/PIN bila belum ada.
// Alur dan tampilan mengikuti halaman OTP OAuth di oauth.js, tetapi verifikasi
// dan penerbitan token tetap lewat endpoint service ICS (centralisasi).
import { icsApiFromEnv } from './api.js'
import {
  completeActivation,
  getActivationBySid,
  isActivationExpired,
  verifyOtp,
} from './activation.js'
import { PAGE_HEAD, escapeHtml, maskNohp, parseForm, resultPage, sendHtml } from './oauth.js'

const START_PATH = '/aktivasi'
const OTP_PATH = '/aktivasi/otp'
const PROFILE_PATH = '/aktivasi/lengkapi'
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PIN_RE = /^\d{4,6}$/

const BRAND =
  '<div class="brand"><span class="logo" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M12 8V4M9 14h.01M15 14h.01"/></svg></span><span>Bot Pusat<span class="sub">Aktivasi WhatsApp</span></span></div>'

const FIELD_STYLE = ' style="letter-spacing:normal;text-align:left;font-size:16px"'

function expiredPage() {
  return resultPage(
    'Sesi berakhir',
    'Tautan aktivasi sudah kedaluwarsa. Ketik <b>AKTIVASI</b> di bot untuk mendapatkan kode baru.'
  )
}

function okPage() {
  return resultPage(
    'Aktivasi selesai',
    'Akun bot Anda sudah aktif. Silakan kembali ke WhatsApp dan ulangi perintah Anda.'
  )
}

function otpPage(sid, { phone, error = '' } = {}) {
  return (
    PAGE_HEAD +
    '<div class="card">' +
    BRAND +
    (error ? `<div class="err">${escapeHtml(error)}</div>` : '') +
    `<p>Kode OTP dikirim ke WhatsApp <b>${escapeHtml(maskNohp(phone))}</b>. Masukkan 6 digit.</p>` +
    '<form method="post" action="' +
    OTP_PATH +
    '">' +
    `<input type="hidden" name="sid" value="${escapeHtml(sid)}">` +
    '<label for="otp">Kode OTP</label>' +
    '<input id="otp" name="otp" inputmode="numeric" pattern="\\d{6}" maxlength="6" placeholder="6 digit" autocomplete="one-time-code" required autofocus>' +
    '<button type="submit">Verifikasi</button>' +
    '</form>' +
    '<p class="muted">Tidak menerima kode? Ketik <b>AKTIVASI</b> di bot untuk kirim ulang.</p>' +
    '</div>'
  )
}

function profilePage(sid, { phone, requiresEmail, requiresPin, error = '' } = {}) {
  const emailField = requiresEmail
    ? '<label for="email">Email</label>' +
      `<input id="email" name="email" type="email" maxlength="254" placeholder="nama@email.com" autocomplete="email"${FIELD_STYLE} required autofocus>`
    : ''
  const pinField = requiresPin
    ? '<label for="pin" style="margin-top:16px">PIN 4-6 digit</label>' +
      '<input id="pin" name="pin" type="password" inputmode="numeric" pattern="\\d{4,6}" minlength="4" maxlength="6" placeholder="4-6 digit" autocomplete="new-password" required>'
    : ''
  return (
    PAGE_HEAD +
    '<div class="card">' +
    BRAND +
    (error ? `<div class="err">${escapeHtml(error)}</div>` : '') +
    `<p>Nomor <b>${escapeHtml(maskNohp(phone))}</b> terverifikasi. Lengkapi data akun.</p>` +
    '<form method="post" action="' +
    PROFILE_PATH +
    '">' +
    `<input type="hidden" name="sid" value="${escapeHtml(sid)}">` +
    emailField +
    pinField +
    '<button type="submit">Aktifkan</button>' +
    '</form>' +
    '</div>'
  )
}

function errorMessage(err) {
  switch (err?.code) {
    case 'OTP_INVALID':
      return 'Kode OTP salah.'
    case 'OTP_EXPIRED':
    case 'ACTIVATION_EXPIRED':
      return 'Kode OTP kedaluwarsa. Ketik AKTIVASI di bot untuk kode baru.'
    case 'OTP_TOO_MANY_ATTEMPTS':
      return 'Terlalu banyak percobaan. Ketik AKTIVASI di bot untuk kode baru.'
    case 'ACTIVATION_NOT_FOUND':
    case 'ACTIVATION_INVALID':
      return 'Sesi aktivasi berakhir. Ketik AKTIVASI di bot untuk memulai ulang.'
    case 'EMAIL_REQUIRED':
      return 'Email wajib diisi.'
    case 'EMAIL_INVALID':
      return 'Format email tidak valid.'
    case 'EMAIL_TAKEN':
      return 'Email sudah terdaftar. Gunakan email lain.'
    case 'PIN_REQUIRED':
      return 'PIN wajib diisi.'
    case 'PIN_INVALID':
      return 'PIN harus 4-6 digit angka.'
    case 'PHONE_TAKEN':
      return 'Nomor sudah terdaftar di akun lain.'
    case 'ACCOUNT_INACTIVE':
      return 'Akun tidak aktif. Hubungi admin.'
    default:
      return err?.message || 'Aktivasi gagal diproses. Coba lagi.'
  }
}

function sidOf(url, form) {
  return String((form ? form.get('sid') : url.searchParams.get('sid')) ?? '').trim()
}

export async function handleActivationRequest(db, req, res, logger) {
  const url = new URL(req.url, 'http://localhost')

  if (url.pathname === START_PATH && req.method === 'GET') {
    const sid = sidOf(url)
    const st = getActivationBySid(db, sid)
    if (!st || isActivationExpired(st)) return sendHtml(res, 400, expiredPage()), true
    if (st.stage === 'profile') return sendHtml(res, 200, profilePage(sid, profileFlags(st))), true
    return sendHtml(res, 200, otpPage(sid, { phone: st.phone })), true
  }

  if (url.pathname === PROFILE_PATH && req.method === 'GET') {
    const sid = sidOf(url)
    const st = getActivationBySid(db, sid)
    if (!st || isActivationExpired(st)) return sendHtml(res, 400, expiredPage()), true
    if (st.stage !== 'profile') return sendHtml(res, 200, otpPage(sid, { phone: st.phone })), true
    return sendHtml(res, 200, profilePage(sid, profileFlags(st))), true
  }

  if (url.pathname === OTP_PATH && req.method === 'POST') {
    const form = await parseForm(req).catch(() => null)
    if (!form) {
      res.writeHead(400).end()
      return true
    }
    const sid = sidOf(url, form)
    const st = getActivationBySid(db, sid)
    if (!st || isActivationExpired(st)) return sendHtml(res, 400, expiredPage()), true
    if (st.stage !== 'otp') return sendHtml(res, 200, profilePage(sid, profileFlags(st))), true
    const otp = String(form.get('otp') ?? '').trim()
    const fail = (message) => sendHtml(res, 200, otpPage(sid, { phone: st.phone, error: message }))
    if (!/^\d{6}$/.test(otp)) {
      fail('Kode OTP harus 6 digit.')
      return true
    }

    try {
      const verified = await verifyOtp({ api: icsApiFromEnv(), db, userId: st.user_id, otp })
      if (verified?.ok === false) {
        fail(errorMessage(verified))
        return true
      }
      if (!verified.requires_email && !verified.requires_pin) {
        const done = await completeActivation({ api: icsApiFromEnv(), db, userId: st.user_id })
        if (done?.ok === false) {
          fail(errorMessage(done))
          return true
        }
        return sendHtml(res, 200, okPage()), true
      }
      const fresh = getActivationBySid(db, sid) || st
      return sendHtml(res, 200, profilePage(sid, profileFlags(fresh))), true
    } catch (err) {
      logger?.warn?.({ code: err?.code }, 'activation otp failed')
      fail(errorMessage(err))
      return true
    }
  }

  if (url.pathname === PROFILE_PATH && req.method === 'POST') {
    const form = await parseForm(req).catch(() => null)
    if (!form) {
      res.writeHead(400).end()
      return true
    }
    const sid = sidOf(url, form)
    const st = getActivationBySid(db, sid)
    if (!st || isActivationExpired(st)) return sendHtml(res, 400, expiredPage()), true
    if (st.stage !== 'profile') return sendHtml(res, 200, otpPage(sid, { phone: st.phone })), true
    const flags = profileFlags(st)
    const fail = (message) => sendHtml(res, 200, profilePage(sid, { ...flags, error: message }))
    const email = st.requires_email ? String(form.get('email') ?? '').trim().toLowerCase() : ''
    const pin = st.requires_pin ? String(form.get('pin') ?? '') : ''
    if (st.requires_email && !EMAIL_RE.test(email)) {
      fail('Format email tidak valid.')
      return true
    }
    if (st.requires_pin && !PIN_RE.test(pin)) {
      fail('PIN harus 4-6 digit angka.')
      return true
    }

    try {
      const done = await completeActivation({
        api: icsApiFromEnv(),
        db,
        userId: st.user_id,
        email: st.requires_email ? email : undefined,
        pin: st.requires_pin ? pin : undefined,
      })
      if (done?.ok === false) {
        fail(errorMessage(done))
        return true
      }
      return sendHtml(res, 200, okPage()), true
    } catch (err) {
      logger?.warn?.({ code: err?.code }, 'activation complete failed')
      fail(errorMessage(err))
      return true
    }
  }

  return false
}

function profileFlags(st) {
  return {
    phone: st.phone,
    requiresEmail: Boolean(st.requires_email),
    requiresPin: Boolean(st.requires_pin),
  }
}
