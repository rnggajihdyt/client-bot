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
import { displayNohp, normalizeNohp, toJid } from '../utils.js'
import { ensureFreshBotCatalog } from './catalog.js'
import { decryptToken } from './tokenStore.js'
import {
  ensureUplinkRoot,
  getUplinkRoot,
  findUplinkIdByAgen,
  availableSaldo,
  activeHoldTotal,
  profitTotal,
} from './ledger.js'
import { placeBotOrder } from './order.js'
import { pusatReplyText } from './notify.js'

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
  await client.message.send(
    jid,
    pusatReply(`Mitra baru: ${nama} (${created.kode}) ${displayNohp(nohp)} berhasil ditambahkan sebagai downline Anda.`)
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
  const { client, event, db, pusatIdentity, pusatReply } = ctx
  const jid = event.key.remoteJid
  if (pusatIdentity.kind === 'uplink') {
    await client.message.send(jid, pusatReply('Akun uplink tidak memakai sistem komisi. Cek profit lewat SAL.'))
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
function produkLine(p, hargaJual) {
  const flag = p.status_supplier === 'empty' ? ' [K]' : ''
  return `${p.kode}.${p.nama} ${formatRupiah(hargaJual)}${flag}`
}

// Hitung harga jual = modal_bot + Σ markup rantai (parent-attribution).
function hargaJualUntuk(db, agenId) {
  const chain = db.chain(agenId)
  // Σ markup = jumlah markup node selain buyer (yang jadi earning parent-nya).
  let total = 0
  for (let i = 0; i + 1 < chain.length; i++) {
    total += Math.max(0, Number(chain[i].markup) || 0)
  }
  return total
}

async function cmdCh(ctx) {
  const { client, event, db, pusatIdentity, pusatReply, args, log, sessionId } = ctx
  const jid = event.key.remoteJid
  await ensureFreshBotCatalog({ logger: log, sessionId, wait: false })

  // Base agen pemberi harga: downline → agen-nya; uplink → root agen (0).
  let agenId = 0
  if (pusatIdentity.kind === 'downline') agenId = pusatIdentity.agen.id

  const rawQuery = args[0]
  if (!rawQuery) {
    const cats = [...new Set(db.listBotKatalog().map((p) => p.kategori).filter(Boolean))]
    const hint = cats.length ? `\nKategori: ${cats.join(', ')}` : ''
    await client.message.send(jid, pusatReply(`Gunakan format: CH.KODE atau CH.PREFIX.HAL (contoh: CH.XDA.1)${hint}`))
    return
  }
  const query = String(rawQuery).toUpperCase()
  const rows = db.listBotKatalog(query)
  if (!rows.length) {
    await client.message.send(jid, pusatReply('Produk tidak ditemukan'))
    return
  }
  const chainTotal = hargaJualUntuk(db, agenId)
  const lines = rows.map((p) => produkLine(p, p.harga_modal + chainTotal))
  await client.message.send(jid, pusatReply(`Harga:\n${lines.slice(0, 100).join('\n')}${lines.length > 100 ? '\n…' : ''}`))
}

// ================= SAL (cek saldo) =================
async function cmdSal(ctx) {
  const { client, event, db, pusatIdentity, pusatReply } = ctx
  const jid = event.key.remoteJid
  if (pusatIdentity.kind === 'uplink') {
    // SAL uplink = saldo ICS + profit tersedia (profit − hold pending). Fase F
    // penuh; di sini tampilkan profit tersedia + akun.
    const profit = profitTotal(db, pusatIdentity.user.ics_user_id)
    await client.message.send(
      jid,
      pusatReply(
        `Yth. Kak ${pusatIdentity.user.nama || pusatIdentity.user.ics_user_id}\n` +
          `Akun ICS: ${pusatIdentity.user.ics_user_id}\n` +
          `Profit tersedia: ${formatRupiah(profit)}\n` +
          `(cek saldo & ajuan tarik di menu berikutnya)`
      )
    )
    return
  }
  const mitra = pusatIdentity.agen
  const avail = availableSaldo(db, mitra.id)
  await client.message.send(
    jid,
    pusatReply(
      `Yth. Kak ${mitra.nama}\n` +
        `ID Anda ${mitra.kode}\n` +
        `Saldo: ${formatRupiah(avail)} (saldo ${formatRupiah(mitra.saldo)} − hold ${formatRupiah(activeHoldTotal(db, mitra.id))})\n` +
        `Komisi: ${formatRupiah(mitra.komisi)}`
    )
  )
}

// ================= BELI =================
async function cmdBeli(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: BELI.KODE.TUJUAN.PIN'))
    return
  }
  const [kode, tujuanRaw] = args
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

  const r = await placeBotOrder({
    db,
    icsDb,
    buyer,
    uplink,
    kode: String(kode).toUpperCase(),
    tujuan,
    token,
  })
  if (!r.ok) {
    await client.message.send(jid, pusatReply(r.reply || 'Transaksi gagal diproses'))
    return
  }
  if (r.immediate === 'success') {
    const kodeUp = String(kode).toUpperCase()
    if (buyer.kind === 'downline') {
      await client.message.send(jid, pusatReply(`${kodeUp}.${displayNohp(tujuan)} SUKSES. Saldo Anda ${formatRupiah(availableSaldo(db, buyer.agen.id))}`))
    } else {
      await client.message.send(jid, pusatReply(`${kodeUp}.${displayNohp(tujuan)} SUKSES.`))
    }
    return
  }
  if (r.immediate === 'failed') {
    await client.message.send(jid, pusatReply(`${String(kode).toUpperCase()}.${displayNohp(tujuan)} GAGAL. ${r.reply || 'Silakan dicoba kembali nanti.'}`))
    return
  }
  if (r.limit) {
    await client.message.send(jid, pusatReply(`${String(kode).toUpperCase()}.${displayNohp(tujuan)} antrean penuh, akan diproses otomatis.`))
    return
  }
  // pending / queued
  await client.message.send(jid, pusatReply(`${String(kode).toUpperCase()}.${displayNohp(tujuan)} sedang diproses, mohon tunggu.`))
}

// ================= dispatch =================
const HANDLERS = {
  daftar: cmdDaftar,
  mp: cmdMp,
  na: statusHandler('NA'),
  aktif: statusHandler('AKTIF'),
  hapus: statusHandler('HAPUS'),
  gpn: cmdGpn,
  ldl: cmdLdl,
  tukar: cmdTukar,
  ch: cmdCh,
  sal: cmdSal,
  beli: cmdBeli,
}

export function isPusatCommand(cmd) {
  return Boolean(cmd && HANDLERS[String(cmd).toLowerCase()])
}

export async function handlePusatCommand(ctx) {
  const cmd = String(ctx.cmd ?? '').toLowerCase()
  const handler = HANDLERS[cmd]
  if (!handler) return false
  await handler(ctx)
  return true
}

export { pusatReplyText }
