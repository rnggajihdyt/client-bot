import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleCekNomorRequest, takeCekNomorSlot, CEK_NOMOR_LIMIT } from '../src/icsuser/cekNomor.js'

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

function fakeClient(status = 'in') {
  const calls = []
  return {
    calls,
    profile: {
      getLidsByPhoneNumbers: async (list) => {
        calls.push(list)
        return [{ queriedJid: list[0], phoneJid: list[0], lidJid: null, exists: status === 'in', invalid: false, status }]
      },
    },
  }
}

const run = (nomor, getClient, ip = '10.0.0.1') => {
  const res = fakeRes()
  const url = new URL(`http://x/cek-nomor?nomor=${encodeURIComponent(nomor)}`)
  const req = { headers: { 'x-forwarded-for': ip }, socket: {} }
  return handleCekNomorRequest(req, res, url, { getClient: () => getClient, sessionId: 'ICS' }).then(() => res)
}

test('cek nomor: 08xxx dinormalisasi ke 62 dan hasil terdaftar', async () => {
  const c = fakeClient('in')
  const res = await run('085642927473', c, '10.0.0.1')
  assert.equal(res.statusCode, 200)
  assert.deepEqual(c.calls[0], ['6285642927473'])
  assert.equal(JSON.parse(res.body).data.terdaftar, true)
})

test('cek nomor: nomor tidak punya WA → terdaftar false, bukan error', async () => {
  const res = await run('081200000001', fakeClient('out'), '10.0.0.2')
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).data.terdaftar, false)
})

test('cek nomor: format salah ditolak 400', async () => {
  const res = await run('abc', fakeClient(), '10.0.0.3')
  assert.equal(res.statusCode, 400)
  assert.equal(JSON.parse(res.body).code, 'NOMOR_INVALID')
})

test('cek nomor: sesi WA offline → 503', async () => {
  const res = await run('085642927473', undefined, '10.0.0.4')
  assert.equal(res.statusCode, 503)
})

test('rate limit: maks 3 per menit per IP, IP lain tidak ikut terblokir', async () => {
  const ip = '10.0.0.5'
  for (let i = 0; i < CEK_NOMOR_LIMIT; i++) {
    const res = await run('085642927473', fakeClient('out'), ip)
    assert.equal(res.statusCode, 200)
  }
  const blocked = await run('085642927473', fakeClient('out'), ip)
  assert.equal(blocked.statusCode, 429)
  assert.ok(Number(blocked.headers['Retry-After']) > 0)
  const other = await run('085642927473', fakeClient('out'), '10.0.0.6')
  assert.equal(other.statusCode, 200)
})

test('rate limit: slot kembali setelah jendela lewat', () => {
  const t0 = Date.now() + 120_000
  for (let i = 0; i < CEK_NOMOR_LIMIT; i++) assert.equal(takeCekNomorSlot('unit-ip', t0 + i), 0)
  assert.ok(takeCekNomorSlot('unit-ip', t0 + 10) > 0)
  assert.equal(takeCekNomorSlot('unit-ip', t0 + 60_001), 0)
})
