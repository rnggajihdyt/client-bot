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

-- Root rantai per uplink: satu baris agen (senior_id null) sbg anchor rantai
-- markup downline. Uplink ICS sendiri tidak punya kolom saldo/komisi; root agen
-- hanya penambat. ics_user_id ke agen_id.
CREATE TABLE IF NOT EXISTS uplink_root (
  ics_user_id TEXT PRIMARY KEY,
  agen_id INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_uplink_root_agen ON uplink_root(agen_id);

-- Rekening tujuan tarik: satu per uplink, boleh diganti tiap ajuan.
CREATE TABLE IF NOT EXISTS uplink_rekening (
  ics_user_id TEXT PRIMARY KEY,
  bank TEXT NOT NULL DEFAULT '',
  norek TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Ajuan tarik profit uplink. Status pending = hold: profit tersedia =
-- profitTotal - SUM(nominal WHERE status='pending'). Fee/expires dibekukan saat
-- dibuat agar perubahan setting owner tidak memengaruhi ajuan lama.
CREATE TABLE IF NOT EXISTS tarik_hold (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_tarik TEXT UNIQUE NOT NULL,
  ics_user_id TEXT NOT NULL,
  nominal INTEGER NOT NULL,
  fee INTEGER NOT NULL DEFAULT 0,
  net INTEGER NOT NULL DEFAULT 0,
  bank TEXT NOT NULL DEFAULT '',
  norek TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  settled_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_tarik_hold_uplink ON tarik_hold(ics_user_id, status);
CREATE INDEX IF NOT EXISTS idx_tarik_hold_status ON tarik_hold(status);

-- Deposit downline atas nama uplink. Tiket = ajuan yang kita kirim ke ICS;
-- deposit_seen = id pembayaran yang sudah diproses (idempoten, FR-14).
CREATE TABLE IF NOT EXISTS deposit_ticket (
  refid TEXT PRIMARY KEY,
  ics_user_id TEXT NOT NULL,
  agen_id INTEGER NOT NULL,
  base_amount INTEGER NOT NULL,
  transfer_amount INTEGER NOT NULL,
  method TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deposit_seen (
  refid TEXT PRIMARY KEY,
  ics_user_id TEXT NOT NULL,
  agen_id INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  status TEXT NOT NULL,
  handled_at TEXT NOT NULL
);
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

// ---- tarik profit uplink (hold profit_pending) ----
// Model (PRD #11.5 / FR-5b): TARIK me-hold nominal; profit tersedia =
// total profit - SUM pending. KTARIK = turunkan profit (debit ledger) + lepas
// hold; BTARIK / kedaluwarsa = lepas hold tanpa turunkan profit.

export function pendingTarikTotal(db, icsUserId) {
  ensureBotSchema(db)
  return db.raw
    .prepare(`SELECT COALESCE(SUM(nominal), 0) AS s FROM tarik_hold WHERE ics_user_id = ? AND status = 'pending'`)
    .get(String(icsUserId)).s
}

export function profitAvailable(db, icsUserId) {
  return Math.max(0, profitTotal(db, icsUserId) - pendingTarikTotal(db, icsUserId))
}

export function getTarik(db, idTarik) {
  ensureBotSchema(db)
  return db.raw.prepare(`SELECT * FROM tarik_hold WHERE id_tarik = ?`).get(String(idTarik))
}

export function listPendingTarik(db, icsUserId) {
  ensureBotSchema(db)
  return db.raw
    .prepare(`SELECT * FROM tarik_hold WHERE ics_user_id = ? AND status = 'pending' ORDER BY id`)
    .all(String(icsUserId))
}

// Rekening tujuan terakhir uplink (kosong bila belum pernah tarik).
export function lastRekening(db, icsUserId) {
  ensureBotSchema(db)
  return db.raw
    .prepare(`SELECT bank, norek FROM uplink_rekening WHERE ics_user_id = ?`)
    .get(String(icsUserId))
}

// ---- root rantai per uplink ----
// Root agen (senior_id null) = penambat rantai markup untuk satu uplink ICS.
export function getUplinkRoot(db, icsUserId) {
  ensureBotSchema(db)
  const row = db.raw.prepare(`SELECT agen_id FROM uplink_root WHERE ics_user_id = ?`).get(String(icsUserId))
  return row ? db.findAgenById(row.agen_id) : null
}

// Cari ics_user_id pemilik rantai dari salah satu agen (walk ke root agen).
export function findUplinkIdByAgen(db, agenId) {
  ensureBotSchema(db)
  const chain = db.chain(agenId) // [self..root]
  const rootAgenId = chain.length ? chain[chain.length - 1].id : agenId
  const row = db.raw.prepare(`SELECT ics_user_id FROM uplink_root WHERE agen_id = ?`).get(rootAgenId)
  return row?.ics_user_id ?? null
}

// Pastikan baris root agen ada untuk uplink; kembalikan { agenId } (baru/lama).
export function ensureUplinkRoot(db, { icsUserId, nama }) {
  ensureBotSchema(db)
  const existing = getUplinkRoot(db, icsUserId)
  if (existing) return { agenId: existing.id }
  return db.tx(() => {
    const root = db.createAgen({
      nama: String(nama || 'Uplink').slice(0, 40),
      kota: '',
      nohp: `uplink-${icsUserId}`,
      seniorId: null,
      markup: 0,
      pin: '1234',
    })
    // nohp unik: root per uplink nomor unik; bentrok (akun sama) → bukan.
    db.raw
      .prepare(`INSERT INTO uplink_root (ics_user_id, agen_id, created_at) VALUES (?, ?, ?)`)
      .run(String(icsUserId), root.id, new Date().toISOString())
    return { agenId: root.id }
  })
}
