# Ajuan: Kerja Sisi ICS untuk Integrasi Bot Pusat (v12)

Untuk: **AI Agent / tim teknis ICS** (repo `icsweb`).
Dari: owner bot = admin ICS (`is_admin = true`).
Tanggal: 2026-12-04.
Sumber: `prd-bot-pusat-ics-oauth.md` (v12) + `tasks/analysis-bot-pusat-ics.md` (verifikasi kode).

---

## 0. Ringkas

Integrasi bot pusat (kubu pengguna) butuh **perubahan kecil di sisi ICS**. Mayoritas endpoint sudah ada dan dipakai apa adanya; yang diminta di sini hanya item yang jadi prasyarat agar bot bisa berjalan aman dan benar. Semua item sudah dipetakan ke lokasi kode (branch `master`).

Nol perubahan untuk katalog (pakai `/reseller/products` existing). Nol perubahan model uang (sudah cocok, lihat PRD #2).

---

## 1. Kerja wajib (bloker bot) — urutan kerja

| # | Item | Lokasi kode | Detail |
|---|---|---|---|
| 1 | **`kodereseller` di payload `POST /sso/verify`** | `SSOController.js:157` | Tambah 1 field `kodereseller: user.kodereseller` di response verify. Tanpa ini bot tak bisa menautkan akun OAuth ke uplink. |
| 2 | **`order_source` opsional di `POST /reseller/trx`** | `ResellerController.js:301,335` + `TransactionService.createTransaction` | Terima `order_source` opsional (whitelist `'bot'`), teruskan ke service, simpan di `rekap.order_source`. |
| 3 | **Cabang `order_source='bot'` di `NotificationService`** | `NotificationService.js:210-221` | Jangan jatuh ke email default; lanjuti ke jalur webhook bot. |
| 4 | **Pemisahan OAuth WL vs bot (`client`/`aud`)** | `SSOController.js`, `resellerMiddleware.js` | 2 secret (`SSO_CLIENT_SECRET_WL/BOT`), 2 allowlist (`ALLOWED_REDIRECT_URIS_WL/BOT`), `resellerAuth` tolak `aud != 'wl'`, skip auto-webhook saat `client=bot`. |
| 5 | **Webhook bot terpisah** | `ResellerController.js:41`, `ResellerDepositController.js:12` | Env `BOT_WEBHOOK_URL` + `BOT_WEBHOOK_SECRET`; cabang `pushResellerWebhook`/`pushDepositWebhook` berdasarkan `order_source`; `order_source` ditambahkan ke baris deposit. **Jangan hardcode port** (3000 lokal = frontend). |
| 6 | **Isi env produksi** | `.env` | `ALLOWED_REDIRECT_URIS_BOT` diisi; override `X-Global-Secret` dan `WL_SECRET` (sekarang default hardcoded di kode — risiko). |

## 2. Kerja opsional (tidak bloker)

| # | Item | Ukuran | Manfaat |
|---|---|---|---|
| 7 | `is_active`/`verif` di `GET /reseller/profile` | ~3 baris | Bot bisa cek status akun sebelum order (hindari tolak lewat trx). |
| 8 | `GET /reseller/deposits?from&to` | ~20 baris | Rekonsiliasi deposit (matching by nominal FIFO rawan lewat). |
| 9 | `error_code` eksplisit pada penolakan supplier | sedang | Bot tidak perlu tafsir teks untuk deteksi limit/kesalahan. |
| 10 | Frontend: tombol "Mulai gunakan WhatsApp untuk Transaksi" | kecil | `GET /sso?redirect_uri=<BOT_CALLBACK>&client=bot`; teks halaman `/sso` dinamis per client (sekarang "White-Label Platform"). |

## 3. Kontrak yang sudah dikonfirmasi (dipakai bot, tidak diubah)

- Order: `POST /reseller/trx`, body `{product_code, dest_number, ref_id_custom, markup_amount, order_source:'bot'}`. `markup_amount` dipotong di atas `harga` (`modal_bot`). Idempoten per `refid + kodereseller`.
- Status: `GET /reseller/trx/:refid`. `timeout_pending` **bukan** gagal.
- Katalog: `GET /reseller/products` — global, `price` = `modal_bot`. Rate 1 req/5s per `kodereseller`.
- Profil/saldo: `GET /reseller/profile` → `balance`.
- Deposit: `POST /reseller/deposit`; tiket ke rekening global owner (`bca_account_no`). Webhook deposit **tanpa HMAC**, hanya `X-Global-Secret`.
- Webhook trx: HMAC `X-Signature` + `X-Global-Secret`; retry 5x.
- Refund gagal final = penuh (`harga + markup_amount`). ✅

## 4. Pertanyaan konfirmasi

1. Timeline: berapa lama 6 item wajib siap? Bot bisa mulai Fase A–C paralel (DB, OAuth scaffolding, katalog) tanpa menunggu.
2. `BOT_WEBHOOK_URL`/`BOT_WEBHOOK_SECRET` ditetapkan dari sisi mana — bot sediakan, atau ICS yang isi? (Minta bot kirim nilai env.)
3. Konfirmasi: `users.kodereseller` **belum UNIQUE** — apakah item #1 aman untuk kasus duplikat kodereseller? (Bot catat risiko, bukan bloker.)
4. Perlukah bot terima notifikasi saat meng kedua webhook `X-Global-Secret` di produksi?

---

## 5. Pernyataan kesiapan

Bot siap mulai begitu item #1, #2, #4, #5, #6 selesai. Item #3 dan #7–10 bisa menyusul tanpa menahan bot. Kolaborasi dua arah: bot menyesuaikan bila bisa; ICS menyiapkan perubahan yang memang diperlukan. Mohon konfirmasi pekerjaan dan estimasi.
