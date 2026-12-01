import { existsSync, readdirSync } from 'node:fs'
import { openDb, openKatalogDb, isCndCode } from './db.js'
import { ics } from './ics.js'
import { config, sessionPath } from './config.js'

// Satu file katalog dipakai semua sesi, satu tarikan per TTL/cron. Markup tetap
// milik tiap sesi (tabel `produk` sesi).
let katalogDb = null
let lastSynced = 0
let inflight = null
let cooldownUntil = 0

export function resolveCatalogTtlMs(explicit) {
  if (explicit !== undefined) return Math.max(0, Number(explicit) || 0)
  if (process.env.PRODUCT_CACHE_TTL_SEC !== undefined && process.env.PRODUCT_CACHE_TTL_SEC !== '') {
    return Math.max(0, Number(process.env.PRODUCT_CACHE_TTL_SEC) * 1000)
  }
  const isTest = Boolean(process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test')
  if (isTest) return 0
  return Math.max(0, Number(config.productCacheTtlSec ?? 15) * 1000)
}

export function resolveSyncIntervalMs(explicit) {
  if (explicit !== undefined) return Math.max(0, Number(explicit) || 0)
  if (process.env.SYNC_INTERVAL_MIN !== undefined && process.env.SYNC_INTERVAL_MIN !== '') {
    return Math.max(0, Number(process.env.SYNC_INTERVAL_MIN) * 60_000)
  }
  return Math.max(0, Number(config.syncIntervalMin ?? 5) * 60_000)
}

export function getLastSyncAt() {
  return lastSynced || katalog()?.katalogSyncedAt() || 0
}

export function resetCatalogCache() {
  lastSynced = 0
  inflight = null
  cooldownUntil = 0
}

function katalog() {
  if (katalogDb?.isOpen?.()) return katalogDb
  try {
    katalogDb?.close()
  } catch {
    // sudah tertutup
  }
  katalogDb = openKatalogDb(config.katalogPath)
  return katalogDb
}

// Produk CND (paket ribuan/token) tidak masuk database: bot fokus akrab dulu.
// Setelah grup CH pindah ke `type`, `tipe` (nama paket) TIDAK boleh dipakai
// mendeteksi CND — banyak paket XL memakai `tipe` bebas seperti "Combo".
export function isCnd(p) {
  return String(p?.type ?? '').toUpperCase().includes('CND') || isCndCode(p?.kode_produk ?? p?.code)
}

function normalizeRow(p) {
  const status = p?.gangguan === 1 ? 'gangguan' : p?.status === 'empty' ? 'empty' : 'available'
  return {
    kode: String(p?.kode_produk ?? p?.code ?? ''),
    nama: p?.nama_produk ?? p?.name ?? '',
    hargaModal: Number(p?.harga_final ?? p?.price ?? 0),
    // Grup CH memakai `type` (xda, sm, ax, ...) supaya downline bisa cari
    // berdasarkan operator/jenis. `tipe` ICS hanya nama paket (AKRAB, dst).
    kategori: String(p?.type ?? p?.tipe ?? '').trim().toUpperCase(),
    status,
    stok: Number(p?.stok ?? p?.stock ?? 0),
  }
}

// Satu tarikan ICS untuk semua sesi. Concurrent callers share one request.
export async function syncCatalog(kb = katalog(), { now = () => Date.now(), apiKey, saveKey = false } = {}) {
  if (inflight) return inflight
  const run = (async () => {
    const res = await ics.catalogPublic(config.icsBaseUrl, { apiKey })
    const data = res?.data ?? {}
    // Katalog publik memakai bentuk yang sama dengan respons lama (data = array).
    const all = Array.isArray(data)
      ? data
      : [...(Array.isArray(data.ready) ? data.ready : []), ...(Array.isArray(data.empty) ? data.empty : [])]
    const rows = all.filter((p) => !isCnd(p)).map(normalizeRow).filter((p) => p.kode)

    let removed = 0
    let purged = 0
    kb.tx(() => {
      const activeCodes = new Set()
      for (const p of rows) {
        activeCodes.add(p.kode)
        kb.upsertKatalog(p)
      }
      if (activeCodes.size > 0) removed = kb.markKatalogRemoved(activeCodes)
      purged = kb.pruneKatalogCnd()
    })
    const at = now()
    kb.setKatalogSyncedAt(at)
    lastSynced = at
    cooldownUntil = 0
    return {
      total: rows.length,
      available: rows.filter((p) => p.status === 'available').length,
      removed,
      purged,
    }
  })()
  inflight = run
  try {
    return await run
  } finally {
    if (inflight === run) inflight = null
  }
}

// TTL global. `ttlMs` eksplisit berlaku apa adanya; 0 = selalu tarik.
export async function ensureFreshCatalog(db, opts = {}) {
  const { ttlMs, logger, sessionId, now = () => Date.now(), syncMirrors = true, wait = true } = opts
  let kb = katalog()
  const at = now()
  const effectiveTtl = ttlMs !== undefined ? Math.max(0, Number(ttlMs) || 0) : resolveCatalogTtlMs()

  if (cooldownUntil > at) return { synced: false, fresh: false }
  // Handle katalog bisa sudah ditutup `openDb` lain (proses/test membuka sesi
  // baru). Buka ulang file yang sama sebelum dipakai.
  if (!kb.isOpen?.()) {
    kb = katalog()
    if (!kb.isOpen()) return { synced: false, fresh: false, error: new Error('katalog tidak bisa dibuka') }
  }
  const last = Math.max(kb.katalogSyncedAt(), lastSynced)
  if (last > 0 && at - last < effectiveTtl) return { synced: false, fresh: true }

  // Sudah ada tarikan berjalan: jangan antre di jalur pesan (bisa puluhan detik).
  // Pakai katalog lama sekarang; tarikan itu akan menyegarkan sebelum TTL habis.
  if (!wait && inflight) return { synced: false, fresh: false, pending: true }

  try {
    const t0 = Date.now()
    const stats = await syncCatalog(kb, { now })
    // Cermin bisa lambat (buka semua sesi): tidak perlu menahan balasan user.
    if (syncMirrors) setImmediate(() => refreshAllMirrors(logger))
    logger?.info?.(
      `[cache-sync] ${sessionId ?? 'katalog'}: ${stats.total} produk (${stats.available} online, ${stats.removed} removed) dalam ${Date.now() - t0}ms`,
      { sessionId, ...stats }
    )
    return { synced: true, fresh: true, ...stats }
  } catch (err) {
    const waitSec = Number(String(err?.message ?? '').match(/(\d+)\s*(detik|second)/i)?.[1]) || 5
    cooldownUntil = now() + waitSec * 1000
    logger?.warn?.(`[cache-sync] ${sessionId ?? 'katalog'} gagal, pakai katalog lama: ${err?.message}`, {
      sessionId,
      err: err?.message,
    })
    return { synced: false, fresh: false, error: err }
  }
}

// Cermin harga/status ke tabel `produk` sesi (hanya baris yang sudah ada,
// yaitu yang menyimpan markup). Best-effort: sesi rusak tidak menghentikan sync.
function refreshAllMirrors(logger) {
  for (const id of allSessionIds()) {
    refreshMirror(id, logger)
  }
}

function allSessionIds() {
  try {
    return readdirSync(config.sessionDir)
      .filter((f) => f.endsWith('.sqlite'))
      .map((f) => f.slice(0, -'.sqlite'.length))
  } catch {
    return []
  }
}

// Cron: satu tarikan global, bukan N tarikan per sesi.
// Log hanya ditulis setelah cermin selesai, dan cerminnya dipecah per sesi supaya
// socket WhatsApp sempat memproses pesan di antaranya.
export async function syncAllSessions(logger, sessionIds = []) {
  try {
    const t0 = Date.now()
    const stats = await syncCatalog(katalog())
    await refreshAllMirrorsAsync(logger)
    logger?.info?.(
      `[cron-sync] katalog global: ${stats.total} produk (${stats.available} online, ${stats.removed} removed) dalam ${Date.now() - t0}ms`,
      { ...stats, sessions: sessionIds.length }
    )
    return [{ sessionId: 'global', ...stats }]
  } catch (err) {
    logger?.warn?.(`[cron-sync] katalog global gagal: ${err?.message}`, { err: err?.message })
    return [{ sessionId: 'global', error: err?.message }]
  }
}

async function refreshAllMirrorsAsync(logger) {
  for (const id of allSessionIds()) {
    await new Promise((r) => setImmediate(r))
    refreshMirror(id, logger)
  }
}

function refreshMirror(id, logger) {
  const path = sessionPath(id)
  if (!existsSync(path)) return
  try {
    const db = openDb(path)
    try {
      db.refreshProdukMirror()
    } finally {
      db.close()
    }
  } catch (err) {
    logger?.warn?.(`[mirror] ${id} gagal: ${err?.message}`, { sessionId: id, err: err?.message })
  }
}

// Sesi yang punya API key (order butuh key; katalog tidak).
export function syncableSessions(sessionIds) {
  return sessionIds.filter((id) => {
    const path = sessionPath(id)
    if (!existsSync(path)) return false
    const db = openDb(path)
    try {
      return Boolean(db.getSetting('ics_apikey'))
    } finally {
      db.close()
    }
  })
}

export function startCatalogSyncCron(logger, getSessionIds, { intervalMs } = {}) {
  const everyMs = resolveSyncIntervalMs(intervalMs)
  if (everyMs <= 0) return { stop: () => {} }

  let running = false
  const timer = setInterval(async () => {
    if (running) return
    running = true
    try {
      await syncAllSessions(logger, getSessionIds())
    } finally {
      running = false
    }
  }, everyMs)
  timer.unref?.()
  logger?.info?.(
    `[cron-sync] aktif (interval ${Math.round(everyMs / 60_000)} menit, cache TTL ${Math.round(resolveCatalogTtlMs() / 1000)} dtk)`
  )
  return { stop: () => clearInterval(timer) }
}
