import { config } from '../config.js'
import { ics } from '../ics.js'
import { decryptToken } from './tokenStore.js'
import { priceBreakdown } from './pricing.js'
import { cleanSupplierReason } from '../orders.js'
import {
  ensureBotSchema,
  holdSaldo,
  setHoldStatus,
  availableSaldo,
  recordProfit,
} from './ledger.js'
import { insertQueue, getQueue, nextQueued, claimQueued, setQueueStatus, listExpiredQueued } from './queue.js'

// Batas antrean per uplink di ICS (PRD #9): 30 trx/menit. Deteksi kena limit
// dari pesan penolakan ICS; saat itu order berikutnya ditahan di antrean.
export const LIMIT_RE =
  /Terlalu banyak request transaksi|terlalu\s*banyak\s*request|rate\s*limit|too\s*many\s*requests|429/i

// Refid format ICS: prefix + epoch ms (mis. "ICS1765..."). Bot pakai "BT".
// Monotonic counter: dua order di ms yang sama tetap unik (tak daur ulang).
let lastRefMs = 0
export function newRefId() {
  let n = Date.now()
  if (n <= lastRefMs) n = lastRefMs + 1
  lastRefMs = n
  return `BT${n}`
}

// Rantai senior pembeli: self-first (buyer) s/d root. Markup ber-attribution:
// node N.markup = earning milik N.senior_id (yang mendaftarkan N). Jadi
// profit U = markup anak langsung root; komisi senior = markup anak langsungnya.
// Fungsi ini mengembalikan daftar **earner** (node yang menerima), masing²
// membawa markup yang ia dapat dari anaknya. Root (senior_id null) = uplink.
export function buildAncestors(db, buyerAgenId, kode) {
  if (!db || !buyerAgenId) return []
  const chain = db.chain(buyerAgenId) // [buyer, ..., root]
  if (!chain.length) return []
  const netMap = db.jaringanMarkupMap?.(chain.map((c) => c.id), kode) ?? new Map()
  const out = []
  for (let i = 1; i < chain.length; i++) {
    const earner = chain[i]
    const child = chain[i - 1]
    const markup = netMap.has(earner.id) ? netMap.get(earner.id) : Math.max(0, Number(child.markup) || 0)
    out.push({
      kode: earner.kode,
      markup,
      isUplink: earner.senior_id == null,
      agenId: earner.id,
    })
  }
  return out
}

function komisiSnapshot(ancestors) {
  return ancestors
    .filter((a) => !a.isUplink && a.markup > 0)
    .map((a) => ({ agen_id: a.agenId, kode: a.kode, nominal: a.markup }))
}

// ---- place order ----
// `buyer.kind` = 'uplink' (tanpa hold, tanpa saldo bot) | 'downline' (hold).
// `uplink` = objek ics_users (pemilik rantai). `token` = JWT bot uplink.
export async function placeBotOrder({
  db,
  icsDb,
  buyer,
  uplink,
  kode,
  tujuan,
  token,
  now = () => Date.now(),
}) {
  ensureBotSchema(db)
  const p = icsDb?.getBotKatalog?.(kode)
  if (!p) return { ok: false, reply: 'produk tidak ditemukan' }
  if (p.status_supplier !== 'available') {
    return { ok: false, reply: `Produk ${kode} sedang kosong/ditutup` }
  }

  const refid = newRefId()

  let agenId = null
  let ancestors = []
  let hargaAkhir = p.harga_modal
  let markupAmount = 0
  let buyerNohp = ''

  if (buyer.kind === 'downline') {
    agenId = buyer.agen.id
    buyerNohp = buyer.agen.nohp
    ancestors = buildAncestors(db, agenId, kode)
    const bd = priceBreakdown(p.harga_modal, ancestors)
    hargaAkhir = bd.hargaFinal
    markupAmount = bd.profitU // hanya profit U dikirim ke ICS; komisi tidak
    if (availableSaldo(db, agenId) < hargaAkhir) {
      return { ok: false, reply: 'Saldo Anda tidak cukup' }
    }
  } else {
    // uplink: bayar harga ICS langsung dari saldo U; tanpa hold/saldo bot.
    buyerNohp = uplink?.wa_nohp ?? ''
    ancestors = [{ kode: 'USR', markup: 0, isUplink: true }]
    markupAmount = 0
  }

  const chainSnap = ancestors.map((a) => ({
    kode: a.kode,
    markup: a.markup,
    is_uplink: a.isUplink ? 1 : 0,
  }))
  const komisiSnap = komisiSnapshot(ancestors)

  const createdAt = new Date(now()).toISOString()
  const expiresAt = new Date(now() + queueExpireMs(db)).toISOString()

  db.tx(() => {
    // Langsung in_flight: worker poll tidak boleh mengambil baris ini selama
    // POST awal masih berjalan (refid sama terkirim dua kali → duplicate-pending).
    insertQueue(db, {
      refid,
      icsUserId: uplink.ics_user_id,
      agenId,
      produkKode: kode,
      tujuan,
      modalBot: p.harga_modal,
      hargaAkhir,
      markupAmount,
      chainSnapshot: chainSnap,
      komisiSnapshot: komisiSnap,
      status: 'in_flight',
      createdAt,
      expiresAt,
    })
    if (agenId) {
      holdSaldo(db, { agenId, refid, nominal: hargaAkhir })
      setHoldStatus(db, refid, 'in_flight')
    }
  })

  // Coba POST sekarang. Kena limit → kembalikan ke queued, worker yang lanjut.
  const posted = await postOrder(icsDb, uplink, token, refid, kode, tujuan, markupAmount)
  if (posted.ok && posted.status !== 'pending') {
    // sukses instan / gagal final: settle langsung, idempoten.
    if (posted.status === 'success') {
      settleBotOrder(db, refid, { status: 'sukses' })
    } else {
      settleBotOrder(db, refid, { status: 'gagal', reason: posted.reason })
    }
    return { ok: true, refid, immediate: posted.status, reply: posted.reply || posted.reason || '' }
  }
  if (posted.ok && posted.status === 'pending') {
    return { ok: true, refid, queued: false }
  }
  // POST salah (error). Limit → tahan; selain itu final gagal.
  if (posted.limit) {
    setQueueStatus(db, refid, 'queued')
    setHoldStatus(db, refid, 'held')
    return { ok: true, refid, queued: true, limit: true }
  }
  settleBotOrder(db, refid, { status: 'gagal', reason: posted.reason })
  return { ok: false, refid, reply: cleanSupplierReason(posted.reason, { forMitra: buyer.kind !== 'uplink' }) }
}

async function postOrder(icsDb, uplink, token, refid, kode, tujuan, markupAmount) {
  try {
    const res = await ics.bot.order(config.icsBaseUrl, token, {
      productCode: kode,
      dest: tujuan,
      refId: refid,
      markupAmount,
    })
    const d = res?.data ?? {}
    if (d.status === 'failed') {
      return { ok: true, status: 'failed', reason: d.message || res?.message || '' }
    }
    if (d.status === 'success') {
      return { ok: true, status: 'success', reply: d.message || '' }
    }
    return { ok: true, status: 'pending' }
  } catch (err) {
    const msg = String(err?.message ?? '')
    return { ok: false, limit: LIMIT_RE.test(msg), reason: msg }
  }
}

// ---- settle (idempoten per refid) ----
// Final: 'sukses' | 'gagal'. Status lain (pending/timeout_pending) bukan final.
export function settleBotOrder(db, refid, { status, sn = '', reason = '', supplierTrxId = '', now = () => Date.now() } = {}) {
  ensureBotSchema(db)
  if (status !== 'sukses' && status !== 'gagal') return null
  const q = getQueue(db, refid)
  if (!q || ['settled', 'failed', 'released'].includes(q.status)) return null

  let buyerNohp = ''
  // Notifikasi final ke pembeli: downline → nomor agen (baik sukses maupun gagal).
  const buyerAgen = q.agen_id ? db.findAgenById(q.agen_id) : null
  if (buyerAgen) buyerNohp = buyerAgen.nohp
  db.tx(() => {
    if (status === 'sukses') {
      // Potong saldo downline + alokasi komisi + catat profit U.
      if (q.agen_id) {
        const a = db.findAgenById(q.agen_id)
        if (a) {
          buyerNohp = a.nohp
          const saldoAkhir = a.saldo - q.harga_akhir
          db.addSaldo(a.id, -q.harga_akhir)
          db.addMutasi(a.id, 'debit', q.harga_akhir, saldoAkhir, `Beli ${q.produk_kode} ${q.tujuan}`)
        }
        const komisi = JSON.parse(q.komisi_snapshot || '[]')
        for (const k of komisi) {
          const ag = db.findAgenById(k.agen_id)
          if (!ag) continue
          const saldo = ag.saldo
          db.addKomisi(ag.id, k.nominal)
          db.addMutasi(ag.id, 'komisi_masuk', k.nominal, saldo, `Komisi ${q.produk_kode} dari ${q.tujuan}`)
        }
      }
      const chain = JSON.parse(q.chain_snapshot || '[]')
      const profitU = chain.reduce((s, c) => s + (c.is_uplink ? c.markup : 0), 0)
      if (profitU > 0) recordProfit(db, { icsUserId: q.ics_user_id, amount: profitU, refid })
      setHoldStatus(db, refid, 'settled')
      setQueueStatus(db, refid, 'settled', { alasan: '', sn, supplierTrxId, settledAt: new Date(now()).toISOString() })
    } else {
      // Gagal: ICS refund penuh; hold dilepas, tanpa profit/komisi.
      setHoldStatus(db, refid, 'released')
      setQueueStatus(db, refid, 'failed', { alasan: reason })
    }
  })
  return { q: getQueue(db, refid), status, reason, buyerNohp }
}

// ---- worker FIFO (drain) + heartbeat ----
// Proses queued per uplink berurutan. Kalau kena limit, berhenti untuk uplink
// itu (order berikutnya tetap queued), lanjut uplink lain.
export async function processQueueOnce(db, icsDb, { getToken, notify, now = () => Date.now() } = {}) {
  ensureBotSchema(db)
  const ids = [...new Set(db.raw.prepare(`SELECT DISTINCT ics_user_id FROM order_queue WHERE status = 'queued'`).all().map((r) => r.ics_user_id))]
  for (const uid of ids) {
    const q = nextQueued(db, uid)
    if (!q) continue
    if (!claimQueued(db, q.refid)) continue
    setHoldStatus(db, q.refid, 'in_flight')
    const token = getToken ? await getToken(uid) : tokenForUplink(icsDb, uid)
    if (!token) {
      setQueueStatus(db, q.refid, 'queued')
      setHoldStatus(db, q.refid, 'held')
      continue // token hilang: biarkan queued, coba lagi nanti
    }
    const posted = await postOrder(icsDb, { ics_user_id: uid }, token, q.refid, q.produk_kode, q.tujuan, q.markup_amount)
    if (posted.ok && posted.status === 'success') {
      const r = settleBotOrder(db, q.refid, { status: 'sukses' })
      if (r) notify?.(r)
    } else if (posted.ok && posted.status === 'failed') {
      const r = settleBotOrder(db, q.refid, { status: 'gagal', reason: posted.reason })
      if (r) notify?.(r)
    } else if (posted.ok && posted.status === 'pending') {
      // sudah in_flight sejak claim
    } else if (posted.limit) {
      setQueueStatus(db, q.refid, 'queued')
      setHoldStatus(db, q.refid, 'held')
      break // limit: berhenti untuk uplink ini, coba lagi di siklus berikutnya
    } else {
      const r = settleBotOrder(db, q.refid, { status: 'gagal', reason: posted.reason })
      if (r) notify?.(r)
    }
  }
  return ids
}

// Auto-release hold: hanya queued yang lewat queue_expire (PRD #11.21).
// Dibatalkan, hold dilepas, "silakan coba lagi nanti".
export function autoReleaseQueued(db, { now = () => Date.now() } = {}) {
  ensureBotSchema(db)
  const expired = listExpiredQueued(db, now())
  for (const q of expired) {
    db.tx(() => {
      setHoldStatus(db, q.refid, 'released')
      setQueueStatus(db, q.refid, 'released', { alasan: 'queue_expire' })
    })
  }
  return expired
}

export function queueExpireMs(db) {
  const v = db.getSetting?.('queue_expire')
  const n = Number(v)
  return n > 0 ? n * 1000 : 15 * 60 * 1000
}

function tokenForUplink(icsDb, icsUserId) {
  const u = icsDb?.findByIcsUserId?.(icsUserId)
  if (!u?.token_ref) return ''
  return decryptToken(u.token_ref)
}

// Snapshot pembeli untuk notifikasi (dipakai settle/worker).
export function buyerOf(db, refid) {
  const q = getQueue(db, refid)
  if (!q) return null
  return {
    agenId: q.agen_id,
    nohp: q.agen_id ? db.findAgenById(q.agen_id)?.nohp : '',
    tujuan: q.tujuan,
    produkKode: q.produk_kode,
    hargaAkhir: q.harga_akhir,
    modalBot: q.modal_bot,
  }
}
