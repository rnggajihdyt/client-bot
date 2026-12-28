import { normalizeNohp, to62 } from '../utils.js'

// GET /cek-nomor?nomor=08xxx -> apakah nomor terdaftar di WhatsApp.
// Lookup disebar round-robin ke sesi penyewa yang online, sesi pusat hanya
// fallback, supaya sesi pusat tidak cepat terbanned.
// Rate limit: default 5/menit/IP; IP tepercaya (server ICS) 50/menit.

export const CEK_NOMOR_LIMIT = 5
export const CEK_NOMOR_TRUSTED_LIMIT = 50
export const CEK_NOMOR_TRUSTED_IPS = new Set(['160.187.143.132'])
export const CEK_NOMOR_WINDOW_MS = 60_000

const buckets = new Map() // ip -> timestamp[]
let cursor = 0

export function limitForIp(ip) {
  return CEK_NOMOR_TRUSTED_IPS.has(String(ip ?? '').replace(/^::ffff:/, '')) ? CEK_NOMOR_TRUSTED_LIMIT : CEK_NOMOR_LIMIT
}

// Sliding window per IP. Mengembalikan 0 bila boleh, atau detik sampai slot berikutnya.
export function takeCekNomorSlot(ip = 'global', now = Date.now()) {
  if (buckets.size > 5000) {
    for (const [k, list] of buckets) {
      if (!list.length || now - list[list.length - 1] >= CEK_NOMOR_WINDOW_MS) buckets.delete(k)
    }
  }
  const limit = limitForIp(ip)
  const list = (buckets.get(ip) ?? []).filter((t) => now - t < CEK_NOMOR_WINDOW_MS)
  if (list.length >= limit) {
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

// Sesi penyewa (non-pusat) dirotasi round-robin dan didahulukan; sesi pusat di belakang.
export function buildCekNomorPool({ clients, health, pusatId } = {}) {
  if (!clients || typeof clients[Symbol.iterator] !== 'function') return []
  const list = []
  for (const [id, client] of clients) {
    if (!client?.profile?.getLidsByPhoneNumbers) continue
    if (health?.get?.(id)?.open === false) continue
    list.push({ id, client })
  }
  const tenants = list.filter((x) => x.id !== pusatId)
  const pusat = list.filter((x) => x.id === pusatId)
  if (tenants.length > 1) {
    const k = cursor % tenants.length
    cursor = (cursor + 1) % tenants.length
    if (k) tenants.push(...tenants.splice(0, k))
  }
  return [...tenants, ...pusat].map((x) => x.client)
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify(body))
}

export async function handleCekNomorRequest(
  req,
  res,
  url,
  { getClient, clients, sessionId, logger, pool } = {}
) {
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

  const candidates = []
  if (Array.isArray(pool) && pool.length) candidates.push(...pool)
  else if (Array.isArray(clients)) candidates.push(...clients)
  if (!candidates.length && getClient) {
    const c = getClient(sessionId)
    if (c) candidates.push(c)
  }
  const ready = candidates.filter((c) => c?.profile?.getLidsByPhoneNumbers)
  if (!ready.length) {
    return send(res, 503, { success: false, code: 'WA_OFFLINE', message: 'Bot pusat sedang offline' })
  }

  let failed = null
  let threw = false
  for (const client of ready) {
    try {
      const [r] = await client.profile.getLidsByPhoneNumbers([to62(nomor)])
      if (!r || r.status === 'error' || r.status === 'unanswered') {
        failed = r ?? null
        continue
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
      threw = true
      logger?.warn?.({ err: err?.message }, 'cek nomor gagal')
    }
  }
  if (failed) {
    return send(res, 503, {
      success: false,
      code: 'LOOKUP_FAILED',
      message: 'WhatsApp tidak memberi jawaban, coba lagi nanti',
      retry_after: failed.error?.backoffSeconds ?? null,
    })
  }
  return send(res, threw ? 502 : 503, {
    success: false,
    code: 'LOOKUP_FAILED',
    message: 'Gagal mengecek nomor',
  })
}
