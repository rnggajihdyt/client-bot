import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'icsuser-faseA-'))
const DB = join(dir, 'ics_users.sqlite')

const { openIcsDb } = await import('../src/icsuser/db.js')
const { encryptToken, decryptToken, tokenKey, tokenFingerprint } = await import('../src/icsuser/tokenStore.js')
const { buildStartUrl, handleCallback, checkPin } = await import('../src/icsuser/oauth.js')

// Kunci test tetap: token roundtrip deterministik.
const TEST_KEY = Buffer.alloc(32, 7)

test('tokenStore: roundtrip AES-256-GCM + varian kunci', () => {
  const enc = encryptToken('jwt-token-abc', TEST_KEY)
  assert.ok(enc.startsWith('v1:'))
  assert.equal(decryptToken(enc, TEST_KEY), 'jwt-token-abc')
  // token_ref tidak pernah plaintext
  assert.ok(!enc.includes('jwt-token-abc'))
  // fingerprint pendek & stabil
  assert.equal(tokenFingerprint('x'), tokenFingerprint('x'))
  assert.equal(tokenFingerprint('x').length, 12)
})

test('tokenStore: decrypt gagal (kunci salah / payload rusak) → string kosong', () => {
  const enc = encryptToken('Rahasia', TEST_KEY)
  assert.equal(decryptToken(enc, Buffer.alloc(32, 9)), '')
  assert.equal(decryptToken(enc.slice(0, -8), TEST_KEY), '')
  assert.equal(decryptToken('', TEST_KEY), '')
  assert.equal(decryptToken('bukan-format', TEST_KEY), '')
})

test('db: upsertUser baru + normalisasi nomor 0…', () => {
  const db = openIcsDb(DB)
  const r = db.upsertUser({
    icsUserId: 'U1',
    nama: 'Budi',
    kodeReseller: 'RS0001',
    nohp: '628123456789',
    pinHash: 'scrypt$salt$hash',
    tokenRef: 'v1:encrypted',
  })
  assert.ok(r.ok)
  const u = db.findByNohp('08123456789')
  assert.ok(u)
  assert.equal(u.wa_nohp, '08123456789')
  assert.equal(u.kode_reseller, 'RS0001')
  db.close()
})

test('db: nomor terikat akun lain → tolak, jangan timpa', () => {
  const db = openIcsDb(DB)
  const a = db.upsertUser({ icsUserId: 'U2', nohp: '08122222', pinHash: 'h', tokenRef: 't' })
  assert.ok(a.ok)
  // 628122222 = variasi 08122222 → harus ditolak
  const b = db.upsertUser({ icsUserId: 'U3', nohp: '628122222', pinHash: 'h', tokenRef: 't' })
  assert.equal(b.ok, false)
  assert.match(b.error, /sudah terikat/)
  // Akun sama boleh ikat ulang nomor yang sama
  const again = db.upsertUser({
    icsUserId: 'U2',
    nohp: '628122222',
    pinHash: 'h2',
    tokenRef: 't2',
  })
  assert.ok(again.ok)
  assert.equal(again.user.pin_hash, 'h2')
  db.close()
})

test('db: state sekali pakai + kedaluwarsa ditolak', () => {
  const db = openIcsDb(DB)
  const s = db.createState(1000)
  const row = db.consumeState(s)
  assert.ok(row)
  assert.equal(row.step, 'start')
  // kedua kalinya → undefined
  assert.equal(db.consumeState(s), undefined)
  // expired
  const exp = db.createState(-5)
  assert.equal(db.consumeState(exp), undefined)
  db.close()
})

test('oauth: buildStartUrl redirect ke halaman /sso ICS (tanpa PIN)', () => {
  const db = openIcsDb(DB)
  const env = {
    BOT_PUBLIC_URL: 'https://bot.example.com',
    ICS_SSO_BASE: 'https://api.ics-store.my.id',
    ICS_WEB_BASE: 'https://apps-ku.com',
  }
  // inject env untuk oauthEnv
  const prev = { ...process.env }
  Object.assign(process.env, env)
  const out = buildStartUrl(db)
  assert.ok(out.ok)
  assert.ok(out.url.startsWith('https://apps-ku.com/sso?'))
  assert.ok(out.url.includes('client=bot'))
  assert.ok(decodeURIComponent(out.url).includes('/oauth/callback?state='))
  Object.keys(env).forEach((k) => delete process.env[k])
  Object.assign(process.env, prev)
  db.close()
})

test('oauth: handleCallback tolak code/state kosong + salah', async () => {
  const db = openIcsDb(DB)
  const a = await handleCallback(db, { code: '', state: '', clientSecret: 's' })
  assert.equal(a.ok, false)
  assert.equal(a.status, 400)
  const b = await handleCallback(db, { code: 'c', state: 'nope', clientSecret: 's' })
  assert.equal(b.ok, false)
  assert.equal(b.status, 400)
  db.close()
})

test('checkPin: verify scrypt', async () => {
  const { hashPin } = await import('../src/auth.js')
  const user = { pin_hash: hashPin('1234') }
  assert.ok(checkPin(user, '1234'))
  assert.equal(checkPin(user, '9999'), false)
})

test('oauth: nomor owner (OWNERS) boleh diikat sebagai uplink', async () => {
  const db = openIcsDb(DB)
  // Stub exchangeCode's fetch: verify mengembalikan identitas nomor owner.
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        success: true,
        data: String(url).endsWith('/activations')
          ? { user_id: 999, challenge_id: 'ch-owner', otp: '123456', expires_at: '2026-12-24T10:00:00+07:00' }
          : {
              ics_user_id: 999,
              name: 'Owner ICS',
              kodereseller: 'OWNER01',
              phone: '6285642927473',
              wl_integration_token:
                'header.' + Buffer.from(JSON.stringify({ kodereseller: 'OWNER01' })).toString('base64url') + '.sig',
            },
      }),
  })
  const prevOwners = process.env.OWNERS
  const prevKey = process.env.BOT_SERVICE_KEY
  process.env.OWNERS = '6285642927473'
  process.env.BOT_SERVICE_KEY = 'svc'
  try {
    const state = db.createState()
    const out = await handleCallback(db, { code: 'c', state, clientSecret: 's' })
    assert.equal(out.ok, true)
    assert.ok(out.sid)
    assert.equal(out.userId, 999)
    assert.equal(out.nohp, '085642927473')
  } finally {
    globalThis.fetch = origFetch
    if (prevOwners === undefined) delete process.env.OWNERS
    else process.env.OWNERS = prevOwners
    if (prevKey === undefined) delete process.env.BOT_SERVICE_KEY
    else process.env.BOT_SERVICE_KEY = prevKey
    db.close()
  }
})

test('oauth: nomor non-owner tetap boleh diikat', async () => {
  const db = openIcsDb(DB)
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        success: true,
        data: String(url).endsWith('/activations')
          ? { user_id: 777, challenge_id: 'ch-uplink', otp: '654321', expires_at: '2026-12-24T10:00:00+07:00' }
          : {
              ics_user_id: 777,
              name: 'Uplink',
              kodereseller: 'RS777',
              phone: '628111222333',
              wl_integration_token:
                'header.' + Buffer.from(JSON.stringify({ kodereseller: 'RS777' })).toString('base64url') + '.sig',
            },
      }),
  })
  const prevOwners = process.env.OWNERS
  const prevKey = process.env.BOT_SERVICE_KEY
  process.env.OWNERS = '6285642927473'
  process.env.BOT_SERVICE_KEY = 'svc'
  try {
    const state = db.createState()
    const out = await handleCallback(db, { code: 'c', state, clientSecret: 's' })
    assert.equal(out.ok, true)
    assert.equal(out.sent, false) // tanpa client __waRuntime, kirim gagal → lewati
    assert.ok(out.sid)
    assert.equal(out.nohp, '08111222333')
  } finally {
    globalThis.fetch = origFetch
    if (prevOwners === undefined) delete process.env.OWNERS
    else process.env.OWNERS = prevOwners
    if (prevKey === undefined) delete process.env.BOT_SERVICE_KEY
    else process.env.BOT_SERVICE_KEY = prevKey
    db.close()
  }
})
