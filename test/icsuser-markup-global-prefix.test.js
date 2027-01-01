import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createIcsApi } from '../src/icsuser/api.js'
import { handlePusatCommandIcs, isPusatCommandIcs } from '../src/icsuser/commands-ics.js'
import { parsePpob } from '../src/parse.js'
import { formatText } from '../src/menus.js'

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  }
}

function makeCtx(calls, fetchImpl) {
  const sent = []
  return {
    sent,
    ctx: {
      client: { message: { send: async (_jid, text) => sent.push(text) } },
      event: { key: { remoteJid: '0812@s.whatsapp.net' } },
      identity: { kind: 'user', userId: 1, user: {} },
      icsDb: { getTokens: () => ({ access_token: 'tok' }), saveTokens: () => {} },
      icsApi: createIcsApi({ baseUrl: 'https://ics.test', serviceKey: 'svc', fetchImpl }),
    },
  }
}

async function run(parsed, fetchImpl, calls) {
  const h = makeCtx(calls, fetchImpl)
  await handlePusatCommandIcs({ ...h.ctx, cmd: parsed.cmd, args: parsed.args })
  return h.sent.at(-1)
}

test('api: payload Markup Global GET/PUT/DELETE memakai token pengguna', async () => {
  const calls = []
  const api = createIcsApi({
    baseUrl: 'https://ics.test',
    serviceKey: 'svc',
    fetchImpl: async (url, opts) => {
      calls.push({ url: String(url), opts })
      return jsonResponse(200, { success: true, data: { markup: 1000 } })
    },
  })
  await api.globalMarkup('tok')
  await api.setGlobalMarkup('tok', { markup: 2500, pin: '1234' })
  await api.delGlobalMarkup('tok', { pin: '1234' })
  assert.deepEqual(
    calls.map((c) => [c.opts.method, c.url]),
    [
      ['GET', 'https://ics.test/api/bot/markups/global'],
      ['PUT', 'https://ics.test/api/bot/markups/global'],
      ['DELETE', 'https://ics.test/api/bot/markups/global'],
    ]
  )
  assert.deepEqual(JSON.parse(calls[1].opts.body), { markup: 2500, pin: '1234' })
  assert.deepEqual(JSON.parse(calls[2].opts.body), { pin: '1234' })
  assert.equal(calls[1].opts.headers.Authorization, 'Bearer tok')
  for (const c of calls) assert.doesNotMatch(c.url, /pin|1234/i)
})

test('api: MP2 Prefix GET/PUT/DELETE, prefix uppercase + URL-encoded, PIN di body', async () => {
  const calls = []
  const api = createIcsApi({
    baseUrl: 'https://ics.test',
    serviceKey: 'svc',
    fetchImpl: async (url, opts) => {
      calls.push({ url: String(url), opts })
      return jsonResponse(200, { success: true, data: { markups: [] } })
    },
  })
  await api.prefixMarkups('tok')
  await api.setPrefixMarkup('tok', 'pulsa 10', { markup: 500, pin: '1234' })
  await api.delPrefixMarkup('tok', 'pln', { pin: '1234' })
  assert.deepEqual(
    calls.map((c) => [c.opts.method, c.url]),
    [
      ['GET', 'https://ics.test/api/bot/markups/prefix'],
      ['PUT', 'https://ics.test/api/bot/markups/prefix/PULSA%2010'],
      ['DELETE', 'https://ics.test/api/bot/markups/prefix/PLN'],
    ]
  )
  assert.deepEqual(JSON.parse(calls[1].opts.body), { markup: 500, pin: '1234' })
  assert.deepEqual(JSON.parse(calls[2].opts.body), { pin: '1234' })
  for (const c of calls) assert.doesNotMatch(c.url, /pin|1234/i)
})

test('command: MG/MP2F lihat dari response ICS, set/hapus sukses dan tidak membocorkan PIN', async () => {
  const calls = []
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), opts })
    const u = String(url)
    const method = String(opts.method || 'GET').toUpperCase()
    if (u.endsWith('/api/bot/markups/global') && method === 'GET')
      return jsonResponse(200, { success: true, data: { markup: 750 } })
    if (u.endsWith('/api/bot/markups/global') && method === 'PUT')
      return jsonResponse(200, { success: true, data: { markup: 2500, scope: 'global' } })
    if (u.endsWith('/api/bot/markups/global') && method === 'DELETE')
      return jsonResponse(200, { success: true, data: { deleted: 1 } })
    if (u.endsWith('/api/bot/markups/prefix') && method === 'GET')
      return jsonResponse(200, {
        success: true,
        data: { markups: [{ prefix: 'PULSA', product_code: 'PULSA', markup: 300, scope: 'bulk_prefix' }] },
      })
    if (u.includes('/api/bot/markups/prefix/') && method === 'PUT')
      return jsonResponse(200, { success: true, data: { prefix: 'TSEL', markup: 400, scope: 'bulk_prefix' } })
    if (u.includes('/api/bot/markups/prefix/') && method === 'DELETE')
      return jsonResponse(200, { success: true, data: { deleted: 1 } })
    return jsonResponse(404, { success: false, code: 'NOT_FOUND', message: 'not found' })
  }

  assert.equal(await run(parsePpob('MG'), fetchImpl, calls), 'Markup Global Anda: 750')
  assert.equal(await run(parsePpob('MG.2500.1234'), fetchImpl, calls), 'Markup Global diubah menjadi 2.500.')
  assert.equal(await run(parsePpob('DELMG.1234'), fetchImpl, calls), 'Markup Global dihapus.')
  assert.equal(await run(parsePpob('MP2F'), fetchImpl, calls), 'MP2 Prefix Anda:\n- PULSA: 300')
  assert.equal(await run(parsePpob('MP2F.tsel=400.1234'), fetchImpl, calls), 'Markup MP2 Prefix TSEL diubah menjadi 400.')
  assert.equal(await run(parsePpob('DELMP2F.pulsa.1234'), fetchImpl, calls), 'Markup MP2 Prefix PULSA dihapus.')

  const prefixPut = calls.find((c) => c.url.endsWith('/api/bot/markups/prefix/TSEL'))
  assert.deepEqual(JSON.parse(prefixPut.opts.body), { markup: 400, pin: '1234' })
})

test('command: validasi lokal menolak markup kosong/negatif/pecahan/bukan angka tanpa request', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts })
    return jsonResponse(200, { success: true, data: { markup: 0, markups: [] } })
  }
  const invalid = ['MG.-1.1234', 'MG.1.5.1234', 'MG.abc.1234', 'MG..1234', 'MG.12a.1234', 'MP2F.PULSA=-5.1234', 'MP2F.PULSA=1.5.1234', 'MP2F.PULSA=.1234']
  for (const text of invalid) {
    const out = await run(parsePpob(text), fetchImpl, calls)
    assert.match(out, /Gunakan format|Markup harus bilangan bulat >= 0/)
  }
  assert.equal(calls.length, 0)
  const out = await run({ cmd: 'mp2f', args: ['PULSA=12abc', '1234'] }, fetchImpl, calls)
  assert.equal(out, 'Markup harus bilangan bulat >= 0')
  assert.equal(calls.length, 0)
})

test('command: error backend INVALID_PIN/INVALID_PREFIX dan gagal jaringan ditampilkan aman', async () => {
  const calls = []
  let mode = 'pin'
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts })
    if (mode === 'net') throw new TypeError('fetch failed')
    if (mode === 'pin') return jsonResponse(400, { success: false, code: 'INVALID_PIN', message: 'PIN salah' })
    if (mode === 'prefix') return jsonResponse(400, { success: false, code: 'INVALID_PREFIX', message: 'Prefix tidak cocok' })
    return jsonResponse(500, { success: false, code: 'INTERNAL_ERROR', message: 'Internal Server Error' })
  }
  assert.equal(await run(parsePpob('MG.1000.9999'), fetchImpl, calls), 'PIN salah')
  mode = 'prefix'
  assert.equal(await run(parsePpob('MP2F.ZZZ=1000.1234'), fetchImpl, calls), 'Prefix tidak cocok dengan produk mana pun')
  mode = 'net'
  assert.equal(await run(parsePpob('DELMG.1234'), fetchImpl, calls), 'Gagal terhubung ke server, coba lagi.')
  mode = '500'
  assert.equal(await run(parsePpob('MG'), fetchImpl, calls), 'Gagal diproses')
  for (const c of calls) assert.doesNotMatch(c.url, /1234/)
  mode = 'pin'
  const h = makeCtx([], fetchImpl)
  await handlePusatCommandIcs({ ...h.ctx, cmd: 'mg', args: ['1000', '1234'] })
  assert.match(h.sent.at(-1), /PIN salah/)
  assert.doesNotMatch(h.sent.at(-1), /1234/)
})

test('menu pusat FORMAT6 memuat MG, MP2F, penghapusan, dan prioritas', () => {
  const text = formatText('format6', { kubu: 'pusat' })
  assert.match(text, /Markup Global: MG/)
  assert.match(text, /DELMG\.<pin>/)
  assert.match(text, /MP2 Prefix: MP2F/)
  assert.match(text, /DELMP2F\.<prefix>\.<pin>/)
  assert.match(text, /MP > MP2 produk > MP2 Prefix \(prefix terpanjang\) > Umum > Global/)
  assert.match(text, /tidak diwariskan/)
  for (const cmd of ['mg', 'delmg', 'mp2f', 'delmp2f']) assert.equal(isPusatCommandIcs(cmd), true)
})
