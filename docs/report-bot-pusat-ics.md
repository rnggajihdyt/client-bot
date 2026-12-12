# Report Implementasi: Sisi ICS Bot Pusat (PRD v12)

Tanggal: 2026-12-04 s.d. 2026-12-05.
Sumber: `ajuan-agent-ics-v12.md` (6 wajib + 4 opsional).
Implementasi awal: `11d1ef2`; laporan awal: `b419ee3` (keduanya sudah di-push ke `origin/master`).

## 1. Status item implementasi

| # | Item | Status | Lokasi |
|---|---|---|---|
| 1 | `kodereseller` di payload `POST /sso/verify` | Selesai | `SSOController.js` |
| 2 | `order_source` di transaksi reseller | Selesai | `ResellerController.js`, `TransactionService.js` |
| 3 | Routing notifikasi berdasarkan `order_source` | Selesai | `NotificationService.js` |
| 4 | OAuth WL/Bot terpisah | Selesai | `SSOController.js`, `resellerMiddleware.js` |
| 5 | Webhook bot terpisah | Selesai | `ResellerController.js`, `ResellerDepositController.js` |
| 6 | Env produksi | Perlu konfigurasi | `BOT_WEBHOOK_URL`, secret callback, dan allowlist produksi perlu nilai operasional |
| 7 | Profil status | Selesai | `ResellerController.js` |
| 8 | Rekonsiliasi deposit | Selesai | `ResellerController.js`, route `/reseller/deposits` dan `/bot/deposits` |
| 9 | `error_code` | Selesai | `ResellerController.js` |
| 10 | Tombol dan teks dashboard | Selesai | Frontend SSO/dashboard |

## 2. OAuth dan pemisahan API

- `POST /sso/authorize?client=bot|wl` menerima client WL atau bot.
- Allowlist terpisah: `ALLOWED_REDIRECT_URIS_WL`, `ALLOWED_REDIRECT_URIS_BOT`. Keduanya wajib berisi URI yang diizinkan; kosong atau tidak cocok ditolak.
- Secret client terpisah, dengan fallback legacy untuk WL.
- `aud` token mengikuti client. `resellerAuth` menerima `aud='wl'` atau token lama tanpa `aud`; `botAuth` mewajibkan `aud='bot'`. API key plain hanya jalur WL.
- Keputusan endpoint: `/bot/*` adalah prefix khusus untuk Bot Pusat, `/reseller/*` tetap jalur WL. PRD sebelumnya hanya menyebut `/reseller/*`; endpoint alias bot kini didokumentasikan di `prd-bot-pusat-ics-oauth.md`.
- `/bot/*` mencakup profile, products, trx, status, deposit methods, deposit, status deposit, dan daftar deposit.

## 3. Webhook dan deposit aktif BCA

- `order_source='bot'` mengarahkan webhook transaksi ke `BOT_WEBHOOK_URL`; webhook WL tetap memakai URL WL masing-masing.
- Webhook deposit bot memakai event `deposit.success` atau `deposit.failed`, refid, `ics_reference`, amount, status, dan header `X-Global-Secret`. Callback transaksi memakai tanda tangan HMAC sesuai implementasi.
- Deposit BCA bot menyimpan `order_source='bot'` di rekap.
- `BankDepositService.createDeposit` menyimpan tiket transfer penuh pada `rekap.harga`. `processIfMatch` mencocokkan nominal mutasi dengan `rekap.harga`, menambahkan nominal penuh ke saldo, dan mengisi saldo akhir rekap. Jalur ini tidak mengurangi kode unik apabila kode tersebut bagian tiket/nominal mutasi.
- Temuan audit: `cleanupExpiredDeposits` sebelumnya tidak memilih atau meneruskan `order_source`, sehingga webhook deposit bot expired bisa jatuh ke endpoint WL. Sudah diperbaiki agar event failed tetap masuk jalur Bot Pusat.
- Endpoint callback inbound ditentukan bot melalui `BOT_WEBHOOK_URL`. Path callback tidak didefinisikan di repo ICS, jadi tidak dapat diverifikasi di sini.
- QRIS/QRISv2 deprecated dan tidak diinvestigasi atau diubah.

## 4. Perubahan audit

- `SSOController.authorize`: allowlist kosong/tidak ada kini fail-closed.
- `BankDepositService.cleanupExpiredDeposits`: ambil dan teruskan `order_source` ke webhook failed.
- Tes baru di `backend/test/botIntegrationAudit.test.js`: allowlist kosong/missing/valid/invalid dan isolasi client; deposit BCA penuh dan webhook success/failed.
- Tes `backend/test/bankDepositExpiry.test.js` diperbarui untuk field order_source.
- `prd-bot-pusat-ics-oauth.md` dan report ini diperbarui untuk keputusan endpoint dan hasil audit.

## 5. Hasil verifikasi audit

| Tes | Hasil |
|---|---|
| Unit `test/botIntegrationAudit.test.js` + `test/bankDepositExpiry.test.js` | **7 PASS, 0 FAIL**: allowlist kosong/missing/valid/invalid + isolasi client, deposit BCA penuh, webhook success/failed, routing expiry |
| Backend `npm test` | **378 PASS, 0 FAIL** |
| Integrasi HTTP lokal | Terhalang: MySQL lokal port 3306 tidak aktif; server lokal tidak berjalan |
| Webhook endpoint publik | Tidak diuji; `BOT_WEBHOOK_URL` produksi tidak tersedia |

Tes audit memakai stub database dan HTTP, tidak menyentuh produksi maupun DB lokal.

## 6. Catatan DB

- Tes integrasi sebelumnya memakai DB terpisah `db_ics_test`, tidak menyentuh produksi.
- Deploy ke DB lain memerlukan migrasi yang berlaku pada repo, termasuk `npm run migrate` dan `npm run migrate:profit-baseline` bila skema membutuhkan kolom baseline profit.

## 7. Sebelum Bot Pusat live

1. Isi `BOT_WEBHOOK_URL` dengan endpoint publik bot dan sepakati konfigurasi secret callback.
2. Isi allowlist WL dan Bot dengan callback resmi tiap client.
3. Set `GLOBAL_SECRET_HEADER` di environment produksi.
4. Jalankan webhook end-to-end ke endpoint bot setelah URL tersedia.
5. Frontend lint lama memiliki temuan terdokumentasi di report awal; tidak termasuk scope audit ini.
