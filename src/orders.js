import { formatRupiah } from './money.js'

// Transaction finalisation + unified PPOB order reply formatting.
// A BELI is created as `proses` with the balance already deducted; only here
// does it become `sukses` (commission credited) or `gagal` (balance refunded).
// Both the webhook and the cron poll land here, so the rules live in one place.

const UPSTREAM_BALANCE_RE =
  /saldo\s*(?:operasional|reseller|anda)?.*(?:tidak\s*cukup|habis|kurang)|insufficient\s*balance|dibutuhkan\s*:\s*rp/i
const INTERNAL_ERR_RE =
  /respons\s*bukan\s*json|http\s*[45]\d\d|invalid\s*token|api\s*key|unauthorized|forbidden|timeout|timed\s*out|aborted|fetch\s*failed|econn|enotfound/i

export function isUpstreamBalanceError(msg) {
  return UPSTREAM_BALANCE_RE.test(String(msg ?? ''))
}

// Sensor nama supplier (ICS) & detail internal (seperti saldo operasional admin)
// agar tidak bocor ke downline/uplink.
export function stripSupplierLabel(text) {
  return String(text ?? '')
    .replace(/^\s*ICS(?:\s*Store)?\s*[:\-–—]\s*/i, '')
    .replace(/\bICS\s*Store\b/gi, 'server')
    .replace(/\bICS\b/gi, 'server')
}

export function sanitizeOrderErrorForMitra(rawMsg) {
  const s = String(rawMsg ?? '').trim()
  if (!s || isUpstreamBalanceError(s)) {
    return 'Sistem sedang gangguan sementara, silakan coba lagi nanti atau hubungi admin'
  }
  if (INTERNAL_ERR_RE.test(s)) {
    return 'Layanan sedang gangguan sementara, silakan coba lagi nanti'
  }
  const cleaned = stripSupplierLabel(s)
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s:.\-–—]+/, '')
    .replace(/\.+$/, '')
    .trim()
  return cleaned || 'Layanan sedang gangguan sementara, silakan coba lagi nanti'
}

// Alasan gagal supplier dibersihkan di satu tempat, dipakai jalur POST order
// (supplier.js) maupun finalisasi poll/webhook (settledText).
// Contoh mentah ICS:
//   "Transaksi XDA25 ke 085731409131 (RefID:T1795652125413689) GAGAL. Nomor
//    tujuan salah. Saldo dikembalikan: 52615 + 52000 = 104615 @2026-11-26 00:15:27"
// Hasil: "Nomor tujuan salah."
export function cleanSupplierReason(rawMsg, { forMitra = false } = {}) {
  const raw = forMitra ? sanitizeOrderErrorForMitra(rawMsg) : stripSupplierLabel(rawMsg)
  const cleaned = raw
    .replace(/Transaksi\s+\S+\s+ke\s+\S+/gi, '')
    .replace(/\(RefID:[^)]*\)/gi, '')
    .replace(/Saldo\s+dikembalikan\s*:?[^@]*@?\s*\d{4}-\d{2}-\d{2}[^.]*/gi, '')
    .replace(/\bGAGAL\b\.?/gi, '')
    // "Transaksi gagal diproses." / "Transaksi diproses." bukan alasan yang
    // berguna: buang, sisakan "Silakan coba lagi nanti" di belakangnya.
    .replace(/\btransaksi\s*(?:gagal\s*)?diproses\b\.?/gi, '')
    .replace(/^\s*(?:gagal\s*)?diproses\b\.?\s*/gi, '')
    .replace(/^\s*[.:,\-–—]\s*/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  // Semua bagian teknis terbuang (mis. hanya info refund): pakai alasan umum,
  // jangan tulis "Saldo dikembalikan" lagi.
  return ensurePeriod(cleaned || 'Silakan dicoba kembali nanti')
}

export function cleanProductName(nama, kode) {
  const s = String(nama ?? '').trim()
  if (!s) return ''
  if (!kode) return s
  const esc = String(kode).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return s.replace(new RegExp(`\\s*\\(${esc}\\)\\s*$`, 'i'), '').trim()
}

export function formatOrderTime(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// "24/11 18:01:44" untuk baris finalisasi sukses.
export function formatOrderDateTime(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${formatOrderTime(d)}:${p(d.getSeconds())}`
}

function ensurePeriod(text) {
  const s = String(text ?? '').trim()
  if (!s) return ''
  return /[.!?]$/.test(s) ? s : `${s}.`
}

// Unified PPOB order status format (finalisasi):
//   "TDF0.082135919281 SUKSES.SN/Ref: 0214998 Sisa Saldo Anda 746.766-6.331 = 740.435 Tanggal 24/11 18:01:44"
// Gagal tetap satu baris, nama produk dulu lalu kode.tujuan:
//   "<Nama> <KODE>.<TUJUAN> GAGAL. Nomor tujuan salah. Sal 1.911.411 @14:19"
// `saldo` = saldo akhir setelah transaksi, `harga` = potongan biaya.
export function formatOrderStatus({ nama, kode, tujuan, status, detail = '', harga, idTrx, sn = '', saldo = 0, at } = {}) {
  const cleanNama = cleanProductName(nama, kode)
  const head = cleanNama ? `${cleanNama} ${kode}.${tujuan}` : `${kode}.${tujuan}`
  const sal = `Sal ${formatRupiah(saldo)}`
  const time = `@${formatOrderTime(at)}`

  if (status === 'proses') {
    const idPart = idTrx ? `#${idTrx} ` : ''
    return `${idPart}${kode}.${tujuan} akan diproses @${formatOrderTime(at)}. ${saldoBreakdown(harga, saldo, 'Sisa Saldo')}`
  }
  if (status === 'sukses') {
    const snPart = sn ? `SN/Ref: ${sn} ` : ''
    return `${kode}.${tujuan} SUKSES.${sn ? ` ${snPart}` : ' '}${saldoBreakdown(harga, saldo, 'Sisa Saldo Anda')} Tanggal ${formatOrderDateTime(at)}`
  }
  const reasonPart = detail ? ` ${ensurePeriod(detail)}` : ''
  return `${head} GAGAL.${reasonPart} ${sal} ${time}`
}

// "Sisa Saldo 746.766 - 6.331 = 740.435" — saldo akhir dikurangi potongan
// mengembalikan saldo sebelum order, jadi keduanya tidak perlu disimpan.
function saldoBreakdown(harga, saldoAkhir, label) {
  if (harga == null) return `${label} ${formatRupiah(saldoAkhir)}`
  const sebelum = saldoAkhir + harga
  return `${label} ${formatRupiah(sebelum)} - ${formatRupiah(harga)} = ${formatRupiah(saldoAkhir)}`
}

// Commission snapshot taken when the order was placed (so later MP changes do
// not retroactively move money). Stored in transaksi.komisi_dibagikan.
// Walks every (child -> parent) edge in `db.chain(mitraId)` at arbitrary depth:
// - If parent is Admin (senior_id == null): child.markup is Admin profit
//   (included in transaksi.markup_admin), NEVER commission.
// - If parent is a mitra/uplink (senior_id != null): parent earns child.markup.
export function snapshotCommission(db, mitraId, kode) {
  const nodes = db.chain(mitraId)
  const netMap = db.jaringanMarkupMap?.(nodes.map((n) => n.id), kode) ?? new Map()
  const shares = []
  for (let i = 0; i < nodes.length - 1; i++) {
    const child = nodes[i]
    const parent = nodes[i + 1]
    const markup = netMap.has(parent.id) ? netMap.get(parent.id) : Math.max(0, Number(child.markup) || 0)
    if (parent.senior_id != null && markup > 0) {
      shares.push({ agen_id: parent.id, kode: parent.kode, nominal: markup })
    }
  }
  return shares
}

// Returns the settled row + status + updated saldo so the caller can notify the
// buyer, or null when the row was already terminal (webhook and cron can race).
export function finalize(db, idTrx, { status, sn = '', supplierTrxId = '', reason = '' } = {}) {
  if (status !== 'sukses' && status !== 'gagal') return null
  const trx = db.getTransaksi(idTrx)
  if (!trx) return null
  if (trx.status === 'sukses' || trx.status === 'gagal' || trx.status === 'batal') return null
  const now = new Date().toISOString()

  let saldoAkhir = 0
  db.tx(() => {
    if (status === 'sukses') {
      const shares = JSON.parse(trx.komisi_dibagikan || '[]')
      for (const s of shares) {
        const a = db.findAgenById(s.agen_id)
        if (!a || a.senior_id == null || !(s.nominal > 0)) continue
        const saldo = a.saldo
        db.addKomisi(a.id, s.nominal)
        db.addMutasi(a.id, 'komisi_masuk', s.nominal, saldo, `Komisi ${trx.produk_kode} dari ${trx.agen_kode}`)
      }
      saldoAkhir = db.findAgenById(trx.agen_id)?.saldo ?? 0
    } else {
      const a = db.findAgenById(trx.agen_id)
      if (a) {
        db.addSaldo(a.id, trx.harga_efektif)
        saldoAkhir = a.saldo + trx.harga_efektif
        db.addMutasi(a.id, 'kredit', trx.harga_efektif, saldoAkhir, `Refund ${trx.produk_kode} ${trx.tujuan}`)
      }
    }
    db.setTransaksiStatus(idTrx, status)
    db.setTransaksiSupplier(idTrx, { supplierTrxId, sn, selesaiAt: now })
  })

  return { trx, status, sn, reason, saldoAkhir }
}

// Message the buyer receives once the supplier settles the order.
export function settledText({ trx, status, sn = '', reason = '', saldoAkhir = 0, at } = {}) {
  const isAdmin = trx.agen_senior_id == null
  const detail =
    status === 'gagal' ? cleanSupplierReason(reason, { forMitra: !isAdmin }) : ''
  return formatOrderStatus({
    nama: trx.produk_nama,
    kode: trx.produk_kode,
    tujuan: trx.tujuan,
    status,
    detail,
    // Baris sukses memakai saldo akhir (tidak memotong lagi), baris gagal sudah
    // di-refund sehingga saldo akhir = saldo sebelum order.
    harga: status === 'gagal' ? null : trx.harga_efektif,
    sn,
    saldo: saldoAkhir,
    at,
  })
}
