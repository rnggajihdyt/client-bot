// TUKAR = tukar komisi uplink menjadi saldo di ICS (US-007/US-011). Uplink saja,
// dari komisi (bukan saldo bot). Nominal di-hold lebih dulu, saldo ICS dikredit
// lewat `POST /bot/profit/convert` (refid = id tukar, idempoten di ICS), lalu
// komisi didebit dan hold ditutup `settled`. Bila kredit gagal, hold dilepas dan
// baris dihapus; mengulang TUKAR memakai id (dan refid) yang sama sehingga ICS
// menganggapnya permintaan ulang, bukan kredit kedua. Fee dibekukan saat tukar.
import { formatRupiah } from '../money.js'
import { ensureBotSchema, profitAvailable } from './ledger.js'

export function wdSettings(db) {
  const num = (k, d) => {
    const n = Number(db.getSetting?.(k))
    return Number.isFinite(n) && n >= 0 ? n : d
  }
  return { min: num('wd_min', 10_000), fee: num('wd_fee', 0) }
}

// Short human id: W + 4 digits, wraps like deposit D0001.
function nextTarikId(db) {
  const row = db.raw
    .prepare(`SELECT MAX(CAST(SUBSTR(id_tarik, 2) AS INTEGER)) AS n FROM tarik_hold WHERE id_tarik GLOB 'W[0-9][0-9][0-9][0-9]'`)
    .get()
  const exists = db.raw.prepare(`SELECT 1 FROM tarik_hold WHERE id_tarik = ?`)
  let n = (row?.n ?? 0) % 9999
  do {
    n = (n % 9999) + 1
  } while (exists.get(`W${String(n).padStart(4, '0')}`))
  return `W${String(n).padStart(4, '0')}`
}

// Tukar komisi jadi saldo ICS. `convert({ refid, amount })` = panggilan ICS;
// hasil `{ ok, idTarik, nominal, fee, net }`. Gagal = hold dilepas, komisi tetap.
export async function requestWithdraw(db, { icsUserId, nominal, convert, now = () => Date.now() }) {
  ensureBotSchema(db)
  const { min, fee } = wdSettings(db)
  const n = Number(nominal)
  if (!Number.isInteger(n) || n <= 0) return { ok: false, error: 'Nominal tidak valid' }
  if (n < min) return { ok: false, error: `Minimum tukar ${formatRupiah(min)}` }
  if (n <= fee) return { ok: false, error: 'Nominal harus lebih besar dari biaya tukar' }
  const avail = profitAvailable(db, icsUserId)
  if (n > avail) return { ok: false, error: `Komisi tersedia hanya ${formatRupiah(avail)}` }
  if (typeof convert !== 'function') return { ok: false, error: 'Penukaran saldo tidak tersedia' }

  const net = n - fee
  const idTarik = nextTarikId(db)
  const at = new Date(now()).toISOString()
  // Catat hold dulu supaya TARIK lain tak memakai profit yang sama.
  db.raw
    .prepare(
      `INSERT INTO tarik_hold (id_tarik, ics_user_id, nominal, fee, net, bank, norek, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 'SALDO-ICS', '', 'pending', ?, ?)`
    )
    .run(idTarik, String(icsUserId), n, fee, net, at, at)

  try {
    await convert({ refid: idTarik, amount: net })
  } catch (err) {
    db.raw.prepare(`DELETE FROM tarik_hold WHERE id_tarik = ? AND status = 'pending'`).run(idTarik)
    return { ok: false, error: `Gagal menukar ke saldo ICS: ${err.message}` }
  }

  db.tx(() => {
    db.raw
      .prepare(`INSERT INTO profit_ledger (ics_user_id, amount, refid, created_at) VALUES (?, ?, ?, ?)`)
      .run(String(icsUserId), -Math.abs(n), String(idTarik), new Date(now()).toISOString())
    db.raw
      .prepare(`UPDATE tarik_hold SET status = 'settled', settled_at = ? WHERE id_tarik = ?`)
      .run(new Date(now()).toISOString(), idTarik)
  })
  return { ok: true, idTarik, nominal: n, fee, net }
}
