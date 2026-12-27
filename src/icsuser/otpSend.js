import { createHmac, timingSafeEqual } from 'node:crypto'
import { normalizeNohp, toJid } from '../utils.js'
import { config } from '../config.js'

// POST /bot/otp/send: ICS memicu bot mengirim OTP verifikasi/ganti nomor.
// Verifier OTP ada di ICS; bot hanya mengirim teks lewat sesi WA pusat dan
// tidak menyimpan OTP, state, atau token. Auth = HMAC sama seperti
// /bot/webhook centralisasi (ICS_BOT_WEBHOOK_SECRET, timestamp maks 5 menit).

export const OTP_SEND_LIMIT = 20
export const OTP_SEND_WINDOW_MS = 60_000
const MAX_BODY = 2048
const PURPOSES = new Set(['verify_phone', 'change_phone'])
const TEXT = {
  verify_phone: (otp) =>
    `Kode OTP verifikasi nomor WhatsApp Anda: ${otp}. Berlaku 5 menit. Jangan bagikan kode ini.`,
  change_phone: (otp) =>
    `Kode OTP ganti nomor WhatsApp Anda: ${otp}. Berlaku 5 menit. Jangan bagikan kode ini.`,
}

const hits = [] // timestamp pengiriman dalam jendela berjalan

// Sliding window global. Mengembalikan 0 bila boleh, atau detik tunggu.
export function takeOtpSendSlot(now = Date.now()) {
  while (hits.length && now - hits[0] >= OTP_SEND_WINDOW_MS) hits.shift()
  if (hits.length >= OTP_SEND_LIMIT) return Math.ceil((hits[0] + OTP_SEND_WINDOW_MS - now) / 1000)
  hits.push(now)
  return 0
}

export function verifyOtpSendSignature(raw, timestamp, signature, now = Date.now()) {
  const secret = process.env.ICS_BOT_WEBHOOK_SECRET || ''
  if (!secret || !timestamp || !signature) return false
  const ts = Date.parse(timestamp)
  if (!Number.isFinite(ts) || Math.abs((now ?? Date.now()) - ts) > 5 * 60 * 1000) return false
  const want = 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex')
  const got = String(signature)
  if (want.length !== got.length) return false
  try {
    return timingSafeEqual(Buffer.from(want), Buffer.from(got))
  } catch {
    return false
  }
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body))
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (c) => {
      body += c
      if (body.length > MAX_BODY) reject(Object.assign(new Error('body terlalu besar'), { status: 413 }))
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

export async function handleOtpSendRequest(req, res, { getClient, sessionId = config.sessionId, logger, now } = {}) {
  let raw
  try {
    raw = await readBody(req)
  } catch (err) {
    return send(res, err.status || 400, { success: false, code: 'BODY_INVALID', message: 'Body tidak valid' })
  }
  const h = req.headers ?? {}
  if (!verifyOtpSendSignature(raw, h['x-ics-timestamp'], h['x-ics-signature'])) {
    return send(res, 401, { success: false, code: 'UNAUTHORIZED', message: 'Signature tidak valid' })
  }

  let body
  try {
    body = JSON.parse(raw)
  } catch {
    return send(res, 400, { success: false, code: 'BODY_INVALID', message: 'Body bukan JSON' })
  }
  const purpose = String(body?.purpose ?? '')
  if (!PURPOSES.has(purpose)) {
    return send(res, 400, { success: false, code: 'PURPOSE_INVALID', message: 'Purpose tidak valid' })
  }
  const phone = normalizeNohp(body?.phone)
  if (!/^08\d{8,11}$/.test(phone)) {
    return send(res, 400, { success: false, code: 'NOMOR_INVALID', message: 'Format nomor tidak valid' })
  }
  const otp = typeof body?.otp === 'string' ? body.otp : ''
  if (!/^\d{6}$/.test(otp)) {
    return send(res, 400, { success: false, code: 'OTP_INVALID', message: 'OTP harus 6 digit' })
  }

  const wait = takeOtpSendSlot(now)
  if (wait) {
    return send(
      res,
      429,
      { success: false, code: 'RATE_LIMITED', message: `Terlalu banyak permintaan, coba lagi ${wait} detik lagi` },
      { 'Retry-After': String(wait) }
    )
  }

  const client = getClient?.(sessionId)
  if (!client) {
    return send(res, 503, { success: false, code: 'WA_OFFLINE', message: 'Bot pusat sedang offline' })
  }
  try {
    await client.message.send(toJid(phone), TEXT[purpose](otp))
  } catch {
    // Jangan sebut detail error: bisa memuat isi pesan.
    logger?.warn?.({ purpose }, 'kirim OTP ganti/verifikasi nomor gagal')
    return send(res, 502, { success: false, code: 'SEND_FAILED', message: 'Gagal mengirim OTP' })
  }
  logger?.info?.({ purpose }, 'OTP verifikasi nomor terkirim')
  return send(res, 200, { success: true, data: { sent: true } })
}
