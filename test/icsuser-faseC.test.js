import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'icsuser-faseC-'))
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')

const { getIcsDb } = await import('../src/icsuser/db.js')
const { syncBotCatalog, ensureFreshBotCatalog, resetBotCatalogCache } = await import('../src/icsuser/catalog.js')
const { priceBreakdown, splitMarkup, resolveBotPrice, snapshotChain } = await import('../src/icsuser/pricing.js')
const { encryptToken } = await import('../src/icsuser/tokenStore.js')

test('syncBotCatalog: harga = price (modal_bot), label status, CND ikut', async () => {
  const db = getIcsDb(process.env.ICS_USERS_PATH)
  db.upsertUser({ icsUserId: 'U1', nohp: '0811', pinHash: 'h', tokenRef: encryptToken('jwt-abc') })

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        success: true,
        data: [
          { code: 'XDA10', name: 'Pulsa 10', price: 9500, status: 'available', stock: 5, type: 'xda' },
          { code: 'XDA0', name: 'Kosong', price: 4000, status: 'empty', stock: 0, type: 'xda' },
          { code: 'CND1', name: 'Paket CND', price: 1000, status: 'available', stock: 9999, type: 'cnd' },
        ],
      }),
  })
  resetBotCatalogCache()
  const stats = await syncBotCatalog()
  assert.equal(stats.total, 3)
  assert.equal(stats.available, 2)

  const p = db.getBotKatalog('XDA10')
  assert.equal(p.harga_modal, 9500)
  assert.equal(p.status_supplier, 'available')
  // CND ikut, sentinel 9999 tersimpan apa adanya
  const cnd = db.getBotKatalog('CND1')
  assert.equal(cnd.stok, 9999)
  // empty → stok 0
  assert.equal(db.getBotKatalog('XDA0').status_supplier, 'empty')
})

test('syncBotCatalog: produk hilang → removed', async () => {
  const db = getIcsDb(process.env.ICS_USERS_PATH)
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ success: true, data: [{ code: 'XDA10', name: 'Pulsa 10', price: 9000, status: 'available', stock: 5 }] }),
  })
  resetBotCatalogCache()
  const stats = await syncBotCatalog()
  assert.equal(stats.total, 1)
  assert.equal(db.getBotKatalog('CND1').status_supplier, 'removed')
})

test('syncBotCatalog: tanpa token → error jelas', async () => {
  const db = getIcsDb(process.env.ICS_USERS_PATH)
  db.raw.prepare(`DELETE FROM ics_users`).run()
  resetBotCatalogCache()
  await assert.rejects(() => syncBotCatalog(), /token service/)
})

test('ensureFreshBotCatalog: TTL mencegah tarikan ulang', async () => {
  const db = getIcsDb(process.env.ICS_USERS_PATH)
  db.upsertUser({ icsUserId: 'U1', nohp: '0811', pinHash: 'h', tokenRef: encryptToken('jwt-abc') })
  let calls = 0
  globalThis.fetch = async () => {
    calls++
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: [{ code: 'A', name: 'A', price: 100, status: 'available', stock: 1 }] }) }
  }
  resetBotCatalogCache()
  db.raw.prepare(`DELETE FROM bot_katalog_meta`).run()
  const a = await ensureFreshBotCatalog({ ttlMs: 60_000 })
  assert.equal(a.synced, true)
  const b = await ensureFreshBotCatalog({ ttlMs: 60_000 })
  assert.equal(b.fresh, true)
  assert.equal(b.synced, false)
  assert.equal(calls, 1)
})

test('pricing: modal + markup rantai, split profit U vs komisi', () => {
  const ancestors = [
    { kode: 'RS2', markup: 500, isUplink: false }, // downline senior
    { kode: 'RS1', markup: 1000, isUplink: false }, // downline senior
    { kode: 'USR', markup: 2000, isUplink: true }, // uplink
  ]
  const b = priceBreakdown(9500, ancestors)
  assert.equal(b.modalBot, 9500)
  assert.equal(b.profitU, 2000)
  assert.equal(b.komisi, 1500)
  assert.equal(b.markupTotal, 3500)
  assert.equal(b.hargaFinal, 13000)
  assert.deepEqual(b.komisiDetail, [
    { kode: 'RS2', nominal: 500 },
    { kode: 'RS1', nominal: 1000 },
  ])
})

test('pricing: splitMarkup abaikan markup 0/negatif', () => {
  const s = splitMarkup([{ kode: 'A', markup: 0 }, { kode: 'B', markup: -5, isUplink: true }])
  assert.equal(s.markupTotal, 0)
})

test('pricing: resolveBotPrice dari katalog db + snapshot', () => {
  const db = getIcsDb(process.env.ICS_USERS_PATH)
  db.upsertBotKatalog({ kode: 'P1', nama: 'P', hargaModal: 5000, kategori: 'X', status: 'available', stok: 3 })
  const r = resolveBotPrice(db, 'P1', [{ kode: 'U', markup: 1000, isUplink: true }])
  assert.ok(r.ok)
  assert.equal(r.modalBot, 5000)
  assert.equal(r.hargaFinal, 6000)
  const snap = snapshotChain([{ kode: 'U', markup: 1000, isUplink: true }])
  assert.deepEqual(snap, [{ kode: 'U', markup: 1000, is_uplink: 1 }])
  assert.equal(resolveBotPrice(db, 'NOPE', []).ok, false)
})
