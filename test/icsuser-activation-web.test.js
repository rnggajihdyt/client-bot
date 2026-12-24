import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Halaman aktivasi bot pusat: tautan sid -> form OTP -> form email/PIN.
const dir = mkdtempSync(join(tmpdir(), 'icsuser-activation-web-'))

const { openIcsDb } = await import('../src/icsuser/db.js')
const { startActivation, getActivationState } = await import('../src/icsuser/activation.js')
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

async function call(db, method, url, body) {
  const res = makeRes()
  const handled = await handleActivationRequest(db, makeReq(method, url, body), res)
  assert.equal(handled, true)
  return res
}

test('aktivasi web: sid -> OTP di web -> email/PIN -> token tersimpan, state dibersihkan', async () => {
  const origFetch = globalThis.fetch
  const origKey = process.env.BOT_SERVICE_KEY
  const origBase = process.env.ICS_API_BASE
  process.env.BOT_SERVICE_KEY = 'svc-key'
  process.env.ICS_API_BASE = 'https://ics.test'

  const requests = []
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url)
    const body = opts.body ? JSON.parse(opts.body) : null
    requests.push({ url: u, body })
    if (u.endsWith('/activations/ch-web/verify')) {
      if (body.otp !== '123456') {
        return { ok: false, status: 400, text: async () => JSON.stringify({ success: false, code: 'OTP_INVALID' }) }
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            data: { activation_token: 'act-token', requires_email: true, requires_pin: true, expires_in: 600 },
          }),
      }
    }
    if (u.endsWith('/activations/ch-web/complete')) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            success: true,
            data: {
              user_id: 77,
              access_token: 'access',
              refresh_token: 'refresh',
              expires_in: 900,
              user: { user_id: 77, phone: '0812', nama: 'Budi', referral_code: 'LH5S7MMV' },
            },
          }),
      }
    }
    return { ok: false, status: 404, text: async () => JSON.stringify({ success: false, code: 'NOT_FOUND' }) }
  }

  try {
    const db = openIcsDb(join(dir, 'activation.sqlite'))
    const started = await startActivation({
      api: {
        startActivation: async () => ({
          success: true,
          data: { challenge_id: 'ch-web', otp: '123456', expires_at: new Date(Date.now() + 300000).toISOString() },
        }),
      },
      db,
      userId: '77',
      phone: '0812',
      sendOtp: async () => true,
    })
    assert.match(started.sid, /^[a-f0-9]{64}$/)

    const page = await call(db, 'GET', `/aktivasi?sid=${started.sid}`)
    assert.equal(page.status, 200)
    assert.match(page.body, /name="otp"/)
    assert.match(page.body, /name="sid" value="/)

    const bad = await call(db, 'POST', '/aktivasi/otp', `sid=${started.sid}&otp=000000`)
    assert.equal(bad.status, 200)
    assert.match(bad.body, /Kode OTP salah/)
    assert.equal(getActivationState(db, '77').stage, 'otp')

    const ok = await call(db, 'POST', '/aktivasi/otp', `sid=${started.sid}&otp=123456`)
    assert.equal(ok.status, 200)
    assert.match(ok.body, /name="email"/)
    assert.match(ok.body, /name="pin"/)
    assert.equal(getActivationState(db, '77').stage, 'profile')

    const done = await call(
      db,
      'POST',
      '/aktivasi/lengkapi',
      `sid=${started.sid}&email=budi%40example.com&pin=1234`
    )
    assert.equal(done.status, 200)
    assert.match(done.body, /Aktivasi selesai/)

    const complete = requests.find((r) => r.url.endsWith('/complete'))
    assert.equal(complete.body.email, 'budi@example.com')
    assert.equal(complete.body.pin, '1234')
    assert.equal(getActivationState(db, '77'), null)
    assert.equal(db.getTokens('77').access_token, 'access')

    const again = await call(db, 'GET', `/aktivasi?sid=${started.sid}`)
    assert.equal(again.status, 400)
    assert.match(again.body, /kedaluwarsa/)
    db.close()
  } finally {
    globalThis.fetch = origFetch
    if (origKey === undefined) delete process.env.BOT_SERVICE_KEY
    else process.env.BOT_SERVICE_KEY = origKey
    if (origBase === undefined) delete process.env.ICS_API_BASE
    else process.env.ICS_API_BASE = origBase
  }
})

test('aktivasi web: sid tak dikenal ditolak', async () => {
  const db = openIcsDb(join(dir, 'unknown.sqlite'))
  const res = await call(db, 'GET', '/aktivasi?sid=tidakada')
  assert.equal(res.status, 400)
  assert.match(res.body, /kedaluwarsa/)
  db.close()
})
