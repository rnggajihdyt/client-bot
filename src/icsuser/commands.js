// Command kubu pusat (sesi pusat). Dispatch manual agar tidak menimpa registry
// command kubu penyewa. Model markup: MP > MP2 > markup umum per edge, dijumlah
// antar level; uplink = root rantai (harga = modal bot), tanpa saldo bot.
import { hashPin, verifyPin } from '../auth.js'
import { formatRupiah, parseNumber } from '../money.js'
import { displayNohp, normalizeNohp, toJid, formatWib } from '../utils.js'
import { config } from '../config.js'
import { ics } from '../ics.js'
import { ensureFreshBotCatalog } from './catalog.js'
import { decryptToken } from './tokenStore.js'
import {
  ensureUplinkRoot,
  getUplinkRoot,
  findUplinkIdByAgen,
  availableSaldo,
  profitTotal,
  profitAvailable,
  ensureBotSchema,
} from './ledger.js'
import { requestWithdraw } from './withdraw.js'
import { placeBotOrder } from './order.js'
import { parseOrderBatch } from '../commands/supplier.js'
import { getQueue } from './queue.js'
import { formatOrderStatus, cleanSupplierReason } from '../orders.js'
import {
  createBotDeposit,
  listBankDepositMethods,
  listPendingDeposits,
  cancelBankDeposit,
  markDepositFailed,
  withDepositLock,
} from './deposit.js'
import { pusatReplyText } from './notify.js'
import { parseTanggalWib, lastHoursRange } from '../report.js'
import { formatText } from '../menus.js'

const PIN_SALAH = 'PIN salah'
const NOT_DOWNLINE = 'Bukan downline Anda'
const NOT_ACTIVE = 'Status mitra anda sedang nonaktif'
const WELCOME_PIN = '1234'
const ADMIN_ONLY = 'Khusus admin'
const OWNER_ONLY = 'Khusus owner'
const INVALID_TGL =
  'Tanggal tidak valid. Gunakan format DD, DD-MM-YYYY, atau DD/MM/YYYY (zona WIB). Contoh: LAP.17'
const REK2_TYPES = ['topup_manual', 'kurang_saldo_manual', 'tiket_deposit', 'transfer_keluar', 'transfer_masuk']

function inActive(identity) {
  if (!identity) return true
  if (identity.kind === 'uplink-inactive') return false
  if (identity.kind === 'downline-inactive') return false
  return true
}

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

function downlineOf(db, seniorAgenId, kode) {
  const target = db.findAgenByKode(String(kode ?? '').toUpperCase())
  if (!target || target.senior_id !== seniorAgenId) return null
  return target
}

// Kode uplink: kode reseller ICS, fallback ke kode root agen (ADM001).
function uplinkKode(ctx) {
  const { db, pusatIdentity } = ctx
  if (pusatIdentity.user.kode_reseller) return pusatIdentity.user.kode_reseller
  const r = ensureUplinkRoot(db, {
    icsUserId: pusatIdentity.user.ics_user_id,
    nama: pusatIdentity.user.nama,
  })
  return db.findAgenById(r.agenId)?.kode || 'ADM001'
}

// Identitas pengirim: kode, nama, hash PIN, dan agen anchor rantai.
function senderInfo(ctx) {
  const { db, pusatIdentity } = ctx
  if (pusatIdentity.kind === 'uplink') {
    const r = ensureUplinkRoot(db, {
      icsUserId: pusatIdentity.user.ics_user_id,
      nama: pusatIdentity.user.nama,
    })
    return {
      isUplink: true,
      agenId: r.agenId,
      kode: uplinkKode(ctx),
      nama: pusatIdentity.user.nama || '',
      pinHash: pusatIdentity.user.pin_hash,
      saldo: 0,
    }
  }
  const a = pusatIdentity.agen
  return { isUplink: false, agenId: a.id, kode: a.kode, nama: a.nama, pinHash: a.pin_hash, saldo: a.saldo }
}

function verifySenderPin(ctx, pin) {
  const s = senderInfo(ctx)
  return verifyPin(pin, s.pinHash)
}

function parsePair(raw) {
  const s = String(raw ?? '')
  const i = s.indexOf('=')
  if (i < 0) return null
  return { kode: s.slice(0, i).trim().toUpperCase(), value: s.slice(i + 1).trim() }
}

function wib(iso = new Date()) {
  const d = new Date(new Date(iso).getTime() + 7 * 60 * 60 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return {
    tanggal: `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}`,
    tanggalPendek: `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${String(d.getUTCFullYear()).slice(-2)}`,
    jam: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`,
    jamDetik: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`,
  }
}

function wibWhen(iso) {
  const w = wib(iso)
  return `${w.tanggal} ${w.jamDetik}`
}

function mutasiLine(m) {
  const d = new Date(new Date(m.created_at).getTime() + 7 * 60 * 60 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  const when = `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}.${p(d.getUTCMinutes())}`
  const minus = ['debit', 'transfer_keluar', 'kurang_saldo_manual'].includes(m.tipe)
  return `${when} ${m.keterangan} ${minus ? '-' : '+'}${formatRupiah(m.nominal)} saldo ${formatRupiah(m.saldo_akhir)}`
}

// Harga jual agen pada rantai pusat (termasuk markup leluhur).
function hargaAgen(db, icsDb, agenId, kode) {
  const p = icsDb?.getBotKatalog?.(kode)
  if (!p) return 0
  const chain = db.chain(agenId)
  const maps = db.markupMaps(chain.map((c) => c.id), kode)
  let total = 0
  for (let i = 0; i + 1 < chain.length; i++) {
    total += db.edgeMarkupFor(chain[i + 1], chain[i], maps)
  }
  return (Number(p.harga_modal) || 0) + total
}

function listPendingOf(db, uid, agenId) {
  return listPendingDeposits(db, agenId).filter((r) => String(r.ics_user_id) === String(uid))
}

// ================= MENU =================
async function cmdMenu(ctx, key) {
  const { client, event, pusatReply } = ctx
  const k = key === 'format' ? 'format' : key
  if (k === 'format10' && !ctx.isSuper) {
    await client.message.send(event.key.remoteJid, pusatReply(OWNER_ONLY))
    return
  }
  if (k === 'format9') {
    await client.message.send(event.key.remoteJid, pusatReply(ADMIN_ONLY))
    return
  }
  const text = formatText(k, { kubu: 'pusat', adminPenyewa: false, ownerPusat: Boolean(ctx.isSuper) })
  await client.message.send(event.key.remoteJid, pusatReply(text ?? 'Format tidak tersedia'))
}

// ================= SAL =================
async function cmdSal(ctx) {
  const { client, event, db, pusatIdentity, pusatReply } = ctx
  const jid = event.key.remoteJid
  ensureBotSchema(db)
  if (pusatIdentity.kind === 'uplink') {
    const uid = pusatIdentity.user.ics_user_id
    const kode = uplinkKode(ctx)
    const profit = profitTotal(db, uid)
    const avail = profitAvailable(db, uid)
    const saldo = await saldoIcs(pusatIdentity)
    await client.message.send(
      jid,
      pusatReply(
        `Yth. Kak ${pusatIdentity.user.nama || uid}\n` +
          `Kode reseller ${kode}, Saldo Rp${formatRupiah(saldo)}, Komisi total Rp${formatRupiah(profit)}, Komisi tersedia Rp${formatRupiah(avail)}\n\n` +
          'Ketik TUKAR untuk ambil komisi'
      )
    )
    return
  }
  const mitra = pusatIdentity.agen
  const avail = availableSaldo(db, mitra.id)
  const today = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10)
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

// ================= CH =================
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

async function cmdCh(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args, log, sessionId } = ctx
  const jid = event.key.remoteJid
  await ensureFreshBotCatalog({ logger: log, sessionId, wait: false })
  let agenId = 0
  if (pusatIdentity.kind === 'downline') agenId = pusatIdentity.agen.id
  else ensureUplinkRoot(db, { icsUserId: pusatIdentity.user.ics_user_id, nama: pusatIdentity.user.nama })
  if (pusatIdentity.kind === 'uplink') {
    agenId = getUplinkRoot(db, pusatIdentity.user.ics_user_id)?.id ?? 0
  }
  const rawQuery = args[0]
  if (!rawQuery) {
    const cats = [...new Set(icsDb.listBotKatalog().map((p) => p.kategori).filter(Boolean))]
    const hint = cats.length ? `\nKategori: ${cats.join(', ')}` : ''
    await client.message.send(jid, pusatReply(`Gunakan format: CH.<awalan produk>${hint}`))
    return
  }
  const query = String(rawQuery).toUpperCase()
  const rows = icsDb.listBotKatalog(query)
  if (!rows.length) {
    await client.message.send(jid, pusatReply('Produk tidak ditemukan'))
    return
  }
  const priced = rows
    .map((p) => ({ p, harga: hargaAgen(db, icsDb, agenId, p.kode) }))
    .sort((a, b) => a.harga - b.harga || a.p.kode.localeCompare(b.p.kode))
  const lines = priced.map(({ p, harga }) => produkLine(p, harga))
  await client.message.send(jid, pusatReply(`Harga:\n${lines.slice(0, 100).join('\n')}${lines.length > 100 ? '\n…' : ''}`))
}

// ================= DAFTAR / REG =================
async function createDownline(ctx, withMarkup) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (!inActive(pusatIdentity)) {
    await client.message.send(jid, pusatReply(NOT_ACTIVE))
    return
  }
  const need = withMarkup ? 5 : 4
  const fmt = withMarkup
    ? 'REG.<nama>.<alamat>.<nohp>.<markup>.<pin>'
    : 'DAFTAR.<nama>.<alamat>.<nohp>.<pin>'
  if (args.length < need) {
    await client.message.send(jid, pusatReply(`Gunakan format: ${fmt}`))
    return
  }
  const pin = args[args.length - 1]
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const s = senderInfo(ctx)
  let nama, alamat, nohpRaw, markup
  if (withMarkup) {
    ;[nama, alamat, nohpRaw, markup] = [args[0], args[1], args[2], parseNumber(args[3])]
    if (!Number.isInteger(markup) || markup < 0) {
      await client.message.send(jid, pusatReply('Markup harus bilangan bulat >= 0'))
      return
    }
  } else {
    ;[nama, alamat, nohpRaw] = [args[0], args[1], args[2]]
    markup = 0
  }
  const nohp = normalizeNohp(nohpRaw)
  if (!nohp) {
    await client.message.send(jid, pusatReply('Nomor HP tidak valid'))
    return
  }
  if (db.nomorTaken(nohp) || db.findAgenByNohp(nohp) || icsDb.findByNohp(nohp)) {
    await client.message.send(jid, pusatReply('Nomor sudah terdaftar'))
    return
  }
  let created
  try {
    created = db.createAgen({
      nama: String(nama ?? '').trim(),
      kota: String(alamat ?? '').trim(),
      nohp,
      seniorId: s.agenId,
      markup,
      pin: WELCOME_PIN,
    })
  } catch {
    await client.message.send(jid, pusatReply('Gagal menyimpan, coba lagi'))
    return
  }
  await client.message.send(
    jid,
    pusatReply(
      `Mitra baru: ${nama} (${created.kode}) ${displayNohp(nohp)} berhasil ditambahkan sebagai downline Anda (induk ${s.kode}).`
    )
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

// ================= SD / LDL =================
async function cmdSd(ctx) {
  const { client, event, db, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  const s = senderInfo(ctx)
  const target = downlineOf(db, s.agenId, args[0])
  if (!target) {
    await client.message.send(jid, pusatReply(NOT_DOWNLINE))
    return
  }
  await client.message.send(
    jid,
    pusatReply(
      `Downline Anda ${target.nama}, ID ${target.kode}, Upline ${s.kode}, Saldo ${formatRupiah(target.saldo)}`
    )
  )
}

async function cmdLdl(ctx) {
  const { client, event, db, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  const s = senderInfo(ctx)
  let dl
  if (args[0]) {
    const target = downlineOf(db, s.agenId, args[0])
    if (!target) {
      await client.message.send(jid, pusatReply(NOT_DOWNLINE))
      return
    }
    dl = db.downlines(target.id)
  } else {
    dl = db.downlines(s.agenId)
  }
  if (!dl.length) {
    await client.message.send(jid, pusatReply('Belum ada downline'))
    return
  }
  const lines = dl.map(
    (d) =>
      `• ${d.kode} — ${d.nama} (${d.kota}) | ${displayNohp(d.nohp)} | markup ${formatRupiah(d.markup)} | ${d.aktif ? 'aktif' : 'nonaktif'}`
  )
  await client.message.send(jid, pusatReply(`*Downline Anda:*\n${lines.join('\n')}`))
}

// ================= MARKUP =================
async function cmdMarkup(ctx) {
  const { client, event, db, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 3) {
    await client.message.send(jid, pusatReply('Gunakan format: MARKUP.<kodeRS>.<markup>.<pin>'))
    return
  }
  const [kode, markupRaw, pin] = args
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const s = senderInfo(ctx)
  const target = downlineOf(db, s.agenId, kode)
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

async function cmdMp(ctx) {
  const { client, event, db, icsDb, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 3) {
    await client.message.send(jid, pusatReply('Gunakan format: MP.<kodeRS>.<produk>=<markup>.<pin>'))
    return
  }
  const [kode, pairRaw, pin] = args
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const s = senderInfo(ctx)
  const target = downlineOf(db, s.agenId, kode)
  if (!target) {
    await client.message.send(jid, pusatReply(NOT_DOWNLINE))
    return
  }
  const pair = parsePair(pairRaw)
  if (!pair || !pair.kode) {
    await client.message.send(jid, pusatReply('Gunakan format: MP.<kodeRS>.<produk>=<markup>.<pin>'))
    return
  }
  if (!icsDb?.getBotKatalog?.(pair.kode)) {
    await client.message.send(jid, pusatReply('Produk tidak ditemukan'))
    return
  }
  const markup = parseNumber(pair.value)
  if (!Number.isInteger(markup) || markup < 0) {
    await client.message.send(jid, pusatReply('Markup harus bilangan bulat >= 0'))
    return
  }
  db.setAgenMarkup(target.id, pair.kode, markup)
  await client.message.send(
    jid,
    pusatReply(
      markup > 0
        ? `Markup produk ${pair.kode} untuk ${target.kode} diubah menjadi ${formatRupiah(markup)}.`
        : `Markup produk ${pair.kode} untuk ${target.kode} dihapus.`
    )
  )
}

async function cmdMp2(ctx) {
  const { client, event, db, icsDb, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: MP2.<produk>=<markup>.<pin>'))
    return
  }
  const [pairRaw, pin] = args
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const pair = parsePair(pairRaw)
  if (!pair || !pair.kode) {
    await client.message.send(jid, pusatReply('Gunakan format: MP2.<produk>=<markup>.<pin>'))
    return
  }
  if (!icsDb?.getBotKatalog?.(pair.kode)) {
    await client.message.send(jid, pusatReply('Produk tidak ditemukan'))
    return
  }
  const markup = parseNumber(pair.value)
  if (!Number.isInteger(markup) || markup < 0) {
    await client.message.send(jid, pusatReply('Markup harus bilangan bulat >= 0'))
    return
  }
  const s = senderInfo(ctx)
  db.setJaringanMarkup(s.agenId, pair.kode, markup)
  await client.message.send(
    jid,
    pusatReply(
      markup > 0
        ? `Markup produk ${pair.kode} untuk semua downline diubah menjadi ${formatRupiah(markup)}.`
        : `Markup produk ${pair.kode} untuk semua downline dihapus.`
    )
  )
}

async function cmdDelMp(ctx) {
  const { client, event, db, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 3) {
    await client.message.send(jid, pusatReply('Gunakan format: DELMP.<kodeRS>.<produk>.<pin>'))
    return
  }
  const [kode, produk, pin] = args
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const s = senderInfo(ctx)
  const target = downlineOf(db, s.agenId, kode)
  if (!target) {
    await client.message.send(jid, pusatReply(NOT_DOWNLINE))
    return
  }
  const n = db.clearAgenMarkup(target.id, produk)
  await client.message.send(
    jid,
    pusatReply(n ? `Markup produk ${produk} untuk ${target.kode} dihapus.` : 'MP tidak ditemukan')
  )
}

async function cmdDelMp2(ctx) {
  const { client, event, db, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: DELMP2.<kodeRS>.<pin>'))
    return
  }
  const [kode, pin] = args
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const s = senderInfo(ctx)
  const target = downlineOf(db, s.agenId, kode)
  if (!target) {
    await client.message.send(jid, pusatReply(NOT_DOWNLINE))
    return
  }
  db.updateAgen(target.id, { markup: 0 })
  await client.message.send(jid, pusatReply(`Markup umum ${target.kode} dihapus.`))
}

async function cmdDelMp3(ctx) {
  const { client, event, db, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: DELMP3.<produk>.<pin>'))
    return
  }
  const [produk, pin] = args
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const s = senderInfo(ctx)
  const n = db.clearJaringanMarkup(s.agenId, produk)
  await client.message.send(
    jid,
    pusatReply(n ? `Markup produk ${produk} untuk semua downline dihapus.` : 'MP2 tidak ditemukan')
  )
}

// ================= A / NA / HAPUS / RPIN =================
function statusHandler(action) {
  return async function handler(ctx) {
    const { client, event, db, pusatReply, args } = ctx
    const jid = event.key.remoteJid
    if (args.length < 2) {
      await client.message.send(jid, pusatReply(`Gunakan format: ${action}.<kodeRS>.<pin>`))
      return
    }
    const [kode, pin] = args
    if (!verifySenderPin(ctx, pin)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
    const s = senderInfo(ctx)
    const target = downlineOf(db, s.agenId, kode)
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
    const active = action === 'A'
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

async function cmdRpin(ctx) {
  const { client, event, db, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: RPIN.<kodeRS>.<pin>'))
    return
  }
  const [kode, pin] = args
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const s = senderInfo(ctx)
  const target = downlineOf(db, s.agenId, kode)
  if (!target) {
    await client.message.send(jid, pusatReply(NOT_DOWNLINE))
    return
  }
  db.updateAgen(target.id, { pin_hash: hashPin(WELCOME_PIN) })
  await client.message.send(jid, pusatReply(`PIN ${target.kode} direset menjadi ${WELCOME_PIN}.`))
  try {
    await client.message.send(
      toJid(target.nohp),
      `PIN akun ${target.kode} Anda telah direset menjadi ${WELCOME_PIN}. Segera ganti dengan GP.${WELCOME_PIN}.<pinbaru>.`
    )
  } catch (err) {
    ctx.log?.warn?.({ err, nohp: target.nohp }, 'reset pin notice failed')
  }
}

// ================= UN / GP =================
async function cmdUn(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: UN.<nama>.<pin>'))
    return
  }
  const pin = args[args.length - 1]
  const nama = args.slice(0, -1).join('.').trim()
  if (!nama) {
    await client.message.send(jid, pusatReply('Nama tidak boleh kosong'))
    return
  }
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  if (pusatIdentity.kind === 'uplink') {
    icsDb.raw
      .prepare(`UPDATE ics_users SET nama = ?, updated_at = ? WHERE ics_user_id = ?`)
      .run(nama, new Date().toISOString(), String(pusatIdentity.user.ics_user_id))
  } else {
    db.updateAgen(pusatIdentity.agen.id, { nama })
  }
  await client.message.send(jid, pusatReply(`Nama diubah menjadi "${nama}".`))
}

async function cmdGp(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: GP.<pinlama>.<pinbaru>'))
    return
  }
  const [pinLama, pinBaru] = args
  if (!verifyPin(pinLama, senderInfo(ctx).pinHash)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  if (!/^\d{4,}$/.test(pinBaru || '')) {
    await client.message.send(jid, pusatReply('PIN baru minimal 4 digit angka'))
    return
  }
  if (pusatIdentity.kind === 'uplink') {
    icsDb.raw
      .prepare(`UPDATE ics_users SET pin_hash = ?, updated_at = ? WHERE ics_user_id = ?`)
      .run(hashPin(pinBaru), new Date().toISOString(), String(pusatIdentity.user.ics_user_id))
  } else {
    db.updateAgen(pusatIdentity.agen.id, { pin_hash: hashPin(pinBaru) })
  }
  await client.message.send(jid, pusatReply('PIN berhasil diganti.'))
}

// ================= TRANSFER =================
async function transferHandler(ctx, withKet) {
  const { client, event, db, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (pusatIdentity.kind === 'uplink') {
    await client.message.send(jid, pusatReply('Uplink tidak memiliki saldo bot, transfer saldo tidak tersedia.'))
    return
  }
  const need = withKet ? 4 : 3
  const fmt = withKet
    ? 'TRANS.<kodeRS>.<jmlh>.<keterangan>.<pin>'
    : 'ADD.<kodeRS>.<jmlh>.<pin>'
  if (args.length < need) {
    await client.message.send(jid, pusatReply(`Gunakan format: ${fmt}`))
    return
  }
  const pin = args[args.length - 1]
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const [kode, jmlhRaw, ket = ''] = args
  const mitra = pusatIdentity.agen
  const target = downlineOf(db, mitra.id, kode)
  if (!target) {
    await client.message.send(jid, pusatReply(NOT_DOWNLINE))
    return
  }
  const nominal = parseNumber(jmlhRaw)
  if (!Number.isInteger(nominal) || nominal <= 0) {
    await client.message.send(jid, pusatReply('Nominal harus bilangan bulat > 0'))
    return
  }
  const r = db.transferSaldo({
    pengirimId: mitra.id,
    penerimaId: target.id,
    nominal,
    keterangan: withKet ? ket : '',
  })
  if (!r.ok) {
    await client.message.send(jid, pusatReply(r.error || 'Transfer gagal'))
    return
  }
  await client.message.send(
    jid,
    pusatReply(
      `Transfer ${formatRupiah(nominal)} ke ${target.kode} berhasil. Saldo Anda: ${formatRupiah(r.saldoPengirim)}.`
    )
  )
  try {
    await client.message.send(
      toJid(target.nohp),
      `Saldo Anda bertambah ${formatRupiah(nominal)} dari ${mitra.kode}${withKet && ket ? ` (${ket})` : ''}. Saldo sekarang: ${formatRupiah(r.saldoPenerima)}.`
    )
  } catch {}
}

async function cmdBatalTrans(ctx) {
  const { client, event, db, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (pusatIdentity.kind === 'uplink') {
    await client.message.send(jid, pusatReply('Uplink tidak memiliki saldo bot, transfer saldo tidak tersedia.'))
    return
  }
  if (args.length < 3) {
    await client.message.send(jid, pusatReply('Gunakan format: BATALTRANS.<kodeRS>.<jmlh>.<pin>'))
    return
  }
  const [kode, jmlhRaw, pin] = args
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const mitra = pusatIdentity.agen
  const target = downlineOf(db, mitra.id, kode)
  if (!target) {
    await client.message.send(jid, pusatReply(NOT_DOWNLINE))
    return
  }
  const nominal = parseNumber(jmlhRaw)
  if (!Number.isInteger(nominal) || nominal <= 0) {
    await client.message.send(jid, pusatReply('Nominal harus bilangan bulat > 0'))
    return
  }
  const r = db.cancelTransfer({ pengirimId: mitra.id, penerimaId: target.id, nominal })
  if (!r.ok) {
    await client.message.send(jid, pusatReply(r.error || 'Pembatalan transfer gagal'))
    return
  }
  await client.message.send(
    jid,
    pusatReply(
      `Transfer ${formatRupiah(nominal)} ke ${target.kode} dibatalkan. Saldo Anda: ${formatRupiah(r.saldoPengirim)}.`
    )
  )
}

// ================= TOPUP (owner pusat, tanpa PIN) =================
async function cmdTopup(ctx) {
  const { client, event, db, pusatReply, args, isSuper } = ctx
  const jid = event.key.remoteJid
  if (!isSuper) {
    await client.message.send(jid, pusatReply(OWNER_ONLY))
    return
  }
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: TOPUP.<kodeRS>.<jmlh>'))
    return
  }
  const [kode, jmlhRaw] = args
  const target = db.findAgenByKode(String(kode).toUpperCase())
  if (!target) {
    await client.message.send(jid, pusatReply('Agen tidak ditemukan dalam sesi ini'))
    return
  }
  const nominal = parseNumber(jmlhRaw)
  if (!Number.isInteger(nominal) || nominal <= 0) {
    await client.message.send(jid, pusatReply('Nominal harus bilangan bulat > 0'))
    return
  }
  const r = db.manualSaldo({ targetId: target.id, nominal, arah: 'tambah', adminKode: 'OWNER' })
  if (!r.ok) {
    await client.message.send(jid, pusatReply(r.error || 'Gagal mengubah saldo'))
    return
  }
  await client.message.send(
    jid,
    pusatReply(
      `Saldo ${target.nama} (${target.kode}) ditambah ${formatRupiah(nominal)}. Saldo sekarang: ${formatRupiah(r.saldoAkhir)}.`
    )
  )
  try {
    await client.message.send(
      toJid(target.nohp),
      `Saldo Anda telah ditambah ${formatRupiah(nominal)} oleh Admin. Saldo sekarang: ${formatRupiah(r.saldoAkhir)}.`
    )
  } catch {}
}

// ================= TUKAR =================
async function cmdTukar(ctx) {
  const { client, event, db, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (pusatIdentity.kind === 'uplink') {
    const uid = pusatIdentity.user.ics_user_id
    let nominal
    if (!args.length) {
      nominal = profitAvailable(db, uid)
      if (nominal <= 0) {
        await client.message.send(jid, pusatReply('Komisi Anda 0'))
        return
      }
    } else {
      if (args.length < 2) {
        await client.message.send(jid, pusatReply('Gunakan format: TUKAR.<jmlh>.<pin>'))
        return
      }
      if (!verifyPin(args[args.length - 1], pusatIdentity.user?.pin_hash)) {
        await client.message.send(jid, pusatReply(PIN_SALAH))
        return
      }
      nominal = parseNumber(args[0])
      if (!Number.isInteger(nominal) || nominal <= 0) {
        await client.message.send(jid, pusatReply('Nominal harus bilangan bulat > 0'))
        return
      }
    }
    const token = pusatIdentity.user?.token_ref ? decryptToken(pusatIdentity.user.token_ref) : ''
    if (!token) {
      await client.message.send(jid, pusatReply('Sesi akun tidak ditemukan. Hubungkan ulang akun lewat tautan SSO.'))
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
          `Saldo masuk: ${formatRupiah(r.net)}`
      )
    )
    return
  }
  const fresh = db.findAgenById(pusatIdentity.agen.id) || pusatIdentity.agen
  if (fresh.komisi <= 0) {
    await client.message.send(jid, pusatReply('Komisi Anda 0'))
    return
  }
  let nominal = fresh.komisi
  if (args.length) {
    if (args.length < 2) {
      await client.message.send(jid, pusatReply('Gunakan format: TUKAR.<jmlh>.<pin>'))
      return
    }
    if (!verifyPin(args[args.length - 1], fresh.pin_hash)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
    nominal = parseNumber(args[0])
    if (!Number.isInteger(nominal) || nominal <= 0) {
      await client.message.send(jid, pusatReply('Nominal harus bilangan bulat > 0'))
      return
    }
    if (nominal > fresh.komisi) {
      await client.message.send(jid, pusatReply(`Komisi Anda hanya ${formatRupiah(fresh.komisi)}`))
      return
    }
  }
  let newSaldo = 0
  db.tx(() => {
    const cur = db.findAgenById(fresh.id)
    if (!cur || cur.komisi < nominal) return
    newSaldo = cur.saldo + nominal
    db.setSaldoKomisi(cur.id, newSaldo, cur.komisi - nominal)
    db.addMutasi(cur.id, 'komisi_tukar', nominal, newSaldo, 'TUKAR komisi')
  })
  if (!newSaldo) {
    await client.message.send(jid, pusatReply('Komisi Anda tidak cukup'))
    return
  }
  await client.message.send(
    jid,
    pusatReply(`Sejumlah ${formatRupiah(nominal)} telah ditambahkan ke saldo Anda.`)
  )
}

// ================= LAP =================
async function cmdLap(ctx) {
  const { client, event, db, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  ensureBotSchema(db)
  let range
  let header = ''
  if (args[0]) {
    const tgl = parseTanggalWib(args[0])
    if (tgl.error) {
      await client.message.send(jid, pusatReply(INVALID_TGL))
      return
    }
    range = tgl
    header = tgl.header
  } else {
    range = lastHoursRange(6)
  }

  let uid
  let networkIds = null
  if (pusatIdentity.kind === 'uplink') {
    uid = pusatIdentity.user.ics_user_id
  } else {
    const mitra = pusatIdentity.agen
    uid = findUplinkIdByAgen(db, mitra.id)
    if (!uid) {
      await client.message.send(jid, pusatReply(`Tidak ada transaksi (${range.label})`))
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
        ORDER BY q.id ASC LIMIT 500`
    )
    .all(uid, ...(networkIds || []), range.from, range.to)
  if (!rows.length) {
    await client.message.send(jid, pusatReply(`Tidak ada transaksi (${range.label})`))
    return
  }
  const lines = rows.map((q) => {
    const w = wib(q.created_at)
    const status = q.status === 'settled' ? 'Sukses' : 'Gagal'
    return `${q.produk_kode}.${displayNohp(q.tujuan)} Rp${formatRupiah(q.harga_akhir)} @${w.tanggal} ${w.jamDetik} =${status}`
  })
  for (let i = 0; i < lines.length; i += 100) {
    const parts = []
    if (i === 0 && header) parts.push(header)
    parts.push(lines.slice(i, i + 100).join('\n'))
    await client.message.send(jid, pusatReply(parts.join('\n')))
  }
}

// ================= REK =================
async function cmdRek(ctx, onlyManual) {
  const { client, event, db, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  ensureBotSchema(db)
  let range = {}
  if (args[0]) {
    const tgl = parseTanggalWib(args[0])
    if (tgl.error) {
      await client.message.send(jid, pusatReply(INVALID_TGL))
      return
    }
    range = { from: tgl.from, to: tgl.to }
  }

  if (pusatIdentity.kind === 'uplink') {
    const uid = pusatIdentity.user.ics_user_id
    const root = getUplinkRoot(db, uid)
    const ids = root ? [root.id, ...db.descendants(root.id)] : []
    const ph = ids.map(() => '?').join(',')
    const entries = []
    if (ids.length) {
      const tFrom = range.from ? 'AND tr.created_at >= ?' : ''
      const tTo = range.to ? 'AND tr.created_at < ?' : ''
      const tParams = [range.from, range.to].filter(Boolean)
      const trs = db.raw
        .prepare(
          `SELECT tr.*, p.kode AS penerima_kode FROM agen_transfer tr
             JOIN agen p ON p.id = tr.penerima_id
            WHERE tr.pengirim_id IN (${ph}) AND tr.status = 'aktif' ${tFrom} ${tTo}`
        )
        .all(...ids, ...tParams)
      for (const tr of trs) {
        entries.push({
          ts: new Date(tr.created_at).getTime(),
          line: `${wib(tr.created_at).tanggal} ${wib(tr.created_at).jam.replace(':', '.')} Transfer ke ${tr.penerima_kode} -${formatRupiah(tr.nominal)}${tr.keterangan ? ` ${tr.keterangan}` : ''}`,
        })
      }
    }
    const dFrom = range.from ? 'AND s.handled_at >= ?' : ''
    const dTo = range.to ? 'AND s.handled_at < ?' : ''
    const deps = db.raw
      .prepare(
        `SELECT s.*, a.kode AS agen_kode FROM deposit_seen s
           LEFT JOIN agen a ON a.id = s.agen_id
          WHERE s.ics_user_id = ? AND s.status = 'success'
          ${dFrom} ${dTo} ORDER BY s.handled_at DESC LIMIT 500`
      )
      .all(String(uid), ...[range.from, range.to].filter(Boolean))
    for (const dep of deps) {
      entries.push({
        ts: new Date(dep.handled_at).getTime(),
        line: `${wib(dep.handled_at).tanggal} ${wib(dep.handled_at).jam.replace(':', '.')} +${formatRupiah(dep.amount)} Deposit ${dep.refid} (${dep.agen_kode || 'UP'})`,
      })
    }
    if (!onlyManual) {
      const oFrom = range.from ? 'AND q.created_at >= ?' : ''
      const oTo = range.to ? 'AND q.created_at < ?' : ''
      const orders = db.raw
        .prepare(
          `SELECT q.*, a.kode AS agen_kode FROM order_queue q
             LEFT JOIN agen a ON a.id = q.agen_id
            WHERE q.ics_user_id = ? AND q.status IN ('settled','failed')
            ${oFrom} ${oTo} ORDER BY q.created_at DESC LIMIT 500`
        )
        .all(String(uid), ...[range.from, range.to].filter(Boolean))
      for (const q of orders) {
        const sign = q.status === 'settled' ? '-' : '+'
        entries.push({
          ts: new Date(q.created_at).getTime(),
          line: `${wib(q.created_at).tanggal} ${wib(q.created_at).jam.replace(':', '.')} ${sign}${formatRupiah(q.harga_akhir)} ${q.status === 'settled' ? 'Beli' : 'Refund'} ${q.produk_kode} ${displayNohp(q.tujuan)} (${q.agen_kode || 'UP'})`,
        })
      }
    }
    if (!entries.length) {
      await client.message.send(jid, pusatReply('Belum ada mutasi'))
      return
    }
    entries.sort((a, b) => a.ts - b.ts)
    const lines = entries.map((e) => e.line)
    for (let i = 0; i < lines.length; i += 100) {
      await client.message.send(jid, pusatReply(lines.slice(i, i + 100).join('\n')))
    }
    return
  }

  const mitra = pusatIdentity.agen
  const rows = db.listMutasi({
    agenId: mitra.id,
    from: range.from,
    to: range.to,
    types: onlyManual ? REK2_TYPES : null,
    limit: 1000,
  })
  if (!rows.length) {
    await client.message.send(jid, pusatReply('Belum ada mutasi'))
    return
  }
  const lines = rows.reverse().map(mutasiLine)
  lines.push(`Saldo akhir ${formatRupiah(mitra.saldo)}`)
  for (let i = 0; i < lines.length; i += 100) {
    await client.message.send(jid, pusatReply(lines.slice(i, i + 100).join('\n')))
  }
}

// ================= CEK =================
async function cmdCek(ctx) {
  const { client, event, db, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  ensureBotSchema(db)
  const target = normalizeNohp(args[0])
  if (!target) {
    await client.message.send(jid, pusatReply('Gunakan format: CEK.<nomor>'))
    return
  }
  let row
  if (pusatIdentity.kind === 'uplink') {
    row = db.raw
      .prepare(
        `SELECT * FROM order_queue
          WHERE ics_user_id = ? AND agen_id IS NULL AND tujuan = ?
          ORDER BY id DESC LIMIT 1`
      )
      .get(String(pusatIdentity.user.ics_user_id), target)
  } else {
    row = db.raw
      .prepare(`SELECT * FROM order_queue WHERE agen_id = ? AND tujuan = ? ORDER BY id DESC LIMIT 1`)
      .get(pusatIdentity.agen.id, target)
  }
  if (!row) {
    await client.message.send(jid, pusatReply('Transaksi tidak ditemukan'))
    return
  }
  const st = row.status === 'settled' ? 'Sukses' : row.status === 'failed' ? 'Gagal' : 'Pending'
  const sn = st === 'Sukses' ? row.sn || '' : ''
  const kode = pusatIdentity.kind === 'uplink' ? uplinkKode(ctx) : pusatIdentity.agen.kode
  const w = wib(row.created_at)
  await client.message.send(
    jid,
    pusatReply(`@${w.tanggalPendek}\n${kode} ${row.produk_kode}.${displayNohp(row.tujuan)} ${w.jam} ${st} SN: ${sn}`)
  )
}

// ================= MARKUP CHECK =================
async function cmdCekmarkup(ctx) {
  const { client, event, db, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: CEKMARKUP.<kodeRS>.<pin>'))
    return
  }
  const [kode, pin] = args
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const s = senderInfo(ctx)
  const target = downlineOf(db, s.agenId, kode)
  if (!target) {
    await client.message.send(jid, pusatReply(NOT_DOWNLINE))
    return
  }
  await client.message.send(
    jid,
    pusatReply(
      `Markup Downline\n` +
        `Nama: ${target.nama}\n` +
        `Kode: ${target.kode}\n` +
        `Markup Umum: ${formatRupiah(target.markup)}\n` +
        `Saldo: ${formatRupiah(target.saldo)}\n` +
        `Catatan: markup umum belum tentu dipakai jika produk punya MP atau MP2.`
    )
  )
}

async function cmdCmp(ctx) {
  const { client, event, db, icsDb, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  const s = senderInfo(ctx)
  const noData = `Tidak ada data. Saldo ${formatRupiah(s.saldo)}.`
  if (args.length < 2) {
    await client.message.send(
      jid,
      pusatReply('Gunakan format: CMP.<kodeRS>.<produk>.<pin> atau CMP.<kodeRS>.<pin>')
    )
    return
  }
  if (args.length < 3) {
    const [kode, pin] = args
    if (!verifySenderPin(ctx, pin)) {
      await client.message.send(jid, pusatReply(PIN_SALAH))
      return
    }
    const target = downlineOf(db, s.agenId, kode)
    if (!target) {
      await client.message.send(jid, pusatReply(NOT_DOWNLINE))
      return
    }
    const rows = db.listAgenMarkup(target.id)
    if (!rows.length) {
      await client.message.send(jid, pusatReply(noData))
      return
    }
    const lines = ['Semua Markup', `${target.kode} ${target.nama}`]
    for (const r of rows) lines.push(`${r.kode}: ${formatRupiah(r.markup)}`)
    await client.message.send(jid, pusatReply(lines.join('\n')))
    return
  }
  const [kode, produkRaw, pin] = args
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const target = downlineOf(db, s.agenId, kode)
  if (!target) {
    await client.message.send(jid, pusatReply(NOT_DOWNLINE))
    return
  }
  const produk = String(produkRaw).toUpperCase()
  if (!icsDb?.getBotKatalog?.(produk)) {
    await client.message.send(jid, pusatReply('Produk tidak ditemukan'))
    return
  }
  const maps = db.markupMaps([s.agenId, target.id], produk)
  const hasMp = maps.mp.has(target.id)
  const hasMp2 = maps.mp2.has(s.agenId)
  const markup = db.edgeMarkupFor({ id: s.agenId }, target, maps)
  const sumber = hasMp ? 'MP' : hasMp2 ? 'MP2' : 'Markup Umum'
  const up = hargaAgen(db, icsDb, s.agenId, produk)
  const down = hargaAgen(db, icsDb, target.id, produk)
  await client.message.send(
    jid,
    pusatReply(
      `Markup Produk\n` +
        `Nama: ${target.nama}\n` +
        `Kode: ${target.kode}\n` +
        `Produk: ${produk}\n` +
        `Markup: ${formatRupiah(markup)}\n` +
        `Sumber: ${sumber}\n` +
        `Harga Upline: ${formatRupiah(up)}\n` +
        `Harga Downline: ${formatRupiah(down)}`
    )
  )
}

// ================= AWA / HWA / LIST =================
async function cmdAwa(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: AWA.<nomor>.<pin>'))
    return
  }
  const [nohpRaw, pin] = args
  const nohp = normalizeNohp(nohpRaw)
  if (!nohp) {
    await client.message.send(jid, pusatReply('Nomor tidak valid'))
    return
  }
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const isUplink = pusatIdentity.kind === 'uplink'
  const utama = normalizeNohp(isUplink ? pusatIdentity.user.wa_nohp : pusatIdentity.agen.nohp)
  if (utama === nohp) {
    await client.message.send(jid, pusatReply('Nomor utama tidak bisa diubah dari bot'))
    return
  }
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
}

async function cmdHwa(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: HWA.<nomor>.<pin>'))
    return
  }
  const [nohpRaw, pin] = args
  const nohp = normalizeNohp(nohpRaw)
  if (!nohp) {
    await client.message.send(jid, pusatReply('Nomor tidak valid'))
    return
  }
  if (!verifySenderPin(ctx, pin)) {
    await client.message.send(jid, pusatReply(PIN_SALAH))
    return
  }
  const isUplink = pusatIdentity.kind === 'uplink'
  const utama = normalizeNohp(isUplink ? pusatIdentity.user.wa_nohp : pusatIdentity.agen.nohp)
  if (utama === nohp) {
    await client.message.send(jid, pusatReply('Nomor utama tidak bisa diubah dari bot'))
    return
  }
  if (isUplink) {
    const r = icsDb.raw
      .prepare(`DELETE FROM ics_user_nomor WHERE ics_user_id = ? AND nohp = ?`)
      .run(pusatIdentity.user.ics_user_id, nohp)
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

async function cmdList(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply } = ctx
  const jid = event.key.remoteJid
  const isUplink = pusatIdentity.kind === 'uplink'
  const utama = isUplink ? pusatIdentity.user.wa_nohp : pusatIdentity.agen.nohp
  const kode = isUplink ? uplinkKode(ctx) : pusatIdentity.agen.kode
  const nama = isUplink ? pusatIdentity.user.nama : pusatIdentity.agen.nama
  const paralel = isUplink ? icsDb.nomorOf(pusatIdentity.user.ics_user_id) : db.nomorOf(pusatIdentity.agen.id)
  const all = [utama, ...paralel].filter(Boolean).map(displayNohp)
  await client.message.send(jid, pusatReply(`LIST ${kode}-${nama}:\n${all.join('\n')}`))
}

// ================= K =================
async function cmdK(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args, owners } = ctx
  const jid = event.key.remoteJid
  const pesan = String(args[0] ?? '')
  if (!pesan.trim()) {
    await client.message.send(jid, pusatReply('Gunakan format: K.<pesan>'))
    return
  }
  const isUplink = pusatIdentity.kind === 'uplink'
  const kode = isUplink ? uplinkKode(ctx) : pusatIdentity.agen.kode
  const nama = isUplink ? pusatIdentity.user.nama : pusatIdentity.agen.nama
  const nohp = isUplink ? pusatIdentity.user.wa_nohp : pusatIdentity.agen.nohp
  const list = owners?.length ? owners : []
  if (!list.length) {
    await client.message.send(jid, pusatReply('Owner belum diatur'))
    return
  }
  const body =
    `*Pesan Mitra*\n` +
    `Kode: ${kode}\n` +
    `Nama: ${nama}\n` +
    `Nomor: ${displayNohp(nohp)}\n` +
    `Pesan: "${pesan}"`
  for (const o of list) {
    try {
      await client.message.send(toJid(o), body)
    } catch (err) {
      ctx.log?.warn?.({ err, owner: o }, 'k forward failed')
    }
  }
  await client.message.send(
    jid,
    pusatReply(
      `Pesan Anda telah kami teruskan ke owner.\n\nID: ${kode}\nPesan: "${pesan}"\n\nMohon tunggu tanggapan dari owner.`
    )
  )
}

// ================= BELI =================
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
    pusatIdentity.kind === 'uplink'
      ? pusatIdentity.user
      : icsDb.findByIcsUserId(findUplinkIdByAgen(db, pusatIdentity.agen.id))
  const token = uplink?.token_ref ? decryptToken(uplink.token_ref) : ''
  if (!token) {
    await client.message.send(jid, pusatReply('Hubungi owner'))
    return
  }
  const buyer =
    pusatIdentity.kind === 'uplink' ? { kind: 'uplink' } : { kind: 'downline', agen: pusatIdentity.agen }
  const r = await placeBotOrder({ db, icsDb, buyer, uplink, kode, tujuan, token })
  if (!r.ok) {
    await client.message.send(jid, pusatReply(r.reply || 'Transaksi gagal diproses'))
    return
  }
  const q = r.refid ? getQueue(db, r.refid) : null
  const at = new Date()
  const prod = icsDb?.getBotKatalog?.(kode)
  const harga = q ? (buyer.kind === 'downline' ? q.harga_akhir : q.modal_bot) : 0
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
  const text = formatOrderStatus({ kode, tujuan: tujuanDisp, status: 'proses', idTrx: r.refid, harga, saldo, at })
  await client.message.send(jid, pusatReply(text))
}

async function cmdBeli(ctx) {
  const { client, event, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (args.length < 2) {
    await client.message.send(jid, pusatReply('Gunakan format: <produk>.<nomor>.<pin>'))
    return
  }
  await submitBotOrder(ctx, args[0], args[1])
}

export async function tryPusatDirectOrder(ctx) {
  const { rawText, icsDb } = ctx
  if (!rawText || !icsDb?.getBotKatalog) return false
  const lookup = (code) => icsDb.getBotKatalog(code) ?? null
  const batch = parseOrderBatch(rawText, lookup)
  if (!batch || !batch.items.length || !batch.anyMatchedDb) return false
  for (const it of batch.items) await submitBotOrder(ctx, it.kode, it.tujuan)
  return true
}

// ================= DEPOSIT PUSAT =================
const DEPRECATED_METHODS = new Set(['qris', 'qrisv2'])
function filterDepositMethods(methods) {
  return methods.filter(
    (m) => !DEPRECATED_METHODS.has(String(m.code ?? '').toLowerCase()) && String(m.type ?? '').toUpperCase() !== 'QRIS'
  )
}

function ownerKeyOf(uplink, agenId) {
  return agenId ? `agen:${agenId}` : `user:${uplink?.ics_user_id ?? ''}`
}

function ticketStatusText(db, row) {
  const seen = db.raw.prepare(`SELECT * FROM deposit_seen WHERE refid = ?`).get(row.refid)
  const created = wib(row.created_at)
  const done = seen?.handled_at ? wib(seen.handled_at) : null
  const base = Number(row.base_amount) || 0
  const total = Number(row.transfer_amount) || 0
  const unik = Math.max(0, total - base)
  const rek = [row.bank_name || row.method || 'BANK', row.account_no].filter(Boolean).join(' ')
  return (
    `Tiket ${row.refid}\n` +
    `Status: ${row.status}\n` +
    `Nominal: ${formatRupiah(base)} + kode ${unik} = ${formatRupiah(total)}\n` +
    `Rekening: ${rek}\n` +
    `Dibuat: ${created.tanggal} ${created.jamDetik} WIB` +
    (done ? `\nSelesai: ${done.tanggal} ${done.jamDetik} WIB` : '')
  )
}

function buatText(d) {
  const created = wib(d.created_at || new Date())
  const total = Number(d.amount ?? d.transfer_amount) || 0
  const bank = String(d.bank_name || d.bank_code || d.method || 'BANK').toUpperCase()
  const no = String(d.account_no || '')
  const an = String(d.account_name || '')
  const exp = d.expires_at ? wib(d.expires_at) : null
  const lines = [
    `Tiket dibuat pada Tanggal ${created.tanggal} ${created.jamDetik} WIB`,
    `Silahkan Transfer Rp. ${formatRupiah(total)}`,
    `${bank} ${no}`.trim(),
    an ? `A.N ${an}` : '',
    '',
    'Saldo bertambah otomatis setelah pembayaran terkonfirmasi.',
  ]
  if (exp) lines.push(`Berlaku s/d ${exp.tanggal} ${exp.jamDetik} WIB`)
  return lines.filter((l, i) => l || i === 4).join('\n')
}

async function cmdTiket(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  const isUplink = pusatIdentity.kind === 'uplink'
  const uplink = isUplink
    ? pusatIdentity.user
    : icsDb.findByIcsUserId(findUplinkIdByAgen(db, pusatIdentity.agen.id))
  if (!uplink) {
    await client.message.send(jid, pusatReply('Hubungi owner'))
    return
  }
  const agenId = isUplink ? 0 : pusatIdentity.agen.id
  const uid = String(uplink.ics_user_id)
  ensureBotSchema(db)

  // TIKET.<id>: argumen pertama mengandung huruf = refid pusat.
  if (args.length && /[A-Za-z]/.test(String(args[0]))) {
    const refid = String(args[0]).trim().toUpperCase()
    const row = db.raw
      .prepare(`SELECT * FROM deposit_ticket WHERE UPPER(refid) = ? AND ics_user_id = ? AND agen_id = ?`)
      .get(refid, uid, agenId)
    if (!row) {
      await client.message.send(jid, pusatReply('Tiket tidak ditemukan'))
      return
    }
    await client.message.send(jid, pusatReply(ticketStatusText(db, row)))
    return
  }

  const token = uplink?.token_ref ? decryptToken(uplink.token_ref) : ''
  if (!token) {
    await client.message.send(jid, pusatReply('Hubungi owner'))
    return
  }
  const pendingOf = () => listPendingOf(db, uid, agenId)

  if (!args.length) {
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
      const pending = pendingOf()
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
      body.push('Buat tiket: TIKET.<jmlh>.<bank>')
      await client.message.send(jid, pusatReply(body.join('\n')))
    } catch (err) {
      await client.message.send(jid, pusatReply(`Gagal ambil metode deposit: ${err.message}`))
    }
    return
  }

  const amount = parseNumber(args[0])
  const method = String(args[1] ?? '').toLowerCase().trim()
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
    await client.message.send(jid, pusatReply('Gunakan format: TIKET.<jmlh>.<bank>'))
    return
  }
  if (DEPRECATED_METHODS.has(method)) {
    await client.message.send(jid, pusatReply('Metode QRIS sudah tidak tersedia. Ketik TIKET untuk daftar metode.'))
    return
  }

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

  await withDepositLock(ownerKeyOf(uplink, agenId), async () => {
    const pending = pendingOf()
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
      const fresh =
        db.raw.prepare(`SELECT * FROM deposit_ticket WHERE refid = ?`).get(String(d.refid)) ?? {
          ...d,
          created_at: new Date().toISOString(),
        }
      await client.message.send(jid, pusatReply(buatText(fresh)))
    } catch (err) {
      await client.message.send(jid, pusatReply(`Gagal buat tiket deposit: ${err.message}`))
    }
  })
}

async function cmdBatalTiket(ctx) {
  const { client, event, db, icsDb, pusatIdentity, pusatReply, args } = ctx
  const jid = event.key.remoteJid
  if (String(args[0] ?? '').toLowerCase() !== 'tiket') {
    await client.message.send(jid, pusatReply('Gunakan format: BATAL.TIKET atau BATAL.TIKET.<id>'))
    return
  }
  const isUplink = pusatIdentity.kind === 'uplink'
  const uplink = isUplink
    ? pusatIdentity.user
    : icsDb.findByIcsUserId(findUplinkIdByAgen(db, pusatIdentity.agen.id))
  if (!uplink) {
    await client.message.send(jid, pusatReply('Hubungi owner'))
    return
  }
  const agenId = isUplink ? 0 : pusatIdentity.agen.id
  const uid = String(uplink.ics_user_id)
  ensureBotSchema(db)
  const arg = String(args[1] ?? '').trim().toUpperCase()

  const pending = listPendingOf(db, uid, agenId)
  if (!pending.length) {
    await client.message.send(jid, pusatReply('Tidak ada deposit menunggu pembayaran.'))
    return
  }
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
        pusatReply(`Pilih tiket yang dibatalkan:\n${list}\n\nKetik: BATAL.TIKET.<refid>`)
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

  const token = uplink?.token_ref ? decryptToken(uplink.token_ref) : ''
  if (!token) {
    await client.message.send(jid, pusatReply('Hubungi owner'))
    return
  }
  await withDepositLock(ownerKeyOf(uplink, agenId), async () => {
    const mine = db.raw
      .prepare(
        `SELECT * FROM deposit_ticket WHERE refid = ? AND ics_user_id = ? AND agen_id = ? AND status = 'pending'`
      )
      .get(refid, uid, agenId)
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

// ================= dispatch =================
const menu = (key) => (ctx) => cmdMenu(ctx, key)

const HANDLERS = {
  format: menu('format'),
  format1: menu('format'),
  format2: menu('format2'),
  format3: menu('format3'),
  format4: menu('format4'),
  format5: menu('format5'),
  format6: menu('format6'),
  format7: menu('format7'),
  format8: menu('format8'),
  format9: menu('format9'),
  format10: menu('format10'),
  sal: cmdSal,
  ch: cmdCh,
  daftar: (ctx) => createDownline(ctx, false),
  reg: (ctx) => createDownline(ctx, true),
  sd: cmdSd,
  ldl: cmdLdl,
  markup: cmdMarkup,
  mp: cmdMp,
  mp2: cmdMp2,
  delmp: cmdDelMp,
  delmp2: cmdDelMp2,
  delmp3: cmdDelMp3,
  a: statusHandler('A'),
  na: statusHandler('NA'),
  hapus: statusHandler('HAPUS'),
  rpin: cmdRpin,
  un: cmdUn,
  gp: cmdGp,
  add: (ctx) => transferHandler(ctx, false),
  trans: (ctx) => transferHandler(ctx, true),
  bataltrans: cmdBatalTrans,
  topup: cmdTopup,
  tukar: cmdTukar,
  lap: cmdLap,
  rek: (ctx) => cmdRek(ctx, false),
  rek2: (ctx) => cmdRek(ctx, true),
  cek: cmdCek,
  cekmarkup: cmdCekmarkup,
  cmp: cmdCmp,
  awa: cmdAwa,
  hwa: cmdHwa,
  list: cmdList,
  k: cmdK,
  beli: cmdBeli,
  tiket: cmdTiket,
  batal: cmdBatalTiket,
}

export function isPusatCommand(cmd) {
  return Boolean(cmd && HANDLERS[String(cmd).toLowerCase()])
}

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
