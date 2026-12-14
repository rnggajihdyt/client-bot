import { hashPin, verifyPin } from '../auth.js'
import { normalizeNohp, toJid } from '../utils.js'
import { encryptToken, decryptToken } from './tokenStore.js'
import { config } from '../config.js'

// OAuth authorization-code sederhana vs ICS (tanpa PKCE/refresh, #13 no.1).
// Bot TIDAK memanggil /sso/authorize sendiri (butuh JWT login dashboard); ia
// hanya menyimpan `state` + redirect ke halaman /sso ICS. Frontend ICS
// meneruskan `state` ini lewat query redirect_uri karena ICS tidak menyimpan
// state (PRD v13, US-002).
//
// Alur OTP: PIN tidak lagi diminta sebelum redirect. Setelah ICS callback bot
// baru tahu nomor akun, lalu mengirim OTP ke nomor itu (via sesi WA pusat) untuk
// memastikan nomor aktif WhatsApp. OTP diverifikasi → baru PIN diminta.

function icsSsoBase(env = process.env) {
  return (env.ICS_SSO_BASE || env.ICS_BASE_URL || 'https://api.ics-store.my.id').replace(/\/+$/, '')
}

export function oauthEnv(env = process.env) {
  const apiBase = icsSsoBase(env)
  const webBase = (env.ICS_WEB_BASE || apiBase.replace(/\/api$/, '')).replace(/\/+$/, '')
  const publicBase = (env.BOT_PUBLIC_URL || env.WEBHOOK_BASE_URL || '').replace(/\/+$/, '')
  return {
    ssoVerify: `${apiBase}/sso/verify`,
    ssoPage: `${webBase}/sso`,
    changePhone: `${apiBase}/bot/change-phone`,
    callbackPath: '/oauth/callback',
    startPath: '/oauth/start',
    callbackUrl: publicBase ? `${publicBase}/oauth/callback` : '',
    clientSecret: env.SSO_CLIENT_SECRET_BOT || '',
  }
}

const PIN_RE = /^\d{4,6}$/
const OTP_RE = /^\d{6}$/
const OTP_TTL_MS = 5 * 60 * 1000
const RESEND_COOLDOWN_MS = 60 * 1000
const OTP_MAX_TRY = 5

// Siapkan `state` sekali pakai (TTL 10 menit) lalu URL halaman /sso ICS.
export function buildStartUrl(db, { redirectBack } = {}) {
  const cfg = oauthEnv()
  if (!cfg.callbackUrl) return { ok: false, error: 'BOT_PUBLIC_URL belum diatur' }
  const state = db.createState()
  const redirectUri = new URL(cfg.callbackUrl)
  redirectUri.searchParams.set('state', state)
  if (redirectBack) redirectUri.searchParams.set('redirect', redirectBack)
  return {
    ok: true,
    state,
    url: `${cfg.ssoPage}?redirect_uri=${encodeURIComponent(redirectUri.toString())}&client=bot`,
  }
}

async function exchangeCode(code, clientSecret) {
  const { ssoVerify } = oauthEnv()
  const res = await fetch(ssoVerify, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, client_secret: clientSecret }),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`ICS SSO: respons bukan JSON (HTTP ${res.status})`)
  }
  if (!res.ok || json?.success === false) {
    throw new Error(`ICS SSO: ${json?.message ?? `HTTP ${res.status}`}`)
  }
  return json.data
}

// Ganti nomor akun ICS (dipanggil hanya bila nomor berubah). Token = JWT uplink.
async function changeIcsPhone(tokenRef, nohp) {
  const token = decryptToken(tokenRef)
  if (!token) return { ok: false, error: 'token tidak tersedia' }
  try {
    const res = await fetch(oauthEnv().changePhone, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ phone: nohp }),
      signal: AbortSignal.timeout(20_000),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok || json?.success === false) {
      return { ok: false, error: json?.message ?? `HTTP ${res.status}` }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err?.message ?? 'gagal menghubungi ICS' }
  }
}

function genOtp() {
  return String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0')
}

// Kirim OTP lewat sesi WA pusat (bootstrap owner). Gagal kirim bukan error fatal;
// user tetap bisa minta ulang / ganti nomor.
async function sendOtp(nohp, code) {
  const client = globalThis.__waRuntime?.clients?.get?.(config.sessionId)
  if (!client) return false
  try {
    await client.message.send(
      toJid(nohp),
      `Kode OTP Bot Pusat: ${code}\nBerlaku 5 menit. Jangan bagikan kode ini kepada siapa pun.`
    )
    return true
  } catch {
    return false
  }
}

function maskNohp(nohp) {
  const d = normalizeNohp(nohp)
  if (d.length < 6) return d
  return `${d.slice(0, 4)}****${d.slice(-3)}`
}

function ownersList() {
  return (process.env.OWNERS ?? '')
    .split(',')
    .map((s) => normalizeNohp(s))
    .filter(Boolean)
}

// GET /oauth/callback?code=...&state=...
// Tukar code, lalu buka sesi OTP. Akun BELUM dibuat; baru setelah OTP + PIN.
export async function handleCallback(db, { code, state, clientSecret }) {
  if (!code || !state) return { ok: false, status: 400, error: 'code/state wajib ada' }
  const st = db.consumeState(state)
  if (!st) return { ok: false, status: 400, error: 'state tidak dikenal atau kedaluwarsa' }

  let data
  try {
    data = await exchangeCode(code, clientSecret)
  } catch (err) {
    return { ok: false, status: 502, error: err.message }
  }

  const icsUserId = data?.ics_user_id
  const nohp = normalizeNohp(data?.phone)
  if (!icsUserId || !nohp) {
    return { ok: false, status: 502, error: 'ICS SSO: data identitas tidak lengkap' }
  }

  // Nomor owner pusat (OWNERS) tidak boleh diikat sebagai uplink: ia penerima
  // kas, bukan pengguna yang menarik profit. Owner tetap lolos sebagai super
  // admin di handler (dicek sebelum resolvePusatIdentity).
  if (ownersList().includes(nohp)) {
    return { ok: false, status: 409, error: 'nomor owner tidak bisa diikat sebagai uplink' }
  }

  // Kode verify lama tidak mengirim kodereseller; fallback baca JWT (payload
  // tidak perlu diverifikasi — token datang langsung dari ICS via HTTPS).
  const kodeReseller =
    data?.kodereseller ||
    (() => {
      try {
        return JSON.parse(Buffer.from(String(data?.wl_integration_token ?? '').split('.')[1], 'base64url')).kodereseller ?? ''
      } catch {
        return ''
      }
    })()

  const tokenRef = encryptToken(data?.wl_integration_token || '')
  if (!tokenRef) return { ok: false, status: 502, error: 'ICS SSO: token tidak diterima' }

  // Nomor sudah terikat akun lain → tolak, jangan timpa (US-002).
  const existing = db.findByNohp(nohp)
  if (existing && String(existing.ics_user_id) !== String(icsUserId)) {
    return { ok: false, status: 409, error: 'nomor sudah terikat akun lain' }
  }

  const sid = db.createOtpSession({
    icsUserId,
    nohp,
    nama: data?.name || '',
    kodeReseller,
    tokenRef,
  })
  const code6 = genOtp()
  db.setSessionOtp(sid, hashPin(code6), new Date(Date.now() + OTP_TTL_MS).toISOString())
  const sent = await sendOtp(nohp, code6)
  return { ok: true, sid, nohp, kodeReseller, tokenRef, sent }
}

function cooldownSec(sess, now = Date.now()) {
  const sentAt = Date.parse(sess.otp_until) - OTP_TTL_MS
  if (!Number.isFinite(sentAt)) return 0
  return Math.max(0, Math.ceil((sentAt + RESEND_COOLDOWN_MS - now) / 1000))
}

// Dipakai command TARIK/TNO/HNO.
export function checkPin(user, pin) {
  return Boolean(user?.pin_hash) && verifyPin(pin, user.pin_hash)
}

const PAGE_HEAD =
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
  '<style>' +
  '*{box-sizing:border-box;margin:0;padding:0}' +
  'body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:linear-gradient(135deg,#0f172a 0%,#1e293b 100%);color:#e2e8f0;min-height:100vh;display:grid;place-items:center;padding:24px}' +
  '.card{background:#1e293b;border:1px solid #334155;border-radius:20px;padding:40px 36px;width:100%;max-width:400px;box-shadow:0 24px 60px rgba(0,0,0,.45)}' +
  '.brand{display:flex;align-items:center;gap:10px;font-weight:800;font-size:22px;letter-spacing:.5px;margin-bottom:6px}' +
  '.brand .logo{width:38px;height:38px;border-radius:11px;background:linear-gradient(135deg,#10b981,#059669);display:grid;place-items:center;font-size:20px;flex:none}' +
  '.brand .sub{font-weight:500;font-size:14px;color:#94a3b8;display:block}' +
  'p{color:#cbd5e1;font-size:14px;margin:12px 0 24px}' +
  'label{display:block;font-size:13px;font-weight:600;color:#94a3b8;margin-bottom:8px;letter-spacing:.3px}' +
  'input{width:100%;padding:14px 16px;font-size:20px;letter-spacing:6px;text-align:center;border-radius:12px;border:1px solid #475569;background:#0f172a;color:#f1f5f9;outline:none;transition:border-color .15s}' +
  'input:focus{border-color:#10b981}' +
  'button{width:100%;margin-top:20px;padding:14px;font-size:15px;font-weight:700;border:0;border-radius:12px;background:linear-gradient(135deg,#10b981,#059669);color:#fff;cursor:pointer;transition:filter .15s,transform .05s}' +
  'button:hover{filter:brightness(1.08)}' +
  'button:active{transform:translateY(1px)}' +
  '.err{background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.4);color:#fca5a5;padding:12px 14px;border-radius:12px;font-size:14px;margin-bottom:16px}' +
  '.ok{text-align:center}' +
  '.ok h1{font-size:22px;margin-bottom:8px}' +
  '.ok p{font-size:15px}' +
  '.note{margin-top:20px;font-size:12px;color:#64748b;text-align:center}' +
  '.muted{margin:14px 0 0;font-size:13px;color:#94a3b8;text-align:center}' +
  '.muted a{color:#34d399;text-decoration:none}' +
  '.modal{position:fixed;inset:0;background:rgba(2,6,23,.75);display:none;place-items:center;padding:24px}' +
  '.modal .box{background:#1e293b;border:1px solid #334155;border-radius:16px;padding:28px;width:100%;max-width:380px}' +
  '.modal .box h2{font-size:17px;margin-bottom:6px}' +
  '.modal .box p{font-size:13px;margin:8px 0 16px}' +
  '.ghost{background:#334155;margin-top:10px}' +
  '</style>'

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

const BRAND =
  '<div class="brand"><span class="logo" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M12 8V4M9 14h.01M15 14h.01"/></svg></span><span>Bot Pusat<span class="sub">Hubungkan WhatsApp</span></span></div>'

function startPage() {
  return (
    PAGE_HEAD +
    '<div class="card">' +
    BRAND +
    '<p>Hubungkan akun ICS Anda ke Bot Pusat. Anda akan diarahkan ke dashboard ICS untuk login, lalu memverifikasi nomor WhatsApp.</p>' +
    '<form method="post" action="/oauth/start"><button type="submit">Mulai Hubungkan</button></form>' +
    '<div class="note">Butuh akun ICS aktif.</div>' +
    '</div>'
  )
}

function resultPage(title, body) {
  return PAGE_HEAD + `<div class="card ok"><h1>${title}</h1><p>${body}</p></div>`
}

function otpPage(sid, { nohp, error = '', cooldown = 0 } = {}) {
  return (
    PAGE_HEAD +
    '<div class="card">' +
    BRAND +
    (error ? `<div class="err">${escapeHtml(error)}</div>` : '') +
    `<p>Kode OTP dikirim ke WhatsApp <b>${escapeHtml(maskNohp(nohp))}</b>. Masukkan 6 digit.</p>` +
    '<form method="post" action="/oauth/otp">' +
    `<input type="hidden" name="sid" value="${escapeHtml(sid)}">` +
    '<label for="otp">Kode OTP</label>' +
    '<input id="otp" name="otp" inputmode="numeric" pattern="\\d{6}" maxlength="6" placeholder="6 digit" required autofocus>' +
    '<button type="submit">Verifikasi</button>' +
    '</form>' +
    `<p class="muted" id="resend-note">Otp tidak masuk? <a href="#" id="resend-link">coba lagi dalam <span id="cd">${cooldown}</span></a></p>` +
    `<form method="post" action="/oauth/otp/resend" id="resend-form" style="display:none"><input type="hidden" name="sid" value="${escapeHtml(sid)}"></form>` +
    '<p class="muted"><a href="#" id="nomor-link">nomor tidak aktif?</a></p>' +
    '<div class="modal" id="modal"><div class="box">' +
    '<h2>Ganti nomor</h2><p>Masukkan nomor WhatsApp yang aktif. Kami kirim OTP ke nomor baru untuk verifikasi.</p>' +
    '<form method="post" action="/oauth/number">' +
    `<input type="hidden" name="sid" value="${escapeHtml(sid)}">` +
    '<label for="newnohp">Nomor WhatsApp baru</label>' +
    '<input id="newnohp" name="nohp" type="tel" inputmode="numeric" placeholder="08xxxxxxxxxx" required autofocus>' +
    '<button type="submit">Kirim OTP</button>' +
    '<button type="button" class="ghost" id="modal-cancel">Batal</button>' +
    '</form></div></div>' +
    '<script>' +
    '(function(){' +
    'var n=' + JSON.stringify(cooldown) + ';' +
    'var cd=document.getElementById("cd");' +
    'var form=document.getElementById("resend-form");' +
    'function tick(){if(n>0){cd.textContent=n;n--;setTimeout(tick,1000);}else{document.getElementById("resend-note").innerHTML=\'Otp tidak masuk? \';var a=document.createElement("a");a.href="#";a.textContent="kirim ulang";a.onclick=function(e){e.preventDefault();form.submit();};document.getElementById("resend-note").appendChild(a);}}' +
    'tick();' +
    'document.getElementById("nomor-link").addEventListener("click",function(e){e.preventDefault();document.getElementById("modal").style.display="grid";});' +
    'document.getElementById("modal-cancel").addEventListener("click",function(e){e.preventDefault();document.getElementById("modal").style.display="none";});' +
    '})();' +
    '</script>' +
    '</div>'
  )
}

function pinPage(sid, { nohp, error = '' } = {}) {
  return (
    PAGE_HEAD +
    '<div class="card">' +
    BRAND +
    (error ? `<div class="err">${escapeHtml(error)}</div>` : '') +
    `<p>Nomor <b>${escapeHtml(maskNohp(nohp))}</b> terverifikasi. Buat PIN 4–6 digit untuk tarik saldo &amp; kelola nomor.</p>` +
    '<form method="post" action="/oauth/pin">' +
    `<input type="hidden" name="sid" value="${escapeHtml(sid)}">` +
    '<label for="pin">PIN 4–6 digit</label>' +
    '<input id="pin" name="pin" type="password" inputmode="numeric" pattern="\\d{4,6}" minlength="4" maxlength="6" placeholder="4-6 digit" required autofocus>' +
    '<button type="submit">Aktifkan</button>' +
    '</form>' +
    '</div>'
  )
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(html)
}

function redirect(res, location) {
  res.writeHead(302, { Location: location }).end()
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (c) => {
      body += c
      if (body.length > 4096) reject(new Error('body terlalu besar'))
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

async function parseForm(req) {
  return new URLSearchParams(await readBody(req))
}

// Router OAuth pada server webhook yang sudah ada (port & domain publik sama).
export async function handleOAuthRequest(db, req, res, logger) {
  const url = new URL(req.url, 'http://localhost')
  const cfg = oauthEnv()
  const otpPath = '/oauth/otp'
  const resendPath = '/oauth/otp/resend'
  const numberPath = '/oauth/number'
  const pinPath = '/oauth/pin'

  // ---- Mulai ----
  if (url.pathname === cfg.startPath) {
    if (req.method === 'GET') return sendHtml(res, 200, startPage()), true
    if (req.method === 'POST') {
      const out = buildStartUrl(db)
      if (!out.ok) return sendHtml(res, 400, startPage()), true
      return redirect(res, out.url), true
    }
    res.writeHead(405).end()
    return true
  }

  // ---- Callback ICS → kirim OTP ----
  if (url.pathname === cfg.callbackPath && req.method === 'GET') {
    if (!cfg.clientSecret) {
      return sendHtml(res, 500, resultPage('Gagal', 'SSO client secret belum diatur')), true
    }
    let out
    try {
      out = await handleCallback(db, {
        code: url.searchParams.get('code'),
        state: url.searchParams.get('state'),
        clientSecret: cfg.clientSecret,
      })
    } catch (err) {
      out = { ok: false, status: 500, error: err?.message ?? 'internal error' }
    }
    if (!out.ok) {
      logger?.warn?.({ status: out.status, error: out.error }, 'OAuth callback ditolak')
      return sendHtml(res, out.status, resultPage('OAuth ditolak', escapeHtml(out.error))), true
    }
    logger?.info?.({ icsUserId: out.sid ? 'pending' : '' }, 'OAuth callback: OTP dikirim')
    if (!out.sent) logger?.warn?.({ nohp: maskNohp(out.nohp) }, 'OTP gagal terkirim (nomor/klien?)')
    const err = out.sent ? '' : 'Bot pusat sedang offline (sesi WhatsApp tidak terhubung), OTP tidak terkirim. Coba lagi saat bot aktif, atau ganti nomor.'
    return sendHtml(res, 200, otpPage(out.sid, { nohp: out.nohp, cooldown: 60, error: err })), true
  }

  // ---- Halaman OTP ----
  if (url.pathname === otpPath && req.method === 'GET') {
    const sess = db.getSession(url.searchParams.get('sid'))
    if (!sess) return sendHtml(res, 400, resultPage('Sesi berakhir', 'Silakan ulangi proses hubungkan.')), true
    if (sess.step === 'pin') return redirect(res, `${pinPath}?sid=${encodeURIComponent(sess.state)}`), true
    return sendHtml(res, 200, otpPage(sess.state, { nohp: sess.nohp, cooldown: cooldownSec(sess) })), true
  }

  // ---- Verifikasi OTP ----
  if (url.pathname === otpPath && req.method === 'POST') {
    const form = await parseForm(req).catch(() => null)
    if (!form) { res.writeHead(400).end(); return true }
    const sid = form.get('sid') ?? ''
    const otp = String(form.get('otp') ?? '').trim()
    const sess = db.getSession(sid)
    if (!sess) return sendHtml(res, 400, resultPage('Sesi berakhir', 'Silakan ulangi proses hubungkan.')), true
    if (sess.step !== 'otp') return redirect(res, `${pinPath}?sid=${encodeURIComponent(sid)}`), true
    const fail = () => sendHtml(res, 200, otpPage(sid, { nohp: sess.nohp, error: 'Kode OTP salah atau kedaluwarsa.', cooldown: cooldownSec(sess) }))
    if (!OTP_RE.test(otp)) return fail(), true
    if (sess.otp_try >= OTP_MAX_TRY) {
      return sendHtml(res, 200, otpPage(sid, { nohp: sess.nohp, error: 'Terlalu banyak percobaan. Minta kode baru.', cooldown: cooldownSec(sess) })), true
    }
    const notExpired = Date.parse(sess.otp_until) > Date.now()
    if (!notExpired || !sess.otp_hash || !verifyPin(otp, sess.otp_hash)) {
      db.incOtpTry(sid)
      return fail(), true
    }
    db.setSessionStep(sid, 'pin')
    return sendHtml(res, 200, pinPage(sid, { nohp: sess.nohp })), true
  }

  // ---- Kirim ulang OTP ----
  if (url.pathname === resendPath && req.method === 'POST') {
    const form = await parseForm(req).catch(() => null)
    if (!form) { res.writeHead(400).end(); return true }
    const sid = form.get('sid') ?? ''
    const sess = db.getSession(sid)
    if (!sess) return sendHtml(res, 400, resultPage('Sesi berakhir', 'Silakan ulangi proses hubungkan.')), true
    const wait = cooldownSec(sess)
    if (wait > 0) {
      return sendHtml(res, 200, otpPage(sid, { nohp: sess.nohp, error: `Tunggu ${wait} detik sebelum kirim ulang.`, cooldown: wait })), true
    }
    const code6 = genOtp()
    db.setSessionOtp(sid, hashPin(code6), new Date(Date.now() + OTP_TTL_MS).toISOString())
    db.setSessionStep(sid, 'otp')
    const sent = await sendOtp(sess.nohp, code6)
    return sendHtml(res, 200, otpPage(sid, { nohp: sess.nohp, error: sent ? '' : 'OTP gagal dikirim. Coba lagi atau ganti nomor.', cooldown: 60 })), true
  }

  // ---- Ganti nomor (kirim OTP ke nomor baru) ----
  if (url.pathname === numberPath && req.method === 'POST') {
    const form = await parseForm(req).catch(() => null)
    if (!form) { res.writeHead(400).end(); return true }
    const sid = form.get('sid') ?? ''
    const sess = db.getSession(sid)
    if (!sess) return sendHtml(res, 400, resultPage('Sesi berakhir', 'Silakan ulangi proses hubungkan.')), true
    const newNohp = normalizeNohp(form.get('nohp'))
    if (!newNohp) {
      return sendHtml(res, 200, otpPage(sid, { nohp: sess.nohp, error: 'Nomor tidak valid.', cooldown: cooldownSec(sess) })), true
    }
    const holder = db.findByNohp(newNohp)
    if (holder && String(holder.ics_user_id) !== String(sess.ics_user_id)) {
      return sendHtml(res, 200, otpPage(sid, { nohp: sess.nohp, error: 'Nomor sudah terikat akun lain.', cooldown: cooldownSec(sess) })), true
    }
    const code6 = genOtp()
    db.setSessionNumber(sid, newNohp)
    db.setSessionOtp(sid, hashPin(code6), new Date(Date.now() + OTP_TTL_MS).toISOString())
    db.setSessionStep(sid, 'otp')
    const sent = await sendOtp(newNohp, code6)
    return sendHtml(res, 200, otpPage(sid, { nohp: newNohp, error: sent ? '' : 'OTP gagal dikirim ke nomor baru.', cooldown: 60 })), true
  }

  // ---- Halaman PIN ----
  if (url.pathname === pinPath && req.method === 'GET') {
    const sess = db.getSession(url.searchParams.get('sid'))
    if (!sess) return sendHtml(res, 400, resultPage('Sesi berakhir', 'Silakan ulangi proses hubungkan.')), true
    if (sess.step !== 'pin') return redirect(res, `${otpPath}?sid=${encodeURIComponent(sess.state)}`), true
    return sendHtml(res, 200, pinPage(sess.state, { nohp: sess.nohp })), true
  }

  // ---- Finalisasi PIN ----
  if (url.pathname === pinPath && req.method === 'POST') {
    const form = await parseForm(req).catch(() => null)
    if (!form) { res.writeHead(400).end(); return true }
    const sid = form.get('sid') ?? ''
    const pin = String(form.get('pin') ?? '')
    const sess = db.getSession(sid)
    if (!sess) return sendHtml(res, 400, resultPage('Sesi berakhir', 'Silakan ulangi proses hubungkan.')), true
    if (sess.step !== 'pin') return redirect(res, `${otpPath}?sid=${encodeURIComponent(sid)}`), true
    if (!PIN_RE.test(pin)) {
      return sendHtml(res, 200, pinPage(sid, { nohp: sess.nohp, error: 'PIN harus 4–6 digit angka.' })), true
    }

    // Nomor berubah → selaraskan dulu ke akun ICS. Gagal = jangan lanjut (biar
    // bot tidak menyimpan nomor yang tak ada di akun ICS).
    const changed = normalizeNohp(sess.nohp) !== normalizeNohp(sess.ics_nohp)
    if (changed) {
      const r = await changeIcsPhone(sess.token_ref || '', sess.nohp)
      if (!r.ok) {
        logger?.warn?.({ error: r.error }, 'ganti nomor ICS gagal')
        return sendHtml(res, 200, pinPage(sid, { nohp: sess.nohp, error: `Gagal menyimpan nomor ke ICS: ${r.error}` })), true
      }
    }

    const upsert = db.upsertUser({
      icsUserId: sess.ics_user_id,
      nama: sess.nama || '',
      kodeReseller: sess.kode_reseller || '',
      nohp: sess.nohp,
      pinHash: hashPin(pin),
      tokenRef: sess.token_ref || '',
    })
    if (!upsert.ok) {
      return sendHtml(res, 200, pinPage(sid, { nohp: sess.nohp, error: upsert.error })), true
    }
    db.deleteSession(sid)
    logger?.info?.({ icsUserId: sess.ics_user_id }, 'OAuth selesai (OTP + PIN)')
    return sendHtml(res, 200, resultPage('WhatsApp terhubung', 'Berhasil. Silakan kembali ke WhatsApp dan ketik <b>MENU</b>.')), true
  }

  return false
}
