# Rencana Task Migrasi Bot Pusat Prod ke ICS

Tanggal verifikasi: 2026-12-23
Branch kerja: `centralisasi-pusat`

## 1. Fakta Terverifikasi

Sumber data prod:

- Bot prod: `/home/production/client-bot`
- Sesi pusat: `.data/sessions/ICS.sqlite`, id sesi `ICS`, label `PUSAT`
- ICS prod: `/home/production/icsweb`, commit `674b3a71`
- Bot prod: commit `459b22e`
- Endpoint `/api/bot/service/...` belum ada di ICS prod.

Status implementasi lokal:

- Endpoint `POST /api/bot/service/migrations/bot-pusat` sudah ada di ICS (`BotMigrationService.js`), idempoten per `batch_id` lewat tabel `bot_migration_batches`.
- Script ekspor bot: `scripts/export-migrasi-pusat.mjs` (default dry-run, `--submit` untuk kirim ke ICS).
- Test lokal lulus: ICS 431 pass, bot 225 pass; uji payload prod di DB lokal (rollback) menghasilkan 1 akun + 3 markup tanpa error.
- Belum di-deploy ke prod. Butuh akses tulis `/home/production` atau operator yang menjalankan langkah deploy.

Isi data pusat saat ini:

- Tabel `agen`: 6 baris
  - 5 root/uplink admin, masing-masing sudah terhubung ke akun ICS lewat `uplink_root`.
  - 1 downline yang akan dimigrasi.
- Tabel `uplink_root`: 5 baris.
- Tabel `ics_users`: 9 akun ICS terhubung.
- `agen` root tidak dibuat ulang di ICS. Root hanya dipakai untuk memetakan sponsor dan markup ke akun ICS yang sudah ada.
- 4 akun ICS terhubung lainnya bukan downline pusat: `140`, `169`, `500`, `869`.

Downline yang dimigrasi:

| Field | Nilai |
|---|---|
| legacy_code | `RS0001` |
| nama | `BERKAHKUOTA` |
| kota/alamat | `WAJO` |
| phone | `087768736447` |
| sponsor | `ADM001` Ahyancell Store |
| sponsor ICS user | `136` (`RS00135`) |
| markup umum edge | `5000` |
| saldo bot | `0` |
| komisi bot | `0` |
| status | aktif |
| nomor paralel | tidak ada |

Markup produk/bulk yang ikut:

| Parent bot | Parent ICS user | Produk | Scope | Markup |
|---|---:|---|---|---:|
| `ADM001` | `136` | `XLA65` | `bulk` | `9000` |
| `ADM003` | `2` | `XDA13` | `bulk` | `5000` |

Tidak dimigrasi:

- `transaksi`
- `mutasi`
- `deposit`
- `deposit_ticket`
- `deposit_seen`
- `order_queue` (72 baris historis: 57 settled, 15 failed)
- `agen_transfer`
- `agen_markup_produk` (kosong)

Catatan risiko:

- Snapshot `list-user-ics.txt` tanggal 15 Des mencatat 11 agen, tetapi DB prod aktif 23 Des hanya 6 agen. Jangan migrasi dari `list-user-ics.txt`.
- 10 downline lama dari snapshot tersebut sudah tidak ada di tabel `agen` prod. Sebagian sudah menjadi akun ICS sendiri (`824`, `869`, `500`, `878`). Perlu konfirmasi bisnis bila masih ada yang dianggap aktif.
- Nomor `087768736447` belum diverifikasi terhadap tabel `users` dan `user_phones` ICS prod. Wajib preflight sebelum cutover.

## 2. Task 1: Endpoint Migrasi ICS

Target endpoint:

`POST /api/bot/service/migrations/bot-pusat`

File utama:

- `D:\code\icsweb\backend\src\routes\centralisasiService.js`
- `D:\code\icsweb\backend\scripts\migrate_centralisasi_pusat.js`
- `D:\code\icsweb\backend\test\botMigration.test.js`

Payload yang dipakai untuk prod:

```json
{
  "batch_id": "mig-bot-pusat-20261223-001",
  "source": "bot-pusat-prod",
  "uplinks": [
    { "legacy_code": "ADM001", "ics_user_id": 136 },
    { "legacy_code": "ADM002", "ics_user_id": 786 },
    { "legacy_code": "ADM003", "ics_user_id": 2 },
    { "legacy_code": "ADM004", "ics_user_id": 824 },
    { "legacy_code": "ADM005", "ics_user_id": 878 }
  ],
  "accounts": [
    {
      "legacy_code": "RS0001",
      "legacy_parent_code": "ADM001",
      "sponsor_ics_user_id": 136,
      "nama": "BERKAHKUOTA",
      "alamat": "WAJO",
      "phone": "087768736447",
      "nomor_lain": [],
      "saldo": 0,
      "komisi": 0,
      "status": "active",
      "pin_hash_legacy": null
    }
  ],
  "markups": [
    {
      "legacy_parent_code": "ADM001",
      "legacy_child_code": "RS0001",
      "sponsor_ics_user_id": 136,
      "child_legacy_code": "RS0001",
      "product_code": null,
      "scope": "edge",
      "markup": 5000
    },
    {
      "legacy_parent_code": "ADM001",
      "sponsor_ics_user_id": 136,
      "product_code": "XLA65",
      "scope": "bulk",
      "markup": 9000
    },
    {
      "legacy_parent_code": "ADM003",
      "sponsor_ics_user_id": 2,
      "product_code": "XDA13",
      "scope": "bulk",
      "markup": 5000
    }
  ]
}
```

Aturan implementasi:

- Service auth wajib: `Authorization: Bearer <BOT_SERVICE_KEY>` dan `X-Bot-Request-Id`.
- `uplinks` hanya validasi dan audit. Jangan membuat atau menimpa akun ICS existing.
- `accounts` hanya membuat akun non-root yang belum ada.
- Sponsor wajib ada dan aktif (`is_active = 1`, `verif = 1`, `network_status = 'active'`). Jika tidak, tolak `SPONSOR_INACTIVE`.
- `phone` dinormalisasi ke format lokal `08...`; cek duplikat di `users` dan `user_phones`. Jika sudah dipakai, tolak `PHONE_TAKEN` atau kembalikan status `already_exists` hanya jika akun itu hasil migrasi dengan nomor sama.
- `pin_hash_legacy` tidak dipakai. Akun hasil migrasi wajib aktivasi dan set PIN ICS.
- `email` tidak wajib; diisi saat aktivasi bot.
- `activation_source = 'migration'`, `auto_active` mengikuti `status`.
- `saldo` dan `komisi` awal hanya ditulis bila lebih dari 0:
  - `rekap` idempoten dengan `order_source = 'migration'`, `kodeproduk = 'DEPOSIT'`, `status = 'success'`, `saldo_awal = 0`, `saldo_akhir = saldo`.
  - `commission_ledger` idempoten dengan `type = 'commission_in'`, `refid` migrasi, `note` bertanda migrasi.
- Tulis audit `ACTIVATION_MIGRATION` berisi `legacy_code`, `legacy_parent_code`, `batch_id`, `sponsor_ics_user_id`.
- Idempotensi:
  - Tambahkan tabel `bot_migration_batches` di migrasi skema dengan primary key `batch_id` dan kolom `result_json`.
  - Batch yang sama harus mengembalikan hasil tersimpan tanpa menulis ulang data.
  - Retry dengan `batch_id` berbeda tetap aman karena nomor unik dan unique key `network_markups` serta refid ledger.
- Markup:
  - `scope = 'edge'` memetakan `sponsor_user_id = sponsor_ics_user_id`, `child_user_id = akun hasil migrasi`, `product_code = null` untuk markup umum.
  - `scope = 'bulk'` memetakan `sponsor_user_id = sponsor_ics_user_id`, `child_user_id = NULL`, `product_code` terisi.
  - Nilai markup negatif ditolak. Nilai 0 tidak perlu ditulis.
- Respons memuat jumlah `created`, `existing`, `failed`, dan detail per baris.
- Jangan import riwayat transaksi, deposit, mutasi, atau order queue.

Test minimal:

- Batch prod membuat 1 akun dan 3 markup, sponsor mengarah ke user `136`.
- Batch dijalankan ulang tidak menggandakan user, nomor, markup, rekap, ledger, atau audit.
- Nomor sudah dipakai ditolak.
- Sponsor nonaktif ditolak.
- Payload markup bulk tersimpan dengan `child_user_id = NULL`.
- Akun lama nonaktif tidak otomatis menjadi aktif.

## 3. Task 2: Script Ekspor Migrasi Bot

Target file:

- `D:\code\bot_client\scripts\export-migrasi-pusat.mjs`
- opsional test: `D:\code\bot_client\test\migration-export.test.js`

Perilaku script:

- Default dry-run: hanya membaca SQLite `--session ICS` dan menulis JSON ke `--output`.
- Opsi `--session`, `--output`, `--batch-id`, `--submit`.
- Mode submit memanggil `POST /api/bot/service/migrations/bot-pusat` memakai `ICS_API_BASE` dan `BOT_SERVICE_KEY`.
- Tidak mencetak secret, token, atau PIN hash.
- Filter:
  - `agen.senior_id IS NULL` masuk `uplinks` lewat `uplink_root`.
  - `agen.senior_id IS NOT NULL` masuk `accounts`.
  - `agen.markup > 0` masuk edge markup.
  - `agen_jaringan_markup` masuk bulk markup.
  - `agen_markup_produk` bila ada masuk edge markup per produk.
  - `agen_nomor` bila ada masuk `nomor_lain`.
- Abaikan semua tabel riwayat.
- Mode dry-run prod harus menghasilkan tepat 1 akun dan 3 markup sesuai bagian 1.

## 4. Task 3: Preflight Prod

Perintah yang wajib dijalankan sebelum cutover:

```sql
SELECT id, kodereseller, nama, nomor, referral_code, is_active, verif, network_status
FROM users
WHERE id IN (2, 136, 786, 824, 878);

SELECT id, kodereseller, nama, nomor, referral_code
FROM users
WHERE nomor LIKE '%087768736447%' OR nomor LIKE '%87768736447%';

SELECT user_id, phone, is_primary
FROM user_phones
WHERE phone = '087768736447';

SELECT sponsor_user_id, child_user_id, product_code, scope, markup
FROM network_markups
WHERE product_code IN ('XLA65', 'XDA13')
  OR child_user_id IS NOT NULL;
```

Checklist preflight:

- Backup `.data/sessions/ICS.sqlite`, `.auth/state.sqlite`, dan database ICS prod.
- Pastikan tidak ada `order_queue` berstatus aktif.
- Pastikan semua tiket deposit pending sudah dibatalkan atau direkonsiliasi.
- Pastikan `referral_code` kelima uplink sudah ada.
- Pastikan sponsor ICS `136` dalam status aktif dan terverifikasi.
- Pastikan nomor `087768736447` belum terdaftar di ICS.
- Konfirmasi bisnis untuk 10 downline lama dari snapshot 15 Des.

## 5. Task 4: Urutan Cutover

1. Umumkan freeze order dan deposit bot pusat.
2. Selesaikan order in-flight dan batalkan tiket deposit pending.
3. Backup database bot dan ICS.
4. Deploy backend ICS branch `centralisasi-pusat`.
5. Jalankan `node scripts/migrate_centralisasi_pusat.js` di ICS prod.
6. Jalankan ekspor dry-run bot dan periksa hasil: 1 akun, 3 markup.
7. Submit batch migrasi ke ICS.
8. Verifikasi jumlah akun, sponsor, markup, saldo, komisi, dan audit.
9. Deploy bot pusat branch `centralisasi-pusat` dan isi env service key/webhook.
10. Aktifkan mode ICS dan lepaskan freeze.
11. Uji command pusat: `SAL`, `CH`, `LDL`, `SD`, `REK`, `LAP`, `REF`, `CEK`.
12. Uji satu order kecil dan satu deposit kecil di lingkungan uji.
13. Pantau error API, order, deposit, dan aktivasi minimal 24 jam.

## 6. Acceptance Criteria

- Hanya `RS0001` yang menjadi akun ICS baru dengan `referred_by_user_id = 136`.
- Kode reseller baru mengikuti ICS (`RSxxxxx`); `RS0001` hanya tersimpan di audit sebagai `legacy_code`.
- Nomor `087768736447` terdaftar sebagai nomor utama di `user_phones`.
- Markup edge umum `5000` untuk child hasil migrasi tersimpan.
- Bulk markup `XLA65 = 9000` milik ICS user `136` tersimpan.
- Bulk markup `XDA13 = 5000` milik ICS user `2` tersimpan.
- Saldo dan komisi akun hasil migrasi tetap `0`; tidak ada baris ledger nol.
- Tidak ada data transaksi, deposit, mutasi, atau order queue yang diimpor.
- Batch migrasi idempoten dan dapat dijalankan ulang tanpa duplikasi.
- Tidak ada akun root yang dibuat ulang di ICS.

## 7. Rollback

- Sebelum ada transaksi baru di ICS: hentikan bot mode ICS, restore snapshot DB, rollback commit aplikasi.
- Setelah ada transaksi baru: jangan restore saldo lama; lakukan koreksi maju dengan rekonsiliasi di ICS.
- Untuk membatalkan satu akun hasil migrasi secara manual hanya bila belum ada transaksi: nonaktifkan akun dan hapus markup migrasi setelah audit diverifikasi.
