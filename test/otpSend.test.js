import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { Readable } from 'node:stream'

process.env.ICS_BOT_WEBHOOK_SECRET = 'test-secret'
const { handleOtpSendRequest, OTP_SEND_LIMIT } = await import('../src/icsuser/otpSend.js')

function fakeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    headersSent: false,
    writeHead(code, h = {}) {
      this.statusCode = code
      this.headers = h
      this.headersSent = true
      return this
    },
    end(b = '') {
      this.body = b
      return this
    },
  }
}

function sign(raw, ts = new Date().toISOString(), secret = 'test-secret') {
  return 'sha256=' + createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex')
}

function fakeReq(raw, headers = {}) {
  const req = Readable.from([raw])
  req.headers = headers
  return req
}

async function call(body, { signed = true, client, logger, now, tsOffsetMs = 0 } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  const ts = new Date(Date.now() + tsOffsetMs).toISOString()
  const headers = signed ? { 'x-ics-timestamp': ts, 'x-ics-signature': sign(raw, ts) } : {}
  const res = fakeRes()
  await handleOtpSendRequest(fakeReq(raw, headers), res, {
    getClient: () => client,
    sessionId: 'ICS',
    logger,
    now,
  })
  return res
}

function fakeClient({ fail = false } = {}) {
  const sent = []
  return {
    sent,
    message: {
      send: async (jid, text) => {
        if (fail) throw new Error('boom')
        sent.push({ jid, text })
      },
    },
  }
}

const OK = { phone: '081234567890', otp: '123456', purpose: 'verify_phone' }

test('otp send: signature wajib dan harus valid', async () => {
  const client = fakeClient()
  let res = await call(OK, { signed: false, client })
  assert.equal(res.statusCode, 401)
  assert.equal(JSON.parse(res.body).code, 'UNAUTHORIZED')

  const raw = JSON.stringify(OK)
  const ts = new Date().toISOString()
  const res2 = fakeRes()
  await handleOtpSendRequest(fakeReq(raw, { 'x-ics-timestamp': ts, 'x-ics-signature': sign(raw, ts, 'wrong') }), res2, {
    getClient: () => client,
    sessionId: 'ICS',
  })
  assert.equal(res2.statusCode, 401)
  assert.equal(client.sent.length, 0)
})

test('otp send: timestamp kedaluwarsa ditolak', async () => {
  const res = await call(OK, { client: fakeClient(), tsOffsetMs: -6 * 60 * 1000 })
  assert.equal(res.statusCode, 401)
})

test('otp send: purpose tidak valid ditolak', async () => {
  const res = await call({ ...OK, purpose: 'aktivasi' }, { client: fakeClient() })
  assert.equal(res.statusCode, 400)
  assert.equal(JSON.parse(res.body).code, 'PURPOSE_INVALID')
})

test('otp send: phone tidak valid ditolak', async () => {
  for (const phone of ['abc', '12345', '0812', '']) {
    const res = await call({ ...OK, phone }, { client: fakeClient() })
    assert.equal(res.statusCode, 400)
    assert.equal(JSON.parse(res.body).code, 'NOMOR_INVALID')
  }
})

test('otp send: otp bukan 6 digit ditolak', async () => {
  const res = await call({ ...OK, otp: '12345' }, { client: fakeClient() })
  assert.equal(res.statusCode, 400)
  assert.equal(JSON.parse(res.body).code, 'OTP_INVALID')
})

test('otp send: verify_phone mengirim teks benar ke JID 62', async () => {
  const client = fakeClient()
  const res = await call(OK, { client })
  assert.equal(res.statusCode, 200)
  assert.deepEqual(JSON.parse(res.body), { success: true, data: { sent: true } })
  assert.equal(client.sent.length, 1)
  assert.equal(client.sent[0].jid, '6281234567890@s.whatsapp.net')
  assert.equal(
    client.sent[0].text,
    'Kode OTP verifikasi nomor WhatsApp Anda: 123456. Berlaku 5 menit. Jangan bagikan kode ini.'
  )
  assert.doesNotMatch(client.sent[0].text, /aktivasi/i)
})

test('otp send: change_phone mengirim teks ganti nomor', async () => {
  const client = fakeClient()
  const res = await call({ ...OK, phone: '+62 812-3456-7890', purpose: 'change_phone' }, { client })
  assert.equal(res.statusCode, 200)
  assert.equal(client.sent[0].jid, '6281234567890@s.whatsapp.net')
  assert.equal(
    client.sent[0].text,
    'Kode OTP ganti nomor WhatsApp Anda: 123456. Berlaku 5 menit. Jangan bagikan kode ini.'
  )
})

test('otp send: pengiriman gagal mengembalikan 502 dan OTP tidak masuk log', async () => {
  const logs = []
  const logger = {
    info: (...a) => logs.push(JSON.stringify(a)),
    warn: (...a) => logs.push(JSON.stringify(a)),
    error: (...a) => logs.push(JSON.stringify(a)),
  }
  const res = await call(OK, { client: fakeClient({ fail: true }), logger })
  assert.equal(res.statusCode, 502)
  const body = JSON.parse(res.body)
  assert.equal(body.success, false)
  assert.equal(body.code, 'SEND_FAILED')

  const okLogs = []
  const okLogger = {
    info: (...a) => okLogs.push(JSON.stringify(a)),
    warn: (...a) => okLogs.push(JSON.stringify(a)),
    error: (...a) => okLogs.push(JSON.stringify(a)),
  }
  await call(OK, { client: fakeClient(), logger: okLogger })
  for (const line of [...logs, ...okLogs]) {
    assert.doesNotMatch(line, /123456/)
    assert.doesNotMatch(line, /test-secret/)
  }
})

test('otp send: sesi WA offline mengembalikan 503', async () => {
  const res = await call(OK, { client: null })
  assert.equal(res.statusCode, 503)
  assert.equal(JSON.parse(res.body).code, 'WA_OFFLINE')
})

test('otp send: rate limit 429 setelah batas', async () => {
  const client = fakeClient()
  const base = Date.now() - 3600_000 // hindari mencemari jendela tes lain
  let last
  for (let i = 0; i < OTP_SEND_LIMIT; i++) {
    last = await call(OK, { client, now: base + i })
    if (last.statusCode === 429) break
  }
  if (last.statusCode !== 429) last = await call(OK, { client, now: base + OTP_SEND_LIMIT })
  assert.equal(last.statusCode, 429)
  assert.equal(JSON.parse(last.body).code, 'RATE_LIMITED')
  assert.match(last.headers['Retry-After'], /^\d+$/)
})
