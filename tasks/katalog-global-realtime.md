# Katalog Global Realtime + Cek Ketersediaan Diserahkan ke ICS

Status: rencana (ditulis sebelum perubahan kode). Tanggal: 2026-12-01.

## 1. Latar & fakta dari API ICS

Endpoint publik (tanpa auth):

```
GET https://api.ics-store.my.id/api/products?type=all
```

Bentuk respons (diverifikasi 2026-12-01):

```json
{ "success": true, "type": "all", "title": "...", "providers_used": [...],
  "data": { "ready": [ ...produk... ], "empty": [ ...produk... ] } }
```

Field per produk:

| field ICS | arti | dipakai bot jadi |
|---|---|---|
| `kode_produk` | kode | `produk.kode` |
| `nama_produk` | nama | `produk.nama` |
| `harga_final` | harga bayar (diskon sudah termasuk) | `produk.harga_modal` |
| `tipe` | kategori tampilan (mis. "AKRAB") | `produk.kategori` (uppercase) |
| `type` | prefix teknis (mis. "pda", "cnd") | fallback kategori + filter CND |
| `stok` | stok | `produk.stok` |
| `gangguan` | 1 = gangguan | `produk.status_supplier` |
| (bucket) | `ready` vs `empty` | `available` vs `empty` |

Respons **global** (tanpa apikey) → katalog identik untuk semua sesi. Harga per mitra tetap dihitung lokal (modal + markup produk + rantai markup), jadi cukup **1 tarikan untuk semua sesi**.

Catatan: `/api/products` adalah katalog publik. Endpoint lama `/api/reseller/products` (per-apikey) tetap dipakai untuk **validasi apikey** saat admin mengisi APIKEY.

## 2. Apa yang berubah, dari bot ke admin sesi

### 2.1 Admin sesi mengisi APIKEY
Tidak berubah perilakunya. `setupApiKey` tetap memvalidasi key ke `/api/reseller/products` lalu menyimpannya. Bedanya: katalog tidak lagi disalin per sesi dari respons itu, cukup salinan global yang sudah ada (atau ditarik sekali bila belum ada).

### 2.2 Balasan `CH` (daftar harga)
- Isi dan format **tidak berubah**: `KODE = harga nama [K]/[G]`.
- Sumber data: katalog global (DB bersama), bukan DB sesi.
- Harga per mitra tetap: `harga_modal` global + markup produk (per sesi) + rantai markup.
- Kesegaran data kini < `PRODUCT_CACHE_TTL_SEC` (default diubah ke 30 dtk), dan cron menarik tiap `SYNC_INTERVAL_MIN` (default 5 menit) **sekali** untuk semua sesi.

### 2.3 `BELI` / `KODE.NOMOR`
- Cek "produk tersedia" **tidak lagi** memblokir lokal (`p.aktif`/`status_supplier`).
- Alur baru: pastikan katalog segar (TTL) → produk dikenal → cek saldo → kirim ke ICS → **ICS** yang memutuskan tersedia/stok habis.
- Bila ICS menolak karena stok/produk tidak tersedia, saldo langsung di-refund dan bot membalas format gagal yang sama:
  `<Nama> <KODE>.<TUJUAN> GAGAL. <alasan>. Sal N @HH:MM`
- Produk yang tidak ada di katalog global tetap ditolak lokal ("Produk tidak ditemukan") — tidak mungkin dikirim karena kode tak dikenal.

### 2.4 `LPRDK` (admin)
- Daftar produk berasal dari katalog global; markup tetap per sesi.
- `status_supplier` menampilkan kondisi ICS terakhir (`available` / `empty` / `gangguan`).

### 2.5 Onboarding sesi
- Pesan "Sesi siap" memakai hitungan katalog global.

## 3. Perubahan database

Tabel baru `katalog` di DB global (bukan per sesi):

```sql
CREATE TABLE IF NOT EXISTS katalog (
  kode TEXT PRIMARY KEY,
  nama TEXT NOT NULL DEFAULT '',
  harga_modal INTEGER NOT NULL DEFAULT 0,
  kategori TEXT NOT NULL DEFAULT '',
  status_supplier TEXT NOT NULL DEFAULT 'available',
  stok INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
```

- Lokasi file: `KATALOG_PATH` (default `.data/katalog.sqlite`), satu untuk semua sesi.
- `produk.markup` **tetap** di DB sesi (milik tiap toko). Tidak ada kolom baru di tabel sesi.
- `produk` lama di DB sesi **tidak dihapus**: dibiarkan sebagai arsip. FK `transaksi.produk_id` menunjuk ke situ, jadi riwayat tetap utuh.
- `settings.catalog_synced_at` tidak dipakai lagi (dibiarkan, tidak berbahaya).

## 4. Perubahan kode (ringkas)

| file | perubahan |
|---|---|
| `src/db.js` | `isCndCode` dipindah ke sini tetap; tabel `katalog` + helper global (`openKatalogDb`, `upsertKatalog`, `markKatalogRemoved`, `pruneKatalogCnd`, `listKatalog`, `getKatalog`, `searchKatalog`, `katalogSyncedAt`). Helper `produk` sesi tetap ada untuk markup & kompatibilitas. |
| `src/ics.js` | tambah `ics.catalogPublic(baseUrl)` → `GET /api/products?type=all`. |
| `src/catalog.js` | `syncCatalog` menarik katalog publik **sekali** (single-flight global), tulis ke DB katalog. `ensureFreshCatalog` berbasis TTL global. `syncAllSessions` cukup 1 tarikan. |
| `src/commands/supplier.js` | hapus gate `!p.aktif || status_supplier !== 'available'`; kirim order walau status `empty` (ICS yang memutuskan); pesan gagal stok dari ICS dirapikan. |
| `src/commands/ppob-core.js` | `CH`/`LPRDK` membaca katalog global + markup sesi. |
| `src/apikey.js` | onboarding memakai hitungan katalog global. |
| `src/config.js` | `katalogPath`. |

Harga efektif dihitung di lapisan aplikasi (`priceWithKatalog(katalogRow, markup)`) supaya satu baris katalog global tidak menyimpan markup milik toko lain.

## 5. Migrasi & keamanan VPS

Script: `scripts/migrate-katalog-global.js`

```
node scripts/migrate-katalog-global.js            # dry-run, hanya laporan
node scripts/migrate-katalog-global.js --apply    # buat tabel katalog + tarik ICS sekali
```

Sifat:
- **Idempoten**: `CREATE TABLE IF NOT EXISTS`, upsert per kode, aman diulang.
- **Tidak menyentuh** tabel `produk`, `transaksi`, `agen`, saldo, atau markup.
- Bila ICS gagal diakses, script berhenti dengan exit 1 dan DB tidak berubah (tabel dibuat kosong, kode fallback akan menarik ulang saat runtime).

Langkah deploy aman:

1. Backup: `cp -a ~/client-bot/.data ~/backup-data-$(date +%F)`
2. `git pull`
3. `node scripts/migrate-katalog-global.js` → baca laporan (jumlah produk, sesi yang punya markup).
4. `node scripts/migrate-katalog-global.js --apply`
5. Tambahkan ke `.env` bila ingin ubah default: `PRODUCT_CACHE_TTL_SEC=30`, `SYNC_INTERVAL_MIN=5`.
6. `pm2 restart <id>`
7. Verifikasi: `CH.XDA` membalas harga, `LPRDK` menampilkan produk, satu order uji.

Rollback: `git revert` commit ini + `pm2 restart`. File `.data/katalog.sqlite` boleh dibiarkan (tidak dibaca versi lama) atau dihapus.

## 6. Risiko

| risiko | mitigasi |
|---|---|
| ICS membatasi `/api/products` | 1 request per TTL/cron, single-flight, cooldown 429 |
| Katalog publik beda dari `/api/reseller/products` | sudah dicek: isi sama (katalog global); endpoint reseller tetap dipakai validasi key |
| Order dikirim saat stok kosong lalu gagal | refund otomatis (`finalize gagal`) + alasan dari ICS |
| Markup hilang | markup tidak lagi ditulis ulang saat sync karena berada di DB sesi terpisah |
