// Migrasi katalog global (aman & idempoten).
//
//   node scripts/migrate-katalog-global.js            # dry-run: laporan saja
//   node scripts/migrate-katalog-global.js --apply    # buat tabel katalog + tarik ICS sekali
//
// Tidak menyentuh tabel produk/transaksi/agen/saldo/markup sesi.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { openDb, openKatalogDb } from '../src/db.js'
import { ics } from '../src/ics.js'
import { config } from '../src/config.js'

const apply = process.argv.includes('--apply')

function sessionFiles() {
  if (!existsSync(config.sessionDir)) return []
  return readdirSync(config.sessionDir).filter((f) => f.endsWith('.sqlite'))
}

function report() {
  const files = sessionFiles()
  const keyed = []
  const markups = []
  for (const f of files) {
    const db = openDb(join(config.sessionDir, f))
    try {
      const hasKey = Boolean(db.getSetting('ics_apikey'))
      const n = db.listMarkup().length
      if (hasKey) keyed.push(f)
      if (n) markups.push(`${f} (${n} markup)`)
    } finally {
      db.close()
    }
  }
  return { files, keyed, markups }
}

async function main() {
  const info = report()
  console.log(`Sesi ditemukan : ${info.files.length}`)
  console.log(`Punya apikey   : ${info.keyed.length}${info.keyed.length ? ` (${info.keyed.join(', ')})` : ''}`)
  console.log(`Punya markup   : ${info.markups.length}${info.markups.length ? `\n  ${info.markups.join('\n  ')}` : ''}`)
  console.log(`File katalog   : ${config.katalogPath}`)

  if (!apply) {
    console.log('\nDry-run. Jalankan ulang dengan --apply untuk membuat tabel katalog + tarik ICS.')
    return
  }

  const kb = openKatalogDb(config.katalogPath)
  try {
    console.log('Membuat tabel katalog (IF NOT EXISTS) ...')
    const res = await ics.catalogPublic(config.icsBaseUrl)
    const data = res?.data ?? {}
    const all = Array.isArray(data) ? data : [...(data.ready ?? []), ...(data.empty ?? [])]
    let saved = 0
    kb.tx(() => {
      const codes = new Set()
      for (const p of all) {
        const kode = String(p?.kode_produk ?? '')
        if (!kode || kode.toUpperCase().startsWith('CND')) continue
        codes.add(kode)
        kb.upsertKatalog({
          kode,
          nama: p.nama_produk ?? '',
          hargaModal: Number(p.harga_final ?? 0),
          // Grup CH = `type` (xda, sm, ax, ...), bukan `tipe` (nama paket).
          kategori: String(p.type ?? p.tipe ?? '').toUpperCase(),
          status: p.gangguan === 1 ? 'gangguan' : p.stok > 0 ? 'available' : 'empty',
          stok: Number(p.stok ?? 0),
        })
        saved += 1
      }
      kb.markKatalogRemoved(codes)
      kb.setKatalogSyncedAt(Date.now())
    })
    console.log(`Selesai: ${saved} produk tersimpan di ${config.katalogPath}`)
  } finally {
    kb.close()
  }
}

main().catch((err) => {
  console.error(`Gagal: ${err?.message}`)
  process.exit(1)
})
