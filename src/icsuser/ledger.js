// Sub-ledger Bot Pusat. Semua tabel uang hidup di DB sesi pusat yang sama
// dengan `agen` (PRD #9): saldo_hold + komisi + saldo downline satu transaksi,
// tidak ada jembatan lintas-file yang bisa setengah jalan.
//
// Model:
//   - saldo_hold: nominal yang DIPESAN (queued/in_flight), belum dipotong.
//   - agen.saldo: uang nyata downline. Dipotong hanya saat settle sukses.
//   - profit_ledger: profit uplink (dipotong keluar dari saldo ICS U saat order),
//     bukan kolom saldo/komisi agen.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS order_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  refid TEXT UNIQUE NOT NULL,
  ics_user_id TEXT NOT NULL,
  agen_id INTEGER,
  produk_kode TEXT NOT NULL DEFAULT '',
  tujuan TEXT NOT NULL DEFAULT '',
  modal_bot INTEGER NOT NULL DEFAULT 0,
  harga_akhir INTEGER NOT NULL DEFAULT 0,
  markup_amount INTEGER NOT NULL DEFAULT 0,
  chain_snapshot TEXT NOT NULL DEFAULT '[]',
  komisi_snapshot TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'queued',
  alasan TEXT NOT NULL DEFAULT '',
  sn TEXT NOT NULL DEFAULT '',
  supplier_trxid TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  settled_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_order_queue_uplink ON order_queue(ics_user_id, status);
CREATE INDEX IF NOT EXISTS idx_order_queue_status ON order_queue(status);

CREATE TABLE IF NOT EXISTS saldo_hold (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agen_id INTEGER NOT NULL,
  refid TEXT NOT NULL,
  nominal INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'held',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_saldo_hold_agen ON saldo_hold(agen_id, status);
CREATE INDEX IF NOT EXISTS idx_saldo_hold_refid ON saldo_hold(refid);

CREATE TABLE IF NOT EXISTS profit_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ics_user_id TEXT NOT NULL,
  amount INTEGER NOT NULL DEFAULT 0,
  refid TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_profit_ledger_uplink ON profit_ledger(ics_user_id);
`

// Idempoten per handle db. Dipanggil fungsi ledger/queue mana pun.
const ensured = new WeakSet()
export function ensureBotSchema(db) {
  if (ensured.has(db) || !db?.raw) return
  db.raw.exec(SCHEMA)
  ensured.add(db)
}

// ---- hold ----
// Hold = pesanan yang mengunci saldo downline. `held` (queued) dan `in_flight`
// sama-sama aktif; keduanya mengurangi saldo tersedia.
export function holdSaldo(db, { agenId, refid, nominal }) {
  ensureBotSchema(db)
  db.raw
    .prepare(`INSERT INTO saldo_hold (agen_id, refid, nominal, status, created_at) VALUES (?, ?, ?, 'held', ?)`)
    .run(agenId, String(refid), Math.max(0, Number(nominal) || 0), new Date().toISOString())
}

export function setHoldStatus(db, refid, status) {
  ensureBotSchema(db)
  return db.raw.prepare(`UPDATE saldo_hold SET status = ? WHERE refid = ?`).run(status, String(refid)).changes
}

export function activeHoldTotal(db, agenId) {
  ensureBotSchema(db)
  return db.raw
    .prepare(`SELECT COALESCE(SUM(nominal), 0) AS s FROM saldo_hold WHERE agen_id = ? AND status IN ('held','in_flight')`)
    .get(agenId).s
}

// Saldo yang boleh dibelanjakan = saldo - hold aktif (PRD #11.11).
export function availableSaldo(db, agenId) {
  const a = db.findAgenById(agenId)
  if (!a) return 0
  return Math.max(0, a.saldo - activeHoldTotal(db, agenId))
}

// ---- profit uplink ----
export function recordProfit(db, { icsUserId, amount, refid = '' }) {
  ensureBotSchema(db)
  const n = Math.max(0, Number(amount) || 0)
  if (!n) return
  db.raw
    .prepare(`INSERT INTO profit_ledger (ics_user_id, amount, refid, created_at) VALUES (?, ?, ?, ?)`)
    .run(String(icsUserId), n, String(refid), new Date().toISOString())
}

export function profitTotal(db, icsUserId) {
  ensureBotSchema(db)
  return db.raw
    .prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM profit_ledger WHERE ics_user_id = ?`)
    .get(String(icsUserId)).s
}
