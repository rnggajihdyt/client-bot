import { normalizeNohp, to62 } from '../utils.js'

// GET /cek-nomor?nomor=08xxx → apakah nomor terdaftar di WhatsApp.
// Dilayani lewat sesi WA pusat yang sudah tersambung (port webhook yang sama
// dengan OAuth/aktivasi). Rate limit: maks 3 permintaan per 60 detik per IP.

export const CEK_NOMOR_LIMIT = 3
export const CEK_NOMOR_WINDOW_MS = 60_000

const buckets = new Map() // ip -> timestamp[]

// Sliding window per IP. Mengembalikan 0 bila boleh, atau detik sampai slot berikutnya.
export function takeCekNomorSlot(ip = 'global', now = Date.now()) {
  if (buckets.size > 5000) {
    for (const [k, list] of buckets) {
      if (!list.length || now - list[list.length - 1] >= CEK_NOMOR_WINDOW_MS) buckets.delete(k)
    }
  }
  const list = (buckets.get(ip) ?? []).filter((t) => now - t < CEK_NOMOR_WINDOW_MS)
  if (list.length >= CEK_NOMOR_LIMIT) {
    buckets.set(ip, list)
    return Math.ceil((list[0] + CEK_NOMOR_WINDOW_MS - now) / 1000)
  }
  list.push(now)
  buckets.set(ip, list)
  return 0
}

function clientIp(req) {
  const fwd = String(req.headers?.['x-forwarded-for'] ?? '').split(',')[0].trim()
  return fwd || String(req.headers?.['x-real-ip'] ?? '').trim() || req.socket?.remoteAddress || 'unknown'
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body))
}

export async function handleCekNomorRequest(req, res, url, { getClient, sessionId, logger }) {
  const wait = takeCekNomorSlot(clientIp(req))
  if (wait) {
    return send(
      res,
      429,
      { success: false, code: 'RATE_LIMITED', message: `Terlalu banyak permintaan, coba lagi ${wait} detik lagi` },
      { 'Retry-After': String(wait) }
    )
  }

  const nomor = normalizeNohp(url.searchParams.get('nomor'))
  // Nomor Indonesia lokal: 08 + 8..11 digit.
  if (!/^08\d{8,11}$/.test(nomor)) {
    return send(res, 400, { success: false, code: 'NOMOR_INVALID', message: 'Format nomor tidak valid' })
  }

  const client = getClient?.(sessionId)
  if (!client) {
    return send(res, 503, { success: false, code: 'WA_OFFLINE', message: 'Bot pusat sedang offline' })
  }

  try {
    const [r] = await client.profile.getLidsByPhoneNumbers([to62(nomor)])
    if (r.status === 'error' || r.status === 'unanswered') {
      return send(res, 503, {
        success: false,
        code: 'LOOKUP_FAILED',
        message: 'WhatsApp tidak memberi jawaban, coba lagi nanti',
        retry_after: r.error?.backoffSeconds ?? null,
      })
    }
    return send(res, 200, {
      success: true,
      data: {
        nomor,
        terdaftar: r.status === 'in',
        status: r.status,
      },
    })
  } catch (err) {
    logger?.warn?.({ err: err?.message }, 'cek nomor gagal')
    return send(res, 502, { success: false, code: 'LOOKUP_FAILED', message: 'Gagal mengecek nomor' })
  }
}
