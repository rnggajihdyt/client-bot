// Laporan akhir periode (US-010/FR-16). Rekap per akun ICS + per downline dari
// order_queue yang sudah final (settled/failed) dalam rentang. Filter pakai
// parseRange yang sama dengan LAP tenant. Dikirim ke chat owner pusat saja.
import { formatRupiah } from '../money.js'
import { ensureBotSchema } from './ledger.js'

export { parseRange } from '../report.js'

// Agregasi per akun ICS dan per downline.
export function rekapBot(db, { from, to }) {
  ensureBotSchema(db)
  const where = from && to ? `AND created_at >= ? AND created_at < ?` : `AND created_at >= ?`
  const params = from && to ? [from, to] : [from]
  const rows = db.raw
    .prepare(
      `SELECT ics_user_id, agen_id, status, COUNT(*) AS n,
              SUM(harga_akhir) AS omzet, SUM(modal_bot) AS modal, SUM(markup_amount) AS markup
         FROM order_queue
        WHERE status IN ('settled','failed') AND created_at >= ?
          ${from && to ? 'AND created_at < ?' : ''}
        GROUP BY ics_user_id, agen_id, status
        ORDER BY ics_user_id, agen_id`
    )
    .all(...params)

  // Per akun ICS (uplink): rekap utuh.
  const perUplink = new Map()
  // Per downline (agen_id non-null).
  const perDownline = new Map()
  for (const r of rows) {
    const key = r.ics_user_id
    const u = perUplink.get(key) || { icsUserId: key, trx: 0, sukses: 0, gagal: 0, omzet: 0, modal: 0, markup: 0 }
    u.trx += r.n
    if (r.status === 'settled') u.sukses += r.n
    else u.gagal += r.n
    u.omzet += r.omzet || 0
    u.modal += r.modal || 0
    u.markup += r.markup || 0
    perUplink.set(key, u)

    if (r.agen_id) {
      const ak = r.agen_id
      const d = perDownline.get(ak) || { agenId: ak, trx: 0, sukses: 0, gagal: 0, omzet: 0, modal: 0, markup: 0 }
      d.trx += r.n
      if (r.status === 'settled') d.sukses += r.n
      else d.gagal += r.n
      d.omzet += r.omzet || 0
      d.modal += r.modal || 0
      d.markup += r.markup || 0
      perDownline.set(ak, d)
    }
  }
  return { perUplink: [...perUplink.values()], perDownline: [...perDownline.values()] }
}

function akunLine(u) {
  return (
    `• Akun ${u.icsUserId}: trx ${u.trx} (sukses ${u.sukses}, gagal ${u.gagal})\n` +
    `  Omzet ${formatRupiah(u.omzet)}, modal ${formatRupiah(u.modal)}, markup ${formatRupiah(u.markup)}`
  )
}

function downlineLine(db, d) {
  const a = db.findAgenById(d.agenId)
  const kode = a?.kode ?? d.agenId
  return `• ${kode} ${a?.nama ? `(${a.nama})` : ''}: trx ${d.trx} (sukses ${d.sukses}), omzet ${formatRupiah(d.omzet)}, modal ${formatRupiah(d.modal)}, markup ${formatRupiah(d.markup)}`
}

export function teksLappusat(db, { from, to, label }) {
  const r = rekapBot(db, { from, to })
  const head = `*Laporan Bot ${label}*\n`
  if (!r.perUplink.length) return head + 'Belum ada transaksi di rentang ini.'
  const uplink = r.perUplink.map(akunLine).join('\n')
  const lines = r.perDownline.map((d) => downlineLine(db, d)).join('\n')
  return head + `\n*Per akun*\n${uplink}\n\n*Per downline*\n${lines || '—'}`
}

// Rentang bulan sebelumnya (UTC) untuk laporan otomatis tanggal 1.
export function lastMonthRange(now = new Date()) {
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth() // 0-based saat ini
  const start = new Date(Date.UTC(y, m - 1, 1))
  const end = new Date(Date.UTC(y, m, 1))
  return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10), label: start.toISOString().slice(0, 7) }
}
