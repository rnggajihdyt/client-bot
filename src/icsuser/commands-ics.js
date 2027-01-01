// Command kubu pusat versi centralisasi ICS (thin client).
// Semua saldo, komisi, harga, order, deposit, transfer, mutasi, dan laporan
// dibaca/ditulis lewat endpoint di tasks/api-contract-centralisasi-pusat-ics.md.
// Format command dipertahankan sesuai PRD bagian 9.
import { formatRupiah, parseNumber } from '../money.js'
import { displayNohp, normalizeNohp, toJid } from '../utils.js'
import { parseTanggalWib, lastHoursRange, parseRange } from '../report.js'
import { formatText } from '../menus.js'
import { formatOrderStatus, cleanSupplierReason } from '../orders.js'
import { icsApiFromEnv, createUserSession, IcsApiError } from './api.js'
import { startActivation, activationUrl } from './activation.js'

const PIN_SALAH = 'PIN salah'
const NOT_DOWNLINE = 'Bukan downline langsung Anda'
const NOT_ACTIVE = 'Status mitra anda sedang nonaktif'
const OWNER_ONLY = 'Khusus owner'
const INVALID_TGL =
  'Tanggal tidak valid. Gunakan format DD, DD-MM-YYYY, atau DD/MM/YYYY (zona WIB). Contoh: LAP.17'
const WELCOME_PIN = '1234'
const NEED_ACTIVATION = 'Akun Anda belum aktif di bot. Selesaikan aktivasi OTP dan email.'

// Pemetaan kode error ICS ke pesan pengguna (kontrak bagian 7).
const ERROR_TEXT = {
  INVALID_PIN: PIN_SALAH,
  EMAIL_REQUIRED: 'Email belum terdaftar. Selesaikan aktivasi terlebih dahulu.',
  ACCOUNT_INACTIVE: NOT_ACTIVE,
  NETWORK_INACTIVE: 'Akses akun dinonaktifkan upline Anda',
  REACTIVATION_ADMIN_ONLY: 'Akun dinonaktifkan sistem. Hanya admin yang dapat mengaktifkan kembali.',
  ACCOUNT_NOT_FOUND: 'Anda bukan mitra kami',
  NOT_DIRECT_DOWNLINE: NOT_DOWNLINE,
  DOWNLINE_HAS_CHILDREN: 'Tidak bisa dilepas: masih memiliki downline',
  INSUFFICIENT_SALDO: 'Saldo Anda tidak cukup',
  INSUFFICIENT_COMMISSION: 'Komisi Anda tidak cukup',
  PRODUCT_NOT_FOUND: 'Produk tidak ditemukan',
  PRODUCT_UNAVAILABLE: 'Produk sedang kosong/ditutup',
  DUPLICATE_REF: 'Transaksi sudah pernah diproses',
  DUPLICATE_PENDING: 'Masih ada transaksi pending untuk nomor ini',
  RATE_LIMITED: 'Terlalu banyak request, coba lagi nanti',
  REFERRAL_INVALID: 'Kode referral tidak valid',
  REFERRAL_SELF: 'Tidak boleh memakai referral sendiri',
  PHONE_TAKEN: 'Nomor sudah terdaftar',
  EMAIL_TAKEN: 'Email sudah terdaftar',
  OTP_INVALID: 'Kode OTP salah',
  OTP_EXPIRED: 'Kode OTP kedaluwarsa',
  OTP_TOO_MANY_ATTEMPTS: 'Terlalu banyak percobaan OTP',
  TOKEN_REVOKED: 'Akses bot sudah dicabut. Ketik AKTIVASI untuk aktivasi ulang.',
  REFRESH_TOKEN_INVALID: 'Akses bot sudah dicabut. Ketik AKTIVASI untuk aktivasi ulang.',
  REFRESH_TOKEN_EXPIRED: 'Sesi bot sudah berakhir. Ketik AKTIVASI untuk aktivasi ulang.',
  INVALID_TOKEN: 'Sesi bot sudah berakhir. Ketik AKTIVASI untuk aktivasi ulang.',
  UNAUTHORIZED: 'Sesi bot sudah berakhir. Ketik AKTIVASI untuk aktivasi ulang.',
  DEPOSIT_PENDING: 'Masih ada deposit menunggu pembayaran',
  DEPOSIT_NOT_FOUND: 'Tiket tidak ditemukan',
  TRANSFER_NOT_FOUND: 'Transfer tidak ditemukan',
  BALANCE_NEGATIVE: 'Saldo tidak mencukupi untuk operasi ini',
  ACTIVATION_NOT_FOUND: 'Aktivasi tidak ditemukan',
  PIN_REQUIRED: 'PIN wajib untuk tukar sebagian',
  INVALID_AMOUNT: 'Nominal tidak valid',
  AMOUNT_INVALID: 'Nominal tidak valid',
  WD_SETTINGS_INVALID: 'Nilai pengaturan tidak valid',
  WD_SETTINGS_EMPTY: 'Isi minimal satu pengaturan',
  OWNER_UNAUTHORIZED: 'Akses owner tidak diizinkan',
  DATE_RANGE_INVALID: 'Rentang tanggal tidak valid',
  DATE_RANGE_TOO_LARGE: 'Rentang tanggal maksimal 1 tahun',
  INVALID_PREFIX: 'Prefix tidak cocok dengan produk mana pun',
}

export function errorText(err) {
  if (err instanceof IcsApiError || err?.code) return ERROR_TEXT[err.code] || err.message || 'Gagal diproses'
  return err?.message || 'Gagal diproses'
}

function apiOf(ctx) {
  return ctx.icsApi ?? icsApiFromEnv()
}

function userIdOf(ctx) {
  return String(ctx.identity?.userId ?? ctx.identity?.user?.user_id ?? ctx.identity?.user?.ics_user_id ?? '')
}

function identityOf(ctx) {
  return ctx.identity ?? ctx.pusatIdentity ?? {}
}

function isOwner(ctx) {
  return Boolean(ctx.isSuper)
}

// Sesi token pengguna: access token dari link DB (terenkripsi), refresh 401.
async function userApi(ctx) {
  const api = apiOf(ctx)
  const uid = userIdOf(ctx)
  const link = ctx.icsDb?.getTokens?.(uid) ?? { access_token: '' }
  if (!link.access_token) throw new IcsApiError(NEED_ACTIVATION, { code: 'ACTIVATION_NOT_FOUND' })
  return createUserSession({
    api,
    tokens: link,
    saveTokens: async (t) =>
      ctx.icsDb?.saveTokens?.(uid, {
        accessToken: t.access_token,
        refreshToken: t.refresh_token,
        expiresIn: t.expires_in,
      }),
  })
}

async function send(ctx, text) {
  const reply = ctx.pusatReply ?? ((t) => t)
  await ctx.client.message.send(ctx.event.key.remoteJid, reply(text))
}

async function sendTo(ctx, jid, text) {
  try {
    await ctx.client.message.send(jid, text)
  } catch (err) {
    ctx.log?.warn?.({ err }, 'send downline failed')
  }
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

function normCode(code) {
  return String(code ?? '').trim().toUpperCase()
}

// Kode utama akun adalah kode RS; kode referral hanya cadangan/tampilan REF.
function codeOf(obj, fallback = '-') {
  return obj?.kodereseller || obj?.referral_code || fallback || '-'
}

// ICS membandingkan `DATE(time)` dengan parameter `from/to` (YYYY-MM-DD WIB).
// Range lokal memakai batas UTC [from, to); ubah ke tanggal WIB inklusif.
function icsDateRange(range = {}) {
  const isoDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v ?? ''))
  const wibDate = (iso, offset = 0) => {
    if (!iso) return undefined
    if (isoDate(iso)) return String(iso)
    const t = Date.parse(iso)
    return Number.isFinite(t) ? new Date(t + offset + 7 * 60 * 60 * 1000).toISOString().slice(0, 10) : undefined
  }
  return {
    from: wibDate(range.from),
    to: isoDate(range.to) ? String(range.to) : wibDate(range.to, -1),
  }
}

function parsePair(raw) {
  const s = String(raw ?? '')
  const i = s.indexOf('=')
  if (i < 0) return null
  return { kode: s.slice(0, i).trim().toUpperCase(), value: s.slice(i + 1).trim() }
}

function sendOtpTo(client, phone, otp) {
  if (!client) return Promise.resolve(false)
  return client.message
    .send(
      toJid(phone),
      `Kode OTP aktivasi bot Anda: ${otp}\nBerlaku 5 menit. Jangan bagikan kode ini kepada siapa pun.`
    )
    .then(() => true)
    .catch(() => false)
}

let lastOrderRef = 0
function orderRef() {
  let n = Date.now()
  if (n <= lastOrderRef) n = lastOrderRef + 1
  lastOrderRef = n
  return `BT${n}`
}
let lastDepositRef = 0
function depositRef(bank) {
  const code = String(bank || 'DEP').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8) || 'DEP'
  let n = Date.now()
  if (n <= lastDepositRef) n = lastDepositRef + 1
  lastDepositRef = n
  return `${code}${String(n).slice(-(15 - code.length))}`
}
let lastConvertRef = 0
function convertRef() {
  let n = Date.now()
  if (n <= lastConvertRef) n = lastConvertRef + 1
  lastConvertRef = n
  return `TK${n}`
}

// ================= MENU =================
async function cmdMenu(ctx, key) {
  if (key === 'format10' && !isOwner(ctx)) return send(ctx, OWNER_ONLY)
  if (key === 'format9') return send(ctx, 'Khusus admin')
  const text = formatText(key === 'format' ? 'format' : key, {
    kubu: 'pusat',
    adminPenyewa: false,
    ownerPusat: isOwner(ctx),
  })
  return send(ctx, text ?? 'Format tidak tersedia')
}

// ================= SAL =================
async function cmdSal(ctx) {
  try {
    const u = await userApi(ctx)
    const me = (await u.withToken((t) => apiOf(ctx).me(t)))?.data ?? {}
    return send(
      ctx,
      `Hai kak ${me.nama || '-'}\n` +
        `ID Anda ${codeOf(me)}\n` +
        `Saldo anda ${formatRupiah(me.saldo)}\n` +
        `Saldo dalam proses ${formatRupiah(me.saldo_proses)}\n` +
        `Saldo yang Terpakai hari ini ${formatRupiah(me.terpakai_hari_ini)}\n` +
        `Komisi ${formatRupiah(me.komisi)}\n` +
        'Ketik TUKAR utk ambil komisi'
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= REF =================
async function cmdRef(ctx) {
  try {
    const u = await userApi(ctx)
    const me = (await u.withToken((t) => apiOf(ctx).me(t)))?.data ?? {}
    const code = me.referral_code || '-'
    const link = me.referral_link || ''
    return send(ctx, `Kode Referral Anda: ${code}\nTautan pendaftaran: ${link}`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= CH =================
function bersihkanNama(nama, kode) {
  const s = String(nama ?? '')
  if (!kode) return s.trim()
  const esc = String(kode).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return s.replace(new RegExp(`\\s*\\(\\s*${esc}\\s*\\)`, 'gi'), '').trim()
}

async function cmdCh(ctx) {
  const q = ctx.args[0]
  try {
    const u = await userApi(ctx)
    const res = await u.withToken((t) => apiOf(ctx).products(t, { q: q ? String(q).toUpperCase() : '', limit: 100 }))
    const list = res?.data?.products ?? []
    if (!q) {
      const cats = [...new Set(list.map((p) => p.kategori).filter(Boolean))]
      return send(ctx, `Gunakan format: CH.<awalan produk>${cats.length ? `\nKategori: ${cats.join(', ')}` : ''}`)
    }
    if (!list.length) return send(ctx, 'Produk tidak ditemukan')
    const rows = [...list].sort((a, b) => Number(a.harga_final) - Number(b.harga_final) || a.product_code.localeCompare(b.product_code))
    const lines = rows.map(
      (p) => `${p.product_code}.${bersihkanNama(p.nama, p.product_code)} ${formatRupiah(p.harga_final)}${p.status === 'available' ? '' : ' [K]'}`
    )
    return send(ctx, `Harga:\n${lines.join('\n')}`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= DAFTAR / REG =================
async function createDownline(ctx, withMarkup) {
  if (!['user', 'uplink', 'downline'].includes(identityOf(ctx).kind)) return send(ctx, NOT_ACTIVE)
  const need = withMarkup ? 5 : 4
  const fmt = withMarkup
    ? 'REG.<nama>.<alamat>.<nohp>.<markup>.<pin>'
    : 'DAFTAR.<nama>.<alamat>.<nohp>.<pin>'
  if (ctx.args.length < need) return send(ctx, `Gunakan format: ${fmt}`)
  const pin = ctx.args[ctx.args.length - 1]
  let nama, alamat, nohpRaw, markup
  if (withMarkup) {
    ;[nama, alamat, nohpRaw, markup] = [ctx.args[0], ctx.args[1], ctx.args[2], parseNumber(ctx.args[3])]
    if (!Number.isInteger(markup) || markup < 0) return send(ctx, 'Markup harus bilangan bulat >= 0')
  } else {
    ;[nama, alamat, nohpRaw] = [ctx.args[0], ctx.args[1], ctx.args[2]]
    markup = 0
  }
  const phone = normalizeNohp(nohpRaw)
  if (!phone) return send(ctx, 'Nomor HP tidak valid')
  try {
    const u = await userApi(ctx)
    const res = await u.withToken((t) =>
      apiOf(ctx).registerDownline(t, {
        nama: String(nama ?? '').trim(),
        alamat: String(alamat ?? '').trim(),
        phone,
        pin: WELCOME_PIN,
        actor_pin: pin,
        markup_general: markup,
      })
    )
    const d = res?.data ?? {}
    const kode = codeOf(d)
    const me = identityOf(ctx).user ?? {}
    await send(
      ctx,
      `Mitra baru: ${d.nama || nama} (${kode}) ${displayNohp(phone)} berhasil ditambahkan sebagai downline Anda (induk ${codeOf(me)}).`
    )
    // Pemicu aktivasi OTP (PRD 6.2): downline baru belum bisa transaksi
    // sebelum OTP+email+PIN selesai.
    let otpInfo = ''
    try {
      const a = await startActivation({
        api: apiOf(ctx),
        db: ctx.icsDb,
        userId: d.user_id,
        phone,
        sendOtp: (p, otp) => sendOtpTo(ctx.client, p, otp),
      })
      const url = a.sent ? activationUrl(a.sid) : ''
      otpInfo = a.sent
        ? `\nKode OTP aktivasi sudah dikirim ke WhatsApp Anda.${url ? `\nBuka halaman aktivasi berikut untuk memasukkan OTP dan email:\n${url}` : ''}`
        : '\nMinta owner mengirim ulang OTP aktivasi.'
    } catch (err) {
      ctx.log?.warn?.({ err: err?.message }, 'start activation failed')
    }
    await sendTo(
      ctx,
      toJid(phone),
      `Yth. Kak ${d.nama || nama}, Selamat bergabung! Kode Agen anda adalah ${kode}, Saldo sekarang 0.${otpInfo}\nKetik FORMAT untuk mengetahui format-format transaksi.`
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= SD / LDL =================
async function cmdSd(ctx) {
  const code = normCode(ctx.args[0])
  if (!code) return send(ctx, 'Gunakan format: SD.<kode>')
  try {
    const u = await userApi(ctx)
    const d = (await u.withToken((t) => apiOf(ctx).downline(t, code)))?.data ?? {}
    return send(
      ctx,
      `Downline Anda ${d.nama || '-'}, ID ${codeOf(d, code)}, Upline ${codeOf(identityOf(ctx).user)}, Saldo ${formatRupiah(d.saldo)}`
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdLdl(ctx) {
  const code = ctx.args[0] ? normCode(ctx.args[0]) : ''
  try {
    const u = await userApi(ctx)
    const res = await u.withToken((t) =>
      apiOf(ctx).downlines(t, code ? { scope: 'subtree', code } : { scope: 'direct' })
    )
    const dl = res?.data?.downlines ?? []
    if (!dl.length) return send(ctx, 'Belum ada downline')
    const lines = dl.map(
      (d) =>
        `- ${codeOf(d, '')} - ${d.nama} | ${displayNohp(d.phone)} | markup ${formatRupiah(d.markup_general)} | ${
          d.effective_status === 'active' ? 'aktif' : 'nonaktif'
        }`
    )
    return send(ctx, `*Downline Anda:*\n${lines.join('\n')}`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= MARKUP =================
async function cmdMarkup(ctx) {
  if (ctx.args.length < 3) return send(ctx, 'Gunakan format: MARKUP.<kodeRS>.<markup>.<pin>')
  const [kode, markupRaw, pin] = ctx.args
  const markup = parseNumber(markupRaw)
  if (!Number.isInteger(markup) || markup < 0) return send(ctx, 'Markup harus bilangan bulat >= 0')
  try {
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).setMarkup(t, normCode(kode), { markup, pin }))
    return send(ctx, `Markup ${normCode(kode)} diubah menjadi ${formatRupiah(markup)}.`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdMp(ctx) {
  if (ctx.args.length < 3) return send(ctx, 'Gunakan format: MP.<kodeRS>.<produk>=<markup>.<pin>')
  const [kode, pairRaw, pin] = ctx.args
  const pair = parsePair(pairRaw)
  if (!pair?.kode) return send(ctx, 'Gunakan format: MP.<kodeRS>.<produk>=<markup>.<pin>')
  const markup = parseNumber(pair.value)
  if (!Number.isInteger(markup) || markup < 0) return send(ctx, 'Markup harus bilangan bulat >= 0')
  try {
    const u = await userApi(ctx)
    if (markup > 0) await u.withToken((t) => apiOf(ctx).setProductMarkup(t, normCode(kode), pair.kode, { markup, pin }))
    else await u.withToken((t) => apiOf(ctx).delProductMarkup(t, normCode(kode), pair.kode, { pin }))
    return send(
      ctx,
      markup > 0
        ? `Markup produk ${pair.kode} untuk ${normCode(kode)} diubah menjadi ${formatRupiah(markup)}.`
        : `Markup produk ${pair.kode} untuk ${normCode(kode)} dihapus.`
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdMp2(ctx) {
  if (ctx.args.length < 2) return send(ctx, 'Gunakan format: MP2.<produk>=<markup>.<pin>')
  const [pairRaw, pin] = ctx.args
  const pair = parsePair(pairRaw)
  if (!pair?.kode) return send(ctx, 'Gunakan format: MP2.<produk>=<markup>.<pin>')
  const markup = parseNumber(pair.value)
  if (!Number.isInteger(markup) || markup < 0) return send(ctx, 'Markup harus bilangan bulat >= 0')
  try {
    const u = await userApi(ctx)
    if (markup > 0) await u.withToken((t) => apiOf(ctx).setBulkMarkup(t, pair.kode, { markup, pin }))
    else await u.withToken((t) => apiOf(ctx).delBulkMarkup(t, pair.kode, { pin }))
    return send(
      ctx,
      markup > 0
        ? `Markup produk ${pair.kode} untuk semua downline diubah menjadi ${formatRupiah(markup)}.`
        : `Markup produk ${pair.kode} untuk semua downline dihapus.`
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdDelMp(ctx) {
  if (ctx.args.length < 3) return send(ctx, 'Gunakan format: DELMP.<kodeRS>.<produk>.<pin>')
  const [kode, produk, pin] = ctx.args
  try {
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).delProductMarkup(t, normCode(kode), normCode(produk), { pin }))
    return send(ctx, `Markup produk ${normCode(produk)} untuk ${normCode(kode)} dihapus.`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdDelMp2(ctx) {
  if (ctx.args.length < 2) return send(ctx, 'Gunakan format: DELMP2.<kodeRS>.<pin>')
  const [kode, pin] = ctx.args
  try {
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).delMarkup(t, normCode(kode), { pin }))
    return send(ctx, `Markup umum ${normCode(kode)} dihapus.`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdDelMp3(ctx) {
  if (ctx.args.length < 2) return send(ctx, 'Gunakan format: DELMP3.<produk>.<pin>')
  const [produk, pin] = ctx.args
  try {
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).delBulkMarkup(t, normCode(produk), { pin }))
    return send(ctx, `Markup produk ${normCode(produk)} untuk semua downline dihapus.`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= MARKUP GLOBAL & MP2 PREFIX =================
// Validasi lokal dulu: bila gagal, tidak ada request ke ICS.
function parseMarkupStrict(raw) {
  const s = String(raw ?? '').trim()
  if (!/^\d+$/.test(s)) return NaN
  const n = Number(s)
  return Number.isSafeInteger(n) ? n : NaN
}

function markupErrorText(err) {
  if (!err?.code && !(err instanceof IcsApiError)) return 'Gagal terhubung ke server, coba lagi.'
  if (err?.code && ERROR_TEXT[err.code]) return ERROR_TEXT[err.code]
  return 'Gagal diproses'
}

async function cmdGlobal(ctx) {
  try {
    if (!ctx.args.length) {
      const u = await userApi(ctx)
      const d = (await u.withToken((t) => apiOf(ctx).globalMarkup(t)))?.data ?? {}
      return send(ctx, `Markup Global Anda: ${formatRupiah(d.markup)}`)
    }
    if (ctx.args.length !== 2) return send(ctx, 'Gunakan format: MG.<markup>.<pin>')
    const [markupRaw, pin] = ctx.args
    if (!String(pin ?? '').trim()) return send(ctx, 'Gunakan format: MG.<markup>.<pin>')
    const markup = parseMarkupStrict(markupRaw)
    if (!Number.isInteger(markup) || markup < 0) return send(ctx, 'Markup harus bilangan bulat >= 0')
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).setGlobalMarkup(t, { markup, pin }))
    return send(ctx, `Markup Global diubah menjadi ${formatRupiah(markup)}.`)
  } catch (err) {
    return send(ctx, markupErrorText(err))
  }
}

async function cmdDelGlobal(ctx) {
  if (ctx.args.length !== 1) return send(ctx, 'Gunakan format: DELMG.<pin>')
  const [pin] = ctx.args
  if (!String(pin ?? '').trim()) return send(ctx, 'Gunakan format: DELMG.<pin>')
  try {
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).delGlobalMarkup(t, { pin }))
    return send(ctx, 'Markup Global dihapus.')
  } catch (err) {
    return send(ctx, markupErrorText(err))
  }
}

async function cmdPrefix(ctx) {
  try {
    if (!ctx.args.length) {
      const u = await userApi(ctx)
      const rows = (await u.withToken((t) => apiOf(ctx).prefixMarkups(t)))?.data?.markups ?? []
      if (!rows.length) return send(ctx, 'Belum ada MP2 Prefix.')
      return send(
        ctx,
        'MP2 Prefix Anda:\n' + rows.map((r) => `- ${r.prefix}: ${formatRupiah(r.markup)}`).join('\n')
      )
    }
    if (ctx.args.length !== 2) return send(ctx, 'Gunakan format: MP2F.<prefix>=<markup>.<pin>')
    const pair = parsePair(ctx.args[0])
    const pin = ctx.args[1]
    if (!pair?.kode) return send(ctx, 'Gunakan format: MP2F.<prefix>=<markup>.<pin>')
    if (!String(pin ?? '').trim()) return send(ctx, 'Gunakan format: MP2F.<prefix>=<markup>.<pin>')
    const markup = parseMarkupStrict(pair.value)
    if (!Number.isInteger(markup) || markup < 0) return send(ctx, 'Markup harus bilangan bulat >= 0')
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).setPrefixMarkup(t, pair.kode, { markup, pin }))
    return send(ctx, `Markup MP2 Prefix ${pair.kode} diubah menjadi ${formatRupiah(markup)}.`)
  } catch (err) {
    return send(ctx, markupErrorText(err))
  }
}

async function cmdDelPrefix(ctx) {
  if (ctx.args.length !== 2) return send(ctx, 'Gunakan format: DELMP2F.<prefix>.<pin>')
  const [prefixRaw, pin] = ctx.args
  const prefix = normCode(prefixRaw)
  if (!prefix || !String(pin ?? '').trim()) return send(ctx, 'Gunakan format: DELMP2F.<prefix>.<pin>')
  try {
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).delPrefixMarkup(t, prefix, { pin }))
    return send(ctx, `Markup MP2 Prefix ${prefix} dihapus.`)
  } catch (err) {
    return send(ctx, markupErrorText(err))
  }
}

// ================= A / NA / RPIN =================
function statusHandler(action) {
  return async function handler(ctx) {
    if (ctx.args.length < 2) return send(ctx, `Gunakan format: ${action}.<kodeRS>.<pin>`)
    const [kode, pin] = ctx.args
    try {
      const u = await userApi(ctx)
      const active = action === 'A'
      await u.withToken((t) => apiOf(ctx).downlineStatus(t, normCode(kode), { action: active ? 'active' : 'inactive', pin }))
      return send(ctx, `${normCode(kode)} ${active ? 'diaktifkan' : 'dinonaktifkan'}.`)
    } catch (err) {
      return send(ctx, errorText(err))
    }
  }
}

async function cmdRpin(ctx) {
  if (ctx.args.length < 2) return send(ctx, 'Gunakan format: RPIN.<kodeRS>.<pin>')
  const [kode, pin] = ctx.args
  try {
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).resetDownlinePin(t, normCode(kode), { pin }))
    return send(ctx, `PIN ${normCode(kode)} direset menjadi ${WELCOME_PIN}.`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= UN / GP =================
async function cmdUn(ctx) {
  if (ctx.args.length < 2) return send(ctx, 'Gunakan format: UN.<nama>.<pin>')
  const pin = ctx.args[ctx.args.length - 1]
  const nama = ctx.args.slice(0, -1).join('.').trim()
  if (!nama) return send(ctx, 'Nama tidak boleh kosong')
  if (pin !== undefined && !/^\d{4,6}$/.test(pin)) return send(ctx, 'PIN harus 4-6 digit angka')
  try {
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).updateMe(t, { nama, pin }))
    return send(ctx, `Nama diubah menjadi "${nama}".`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdGp(ctx) {
  if (ctx.args.length < 2) return send(ctx, 'Gunakan format: GP.<pinlama>.<pinbaru>')
  const [old_pin, new_pin] = ctx.args
  if (!/^\d{4,6}$/.test(new_pin || '')) return send(ctx, 'PIN baru minimal 4 digit angka')
  try {
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).changePin(t, { old_pin, new_pin }))
    return send(ctx, 'PIN berhasil diganti.')
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= TRANSFER =================
async function transferHandler(ctx, withKet) {
  const need = withKet ? 4 : 3
  const fmt = withKet
    ? 'TRANS.<kodeRS>.<jmlh>.<keterangan>.<pin>'
    : 'ADD.<kodeRS>.<jmlh>.<pin>'
  if (ctx.args.length < need) return send(ctx, `Gunakan format: ${fmt}`)
  const pin = ctx.args[ctx.args.length - 1]
  const [kode, jmlhRaw, ket = ''] = ctx.args
  const nominal = parseNumber(jmlhRaw)
  if (!Number.isInteger(nominal) || nominal <= 0) return send(ctx, 'Nominal harus bilangan bulat > 0')
  try {
    const u = await userApi(ctx)
    const d = (await u.withToken((t) =>
      apiOf(ctx).transfer(t, { to_code: normCode(kode), amount: nominal, note: withKet ? ket : '', pin })
    ))?.data ?? {}
    await send(
      ctx,
      `Transfer ${formatRupiah(nominal)} ke ${normCode(kode)} berhasil. Saldo Anda: ${formatRupiah(d.saldo_after)}.`
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdBatalTrans(ctx) {
  if (ctx.args.length < 3) return send(ctx, 'Gunakan format: BATALTRANS.<kodeRS>.<jmlh>.<pin>')
  const [kode, jmlhRaw, pin] = ctx.args
  const nominal = parseNumber(jmlhRaw)
  if (!Number.isInteger(nominal) || nominal <= 0) return send(ctx, 'Nominal harus bilangan bulat > 0')
  try {
    const u = await userApi(ctx)
    const d = (await u.withToken((t) =>
      apiOf(ctx).cancelTransfer(t, { to_code: normCode(kode), amount: nominal, pin })
    ))?.data ?? {}
    return send(
      ctx,
      `Transfer ${formatRupiah(nominal)} ke ${normCode(kode)} dibatalkan. Saldo Anda: ${formatRupiah(d.saldo_after)}.`
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= TOPUP / KSAL (owner) =================
async function cmdOwnerBalance(ctx, direction) {
  if (!isOwner(ctx)) return send(ctx, OWNER_ONLY)
  if (ctx.args.length < 2) return send(ctx, `Gunakan format: ${direction === 'add' ? 'TOPUP' : 'KSAL'}.<kode>.<jmlh>`)
  const [kode, jmlhRaw] = ctx.args
  const nominal = parseNumber(jmlhRaw)
  if (!Number.isInteger(nominal) || nominal <= 0) return send(ctx, 'Nominal harus bilangan bulat > 0')
  try {
    const d = (await apiOf(ctx).ownerBalance({
      actor_phone: normalizeNohp(ctx.actorPhone ?? ctx.event?.key?.remoteJid?.split('@')[0] ?? ''),
      target_code: normCode(kode),
      direction,
      amount: nominal,
      note: direction === 'add' ? 'TOPUP owner' : 'KSAL owner',
    }))?.data ?? {}
    const t = d.target ?? {}
    return send(
      ctx,
      `Saldo ${t.nama || '-'} (${codeOf(t, normCode(kode))}) ${
        direction === 'add' ? 'ditambah' : 'dikurangi'
      } ${formatRupiah(nominal)}. Saldo sekarang: ${formatRupiah(t.saldo)}.`
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= TUKAR =================
async function cmdTukar(ctx) {
  try {
    const u = await userApi(ctx)
    const me = (await u.withToken((t) => apiOf(ctx).me(t)))?.data ?? {}
    const komisi = Number(me.komisi) || 0
    let amount
    let pin
    if (!ctx.args.length) {
      amount = komisi
    } else {
      if (ctx.args.length < 2) return send(ctx, 'Gunakan format: TUKAR.<jmlh>.<pin>')
      amount = parseNumber(ctx.args[0])
      pin = ctx.args[ctx.args.length - 1]
    }
    if (!Number.isInteger(amount) || amount <= 0) return send(ctx, 'Komisi Anda 0')
    if (ctx.args.length && !/^\d{4,6}$/.test(String(pin))) return send(ctx, 'PIN harus 4-6 digit angka')
    if (!ctx.args.length && amount < komisi) return send(ctx, 'Gunakan format: TUKAR.<jmlh>.<pin>')
    if (amount > komisi) return send(ctx, `Komisi Anda hanya ${formatRupiah(komisi)}`)
    const refid = convertRef()
    const body = { refid, amount }
    if (pin) body.pin = pin
    const d = (await u.withToken((t) => apiOf(ctx).profitConvert(t, body)))?.data ?? {}
    return send(
      ctx,
      `Sejumlah ${formatRupiah(d.amount ?? amount)} telah ditambahkan ke saldo Anda.\n` +
        `Komisi ditukar: ${formatRupiah(d.amount ?? amount)}\n` +
        `Biaya: ${formatRupiah(d.fee ?? 0)}\n` +
        `Saldo masuk: ${formatRupiah(d.net ?? amount)}`
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= LAP =================
async function cmdLap(ctx) {
  let range
  let header = ''
  if (ctx.args[0]) {
    const tgl = parseTanggalWib(ctx.args[0])
    if (tgl.error) return send(ctx, INVALID_TGL)
    range = tgl
    header = tgl.header
  } else {
    range = lastHoursRange(6)
  }
  try {
    const u = await userApi(ctx)
    const apiRange = icsDateRange(range)
    const res = await u.withToken((t) =>
      apiOf(ctx).reports(t, { ...apiRange, scope: 'subtree', limit: 500 })
    )
    const since = ctx.args[0] ? 0 : Date.now() - 6 * 60 * 60 * 1000
    let rows = res?.data?.transactions ?? []
    if (since) {
      rows = rows.filter((q) => {
        const ts = Date.parse(q.created_at)
        return !Number.isFinite(ts) || ts >= since
      })
    }
    rows = [...rows].reverse()
    if (!rows.length) return send(ctx, `Tidak ada transaksi (${range.label})`)
    const lines = rows.map((q) => {
      const w = wib(q.created_at)
      const status = q.status === 'success' ? 'Sukses' : q.status === 'failed' ? 'Gagal' : 'Pending'
      return `${q.kode}.${displayNohp(q.tujuan)} Rp${formatRupiah(q.harga_final)} @${w.tanggal} ${w.jamDetik} =${status}`
    })
    for (let i = 0; i < lines.length; i += 100) {
      const parts = []
      if (i === 0 && header) parts.push(header)
      parts.push(lines.slice(i, i + 100).join('\n'))
      await send(ctx, parts.join('\n'))
    }
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= REK =================
function mutationLine(m) {
  const w = wib(m.created_at)
  const n = Number(m.amount) || 0
  const sign = n < 0 ? '-' : '+'
  return `${w.tanggal} ${w.jam.replace(':', '.')} ${m.note || m.type} ${sign}${formatRupiah(Math.abs(n))} saldo ${formatRupiah(m.saldo_after)}`
}

async function cmdRek(ctx, onlyManual) {
  let range = {}
  if (ctx.args[0]) {
    const tgl = parseTanggalWib(ctx.args[0])
    if (tgl.error) return send(ctx, INVALID_TGL)
    range = { from: tgl.from, to: tgl.to }
  }
  try {
    const u = await userApi(ctx)
    const apiRange = icsDateRange(range)
    const res = await u.withToken((t) =>
      apiOf(ctx).mutations(t, {
        ...apiRange,
        only_manual: onlyManual ? 1 : 0,
        limit: 500,
      })
    )
    const rows = [...(res?.data?.mutations ?? [])].reverse()
    if (!rows.length) return send(ctx, 'Belum ada mutasi')
    const lines = rows.map(mutationLine)
    const me = (await u.withToken((t) => apiOf(ctx).me(t)))?.data ?? {}
    lines.push(`Saldo akhir ${formatRupiah(me.saldo)}`)
    for (let i = 0; i < lines.length; i += 100) await send(ctx, lines.slice(i, i + 100).join('\n'))
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= CEK =================
async function cmdCek(ctx) {
  const target = normalizeNohp(ctx.args[0])
  if (!target) return send(ctx, 'Gunakan format: CEK.<nomor>')
  try {
    const u = await userApi(ctx)
    const d = (await u.withToken((t) => apiOf(ctx).trxLast(t, target)))?.data ?? {}
    if (!d.refid) return send(ctx, 'Transaksi tidak ditemukan')
    const st = d.status === 'success' ? 'Sukses' : d.status === 'failed' ? 'Gagal' : 'Pending'
    const sn = st === 'Sukses' ? d.sn || '' : ''
    const w = wib(d.created_at)
    const me = identityOf(ctx).user ?? {}
    return send(ctx, `@${w.tanggalPendek}\n${codeOf(me)} ${d.product_code}.${displayNohp(d.dest_number)} ${w.jam} ${st} SN: ${sn}`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= CEKMARKUP / CMP =================
async function cmdCekmarkup(ctx) {
  if (ctx.args.length < 2) return send(ctx, 'Gunakan format: CEKMARKUP.<kodeRS>.<pin>')
  const [kode] = ctx.args
  try {
    const u = await userApi(ctx)
    const d = (await u.withToken((t) => apiOf(ctx).downline(t, normCode(kode))))?.data ?? {}
    const mk = (await u.withToken((t) => apiOf(ctx).markups(t, normCode(kode))))?.data ?? {}
    return send(
      ctx,
      `Markup Downline\nNama: ${d.nama || '-'}\nKode: ${codeOf(d, normCode(kode))}\n` +
        `Markup Umum: ${formatRupiah(mk.general)}\nSaldo: ${formatRupiah(d.saldo)}\n` +
        `Catatan: markup umum belum tentu dipakai jika produk punya MP atau MP2.`
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdCmp(ctx) {
  if (ctx.args.length < 2) return send(ctx, 'Gunakan format: CMP.<kodeRS>.<produk>.<pin> atau CMP.<kodeRS>.<pin>')
  const [kode, produkRaw] = ctx.args
  try {
    const u = await userApi(ctx)
    if (ctx.args.length < 3) {
      const mk = (await u.withToken((t) => apiOf(ctx).markups(t, normCode(kode))))?.data ?? {}
      const d = (await u.withToken((t) => apiOf(ctx).downline(t, normCode(kode))))?.data ?? {}
      const products = mk.products ?? []
      if (!products.length && !mk.general) return send(ctx, `Tidak ada data. Saldo ${formatRupiah(d.saldo)}.`)
      const lines = ['Semua Markup', `${codeOf(d, normCode(kode))} ${d.nama || ''}`]
      if (mk.general) lines.push(`UMUM: ${formatRupiah(mk.general)}`)
      for (const p of products) lines.push(`${p.product_code}: ${formatRupiah(p.markup)}`)
      return send(ctx, lines.join('\n'))
    }
    const d = (await u.withToken((t) =>
      apiOf(ctx).downlinePrice(t, normCode(kode), normCode(produkRaw))
    ))?.data ?? {}
    let detail = {}
    if (!d.nama || !codeOf(d, '')) {
      try {
        detail = (await u.withToken((t) => apiOf(ctx).downline(t, normCode(kode))))?.data ?? {}
      } catch {
        detail = {}
      }
    }
    const sumber = d.source === 'mp' ? 'MP' : d.source === 'mp2' ? 'MP2' : 'Markup Umum'
    return send(
      ctx,
      `Markup Produk\nNama: ${d.nama || detail.nama || '-'}\nKode: ${codeOf(d, codeOf(detail, normCode(kode)))}\nProduk: ${normCode(produkRaw)}\n` +
        `Markup: ${formatRupiah(d.markup)}\nSumber: ${sumber}\nHarga Upline: ${formatRupiah(d.harga_upline)}\nHarga Downline: ${formatRupiah(d.harga_downline)}`
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= AWA / HWA / LIST =================
async function cmdAwa(ctx) {
  if (ctx.args.length < 2) return send(ctx, 'Gunakan format: AWA.<nomor>.<pin>')
  const [nohpRaw, pin] = ctx.args
  const phone = normalizeNohp(nohpRaw)
  if (!phone) return send(ctx, 'Nomor tidak valid')
  try {
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).addPhone(t, { phone, pin }))
    return send(ctx, `Nomor ${displayNohp(phone)} ditambahkan ke akun Anda.`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdHwa(ctx) {
  if (ctx.args.length < 2) return send(ctx, 'Gunakan format: HWA.<nomor>.<pin>')
  const [nohpRaw, pin] = ctx.args
  const phone = normalizeNohp(nohpRaw)
  if (!phone) return send(ctx, 'Nomor tidak valid')
  try {
    const u = await userApi(ctx)
    await u.withToken((t) => apiOf(ctx).removePhone(t, { phone, pin }))
    return send(ctx, `Nomor ${displayNohp(phone)} dihapus.`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdList(ctx) {
  try {
    const u = await userApi(ctx)
    const d = (await u.withToken((t) => apiOf(ctx).phones(t)))?.data ?? {}
    const me = identityOf(ctx).user ?? {}
    const all = [d.primary, ...(d.numbers ?? [])].filter(Boolean)
    const uniq = [...new Set(all.map(displayNohp))]
    return send(ctx, `LIST ${codeOf(me)}-${me.nama || '-'}:\n${uniq.join('\n')}`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= K =================
async function cmdK(ctx) {
  const pesan = String(ctx.args[0] ?? '')
  if (!pesan.trim()) return send(ctx, 'Gunakan format: K.<pesan>')
  const me = identityOf(ctx).user ?? {}
  const owners = ctx.owners?.length ? ctx.owners : []
  if (!owners.length) return send(ctx, 'Owner belum diatur')
  const body =
    `*Pesan Mitra*\n` +
    `Kode: ${codeOf(me)}\n` +
    `Nama: ${me.nama || '-'}\n` +
    `Nomor: ${displayNohp(me.phone || identityOf(ctx).nohp || '')}\n` +
    `Pesan: "${pesan}"`
  for (const o of owners) await sendTo(ctx, toJid(o), body)
  return send(ctx, `Pesan Anda telah kami teruskan ke owner.\n\nID: ${codeOf(me)}\nPesan: "${pesan}"\n\nMohon tunggu tanggapan dari owner.`)
}

// ================= BELI =================
async function submitOrder(ctx, kodeRaw, tujuanRaw) {
  const kode = normCode(kodeRaw)
  const tujuan = normalizeNohp(tujuanRaw)
  if (!tujuan) return send(ctx, 'Nomor tujuan tidak valid')
  try {
    const u = await userApi(ctx)
    const d = (await u.withToken((t) =>
      apiOf(ctx).order(t, { product_code: kode, dest_number: tujuan, ref_id_custom: orderRef() })
    ))?.data ?? {}
    const at = new Date()
    const saldo = Number(d.saldo_after) || 0
    if (d.status === 'success') {
      return send(
        ctx,
        formatOrderStatus({
          kode,
          tujuan: displayNohp(tujuan),
          status: 'sukses',
          sn: d.sn || '',
          harga: d.harga_final,
          saldo,
          at,
        })
      )
    }
    if (d.status === 'failed') {
      return send(
        ctx,
        formatOrderStatus({
          kode,
          tujuan: displayNohp(tujuan),
          status: 'gagal',
          detail: cleanSupplierReason(d.message || '', { forMitra: true }),
          harga: d.harga_final,
          saldo,
          at,
        })
      )
    }
    if (d.status === 'queued') return send(ctx, `${kode}.${displayNohp(tujuan)} antrean penuh, akan diproses otomatis.`)
    return send(
      ctx,
      formatOrderStatus({
        kode,
        tujuan: displayNohp(tujuan),
        status: 'proses',
        idTrx: d.refid || '',
        harga: d.harga_final,
        saldo,
        at,
      })
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdBeli(ctx) {
  if (ctx.args.length < 2) return send(ctx, 'Gunakan format: <produk>.<nomor>.<pin>')
  return submitOrder(ctx, ctx.args[0], ctx.args[1])
}

export async function tryPusatDirectOrderIcs(ctx) {
  const text = ctx.rawText
  if (!text) return false
  // Shorthand: KODE.TUJUAN[.PIN] / KODE TUJUAN[.PIN]; hanya bila produk ada di ICS.
  const m = String(text).trim().match(/^([A-Za-z0-9]+)[.\s]+(\+?\d[\d\s-]{6,})(?:[.\s]+\d{4,6})?$/)
  if (!m) return false
  try {
    const u = await userApi(ctx)
    const res = await u.withToken((t) => apiOf(ctx).products(t, { q: m[1].toUpperCase(), limit: 100 }))
    const found = (res?.data?.products ?? []).some((p) => p.product_code === m[1].toUpperCase())
    if (!found) return false
  } catch {
    return false
  }
  await submitOrder(ctx, m[1], m[2])
  return true
}

// ================= DEPOSIT =================
const DEPRECATED_METHODS = new Set(['qris', 'qrisv2'])
function depositList(data) {
  if (Array.isArray(data)) return data
  return data?.methods ?? data?.banks ?? data?.bank_methods ?? []
}
function methodCode(m) {
  return String(m?.code ?? m?.bank_code ?? '').toLowerCase()
}
function methodName(m) {
  return String(m?.bank_name ?? m?.nama ?? m?.code ?? m?.bank_code ?? '').trim()
}
function methodAccountNo(m) {
  return String(m?.account_number ?? m?.account_no ?? '').trim()
}
function filterDepositMethods(methods) {
  return (Array.isArray(methods) ? methods : []).filter(
    (m) => !DEPRECATED_METHODS.has(methodCode(m)) && String(m?.type ?? '').toUpperCase() !== 'QRIS'
  )
}

function buatText(d) {
  const created = wib(d.created_at || new Date())
  const total = Number(d.amount ?? d.transfer_amount) || 0
  const bank = String(d.bank_name || d.bank_code || d.method || 'BANK').toUpperCase()
  const no = String(d.account_no || '')
  const an = String(d.account_name || '')
  const exp = d.expires_at ? wib(d.expires_at) : null
  const refid = d.refid || d.ref_id_custom || d.ics_reference || ''
  const lines = [
    `Tiket ${refid}`,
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
  const args = ctx.args
  try {
    const u = await userApi(ctx)
    // TIKET.<id>
    if (args.length && /[A-Za-z]/.test(String(args[0]))) {
      const refid = String(args[0]).trim().toUpperCase()
      const d = (await u.withToken((t) => apiOf(ctx).depositStatus(t, refid)))?.data ?? {}
      const created = wib(d.created_at)
      const total = Number(d.amount ?? d.transfer_amount) || 0
      const unique = d.unique_code == null ? null : Number(d.unique_code)
      const base = Number(d.base_amount ?? (unique == null ? total : total - unique)) || 0
      const unik = Math.max(0, unique ?? total - base)
      const rek = [d.bank_name || d.bank_code || 'BANK', d.account_no].filter(Boolean).join(' ')
      return send(
        ctx,
        `Tiket ${d.refid || refid}\nStatus: ${d.status}\nNominal: ${formatRupiah(base)} + kode ${unik} = ${formatRupiah(total)}\n` +
          `Rekening: ${rek}\nDibuat: ${created.tanggal} ${created.jamDetik} WIB`
      )
    }
    if (!args.length) {
      const res = await u.withToken((t) => apiOf(ctx).depositBankMethods(t))
      const methods = filterDepositMethods(depositList(res?.data))
      let pending = []
      try {
        const dep = await u.withToken((t) => apiOf(ctx).deposits(t, { status: 'unpaid' }))
        pending = depositList(dep?.data).filter((d) => ['unpaid', 'pending'].includes(String(d.status)))
      } catch {
        // Daftar tiket pending gagal diambil: metode bank tetap ditampilkan.
      }
      const body = []
      if (methods.length) {
        body.push('Metode deposit')
        for (const m of methods) body.push(`- ${methodName(m)} ${methodAccountNo(m)}`.trimEnd())
        const aN = methods.find((m) => m.account_name)?.account_name
        if (aN) body.push(`A/n ${aN}`)
      } else body.push('Belum ada metode deposit tersedia')
      if (pending.length) {
        body.push('')
        body.push('Deposit menunggu pembayaran:')
        for (const t of pending) {
          const exp = t.expires_at ? ` (s/d ${wib(t.expires_at).tanggal} ${wib(t.expires_at).jam})` : ''
          body.push(`- ${t.refid} ${formatRupiah(t.amount ?? t.transfer_amount)}${exp}`)
        }
        body.push('Lunasi transfer tersebut, atau batalkan dengan: BATAL.TIKET')
      }
      body.push('')
      body.push('Buat tiket: TIKET.<jmlh>.<bank>')
      return send(ctx, body.join('\n'))
    }
    const amount = parseNumber(args[0])
    const method = String(args[1] ?? '').toLowerCase().trim()
    const malformed = args.length >= 2 && /^\d+$/.test(args[0] ?? '') && /^\d+$/.test(args[1] ?? '')
    if (!Number.isInteger(amount) || amount <= 0 || malformed) {
      return send(
        ctx,
        malformed
          ? 'Format nominal salah. Titik ribuan harus 3 digit per grup (10.000 / 1.000.000), atau tanpa titik (100000). Contoh: TIKET.10.000.bca'
          : 'Nominal deposit tidak valid.'
      )
    }
    if (!method) return send(ctx, 'Gunakan format: TIKET.<jmlh>.<bank>')
    if (DEPRECATED_METHODS.has(method)) {
      return send(ctx, 'Metode QRIS sudah tidak tersedia. Ketik TIKET untuk daftar metode.')
    }
    const res = await u.withToken((t) => apiOf(ctx).depositBankMethods(t))
    const def = filterDepositMethods(depositList(res?.data)).find((m) => methodCode(m) === method)
    if (!def) return send(ctx, 'Metode deposit tidak tersedia. Ketik TIKET untuk daftar metode.')
    const min = Math.max(1000, Number(def.min_amount) || 0)
    const max = Number(def.max_amount) || 0
    if (amount < min) return send(ctx, `Nominal minimal deposit ${method} Rp${formatRupiah(min)}.`)
    if (max > 0 && amount > max) return send(ctx, `Nominal maksimal deposit ${method} Rp${formatRupiah(max)}.`)
    const d = (await u.withToken((t) =>
      apiOf(ctx).createDeposit(t, { method, amount, ref_id_custom: depositRef(method) })
    ))?.data ?? {}
    return send(ctx, buatText({ ...d, created_at: d.created_at || new Date().toISOString() }))
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

async function cmdBatalTiket(ctx) {
  if (String(ctx.args[0] ?? '').toLowerCase() !== 'tiket') {
    return send(ctx, 'Gunakan format: BATAL.TIKET atau BATAL.TIKET.<id>')
  }
  const refid = String(ctx.args[1] ?? '').trim().toUpperCase()
  try {
    const u = await userApi(ctx)
    let targets = [refid]
    if (!refid) {
      const dep = await u.withToken((t) => apiOf(ctx).deposits(t, { status: 'unpaid' }))
      targets = depositList(dep?.data)
        .filter((d) => ['unpaid', 'pending'].includes(String(d.status)))
        .map((d) => d.refid)
        .filter(Boolean)
      if (!targets.length) return send(ctx, 'Tidak ada tiket pending untuk dibatalkan.')
    }
    for (const id of targets) await u.withToken((t) => apiOf(ctx).cancelDeposit(t, id))
    return send(ctx, targets.length > 1 ? `Tiket deposit dibatalkan: ${targets.join(', ')}` : `Tiket deposit ${targets[0]} dibatalkan.`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= WD (owner, setting tukar komisi uplink) =================
async function cmdWd(ctx) {
  if (!isOwner(ctx)) return send(ctx, OWNER_ONLY)
  const actor = normalizeNohp(ctx.actorPhone ?? ctx.event?.key?.remoteJid?.split('@')[0] ?? '')
  const [key, ...valParts] = ctx.args
  try {
    if (!key) {
      const d = (await apiOf(ctx).ownerWdSettings({ actor_phone: actor }))?.data ?? {}
      return send(
        ctx,
        `*Setting tukar komisi uplink*\n` +
          `wd_min: Rp${formatRupiah(d.wd_min)}\n` +
          `wd_fee: Rp${formatRupiah(d.wd_fee)}\n\n` +
          `Ubah: WD.MIN.NOMINAL | WD.FEE.NOMINAL`
      )
    }
    const val = parseNumber(valParts.join(''))
    if (!Number.isInteger(val) || val < 0) return send(ctx, 'Nilai tidak valid')
    const map = { min: 'wd_min', fee: 'wd_fee' }
    const setting = map[String(key).toLowerCase()]
    if (!setting) return send(ctx, 'Kunci tidak dikenal. Pakai MIN/FEE')
    const d = (await apiOf(ctx).ownerUpdateWdSettings({ actor_phone: actor, [setting]: val }))?.data ?? {}
    return send(ctx, `Setting ${setting} diubah menjadi Rp${formatRupiah(d[setting] ?? val)}.`)
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= LAPPUSAT =================
async function cmdLappusat(ctx) {
  if (!isOwner(ctx)) return send(ctx, OWNER_ONLY)
  const range = parseRange(ctx.args[0])
  const actor = normalizeNohp(ctx.actorPhone ?? ctx.event?.key?.remoteJid?.split('@')[0] ?? '')
  try {
    const d = (await apiOf(ctx).ownerReports({ from: range.from, to: range.to, actor_phone: actor }))?.data ?? {}
    const s = d.summary ?? {}
    const accts = (d.accounts ?? []).map(
      (a) => `- ${codeOf(a, '')} ${a.nama}: trx ${a.trx_count}, omzet ${formatRupiah(a.omzet)}, komisi ${formatRupiah(a.komisi)}`
    )
    return send(
      ctx,
      `*Laporan Bot ${range.label}*\n` +
        `Trx: ${s.trx_count ?? 0} Omzet: ${formatRupiah(s.omzet)} Modal: ${formatRupiah(s.modal)} Komisi: ${formatRupiah(s.komisi)}\n` +
        `Sukses: ${s.success ?? 0} Gagal: ${s.failed ?? 0}\n\n*Per akun*\n${accts.join('\n') || '-'}`
    )
  } catch (err) {
    return send(ctx, errorText(err))
  }
}

// ================= dispatch =================
const menu = (key) => (ctx) => cmdMenu(ctx, key)

const HANDLERS = {
  menu: menu('format'),
  all: menu('format'),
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
  ref: cmdRef,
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
  mg: cmdGlobal,
  delmg: cmdDelGlobal,
  mp2f: cmdPrefix,
  delmp2f: cmdDelPrefix,
  a: statusHandler('A'),
  na: statusHandler('NA'),
  rpin: cmdRpin,
  un: cmdUn,
  gp: cmdGp,
  add: (ctx) => transferHandler(ctx, false),
  trans: (ctx) => transferHandler(ctx, true),
  bataltrans: cmdBatalTrans,
  topup: (ctx) => cmdOwnerBalance(ctx, 'add'),
  ksal: (ctx) => cmdOwnerBalance(ctx, 'sub'),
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
  wd: cmdWd,
  lappusat: cmdLappusat,
}

export function isPusatCommandIcs(cmd) {
  return Boolean(cmd && HANDLERS[String(cmd).toLowerCase()])
}

export function listPusatCommandNamesIcs() {
  return Object.keys(HANDLERS)
}

export async function handlePusatCommandIcs(ctx) {
  const handler = HANDLERS[String(ctx.cmd ?? '').toLowerCase()]
  if (!handler) return false
  await handler(ctx)
  return true
}
