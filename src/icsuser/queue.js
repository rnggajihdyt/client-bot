import { ensureBotSchema } from './ledger.js'

// Antrean FIFO persisten per uplink (PRD #9, US-005). Satu baris = satu order.
// `refid` dibuat sekali di order.js dan TIDAK pernah di-generate ulang: refid
// unik global di ICS, daur ulang = order ganda.
//
// status: queued -> in_flight -> settled | failed
//                    \-> released (queue_expire, qfe bukan gagal supplier)

export function insertQueue(db, row) {
  ensureBotSchema(db)
  db.raw
    .prepare(
      `INSERT INTO order_queue
        (refid, ics_user_id, agen_id, produk_kode, tujuan, modal_bot, harga_akhir,
         markup_amount, chain_snapshot, komisi_snapshot, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      row.refid,
      String(row.icsUserId),
      row.agenId ?? null,
      row.produkKode,
      row.tujuan,
      row.modalBot,
      row.hargaAkhir,
      row.markupAmount,
      JSON.stringify(row.chainSnapshot ?? []),
      JSON.stringify(row.komisiSnapshot ?? []),
      row.status ?? 'queued',
      row.createdAt,
      row.expiresAt
    )
}

export function getQueue(db, refid) {
  ensureBotSchema(db)
  return db.raw.prepare(`SELECT * FROM order_queue WHERE refid = ?`).get(String(refid))
}

// Order berikutnya untuk satu uplink, FIFO. `in_flight` dianggap sudah keluar
// dari antrean (tidak menahan order lain; limit hanya saat POST).
export function nextQueued(db, icsUserId) {
  ensureBotSchema(db)
  return db.raw
    .prepare(`SELECT * FROM order_queue WHERE ics_user_id = ? AND status = 'queued' ORDER BY id LIMIT 1`)
    .get(String(icsUserId))
}

export function queuedFor(db, icsUserId) {
  ensureBotSchema(db)
  return db.raw
    .prepare(`SELECT * FROM order_queue WHERE ics_user_id = ? AND status = 'queued' ORDER BY id`)
    .all(String(icsUserId))
}

export function uplinkIdsWithQueued(db) {
  ensureBotSchema(db)
  return db.raw
    .prepare(`SELECT DISTINCT ics_user_id FROM order_queue WHERE status = 'queued'`)
    .all()
    .map((r) => r.ics_user_id)
}

export function pendingFor(db, icsUserId) {
  ensureBotSchema(db)
  return db.raw
    .prepare(`SELECT * FROM order_queue WHERE ics_user_id = ? AND status = 'in_flight' ORDER BY id`)
    .all(String(icsUserId))
}

// Semua order in_flight (poll cadangan, tanpa peduli uplink).
export function listInFlight(db, limit = 50) {
  ensureBotSchema(db)
  return db.raw.prepare(`SELECT * FROM order_queue WHERE status = 'in_flight' ORDER BY id LIMIT ?`).all(limit)
}

// queued yang lewat batas waktu. in_flight TIDAK pernah ikut (PRD #11.21).
export function listExpiredQueued(db, nowMs = Date.now()) {
  ensureBotSchema(db)
  const iso = new Date(nowMs).toISOString()
  return db.raw.prepare(`SELECT * FROM order_queue WHERE status = 'queued' AND expires_at <= ?`).all(iso)
}

// Klaim atomik baris queued sebelum POST: cegah dua worker / worker vs POST
// awal mengirim refid yang sama dua kali ke ICS.
export function claimQueued(db, refid) {
  ensureBotSchema(db)
  return db.raw
    .prepare(`UPDATE order_queue SET status = 'in_flight' WHERE refid = ? AND status = 'queued'`)
    .run(String(refid)).changes
}

export function setQueueStatus(db, refid, status, extra = {}) {
  ensureBotSchema(db)
  const sets = ['status = ?']
  const params = [status]
  if (extra.alasan !== undefined) {
    sets.push('alasan = ?')
    params.push(String(extra.alasan))
  }
  if (extra.sn !== undefined) {
    sets.push('sn = ?')
    params.push(String(extra.sn))
  }
  if (extra.supplierTrxId !== undefined) {
    sets.push('supplier_trxid = ?')
    params.push(String(extra.supplierTrxId))
  }
  if (extra.settledAt !== undefined) {
    sets.push('settled_at = ?')
    params.push(String(extra.settledAt))
  }
  params.push(String(refid))
  return db.raw.prepare(`UPDATE order_queue SET ${sets.join(', ')} WHERE refid = ?`).run(...params).changes
}
