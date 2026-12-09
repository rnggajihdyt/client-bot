import { hashPin, verifyPin } from '../auth.js'
import { normalizeNohp } from '../utils.js'
import { encryptToken } from './tokenStore.js'

// OAuth authorization-code sederhana vs ICS (tanpa PKCE/refresh, #13 no.1).
// Bot TIDAK memanggil /sso/authorize sendiri (butuh JWT login dashboard); ia
// hanya menyimpan `state` + redirect ke halaman /sso ICS. Frontend ICS
// meneruskan `state` ini lewat query redirect_uri karena ICS tidak menyimpan
// state (PRD v13, US-002).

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

const PIN_RE = /^\d{4,6}$/

// Siapkan `state` sekali pakai (TTL 10 menit) lalu URL halaman /sso ICS.
// `pin` disimpan sebagai hash di baris state — baru dipakai saat callback.
export function buildStartUrl(db, { pin, redirectBack } = {}) {
  if (!PIN_RE.test(String(pin ?? ''))) return { ok: false, error: 'PIN 4-6 digit wajib diisi' }
  const cfg = oauthEnv()
  if (!cfg.callbackUrl) return { ok: false, error: 'BOT_PUBLIC_URL belum diatur' }
  const state = db.createState(hashPin(pin))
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

// GET /oauth/callback?code=...&state=...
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
  const owners = (process.env.OWNERS ?? '')
    .split(',')
    .map((s) => normalizeNohp(s))
    .filter(Boolean)
  if (owners.includes(nohp)) {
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

  const upsert = db.upsertUser({
    icsUserId,
    nama: data?.name || '',
    kodeReseller,
    nohp,
    pinHash: st.pin_hash,
    tokenRef,
  })
  if (!upsert.ok) return { ok: false, status: 409, error: upsert.error }

  return { ok: true, user: upsert.user }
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
  '</style>'

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
}

function startPage(error = '') {
  return (
    PAGE_HEAD +
    '<div class="card">' +
    '<div class="brand"><span class="logo" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M12 8V4M9 14h.01M15 14h.01"/></svg></span><span>Bot Pusat<span class="sub">Hubungkan WhatsApp</span></span></div>' +
    (error ? `<div class="err">${escapeHtml(error)}</div>` : '') +
    '<form method="post" action="/oauth/start">' +
    '<label for="pin">PIN 4–6 digit</label>' +
    '<input id="pin" name="pin" type="password" inputmode="numeric" pattern="\\d{4,6}" minlength="4" maxlength="6" placeholder="4-6 digit" required autofocus>' +
    '<button type="submit">Lanjut ke Dashboard ICS</button>' +
    '</form>' +
    '<div class="note">PIN dipakai untuk tarik saldo &amp; kelola nomor.</div>' +
    '</div>'
  )
}

function resultPage(title, body) {
  return PAGE_HEAD + `<div class="card ok"><h1>${title}</h1><p>${body}</p></div>`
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

// Router OAuth pada server webhook yang sudah ada (port & domain publik sama).
export async function handleOAuthRequest(db, req, res, logger) {
  const url = new URL(req.url, 'http://localhost')
  const cfg = oauthEnv()

  if (url.pathname === cfg.startPath) {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(startPage())
      return true
    }
    if (req.method === 'POST') {
      let pin = ''
      try {
        pin = new URLSearchParams(await readBody(req)).get('pin') ?? ''
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Bad request')
        return true
      }
      const out = buildStartUrl(db, { pin })
      if (!out.ok) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(startPage(out.error))
        return true
      }
      res.writeHead(302, { Location: out.url }).end()
      return true
    }
    res.writeHead(405).end()
    return true
  }

  if (url.pathname === cfg.callbackPath && req.method === 'GET') {
    if (!cfg.clientSecret) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('SSO client secret belum diatur')
      return true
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
    if (out.ok) {
      logger?.info?.({ icsUserId: out.user.ics_user_id }, 'OAuth callback sukses')
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        resultPage('WhatsApp terhubung', 'Berhasil. Silakan kembali ke WhatsApp dan ketik <b>MENU</b>.')
      )
    } else {
      // token_ref & raw token tidak pernah masuk log — hanya status/pesan.
      logger?.warn?.({ status: out.status, error: out.error }, 'OAuth callback ditolak')
      res.writeHead(out.status, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        resultPage('OAuth ditolak', escapeHtml(out.error))
      )
    }
    return true
  }

  return false
}
