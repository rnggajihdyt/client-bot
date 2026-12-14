import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Alur OTP: callback ICS → OTP dikirim via WA pusat → verifikasi → PIN → user.
// Memakai handleOAuthRequest end-to-end dengan req/res tiruan + client WA palsu.

const dir = mkdtempSync(join(tmpdir(), 'icsuser-otp-'))
const DB = join(dir, 'ics_users.sqlite')

const { openIcsDb } = await import('../src/icsuser/db.js')
const { buildStartUrl, handleOAuthRequest } = await import('../src/icsuser/oauth.js')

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
  const handled = await handleOAuthRequest(db, makeReq(method, url, body), res)
  assert.equal(handled, true)
  return res
}

test('otp: callback → OTP → PIN membuat user; nomor tersimpan', async () => {
  const prev = { ...process.env }
  Object.assign(process.env, {
    BOT_PUBLIC_URL: 'https://bot.example.com',
    ICS_SSO_BASE: 'https://api.ics-store.my.id',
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
  globalThis.fetch = async () => ({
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
  })

  try {
    const db = openIcsDb(DB)
    const start = buildStartUrl(db)
    assert.ok(start.ok)
    const state = start.state

    // 1) Callback ICS: tukar code → kirim OTP → halaman OTP.
    const cb = await call(db, 'GET', `/oauth/callback?code=c&state=${state}`)
    assert.equal(cb.status, 200)
    assert.match(cb.body, /name="otp"/)
    const sid = cb.body.match(/name="sid" value="([a-f0-9]+)"/)[1]
    assert.ok(sid)
    // OTP terkirim ke nomor ICS (JID 62…), kode 6 digit.
    assert.equal(sentJid, '628777888999@s.whatsapp.net')
    const otp = sentText.match(/(\d{6})/)[1]
    assert.ok(otp)

    // 2) OTP salah → tetap di halaman OTP.
    const bad = await call(db, 'POST', '/oauth/otp', `sid=${sid}&otp=000000`)
    assert.equal(bad.status, 200)
    assert.match(bad.body, /name="otp"/)
    assert.match(bad.body, /salah atau kedaluwarsa/)

    // 3) OTP benar → halaman PIN.
    const ok = await call(db, 'POST', '/oauth/otp', `sid=${sid}&otp=${otp}`)
    assert.match(ok.body, /name="pin"/)

    // 4) PIN → user dibuat, PIN terverifikasi.
    const done = await call(db, 'POST', '/oauth/pin', `sid=${sid}&pin=1234`)
    assert.equal(done.status, 200)
    assert.match(done.body, /WhatsApp terhubung/)

    const u = db.findByIcsUserId(555)
    assert.ok(u)
    assert.equal(u.wa_nohp, '08777888999')
    assert.equal(u.kode_reseller, 'RS555')
    db.close()
  } finally {
    globalThis.fetch = origFetch
    if (origRuntime === undefined) delete globalThis.__waRuntime
    else globalThis.__waRuntime = origRuntime
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k]
    Object.assign(process.env, prev)
  }
})
