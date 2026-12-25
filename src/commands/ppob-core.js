import { register } from './registry.js'
import { verifyPin, hashPin } from '../auth.js'
import { formatRupiah, parseNumber } from '../money.js'
import { lastHoursRange, parseTanggalWib } from '../report.js'
import { displayNohp, normalizeNohp, toJid } from '../utils.js'
import { ensureFreshCatalog } from '../catalog.js'

const NOT_DOWNLINE = 'Bukan downline Anda'
const PIN_SALAH = 'PIN salah'
const ADMIN_ONLY = 'Khusus admin'
const INVALID_TGL =
  'Tanggal tidak valid. Gunakan format DD, DD-MM-YYYY, atau DD/MM/YYYY (zona WIB). Contoh: LAP.17'
const CH_PER_MSG = 100
const LAP_PER_MSG = 100
const LAP_MAX_ROWS = 500
const REK_PER_MSG = 100
const REK_MAX_ROWS = 1000
const DEPOSIT_ID_RE = /\bD\d{4}\b/i

// Mutasi untuk REK2: hanya manual, tiket deposit, transfer.
const REK2_TYPES = ['topup_manual', 'kurang_saldo_manual', 'tiket_deposit', 'transfer_keluar', 'transfer_masuk']

function pinOf(ctx) {
  return ctx.args[ctx.args.length - 1]
}

function requirePin(ctx) {
  const pin = pinOf(ctx)
  if (!verifyPin(pin, ctx.mitra?.pin_hash)) return null
  return pin
}

function requireDownline(ctx, kode) {
  const target = ctx.db.findAgenByKode(String(kode ?? '').toUpperCase())
  if (!target || target.senior_id !== ctx.mitra.id) return null
  return target
}

function parsePair(raw) {
  const s = String(raw ?? '')
  const i = s.indexOf('=')
  if (i < 0) return null
  return { kode: s.slice(0, i).trim().toUpperCase(), value: s.slice(i + 1).trim() }
}

function parseNominal(raw) {
  const n = parseNumber(raw)
  return Number.isInteger(n) && n >= 0 ? n : NaN
}

function validNominal(raw) {
  const n = parseNumber(raw)
  return Number.isInteger(n) && n > 0 ? n : NaN
}

// ---- SAL ----
register({
  name: 'sal',
  description: 'Cek saldo: SAL atau SAL.pin',
  async handler({ client, event, mitra, isAdmin, deactivated, db }) {
    const st = db.transaksiStats(mitra.id)
    const text =
      `Hai kak ${mitra.nama}\n` +
      `ID Anda ${mitra.kode}\n` +
      `Saldo anda ${formatRupiah(mitra.saldo)}\n` +
      `Saldo dalam proses ${formatRupiah(st.proses)}\n` +
      `Saldo yang Terpakai hari ini ${formatRupiah(st.hariIni)}\n` +
      `Komisi ${formatRupiah(mitra.komisi)}\n` +
      (isAdmin ? 'Ketik LAP utk lihat laporan profit' : 'Ketik TUKAR utk ambil komisi') +
      (deactivated
        ? `\n\n*Akun Anda sedang DINONAKTIFKAN.* Tidak dapat bertransaksi sampai diaktifkan kembali oleh uplink.`
        : '')
    await client.message.send(event.key.remoteJid, text)
  },
})

// ---- CH ----
function produkFlag(p) {
  if (p.aktif && p.status_supplier === 'available' && Number(p.stok ?? 0) > 0) return ''
  if (Number(p.stok ?? 0) === 0) return '  [K]'
  return '  [G]'
}

function produkLine(p) {
  return `${p.kode} = ${formatRupiah(p.hargaEfektif)} ${p.nama}${produkFlag(p)}`
}

function chunkLines(lines, perPesan) {
  const chunks = []
  for (let i = 0; i < lines.length; i += perPesan) chunks.push(lines.slice(i, i + perPesan))
  return chunks
}

register({
  name: 'ch',
  description: 'Cek harga produk/kategori: CH.<awalan produk>',
  async handler({ client, event, mitra, args, db, log, sessionId }) {
    await ensureFreshCatalog(db, { logger: log, sessionId, wait: false })
    const rawQuery = args[0]
    if (!rawQuery) {
      const cats = db.listKategori()
      const hint = cats.length ? `\nKategori: ${cats.join(', ')}` : ''
      await client.message.send(event.key.remoteJid, `Gunakan format: CH.KODE atau CH.PREFIX${hint}`)
      return
    }
    const query = String(rawQuery).toUpperCase()
    const exact = db.effectivePrice(mitra.id, query)
    if (exact && args.length < 2) {
      await client.message.send(event.key.remoteJid, produkLine(exact))
      return
    }
    const rows = db.searchEffectivePrices(mitra.id, query)
    if (!rows.length) {
      await client.message.send(event.key.remoteJid, 'Produk tidak ditemukan')
      return
    }
    const chunks = chunkLines(rows.map(produkLine), CH_PER_MSG)
    for (let i = 0; i < chunks.length; i++) {
      const head = i === 0 ? 'Harga:' : ''
      const foot = i === chunks.length - 1 ? '\n*K=kosong, G=Gangguan' : ''
      await client.message.send(event.key.remoteJid, `${head}\n${chunks[i].join('\n')}${foot}`)
    }
  },
})

// ---- DAFTAR / REG ----
async function createDownline(ctx, withMarkup) {
  const { client, event, mitra, args, db, log } = ctx
  const jid = event.key.remoteJid
  const need = withMarkup ? 5 : 4
  const fmt = withMarkup
    ? 'REG.<nama>.<alamat>.<nohp>.<markup>.<pin>'
    : 'DAFTAR.<nama>.<alamat>.<nohp>.<pin>'
  if (args.length < need) {
    await client.message.send(jid, `Gunakan format: ${fmt}`)
    return
  }
  const pin = args[args.length - 1]
  if (!verifyPin(pin, mitra.pin_hash)) {
    await client.message.send(jid, PIN_SALAH)
    return
  }
  let nama, alamat, nohpRaw, markup
  if (withMarkup) {
    ;[nama, alamat, nohpRaw, markup] = [args[0], args[1], args[2], parseNominal(args[3])]
    if (!Number.isInteger(markup) || markup < 0) {
      await client.message.send(jid, 'Markup harus bilangan bulat >= 0')
      return
    }
  } else {
    ;[nama, alamat, nohpRaw] = [args[0], args[1], args[2]]
    markup = 0
  }
  if (!nama || !String(nama).trim()) {
    await client.message.send(jid, 'Nama tidak boleh kosong')
    return
  }
  const nohpD = normalizeNohp(nohpRaw)
  if (!nohpD) {
    await client.message.send(jid, 'Nomor HP tidak valid')
    return
  }
  if (db.nomorTaken(nohpD)) {
    await client.message.send(jid, 'Nomor sudah terdaftar')
    return
  }
  let created
  try {
    created = db.createAgen({
      nama: String(nama).trim(),
      kota: String(alamat ?? '').trim(),
      nohp: nohpD,
      seniorId: mitra.id,
      markup,
      pin: '1234',
    })
  } catch {
    await client.message.send(jid, 'Gagal menyimpan, coba lagi')
    return
  }
  const isRoot = mitra.senior_id == null
  await client.message.send(
    jid,
    `Mitra baru: ${nama} (${created.kode}) ${displayNohp(nohpD)} berhasil ditambahkan sebagai ${isRoot ? 'uplink' : 'downline'} Anda.`
  )
  try {
    await client.message.send(
      toJid(nohpD),
      `Yth. Kak ${nama}, Selamat bergabung! Kode Agen anda adalah ${created.kode}, PIN: 1234, Saldo sekarang 0. Ketik FORMAT untuk mengetahui format-format transaksi.`
    )
  } catch (err) {
    log?.warn({ err, nohp: nohpD }, 'welcome downline failed')
  }
}

register({
  name: 'daftar',
  description: 'Tambah downline: DAFTAR.<nama>.<alamat>.<nohp>.<pin>',
  handler: (ctx) => createDownline(ctx, false),
})

register({
  name: 'reg',
  description: 'Tambah downline + markup: REG.<nama>.<alamat>.<nohp>.<markup>.<pin>',
  handler: (ctx) => createDownline(ctx, true),
})

// ---- SD / LDL / LDL.kodeRS ----
register({
  name: 'sd',
  description: 'Saldo downline langsung: SD.<kodeRS>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    const target = requireDownline({ mitra, db }, args[0])
    if (!target) {
      await client.message.send(jid, NOT_DOWNLINE)
      return
    }
    await client.message.send(
      jid,
      `Downline Anda ${target.nama}, ID ${target.kode}, Upline ${mitra.kode}, Saldo ${formatRupiah(target.saldo)}`
    )
  },
})

register({
  name: 'ldl',
  description: 'List downline langsung atau sub-downline: LDL atau LDL.<kodeRS>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    let dl
    if (args[0]) {
      const target = requireDownline({ mitra, db }, args[0])
      if (!target) {
        await client.message.send(jid, NOT_DOWNLINE)
        return
      }
      dl = db.downlines(target.id)
    } else {
      dl = db.downlines(mitra.id)
    }
    if (!dl.length) {
      await client.message.send(jid, 'Belum ada downline')
      return
    }
    const lines = dl.map(
      (d) => `• ${d.kode} — ${d.nama} (${d.kota}) | ${displayNohp(d.nohp)} | markup ${formatRupiah(d.markup)} | ${d.aktif ? 'aktif' : 'nonaktif'}`
    )
    await client.message.send(jid, `*Downline Anda:*\n${lines.join('\n')}`)
  },
})

// ---- MARKUP / MP / MP2 / DELMP* ----
register({
  name: 'markup',
  description: 'Ubah markup umum downline: MARKUP.<kodeRS>.<markup>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    if (args.length < 3) {
      await client.message.send(jid, 'Gunakan format: MARKUP.<kodeRS>.<markup>.<pin>')
      return
    }
    const [kode, markupRaw, pin] = args
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const target = requireDownline({ mitra, db }, kode)
    if (!target) {
      await client.message.send(jid, NOT_DOWNLINE)
      return
    }
    const markup = parseNominal(markupRaw)
    if (!Number.isInteger(markup)) {
      await client.message.send(jid, 'Markup harus bilangan bulat >= 0')
      return
    }
    db.updateAgen(target.id, { markup })
    await client.message.send(jid, `Markup ${target.kode} diubah menjadi ${formatRupiah(markup)}.`)
  },
})

register({
  name: 'mp',
  description: 'Markup produk satu downline: MP.<kodeRS>.<produk>=<markup>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    if (args.length < 3) {
      await client.message.send(jid, 'Gunakan format: MP.<kodeRS>.<produk>=<markup>.<pin>')
      return
    }
    const [kode, pairRaw, pin] = args
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const target = requireDownline({ mitra, db }, kode)
    if (!target) {
      await client.message.send(jid, NOT_DOWNLINE)
      return
    }
    const pair = parsePair(pairRaw)
    if (!pair || !pair.kode) {
      await client.message.send(jid, 'Gunakan format: MP.<kodeRS>.<produk>=<markup>.<pin>')
      return
    }
    if (!db.getKatalog(pair.kode)) {
      await client.message.send(jid, 'Produk tidak ditemukan')
      return
    }
    const markup = parseNominal(pair.value)
    if (!Number.isInteger(markup)) {
      await client.message.send(jid, 'Markup harus bilangan bulat >= 0')
      return
    }
    db.setAgenMarkup(target.id, pair.kode, markup)
    await client.message.send(
      jid,
      markup > 0
        ? `Markup produk ${pair.kode} untuk ${target.kode} diubah menjadi ${formatRupiah(markup)}.`
        : `Markup produk ${pair.kode} untuk ${target.kode} dihapus.`
    )
  },
})

register({
  name: 'mp2',
  description: 'Markup produk semua downline: MP2.<produk>=<markup>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    if (args.length < 2) {
      await client.message.send(jid, 'Gunakan format: MP2.<produk>=<markup>.<pin>')
      return
    }
    const [pairRaw, pin] = args
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const pair = parsePair(pairRaw)
    if (!pair || !pair.kode) {
      await client.message.send(jid, 'Gunakan format: MP2.<produk>=<markup>.<pin>')
      return
    }
    if (!db.getKatalog(pair.kode)) {
      await client.message.send(jid, 'Produk tidak ditemukan')
      return
    }
    const markup = parseNominal(pair.value)
    if (!Number.isInteger(markup)) {
      await client.message.send(jid, 'Markup harus bilangan bulat >= 0')
      return
    }
    db.setJaringanMarkup(mitra.id, pair.kode, markup)
    await client.message.send(
      jid,
      markup > 0
        ? `Markup produk ${pair.kode} untuk semua downline diubah menjadi ${formatRupiah(markup)}.`
        : `Markup produk ${pair.kode} untuk semua downline dihapus.`
    )
  },
})

register({
  name: 'delmp',
  description: 'Hapus MP: DELMP.<kodeRS>.<produk>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    if (args.length < 3) {
      await client.message.send(jid, 'Gunakan format: DELMP.<kodeRS>.<produk>.<pin>')
      return
    }
    const [kode, produk, pin] = args
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const target = requireDownline({ mitra, db }, kode)
    if (!target) {
      await client.message.send(jid, NOT_DOWNLINE)
      return
    }
    const n = db.clearAgenMarkup(target.id, produk)
    await client.message.send(jid, n ? `Markup produk ${produk} untuk ${target.kode} dihapus.` : 'MP tidak ditemukan')
  },
})

register({
  name: 'delmp2',
  description: 'Hapus markup umum downline: DELMP2.<kodeRS>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    if (args.length < 2) {
      await client.message.send(jid, 'Gunakan format: DELMP2.<kodeRS>.<pin>')
      return
    }
    const [kode, pin] = args
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const target = requireDownline({ mitra, db }, kode)
    if (!target) {
      await client.message.send(jid, NOT_DOWNLINE)
      return
    }
    db.updateAgen(target.id, { markup: 0 })
    await client.message.send(jid, `Markup umum ${target.kode} dihapus.`)
  },
})

register({
  name: 'delmp3',
  description: 'Hapus MP2: DELMP3.<produk>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    if (args.length < 2) {
      await client.message.send(jid, 'Gunakan format: DELMP3.<produk>.<pin>')
      return
    }
    const [produk, pin] = args
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const n = db.clearJaringanMarkup(mitra.id, produk)
    await client.message.send(jid, n ? `Markup produk ${produk} untuk semua downline dihapus.` : 'MP2 tidak ditemukan')
  },
})

// ---- A / NA / RPIN / HAPUS ----
function statusHandler(action) {
  return async function handler(ctx) {
    const { client, event, mitra, args, log, db } = ctx
    const jid = event.key.remoteJid
    const kode = args[0]
    if (!kode) {
      await client.message.send(jid, `Gunakan format: ${action}.<kodeRS>.<pin>`)
      return
    }
    if (!requirePin(ctx)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const target = requireDownline({ mitra, db }, kode)
    if (!target) {
      await client.message.send(jid, NOT_DOWNLINE)
      return
    }
    if (action === 'HAPUS') {
      if (db.countDownlines(target.id) > 0) {
        await client.message.send(jid, 'Tidak bisa dihapus: masih memiliki downline')
        return
      }
      db.deleteAgen(target.id)
      await client.message.send(jid, `${target.kode} dihapus.`)
      return
    }
    const active = action === 'A'
    db.updateAgen(target.id, { aktif: active ? 1 : 0 })
    await client.message.send(jid, `${target.kode} ${active ? 'diaktifkan' : 'dinonaktifkan'}.`)
    try {
      const state = active ? 'DIAKTIFKAN kembali' : 'DINONAKTIFKAN'
      await client.message.send(
        toJid(target.nohp),
        `Yth. ${target.nama}, Akun anda dengan Kode Agen ${target.kode} telah ${state}. ` +
          `Saldo sekarang ${formatRupiah(target.saldo)}. Ketik FORMAT untuk mengetahui format-format transaksi.`
      )
    } catch (err) {
      log?.warn({ err, nohp: target.nohp }, 'status notice failed')
    }
  }
}

register({ name: 'a', description: 'Aktifkan downline: A.<kodeRS>.<pin>', handler: statusHandler('A') })
register({ name: 'na', description: 'Nonaktifkan downline: NA.<kodeRS>.<pin>', handler: statusHandler('NA') })
register({ name: 'hapus', description: 'Hapus downline: HAPUS.<kodeRS>.<pin>', handler: statusHandler('HAPUS') })

register({
  name: 'rpin',
  description: 'Reset PIN downline ke 1234: RPIN.<kodeRS>.<pin>',
  async handler({ client, event, mitra, args, db, log }) {
    const jid = event.key.remoteJid
    if (args.length < 2) {
      await client.message.send(jid, 'Gunakan format: RPIN.<kodeRS>.<pin>')
      return
    }
    if (!verifyPin(args[1], mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const target = requireDownline({ mitra, db }, args[0])
    if (!target) {
      await client.message.send(jid, NOT_DOWNLINE)
      return
    }
    db.updateAgen(target.id, { pin_hash: hashPin('1234') })
    await client.message.send(jid, `PIN ${target.kode} direset menjadi 1234.`)
    try {
      await client.message.send(
        toJid(target.nohp),
        `PIN akun ${target.kode} Anda telah direset menjadi 1234. Segera ganti dengan GP.<pinlama>.<pinbaru>.`
      )
    } catch (err) {
      log?.warn({ err, nohp: target.nohp }, 'reset pin notice failed')
    }
  },
})

// ---- UN / GP ----
register({
  name: 'gp',
  description: 'Ganti PIN: GP.<pinlama>.<pinbaru>',
  async handler({ client, event, mitra, args, db }) {
    const [pinLama, pinBaru] = args
    if (!verifyPin(pinLama, mitra.pin_hash)) {
      await client.message.send(event.key.remoteJid, PIN_SALAH)
      return
    }
    if (!/^\d{4,}$/.test(pinBaru || '')) {
      await client.message.send(event.key.remoteJid, 'PIN baru minimal 4 digit angka')
      return
    }
    db.updateAgen(mitra.id, { pin_hash: hashPin(pinBaru) })
    await client.message.send(event.key.remoteJid, 'PIN berhasil diganti.')
  },
})

register({
  name: 'un',
  description: 'Ubah nama: UN.<nama>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    if (args.length < 2) {
      await client.message.send(event.key.remoteJid, 'Gunakan format: UN.<nama>.<pin>')
      return
    }
    const pin = args[args.length - 1]
    const nama = args.slice(0, -1).join('.').trim()
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(event.key.remoteJid, PIN_SALAH)
      return
    }
    db.updateAgen(mitra.id, { nama })
    await client.message.send(event.key.remoteJid, `Nama diubah menjadi "${nama}".`)
  },
})

// ---- ADD / TRANS / BATALTRANS ----
async function transferHandler(ctx, withKet) {
  const { client, event, mitra, args, db } = ctx
  const jid = event.key.remoteJid
  const need = withKet ? 4 : 3
  const fmt = withKet
    ? 'TRANS.<kodeRS>.<jmlh>.<keterangan>.<pin>'
    : 'ADD.<kodeRS>.<jmlh>.<pin>'
  if (args.length < need) {
    await client.message.send(jid, `Gunakan format: ${fmt}`)
    return
  }
  const pin = args[args.length - 1]
  if (!verifyPin(pin, mitra.pin_hash)) {
    await client.message.send(jid, PIN_SALAH)
    return
  }
  const [kode, jmlhRaw, ket = ''] = args
  const target = requireDownline({ mitra, db }, kode)
  if (!target) {
    await client.message.send(jid, NOT_DOWNLINE)
    return
  }
  const nominal = validNominal(jmlhRaw)
  if (!Number.isInteger(nominal)) {
    await client.message.send(jid, 'Nominal harus bilangan bulat > 0')
    return
  }
  const r = db.transferSaldo({ pengirimId: mitra.id, penerimaId: target.id, nominal, keterangan: withKet ? ket : '' })
  if (!r.ok) {
    await client.message.send(jid, r.error || 'Transfer gagal')
    return
  }
  await client.message.send(
    jid,
    `Transfer ${formatRupiah(nominal)} ke ${target.kode} berhasil. Saldo Anda: ${formatRupiah(r.saldoPengirim)}.`
  )
  try {
    await client.message.send(
      toJid(target.nohp),
      `Saldo Anda bertambah ${formatRupiah(nominal)} dari ${mitra.kode}${withKet && ket ? ` (${ket})` : ''}. Saldo sekarang: ${formatRupiah(r.saldoPenerima)}.`
    )
  } catch {}
}

register({
  name: 'add',
  description: 'Transfer saldo ke downline: ADD.<kodeRS>.<jmlh>.<pin>',
  handler: (ctx) => transferHandler(ctx, false),
})
register({
  name: 'trans',
  description: 'Transfer saldo + keterangan: TRANS.<kodeRS>.<jmlh>.<keterangan>.<pin>',
  handler: (ctx) => transferHandler(ctx, true),
})

register({
  name: 'bataltrans',
  description: 'Batal transfer terakhir: BATALTRANS.<kodeRS>.<jmlh>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    if (args.length < 3) {
      await client.message.send(jid, 'Gunakan format: BATALTRANS.<kodeRS>.<jmlh>.<pin>')
      return
    }
    const [kode, jmlhRaw, pin] = args
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const target = requireDownline({ mitra, db }, kode)
    if (!target) {
      await client.message.send(jid, NOT_DOWNLINE)
      return
    }
    const nominal = validNominal(jmlhRaw)
    if (!Number.isInteger(nominal)) {
      await client.message.send(jid, 'Nominal harus bilangan bulat > 0')
      return
    }
    const r = db.cancelTransfer({ pengirimId: mitra.id, penerimaId: target.id, nominal })
    if (!r.ok) {
      await client.message.send(jid, r.error || 'Pembatalan transfer gagal')
      return
    }
    await client.message.send(
      jid,
      `Transfer ${formatRupiah(nominal)} ke ${target.kode} dibatalkan. Saldo Anda: ${formatRupiah(r.saldoPengirim)}.`
    )
  },
})

// ---- TOPUP / KSAL (admin sesi penyewa) ----
async function manualSaldo(ctx, arah) {
  const { client, event, mitra, args, db, isAdmin } = ctx
  const jid = event.key.remoteJid
  const cmdName = arah === 'tambah' ? 'TOPUP' : 'KSAL'
  if (!isAdmin) {
    await client.message.send(jid, ADMIN_ONLY)
    return
  }
  if (args.length < 3) {
    await client.message.send(jid, `Gunakan format: ${cmdName}.<kodeRS>.<jmlh>.<pin>`)
    return
  }
  const [kode, jmlhRaw, pin] = args
  if (!verifyPin(pin, mitra.pin_hash)) {
    await client.message.send(jid, PIN_SALAH)
    return
  }
  const target = db.findAgenByKode(String(kode).toUpperCase())
  if (!target) {
    await client.message.send(jid, 'Agen tidak ditemukan dalam sesi ini')
    return
  }
  const nominal = validNominal(jmlhRaw)
  if (!Number.isInteger(nominal)) {
    await client.message.send(jid, 'Nominal harus bilangan bulat > 0')
    return
  }
  const r = db.manualSaldo({ targetId: target.id, nominal, arah, adminKode: mitra.kode })
  if (!r.ok) {
    await client.message.send(jid, r.error || 'Gagal mengubah saldo')
    return
  }
  const verb = arah === 'tambah' ? 'ditambah' : 'dikurangi'
  await client.message.send(
    jid,
    `Saldo ${target.nama} (${target.kode}) ${verb} ${formatRupiah(nominal)}. Saldo sekarang: ${formatRupiah(r.saldoAkhir)}.`
  )
  if (target.id === mitra.id) return
  try {
    await client.message.send(
      toJid(target.nohp),
      `Saldo Anda ${arah === 'tambah' ? 'telah ditambah' : 'dikurangi'} ${formatRupiah(nominal)} oleh Admin. Saldo sekarang: ${formatRupiah(r.saldoAkhir)}.`
    )
  } catch {}
}

register({
  name: 'topup',
  description: 'Admin: TOPUP.<kodeRS>.<jmlh>.<pin>',
  handler: (ctx) => manualSaldo(ctx, 'tambah'),
})
register({
  name: 'ksal',
  description: 'Admin: KSAL.<kodeRS>.<jmlh>.<pin>',
  handler: (ctx) => manualSaldo(ctx, 'kurang'),
})

// ---- TUKAR ----
register({
  name: 'tukar',
  description: 'Tukar komisi ke saldo: TUKAR atau TUKAR.<jmlh>.<pin>',
  async handler({ client, event, mitra, isAdmin, db, args }) {
    const jid = event.key.remoteJid
    if (isAdmin) {
      await client.message.send(jid, 'Akun admin tidak berhak menukar komisi.')
      return
    }
    if (mitra.komisi <= 0) {
      await client.message.send(jid, 'Komisi Anda 0')
      return
    }
    let nominal = mitra.komisi
    if (args.length) {
      if (args.length < 2) {
        await client.message.send(jid, 'Gunakan format: TUKAR.<jmlh>.<pin>')
        return
      }
      if (!verifyPin(args[args.length - 1], mitra.pin_hash)) {
        await client.message.send(jid, PIN_SALAH)
        return
      }
      nominal = validNominal(args[0])
      if (!Number.isInteger(nominal)) {
        await client.message.send(jid, 'Nominal harus bilangan bulat > 0')
        return
      }
      if (nominal > mitra.komisi) {
        await client.message.send(jid, `Komisi Anda hanya ${formatRupiah(mitra.komisi)}`)
        return
      }
    }
    const fresh = db.findAgenById(mitra.id)
    if (!fresh || fresh.komisi < nominal) {
      await client.message.send(jid, 'Komisi Anda tidak cukup')
      return
    }
    let newSaldo = 0
    db.tx(() => {
      newSaldo = fresh.saldo + nominal
      db.setSaldoKomisi(mitra.id, newSaldo, fresh.komisi - nominal)
      db.addMutasi(mitra.id, 'komisi_tukar', nominal, newSaldo, 'TUKAR komisi')
    })
    await client.message.send(jid, `Sejumlah ${formatRupiah(nominal)} telah ditambahkan ke saldo Anda.`)
  },
})

// ---- CEKMARKUP / CMP ----
register({
  name: 'cekmarkup',
  description: 'Cek markup downline: CEKMARKUP.<kodeRS>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    if (args.length < 2) {
      await client.message.send(jid, 'Gunakan format: CEKMARKUP.<kodeRS>.<pin>')
      return
    }
    const [kode, pin] = args
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const target = requireDownline({ mitra, db }, kode)
    if (!target) {
      await client.message.send(jid, NOT_DOWNLINE)
      return
    }
    await client.message.send(
      jid,
      `Markup Downline\n` +
        `Nama: ${target.nama}\n` +
        `Kode: ${target.kode}\n` +
        `Markup Umum: ${formatRupiah(target.markup)}\n` +
        `Saldo: ${formatRupiah(target.saldo)}\n` +
        `Catatan: markup umum belum tentu dipakai jika produk punya MP atau MP2.`
    )
  },
})

register({
  name: 'cmp',
  description: 'Cek markup produk/semua: CMP.<kodeRS>.<produk>.<pin> atau CMP.<kodeRS>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    const noData = () => `Tidak ada data. Saldo ${formatRupiah(mitra.saldo)}.`
    if (args.length < 3) {
      if (args.length < 2) {
        await client.message.send(jid, 'Gunakan format: CMP.<kodeRS>.<produk>.<pin> atau CMP.<kodeRS>.<pin>')
        return
      }
      const [kode, pin] = args
      if (!verifyPin(pin, mitra.pin_hash)) {
        await client.message.send(jid, PIN_SALAH)
        return
      }
      const target = requireDownline({ mitra, db }, kode)
      if (!target) {
        await client.message.send(jid, NOT_DOWNLINE)
        return
      }
      const rows = db.listAgenMarkup(target.id)
      if (!rows.length) {
        await client.message.send(jid, noData())
        return
      }
      const lines = [`Semua Markup`, `${target.kode} ${target.nama}`]
      for (const r of rows) lines.push(`${r.kode}: ${formatRupiah(r.markup)}`)
      await client.message.send(jid, lines.join('\n'))
      return
    }
    const [kode, produkRaw, pin] = args
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const target = requireDownline({ mitra, db }, kode)
    if (!target) {
      await client.message.send(jid, NOT_DOWNLINE)
      return
    }
    const produk = String(produkRaw).toUpperCase()
    if (!db.getKatalog(produk)) {
      await client.message.send(jid, 'Produk tidak ditemukan')
      return
    }
    const maps = db.markupMaps([mitra.id, target.id], produk)
    const hasMp = maps.mp.has(target.id)
    const hasMp2 = maps.mp2.has(mitra.id)
    const markup = db.edgeMarkupFor(mitra, target, maps)
    const sumber = hasMp ? 'MP' : hasMp2 ? 'MP2' : 'Markup Umum'
    const up = db.effectivePrice(mitra.id, produk)
    const down = db.effectivePrice(target.id, produk)
    await client.message.send(
      jid,
      `Markup Produk\n` +
        `Nama: ${target.nama}\n` +
        `Kode: ${target.kode}\n` +
        `Produk: ${produk}\n` +
        `Markup: ${formatRupiah(markup)}\n` +
        `Sumber: ${sumber}\n` +
        `Harga Upline: ${formatRupiah(up?.hargaEfektif ?? 0)}\n` +
        `Harga Downline: ${formatRupiah(down?.hargaEfektif ?? 0)}`
    )
  },
})

// ---- AWA / HWA / LIST ----
register({
  name: 'awa',
  description: 'Tambah nomor pengirim: AWA.<nomor>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    if (args.length < 2) {
      await client.message.send(jid, 'Gunakan format: AWA.<nomor>.<pin>')
      return
    }
    const [nohpRaw, pin] = args
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const nohpD = normalizeNohp(nohpRaw)
    if (!nohpD || db.nomorTaken(nohpD)) {
      await client.message.send(jid, 'Nomor tidak valid atau sudah terdaftar')
      return
    }
    db.addNomor(mitra.id, nohpD)
    await client.message.send(jid, `Nomor ${displayNohp(nohpD)} ditambahkan ke akun Anda.`)
  },
})

register({
  name: 'hwa',
  description: 'Hapus nomor pengirim: HWA.<nomor>.<pin>',
  async handler({ client, event, mitra, args, db }) {
    const jid = event.key.remoteJid
    if (args.length < 2) {
      await client.message.send(jid, 'Gunakan format: HWA.<nomor>.<pin>')
      return
    }
    const [nohpRaw, pin] = args
    if (!verifyPin(pin, mitra.pin_hash)) {
      await client.message.send(jid, PIN_SALAH)
      return
    }
    const nohpD = normalizeNohp(nohpRaw)
    if (!nohpD || nohpD === mitra.nohp) {
      await client.message.send(jid, 'Nomor utama tidak bisa dihapus')
      return
    }
    if (!db.removeNomor(mitra.id, nohpD)) {
      await client.message.send(jid, 'Nomor paralel tidak ditemukan')
      return
    }
    await client.message.send(jid, `Nomor ${displayNohp(nohpD)} dihapus.`)
  },
})

register({
  name: 'list',
  description: 'Daftar nomor pengirim: LIST',
  async handler({ client, event, mitra, db }) {
    const all = [mitra.nohp, ...db.nomorOf(mitra.id)].filter(Boolean).map(displayNohp)
    await client.message.send(
      event.key.remoteJid,
      `LIST ${mitra.kode}-${mitra.nama}:\n${all.join('\n')}`
    )
  },
})

// ---- LAP ----
function wibParts(iso) {
  const d = new Date(new Date(iso).getTime() + 7 * 60 * 60 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return {
    day: p(d.getUTCDate()),
    mon: p(d.getUTCMonth() + 1),
    year: String(d.getUTCFullYear()).slice(-2),
    h: p(d.getUTCHours()),
    m: p(d.getUTCMinutes()),
    s: p(d.getUTCSeconds()),
  }
}

function transaksiLine(t) {
  const w = wibParts(t.created_at)
  const status = t.status === 'sukses' ? 'Sukses' : 'Gagal'
  return `${t.produk_kode}.${displayNohp(t.tujuan)} Rp${formatRupiah(t.harga_efektif)} @${w.day}/${w.mon} ${w.h}:${w.m}:${w.s} =${status}`
}

register({
  name: 'lap',
  description: 'Laporan transaksi: LAP (6 jam) atau LAP.<tgl>',
  async handler({ client, event, mitra, args, isAdmin, db }) {
    const jid = event.key.remoteJid
    let range
    let header = ''
    if (args.length && args[0] !== '') {
      const tgl = parseTanggalWib(args[0])
      if (tgl.error) {
        await client.message.send(jid, INVALID_TGL)
        return
      }
      range = tgl
      header = tgl.header
    } else {
      range = lastHoursRange(6)
    }
    const desc = isAdmin ? [] : db.descendants(mitra.id)
    const agenIds = isAdmin ? null : desc.length ? [mitra.id, ...desc] : [mitra.id]
    const rows = db.listTransaksi({ agenIds, from: range.from, to: range.to, status: 'semua', limit: LAP_MAX_ROWS })
    if (!rows.length) {
      await client.message.send(jid, `Tidak ada transaksi (${range.label})`)
      return
    }
    const lines = rows.map(transaksiLine)
    const chunks = chunkLines(lines, LAP_PER_MSG)
    for (let i = 0; i < chunks.length; i++) {
      const parts = []
      if (i === 0 && header) parts.push(header)
      parts.push(chunks[i].join('\n'))
      await client.message.send(jid, parts.join('\n'))
    }
  },
})

// ---- K (komplain) ----
register({
  name: 'k',
  description: 'Kirim pesan ke admin: K.<pesan>',
  async handler({ client, event, mitra, args, log, db }) {
    const jid = event.key.remoteJid
    const pesan = String(args[0] ?? '')
    const root = db.root()
    if (!root) {
      await client.message.send(jid, 'Admin session belum terdaftar')
      return
    }
    if (!pesan.trim()) {
      await client.message.send(jid, 'Gunakan format: K.<pesan>')
      return
    }
    const adminJid = toJid(root.nohp)
    const idDeposit = pesan.match(DEPOSIT_ID_RE)?.[0]?.toUpperCase()
    if (idDeposit) {
      const dep = db.getDeposit(idDeposit)
      const status = !dep
        ? 'tiket tidak ditemukan'
        : dep.agen_id !== mitra.id
          ? 'tiket milik mitra lain'
          : `${dep.status} — Rp. ${formatRupiah(dep.total)} (nominal ${formatRupiah(dep.nominal)} + kode ${dep.kode_unik})`
      try {
        await client.message.send(
          adminJid,
          `*Konfirmasi Transfer*\nID: ${idDeposit} (${status})\nMitra: ${mitra.kode} ${mitra.nama} ${displayNohp(mitra.nohp)}\nPesan: "${pesan}"`
        )
      } catch (e) {
        log?.error?.({ err: e, admin: root.nohp }, 'k konfirmasi transfer failed')
      }
      await client.message.send(
        jid,
        `Konfirmasi tiket ${idDeposit} sudah diteruskan ke Admin.\n\nID: ${mitra.kode}\nMohon tunggu, saldo akan ditambahkan setelah dicek.`
      )
      return
    }
    try {
      await client.message.send(
        adminJid,
        `*Pesan Mitra*\nID: ${mitra.kode}\nNama: ${mitra.nama}\nPesan: "${pesan}"`
      )
    } catch (e) {
      log?.error({ err: e, admin: root.nohp }, 'k forward failed')
    }
    await client.message.send(
      jid,
      `Pesan Anda telah kami teruskan ke Admin.\n\nID: ${mitra.kode}\nPesan: "${pesan}"\n\nMohon tunggu tanggapan dari tim kami.`
    )
  },
})

// ---- LPRDK ----
register({
  name: 'lprdk',
  description: 'Admin: list produk katalog',
  async handler({ client, event, isAdmin, db }) {
    if (!isAdmin) {
      await client.message.send(event.key.remoteJid, ADMIN_ONLY)
      return
    }
    const rows = db.searchKatalog('')
    if (!rows.length) {
      await client.message.send(event.key.remoteJid, 'Belum ada produk')
      return
    }
    const lines = rows.map(
      (p) => `• ${p.kode} — ${p.nama} | modal ${formatRupiah(p.harga_modal)} | ${p.status_supplier}`
    )
    await client.message.send(event.key.remoteJid, `*Produk:*\n${lines.join('\n')}`)
  },
})

export { REK2_TYPES, wibParts, transaksiLine, chunkLines, LAP_PER_MSG, REK_PER_MSG, REK_MAX_ROWS }
