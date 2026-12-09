import { config } from '../config.js'
import { ics } from '../ics.js'
import { getIcsDb } from './db.js'
import { decryptToken } from './tokenStore.js'
import { isCndCode } from '../db.js'

// Katalog Bot Pusat: harga = `price` dari GET /bot/products (= modal_bot).
// Global & identik untuk semua uplink → satu tarikan token service, cache.
// Markup/harga jual per rantai dihitung saat order (lihat pricing.js).

// Satu handle katalog bot per proses (sama seperti katalog tenant).
let botDb = null
let lastSynced = 0
let inflight = null
let cooldownUntil = 0

const DEFAULT_TTL_MS = 60_000

function ensureBotDb() {
  return getIcsDb(config.icsUsersPath)
}

export function resetBotCatalogCache() {
  lastSynced = 0
  inflight = null
  cooldownUntil = 0
}

// Pilih token service untuk katalog: token uplink pertama yang masih bisa
// didekripsi. Di produksi dipakai satu token akun owner/uplink designated
// (PRD #2.2). Bila tidak ada, katalog kosong.
async function tokenForCatalog() {
  const db = ensureBotDb()
  const users = db.raw.prepare(`SELECT ics_user_id, token_ref FROM ics_users WHERE aktif = 1 AND token_ref != ''`).all()
  for (const u of users) {
    const t = decryptToken(u.token_ref)
    if (t) return t
  }
  return ''
}

function normalizeRow(p) {
  const stok = Number(p?.stock ?? p?.stok ?? 0)
  const status = p?.status === 'empty' ? 'empty' : stok > 0 ? 'available' : 'empty'
  return {
    kode: String(p?.code ?? p?.kode_produk ?? ''),
    nama: p?.name ?? p?.nama_produk ?? '',
    hargaModal: Number(p?.price ?? p?.harga_modal ?? 0),
    kategori: String(p?.type ?? p?.tipe ?? '').trim().toUpperCase(),
    status,
    stok,
  }
}

export async function syncBotCatalog({ now = () => Date.now(), token } = {}) {
  if (inflight) return inflight
  const run = (async () => {
    const t = token ?? (await tokenForCatalog())
    if (!t) throw new Error('katalog bot: tidak ada token service terhubung')
    const res = await ics.bot.products(config.icsBaseUrl, t)
    const data = res?.data ?? []
    const all = Array.isArray(data) ? data : []
    const rows = all.map(normalizeRow).filter((p) => p.kode)
    const db = ensureBotDb()
    db.tx(() => {
      const active = new Set()
      for (const p of rows) {
        // CND ikut (perlakuan sama), sentinel stok 9999 tetap disimpan.
        active.add(p.kode)
        db.upsertBotKatalog(p)
      }
      db.markBotKatalogRemoved(active)
    })
    const at = now()
    db.setBotKatalogSyncedAt(at)
    lastSynced = at
    cooldownUntil = 0
    return {
      total: rows.length,
      available: rows.filter((p) => p.status === 'available').length,
      syncedAt: at,
    }
  })()
  inflight = run
  try {
    return await run
  } finally {
    if (inflight === run) inflight = null
  }
}

export async function ensureFreshBotCatalog({ ttlMs = DEFAULT_TTL_MS, token, now = () => Date.now(), wait = true } = {}) {
  const db = ensureBotDb()
  const at = now()
  if (cooldownUntil > at) return { synced: false, fresh: false }
  const last = Math.max(db.botKatalogSyncedAt(), lastSynced)
  if (last > 0 && at - last < ttlMs) return { synced: false, fresh: true }
  if (!wait && inflight) return { synced: false, fresh: false, pending: true }
  try {
    const stats = await syncBotCatalog({ now, token })
    return { synced: true, fresh: true, ...stats }
  } catch (err) {
    cooldownUntil = at + 5_000
    return { synced: false, fresh: false, error: err }
  }
}

export function botCatalogIndex() {
  return { db: ensureBotDb(), list: (q) => ensureBotDb().listBotKatalog(q) }
}

export { isCndCode }
