// Permukaan command kubu pengguna (sesi pusat). Dipanggil handler.js hanya bila
// `pusatIdentity` non-null (uplink/downline). Command yang sama namanya dengan
// tenant TIDAK didaftarkan ke registry global — dispatch manual di sini agar
// kubu penyewa tidak terganggu (PRD: "kubu penyewa tidak disentuh").
//
// Model uang (PRD #2.1): chain = parent-attribution. Node N.markup = earning
// milik N.senior_id (yang mendaftarkan N). Profit U dari markup anak root;
// komisi senior dari markup anak langsungnya. Downline tak lihat "ICS" (lewat
// `pusatReply`), tak lihat rincian markup.
import { hashPin, verifyPin } from '../auth.js'
import { formatRupiah, parseNumber } from '../money.js'
import { displayNohp, formatWib, normalizeNohp, toJid } from '../utils.js'
import { config } from '../config.js'
import { ics } from '../ics.js'
import { ensureFreshBotCatalog } from './catalog.js'
import { decryptToken } from './tokenStore.js'
import {
  ensureUplinkRoot,
  getUplinkRoot,
  findUplinkIdByAgen,
  availableSaldo,
  activeHoldTotal,
  profitTotal,
  profitAvailable,
  ensureBotSchema,
} from './ledger.js'
import { requestWithdraw } from './withdraw.js'
import { placeBotOrder } from './order.js'
import { parseOrderBatch } from '../commands/supplier.js'
import { getQueue } from './queue.js'
import { formatOrderStatus, cleanSupplierReason } from '../orders.js'
import { createBotDeposit, listBankDepositMethods, listPendingDeposits, cancelBankDeposit, markDepositFailed, withDepositLock } from './deposit.js'
import { pusatReplyText } from './notify.js'
import { parseRange } from '../report.js'

const PIN_SALAH = 'PIN salah'
const NOT_DOWNLINE = 'Bukan downline Anda'
const NOT_ACTIVE = 'Status mitra anda sedang nonaktif'
const WELCOME_PIN = '1234'

// Cek mitra aktif (uplink aktif via ics_users; downline via agen.aktif).
function inActive(identity) {
  if (!identity) return true
  if (identity.kind === 'uplink-inactive') return false
  if (identity.kind === 'downline-inactive') return false
  return true
}

// Saldo akun ICS uplink (GET /bot/profile). Gagal ambil → 0 (SAL tetap jalan).
async function saldoIcs(identity) {
  const token = identity?.user?.token_ref ? decryptToken(identity.user.token_ref) : ''
  if (!token) return 0
  try {
    const res = await ics.bot.profile(config.icsBaseUrl, token)
    const d = res?.data ?? res ?? {}
    return Number(d.balance ?? d.saldo ?? 0) || 0
  } catch {
    return 0
  }
}

// Cari agen (downline) langsung di bawah `senior` pada sesi pusat.
function downlineOf(db, seniorAgenId, kode) {
  const target = db.findAgenByKode(String(kode).toUpperCase())
  if (!target || target.senior_id !== seniorAgenId) return null
  return target
}

// ================= DAFTAR =================
// Uplink (root = proxy agen per uplink) atau downline aktif bisa mendaftarkan
// downline sendiri. `senior` = pengirim (agen). Uplink pertama kali otomatis
// membuat root agen (`ensureUplinkRoot`).
async function cmdDaftar(ctx) {
  const { client, event, db, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (!inActive(pusatIdentity)) {
    await client.message.send(jid, pusatReply(NOT_ACTIVE))
    return
  }
  if (args.length < 5) {
    await client.message.send(jid, pusatReply('Gunakan format: DAFTAR.NAMA.KOTA.NOHP.MARKUP.PIN'))
    return
  }
  const pin = args[args.length - 1]

  // Senior (pengirim): uplink → root agen; downline → agen-nya.
  let seniorAgenId
  if (pusatIdentity.kind === 'uplink') {
    const r = ensureUplinkRoot(db, { icsUserId: pusatIdentity.user.ics_user_id, nama: pusatIdentity.user.nama })
    seniorAgenId = r.agenId
    if (!verifyPin(pin, pusatIdentity.user?.pin_hash)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
  } else {
    if (!verifyPin(pin, pusatIdentity.agen.pin_hash)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
    seniorAgenId = pusatIdentity.agen.id
  }

  const [nama, kota, nohpRaw, markupRaw] = args.slice(0, 4)
  const nohp = normalizeNohp(nohpRaw)
  if (!nohp) {
    await client.message.send(jid, pusatReply('Nomor HP tidak valid'))
    return
  }
  if (db.nomorTaken(nohp) || db.findAgenByNohp(nohp)) {
    await client.message.send(jid, pusatReply('Nomor sudah terdaftar'))
    return
  }
  const markup = parseNumber(markupRaw)
  if (!Number.isInteger(markup) || markup < 0) {
    await client.message.send(jid, pusatReply('Markup harus bilangan bulat >= 0'))
    return
  }
  let created
  try {
    created = db.createAgen({ nama, kota, nohp, seniorId: seniorAgenId, markup, pin: WELCOME_PIN })
  } catch {
    await client.message.send(jid, pusatReply('Gagal menyimpan, coba lagi'))
    return
  }
  const seniorKode = db.findAgenById(seniorAgenId)?.kode ?? ''
  await client.message.send(
    jid,
    pusatReply(`Mitra baru: ${nama} (${created.kode}) ${displayNohp(nohp)} berhasil ditambahkan sebagai downline Anda (induk ${seniorKode}).`)
  )
  try {
    await client.message.send(
      toJid(nohp),
      `Yth. Kak ${nama}, Selamat bergabung! Kode Agen anda adalah ${created.kode}, PIN: ${WELCOME_PIN}, Saldo sekarang 0. Ketik FORMAT untuk mengetahui format-format transaksi.`
    )
  } catch (err) {
    ctx.log?.warn?.({ err, nohp }, 'welcome downline failed')
  }
}

// ================= MP =================
async function cmdMp(ctx) {
  const { client, event, db, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 3) {
    await client.message.send(jid, pusatReply('Gunakan format: MP.KODE.MARKUP.PIN'))
    return
  }
  const [kode, markupRaw, pin] = args
  let seniorAgenId
  if (pusatIdentity.kind === 'uplink') {
    const r = ensureUplinkRoot(db, { icsUserId: pusatIdentity.user.ics_user_id, nama: pusatIdentity.user.nama })
    seniorAgenId = r.agenId
    if (!verifyPin(pin, pusatIdentity.user?.pin_hash)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
  } else {
    seniorAgenId = pusatIdentity.agen.id
    if (!verifyPin(pin, pusatIdentity.agen.pin_hash)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
  }
  const target = downlineOf(db, seniorAgenId, kode)
  if (!target) {
    await client.message.send(jid, pusatReply(NOT_DOWNLINE))
    return
  }
  const markup = parseNumber(markupRaw)
  if (!Number.isInteger(markup) || markup < 0) {
    await client.message.send(jid, pusatReply('Markup harus bilangan bulat >= 0'))
    return
  }
  db.updateAgen(target.id, { markup })
  await client.message.send(jid, pusatReply(`Markup ${target.kode} diubah menjadi ${formatRupiah(markup)}.`))
}

// ================= MPN / LMPN (markup produk per-jaringan) =================
// Markup produk yang di-set pemilik jaringan berlaku ke SEMUA downline di
// bawahnya, menggantikan markup DAFTAR (per-downline) untuk produk itu.
async function cmdMpn(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 3) {
    await client.message.send(jid, pusatReply('Gunakan format: MPN.KODE.MARKUP.PIN (MARKUP 0 = hapus)'))
    return
  }
  const [kodeRaw, markupRaw, pin] = args
  let agenId
  if (pusatIdentity.kind === 'uplink') {
    const r = ensureUplinkRoot(db, { icsUserId: pusatIdentity.user.ics_user_id, nama: pusatIdentity.user.nama })
    agenId = r.agenId
    if (!verifyPin(pin, pusatIdentity.user?.pin_hash)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
  } else {
    agenId = pusatIdentity.agen.id
    if (!verifyPin(pin, pusatIdentity.agen.pin_hash)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
  }
  const kode = String(kodeRaw).toUpperCase()
  if (!icsDb?.getBotKatalog?.(kode)) {
    await client.message.send(jid, pusatReply('Produk tidak ditemukan'))
    return
  }
  const markup = parseNumber(markupRaw)
  if (!Number.isInteger(markup) || markup < 0) {
    await client.message.send(jid, pusatReply('Markup harus bilangan bulat >= 0'))
    return
  }
  db.setJaringanMarkup(agenId, kode, markup)
  await client.message.send(
    jid,
    pusatReply(
      markup > 0
        ? `Markup jaringan ${kode} diubah menjadi ${formatRupiah(markup)}.`
        : `Markup jaringan ${kode} dihapus (kembali ke markup downline).`
    )
  )
}

async function cmdLmpn(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply } = ctx
  const jid = event.key.remoteJid
  let agenId = null
  if (pusatIdentity.kind === 'uplink') {
    agenId = getUplinkRoot(db, pusatIdentity.user.ics_user_id)?.id ?? null
  } else {
    agenId = pusatIdentity.agen?.id ?? null
  }
  const rows = agenId ? db.listJaringanMarkup(agenId) : []
  if (!rows.length) {
    await client.message.send(jid, pusatReply('Belum ada markup jaringan.'))
    return
  }
  const lines = rows.map((r) => {
    const p = icsDb?.getBotKatalog?.(r.kode)
    return `• ${r.kode} — ${formatRupiah(r.markup)}${p?.nama ? ` ${p.nama}` : ''}`
  })
  await client.message.send(jid, pusatReply(`*Markup Jaringan Anda:*\n${lines.join('\n')}`))
}

// ================= NA / AKTIF / HAPUS =================
function statusHandler(action) {
  return async function handler(ctx) {
    const { client, event, db, pusatIdentity, pusatReply, args } = ctx
    const jid = event.key.remoteJid
    const kode = args[0]
    if (!kode) {
      await client.message.send(jid, pusatReply(`Gunakan format: ${action}.KODE.PIN`))
      return
    }
    let seniorAgenId
    const pin = args[args.length - 1]
    if (pusatIdentity.kind === 'uplink') {
      const r = ensureUplinkRoot(db, { icsUserId: pusatIdentity.user.ics_user_id, nama: pusatIdentity.user.nama })
      seniorAgenId = r.agenId
      if (!verifyPin(pin, pusatIdentity.user?.pin_hash)) {
        await client.message.send(jid, pusatReply(PIN_SALAH))
        return
      }
    } else {
      seniorAgenId = pusatIdentity.agen.id
      if (!verifyPin(pin, pusatIdentity.agen.pin_hash)) {
        await client.message.send(jid, pusatReply(PIN_SALAH))
        return
      }
    }
    const target = downlineOf(db, seniorAgenId, kode)
    if (!target) {
      await client.message.send(jid, pusatReply(NOT_DOWNLINE))
      return
    }
    if (action === 'HAPUS') {
      if (db.countDownlines(target.id) > 0) {
        await client.message.send(jid, pusatReply('Tidak bisa dihapus: masih memiliki downline'))
        return
      }
      db.deleteAgen(target.id)
      await client.message.send(jid, pusatReply(`${target.kode} dihapus.`))
      return
    }
    const active = action === 'AKTIF'
    db.updateAgen(target.id, { aktif: active ? 1 : 0 })
    await client.message.send(jid, pusatReply(`${target.kode} ${active ? 'diaktifkan' : 'dinonaktifkan'}.`))
    try {
      const stateText = active ? 'DIAKTIFKAN kembali' : 'DINONAKTIFKAN'
      await client.message.send(
        toJid(target.nohp),
        `Yth. ${target.nama}, Akun anda dengan Kode Agen ${target.kode} telah ${stateText}. ` +
          `Saldo sekarang ${formatRupiah(target.saldo)}. Ketik FORMAT untuk mengetahui format-format transaksi.`
      )
    } catch (err) {
      ctx.log?.warn?.({ err, nohp: target.nohp }, 'status notice failed')
    }
  }
}

// ================= GPN (reset PIN downline) =================
async function cmdGpn(ctx) {
  const { client, event, db, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 3) {
    await client.message.send(jid, pusatReply('Gunakan format: GPN.KODE.PINBARU.PIN'))
    return
  }
  const [kode, pinBaru, pin] = args
  let seniorAgenId
  if (pusatIdentity.kind === 'uplink') {
    const r = ensureUplinkRoot(db, { icsUserId: pusatIdentity.user.ics_user_id, nama: pusatIdentity.user.nama })
    seniorAgenId = r.agenId
    if (!verifyPin(pin, pusatIdentity.user?.pin_hash)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
  } else {
    seniorAgenId = pusatIdentity.agen.id
    if (!verifyPin(pin, pusatIdentity.agen.pin_hash)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
  }
  const target = downlineOf(db, seniorAgenId, kode)
  if (!target) {
    await client.message.send(jid, pusatReply(NOT_DOWNLINE))
    return
  }
  if (!/^\d{4,}$/.test(pinBaru || '')) {
    await client.message.send(jid, pusatReply('PIN baru minimal 4 digit angka'))
    return
  }
  db.updateAgen(target.id, { pin_hash: hashPin(pinBaru) })
  await client.message.send(jid, pusatReply(`PIN ${target.kode} direset.`))
  try {
    await client.message.send(
      toJid(target.nohp),
      `PIN akun ${target.kode} Anda telah direset oleh admin menjadi ${pinBaru}. Segera ganti dengan GP.PINBARU.PINLAMA.`
    )
  } catch (err) {
    ctx.log?.warn?.({ err, nohp: target.nohp }, 'reset pin notice failed')
  }
}

// ================= LDL =================
async function cmdLdl(ctx) {
  const { client, event, db, pusatIdentity, pusatReply } = ctx
  const jid = event.key.remoteJid
  let seniorAgenId
  if (pusatIdentity.kind === 'uplink') {
    const r = ensureUplinkRoot(db, { icsUserId: pusatIdentity.user.ics_user_id, nama: pusatIdentity.user.nama })
    seniorAgenId = r.agenId
  } else {
    seniorAgenId = pusatIdentity.agen.id
  }
  const dl = db.downlines(seniorAgenId)
  if (!dl.length) {
    await client.message.send(jid, pusatReply('Belum ada downline'))
    return
  }
  const lines = dl.map(
    (d) => `• ${d.kode} — ${d.nama} (${d.kota}) | ${displayNohp(d.nohp)} | markup ${formatRupiah(d.markup)} | ${d.aktif ? 'aktif' : 'nonaktif'}`
  )
  await client.message.send(jid, pusatReply(`*Downline Anda:*\n${lines.join('\n')}`))
}

// ================= TUKAR (komisi → saldo, tanpa PIN) =================
async function cmdTukar(ctx) {
  const { client, event, db, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (pusatIdentity.kind === 'uplink') {
    // Komisi uplink → saldo ICS lewat endpoint bot /profit/convert; tanpa tiket/
    // rekening bank. Fee & minimum tetap. Gagal kredit = hold dilepas, komisi utuh.
    if (args.length < 2) {
      await client.message.send(jid, pusatReply('Gunakan format: TUKAR.NOMINAL.PIN'))
      return
    }
    const uid = pusatIdentity.user.ics_user_id
    const nominal = parseNumber(args[0])
    const pin = args[args.length - 1]
    if (!verifyPin(pin, pusatIdentity.user?.pin_hash)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
    const token = pusatIdentity.user?.token_ref ? decryptToken(pusatIdentity.user.token_ref) : ''
    if (!token) {
      await client.message.send(jid, pusatReply('Sesi ICS tidak ditemukan. Hubungkan ulang akun lewat tautan SSO.'))
      return
    }
    const convert = ({ refid, amount }) => ics.bot.profitConvert(config.icsBaseUrl, token, { refid, amount })
    const r = await requestWithdraw(db, { icsUserId: uid, nominal, convert })
    if (!r.ok) {
      await client.message.send(jid, pusatReply(r.error || 'Tukar komisi gagal'))
      return
    }
    await client.message.send(
      jid,
      pusatReply(
        `Tukar ${r.idTarik} berhasil.\n` +
          `Komisi ditukar: ${formatRupiah(r.nominal)}\n` +
          `Biaya: ${formatRupiah(r.fee)}\n` +
          `Saldo ICS masuk: ${formatRupiah(r.net)}`
      )
    )
    return
  }
  const mitra = pusatIdentity.agen
  if (mitra.komisi <= 0) {
    await client.message.send(jid, pusatReply('Komisi Anda 0'))
    return
  }
  db.tx(() => {
    const newSaldo = mitra.saldo + mitra.komisi
    db.addMutasi(mitra.id, 'komisi_tukar', -mitra.komisi, mitra.saldo, 'TUKAR komisi')
    db.addMutasi(mitra.id, 'kredit', mitra.komisi, newSaldo, 'TUKAR komisi ke saldo')
    db.setSaldoKomisi(mitra.id, newSaldo, 0)
  })
  await client.message.send(jid, pusatReply(`Sejumlah ${formatRupiah(mitra.komisi)} telah ditambahkan ke saldo Anda.`))
}

// ================= CH (cek harga) — bot_katalog + rantai =================
// Buang kode produk di dalam kurung dari nama (mis. "1 (XDA13)" → "1").
function bersihkanNama(nama, kode) {
  const s = String(nama ?? '')
  if (!kode) return s.trim()
  const esc = String(kode).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return s.replace(new RegExp(`\\s*\\(\\s*${esc}\\s*\\)`, 'gi'), '').trim()
}
function produkLine(p, hargaJual) {
  const flag = p.status_supplier === 'empty' ? ' [K]' : ''
  return `${p.kode}.${bersihkanNama(p.nama, p.kode)} ${formatRupiah(hargaJual)}${flag}`
}

// Hitung harga jual = modal_bot + Σ markup rantai (parent-attribution, per produk).
function hargaJualUntuk(db, agenId, kode) {
  const chain = db.chain(agenId)
  const netMap = db.jaringanMarkupMap?.(chain.map((c) => c.id), kode) ?? new Map()
  // Σ markup = jumlah markup edge parent->child (yang jadi earning parent).
  let total = 0
  for (let i = 0; i + 1 < chain.length; i++) {
    const parent = chain[i + 1]
    const m = netMap.has(parent.id) ? netMap.get(parent.id) : chain[i].markup
    total += Math.max(0, Number(m) || 0)
  }
  return total
}

async function cmdCh(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args, log, sessionId } = ctx
  const jid = event.key.remoteJid
  await ensureFreshBotCatalog({ logger: log, sessionId, wait: false })

  // Base agen pemberi harga: downline → agen-nya; uplink → root agen (0).
  let agenId = 0
  if (pusatIdentity.kind === 'downline') agenId = pusatIdentity.agen.id

  const rawQuery = args[0]
  if (!rawQuery) {
    const cats = [...new Set(icsDb.listBotKatalog().map((p) => p.kategori).filter(Boolean))]
    const hint = cats.length ? `\nKategori: ${cats.join(', ')}` : ''
    await client.message.send(jid, pusatReply(`Gunakan format: CH.KODE atau CH.PREFIX.HAL (contoh: CH.XDA.1)${hint}`))
    return
  }
  const query = String(rawQuery).toUpperCase()
  const rows = icsDb.listBotKatalog(query)
  if (!rows.length) {
    await client.message.send(jid, pusatReply('Produk tidak ditemukan'))
    return
  }
  // Urut dari termurah, lalu nominal kode sebagai pemutus seri.
  const priced = rows
    .map((p) => ({ p, harga: p.harga_modal + hargaJualUntuk(db, agenId, p.kode) }))
    .sort((a, b) => a.harga - b.harga || a.p.kode.localeCompare(b.p.kode))
  const lines = priced.map(({ p, harga }) => produkLine(p, harga))
  await client.message.send(jid, pusatReply(`Harga:\n${lines.slice(0, 100).join('\n')}${lines.length > 100 ? '\n…' : ''}`))
}

// ================= SAL (cek saldo) =================
async function cmdSal(ctx) {
  const { client, event, db, pusatIdentity, pusatReply } = ctx
  const jid = event.key.remoteJid
  ensureBotSchema(db)
  if (pusatIdentity.kind === 'uplink') {
    // SAL uplink = saldo ICS + komisi. Format wajib (2 baris): kode reseller
    // harus kode ICS asli (bukan ics_user_id), nominal pakai "Rp".
    const uid = pusatIdentity.user.ics_user_id
    const kode = pusatIdentity.user.kode_reseller || '-'
    const profit = profitTotal(db, uid)
    const avail = profitAvailable(db, uid)
    const saldo = await saldoIcs(pusatIdentity)
    await client.message.send(
      jid,
      pusatReply(
        `Yth. Kak ${pusatIdentity.user.nama || uid}\n` +
          `Kode reseller ${kode}, Saldo ICS Rp${formatRupiah(saldo)}, Komisi total Rp${formatRupiah(profit)}, Komisi tersedia Rp${formatRupiah(avail)}\n\n` +
          'Ketik TUKAR untuk ambil komisi'
      )
    )
    return
  }
  const mitra = pusatIdentity.agen
  const avail = availableSaldo(db, mitra.id)
  // Statistik analog transaksiStats tenant, tapi sumbernya order_queue bot.
  const today = new Date().toISOString().slice(0, 10)
  const st = {
    proses: db.raw
      .prepare(`SELECT COUNT(*) AS c FROM order_queue WHERE agen_id = ? AND status IN ('queued','in_flight')`)
      .get(mitra.id).c,
    hariIni: db.raw
      .prepare(
        `SELECT COALESCE(SUM(harga_akhir), 0) AS s FROM order_queue
          WHERE agen_id = ? AND created_at >= ? AND status IN ('settled','queued','in_flight')`
      )
      .get(mitra.id, today).s,
  }
  await client.message.send(
    jid,
    pusatReply(
      `Yth. Kak ${mitra.nama}\n` +
        `ID Anda ${mitra.kode}\n` +
        `Saldo: ${formatRupiah(avail)} Limit: 0\n` +
        `Dalam proses: ${formatRupiah(st.proses)} Terpakai hari ini: ${formatRupiah(st.hariIni)} Komisi: ${formatRupiah(mitra.komisi)}\n\n` +
        'Ketik TUKAR utk ambil komisi'
    )
  )
}

// ================= LAP (laporan) =================
// LAP kubu pengguna: samakan model dengan LAP kubu penyewa — daftar transaksi
// per baris (dari order_queue jaringan), plus ringkasan untuk uplink.
// Mengikuti parseRange yang sama dengan LAP tenant.
async function cmdLap(ctx) {
  const { client, event, db, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  ensureBotSchema(db)
  // LAP = hari ini; LAP.TGL = tanggal bulan ini; LAP.TGL.BULAN.TAHUN = tanggal
  // tertentu. Parser memecah titik, jadi 3 arg numerik disatukan jadi DD-MM-YYYY.
  const lapArg = args.length >= 3 ? `${args[0]}-${args[1]}-${args[2]}` : args[0]
  const { from, to, label } = parseRange(lapArg)

  // Id jaringan: uplink = seluruh rantainya; downline = self + descendants.
  let uid
  let networkIds = null // null = seluruh rantai pemilik uplink
  if (pusatIdentity.kind === 'uplink') {
    uid = pusatIdentity.user.ics_user_id
  } else {
    const mitra = pusatIdentity.agen
    uid = findUplinkIdByAgen(db, mitra.id)
    if (!uid) {
      await client.message.send(jid, pusatReply(`Tidak ada transaksi (${label})`))
      return
    }
    networkIds = [mitra.id, ...db.descendants(mitra.id)]
  }

  const ph = networkIds ? networkIds.map(() => '?').join(',') : null
  const agenCond = networkIds ? `AND q.agen_id IN (${ph})` : ''
  const rows = db.raw
    .prepare(
      `SELECT q.*, a.kode AS agen_kode FROM order_queue q
         LEFT JOIN agen a ON a.id = q.agen_id
        WHERE q.ics_user_id = ? AND q.status IN ('settled','failed')
          ${agenCond} AND q.created_at >= ? AND q.created_at < ?
        ORDER BY q.id DESC LIMIT 500`
    )
    .all(uid, ...(networkIds || []), from, to)
  if (!rows.length) {
    await client.message.send(jid, pusatReply(`Tidak ada transaksi (${label})`))
    return
  }

  // Ringkasan untuk uplink (analog admin tenant): Trx/Omzet/Modal/Komisi.
  // Ayat "Profit" diganti "Komisi" agar sebutan uplink konsisten.
  let head = ''
  if (pusatIdentity.kind === 'uplink') {
    const s = db.raw
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(harga_akhir),0) AS omzet,
                COALESCE(SUM(modal_bot),0) AS modal, COALESCE(SUM(markup_amount),0) AS profit
           FROM order_queue
          WHERE ics_user_id = ? AND status IN ('settled','failed') AND created_at >= ? AND created_at < ?`
      )
      .get(uid, from, to)
    head =
      `Trx: ${s.n} Omzet: ${formatRupiah(s.omzet)} Modal: ${formatRupiah(s.modal)} ` +
      `Komisi: ${formatRupiah(s.profit)}`
  } else if (networkIds) {
    // Downline: sama model ringkasan. Modal = omzet − komisi diterima (uang
    // bersih yang keluar), sehingga Omzet = Modal + Komisi diterima.
    const s = db.raw
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(harga_akhir),0) AS omzet
           FROM order_queue
          WHERE ics_user_id = ? AND agen_id IN (${ph})
            AND status IN ('settled','failed') AND created_at >= ? AND created_at < ?`
      )
      .get(uid, ...networkIds, from, to)
    const komisi = db.raw
      .prepare(
        `SELECT COALESCE(SUM(nominal),0) AS s FROM mutasi
          WHERE agen_id = ? AND tipe = 'komisi_masuk' AND created_at >= ? AND created_at < ?`
      )
      .get(pusatIdentity.agen.id, from, to).s
    const modal = Math.max(0, s.omzet - (komisi || 0))
    head =
      `Trx: ${s.n} Omzet: ${formatRupiah(s.omzet)} Modal: ${formatRupiah(modal)} ` +
      `Komisi diterima: ${formatRupiah(komisi || 0)}`
  }

  const lines = rows.reverse().map((q) => {
    const d = new Date(q.created_at)
    const p = (n) => String(n).padStart(2, '0')
    const when = `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    const status = q.status === 'settled' ? 'Sukses' : 'Gagal'
    const kode = q.agen_kode ? q.agen_kode : 'UP'
    return `${q.produk_kode}.${displayNohp(q.tujuan)} Rp.${formatRupiah(q.harga_akhir)} @${when} =${status} (${kode})`
  })

  const chunks = []
  for (let i = 0; i < lines.length; i += 100) chunks.push(lines.slice(i, i + 100))
  for (let i = 0; i < chunks.length; i++) {
    const parts = []
    if (i === 0 && head) parts.push(head)
    parts.push(chunks[i].join('\n'))
    await client.message.send(jid, pusatReply(parts.join('\n\n')))
  }
}

// ================= REK (mutasi) =================
async function cmdRek(ctx) {
  const { client, event, db, pusatIdentity, pusatReply } = ctx
  const jid = event.key.remoteJid
  ensureBotSchema(db)
  if (pusatIdentity.kind === 'uplink') {
    // REK uplink = semua transaksi jaringan di bawahnya (satu uplink = satu rantai)
    // plus deposit jaringan. Sama format dgn REK downline: baris kronologis,
    // kredit + / debit minus.
    const uid = pusatIdentity.user.ics_user_id
    const rows = db.raw
      .prepare(
        `SELECT q.*, a.kode AS agen_kode FROM order_queue q
           LEFT JOIN agen a ON a.id = q.agen_id
          WHERE q.ics_user_id = ? AND q.status IN ('settled','failed')
          ORDER BY q.created_at DESC LIMIT 25`
      )
      .all(uid)
    // Deposit tidak masuk order_queue (uang menambah saldo ICS, bukan order),
    // jadi gabungkan deposit_seen sukses agar barisnya ikut tampil di REK.
    const deposits = db.raw
      .prepare(
        `SELECT s.refid, s.amount, s.handled_at, a.kode AS agen_kode
           FROM deposit_seen s
           LEFT JOIN agen a ON a.id = s.agen_id
          WHERE s.ics_user_id = ? AND s.status = 'success'
          ORDER BY s.handled_at DESC LIMIT 25`
      )
      .all(String(uid))
    const entries = [
      ...rows.map((q) => ({ ts: new Date(q.created_at).getTime(), q })),
      ...deposits.map((s) => ({ ts: new Date(s.handled_at).getTime(), s })),
    ]
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 25)
      .reverse()
    if (!entries.length) {
      await client.message.send(jid, pusatReply('Belum ada transaksi jaringan'))
      return
    }
    const p = (n) => String(n).padStart(2, '0')
    const when = (d) => `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`
    const lines = entries.map((e) => {
      if (e.s) {
        const kode = e.s.agen_kode ? e.s.agen_kode : 'UP'
        return `${when(new Date(e.s.handled_at))} +${formatRupiah(e.s.amount)} Deposit ${e.s.refid} (${kode})`
      }
      const q = e.q
      const kode = q.agen_kode ? q.agen_kode : 'UP'
      const sign = q.status === 'settled' ? '-' : '+'
      return `${when(new Date(q.created_at))} ${sign}${formatRupiah(q.harga_akhir)} ${q.status === 'settled' ? 'Beli' : 'Refund'} ${q.produk_kode} ${displayNohp(q.tujuan)} (${kode})`
    })
    await client.message.send(jid, pusatReply(lines.join('\n')))
    return
  }
  const mitra = pusatIdentity.agen
  // REK = riwayat saldo (yang benar-benar mengubah saldo): debit/kredit saja.
  // Komisi masuk tetap di `komisi` (lihat SAL) dan baru muncul di sini saat
  // ditukar (TUKAR menulis baris kredit "TUKAR komisi ke saldo").
  const rows = db.raw
    .prepare(`SELECT * FROM mutasi WHERE agen_id = ? AND tipe IN ('debit','kredit') ORDER BY id DESC LIMIT 25`)
    .all(mitra.id)
  if (!rows.length) {
    await client.message.send(jid, pusatReply('Belum ada mutasi'))
    return
  }
  const lines = rows.reverse().map((m) => {
    const d = new Date(m.created_at)
    const p = (n) => String(n).padStart(2, '0')
    const when = `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`
    const sign = m.tipe.startsWith('debit') ? '-' : ''
    return `${when} ${sign}${formatRupiah(m.nominal)} ${m.keterangan}`
  })
  lines.push(`Saldo akhir ${formatRupiah(mitra.saldo)}`)
  await client.message.send(jid, pusatReply(lines.join('\n')))
}

// ================= BELI =================
// Kirim satu order kubu pengguna ke ICS lewat placeBotOrder lalu balas status.
// Format balasan disamakan dg kubu penyewa (formatOrderStatus): pending → "akan
// diproses @jam. Sisa Saldo ...", sukses → "SUKSES. SN/Ref ... Tanggal ...",
// gagal → "GAGAL. alasan. Sal ... @jam". SN/saldo akhir dibaca dari queue.
async function submitBotOrder(ctx, kodeRaw, tujuanRaw) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply } = ctx
  const jid = event.key.remoteJid
  const kode = String(kodeRaw).toUpperCase()
  const tujuan = normalizeNohp(tujuanRaw)
  if (!tujuan) {
    await client.message.send(jid, pusatReply('Nomor tujuan tidak valid'))
    return
  }
  const uplink =
    pusatIdentity.kind === 'uplink' ? pusatIdentity.user : icsDb.findByIcsUserId(findUplinkIdByAgen(db, pusatIdentity.agen.id))

  const token = uplink?.token_ref ? decryptToken(uplink.token_ref) : ''
  if (!token) {
    await client.message.send(jid, pusatReply('Hubungi owner ICS'))
    return
  }

  const buyer =
    pusatIdentity.kind === 'uplink'
      ? { kind: 'uplink' }
      : { kind: 'downline', agen: pusatIdentity.agen }

  const r = await placeBotOrder({ db, icsDb, buyer, uplink, kode, tujuan, token })
  if (!r.ok) {
    await client.message.send(jid, pusatReply(r.reply || 'Transaksi gagal diproses'))
    return
  }
  const q = r.refid ? getQueue(db, r.refid) : null
  const at = new Date()
  const prod = icsDb?.getBotKatalog?.(kode)
  // Harga efektif: downline harga akhir (termasuk markup), uplink = modal bot.
  const harga = q ? (buyer.kind === 'downline' ? q.harga_akhir : q.modal_bot) : 0
  // Saldo akhir: downline dari saldo bot (sudah kena hold/refund), uplink saldo ICS.
  const saldo = buyer.kind === 'downline' ? availableSaldo(db, buyer.agen.id) : await saldoIcs(pusatIdentity)
  const tujuanDisp = displayNohp(tujuan)

  if (r.immediate === 'success') {
    const text = formatOrderStatus({ kode, tujuan: tujuanDisp, status: 'sukses', sn: q?.sn || '', harga, saldo, at })
    await client.message.send(jid, pusatReply(text))
    return
  }
  if (r.immediate === 'failed') {
    const detail = cleanSupplierReason(r.reply, { forMitra: buyer.kind !== 'uplink' })
    const text = formatOrderStatus({ nama: prod?.nama, kode, tujuan: tujuanDisp, status: 'gagal', detail, saldo, at })
    await client.message.send(jid, pusatReply(text))
    return
  }
  if (r.limit) {
    await client.message.send(jid, pusatReply(`${kode}.${tujuanDisp} antrean penuh, akan diproses otomatis.`))
    return
  }
  // pending / queued — finalisasi via webhook/poll. Reply proses seperti tenant.
  const text = formatOrderStatus({ kode, tujuan: tujuanDisp, status: 'proses', idTrx: r.refid, harga, saldo, at })
  await client.message.send(jid, pusatReply(text))
}

async function cmdBeli(ctx) {
  const { client, event, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: KODE.TUJUAN.PIN'))
    return
  }
  await submitBotOrder(ctx, args[0], args[1])
}

// Shorthand beli tanpa prefix `BELI`: "KODE TUJUAN" / "TUJUAN KODE" (juga titik
// & multi baris). Hanya dipicu bila kode produk ada di katalog bot, agar chat
// acak tak dianggap order. Analog tryDirectOrder tenant, tapi pakai placeBotOrder.
export async function tryPusatDirectOrder(ctx) {
  const { rawText, icsDb } = ctx
  if (!rawText || !icsDb?.getBotKatalog) return false
  const lookup = (code) => icsDb.getBotKatalog(code) ?? null
  const batch = parseOrderBatch(rawText, lookup)
  if (!batch || !batch.items.length || !batch.anyMatchedDb) return false
  for (const it of batch.items) await submitBotOrder(ctx, it.kode, it.tujuan)
  return true
}

// ================= LNO (daftar nomor) =================
// Uplink → ics_user_nomor; downline → agen_nomor. Nomor utama selalu di depan.
async function cmdLno(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply } = ctx
  const jid = event.key.remoteJid
  const isUplink = pusatIdentity.kind === 'uplink'
  const utama = isUplink ? pusatIdentity.user.wa_nohp : pusatIdentity.agen.nohp
  const paralel = isUplink ? icsDb.nomorOf(pusatIdentity.user.ics_user_id) : db.nomorOf(pusatIdentity.agen.id)
  const all = [utama, ...paralel].filter(Boolean).map(displayNohp)
  await client.message.send(jid, pusatReply(`*Nomor Anda:*\n${all.join('\n')}`))
}

// ================= TNO / HNO (nomor paralel, wajib PIN) =================
// Uplink → ics_user_nomor; downline → agen_nomor. Satu akun per nomor lintas
// kedua tabel. Nomor utama tak bisa diganti/dihapus dari bot.
async function cmdTnoHno(ctx, action) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply(`Gunakan format: ${action}.NOHP.PIN`))
    return
  }
  const nohp = normalizeNohp(args[0])
  const pin = args[1]
  if (!nohp) {
    await client.message.send(jid, pusatReply('Nomor tidak valid'))
    return
  }
  const isUplink = pusatIdentity.kind === 'uplink'
  const owner_ = isUplink ? pusatIdentity.user : pusatIdentity.agen
  if (!verifyPin(pin, owner_?.pin_hash)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const utama = isUplink ? pusatIdentity.user.wa_nohp : pusatIdentity.agen.nohp
  if (normalizeNohp(utama) === nohp) {
    await client.message.send(jid, pusatReply('Nomor utama tidak bisa diubah dari bot'))
    return
  }

  if (action === 'TNO') {
    // Satu akun per nomor: tolak bila dipakai uplink lain atau downline mana pun.
    if (icsDb.findByNohp(nohp) || db.findAgenByNohp(nohp)) {
      await client.message.send(jid, pusatReply('Nomor sudah terdaftar'))
      return
    }
    if (isUplink) {
      const r = icsDb.bindNomor(pusatIdentity.user.ics_user_id, nohp)
      if (!r.ok) {
        await client.message.send(jid, pusatReply(r.error || 'Nomor tidak bisa ditambahkan'))
        return
      }
    } else {
      db.addNomor(pusatIdentity.agen.id, nohp)
    }
    await client.message.send(jid, pusatReply(`Nomor ${displayNohp(nohp)} ditambahkan ke akun Anda.`))
    return
  }

  // HNO: hanya nomor paralel; nomor utama ditolak di atas.
  if (isUplink) {
    const r = icsDb.raw.prepare(`DELETE FROM ics_user_nomor WHERE ics_user_id = ? AND nohp = ?`).run(pusatIdentity.user.ics_user_id, nohp)
    if (!r.changes) {
      await client.message.send(jid, pusatReply('Nomor paralel tidak ditemukan'))
      return
    }
  } else if (!db.removeNomor(pusatIdentity.agen.id, nohp)) {
    await client.message.send(jid, pusatReply('Nomor paralel tidak ditemukan'))
    return
  }
  await client.message.send(jid, pusatReply(`Nomor ${displayNohp(nohp)} dihapus.`))
}

// QRIS/QRISv2 deprecated: frontend ICS sudah memblokir, backend masih
// mengembalikan. Bot ikut menyaring agar tak muncul/dipakai dari kubu pengguna.
const DEPRECATED_METHODS = new Set(['qris', 'qrisv2'])
function filterDepositMethods(methods) {
  return methods.filter(
    (m) => !DEPRECATED_METHODS.has(String(m.code ?? '').toLowerCase()) && String(m.type ?? '').toUpperCase() !== 'QRIS'
  )
}

// ================= BATAL TIKET (batalkan tiket deposit pending) =================
// BATAL.TIKET / BTIKET / BATAL.TIKET.<nomor|refid> → batalkan tiket di ICS
// (status unpaid → failed) + tandai di bot. Guard deposit satu-aktif hanya
// lepas setelah ini sukses. Tanpa arg: batalkan satu-satunya pending, atau
// tampilkan daftar untuk dipilih.
async function cmdBatalTiket(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid

  let uplink
  if (pusatIdentity.kind === 'uplink') {
    uplink = pusatIdentity.user
  } else {
    uplink = icsDb.findByIcsUserId(findUplinkIdByAgen(db, pusatIdentity.agen.id))
  }
  const token = uplink?.token_ref ? decryptToken(uplink.token_ref) : ''
  if (!token) {
    await client.message.send(jid, pusatReply('Hubungi owner ICS'))
    return
  }

  // Alias: BATAL.TIKET / BTIKET. Arg opsional: nomor urut (1..n) atau refid.
  const rest = [...args]
  if (String(rest[0] ?? '').toLowerCase() === 'tiket') rest.shift()
  const arg = String(rest[0] ?? '').trim().toUpperCase()
  const isDownline = pusatIdentity.kind === 'downline'
  const ownerAgenId = isDownline ? pusatIdentity.agen.id : 0

  // Tiket pending milik pemilik ini (untuk resolusi nomor pintas).
  const pending = listPendingDeposits(db, ownerAgenId)
  if (!pending.length) {
    await client.message.send(jid, pusatReply('Tidak ada deposit menunggu pembayaran.'))
    return
  }

  // Resolusi refid: arg bisa refid utuh ATAU nomor urut (1..n). Tanpa arg,
  // kalau cuma 1 pending langsung pakai itu; kalau lebih, tampilkan pilihan.
  let refid = arg
  if (!refid) {
    if (pending.length === 1) {
      refid = pending[0].refid
    } else {
      const list = pending
        .map((t, i) => `${i + 1}. ${t.refid} ${formatRupiah(t.transfer_amount)}${t.expires_at ? ` (s/d ${formatWib(t.expires_at)})` : ''}`)
        .join('\n')
      await client.message.send(
        jid,
        pusatReply(`Pilih tiket yang dibatalkan:\n${list}\n\nKetik: BATAL.TIKET.<nomor>`)
      )
      return
    }
  } else if (/^\d+$/.test(arg)) {
    const hit = pending[Number(arg) - 1]
    if (!hit) {
      await client.message.send(jid, pusatReply(`Nomor tiket ${arg} tidak ditemukan.`))
      return
    }
    refid = hit.refid
  }

  // Cek keberadaan pemilik tiket dulu (di luar lock) untuk menentukan kunci;
  // lalu lock per pemilik & cek ulang di dalam, supaya batal tidak balapan
  // dengan TIKET baru dari pemilik yang sama.
  const ownerRow = db.raw.prepare(`SELECT agen_id FROM deposit_ticket WHERE refid = ?`).get(refid)
  const ownerKey = `agen:${Number(ownerRow?.agen_id) || 0}`
  await withDepositLock(ownerKey, async () => {
    const isDownline = pusatIdentity.kind === 'downline'
    const mine = isDownline
      ? db.raw
          .prepare(`SELECT * FROM deposit_ticket WHERE refid = ? AND ics_user_id = ? AND agen_id = ? AND status = 'pending'`)
          .get(refid, String(uplink.ics_user_id), pusatIdentity.agen.id)
      : db.raw
          .prepare(`SELECT * FROM deposit_ticket WHERE refid = ? AND ics_user_id = ? AND status = 'pending'`)
          .get(refid, String(uplink.ics_user_id))
    if (!mine) {
      await client.message.send(jid, pusatReply(`Tiket ${refid} tidak ditemukan atau sudah tidak pending.`))
      return
    }

    try {
      await cancelBankDeposit(token, refid)
      markDepositFailed(db, refid)
      await client.message.send(jid, pusatReply(`Tiket deposit ${refid} dibatalkan.`))
    } catch (err) {
      await client.message.send(jid, pusatReply(`Gagal batalkan tiket: ${err.message}`))
    }
  })
}

// ================= TIKET (deposit downline/uplink atas nama uplink) =================
// TIKET → metode deposit (+ tiket pending bila ada); TIKET.NOMINAL.METODE → buat
// tiket atas nama uplink. Uang masuk rekening owner. Downline: saldo ICS U +
// saldo bot downline bertambah. Uplink: hanya saldo ICS U bertambah (tanpa kredit
// saldo bot).
//
// Nominal & daftar metode mengikuti aturan ICS. `/bot/deposit/methods` hanya
// memberi {code,name,type}; rentang min/max nominal ada di `/bot/deposit/bank-methods`.
async function cmdTiket(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid

  // Uplink pemilik akun ICS + token.
  let uplink
  if (pusatIdentity.kind === 'uplink') {
    uplink = pusatIdentity.user
  } else {
    uplink = icsDb.findByIcsUserId(findUplinkIdByAgen(db, pusatIdentity.agen.id))
  }
  const token = uplink?.token_ref ? decryptToken(uplink.token_ref) : ''
  if (!token) {
    await client.message.send(jid, pusatReply('Hubungi owner ICS'))
    return
  }
  // Uplink: deposit lewat bot, uang masuk rekening owner, saldo ICS U bertambah
  // langsung (tanpa kredit saldo bot). `agen_id = 0` = penanda uplink (kolom
  // NOT NULL); confirmDeposit tak mengkredit saldo bot saat agen_id falsy.
  const agenId = pusatIdentity.kind === 'downline' ? pusatIdentity.agen.id : 0

  if (!args.length) {
    // TIKET tanpa arg: tampilkan metode + tiket pending milik pemilik ini.
    try {
      const res = await listBankDepositMethods(token)
      const methods = filterDepositMethods(res?.data ?? [])
      const body = []
      if (methods.length) {
        body.push('Metode deposit')
        for (const m of methods) {
          const bank = m.bank_name || m.code || ''
          const acc = m.account_number || ''
          body.push(`•  ${bank} ${acc}`.trimEnd())
        }
        const aN = methods.find((m) => m.account_name)?.account_name
        if (aN) body.push(`A/n ${aN}`)
      } else {
        body.push('Belum ada metode deposit tersedia')
      }
      const pending = listPendingDeposits(db, agenId)
      if (pending.length) {
        body.push('')
        body.push('Deposit menunggu pembayaran:')
        for (const t of pending) {
          const meta = `${t.refid} ${formatRupiah(t.transfer_amount)}${t.expires_at ? ` (s/d ${formatWib(t.expires_at)})` : ''}`
          body.push(`•  ${meta}`)
        }
        body.push('')
        body.push('Lunasi transfer tersebut, atau batalkan dulu dengan: BATAL.TIKET')
      }
      body.push('')
      body.push('Buat tiket: TIKET.NOMINAL.BANK')
      await client.message.send(jid, pusatReply(body.join('\n')))
    } catch (err) {
      await client.message.send(jid, pusatReply(`Gagal ambil metode deposit: ${err.message}`))
    }
    return
  }

  const amount = parseNumber(args[0])
  const method = String(args[1] ?? '').toLowerCase()
  // Penulisan ribuan salah (mis. 10.0000) memecah nominal jadi >1 token numerik.
  const malformed = args.length >= 2 && /^\d+$/.test(args[0] ?? '') && /^\d+$/.test(args[1] ?? '')
  if (!Number.isInteger(amount) || amount <= 0 || malformed) {
    await client.message.send(
      jid,
      pusatReply(
        malformed
          ? 'Format nominal salah. Titik ribuan harus 3 digit per grup (10.000 / 1.000.000), atau tanpa titik (100000). Contoh: TIKET.10.000.bca'
          : 'Nominal deposit tidak valid.'
      )
    )
    return
  }
  if (!method) {
    await client.message.send(jid, pusatReply('Gunakan format: TIKET.NOMINAL.METODE'))
    return
  }
  if (DEPRECATED_METHODS.has(method)) {
    await client.message.send(jid, pusatReply('Metode QRIS sudah tidak tersedia. Ketik TIKET untuk daftar metode.'))
    return
  }

  // Aturan nominal mengikuti ICS: global min Rp1.000 + min_amount/max_amount
  // per metode bank (dikirim /bot/deposit/methods). Jangan hardcode batas.
  let def
  try {
    const res = await listBankDepositMethods(token)
    def = filterDepositMethods(res?.data ?? []).find((m) => String(m.code ?? '').toLowerCase() === method)
  } catch (err) {
    await client.message.send(jid, pusatReply(`Gagal ambil metode deposit: ${err.message}`))
    return
  }
  if (!def) {
    await client.message.send(jid, pusatReply('Metode deposit tidak tersedia. Ketik TIKET untuk daftar metode.'))
    return
  }
  const min = Math.max(1000, Number(def.min_amount) || 0)
  const max = Number(def.max_amount) || 0
  if (amount < min) {
    await client.message.send(jid, pusatReply(`Nominal minimal deposit ${method} Rp${formatRupiah(min)}.`))
    return
  }
  if (max > 0 && amount > max) {
    await client.message.send(jid, pusatReply(`Nominal maksimal deposit ${method} Rp${formatRupiah(max)}.`))
    return
  }

  // Satu deposit aktif per pemilik saldo (uplink 0 / agen downline). Tiket
  // transfer memakai nominal + kode unik, dua tiket milik orang yang sama
  // membuat pembayaran mudah tertukar. Tiap downline di jaringan tetap boleh
  // deposit bersamaan (kunci per agen_id). Lock per pemilik menutup race
  // dua request bersamaan dari nomor yang sama.
  await withDepositLock(`agen:${agenId}`, async () => {
    const pending = listPendingDeposits(db, agenId)
    if (pending.length) {
      const list = pending
        .map((t) => `• ${t.refid} ${formatRupiah(t.transfer_amount)}${t.expires_at ? ` (s/d ${formatWib(t.expires_at)})` : ''}`)
        .join('\n')
      await client.message.send(
        jid,
        pusatReply(
          `Masih ada deposit menunggu pembayaran:\n${list}\n\n` +
            'Lunasi transfer tersebut, atau batalkan dulu dengan: BATAL.TIKET\n' +
            'Setelah lunas/batal, buat deposit baru.'
        )
      )
      return
    }

    try {
      const d = await createBotDeposit({ db, icsDb, uplink, token, agenId, amount, method })
      const lines = [
        `Tiket deposit ${d.refid}`,
        `Status: menunggu transfer`,
        `Nominal: ${formatRupiah(d.amount)}${d.unique_code ? ` (kode unik ${d.unique_code})` : ''}`,
        d.account_no ? `Rekening: ${d.bank_code || ''} ${d.account_no}` : '',
        d.account_name ? `A.N ${d.account_name}` : '',
        d.expires_at ? `Berlaku s/d ${formatWib(d.expires_at)}` : '',
        'Transfer PERSIS sesuai nominal. Saldo bertambah otomatis setelah pembayaran terkonfirmasi.',
      ].filter(Boolean)
      await client.message.send(jid, pusatReply(lines.join('\n')))
    } catch (err) {
      await client.message.send(jid, pusatReply(`Gagal buat tiket deposit: ${err.message}`))
    }
  })
}

// ================= MENU (ALL/FORMAT) =================
// Menu kubu pengguna. Dipisah dari menu tenant (TIKET/QRIS/admin/super) agar
// downline tidak melihat hal yang bukan milik kubu ini.
const PUSAT_OVERVIEW =
  '*PANDUAN TRANSAKSI*\n' +
  '• FORMAT1 : Transaksi & Cek Saldo\n' +
  '• FORMAT2 : Deposit & Tambah Agen\n' +
  '• FORMAT3 : Kelola Downline & Markup\n' +
  '• FORMAT4 : Akun & Nomor'

// Menu per role: uplink tak punya saldo bot (tanpa TIKET/TUKAR downline);
// downline tak bisa tukar komisi uplink. Sisa command sama.
function pusatFormats(kind) {
  const isUplink = kind === 'uplink'
  const format2 = [
    '*FORMAT 2 (DEPOSIT & TAMBAH AGEN)*',
    '• Metode Deposit : TIKET',
    '• Buat Tiket : TIKET.NOMINAL.METODE',
    '• Batalkan Deposit : BATAL.TIKET',
    '• Tambah Agen : DAFTAR.NAMA.KOTA.NOHP.MARKUP.PIN',
  ]
  const format4 = ['*FORMAT 4 (AKUN & NOMOR)*']
  if (isUplink) format4.push('• Tukar Komisi Uplink ke Saldo ICS : TUKAR.NOMINAL.PIN')
  format4.push('• Tambah No Paralel : TNO.NOHP.PIN', '• Hapus No Paralel : HNO.NOHP.PIN', '• Cek Daftar Nomor : LNO')
  if (!isUplink) format4.push('• Tukar Komisi : TUKAR')
  return {
    format1:
      '*FORMAT 1 (TRANSAKSI & CEK SALDO)*\n' +
      '• Beli : KODE.TUJUAN.PIN\n' +
      '• Cek Saldo : SAL\n' +
      '• Cek Harga : CH.KODE\n' +
      '• Laporan Hari Ini : LAP\n' +
      '• Laporan Tanggal : LAP.TGL\n' +
      '• Laporan Tanggal Bulan Tahun : LAP.TGL.BULAN.TAHUN\n' +
      '• Mutasi : REK\n\n' +
      '*(Bisa tanpa PIN, spasi, bolak-balik & multi nomor)*',
    format2: format2.filter(Boolean).join('\n'),
    format3:
      '*FORMAT 3 (KELOLA DOWNLINE & MARKUP)*\n' +
      '• List Downline : LDL\n' +
      '• Ubah Markup : MP.KODEPRODUK.MARKUP.PIN\n' +
      '• Markup Produk Jaringan : MPN.KODEPRODUK.MARKUP.PIN\n' +
      '• List Markup Jaringan : LMPN\n' +
      '• Nonaktifkan : NA.KODERESELLER.PIN\n' +
      '• Aktifkan Reseller : AKTIF.KODERESELLER.PIN\n' +
      '• Hapus Reseller : HAPUS.KODERESELLER.PIN\n' +
      '• Reset PIN : GPN.KODERESELLER.PINBARU.PIN',
    format4: format4.join('\n'),
  }
}

async function cmdMenu(ctx, key) {
  const { client, event, pusatIdentity, pusatReply } = ctx
  const jid = event.key.remoteJid
  const formats = pusatFormats(pusatIdentity.kind)
  const text =
    key === 'all' ? Object.values(formats).join('\n\n') : key === 'format' ? PUSAT_OVERVIEW : formats[key]
  await client.message.send(jid, pusatReply(text))
}

// ================= dispatch =================
const HANDLERS = {
  daftar: cmdDaftar,
  mp: cmdMp,
  mpn: cmdMpn,
  lmpn: cmdLmpn,
  na: statusHandler('NA'),
  aktif: statusHandler('AKTIF'),
  hapus: statusHandler('HAPUS'),
  gpn: cmdGpn,
  ldl: cmdLdl,
  tukar: cmdTukar,
  ch: cmdCh,
  sal: cmdSal,
  lap: cmdLap,
  rek: cmdRek,
  beli: cmdBeli,
  tno: (ctx) => cmdTnoHno(ctx, 'TNO'),
  hno: (ctx) => cmdTnoHno(ctx, 'HNO'),
  lno: cmdLno,
  tiket: cmdTiket,
  batal: cmdBatalTiket,
  bataltiket: cmdBatalTiket,
  btiket: cmdBatalTiket,
  all: (ctx) => cmdMenu(ctx, 'all'),
  format: (ctx) => cmdMenu(ctx, 'format'),
  menu: (ctx) => cmdMenu(ctx, 'format'),
  format1: (ctx) => cmdMenu(ctx, 'format1'),
  format2: (ctx) => cmdMenu(ctx, 'format2'),
  format3: (ctx) => cmdMenu(ctx, 'format3'),
  format4: (ctx) => cmdMenu(ctx, 'format4'),
}

export function isPusatCommand(cmd) {
  return Boolean(cmd && HANDLERS[String(cmd).toLowerCase()])
}

// Nama command kubu pengguna (untuk rekomendasi format tak dikenal).
export function listPusatCommandNames() {
  return Object.keys(HANDLERS)
}

export async function handlePusatCommand(ctx) {
  const cmd = String(ctx.cmd ?? '').toLowerCase()
  const handler = HANDLERS[cmd]
  if (!handler) return false
  await handler(ctx)
  return true
}

export { pusatReplyText }
