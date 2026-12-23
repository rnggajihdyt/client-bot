// Ekspor data bot pusat ke payload migrasi ICS. Default read-only dry-run.
// Usage:
//   node --env-file=.env scripts/export-migrasi-pusat.mjs --output migrasi.json
//   node --env-file=.env scripts/export-migrasi-pusat.mjs --submit --output migrasi.json
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { createIcsApi } from '../src/icsuser/api.js'

function parseArgs(argv) {
  const opts = {
    session: process.env.DEFAULT_SESSION || 'ICS',
    sessionDir: process.env.SESSION_DIR || '.data/sessions',
    dbPath: '',
    icsUsersDb: process.env.ICS_USERS_PATH || '',
    output: '',
    batchId: '',
    source: 'bot-pusat-prod',
    submit: false,
    baseUrl: process.env.ICS_API_BASE || process.env.ICS_BASE_URL || '',
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--submit') opts.submit = true
    else if (arg === '--session') opts.session = argv[++i]
    else if (arg === '--session-dir') opts.sessionDir = argv[++i]
    else if (arg === '--db') opts.dbPath = argv[++i]
    else if (arg === '--ics-users-db') opts.icsUsersDb = argv[++i]
    else if (arg === '--output') opts.output = argv[++i]
    else if (arg === '--batch-id') opts.batchId = argv[++i]
    else if (arg === '--source') opts.source = argv[++i]
    else if (arg === '--base-url') opts.baseUrl = argv[++i]
    else if (arg === '--help' || arg === '-h') opts.help = true
    else throw new Error(`Argumen tidak dikenal: ${arg}`)
  }
  return opts
}

function localPhone(value) {
  let digits = String(value ?? '').replace(/@.*$/, '').replace(/\D/g, '')
  if (digits.startsWith('62')) digits = '0' + digits.slice(2)
  return digits
}

function requireTable(db, table) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)
  if (!row) throw new Error(`Tabel ${table} tidak ada di sesi ini`)
}

function defaultBatchId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `mig-bot-pusat-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

export function buildMigrationPayload(db, { batchId = defaultBatchId(), source = 'bot-pusat-prod', icsUsersDb = null } = {}) {
  for (const table of ['agen', 'agen_nomor', 'agen_jaringan_markup', 'agen_markup_produk', 'uplink_root']) {
    requireTable(db, table)
  }

  const agenRows = db.prepare('SELECT * FROM agen ORDER BY id ASC').all()
  const agenById = new Map(agenRows.map((row) => [Number(row.id), row]))
  let icsRows = []
  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ics_users'").get()) {
    icsRows = db.prepare('SELECT * FROM ics_users').all()
  } else if (icsUsersDb) {
    const icsDb = new DatabaseSync(icsUsersDb, { readOnly: true })
    try {
      requireTable(icsDb, 'ics_users')
      icsRows = icsDb.prepare('SELECT * FROM ics_users').all()
    } finally {
      icsDb.close()
    }
  }
  const icsById = new Map(icsRows.map((row) => [String(row.ics_user_id), row]))
  const uplinkRows = db.prepare('SELECT * FROM uplink_root ORDER BY agen_id ASC').all()
  const uplinkById = new Map(uplinkRows.map((row) => [Number(row.agen_id), Number(row.ics_user_id)]))

  const roots = agenRows.filter((row) => row.senior_id === null || row.senior_id === undefined)
  const uplinks = roots.map((row) => {
    const icsUserId = uplinkById.get(Number(row.id))
    if (!icsUserId) throw new Error(`Agen root ${row.kode} belum punya uplink_root ICS`)
    const ics = icsById.get(String(icsUserId)) || {}
    return {
      legacy_code: row.kode,
      ics_user_id: icsUserId,
      kodereseller: ics.kode_reseller || undefined,
      phone: localPhone(ics.wa_nohp) || undefined,
    }
  })

  const downlines = agenRows.filter((row) => row.senior_id !== null && row.senior_id !== undefined)
  const nomorStmt = db.prepare('SELECT * FROM agen_nomor WHERE agen_id = ? ORDER BY id ASC')
  const accounts = downlines.map((row) => {
    const parent = agenById.get(Number(row.senior_id))
    if (!parent) throw new Error(`Agen ${row.kode} punya senior_id yang tidak dikenal`)
    const sponsorId = uplinkById.get(Number(parent.id))
    if (!sponsorId) throw new Error(`Parent ${parent.kode} dari ${row.kode} bukan uplink root ICS; migrasi bertingkat belum didukung`)
    const phone = localPhone(row.nohp)
    if (!phone) throw new Error(`Agen ${row.kode} tidak punya nomor valid`)
    const nomorLain = nomorStmt.all(Number(row.id))
      .map((item) => localPhone(item.nohp))
      .filter((value) => value && value !== phone)
    return {
      legacy_code: row.kode,
      legacy_parent_code: parent.kode,
      sponsor_ics_user_id: sponsorId,
      nama: row.nama,
      alamat: row.kota || '',
      phone,
      nomor_lain: [...new Set(nomorLain)],
      saldo: Math.trunc(Number(row.saldo) || 0),
      komisi: Math.trunc(Number(row.komisi) || 0),
      status: Number(row.aktif) === 1 ? 'active' : 'inactive',
      pin_hash_legacy: null,
    }
  })

  const markups = []
  for (const row of downlines) {
    const markup = Math.trunc(Number(row.markup) || 0)
    if (markup <= 0) continue
    const parent = agenById.get(Number(row.senior_id))
    const sponsorId = parent ? uplinkById.get(Number(parent.id)) : undefined
    if (!sponsorId) throw new Error(`Markup ${row.kode} tidak punya sponsor uplink ICS`)
    markups.push({
      legacy_parent_code: parent.kode,
      legacy_child_code: row.kode,
      sponsor_ics_user_id: sponsorId,
      product_code: null,
      scope: 'edge',
      markup,
    })
  }

  for (const row of db.prepare('SELECT * FROM agen_jaringan_markup ORDER BY agen_id ASC, kode ASC').all()) {
    const markup = Math.trunc(Number(row.markup) || 0)
    if (markup <= 0) continue
    const sponsor = agenById.get(Number(row.agen_id))
    const sponsorId = sponsor ? uplinkById.get(Number(sponsor.id)) : undefined
    if (!sponsorId) throw new Error(`Markup bulk ${row.kode} milik agen ${row.agen_id} tidak punya uplink ICS`)
    markups.push({
      legacy_parent_code: sponsor.kode,
      sponsor_ics_user_id: sponsorId,
      product_code: String(row.kode || '').toUpperCase(),
      scope: 'bulk',
      markup,
    })
  }

  for (const row of db.prepare('SELECT * FROM agen_markup_produk ORDER BY agen_id ASC, kode ASC').all()) {
    const markup = Math.trunc(Number(row.markup) || 0)
    if (markup <= 0) continue
    const child = agenById.get(Number(row.agen_id))
    if (!child || child.senior_id === null || child.senior_id === undefined) {
      throw new Error(`Markup produk agen ${row.agen_id} tidak punya parent`)
    }
    const parent = agenById.get(Number(child.senior_id))
    const sponsorId = parent ? uplinkById.get(Number(parent.id)) : undefined
    if (!sponsorId) throw new Error(`Markup produk ${row.kode} milik ${child.kode} tidak punya sponsor uplink ICS`)
    markups.push({
      legacy_parent_code: parent.kode,
      legacy_child_code: child.kode,
      sponsor_ics_user_id: sponsorId,
      product_code: String(row.kode || '').toUpperCase(),
      scope: 'edge',
      markup,
    })
  }

  return { batch_id: batchId, source, uplinks, accounts, markups }
}

export async function submitMigration(payload, opts = {}) {
  if (!opts.baseUrl) throw new Error('ICS_API_BASE atau --base-url wajib untuk --submit')
  if (!process.env.BOT_SERVICE_KEY) throw new Error('BOT_SERVICE_KEY wajib untuk --submit')
  const api = createIcsApi({ baseUrl: opts.baseUrl, serviceKey: process.env.BOT_SERVICE_KEY })
  return api.migrate(payload)
}

function summary(payload) {
  const edge = payload.markups.filter((row) => row.scope === 'edge').length
  const bulk = payload.markups.filter((row) => row.scope === 'bulk').length
  return {
    batch_id: payload.batch_id,
    uplinks: payload.uplinks.length,
    accounts: payload.accounts.length,
    markups: payload.markups.length,
    edge,
    bulk,
  }
}

async function main() {
  try { process.loadEnvFile?.('.env') } catch { /* .env opsional */ }
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
  if (opts.help) {
    console.log('Usage: node --env-file=.env scripts/export-migrasi-pusat.mjs [--session ICS] [--db path] [--ics-users-db path] [--output file] [--batch-id id] [--source label] [--submit] [--base-url url]')
    return
  }

  const dbPath = opts.dbPath
    ? resolve(opts.dbPath)
    : resolve(opts.sessionDir, `${opts.session}.sqlite`)
  const icsUsersDb = opts.icsUsersDb
    ? resolve(opts.icsUsersDb)
    : resolve(opts.sessionDir, '..', 'ics_users.sqlite')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  let payload
  try {
    payload = buildMigrationPayload(db, {
      batchId: opts.batchId || defaultBatchId(),
      source: opts.source,
      icsUsersDb,
    })
  } finally {
    db.close()
  }

  console.log(JSON.stringify({ dry_run: !opts.submit, db: dbPath, ...summary(payload) }, null, 2))
  if (opts.output) {
    const output = resolve(opts.output)
    writeFileSync(output, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    console.log(`payload ditulis: ${output}`)
  }

  if (opts.submit) {
    const result = await submitMigration(payload, opts)
    console.log(JSON.stringify(result?.data ?? result, null, 2))
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
}
