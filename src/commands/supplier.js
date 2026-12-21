import { register } from './registry.js'
import { verifyPin } from '../auth.js'
import { formatRupiah } from '../money.js'
import { ics } from '../ics.js'
import { icsConfig } from '../webhook.js'
import {
  cleanSupplierReason,
  finalize,
  formatOrderStatus,
  isUpstreamBalanceError,
  sanitizeOrderErrorForMitra,
  snapshotCommission,
  stripSupplierLabel,
} from '../orders.js'
import { extractApiKey, setupApiKey } from '../apikey.js'
import { ensureFreshCatalog } from '../catalog.js'
import { displayNohp, normalizeNohp, toIcs, toJid } from '../utils.js'
import { mergeThousands } from '../parse.js'
import { parseTanggalWib } from '../report.js'

const ADMIN_ONLY = 'Khusus admin'
const PIN_SALAH = 'PIN salah'

// Batas 1 bubble WA ~100 baris; mutasi lebih dari itu dipecah ke pesan berikutnya.
const REK_PER_MSG = 100
const REK_MAX_ROWS = 1000

// ---- APIKEY ----
// The reseller (session admin) pastes the key ICS gave them. Transaksi dicek
// lewat CEK/poll, jadi webhook tidak didaftarkan di sini.
register({
  name: 'apikey',
  description: 'Admin: APIKEY.KEY — kredensial server',
  async handler({ client, event, args, isAdmin, db, log }) {
    if (!isAdmin) {
      await client.message.send(event.key.remoteJid, ADMIN_ONLY)
      return
    }
    const key = extractApiKey(args.join('.'))
    if (!key) {
      const current = db.getSetting('ics_apikey')
      await client.message.send(
        event.key.remoteJid,
        `Gunakan format: APIKEY.KEY\n` + `API key saat ini: ${current ? '(terisi)' : '(belum diisi)'}`
      )
      return
    }
    try {
      const r = await setupApiKey(db, key)
      db.setSetting('ready_notified', '1')
      await client.message.send(
        event.key.remoteJid,
        `API key tersimpan. Produk: ${r.total} tersimpan (${r.available} online).`
      )
    } catch (err) {
      log?.warn({ err: err?.message }, 'apikey ditolak ICS')
      await client.message.send(event.key.remoteJid, `API key ditolak: ${stripSupplierLabel(err.message)}`)
    }
  },
})

// ---- BELI (fleksibel: [BELI.]KODE.TUJUAN[.PIN], bolak-balik, multi baris/nomor) ----
const DEST_RE = /^\+?\d{4,20}(?:,\+?\d{4,20})*$/
const CODE_RE = /^[A-Za-z][A-Za-z0-9_-]*$/
const BALANCE_ALERT_COOLDOWN_MS = 10 * 60 * 1000
const lastBalanceAlert = new Map() // dbPath -> epoch ms

export { isUpstreamBalanceError, sanitizeOrderErrorForMitra }

// Parse one line into one or more { kode, tujuan, pin } order items.
export function parseOrderLine(line, lookupProduct) {
  const raw = mergeThousands(String(line ?? '').trim())
  if (!raw) return null
  // Titik memisah field; tanpa titik, shorthand spasi tetap didukung.
  const tokens = (raw.includes('.') ? raw.split('.') : raw.split(/\s+/))
    .map((s) => s.trim())
    .filter(Boolean)
  if (!tokens.length) return null
  const explicitBeli = tokens[0].toLowerCase() === 'beli'
  const rest = explicitBeli ? tokens.slice(1) : tokens
  if (rest.length < 2 || rest.length > 3) return null

  const [a, b, pin] = rest
  let kode = null
  let tujuanRaw = null
  let matchedDb = false

  const aProd = lookupProduct(a.toUpperCase())
  const bProd = lookupProduct(b.toUpperCase())

  if (aProd && !bProd) {
    kode = aProd.kode
    tujuanRaw = b
    matchedDb = true
  } else if (bProd && !aProd) {
    kode = bProd.kode
    tujuanRaw = a
    matchedDb = true
  } else if (aProd && bProd) {
    kode = aProd.kode
    tujuanRaw = b
    matchedDb = true
  } else if (CODE_RE.test(a) && DEST_RE.test(b)) {
    kode = a.toUpperCase()
    tujuanRaw = b
  } else if (DEST_RE.test(a) && CODE_RE.test(b)) {
    kode = b.toUpperCase()
    tujuanRaw = a
  } else if (explicitBeli) {
    kode = a.toUpperCase()
    tujuanRaw = b
  } else {
    return null
  }

  const destinations = String(tujuanRaw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!destinations.length) return null

  return {
    explicitBeli,
    matchedDb,
    items: destinations.map((tujuan) => ({ kode, tujuan, pin })),
  }
}

export function parseOrderBatch(rawText, lookupProduct) {
  const lines = String(rawText ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (!lines.length) return null

  const items = []
  let anyExplicit = false
  let anyMatchedDb = false
  for (const line of lines) {
    const parsed = parseOrderLine(line, lookupProduct)
    if (!parsed) return null
    if (parsed.explicitBeli) anyExplicit = true
    if (parsed.matchedDb) anyMatchedDb = true
    items.push(...parsed.items)
  }
  return { items, anyExplicit, anyMatchedDb }
}

// Execute a single order item against DB + ICS. Re-reads mitra balance each time
// so multi-item batches deduct accurately in order.
async function executeOneOrder({ client, db, mitraId, isAdmin, cfg, item, log }) {
  const freshMitra = db.findAgenById(mitraId)
  if (!freshMitra) {
    return {
      ok: false,
      line: formatOrderStatus({ kode: item.kode, tujuan: item.tujuan, status: 'gagal', detail: 'Akun mitra tidak ditemukan', saldo: 0 }),
    }
  }
  const p = db.effectivePrice(freshMitra.id, String(item.kode).toUpperCase())
  // Nama produk diambil dari katalog global walau markup sesi belum ada.
  const katalogRow = db.getKatalog(String(item.kode).toUpperCase())
  const kode = p?.kode ?? katalogRow?.kode ?? String(item.kode).toUpperCase()
  const nama = p?.nama ?? katalogRow?.nama ?? ''

  if (item.pin && !verifyPin(item.pin, freshMitra.pin_hash)) {
    return {
      ok: false,
      line: formatOrderStatus({ nama, kode, tujuan: item.tujuan, status: 'gagal', detail: PIN_SALAH, saldo: freshMitra.saldo }),
    }
  }
  if (!p) {
    return {
      ok: false,
      line: formatOrderStatus({ kode, tujuan: item.tujuan, status: 'gagal', detail: 'Produk tidak ditemukan', saldo: freshMitra.saldo }),
    }
  }
  // Ketersediaan/stok TIDAK dicek lokal: ICS yang memutuskan. Bila ICS menolak,
  // order di-refund dan alasan dari ICS dipakai (lihat blok catch di bawah).
  // Same destination still in flight = a retry/double tap, not a new sale.
  // Blocking it here stops the second POST (and its saldo deduction) before it
  // ever reaches the supplier.
  const dest = normalizeNohp(item.tujuan)
  const inFlight = db
    .pendingTransaksiOf(freshMitra.id, 200)
    .find((t) => normalizeNohp(t.tujuan) === dest)
  if (inFlight) {
    return {
      ok: false,
      line: formatOrderStatus({
        nama,
        kode,
        tujuan: item.tujuan,
        status: 'gagal',
        detail: `Tujuan masih diproses (${inFlight.id_trx})`,
        saldo: freshMitra.saldo,
      }),
    }
  }
  if (freshMitra.saldo < p.hargaEfektif) {
    return {
      ok: false,
      line: formatOrderStatus({ nama, kode, tujuan: item.tujuan, status: 'gagal', detail: 'Saldo tidak cukup', saldo: freshMitra.saldo }),
    }
  }
  // `empty` (stok 0) dan `gangguan` diteruskan ke ICS: keputusan tersedia/tidak
  // tetap di ICS, bukan cermin lokal. Cek ini di sini hanya untuk hemat POST
  // saat cermin jelas gangguan — tapi saldo dicek dulu (di atas) sebelum tolak.
  if (p && p.status_supplier === 'gangguan') {
    return {
      ok: false,
      line: formatOrderStatus({ nama, kode, tujuan: item.tujuan, status: 'gagal', detail: 'Produk gangguan/tidak tersedia', saldo: freshMitra.saldo }),
    }
  }

  const idTrx = `T${Date.now()}${Math.floor(Math.random() * 900 + 100)}`
  const saldoSetelah = freshMitra.saldo - p.hargaEfektif
  db.tx(() => {
    db.addSaldo(freshMitra.id, -p.hargaEfektif)
    db.addMutasi(freshMitra.id, 'debit', p.hargaEfektif, saldoSetelah, `Beli ${p.kode} ${item.tujuan}`)
    db.insertTransaksi({
      idTrx,
      agenId: freshMitra.id,
      produkId: p.id,
      produkKode: p.kode,
      tujuan: item.tujuan,
      hargaModal: p.harga_modal,
      markupAdmin: p.adminMarkup,
      markupTotal: p.markupTotal,
      hargaEfektif: p.hargaEfektif,
      komisiDibagikan: snapshotCommission(db, freshMitra.id, p.kode),
      status: 'proses',
    })
  })

  try {
    await ics.order(cfg.baseUrl, cfg.apiKey, { productCode: p.kode, dest: toIcs(item.tujuan), refId: idTrx })
  } catch (err) {
    log?.error({ err: err?.message, idTrx }, 'order ICS gagal')
    const settled = finalize(db, idTrx, { status: 'gagal' }) // supplier never took it: refund now
    if (!isAdmin && isUpstreamBalanceError(err?.message)) {
      const root = db.root()
      const last = lastBalanceAlert.get(db.path) ?? 0
      if (root?.nohp && Date.now() - last >= BALANCE_ALERT_COOLDOWN_MS) {
        lastBalanceAlert.set(db.path, Date.now())
        void client.message
          .send(
            toJid(root.nohp),
            `*Peringatan Saldo Supplier*\nOrder ${p.kode} dari ${freshMitra.kode} gagal karena saldo supplier tidak cukup.\nDetail: ${stripSupplierLabel(err.message)}`
          )
          .catch((e) => log?.warn({ err: e?.message }, 'alert saldo supplier ke admin gagal'))
      }
    }
    const reason = cleanSupplierReason(err?.message, { forMitra: !isAdmin })
    const saldoRefund = settled?.saldoAkhir ?? freshMitra.saldo
    return {
      ok: false,
      line: formatOrderStatus({ nama, kode, tujuan: item.tujuan, status: 'gagal', detail: reason, saldo: saldoRefund }),
    }
  }

  return {
    ok: true,
    line: formatOrderStatus({
      nama,
      kode,
      tujuan: item.tujuan,
      status: 'proses',
      idTrx,
      harga: p.hargaEfektif,
      saldo: saldoSetelah,
    }),
  }
}

async function runOrderBatch(ctx, items) {
  const { client, event, mitra, isAdmin, db, log, sessionId } = ctx
  const cfg = icsConfig(db)
  if (!cfg.apiKey) {
    await client.message.send(
      event.key.remoteJid,
      isAdmin ? 'Admin belum mengatur API key supplier' : 'Layanan transaksi sedang tidak aktif. Hubungi admin.'
    )
    return
  }

  const results = []
  for (const item of items) {
    results.push(await executeOneOrder({ client, db, mitraId: mitra.id, isAdmin, cfg, item, log, sessionId }))
  }

  await client.message.send(event.key.remoteJid, results.map((r) => r.line).join('\n'))
}

// Called by handler.js when text isn't a registered command: detects direct
// shorthand buys like "xda13.08777777", "0887878.xda40", or multi-line batches.
export async function tryDirectOrder(ctx) {
  const { mitra, db, log, sessionId, rawText } = ctx
  if (!mitra || !rawText) return false
  const lookup = (code) => db.effectivePrice(mitra.id, code)
  let batch = parseOrderBatch(rawText, lookup)
  if (!batch) return false

  // Refresh catalog once when cache is stale, then re-check product codes.
  // Saat cache sudah segar (BELI lewat command `beli` barusan sync paksa),
  // panggilan ini tidak menambah request: single-flight + TTL tetap berlaku.
  await ensureFreshCatalog(db, { logger: log, sessionId, wait: false })
  batch = parseOrderBatch(rawText, lookup)
  if (!batch || (!batch.anyExplicit && !batch.anyMatchedDb)) return false

  await runOrderBatch(ctx, batch.items)
  return true
}

// Two-phase: hold the balance + insert `proses` now, let the webhook/poller
// settle it (src/orders.js). Commission is credited only on sukses.
register({
  name: 'beli',
  description: 'Beli produk: [BELI.]KODE.TUJUAN[.PIN] (bisa bolak-balik & multi baris)',
  async handler(ctx) {
    const { client, event, mitra, args, db, log, sessionId, rawText } = ctx
    if (args.length < 2) {
      await client.message.send(event.key.remoteJid, 'Gunakan format: BELI.KODE.TUJUAN.PIN')
      return
    }
    const cfg = icsConfig(db)
    if (!cfg.apiKey) {
      await client.message.send(
        event.key.remoteJid,
        ctx.isAdmin ? 'Admin belum mengatur API key supplier' : 'Layanan transaksi sedang tidak aktif. Hubungi admin.'
      )
      return
    }
    // Katalog sudah disegarkan di jalur BELI/parser di atas (TTL global).
    const lookup = (code) => db.effectivePrice(mitra.id, code)
    const textToParse = rawText || ['BELI', ...args].join('.')
    const batch = parseOrderBatch(textToParse, lookup)
    if (!batch || !batch.items.length) {
      await client.message.send(event.key.remoteJid, 'Gunakan format: BELI.KODE.TUJUAN.PIN')
      return
    }
    await runOrderBatch(ctx, batch.items)
  },
})

// ---- CEK ----
function wibParts(iso) {
  const d = new Date(new Date(iso).getTime() + 7 * 60 * 60 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return {
    tanggal: `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${String(d.getUTCFullYear()).slice(-2)}`,
    jam: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`,
  }
}

function statusCek(status) {
  if (status === 'sukses') return 'Sukses'
  if (status === 'gagal') return 'Gagal'
  return 'Pending'
}

register({
  name: 'cek',
  description: 'Cek status transaksi terakhir: CEK.<nomor>',
  async handler({ client, event, mitra, args, db }) {
    const target = args[0]
    if (!target) {
      await client.message.send(event.key.remoteJid, 'Gunakan format: CEK.<nomor>')
      return
    }
    const trx = db.getLatestTransaksiByTujuan(target, [mitra.id])
    if (!trx) {
      await client.message.send(event.key.remoteJid, 'Transaksi tidak ditemukan')
      return
    }
    const { tanggal, jam } = wibParts(trx.created_at)
    const st = statusCek(trx.status)
    const sn = st === 'Sukses' ? trx.sn || '' : ''
    await client.message.send(
      event.key.remoteJid,
      `@${tanggal}\n${trx.agen_kode ?? mitra.kode} ${trx.produk_kode}.${displayNohp(trx.tujuan)} ${jam} ${st} SN: ${sn}`
    )
  },
})

// ---- REK / REK.tgl / REK2 ----
const REK2_TYPES = ['topup_manual', 'kurang_saldo_manual', 'tiket_deposit', 'transfer_keluar', 'transfer_masuk']
const INVALID_TGL =
  'Tanggal tidak valid. Gunakan format DD, DD-MM-YYYY, atau DD/MM/YYYY (zona WIB). Contoh: REK.17'

function mutasiLine(m) {
  const d = new Date(new Date(m.created_at).getTime() + 7 * 60 * 60 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  const when = `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}.${p(d.getUTCMinutes())}`
  const minus = ['debit', 'transfer_keluar', 'kurang_saldo_manual'].includes(m.tipe)
  return `${when} ${m.keterangan} ${minus ? '-' : '+'}${formatRupiah(m.nominal)} saldo ${formatRupiah(m.saldo_akhir)}`
}

async function rekHandler(ctx, onlyManual) {
  const { client, event, mitra, args, db } = ctx
  const jid = event.key.remoteJid
  let range = {}
  if (args[0]) {
    const tgl = parseTanggalWib(args[0])
    if (tgl.error) {
      await client.message.send(jid, INVALID_TGL)
      return
    }
    range = { from: tgl.from, to: tgl.to }
  }
  const rows = db.listMutasi({
    agenId: mitra.id,
    from: range.from,
    to: range.to,
    types: onlyManual ? REK2_TYPES : null,
    limit: REK_MAX_ROWS,
  })
  if (!rows.length) {
    await client.message.send(jid, 'Belum ada mutasi')
    return
  }
  const lines = rows.reverse().map(mutasiLine)
  for (let i = 0; i < lines.length; i += REK_PER_MSG) {
    const chunk = lines.slice(i, i + REK_PER_MSG)
    const last = i + REK_PER_MSG >= lines.length
    if (last) chunk.push(`Saldo akhir Rp. ${formatRupiah(mitra.saldo)}`)
    await client.message.send(jid, chunk.join('\n'))
  }
}

register({
  name: 'rek',
  description: 'Mutasi saldo: REK atau REK.<tgl>',
  handler: (ctx) => rekHandler(ctx, false),
})

register({
  name: 'rek2',
  description: 'Mutasi manual, tiket, transfer: REK2',
  handler: (ctx) => rekHandler(ctx, true),
})

