// Deposit downline atas nama uplink (US-009/FR-14). Dua sistem (ICS + SQLite bot)
// tidak bisa atomik → idempoten per id pembayaran (`deposit_seen`) + rekonsiliasi
// berkala. Uang masuk ke rekening owner, saldo ICS U bertambah, bot menambah saldo
// bot downline (alokasi). Transfer ke ICS selalu full (termasuk kode unik).
import { config } from '../config.js'
import { ics } from '../ics.js'
import { ensureBotSchema } from './ledger.js'

// Refid deposit: prefix kode bank (uppercase, tanpa dash) + digit epoch, total
// 15 karakter — sama panjang dengan refid transaksi (BT + epoch ms). Monotonic
// counter: dua deposit di ms yang sama tetap unik.
const REFID_LEN = 15
let lastRefMs = 0
export function newDepositRefid(bankCode = 'DEP') {
  const code = String(bankCode).replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8) || 'DEP'
  let n = Date.now()
  if (n <= lastRefMs) n = lastRefMs + 1
  lastRefMs = n
  const suffixLen = Math.max(1, REFID_LEN - code.length)
  return `${code}${String(n).slice(-suffixLen).padStart(suffixLen, '0')}`
}

export function listDepositMethods(token) {
  return ics.bot.depositMethods(config.icsBaseUrl, token)
}

// Batalkan tiket deposit bank yang masih unpaid di ICS. Bot menandai tiketnya
// failed sesudahnya agar guard deposit berikutnya tidak memblokir.
export function cancelBankDeposit(token, refid) {
  return ics.bot.cancelBankDeposit(config.icsBaseUrl, token, refid)
}

// Tiket deposit pending milik satu pemilik saldo (agen_id). Guard: satu
// deposit aktif per pemilik (uplink 0), supaya kode unik/nominal transfer tak
// tertukar antar tiket. Tiket yang sudah lewat `expires_at` diabaikan (ICS
// akan menandainya failed sendiri). Tiap downline di satu jaringan boleh
// deposit bersamaan; hanya antar sesama pemilik yang dibatasi.
export function listPendingDeposits(db, agenId, { now = () => Date.now() } = {}) {
  const ownerKey = Number(agenId) || 0
  ensureBotSchema(db)
  const rows = db.raw
    .prepare(`SELECT * FROM deposit_ticket WHERE status = 'pending' AND agen_id = ? ORDER BY created_at`)
    .all(ownerKey)
  const t = now()
  return rows.filter((r) => {
    const exp = Date.parse(r.expires_at)
    return Number.isNaN(exp) || exp > t
  })
}

// Tandai tiket failed di sisi bot (setelah ICS membatalkan / expired).
export function markDepositFailed(db, refid) {
  ensureBotSchema(db)
  db.raw.prepare(`UPDATE deposit_ticket SET status = 'failed' WHERE refid = ? AND status = 'pending'`).run(String(refid))
}

// Serialisasi per akun ICS untuk baca-guard + buat/batal tiket. Handler pesan
// WA berjalan paralel, jadi dua DEPO bersamaan bisa sama-sama melihat "tidak
// ada pending" lalu membuat dua tiket. Lock ini menutup window tersebut.
const depositChains = new Map()
export function withDepositLock(key, fn) {
  const id = String(key)
  const prev = depositChains.get(id) ?? Promise.resolve()
  const run = prev.then(fn, fn) // jalankan walau promise sebelumnya reject
  const tail = run.catch(() => {})
  depositChains.set(id, tail)
  tail.then(() => {
    if (depositChains.get(id) === tail) depositChains.delete(id)
  })
  return run
}

// Metode bank penuh (termasuk min_amount/max_amount). `/deposit/methods` hanya
// mengirim {code,name,type}; `/deposit/bank-methods` mengirim publicMethod utuh.
export function listBankDepositMethods(token) {
  return ics.bot.depositBankMethods(config.icsBaseUrl, token)
}

// Buat tiket deposit atas nama uplink. `method` dari /bot/deposit/methods.
export async function createBotDeposit({ db, icsDb, uplink, token, agenId, amount, method }) {
  ensureBotSchema(db)
  const refid = newDepositRefid(method)
  const res = await ics.bot.createDeposit(config.icsBaseUrl, token, {
    method,
    amount,
    ref_id_custom: refid,
    order_source: 'bot',
  })
  const d = res?.data ?? {}
  const transfer = Number(d.amount ?? amount) || amount
  const bankName = String(d.bank_name || d.bank_code || method)
  const accountNo = String(d.account_no || d.norek || '')
  const accountName = String(d.account_name || d.an || '')
  db.raw
    .prepare(
      `INSERT INTO deposit_ticket
        (refid, ics_user_id, agen_id, base_amount, transfer_amount, method,
         bank_name, account_no, account_name, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
    )
    .run(
      refid,
      String(uplink.ics_user_id),
      agenId,
      Number(d.base_amount ?? amount) || amount,
      transfer,
      String(d.bank_code || method),
      bankName,
      accountNo,
      accountName,
      new Date().toISOString(),
      d.expires_at ? String(d.expires_at) : ''
    )
  return { refid, ...d, bank_name: bankName, account_no: accountNo, account_name: accountName, amount: transfer }
}

// Konfirmasi pembayaran (dari webhook atau rekonsiliasi). Idempoten per refid:
// baris `deposit_seen` pertama mengkredit, sisanya diabaikan.
export function confirmDeposit(db, { refid, amount, status, now = () => Date.now() }) {
  ensureBotSchema(db)
  const info = db.raw.prepare(`SELECT * FROM deposit_ticket WHERE refid = ?`).get(String(refid))
  if (!info) return { ok: false, reason: 'tiket tidak dikenal' }
  const seen = db.raw.prepare(`SELECT 1 FROM deposit_seen WHERE refid = ?`).get(String(refid))
  if (seen) return { ok: true, duplicate: true, ticket: info }

  return db.tx(() => {
    // Re-cek di dalam tx (balapan webhook vs rekonsiliasi).
    if (db.raw.prepare(`SELECT 1 FROM deposit_seen WHERE refid = ?`).get(String(refid))) {
      return { ok: true, duplicate: true, ticket: info }
    }
    const sukses = status === 'success' || status === 'SUCCESS'
    // Kredit penuh (termasuk kode unik) — ICS juga mengkredit penuh ke saldo U.
    const credit = sukses ? Number(info.transfer_amount) || 0 : 0
    db.raw
      .prepare(`INSERT INTO deposit_seen (refid, ics_user_id, agen_id, amount, status, handled_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(String(refid), String(info.ics_user_id), info.agen_id, credit, sukses ? 'success' : 'failed', new Date(now()).toISOString())
    if (sukses && credit > 0 && info.agen_id) {
      const a = db.findAgenById(info.agen_id)
      if (a) {
        const saldoAkhir = a.saldo + credit
        db.addSaldo(a.id, credit)
        db.addMutasi(a.id, 'tiket_deposit', credit, saldoAkhir, `Tiket deposit ${info.bank_name || info.method || 'BANK'} (${refid})`)
      }
    }
    db.raw.prepare(`UPDATE deposit_ticket SET status = ? WHERE refid = ?`).run(sukses ? 'success' : 'failed', String(refid))
    return { ok: true, duplicate: false, ticket: info, credit }
  })
}

// Rekonsiliasi: cek tiket pending ke ICS (webhook terlewat). Dipanggil poller.
// `tokenFor(uplinkId)` mengembalikan JWT uplink. Mengembalikan daftar hasil konfirmasi.
export async function reconcileDeposits(db, icsDb, { tokenFor, now = () => Date.now(), maxAgeMs = 60_000 } = {}) {
  ensureBotSchema(db)
  const cutoff = new Date(now() - maxAgeMs).toISOString()
  const pending = db.raw
    .prepare(`SELECT * FROM deposit_ticket WHERE status = 'pending' AND created_at <= ? ORDER BY created_at LIMIT 20`)
    .all(cutoff)
  const done = []
  for (const t of pending) {
    const token = tokenFor ? tokenFor(t.ics_user_id) : ''
    if (!token) continue
    try {
      const res = await ics.bot.depositStatus(config.icsBaseUrl, token, t.refid)
      const d = res?.data ?? {}
      const s = d.status
      if (s !== 'success' && s !== 'failed') continue
      const r = confirmDeposit(db, { refid: t.refid, amount: d.amount, status: s })
      if (r.ok && !r.duplicate) done.push(r)
    } catch {
      // biarkan pending, coba lagi siklus berikutnya
    }
  }
  return done
}
