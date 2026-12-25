import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'ics-central-'))
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')
process.env.TOKEN_ENC_KEY = 'test-centralisasi-key'

const { createIcsApi, createUserSession, IcsApiError } = await import('../src/icsuser/api.js')
const { resolvePusatIdentityIcs } = await import('../src/icsuser/identity.js')
const { handlePusatCommandIcs, isPusatCommandIcs } = await import('../src/icsuser/commands-ics.js')
const { openIcsDb } = await import('../src/icsuser/db.js')
const { openRegistry } = await import('../src/registry.js')
const { createHmac } = await import('node:crypto')
const { handleCentralBotWebhook } = await import('../src/webhook.js')
const { startActivation, verifyOtp, completeActivation, getActivationState } = await import(
  '../src/icsuser/activation.js'
)
openRegistry(join(dir, 'registry.sqlite'))

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  }
}

test('api: service auth membawa X-Bot-Request-Id uuid dan user auth memakai token', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts })
    return jsonResponse(200, { success: true, data: { ok: true } })
  }
  const api = createIcsApi({ baseUrl: 'https://ics.test/', serviceKey: 'svc-key', fetchImpl })
  await api.resolve(['0812'])
  await api.me('user-token')
  assert.equal(calls[0].url, 'https://ics.test/api/bot/service/resolve')
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer svc-key')
  assert.match(calls[0].opts.headers['X-Bot-Request-Id'], /^[0-9a-f-]{36}$/)
  assert.deepEqual(JSON.parse(calls[0].opts.body), { phones: ['0812'] })
  assert.equal(calls[1].url, 'https://ics.test/api/bot/me')
  assert.equal(calls[1].opts.headers.Authorization, 'Bearer user-token')
  assert.equal(calls[1].opts.headers['X-Bot-Request-Id'], undefined)
})

test('api: error code dipetakan ke IcsApiError dan refresh memakai fetchImpl yang sama', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts })
    if (String(url).endsWith('/api/bot/token/refresh'))
      return jsonResponse(200, {
        success: true,
        data: { access_token: 'a2', refresh_token: 'r2', expires_in: 900 },
      })
    if (String(url).endsWith('/api/bot/me') && opts.headers.Authorization === 'Bearer a2')
      return jsonResponse(200, { success: true, data: { access_token: 'a2' } })
    return jsonResponse(401, { success: false, code: 'TOKEN_EXPIRED', message: 'expired' })
  }
  const api = createIcsApi({ baseUrl: 'https://ics.test', serviceKey: 'svc', fetchImpl })
  const err = await api.me('a1').catch((e) => e)
  assert.ok(err instanceof IcsApiError)
  assert.equal(err.code, 'TOKEN_EXPIRED')
  assert.equal(err.status, 401)

  let saved = null
  const session = createUserSession({
    api,
    tokens: { access_token: 'a1', refresh_token: 'r1' },
    saveTokens: async (t) => (saved = t),
  })
  const r = await session.withToken((t) => api.me(t))
  assert.equal(r.data.access_token, 'a2')
  assert.equal(saved.access_token, 'a2')
  assert.equal(saved.refresh_token, 'r2')
  const refreshCall = calls.find((c) => c.url.endsWith('/api/bot/token/refresh'))
  assert.ok(refreshCall)
  assert.equal(refreshCall.opts.headers.Authorization, undefined)
  assert.equal(calls.at(-1).opts.headers.Authorization, 'Bearer a2')
})

test('api: token dicabut membersihkan sesi lokal tanpa mencoba refresh', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts })
    return jsonResponse(401, {
      success: false,
      code: 'TOKEN_REVOKED',
      message: 'Sesi bot berakhir, silakan aktivasi ulang',
    })
  }
  let saved = null
  const api = createIcsApi({ baseUrl: 'https://ics.test', serviceKey: 'svc', fetchImpl })
  const session = createUserSession({
    api,
    tokens: { access_token: 'a1', refresh_token: 'r1' },
    saveTokens: async (t) => (saved = t),
  })
  const err = await session.withToken((t) => api.me(t)).catch((e) => e)
  assert.equal(err.code, 'TOKEN_REVOKED')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer a1')
  assert.equal(saved.access_token, '')
  assert.equal(saved.refresh_token, '')
})

test('api: refresh token ditolak membersihkan sesi lokal', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts })
    if (String(url).endsWith('/api/bot/token/refresh'))
      return jsonResponse(401, { success: false, code: 'REFRESH_TOKEN_INVALID', message: 'REFRESH_TOKEN_INVALID' })
    return jsonResponse(401, { success: false, code: 'INVALID_TOKEN', message: 'Token tidak valid' })
  }
  let saved = null
  const api = createIcsApi({ baseUrl: 'https://ics.test', serviceKey: 'svc', fetchImpl })
  const session = createUserSession({
    api,
    tokens: { access_token: 'a1', refresh_token: 'r1' },
    saveTokens: async (t) => (saved = t),
  })
  const err = await session.withToken((t) => api.me(t)).catch((e) => e)
  assert.equal(err.code, 'REFRESH_TOKEN_INVALID')
  assert.equal(calls.length, 2)
  assert.equal(saved.access_token, '')
  assert.equal(saved.refresh_token, '')
})

test('command ICS: akses bot dicabut di web tampil pesan aktivasi, bukan kode mentah', async () => {
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/api/bot/me'))
      return jsonResponse(401, { success: false, code: 'TOKEN_REVOKED', message: 'Sesi bot berakhir' })
    return jsonResponse(404, { success: false, code: 'NOT_FOUND', message: 'not found' })
  }
  let tokens = { access_token: 'tok', refresh_token: 'ref' }
  const sent = []
  const ctx = {
    client: { message: { send: async (_jid, text) => sent.push(text) } },
    event: { key: { remoteJid: '0812@s.whatsapp.net' } },
    args: [],
    cmd: 'sal',
    identity: { kind: 'user', userId: 1, user: {} },
    icsDb: {
      getTokens: () => tokens,
      saveTokens: (_uid, t) => {
        tokens = { ...tokens, access_token: t.accessToken, refresh_token: t.refreshToken }
      },
    },
    icsApi: createIcsApi({ baseUrl: 'https://ics.test', serviceKey: 'svc', fetchImpl }),
  }
  await handlePusatCommandIcs(ctx)
  assert.match(sent.at(-1), /Akses bot sudah dicabut\. Ketik AKTIVASI/)
  assert.doesNotMatch(sent.at(-1), /REFRESH_TOKEN_INVALID|TOKEN_REVOKED|ICS/)
  assert.equal(tokens.access_token, '')
  assert.equal(tokens.refresh_token, '')
})

test('resolve: membedakan aktif, nonaktif akun, nonaktif jaringan, belum aktivasi, asing', async () => {
  function apiFor(match) {
    return { resolve: async () => ({ success: true, data: { matches: match ? [match] : [] } }) }
  }
  const active = {
    phone: '0812',
    user_id: 1,
    is_active: true,
    verif: 1,
    network_status: 'active',
    email_set: true,
    bot_activated: true,
  }
  assert.equal((await resolvePusatIdentityIcs({ api: apiFor(active), numbers: ['0812'] })).kind, 'user')
  assert.equal(
    (await resolvePusatIdentityIcs({ api: apiFor({ ...active, is_active: false }), numbers: ['0812'] })).kind,
    'account-inactive'
  )
  assert.equal(
    (await resolvePusatIdentityIcs({ api: apiFor({ ...active, network_status: 'inactive' }), numbers: ['0812'] })).kind,
    'network-inactive'
  )
  assert.equal(
    (await resolvePusatIdentityIcs({ api: apiFor({ ...active, email_set: false }), numbers: ['0812'] })).kind,
    'needs-activation'
  )
  assert.equal((await resolvePusatIdentityIcs({ api: apiFor(null), numbers: ['0812'] })).kind, 'foreign')
})

test('command ICS: SAL, REF, TIKET memakai token pengguna dan balasan tanpa label ICS', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts })
    const u = String(url)
    if (u.endsWith('/api/bot/me'))
      return jsonResponse(200, {
        success: true,
        data: {
          nama: 'Budi',
          kodereseller: 'RS00001',
          referral_code: 'LH5S7MMV',
          referral_link: 'https://x/register?ref=LH5S7MMV',
          saldo: 50000,
          saldo_proses: 15000,
          terpakai_hari_ini: 931000,
          komisi: 2500,
        },
      })
    if (u.endsWith('/api/bot/deposit/bank-methods'))
      return jsonResponse(200, {
        success: true,
        data: [{ code: 'bca', bank_name: 'BCA', account_no: '123', account_name: 'Owner' }],
      })
    if (u.includes('/api/bot/deposits'))
      return jsonResponse(200, { success: true, data: [] })
    return jsonResponse(404, { success: false, code: 'NOT_FOUND', message: 'not found' })
  }
  const sent = []
  const ctx = {
    client: { message: { send: async (_jid, text) => sent.push(text) } },
    event: { key: { remoteJid: '0812@s.whatsapp.net' } },
    args: [],
    cmd: 'sal',
    identity: { kind: 'user', userId: 1, user: { nama: 'Budi', kodereseller: 'RS00001', referral_code: 'LH5S7MMV' } },
    icsDb: { getTokens: () => ({ access_token: 'tok' }), saveTokens: () => {} },
    icsApi: createIcsApi({ baseUrl: 'https://ics.test', serviceKey: 'svc', fetchImpl }),
  }
  await handlePusatCommandIcs(ctx)
  assert.equal(
    sent.at(-1),
    'Hai kak Budi\n' +
      'ID Anda RS00001\n' +
      'Saldo anda 50.000 Limit 0\n' +
      'Saldo dalam proses 15.000\n' +
      'Saldo yang Terpakai hari ini 931.000\n' +
      'Komisi 2.500\n' +
      'Ketik TUKAR utk ambil komisi'
  )
  assert.doesNotMatch(sent.at(-1), /ICS/)

  await handlePusatCommandIcs({ ...ctx, cmd: 'ref' })
  assert.match(sent.at(-1), /Kode Referral Anda: LH5S7MMV/)
  assert.match(sent.at(-1), /register\?ref=LH5S7MMV/)

  await handlePusatCommandIcs({ ...ctx, cmd: 'tiket' })
  assert.match(sent.at(-1), /BCA 123/)
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer tok')
})

test('command ICS: TUKAR menampilkan fee/net dari respons, WD owner baca/tulis setting', async () => {
  const calls = []
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), opts })
    const u = String(url)
    if (u.endsWith('/api/bot/me'))
      return jsonResponse(200, {
        success: true,
        data: { nama: 'Budi', kodereseller: 'RS00001', saldo: 10000, komisi: 20000 },
      })
    if (u.endsWith('/api/bot/profit/convert'))
      return jsonResponse(200, {
        success: true,
        data: { amount: 10000, fee: 2500, net: 7500, saldo_after: 17500, komisi_after: 10000 },
      })
    if (u.includes('/api/bot/service/owner/wd-settings') && String(opts.method || 'GET').toUpperCase() === 'GET')
      return jsonResponse(200, { success: true, data: { wd_min: 10000, wd_fee: 2500 } })
    if (u.endsWith('/api/bot/service/owner/wd-settings'))
      return jsonResponse(200, { success: true, data: { wd_min: 10000, wd_fee: 5000 } })
    return jsonResponse(404, { success: false, code: 'NOT_FOUND', message: 'not found' })
  }
  const sent = []
  const ctx = {
    client: { message: { send: async (_jid, text) => sent.push(text) } },
    event: { key: { remoteJid: '0812@s.whatsapp.net' } },
    args: ['10000', '1234'],
    cmd: 'tukar',
    identity: { kind: 'user', userId: 1, user: { nama: 'Budi', kodereseller: 'RS00001' } },
    icsDb: { getTokens: () => ({ access_token: 'tok' }), saveTokens: () => {} },
    icsApi: createIcsApi({ baseUrl: 'https://ics.test', serviceKey: 'svc', fetchImpl }),
    isSuper: false,
  }
  await handlePusatCommandIcs(ctx)
  assert.match(sent.at(-1), /Komisi ditukar: 10\.000/)
  assert.match(sent.at(-1), /Biaya: 2\.500/)
  assert.match(sent.at(-1), /Saldo masuk: 7\.500/)
  const body = JSON.parse(calls.find((c) => c.url.endsWith('/api/bot/profit/convert')).opts.body)
  assert.deepEqual(body, { refid: body.refid, amount: 10000, pin: '1234' })

  await handlePusatCommandIcs({ ...ctx, cmd: 'wd', args: [], isSuper: true, actorPhone: '0812' })
  assert.match(sent.at(-1), /wd_min: Rp10\.000/)
  assert.match(sent.at(-1), /wd_fee: Rp2\.500/)

  await handlePusatCommandIcs({ ...ctx, cmd: 'wd', args: ['FEE', '5000'], isSuper: true, actorPhone: '0812' })
  assert.match(sent.at(-1), /Setting wd_fee diubah menjadi Rp5\.000/)
  const put = calls.find((c) => c.url.endsWith('/owner/wd-settings') && String(c.opts.method) === 'PUT')
  assert.deepEqual(JSON.parse(put.opts.body), { actor_phone: '0812', wd_fee: 5000 })

  await handlePusatCommandIcs({ ...ctx, cmd: 'wd', args: [], isSuper: false })
  assert.match(sent.at(-1), /Khusus owner/)
})

test('command ICS: kode RS diprioritaskan di SAL, DAFTAR, dan LDL', async () => {
  const db = openIcsDb(join(dir, 'codes.sqlite'))
  db.linkAccount({ userId: '100', phone: '0812', nama: 'Agen', kodeReseller: 'RS00001', referralCode: 'REF00001', email: 'a@b.c' })
  db.saveTokens('100', { accessToken: 'tok', refreshToken: 'ref', expiresIn: 900 })
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url)
    const method = String(opts.method || 'GET').toUpperCase()
    if (u.includes('/api/bot/downlines') && method === 'POST') {
      return jsonResponse(200, {
        success: true,
        data: {
          user_id: 10,
          nama: 'Budi',
          kodereseller: 'RS00010',
          referral_code: 'ZZZZZZZZ',
          phone: '08123456789',
        },
      })
    }
    if (u.includes('/api/bot/downlines') && method === 'GET') {
      return jsonResponse(200, {
        success: true,
        data: {
          downlines: [
            {
              kodereseller: 'RS00010',
              referral_code: 'ZZZZZZZZ',
              nama: 'Budi',
              phone: '08123456789',
              markup_general: 1000,
              effective_status: 'active',
            },
          ],
        },
      })
    }
    if (u.endsWith('/api/bot/service/activations')) {
      return jsonResponse(200, {
        success: true,
        data: { challenge_id: 'ch1', otp: '123456', expires_at: '2026-12-22T10:00:00+07:00' },
      })
    }
    return jsonResponse(404, { success: false, code: 'NOT_FOUND', message: 'not found' })
  }
  const prevPublic = process.env.BOT_PUBLIC_URL
  process.env.BOT_PUBLIC_URL = 'https://bot.example.com'
  const sent = []
  const ctx = {
    client: { message: { send: async (_jid, text) => sent.push(text) } },
    event: { key: { remoteJid: '0812@s.whatsapp.net' } },
    args: ['Budi', 'Bandung', '08123456789', '1234'],
    cmd: 'daftar',
    identity: {
      kind: 'user',
      userId: '100',
      user: { nama: 'Agen', kodereseller: 'RS00001', referral_code: 'REF00001' },
    },
    icsDb: db,
    icsApi: createIcsApi({ baseUrl: 'https://ics.test', serviceKey: 'svc', fetchImpl }),
    log: { warn: () => {} },
  }
  await handlePusatCommandIcs(ctx)
  const daftar = sent.join('\n')
  assert.match(daftar, /Mitra baru: Budi \(RS00010\) 08123456789/)
  assert.match(daftar, /induk RS00001/)
  assert.match(daftar, /Kode Agen anda adalah RS00010/)
  assert.match(daftar, /https:\/\/bot\.example\.com\/aktivasi\?sid=[a-f0-9]{64}/)
  assert.doesNotMatch(daftar, /ZZZZZZZZ/)

  const ldlSent = []
  await handlePusatCommandIcs({
    ...ctx,
    cmd: 'ldl',
    args: [],
    client: { message: { send: async (_jid, text) => ldlSent.push(text) } },
  })
  assert.match(ldlSent.at(-1), /- RS00010 - Budi/)
  assert.doesNotMatch(ldlSent.at(-1), /ZZZZZZZZ/)
  if (prevPublic === undefined) delete process.env.BOT_PUBLIC_URL
  else process.env.BOT_PUBLIC_URL = prevPublic
  db.close()
})

test('command ICS: UN meneruskan PIN sementara, TIKET.<id> hitung kode unik tanpa base_amount', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts })
    const u = String(url)
    if (u.endsWith('/api/bot/deposit/BT1'))
      return jsonResponse(200, {
        success: true,
        data: { refid: 'BT1', status: 'pending', amount: 100123, base_amount: null, unique_code: 123, created_at: '2026-12-22T10:00:00+07:00' },
      })
    return jsonResponse(200, { success: true, data: {} })
  }
  const sent = []
  const ctx = {
    client: { message: { send: async (_jid, text) => sent.push(text) } },
    event: { key: { remoteJid: '0812@s.whatsapp.net' } },
    args: ['Budi', '1234'],
    cmd: 'un',
    identity: { kind: 'user', userId: 1, user: {} },
    icsDb: { getTokens: () => ({ access_token: 'tok' }), saveTokens: () => {} },
    icsApi: createIcsApi({ baseUrl: 'https://ics.test', serviceKey: 'svc', fetchImpl }),
  }
  await handlePusatCommandIcs(ctx)
  assert.deepEqual(JSON.parse(calls[0].opts.body), { nama: 'Budi', pin: '1234' })
  await handlePusatCommandIcs({ ...ctx, cmd: 'tiket', args: ['BT1'] })
  assert.match(sent.at(-1), /Nominal: 100\.000 \+ kode 123 = 100\.123/)
})

test('command pusat: HAPUS tidak terdaftar, NA tetap ada', () => {
  assert.equal(isPusatCommandIcs('hapus'), false)
  assert.equal(isPusatCommandIcs('na'), true)
  assert.equal(isPusatCommandIcs('a'), true)
})

test('menu pusat: REF ada di FORMAT2, WD hilang dari FORMAT10, alias MENU jalan', async () => {
  const { formatText } = await import('../src/menus.js')
  assert.match(formatText('format2', { kubu: 'pusat' }), /^Kode Referral: REF$/m)
  const f10 = formatText('format10', { ownerPusat: true })
  assert.doesNotMatch(f10, /\bWD\b/)
  const sent = []
  const ctx = {
    client: { message: { send: async (_jid, text) => sent.push(text) } },
    event: { key: { remoteJid: '0812@s.whatsapp.net' } },
    args: [],
    cmd: 'menu',
    identity: { kind: 'user', userId: 1, user: {} },
    icsApi: createIcsApi({ baseUrl: 'https://ics.test', serviceKey: 'svc' }),
    isSuper: false,
  }
  assert.equal(await handlePusatCommandIcs(ctx), true)
  assert.match(sent.at(-1), /^Transaksi: <produk>\.<nomor>\.<pin>$/m)
})

test('aktivasi: OTP -> email/PIN -> token tersimpan terenkripsi dan state dibersihkan', async () => {
  const db = openIcsDb(join(dir, 'activation.sqlite'))
  const api = {
    startActivation: async () => ({
      success: true,
      data: { challenge_id: 'ch1', otp: '123456', expires_at: '2026-12-22T10:20:30+07:00' },
    }),
    verifyActivation: async () => ({
      success: true,
      data: { activation_token: 'act-token', requires_email: true, requires_pin: true },
    }),
    completeActivation: async () => ({
      success: true,
      data: {
        user_id: 55,
        access_token: 'access',
        refresh_token: 'refresh',
        expires_in: 900,
        user: { user_id: 55, phone: '0812', nama: 'Budi', referral_code: 'LH5S7MMV' },
      },
    }),
  }
  const otpSent = []
  await startActivation({ api, db, userId: '55', phone: '0812', sendOtp: (p, otp) => (otpSent.push([p, otp]), true) })
  assert.deepEqual(otpSent, [['0812', '123456']])
  assert.equal(getActivationState(db, '55').stage, 'otp')

  const v = await verifyOtp({ api, db, userId: '55', otp: '123456' })
  assert.equal(v.requires_email, true)
  assert.equal(v.requires_pin, true)
  const st = getActivationState(db, '55')
  assert.equal(st.stage, 'profile')
  assert.equal(st.activation_token, 'act-token')

  const done = await completeActivation({ api, db, userId: '55', email: 'budi@example.com', pin: '1234' })
  assert.equal(done.userId, 55)
  assert.equal(getActivationState(db, '55'), null)
  const tokens = db.getTokens('55')
  assert.equal(tokens.access_token, 'access')
  assert.equal(tokens.refresh_token, 'refresh')
  assert.notEqual(db.findByIcsUserId('55').access_token_ref, 'access')
  db.close()
})

test('webhook centralisasi: verifikasi HMAC + timestamp dan idempoten per event.id', async () => {
  process.env.ICS_BOT_WEBHOOK_SECRET = 'wh-secret'
  const db = openIcsDb(join(dir, 'webhook.sqlite'))
  const sent = []
  globalThis.__waRuntime = {
    clients: new Map([['owner', { message: { send: async (jid, text) => sent.push({ jid, text }) } }]]),
  }
  const raw = JSON.stringify({
    event: 'trx.final',
    id: 'evt_1',
    data: {
      refid: 'BT1',
      buyer_phone: '0812',
      product_code: 'XDA13',
      dest_number: '0813',
      status: 'success',
      harga_final: 7000,
      saldo_after: 3000,
      sn: 'SN1',
    },
  })
  const timestamp = new Date().toISOString()
  const signature = 'sha256=' + createHmac('sha256', 'wh-secret').update(`${timestamp}.${raw}`).digest('hex')
  const logger = { info: () => {}, warn: () => {}, error: () => {} }
  const r1 = handleCentralBotWebhook(logger, { raw, timestamp, signature, event: 'trx.final', icsDb: db })
  assert.equal(r1.duplicate, false)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /XDA13\.0813 SUKSES/)
  const r2 = handleCentralBotWebhook(logger, { raw, timestamp, signature, event: 'trx.final', icsDb: db })
  assert.equal(r2.duplicate, true)
  assert.equal(sent.length, 1)
  assert.throws(
    () => handleCentralBotWebhook(logger, { raw, timestamp, signature: 'sha256=bad', event: 'trx.final', icsDb: db }),
    /signature/
  )
  const oldTs = new Date(Date.now() - 10 * 60 * 1000).toISOString()
  const oldSig = 'sha256=' + createHmac('sha256', 'wh-secret').update(`${oldTs}.${raw}`).digest('hex')
  assert.throws(
    () => handleCentralBotWebhook(logger, { raw, timestamp: oldTs, signature: oldSig, event: 'trx.final', icsDb: db }),
    /signature/
  )
  delete process.env.ICS_BOT_WEBHOOK_SECRET
  delete globalThis.__waRuntime
  db.close()
})

test('webhook deposit.final: label bank dari payload, bukan kode produk', async () => {
  process.env.ICS_BOT_WEBHOOK_SECRET = 'wh-secret'
  const db = openIcsDb(join(dir, 'deposit-webhook.sqlite'))
  const sent = []
  globalThis.__waRuntime = {
    clients: new Map([['owner', { message: { send: async (jid, text) => sent.push({ jid, text }) } }]]),
  }
  const raw = JSON.stringify({
    event: 'deposit.final',
    id: 'dep_1',
    data: {
      refid: 'BCA797966208343',
      phone: '0812',
      status: 'success',
      amount: 100435,
      base_amount: 100000,
      bank_name: 'BCA',
      saldo_after: 100435,
    },
  })
  const timestamp = new Date().toISOString()
  const signature = 'sha256=' + createHmac('sha256', 'wh-secret').update(`${timestamp}.${raw}`).digest('hex')
  const logger = { info: () => {}, warn: () => {}, error: () => {} }
  const res = handleCentralBotWebhook(logger, { raw, timestamp, signature, event: 'deposit.final', icsDb: db })
  assert.equal(res.duplicate, false)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /\(Tiket deposit BCA\)\./)
  assert.doesNotMatch(sent[0].text, /DEPOSIT/)
  const trxRaw = JSON.stringify({
    event: 'trx.final',
    id: 'dep_trx_1',
    data: { refid: 'BCA1', buyer_phone: '0812', product_code: 'DEPOSIT', status: 'success', harga_final: 100435, saldo_after: 100435 },
  })
  const trxTimestamp = new Date().toISOString()
  const trxSignature = 'sha256=' + createHmac('sha256', 'wh-secret').update(`${trxTimestamp}.${trxRaw}`).digest('hex')
  handleCentralBotWebhook(logger, { raw: trxRaw, timestamp: trxTimestamp, signature: trxSignature, event: 'trx.final', icsDb: db })
  assert.equal(sent.length, 1)
  delete process.env.ICS_BOT_WEBHOOK_SECRET
  delete globalThis.__waRuntime
  db.close()
})
