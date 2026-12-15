import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'jaringan-markup-'))
const { openDb } = await import('../src/db.js')
const { buildAncestors } = await import('../src/icsuser/order.js')
const { priceBreakdown } = await import('../src/icsuser/pricing.js')

const db = openDb(join(dir, 'puat.sqlite'))
const U = db.createAgen({ nama: 'Uplink', kota: '', nohp: '08100', seniorId: null, markup: 0, pin: '1234' })
const A = db.createAgen({ nama: 'A', kota: '', nohp: '08111', seniorId: U.id, markup: 1000, pin: '1234' })
const B = db.createAgen({ nama: 'B', kota: '', nohp: '08122', seniorId: A.id, markup: 500, pin: '1234' })

const MODAL = 46000
const KODE = 'XDA13'
const price = (agenId, kode = KODE) => priceBreakdown(MODAL, buildAncestors(db, agenId, kode)).hargaFinal
const reset = () => {
  db.setJaringanMarkup(U.id, KODE, 0)
  db.setJaringanMarkup(A.id, KODE, 0)
}

test('tanpa markup jaringan: A 47000 (markup 1000), B 47500 (1000+500)', () => {
  reset()
  assert.equal(price(A.id), 47000)
  assert.equal(price(B.id), 47500)
})

test('uplink set per-produk +500: menimpa DAFTAR A → A 46500, B 47000', () => {
  reset()
  db.setJaringanMarkup(U.id, KODE, 500)
  assert.equal(price(A.id), 46500)
  assert.equal(price(B.id), 47000) // edge U->A 500 + edge A->B 500
})

test('A set per-produk +1000: B 47500, A sendiri tetap 46500', () => {
  reset()
  db.setJaringanMarkup(U.id, KODE, 500)
  db.setJaringanMarkup(A.id, KODE, 1000)
  assert.equal(price(A.id), 46500)
  assert.equal(price(B.id), 47500) // edge U->A 500 + edge A->B 1000
})

test('markup jaringan tidak bocor ke produk lain', () => {
  reset()
  db.setJaringanMarkup(U.id, KODE, 500)
  db.setJaringanMarkup(A.id, KODE, 1000)
  assert.equal(price(A.id, 'LAIN'), 47000) // DAFTAR 1000
  assert.equal(price(B.id, 'LAIN'), 47500) // 1000 + 500
})

test('MARKUP 0 menghapus override, kembali ke markup DAFTAR', () => {
  reset()
  db.setJaringanMarkup(U.id, KODE, 500)
  db.setJaringanMarkup(A.id, KODE, 1000)
  db.setJaringanMarkup(A.id, KODE, 0)
  assert.equal(price(B.id), 47000) // edge A->B kembali 500 (DAFTAR), U tetap 500
})

test('priceWithNodes (kubu penyewa) memakai edge override yang sama', () => {
  reset()
  db.setJaringanMarkup(U.id, KODE, 500)
  const nodes = db.chain(B.id)
  const net = db.jaringanMarkupMap(nodes.map((n) => n.id), KODE)
  const p = db.priceWithNodes(
    { kode: KODE, nama: 'X', harga_modal: MODAL, markup: null, status_supplier: 'available' },
    nodes,
    net
  )
  assert.equal(p.markupTotal, 1000) // 500 (U) + 500 (B DAFTAR)
  assert.equal(p.hargaEfektif, 47000)
})
