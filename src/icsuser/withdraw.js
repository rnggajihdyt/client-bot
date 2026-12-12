// Ajuan tarik profit uplink (US-007/US-011, FR-5b/17). Uplink saja, dari profit
// (bukan saldo bot). Saat TARIK diterima nominal langsung di-hold sebagai
// `profit_pending`; profit tersedia = profitTotal - SUM(tarik pending). Siklus:
//   pending --KTARIK--> settled (profit turun + hold lepas)
//   pending --BTARIK--> rejected (hold lepas, profit tetap)
//   pending --kedaluwarsa--> expired (hold lepas, profit tetap)
// Fee & expires dibekukan saat ajuan dibuat (perubahan setting tak retroaktif).
import { formatRupiah } from '../money.js'
import { ensureBotSchema, profitAvailable } from './ledger.js'

export function wdSettings(db) {
  const num = (k, d) => {
    const n = Number(db.getSetting?.(k))
    return Number.isFinite(n) && n >= 0 ? n : d
  }
  const expireJam = num('wd_expire', 24) || 24
  const banksRaw = String(db.getSetting?.('wd_banks') ?? '').trim()
  const banks = banksRaw
    ? banksRaw.split(',').map((b) => b.trim().toUpperCase()).filter(Boolean)
    : []
  return { min: num('wd_min', 10_000), fee: num('wd_fee', 0), expireMs: expireJam * 3_600_000, banks }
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

function saveRekening(db, icsUserId, { bank = '', norek }) {
  db.raw
    .prepare(
      `INSERT INTO uplink_rekening (ics_user_id, bank, norek, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(ics_user_id) DO UPDATE SET bank = excluded.bank, norek = excluded.norek, updated_at = excluded.updated_at`
    )
    .run(String(icsUserId), bank, norek, new Date().toISOString())
}

// Ajukan tarik. Validasi minimum + fee + profit tersedia; hold dicatat.
export function requestWithdraw(db, { icsUserId, nominal, bank = '', norek, now = () => Date.now() }) {
  ensureBotSchema(db)
  const { min, fee, expireMs, banks } = wdSettings(db)
  const n = Number(nominal)
  if (!Number.isInteger(n) || n <= 0) return { ok: false, error: 'Nominal tidak valid' }
  if (n < min) return { ok: false, error: `Minimum tarik ${formatRupiah(min)}` }
  if (n <= fee) return { ok: false, error: 'Nominal harus lebih besar dari biaya tarik' }
  // Whitelist bank (admin). Kosong = semua bank diterima. Nama bank dinormalkan
  // ke uppercase supaya "gopay" cocok dengan "GOPAY".
  if (banks.length) {
    const want = String(bank ?? '').trim().toUpperCase()
    if (!want) return { ok: false, error: 'Bank wajib diisi. Tambahkan bank tujuan: TARIK.NOMINAL.BANK.NOREK.PIN' }
    if (!banks.includes(want)) {
      return { ok: false, error: `Bank ${want} tidak diizinkan. Bank yang diterima: ${banks.join(', ')}` }
    }
  }
  const avail = profitAvailable(db, icsUserId)
  if (n > avail) return { ok: false, error: `Profit tersedia hanya ${formatRupiah(avail)}` }
  const net = n - fee
  const at = now()
  return db.tx(() => {
    const idTarik = nextTarikId(db)
    db.raw
      .prepare(
        `INSERT INTO tarik_hold (id_tarik, ics_user_id, nominal, fee, net, bank, norek, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(idTarik, String(icsUserId), n, fee, net, bank, norek, new Date(at).toISOString(), new Date(at + expireMs).toISOString())
    saveRekening(db, icsUserId, { bank, norek })
    return { ok: true, idTarik, nominal: n, fee, net, norek, bank }
  })
}

// KTARIK: turunkan profit (debit ledger) + lepas hold (settled).
export function settleWithdraw(db, idTarik, { now = () => Date.now() } = {}) {
  ensureBotSchema(db)
  const row = db.raw.prepare(`SELECT * FROM tarik_hold WHERE id_tarik = ?`).get(String(idTarik))
  if (!row) return { ok: false, error: 'Ajuan tarik tidak ditemukan' }
  if (row.status !== 'pending') return { ok: false, error: `Ajuan ${row.id_tarik} sudah ${row.status}` }
  db.tx(() => {
    db.raw
      .prepare(`INSERT INTO profit_ledger (ics_user_id, amount, refid, created_at) VALUES (?, ?, ?, ?)`)
      .run(String(row.ics_user_id), -Math.abs(row.nominal), String(row.id_tarik), new Date(now()).toISOString())
    db.raw
      .prepare(`UPDATE tarik_hold SET status = 'settled', settled_at = ? WHERE id_tarik = ?`)
      .run(new Date(now()).toISOString(), String(row.id_tarik))
  })
  return { ok: true, row: { ...row, status: 'settled' } }
}

// BTARIK: tolak, lepas hold tanpa turunkan profit.
export function rejectWithdraw(db, idTarik, { now = () => Date.now() } = {}) {
  ensureBotSchema(db)
  const row = db.raw.prepare(`SELECT * FROM tarik_hold WHERE id_tarik = ?`).get(String(idTarik))
  if (!row) return { ok: false, error: 'Ajuan tarik tidak ditemukan' }
  if (row.status !== 'pending') return { ok: false, error: `Ajuan ${row.id_tarik} sudah ${row.status}` }
  db.raw
    .prepare(`UPDATE tarik_hold SET status = 'rejected', settled_at = ? WHERE id_tarik = ?`)
    .run(new Date(now()).toISOString(), String(row.id_tarik))
  return { ok: true, row: { ...row, status: 'rejected' } }
}

// Ajuan pending lewat `expires_at` dibatalkan otomatis (hold lepas).
export function expireWithdraws(db, { now = () => Date.now() } = {}) {
  ensureBotSchema(db)
  const iso = new Date(now()).toISOString()
  const rows = db.raw.prepare(`SELECT * FROM tarik_hold WHERE status = 'pending' AND expires_at < ?`).all(iso)
  const upd = db.raw.prepare(`UPDATE tarik_hold SET status = 'expired', settled_at = ? WHERE id_tarik = ?`)
  for (const r of rows) upd.run(iso, r.id_tarik)
  return rows
}

// Ajuan tarik memakai rekening terakhir bila NOREK tidak disebut.
// (rekeningOrLast dihapus — cmdTarik kini mendeteksi bank dari token non-angka)
