import { verifyPin } from '../auth.js'
import { normalizeNohp, toJid } from '../utils.js'
import { config } from '../config.js'
import { icsApiFromEnv } from './api.js'
import { activationUrl, startActivation } from './activation.js'

// OAuth authorization-code sederhana vs ICS (tanpa PKCE/refresh, #13 no.1).
// Bot TIDAK memanggil /sso/authorize sendiri (butuh JWT login dashboard); ia
// hanya menyimpan `state` + redirect ke halaman /sso ICS. Frontend ICS
// meneruskan `state` ini lewat query redirect_uri karena ICS tidak menyimpan
// state (PRD v13, US-002).
//
// OAuth hanya memastikan identitas akun ICS. Setelah callback, bot langsung
// memulai aktivasi pusat dan mengalihkan user ke halaman /aktivasi; OTP
// WhatsApp dan email/PIN diproses di halaman itu, bukan di /oauth.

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
    callbackPath: '/oauth/callback',
    startPath: '/oauth/start',
    callbackUrl: publicBase ? `${publicBase}/oauth/callback` : '',
    clientSecret: env.SSO_CLIENT_SECRET_BOT || '',
  }
}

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

// Kirim OTP lewat sesi WA pusat (bootstrap owner).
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

export function maskNohp(nohp) {
  const d = normalizeNohp(nohp)
  if (d.length < 6) return d
  return `${d.slice(0, 4)}****${d.slice(-3)}`
}

// GET /oauth/callback?code=...&state=...
// Tukar code, lalu langsung mulai aktivasi bot pusat (OTP WA dikirim sekali).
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

  try {
    const started = await startActivation({
      api: icsApiFromEnv(),
      db,
      userId: icsUserId,
      phone: nohp,
      sendOtp: (to, otp) => sendOtp(to, otp),
    })
    return {
      ok: true,
      userId: icsUserId,
      sid: started.sid,
      nohp,
      sent: started.sent,
      url: activationUrl(started.sid),
    }
  } catch (err) {
    return { ok: false, status: err?.status || 502, error: err?.message || 'Gagal memulai aktivasi bot' }
  }
}
// Dipakai command TUKAR/TNO/HNO.
export function checkPin(user, pin) {
  return Boolean(user?.pin_hash) && verifyPin(pin, user.pin_hash)
}

export const PAGE_HEAD =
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

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

export const BRAND =
  '<div class="brand"><span class="logo" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M12 8V4M9 14h.01M15 14h.01"/></svg></span><span>Bot Pusat<span class="sub">Hubungkan WhatsApp</span></span></div>'

function startPage() {
  return (
    PAGE_HEAD +
    '<div class="card">' +
    BRAND +
    '<p>Hubungkan akun ICS Anda ke Bot Pusat. Setelah login dashboard ICS, Anda akan diarahkan ke halaman aktivasi OTP WhatsApp.</p>' +
    '<form method="post" action="/oauth/start"><button type="submit">Mulai Hubungkan</button></form>' +
    '<div class="note">Butuh akun ICS aktif.</div>' +
    '</div>'
  )
}

export function resultPage(title, body) {
  return PAGE_HEAD + `<div class="card ok"><h1>${title}</h1><p>${body}</p></div>`
}

export function sendHtml(res, status, html) {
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

export async function parseForm(req) {
  return new URLSearchParams(await readBody(req))
}

// Router OAuth pada server webhook yang sudah ada (port & domain publik sama).
// OAuth hanya memverifikasi identitas via SSO; OTP + email/PIN sepenuhnya
// ditangani halaman aktivasi bot (/aktivasi) supaya hanya ada satu OTP.
export async function handleOAuthRequest(db, req, res, logger) {
  const url = new URL(req.url, 'http://localhost')
  const cfg = oauthEnv()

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
    if (!out.url) {
      return sendHtml(res, 500, resultPage('Gagal', 'BOT_PUBLIC_URL belum diatur')), true
    }
    if (!out.sent) {
      logger?.warn?.({ nohp: maskNohp(out.nohp) }, 'OTP aktivasi gagal terkirim')
      return sendHtml(
        res,
        502,
        resultPage('OTP gagal dikirim', 'Bot pusat sedang offline. Coba lagi saat bot aktif.')
      ), true
    }
    logger?.info?.({ icsUserId: out.userId }, 'OAuth selesai, lanjut aktivasi bot')
    return redirect(res, out.url), true
  }

  if (url.pathname.startsWith('/oauth/')) {
    return sendHtml(res, 410, resultPage('Halaman tidak tersedia', 'Silakan mulai dari <a href="/oauth/start">halaman hubungkan</a>.')), true
  }
  return false
}