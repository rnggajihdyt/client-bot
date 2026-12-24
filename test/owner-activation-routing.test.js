import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'owner-activation-'))
process.env.OWNERS = '628111'
process.env.DEFAULT_SESSION = 'owner'
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.KATALOG_PATH = join(dir, 'katalog.sqlite')
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')
process.env.ICS_API_BASE = 'https://ics.test'
process.env.BOT_SERVICE_KEY = 'svc-key'
process.env.BOT_PUBLIC_URL = 'https://bot.example.com'
process.env.TOKEN_ENC_KEY = 'test-owner-activation-key'

const calls = []
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url)
  calls.push({ url: u, body: opts.body ? JSON.parse(opts.body) : null })
  if (u.endsWith('/api/bot/service/resolve')) {
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          success: true,
          data: {
            matches: [
              {
                phone: '08111',
                user_id: 1,
                nama: 'Owner',
                email_set: true,
                is_active: true,
                verif: 1,
                network_status: 'active',
                bot_activated: false,
              },
            ],
            unknown: [],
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
          data: { user_id: 1, challenge_id: 'ch-1', otp: '123456', expires_at: '2026-12-22T10:00:00+07:00' },
        }),
    }
  }
  return { ok: false, status: 404, text: async () => JSON.stringify({ success: false, code: 'NOT_FOUND' }) }
}

const { openKatalogDb } = await import('../src/db.js')
const { openRegistry } = await import('../src/registry.js')
const { attachHandlers } = await import('../src/handler.js')
await import('../src/commands/ppob-core.js')
await import('../src/commands/owner.js')

openKatalogDb(process.env.KATALOG_PATH)
openRegistry(join(dir, 'registry.sqlite'))

const handlers = {}
const sent = []
const client = {
  on: (ev, fn) => (handlers[ev] = fn),
  message: { send: async (jid, text) => sent.push({ jid, text }) },
}
const logger = { child: () => logger, info: () => {}, warn: () => {}, error: () => {} }
attachHandlers(client, 'owner', logger, { clients: new Map() })

const say = (text) => {
  sent.length = 0
  return handlers.message({
    key: { remoteJid: '628111@s.whatsapp.net', fromMe: false },
    message: { conversation: text },
  })
}

test('OWNERS yang sudah OAuth tapi belum aktivasi bot: command owner tetap jalan, OTP hanya dikirim setelah AKTIVASI', async () => {
  await say('STATUS')
  assert.match(sent.at(-1).text, /\*Status Server\*/)

  calls.length = 0
  await say('SAL')
  assert.ok(!calls.some((c) => c.url.endsWith('/api/bot/service/activations')))
  assert.match(sent.map((s) => s.text).join('\n'), /Ketik AKTIVASI/)

  calls.length = 0
  await say('AKTIVASI')
  assert.ok(calls.some((c) => c.url.endsWith('/api/bot/service/activations')))
  assert.equal(calls.find((c) => c.url.endsWith('/api/bot/service/activations')).body.user_id, 1)
  const texts = sent.map((s) => s.text).join('\n')
  assert.match(texts, /Kode OTP aktivasi bot Anda: 123456/)
  assert.match(texts, /https:\/\/bot\.example\.com\/aktivasi\?sid=[a-f0-9]{64}/)
  assert.doesNotMatch(texts, /OTP\.<kode>/)
  assert.doesNotMatch(texts, /ICS/i)
  assert.doesNotMatch(texts, /Command failed/i)
})
