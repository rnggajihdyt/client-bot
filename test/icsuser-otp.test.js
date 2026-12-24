import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// OAuth hanya SSO; OTP WhatsApp + email/PIN diproses di /aktivasi (satu OTP).
const dir = mkdtempSync(join(tmpdir(), 'icsuser-otp-'))
const DB = join(dir, 'ics_users.sqlite')

const { openIcsDb } = await import('../src/icsuser/db.js')
const { buildStartUrl, handleOAuthRequest } = await import('../src/icsuser/oauth.js')
const { handleActivationRequest } = await import('../src/icsuser/activationWeb.js')

function makeReq(method, url, body) {
  const listeners = { data: [], end: [], error: [] }
  const req = {
    method,
    url,
    on(ev, fn) {
      ;(listeners[ev] ?? (listeners[ev] = [])).push(fn)
      if (ev === 'end') {
        if (body) for (const f of listeners.data) f(Buffer.from(body))
        for (const f of listeners.end) f()
      }
      return req
    },
  }
  return req
}

function makeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(s, h) {
      this.status = s
      this.headers = h || {}
      return this
    },
    end(b) {
      this.body = b || ''
    },
  }
}

async function callOAuth(db, method, url, body) {
  const res = makeRes()
  const handled = await handleOAuthRequest(db, makeReq(method, url, body), res)
  assert.equal(handled, true)
  return res
}

async function callActivation(db, method, url, body) {
  const res = makeRes()
  const handled = await handleActivationRequest(db, makeReq(method, url, body), res)
  assert.equal(handled, true)
  return res
}

test('oauth selesai -> redirect /aktivasi, OTP dikirim sekali, aktivasi selesai di web', async () => {
  const prev = { ...process.env }
  Object.assign(process.env, {
    BOT_PUBLIC_URL: 'https://bot.example.com',
    ICS_SSO_BASE: 'https://api.ics-store.my.id',
    ICS_API_BASE: 'https://api.ics-store.my.id',
    BOT_SERVICE_KEY: 'svc-key',
    ICS_WEB_BASE: 'https://apps-ku.com',
    OWNERS: '6285642927473',
    SSO_CLIENT_SECRET_BOT: 's',
  })

  let sentText = ''
  let sentJid = ''
  const origRuntime = globalThis.__waRuntime
  const origFetch = globalThis.fetch
  globalThis.__waRuntime = {
    clients: new Map([
      [
        'owner',
        {
          message: {
            send: async (jid, text) => {
              sentJid = jid
              sentText = text
            },
          },
        },
      ],
    ]),
  }
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url)
    if (u.endsWith('/sso/verify')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            data: {
              ics_user_id: 555,
              name: 'Uplink Uji',
              kodereseller: 'RS555',
              phone: '628777888999',
              wl_integration_token:
                'header.' + Buffer.from(JSON.stringify({ kodereseller: 'RS555' })).toString('base64url') + '.sig',
            },
          }),
      }
    }
    if (u.endsWith('/api/bot/service/activations')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            data: {
              user_id: 555,
              challenge_id: 'ch-555',
              otp: '123456',
              expires_at: new Date(Date.now() + 300000).toISOString(),
              resend_cooldown_seconds: 60,
            },
          }),
      }
    }
    if (u.endsWith('/activations/ch-555/verify')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            data: { activation_token: 'act-555', requires_email: true, requires_pin: true, expires_in: 600 },
          }),
      }
    }
    if (u.endsWith('/activations/ch-555/complete')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            data: {
              user_id: 555,
              access_token: 'access-555',
              refresh_token: 'refresh-555',
              expires_in: 900,
              user: {
                user_id: 555,
                phone: '08777888999',
                nama: 'Uplink Uji',
                kodereseller: 'RS555',
                referral_code: 'ABCDEFGH',
                email: JSON.parse(opts.body).email,
              },
            },
          }),
      }
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ success: false, code: 'NOT_FOUND' }) }
  }

  try {
    const db = openIcsDb(DB)
    const start = buildStartUrl(db)
    assert.ok(start.ok)
    const state = start.state

    const cb = await callOAuth(db, 'GET', `/oauth/callback?code=c&state=${state}`)
    assert.equal(cb.status, 302)
    assert.match(cb.headers.Location, /^https:\/\/bot\.example\.com\/aktivasi\?sid=[a-f0-9]{64}$/)
    const sid = cb.headers.Location.split('sid=')[1]
    assert.ok(sid)
    // OTP hanya dikirim sekali (dari aktivasi), tidak ada halaman OTP di /oauth.
    assert.equal(sentJid, '628777888999@s.whatsapp.net')
    assert.match(sentText, /123456/)
    assert.equal(cb.body, '')

    const page = await callActivation(db, 'GET', `/aktivasi?sid=${sid}`)
    assert.equal(page.status, 200)
    assert.match(page.body, /name="otp"/)

    const verified = await callActivation(db, 'POST', '/aktivasi/otp', `sid=${sid}&otp=123456`)
    assert.match(verified.body, /name="email"/)
    assert.match(verified.body, /name="pin"/)

    const done = await callActivation(
      db,
      'POST',
      '/aktivasi/lengkapi',
      `sid=${sid}&email=budi%40example.com&pin=1234`
    )
    assert.equal(done.status, 200)
    assert.match(done.body, /Aktivasi selesai/)
    assert.equal(db.getTokens('555').access_token, 'access-555')
    db.close()
  } finally {
    globalThis.fetch = origFetch
    if (origRuntime === undefined) delete globalThis.__waRuntime
    else globalThis.__waRuntime = origRuntime
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k]
    Object.assign(process.env, prev)
  }
})
