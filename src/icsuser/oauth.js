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
  '<style>body{font:16px system-ui;display:grid;place-items:center;min-height:100vh;margin:0;background:#0f172a;color:#e2e8f0}' +
  'input{padding:.6rem;font-size:1rem;border-radius:.5rem;border:1px solid #475569;background:#1e293b;color:inherit;width:12rem}' +
  'button{margin-top:1rem;padding:.6rem 1.2rem;font-size:1rem;border:0;border-radius:.5rem;background:#059669;color:#fff;cursor:pointer}' +
  'p{max-width:24rem;text-align:center;color:#94a3b8}</style>'

function startPage(error = '') {
  return (
    PAGE_HEAD +
    '<form method="post" action="/oauth/start"><h1>Hubungkan WhatsApp</h1>' +
    '<p>Masukkan PIN. PIN ini dipakai untuk tarik saldo dan kelola nomor.</p>' +
    (error ? `<p style="color:#f87171">${error}</p>` : '') +
    '<input name="pin" inputmode="numeric" pattern="\\d{4,6}" minlength="4" maxlength="6" required autofocus>' +
    '<br><button type="submit">Lanjut ke dashboard ICS</button></form>'
  )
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
        PAGE_HEAD + '<div><h1>WhatsApp terhubung</h1><p>Silakan kembali ke WhatsApp dan ketik <b>MENU</b>.</p></div>'
      )
    } else {
      // token_ref & raw token tidak pernah masuk log — hanya status/pesan.
      logger?.warn?.({ status: out.status, error: out.error }, 'OAuth callback ditolak')
      res.writeHead(out.status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(`OAuth ditolak: ${out.error}`)
    }
    return true
  }

  return false
}
