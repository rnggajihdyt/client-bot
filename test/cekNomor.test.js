import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  handleCekNomorRequest,
  takeCekNomorSlot,
  limitForIp,
  buildCekNomorPool,
  CEK_NOMOR_LIMIT,
  CEK_NOMOR_TRUSTED_LIMIT,
} from '../src/icsuser/cekNomor.js'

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

test('rate limit: maks 5 per menit per IP, IP lain tidak ikut terblokir', async () => {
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

test('rate limit: IP 160.187.143.132 dapat 50 per menit, IP lain tetap 5', () => {
  assert.equal(limitForIp('160.187.143.132'), CEK_NOMOR_TRUSTED_LIMIT)
  assert.equal(limitForIp('::ffff:160.187.143.132'), CEK_NOMOR_TRUSTED_LIMIT)
  assert.equal(limitForIp('10.0.0.9'), CEK_NOMOR_LIMIT)
  const t0 = Date.now() + 300_000
  for (let i = 0; i < CEK_NOMOR_TRUSTED_LIMIT; i++) assert.equal(takeCekNomorSlot('160.187.143.132', t0 + i), 0)
  assert.ok(takeCekNomorSlot('160.187.143.132', t0 + 51) > 0)
})

test('cek nomor: pool dipakai berurutan, gagal di satu sesi lanjut ke sesi berikutnya', async () => {
  const bad = fakeClient('error')
  const good = fakeClient('in')
  const res = fakeRes()
  const url = new URL('http://x/cek-nomor?nomor=085642927473')
  const req = { headers: { 'x-forwarded-for': '10.0.0.20' }, socket: {} }
  await handleCekNomorRequest(req, res, url, { pool: [bad, good], sessionId: 'ICS' })
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).data.terdaftar, true)
  assert.equal(bad.calls.length, 1)
  assert.equal(good.calls.length, 1)
})

test('cek nomor: semua sesi gagal -> 503 LOOKUP_FAILED dengan retry_after', async () => {
  const c = {
    profile: {
      getLidsByPhoneNumbers: async () => [
        { status: 'error', error: { backoffSeconds: 30 } },
      ],
    },
  }
  const res = fakeRes()
  const url = new URL('http://x/cek-nomor?nomor=085642927473')
  const req = { headers: { 'x-forwarded-for': '10.0.0.21' }, socket: {} }
  await handleCekNomorRequest(req, res, url, { pool: [c], sessionId: 'ICS' })
  assert.equal(res.statusCode, 503)
  const body = JSON.parse(res.body)
  assert.equal(body.code, 'LOOKUP_FAILED')
  assert.equal(body.retry_after, 30)
})

test('pool: sesi penyewa round-robin dan didahulukan, sesi pusat terakhir, yang offline dilewati', () => {
  const mk = (n) => ({ profile: { getLidsByPhoneNumbers: async () => [{ status: 'out' }] }, n })
  const a = mk('A')
  const b = mk('B')
  const pusat = mk('P')
  const offline = mk('O')
  const clients = new Map([
    ['pusat', pusat],
    ['t1', a],
    ['t2', b],
    ['t3', offline],
  ])
  const health = new Map([
    ['pusat', { open: true }],
    ['t1', { open: true }],
    ['t2', { open: true }],
    ['t3', { open: false }],
  ])
  const p1 = buildCekNomorPool({ clients, health, pusatId: 'pusat' })
  const p2 = buildCekNomorPool({ clients, health, pusatId: 'pusat' })
  assert.deepEqual(p1.map((c) => c.n), ['A', 'B', 'P'])
  assert.deepEqual(p2.map((c) => c.n), ['B', 'A', 'P'])
})
