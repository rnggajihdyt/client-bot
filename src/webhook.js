import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto'
import { openDb } from './db.js'
import { finalize, settledText, formatOrderStatus, cleanSupplierReason } from './orders.js'
import { ics } from './ics.js'
import { config, sessionPath } from './config.js'
import { expireTickets } from './commands/deposit.js'
import { formatRupiah } from './money.js'
import { toJid, displayNohp } from './utils.js'
import { getIcsDb } from './icsuser/db.js'
import { getSession as getRegistrySession } from './registry.js'
import { handleOAuthRequest } from './icsuser/oauth.js'
import { handleActivationRequest } from './icsuser/activationWeb.js'
import { handleCekNomorRequest, buildCekNomorPool } from './icsuser/cekNomor.js'
import { handleOtpSendRequest } from './icsuser/otpSend.js'
import { settleBotOrder, processQueueOnce, autoReleaseQueued, queueExpireMs } from './icsuser/order.js'
import { listInFlight } from './icsuser/queue.js'
import { decryptToken } from './icsuser/tokenStore.js'
import { confirmDeposit, reconcileDeposits } from './icsuser/deposit.js'
import { teksLappusat, lastMonthRange } from './icsuser/report.js'

// One random token per session, minted on first use and stable afterwards.
export function webhookToken(db) {
  const existing = db.getSetting('webhook_token')
  if (existing) return existing
  const t = randomBytes(24).toString('hex')
  db.setSetting('webhook_token', t)
  return t
}

export function webhookUrl(db, sessionId) {
  const base = String(config.webhookBaseUrl).replace(/\/+$/, '')
  return `${base}/webhook/${webhookToken(db)}/${encodeURIComponent(sessionId)}`
}

// Per-session supplier credentials. The admin sets the apikey; the base URL
// comes from env so a single deployment points at one supplier.
export function icsConfig(db) {
  return { baseUrl: config.icsBaseUrl, apiKey: db.getSetting('ics_apikey') || config.icsApiKey }
}

// Resolve a session from the webhook URL. Unknown or unpaired sessions fail
// closed — the token is compared before any DB work happens.
function sessionForWebhook(sessionId, token) {
  const path = sessionPath(decodeURIComponent(sessionId))
  // existsSync so a probe with a random session id cannot litter new DB files.
  if (!existsSync(path)) return null
  const db = openDb(path)
  const known = db.getSetting('webhook_token')
  if (!known || known !== token) {
    db.close()
    return null
  }
  return db
}

export function handleWebhook(logger, { sessionId, token, raw }) {
  const db = sessionForWebhook(sessionId, token)
  if (!db) throw new Error('session/token tidak dikenal')
  try {
    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      throw new Error('body bukan JSON')
    }
    const { refid, status, note, message, supplier_trxid: stx } = payload ?? {}
    if (!refid || !status) throw new Error('refid/status wajib ada')

    logger.child({ sessionId }).info({ refid, status, kode: payload.kode_produk }, 'webhook received')
    const mapped = status === 'success' ? 'sukses' : status === 'failed' ? 'gagal' : null
    if (!mapped) return // pending/unknown: nothing to settle yet
    const r = finalize(db, refid, {
      status: mapped,
      sn: mapped === 'sukses' ? (note ?? '') : '',
      reason: mapped === 'gagal' ? (note || message || '') : '',
      supplierTrxId: stx ?? '',
    })
    if (r) notifyBuyer(logger, sessionId, r)
  } finally {
    db.close()
  }
}

// Push the settled result to the buyer. A closed socket just logs — the state
// is already persisted, and SAL/CEK show the truth.
function notifyBuyer(logger, sessionId, result) {
  const client = globalThis.__waRuntime?.clients?.get?.(sessionId)
  if (!client || !result.trx.agen_nohp) return
  // Waktu finalisasi ikut dikirim supaya baris sukses mencetak "Tanggal ..." saat settle.
  const text = settledText({ ...result, at: new Date() })
  client.message.send(toJid(result.trx.agen_nohp), text).catch((err) =>
    logger.child({ sessionId }).warn({ err: err?.message, idTrx: result.trx.id_trx }, 'buyer notify failed')
  )
}

// ---- Bot Pusat webhook (order_source='bot') ----
// ICS push {status, refid, ref_id_custom, sn, message, ...} ke BOT_WEBHOOK_URL
// dengan X-Signature = HMAC-SHA256(body, BOT_WEBHOOK_SECRET). Tanpa HMAC valid
// ditolak. Settle idempoten per refid; pending/timeout_pending bukan final.
function botSecret() {
  return process.env.BOT_WEBHOOK_SECRET || process.env.GLOBAL_SECRET_HEADER || ''
}

export function verifyBotSignature(raw, signature) {
  const secret = botSecret()
  if (!secret || !signature) return false
  const want = createHmac('sha256', secret).update(raw).digest('hex')
  const got = String(signature)
  if (want.length !== got.length) return false
  try {
    return timingSafeEqual(Buffer.from(want), Buffer.from(got))
  } catch {
    return false
  }
}

// Sesi pusat = bootstrap owner (PRD #11.15). Bot menyimpan order di DB sesi ini.
function pusatSessionId() {
  return config.sessionId
}

// Status nyata Bot Pusat untuk dashboard ICS. `ready` HANYA benar bila socket
// WhatsApp sesi pusat benar-benar terbuka saat ini (bisa terima/kirim pesan).
// Proses hidup tapi sesi logout/pairing → ready=false. Dipakai gate tombol OAuth
// di ICS supaya tidak melempar reseller ke bot yang tak bisa melayani.
export function botHealth() {
  const id = pusatSessionId()
  const h = globalThis.__waRuntime?.health?.get?.(id)
  const open = Boolean(h?.open)
  const status = getRegistrySession(id)?.status || 'off'
  const wa = open ? 'online' : status === 'pairing' || status === 'pairing_hold' ? 'pairing' : 'offline'
  return {
    ok: true,
    ready: open,
    ts: new Date().toISOString(),
    pusat: {
      sessionId: id,
      wa,
      open,
      status,
      processUptimeMs: Math.round((process.uptime?.() ?? 0) * 1000),
    },
  }
}

// Deposit webhook (US-009/FR-14): TANPA HMAC, cukup `X-Global-Secret`. Event
// `deposit.success`/`deposit.failed`; id pembayaran = ref_id_custom/refid.
function globalSecret() {
  return process.env.BOT_WEBHOOK_SECRET || process.env.GLOBAL_SECRET_HEADER || ''
}

export function verifyGlobalSecret(provided) {
  const secret = globalSecret()
  if (!secret || !provided) return false
  const a = Buffer.from(String(provided))
  const b = Buffer.from(secret)
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(a, b)
  } catch {
    return false
  }
}

// ---- Webhook kontrak centralisasi (ICS -> bot, bagian 8) ----
// Signature = HMAC-SHA256("<timestamp>.<raw_body>") dengan
// ICS_BOT_WEBHOOK_SECRET; timestamp ditolak bila > 5 menit.
const CENTRAL_EVENTS = new Set(['trx.final', 'deposit.final', 'transfer.received', 'account.status'])

export function verifyCentralSignature(raw, timestamp, signature) {
  const secret = process.env.ICS_BOT_WEBHOOK_SECRET || ''
  if (!secret || !timestamp || !signature) return false
  const ts = Date.parse(timestamp)
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000) return false
  const want = 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex')
  const got = String(signature)
  if (want.length !== got.length) return false
  try {
    return timingSafeEqual(Buffer.from(want), Buffer.from(got))
  } catch {
    return false
  }
}

export function isCentralEvent(payload) {
  return typeof payload?.event === 'string' && CENTRAL_EVENTS.has(payload.event)
}

function ensureWebhookEvents(db) {
  db.raw.exec(`
    CREATE TABLE IF NOT EXISTS bot_webhook_events (
      event_id TEXT NOT NULL,
      event TEXT NOT NULL,
      processed_at TEXT NOT NULL,
      PRIMARY KEY (event, event_id)
    );
  `)
}

function centralClient() {
  return globalThis.__waRuntime?.clients?.get?.(pusatSessionId())
}

function sendCentral(jid, text) {
  const client = centralClient()
  if (!client || !jid) return
  client.message.send(jid, text).catch(() => {})
}

function notifyCentralTrx(d) {
  // Deposit sudah punya event deposit.final; trx.final untuk DEPOSIT hanya
  // akan menghasilkan baris "DEPOSIT. SUKSES" yang salah.
  const code = String(d.product_code || '').toUpperCase()
  if (code === 'TOPUP' || code === 'QRIS' || code.startsWith('DEPOSIT')) return
  const at = new Date()
  const ok = d.status === 'success'
  const text = formatOrderStatus({
    kode: d.product_code || '',
    tujuan: displayNohp(d.dest_number || ''),
    status: ok ? 'sukses' : 'gagal',
    detail: ok ? '' : cleanSupplierReason(d.message || '', { forMitra: true }),
    harga: ok ? d.harga_final : null,
    sn: ok ? d.sn || '' : '',
    saldo: Number(d.saldo_after) || 0,
    at,
  })
  sendCentral(toJid(d.buyer_phone || ''), text)
}

function notifyCentralDeposit(d) {
  if (d.status !== 'success' && d.status !== 'failed') return
  const credit = Number(d.amount ?? d.base_amount) || 0
  const after = Number(d.saldo_after) || 0
  const bank = String(d.bank_name || '').trim().toUpperCase() || 'BANK'
  const { tanggal, jam } = wibStamp()
  const text =
    d.status === 'success'
      ? `Saldo Anda ditambahkan Rp. ${formatRupiah(credit)} (Tiket deposit ${bank}).\n` +
        `Total Saldo ${formatRupiah(Math.max(0, after - credit))} + ${formatRupiah(credit)} = ${formatRupiah(after)}.\n` +
        `${tanggal} ${jam}`
      : `Deposit ${d.refid || ''} gagal.`
  sendCentral(toJid(d.phone || ''), text)
}

function notifyCentralTransfer(d) {
  const after = Number(d.saldo_after) || 0
  const amount = Number(d.amount) || 0
  const { tanggal, jam } = wibStamp()
  const note = d.note ? ` (${d.note})` : ''
  const text =
    `Saldo Anda ditambahkan Rp. ${formatRupiah(amount)} dari transfer ${d.from_code || '-'}${note}.\n` +
    `Total Saldo ${formatRupiah(Math.max(0, after - amount))} + ${formatRupiah(amount)} = ${formatRupiah(after)}.\n` +
    `${tanggal} ${jam}`
  sendCentral(toJid(d.to_phone || ''), text)
}

export function handleCentralBotWebhook(
  logger,
  { raw, timestamp, signature, event, icsDb = getIcsDb(config.icsUsersPath) } = {}
) {
  if (!verifyCentralSignature(raw, timestamp, signature)) throw new Error('signature webhook tidak valid')
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    throw new Error('body bukan JSON')
  }
  if (!isCentralEvent(payload)) throw new Error('event webhook tidak dikenal')
  if (event && event !== payload.event) throw new Error('event header tidak cocok')
  const id = String(payload.id ?? '')
  if (!id) throw new Error('event id wajib ada')
  ensureWebhookEvents(icsDb)
  const seen = icsDb.raw
    .prepare(`SELECT event_id FROM bot_webhook_events WHERE event = ? AND event_id = ?`)
    .get(payload.event, id)
  if (seen) return { duplicate: true, id }
  const d = payload.data ?? {}
  if (payload.event === 'trx.final') notifyCentralTrx(d)
  else if (payload.event === 'deposit.final') notifyCentralDeposit(d)
  else if (payload.event === 'transfer.received') notifyCentralTransfer(d)
  else if (payload.event === 'account.status') {
    logger?.info?.({ userId: d.user_id, status: d.status, network: d.network_status }, 'account status event')
  }
  icsDb.raw
    .prepare(`INSERT OR IGNORE INTO bot_webhook_events (event_id, event, processed_at) VALUES (?, ?, ?)`)
    .run(id, payload.event, new Date().toISOString())
  return { duplicate: false, id, event: payload.event }
}

// Deteksi payload deposit (event diawali 'deposit.'). Order webhook tak punya
// field `event` bernilai deposit.*, jadi tak bentrok.
export function isDepositEvent(payload) {
  return typeof payload?.event === 'string' && payload.event.startsWith('deposit.')
}

export function handleBotDepositWebhook(logger, { raw, secret }) {
  if (!verifyGlobalSecret(secret)) throw new Error('secret deposit tidak valid')
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    throw new Error('body bukan JSON')
  }
  if (!isDepositEvent(payload)) return null
  const ref = payload.ref_id_custom || payload.refid || payload.ref_id
  if (!ref) throw new Error('refid deposit wajib ada')
  const status = payload.status === 'SUCCESS' || payload.event === 'deposit.success' ? 'success' : 'failed'
  const db = openDb(sessionPath(pusatSessionId()))
  try {
    const r = confirmDeposit(db, { refid: ref, amount: payload.amount, status })
    if (r.ok && !r.duplicate) notifyDeposit(logger, db, r)
    return r
  } finally {
    db.close()
  }
}

function wibStamp(date = new Date()) {
  const d = new Date(date.getTime() + 7 * 60 * 60 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return {
    tanggal: `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}`,
    jam: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`,
  }
}

export function notifyDeposit(logger, db, r) {
  const client = globalThis.__waRuntime?.clients?.get?.(pusatSessionId())
  if (!client) return
  const t = r.ticket
  const ok = Number(r.credit) > 0
  const a = t?.agen_id ? db.findAgenById(t.agen_id) : null
  // Layer = kedalaman downline dari root rantai (root = 0). Dipakai supaya uplink
  // tahu mitra mana yang deposit dan di level berapa.
  const layer = a ? Math.max(0, db.chain(a.id).length - 1) : null
  if (a?.nohp) {
    // Format sama dengan notifikasi TDEP kubu penyewa (saldo sebelum + kredit + waktu).
    const { tanggal, jam } = wibStamp()
    const bank = t?.bank_name || t?.method || 'BANK'
    const text = ok
      ? `Saldo Anda ditambahkan Rp. ${formatRupiah(r.credit)} (Tiket deposit ${bank}).\n` +
        `Total Saldo ${formatRupiah(a.saldo - r.credit)} + ${formatRupiah(r.credit)} = ${formatRupiah(a.saldo)}.\n` +
        `${tanggal} ${jam}`
      : `Deposit ${t?.refid} gagal.`
    client.message.send(toJid(a.nohp), text).catch(() => {})
  }
  // Uplink: deposit bot tanpa agen → saldo ICS U bertambah, bukan saldo bot.
  const icsDb = getIcsDb(config.icsUsersPath)
  const u = icsDb.findByIcsUserId?.(t?.ics_user_id)
  if (u?.wa_nohp) {
    if (ok && !a) {
      // Deposit uplink: saldo ada di ICS, jadi ambil dulu untuk rincian saldo.
      void sendUplinkDeposit(client, u, r)
    } else {
      const text = ok
        ? `Deposit ${t.refid} masuk ${formatRupiah(r.credit)} dari mitra ${a.kode} ${a.nama} (layer ${layer}). Saldo bot mitra bertambah.`
        : a
          ? `Deposit ${t.refid} GAGAL. Mitra: ${a.kode} ${a.nama} ${displayNohp(a.nohp)} (layer ${layer}).`
          : `Deposit ${t.refid} gagal (layer 0).`
      client.message.send(toJid(u.wa_nohp), text).catch(() => {})
    }
  }
}

// Uplink deposit: samakan bentuknya dengan notifikasi TDEP kubu penyewa.
// Saldo ICS diambil dari profile; bila gagal, cukup nominal + waktu.
async function sendUplinkDeposit(client, u, r) {
  const t = r.ticket
  let saldo = null
  const token = u?.token_ref ? decryptToken(u.token_ref) : ''
  if (token) {
    try {
      const res = await ics.bot.profile(config.icsBaseUrl, token)
      const d = res?.data ?? res ?? {}
      const n = Number(d.balance ?? d.saldo)
      if (Number.isFinite(n)) saldo = n
    } catch {
      // best-effort: tanpa saldo, notifikasi tetap dikirim
    }
  }
  const { tanggal, jam } = wibStamp()
  const bank = t?.bank_name || t?.method || 'BANK'
  const lines = [`Saldo Anda ditambahkan Rp. ${formatRupiah(r.credit)} (Tiket deposit ${bank}).`]
  if (saldo != null && saldo >= r.credit) {
    lines.push(`Total Saldo ${formatRupiah(saldo - r.credit)} + ${formatRupiah(r.credit)} = ${formatRupiah(saldo)}.`)
  }
  lines.push(`${tanggal} ${jam}`)
  client.message.send(toJid(u.wa_nohp), lines.join('\n')).catch(() => {})
}

export function handleBotWebhook(logger, { raw, signature }) {
  if (!verifyBotSignature(raw, signature)) throw new Error('signature bot tidak valid')
  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    throw new Error('body bukan JSON')
  }
  const { status, refid, ref_id_custom, ref_id, sn, supplier_trxid, message, note } = payload ?? {}
  const ref = ref_id_custom || ref_id || refid
  if (!ref) throw new Error('refid wajib ada')
  const mapped = status === 'success' ? 'sukses' : status === 'failed' ? 'gagal' : null
  if (!mapped) return null // pending/timeout_pending: tahan hold, tunggu final

  const db = openDb(sessionPath(pusatSessionId()))
  try {
    const r = settleBotOrder(db, ref, {
      status: mapped,
      sn: mapped === 'sukses' ? (sn ?? '') : '',
      reason: mapped === 'gagal' ? (note || message || '') : '',
      supplierTrxId: supplier_trxid ?? '',
    })
    if (r) notifyBotBuyer(logger, db, r)
    return r
  } finally {
    db.close()
  }
}

function notifyBotBuyer(logger, db, result) {
  const client = globalThis.__waRuntime?.clients?.get?.(pusatSessionId())
  if (!client) return
  const q = result.q ?? {}
  // Nomor pembeli: prioritas hasil settle; fallback agen (downline) lalu nomor
  // terdaftar uplink (order agen_id null tak pernah mengisi buyerNohp).
  let nohp = result.buyerNohp
  if (!nohp && q.agen_id) nohp = db.findAgenById(q.agen_id)?.nohp
  if (!nohp && q.ics_user_id) nohp = getIcsDb(config.icsUsersPath).findByIcsUserId(q.ics_user_id)?.wa_nohp
  if (!nohp) return
  const text = botSettledText(db, result)
  client.message.send(toJid(nohp), text).catch((err) =>
    logger.warn({ err: err?.message, refid: q.refid }, 'bot buyer notify failed')
  )
}

// Teks finalisasi bot pusat. Downline pakai format uang sama persis kubu penyewa
// (formatOrderStatus): breakdown saldo + SN + Tanggal. Uplink tak punya saldo bot
// (bayar dari saldo ICS), jadi baris tanpa breakdown saldo.
export function botSettledText(db, { q, status, reason }) {
  const a = q.agen_id ? db.findAgenById(q.agen_id) : null
  const at = new Date()
  const tujuan = displayNohp(q.tujuan)
  const detail = status === 'gagal' ? cleanSupplierReason(reason, { forMitra: true }) : ''
  if (a) {
    return formatOrderStatus({
      kode: q.produk_kode,
      tujuan,
      status,
      detail,
      harga: status === 'gagal' ? null : q.harga_akhir,
      sn: q.sn || '',
      saldo: a.saldo,
      at,
    })
  }
  // Uplink: tak ada saldo bot. Pola mendekati tenant tanpa breakdown saldo:
  // sukses → "KODE.TUJUAN SUKSES. SN/Ref: ... Tanggal ..."; gagal → "GAGAL. alasan. @jam".
  const p = (n) => String(n).padStart(2, '0')
  const jam = `${p(at.getHours())}:${p(at.getMinutes())}`
  const tgl = `${p(at.getDate())}/${p(at.getMonth() + 1)} ${jam}:${p(at.getSeconds())}`
  if (status === 'sukses') {
    const snPart = q.sn ? ` SN/Ref: ${q.sn}` : ''
    return `${q.produk_kode}.${tujuan} SUKSES.${snPart} Tanggal ${tgl}`
  }
  return `${q.produk_kode}.${tujuan} GAGAL. ${detail || 'Silakan dicoba kembali nanti.'} @${jam}`
}

export function startWebhookServer(logger) {
  const icsDb = getIcsDb(config.icsUsersPath)
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    // OAuth dan halaman aktivasi bot berbagi port/domain publik ini.
    if (url.pathname.startsWith('/oauth/')) {
      handleOAuthRequest(icsDb, req, res, logger).catch((err) => {
        logger.warn({ err: err?.message }, 'oauth request error')
        if (!res.headersSent) res.writeHead(500).end()
      })
      return
    }
    if (url.pathname.startsWith('/aktivasi')) {
      handleActivationRequest(icsDb, req, res, logger).catch((err) => {
        logger.warn({ err: err?.message }, 'activation request error')
        if (!res.headersSent) res.writeHead(500).end()
      })
      return
    }
    // Pusat ICS memanggil BOT_WEBHOOK_URL (default /bot/webhook). Order:
    // X-Signature HMAC. Deposit: cukup X-Global-Secret (tanpa HMAC, PRD #2.6).
    if (req.method === 'POST' && url.pathname === '/bot/webhook') {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        try {
          let payload
          try {
            payload = JSON.parse(body)
          } catch {
            throw new Error('body bukan JSON')
          }
          if (isCentralEvent(payload)) {
            handleCentralBotWebhook(logger, {
              raw: body,
              event: req.headers['x-ics-event'],
              timestamp: req.headers['x-ics-timestamp'],
              signature: req.headers['x-ics-signature'],
            })
          } else if (isDepositEvent(payload)) {
            handleBotDepositWebhook(logger, { raw: body, secret: req.headers['x-global-secret'] })
          } else {
            handleBotWebhook(logger, { raw: body, signature: req.headers['x-signature'] })
          }
          res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"success":true}')
        } catch (err) {
          logger.warn({ err: err?.message }, 'bot webhook rejected')
          res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: false }))
        }
      })
      return
    }
    // OTP verifikasi/ganti nomor: ICS memicu, bot hanya mengirim (HMAC, tanpa state).
    if (req.method === 'POST' && url.pathname === '/bot/otp/send') {
      handleOtpSendRequest(req, res, {
        getClient: (id) => globalThis.__waRuntime?.clients?.get?.(id),
        sessionId: pusatSessionId(),
        logger,
      }).catch((err) => {
        logger.warn({ err: err?.message }, 'otp send request error')
        if (!res.headersSent) res.writeHead(500).end()
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/cek-nomor') {
      handleCekNomorRequest(req, res, url, {
        pool: buildCekNomorPool({
          clients: globalThis.__waRuntime?.clients,
          health: globalThis.__waRuntime?.health,
          pusatId: pusatSessionId(),
        }),
        sessionId: pusatSessionId(),
        logger,
      }).catch((err) => {
        logger.warn({ err: err?.message }, 'cek nomor request error')
        if (!res.headersSent) res.writeHead(500).end()
      })
      return
    }
    // Health publik Bot Pusat: dipakai dashboard ICS untuk gate OAuth.
    if (req.method === 'GET' && url.pathname === '/bot/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(botHealth()))
      return
    }
    if (req.method !== 'POST' || !url.pathname.startsWith('/webhook/')) {
      res.writeHead(404).end()
      return
    }
    const [, , token, sessionId] = url.pathname.split('/')
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      try {
        handleWebhook(logger, { sessionId, token, raw: body })
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"success":true}')
      } catch (err) {
        logger.warn({ err: err?.message, sessionId }, 'webhook rejected')
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: false }))
      }
    })
  })
  server.on('error', (err) => logger.error({ err: err?.message, port: config.webhookPort }, 'webhook server error'))
  server.listen(config.webhookPort, () => {
    logger.info({ port: config.webhookPort, base: config.webhookBaseUrl || '(unset)' }, 'webhook server listening')
  })
  return server
}

// Safety net / mode utama: settle pendings. Tanpa webhook, poll ini satu-satunya
// jalur penyelesaian, jadi dijalankan tiap POLL_INTERVAL_MS.
export async function pollPending(logger, sessionId, minAgeMs = 10_000) {
  const db = openDb(sessionPath(sessionId))
  let rows = []
  let cfg
  try {
    cfg = icsConfig(db)
    if (!cfg.apiKey) return
    rows = db.pendingTransaksi(minAgeMs)
  } finally {
    db.close()
  }
  for (const trx of rows) {
    try {
      const r = await ics.status(cfg.baseUrl, cfg.apiKey, trx.id_trx)
      const d = r?.data ?? {}
      const mapped = d.status === 'success' ? 'sukses' : d.status === 'failed' ? 'gagal' : null
      if (!mapped) continue
      const db2 = openDb(sessionPath(sessionId))
      try {
        const done = finalize(db2, trx.id_trx, {
          status: mapped,
          sn: mapped === 'sukses' ? (d.sn ?? '') : '',
          reason: mapped === 'gagal' ? (d.message ?? d.note ?? '') : '',
          supplierTrxId: d.supplier_trxid ?? '',
        })
        if (done) notifyBuyer(logger, sessionId, done)
      } finally {
        db2.close()
      }
    } catch (err) {
      logger.child({ sessionId }).warn({ err: err?.message, idTrx: trx.id_trx }, 'poll failed')
    }
  }
}

// ---- Bot Pusat: worker antrean + poll cadangan + auto-release ----
// Dipanggil tiap tick. Worker tunggal (tidak paralel), FIFO per uplink. Poll
// GET /bot/trx/:refid menutup order in_flight bila webhook terlewat.
export async function pollBotPusat(logger) {
  const icsDb = getIcsDb(config.icsUsersPath)
  const db = openDb(sessionPath(pusatSessionId()))
  try {
    // 1) antrean: drain queued per uplink
    await processQueueOnce(db, icsDb, {
      notify: (r) => {
        if (r) notifyBotBuyer(logger, db, r)
      },
    })
    // 2) poll cadangan untuk in_flight
    const inflight = listInFlight(db, 25)
    for (const q of inflight) {
      const u = icsDb.findByIcsUserId(q.ics_user_id)
      const token = u?.token_ref ? decryptToken(u.token_ref) : ''
      if (!token) continue
      try {
        const res = await ics.bot.status(config.icsBaseUrl, token, q.refid)
        const d = res?.data ?? {}
        const mapped = d.status === 'success' ? 'sukses' : d.status === 'failed' ? 'gagal' : null
        if (!mapped) continue
        const r = settleBotOrder(db, q.refid, {
          status: mapped,
          sn: mapped === 'sukses' ? (d.sn ?? '') : '',
          reason: mapped === 'gagal' ? (d.message ?? d.note ?? '') : '',
          supplierTrxId: d.supplier_trxid ?? '',
        })
        if (r) notifyBotBuyer(logger, db, r)
      } catch (err) {
        logger.warn({ err: err?.message, refid: q.refid }, 'bot poll failed')
      }
    }
    // 3) auto-release queued yang lewat batas (in_flight tidak pernah)
    const expired = autoReleaseQueued(db)
    for (const q of expired) {
      const client = globalThis.__waRuntime?.clients?.get?.(pusatSessionId())
      if (!client) continue
      let nohp = q.agen_id ? db.findAgenById(q.agen_id)?.nohp : ''
      if (!nohp) nohp = icsDb.findByIcsUserId(q.ics_user_id)?.wa_nohp
      if (nohp) {
        client.message
          .send(toJid(nohp), `${q.produk_kode}.${displayNohp(q.tujuan)} dibatalkan, silakan coba lagi nanti.`)
          .catch(() => {})
      }
    }
    // 5) rekonsiliasi deposit pending (webhook deposit terlewat)
    const depDone = await reconcileDeposits(db, icsDb, {
      tokenFor: (uid) => {
        const u = icsDb.findByIcsUserId(uid)
        return u?.token_ref ? decryptToken(u.token_ref) : ''
      },
    })
    for (const r of depDone) notifyDeposit(logger, db, r)

    // 6) LAPPUSAT otomatis tgl 1 00:00 WIB (bulan lalu). Guard setting agar sekali.
    maybeSendMonthlyLappusat(logger, db)
  } catch (err) {
    logger.warn({ err: err?.message }, 'bot pusat poll error')
  } finally {
    db.close()
  }
}

// Tiket deposit yang lewat 12 jam ditutup di sini juga (satu timer untuk semua).
async function expireTicketsIn(logger, sessionId) {
  const db = openDb(sessionPath(sessionId))
  let expired = []
  try {
    expired = await expireTickets(db, {
      notify: (dep) => {
        const d = new Date(dep.created_at)
        const p = (n) => String(n).padStart(2, '0')
        const tgl = `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
        return (
          globalThis.__waRuntime?.clients
            ?.get(sessionId)
            ?.message.send(
              toJid(dep.agen_nohp),
              `Tiket Rp${formatRupiah(dep.nominal)} pada ${tgl} sudah dibatalkan (kadaluarsa).\nSilakan mengambil tiket lagi`
            ) ?? Promise.resolve()
        )
      },
    })
  } finally {
    db.close()
  }
  if (expired.length) logger.info({ sessionId, n: expired.length }, 'tiket deposit kedaluwarsa')
}

export const POLL_INTERVAL_MS = 15_000

// Kirim LAPPUSAT bulan lalu ke chat owner tgl 1 pukul 00:00 WIB (sekali/bulan).
function maybeSendMonthlyLappusat(logger, db) {
  const now = new Date()
  const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000)
  const tgl1 = wib.getUTCDate() === 1
  const jam0 = wib.getUTCHours() === 0
  if (!tgl1 || !jam0) return
  const label = `${now.getUTCFullYear()}-${String(now.getUTCMonth()).padStart(2, '0')}`
  if (db.getSetting('lappusat_last') === label) return
  const range = lastMonthRange(now)
  const text = teksLappusat(db, range)
  const client = globalThis.__waRuntime?.clients?.get?.(pusatSessionId())
  if (client) {
    for (const o of config.owners) {
      client.message.send(toJid(o), text).catch(() => {})
    }
  }
  db.setSetting('lappusat_last', label)
}

export function startPoller(logger, sessions, everyMs = POLL_INTERVAL_MS) {
  const timer = setInterval(() => {
    for (const id of sessions()) {
      void pollPending(logger, id)
      void expireTicketsIn(logger, id).catch((err) => logger.warn({ err: err?.message }, 'expire tiket gagal'))
    }
    void pollBotPusat(logger)
  }, everyMs)
  timer.unref?.()
  return timer
}
