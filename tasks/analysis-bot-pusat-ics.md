# Analisis Kebutuhan: Bot Pusat ICS (OAuth) — DETAILED v2

Sumber: `prd-bot-pusat-ics-oauth (2).md` (v12) + `proposal-agent-ics.md`.
Dicocokkan dengan kode ICS, branch `master`, per 2026-12-04. Semua referensi baris verifiable.
Status: **catatan analisis, bukan keputusan implementasi.** Pranala keputusan final: `plan.md`.

---

## 1. Peta endpoint ICS yang relevan

| Kebutuhan | Endpoint | Auth | Kode |
|---|---|---|---|
| OAuth authorize | `POST /sso/authorize` | JWT user (`userGuard`) | `SSOController.js:23` |
| OAuth tukar code | `POST /sso/verify` | `client_secret` | `SSOController.js:105` |
| Transaksi | `POST /reseller/trx` | apikey / WL token | `ResellerController.js:299` |
| Status transaksi | `GET /reseller/trx/:refid` | apikey / WL token | `ResellerController.js:465` |
| Katalog | `GET /reseller/products` | apikey / WL token | `ResellerController.js:251` |
| Profil + saldo | `GET /reseller/profile` | apikey / WL token | `ResellerController.js:203` |
| Deposit methods | `GET /reseller/deposit/methods` | apikey / WL token | `ResellerDepositController.js` |
| Buat deposit | `POST /reseller/deposit` | apikey / WL token | `ResellerDepositController.js:152` |
| Status deposit | `GET /reseller/deposit/:ref_id_custom` | apikey / WL token | `ResellerDepositController.js:273` |
| Webhook mutasi BCA | `POST /webhook/bca-mutasi` | `x-bca-secret` (setting) | `BcaWebhookController.js:21` |
| Webhook supplier (12+ jalur) | `POST /webhook/*` | beragam | `routes/index.js:203-240` |
| Profit deduct (deprecated) | `POST /reseller/profit/deduct` | apikey | `ResellerController.js:492` — selalu `ENDPOINT_DEPRECATED` |
| Admin | `/admin/*` (~40 route) | JWT + `users.is_admin` DB | `routes/index.js:69-120` |

---

## 2. Kontrak persis per endpoint

### 2.1 `POST /sso/authorize` — `SSOController.js:23-103`

**Request** (headers: `Authorization: Bearer <JWT login>`):
```json
{ "redirect_uri": "https://bot.example/oauth/callback?state=abc123" }
```

**Prasyarat (gerbang):**
1. JWT valid + punya `kodereseller` (`:26-29`).
2. `ApiKeyService.getInfo(kodereseller)` **harus ada dan `active`** (`:31-45`). Belum daftar Developer API → 403 `"Anda belum mendaftar sebagai Developer API..."`. Status dibekukan → 403.
3. `redirect_uri` dicek prefix terhadap `ALLOWED_REDIRECT_URIS` env (`:71-81`). **Kosong = semua URI diterima (warning log saja)** — harus diisi sebelum produksi.

**Efek samping penting (`:53-68`):** webhook apikey **otomatis ditimpa** menjadi `<origin redirect_uri>/api/webhooks/ics-store` via `ApiKeyService.setAutoWebhookWL` (`ApiKeyService.js:154`). Kalau redirect ke domain bot, webhook WL uplink **rusak**. Untuk bot: gate ini per client (lihat #7).

**Response 200:**
```json
{
  "success": true,
  "data": {
    "code": "<88-char hex>",
    "redirect_uri": "https://bot.example/oauth/callback?state=abc123",
    "webhook_updated": true,
    "webhook_message": "Sistem mendeteksi login SSO..."
  }
}
```

**Code:** `crypto.randomUUID().replace(/-/g,'') + randomBytes(16).hex` (`:84`). TTL **5 menit** (`:87-90`), sekali pakai, cleanup interval 60s (`:13-20`). Memory-only — **hilang saat restart**.

### 2.2 `POST /sso/verify` — `SSOController.js:105-181`

**Request:**
```json
{ "code": "<code>", "client_secret": "<SSO_CLIENT_SECRET>" }
```
- `client_secret` wajib = env `SSO_CLIENT_SECRET` (`:112-120`); salah → 401 `Invalid client_secret`.
- Code invalid/expired → 401; code **dihapus** setelah verifikasi sukses (`:134`).

**Response 200:**
```json
{
  "success": true,
  "data": {
    "ics_user_id": 5,
    "username": "rangga",
    "name": "Nama User",
    "email": "user@mail.com",
    "phone": "62856xxxxxxx",
    "balance": 156904,
    "wl_integration_token": "<JWT>",
    "monthly_transactions": 12,
    "prev_monthly_transactions": 40,
    "total_transactions": 520
  }
}
```

**Gap:** `kode_reseller` **tidak ada** di payload — hanya di dalam JWT (`:146-149`). Bot harus decode JWT atau panggil `/reseller/profile`. Fix 1 baris: tambah `kodereseller: user.kodereseller`.

**JWT** (`:146-150`): `{ kodereseller, type: 'wl_integration_token' }`, signed `SSO_CLIENT_SECRET`, **tanpa expiry**.

**`phone`** (`:161`): `user.nomor.split('@')[0]` — kolom `users.nomor` disimpan sebagai JID WA (`xxx@s.whatsapp.net`, UNIQUE, `schema.sql:311`). Bisa `null`.

### 2.3 `POST /reseller/trx` — `ResellerController.js:299-463` + `TransactionService.createTransaction:23`

**Auth** (`resellerMiddleware.js:35-125`):
- `Bearer <api_key_plain>` → hash SHA256 → `api_keys.api_key_hash`, status harus `active` (`:106-109`).
- **ATAU** `Bearer <wl_integration_token>` (JWT, secret `SSO_CLIENT_SECRET`, type `wl_integration_token`) (`:61-104`): resolve `users` per `kodereseller`, cek `is_active`, mock `apiKey` tanpa cek `api_keys.status`. Webhook diambil dari `api_keys` asli kalau ada (`:94-98`).
- Maintenance gate: `api_maintenance=true` → 503 semua (`:38-41`).
- Rate limit sebelum handler (lihat #4.4).

**Request body:**
```json
{
  "product_code": "XDA13",          // wajib
  "dest_number": "62856...",        // wajib
  "ref_id_custom": "BOT-...",       // wajib, idempotency key
  "markup_amount": 1000             // opsional, default 0
}
```

**Validasi berurutan (semua sebelum uang dipotong):**

| # | Cek | HTTP | Pesan / Kode | Lokasi |
|---|---|---|---|---|
| 1 | param lengkap | 400 | `Missing parameters: ...` | `ResellerController.js:303` |
| 2 | user ada + kodereseller cocok | 401 | `User tidak ditemukan atau tidak cocok.` | `TransactionService.js:81` |
| 3 | `is_active === 0` | 403 | `Akun Anda dinonaktifkan. Silakan hubungi admin.` | `:89` |
| 4 | `verif != 1` | 403 | `Akun Anda belum terverifikasi...` | `:95` |
| 5 | `email` kosong | 403 | `Anda belum mendaftarkan email...` | `:101` |
| 6 | produk tidak ada di katalog | 404 | `Produk '...' tidak ditemukan atau gagal divalidasi.` | `:125` |
| 7 | stok 0 (non-CND/CFMX/DEMO, single-source) | 400 | `Stok sedang kosong/ditutup` | `:161-165` |
| 8 | antrean RuangKuota penuh (target RDA) | 503 | pesan queue | `:170-182` |
| 9 | anti-dup 48 jam (lihat #4.1) | 400 | `Transaksi sudah pernah dilakukan` | `:286-297` |
| 10 | anti-dup pending < 1 menit (lihat #4.2) | 400 | `Masih ada transaksi pending...` | `:327-351` |
| 11 | saldo kurang (pre-check) | 402 | `Saldo operasional tidak cukup. Saldo Anda: Rp X, Dibutuhkan: Rp Y` | `:196-200` |
| 12 | saldo kurang (dalam lock, atomik) | 402 | sama | `:426-431` |
| 13 | anti-loss `harga < harga_supplier` | 400 | `Maaf, produk sedang dalam penyesuaian sistem...` + alert Telegram | `:221-244` |
| 14 | zero-margin `harga == harga_supplier` | 400 | sama, toggle `allow_zero_margin` | `:246-267` |

**Idempotency (`:35-70`):** `findByRefIdForReseller(refid, kodereseller)` — per `refid + kodereseller`, bukan global. Ref sama:
- status `success` → `{ success: true, message, data, refid, supplier_trxid }`
- `pending` → `{ pending: true, ... }`
- `failed` → `{ error: ... }` (controller mapping ke 400 + `total_refunded`)

**Harga & potong:**
- `harga` = `customPrice` dari controller = `harga_original + api_global_markups` (fallback `harga_final`) — `ResellerController.js:322-329`, `TransactionService.js:187-188`. **Bukan harga supplier.**
- `markupVal` = `options.markupAmount` dari body (`:74`).
- `totalRequired = harga + markupVal` (`:191`).
- Deduct atomik: `UPDATE users SET saldo = saldo - ? WHERE id = ? AND saldo >= ?` (`:434-437`).
- **Anti-loss guard** (`:221-267`): `harga - hargaSupplier < 0` → tolak. Bot **tidak bisa** jual di bawah modal supplier. Alert Telegram admin.

**Response pending (HTTP 200)** — jalur normal:
```json
{
  "success": true,
  "data": {
    "refid": "BOT-...",
    "ics_reference": 1234,
    "status": "pending",
    "product_code": "XDA13",
    "dest_number": "62856...",
    "modal_price": 42000,
    "harga": 42000,
    "markup_amount": 1000,
    "total_deducted": 43000,
    "balance_remaining": 113904,
    "message": "Transaksi berhasil dikirim ke antrean provider (Total terpotong: Rp 43.000)",
    "supplier_trxid": null
  }
}
```
Catatan: `modal_price`/`harga` = harga jual ICS (misleading naming, bukan HPP). `balance_remaining` = saldo fresh.

**Response gagal instan (HTTP 400):** `success: false` + `data.status = 'failed'`, `total_deducted: 0`, `total_refunded: 43000`.

**Response sukses instan (HTTP 200):** `status: 'success'`, webhook final tetap di-push asinkron (`:404-409`).

**Timeout supplier:** `result.timeout` → status HTTP 200 `pending` + webhook `pending` (`:432-435`). **Bukan gagal.**

### 2.4 Status machine transaksi ICS

Status enum `rekap.status` (`schema.sql:188`): `success | failed | pending | unpaid | timeout_pending`.

```
POST /reseller/trx
  └─ Phase 1 (lock user row, deduct saldo, INSERT rekap status='pending', COMMIT <100ms)
      └─ Phase 2 (panggil supplier, loop failover, tanpa DB lock, 5-60s)
          ├─ success instan   → status='success'  (webhook supplier menyusul, idempoten)
          ├─ gagal supplier   → status='failed' + REFUND saldo += harga+markup (`:1155-1183`)
          ├─ timeout jaringan → status='timeout_pending' + TIDAK refund (`:1184-1194`)
          └─ pending supplier → tetap 'pending'
Webhook supplier (12+ jalur) / PendingMonitor (scheduler 2 menit)
  ├─ sukses  → WHERE status IN ('pending','timeout_pending') → 'success'
  ├─ gagal   → sama → 'failed' + refund penuh (`WebhookController.js:253-264,269-310`)
  └─ race guard: affectedRows=0 → sudah difinalisasi handler lain, skip refund (`:1159-1163`)
```

**PendingMonitorService** (`PendingMonitorService.js:33-99`), scheduler tiap 2 menit:
- Auto-recovery: `pending`/`timeout_pending` yang punya webhook log → resolve dari pesan webhook (`RECOVER_THRESHOLD_MINUTES: 3`).
- `timeout_pending` > **1 jam** → alert admin Telegram.
- `pending` > **24 jam** tanpa webhook sama sekali → alert admin.
- Manual resolve admin → success/failed + push webhook (`:543-608`).

**Implikasi bot (FR-25):** `timeout_pending` **bukan** gagal. Uang tetap terpotong, bisa jadi sukses belakangan. Bot wajib menahan hold sampai final. Praktisnya: bot poll `GET /reseller/trx/:refid` sampai status `success|failed`; kalau ICS alert admin dan manual-resolve, webhook akan menyusul.

### 2.5 Webhook status transaksi — `ResellerController.pushResellerWebhook:41-199`

**Penerima:** `api_keys.webhook_url` **satu kolom** per kodereseller (`TransactionModel.getApiKeyByReseller:554-557`) — hanya kalau `status='active'` DAN `webhook_url` terisi. Tanpa itu webhook **dilewati diam-diam** (`:44-47`).

**Payload** (`:107-126`):
```json
{
  "success": true,
  "status": "success",
  "refid": "BOT-...",
  "ref_id": "BOT-...",
  "supplier_trxid": "TRX-...",
  "sn": "...",
  "kode_produk": "XDA13",
  "nomor_tujuan": "62856...",
  "modal_price": 42000,
  "harga": 42000,
  "markup_amount": 1000,
  "total_deducted": 43000,
  "kodereseller": "RS00001",
  "ics_reference": 1234,
  "ref_id_custom": "BOT-...",
  "message": "...",
  "note": "...",
  "updated_at": "2026-12-04T..."
}
```

**Jika gagal** tambahan (`:128-137`):
```json
{
  "total_refunded": 43000,
  "refund_breakdown": {
    "modal_refunded": 42000,
    "markup_refunded": 1000,
    "total_refunded_to_reseller": 43000
  },
  "action_required": "White-Label wajib merefund saldo member Rp 43.000 dan membatalkan pencatatan profit toko Rp 1.000"
}
```
Catatan: `action_required` mengandaikan WL yang mencatat profit — untuk bot ini justru sesuai (bot yang catat profit). `total_deducted: 0` saat gagal + `total_refunded` = nilai penuh. ✅ cocok FR refund penuh.

**Signature:** `X-Signature = HMAC-SHA256(json, api_keys.api_key_hash)` + header `X-Global-Secret` (env, default hardcoded `'9808ff8d-...'` di kode — `:140-141`, **harus dioverride di .env produksi**).

**Retry:** 5 percobaan, jeda `0/3/6/12/24s`, timeout request 10s, log tiap percobaan ke `reseller_callback_logs` (`:152-196`).

**Suppression sniper:** `order_source='sniper'` + gagal + bukan permanent fail → webhook **tidak dikirim** (`:49-56`). Bot tidak terdampak (order_source beda).

### 2.6 Deposit — `ResellerDepositController.js` + `BankDepositService.js`

**Metode (`POST /reseller/deposit`, `ResellerDepositController.js:152-266`):**

| method | Penyedia | nominal | unique code | tujuan uang |
|---|---|---|---|---|
| `qris` | Tokopay | bebas | n/a | gateway |
| `qrisv2` | Qiospay | bebas | n/a | gateway |
| `bca` | Bank otomatis | min 1000, max `bca_max_nominal` (default 50 juta) | 3 digit (jika `exact_amount=false`) | **rekening global** `bca_account_no`/`bca_account_name` (`ResellerDepositController.js:181-183`) |

**`bca` detail (`BankDepositService.js`):**
- `exact_amount=true` → transfer harus **persis** `amount` (tanpa kode unik), `:60-69`.
- default → `total_transfer = amount + unique_code` (3 digit, dicari agar tidak bentrok pending lain, `:70-99`).
- Insert `rekap`: `kodeproduk='DEPOSIT'`, `status='unpaid'`, `nomor='BCA OTOMATIS'` (`:112-123`).
- Expired: 3 jam (`:136`).
- **Matching** (`processIfMatch:148-215`): webhook mutasi BCA dari Automa Chrome Extension (`POST /webhook/bca-mutasi`, body HTML `text/plain`, header `x-bca-secret` dari setting `bca_webhook_secret`, respond 202 + proses background) → parse kredit → cari `rekap` `unpaid` dengan `harga == nominal` **FIFO** → credit `users.saldo` atomik → status `success` → **webhook `deposit.success`** (`:194-195`) + notifikasi.

**Webhook deposit** (`pushDepositWebhook:12-140`): payload
```json
{
  "event": "deposit.success",
  "ics_reference": 1234,
  "ref_id": "BCA-...",
  "refid": "BCA-...",
  "ref_id_custom": "BCA-...",
  "amount": 43000,
  "status": "SUCCESS",
  "timestamp": "..."
}
```
Header: **`X-Global-Secret` saja — TANPA `X-Signature` HMAC** (`:90-95`). Retry 5x sama seperti trx.

**Status deposit** (`checkDepositStatus:273-319`): idempoten — ref lama → `"Invoice existing retrieved"` dengan QR / no. rekening.

**Implikasi bot (US-009):**
- Downline transfer ke rekening global owner — tiket dibuat oleh **bot memakai kredensial uplink** (`POST /reseller/deposit` dengan token OAuth uplink, `kodereseller` = uplink). ✅ sesuai PRD, tanpa field baru.
- Idempoten per `ref_id_custom` ✅ (`deposit_seen` bot = duplikasi dari idempotency ICS).
- **Kelemahan model deposit BCA otomatis:** matching by nominal, FIFO, satu rekening global. Kalau 2 deposit pending bernominal `amount` sama dan `exact_amount=false`, kode unik yang membedakan. **Rekonsiliasi wajib** — webhook deposit bisa lewat (Automa mati, extension gagal parse) → deposit menggantung `unpaid` sampai mutasi berikutnya masuk. Bot perlu: poll `GET /reseller/deposit/:ref` + fallback manual admin.
- Tidak ada endpoint daftar deposit per periode untuk reseller → gap rekonsiliasi (kecil).

---

## 3. Katalog

`GET /reseller/products` (`ResellerController.js:251-300`):
- 13 field: `code, name, description, price, status, stock, type, provider, kategori, sub, is_discount, discount, category_slug`.
- `price` = `harga_original + api_global_markups` (fallback `harga_final`), **per katalog global** (bukan per user) — `:253-268`.
- `api_global_markups` (`schema.sql:22-30`): pattern prefix/`ALL`, markup terbesar menang (`ResellerModels.calculateMarkup:23-41`).
- **Rate limit: 1 req / 5 detik per `kodereseller`** (`routes/index.js:195-202`).
- CND ikut dalam katalog (tidak dibuang) — cocok FR-6. Validasi: `type='cnd'` ada di respons (`?type=` tidak diterima di endpoint ini; selalu `type:'all'`).
- Stok realtime dengan cache 5 detik (`CACHE_TTL_STOCK`), fallback snapshot 60 detik.

**Keputusan v11 (katalog bot):** bot fetch endpoint ini **SEKALI** pakai **satu token service**, cache ~60s, layani semua uplink. Harga global & identik semua `kodereseller`, jadi tak perlu fetch per-uplink. Rate limit 1/5s tak tercapai (1 token + cache). Nol perubahan ICS untuk katalog. Lihat PRD #2.2.

**JANGAN pakai `GET /api/products`** (publik, `ProductController.getProducts:38` → `ProductService.fetchProducts`):
- Mengembalikan **harga retail** `harga_final = harga_original + general_markup − discount` (`ProductService.js:831,1393,2071`), **bukan** `modal_bot`.
- `ProductService` **tidak memuat** `api_global_markups` sama sekali (grep 0 match) → tak bisa hasilkan harga reseller.
- `harga_original` dihapus untuk non-admin (`ProductService.js:4964-4967`) → bot tak bisa hitung modal.
- `type` **wajib** (`?type=all`); kosong → 400 (`ProductService.js:57`).
- Memakainya → bot salah modal, bisa rugi diam-diam saat `api_global_markup ≠ general_markup`. Mengubah `/api/products` agar ekspos harga reseller juga ditolak (bocorkan harga reseller ke publik + duplikasi logika harga).

---

## 4. Guard yang membatasi bot (kritis, belum semua disebut PRD)

### 4.1 Anti-duplicate 48 jam — `TransactionService.js:281-297`
Order dengan `kodeproduk + nomor` sama yang **sudah sukses dalam 2 hari terakhir** ditolak (400 `Transaksi sudah pernah dilakukan`). KECUALI: CND (`CND*`) dan produk manual.

**Dampak bot:**
- Retransaksi nomor sama produk sama dalam 48 jam **terblokir** — downline top-up ulang nomor sama harus nunggu. Ini perilaku bisnis ICS yang benar (anti-spam), tapi PRD bot belum menyebutnya. Bot harus meneruskan pesan tolak apa adanya (`cleanSupplierReason` sudah sanitasi).
- Untuk CND bebas.

### 4.2 Duplicate pending — `TransactionService.js:327-420`
Sudah ada order `pending` untuk `kodeproduk + nomor` sama:
- umur < **1 menit** → tolak.
- umur ≥ 1 menit + ada webhook log → **resolve zombie** (sukses/gagal dari pesan webhook; gagal = refund) lalu order baru **boleh jalan**.
- umur ≥ 1 menit tanpa webhook log → tolak (masih legit pending).
- webhook log ada tapi status tidak jelas → tolak (safety).

**Dampak bot:** bot tidak perlu antrean sendiri untuk kasus ini — ICS sudah menolak/di-resolve. Antrean FIFO bot tetap berguna untuk rate-limit 429 dan cooldown supplier, bukan untuk dedup.

### 4.3 Refid collision global — `schema.sql:207`
`rekap.refid` **UNIQUE global** (bukan per kodereseller) + `deleted_at` soft-delete tetap memblokir pemakaian ulang (`:205`). Bot wajib prefix unik per deployment (mis. `BOT-<ulid>`), dan **refid tidak boleh didaur ulang** walau order gagal. Kebalikan: antrean bot yang menyimpan refid harus persisten.

### 4.4 Rate limit
| Endpoint | Batas | Kunci | 429 message |
|---|---|---|---|
| `POST /reseller/trx` | 30/menit | `kodereseller` | `'Terlalu banyak request transaksi, silakan coba lagi setelah 1 menit.'` |
| `GET /reseller/products` | 1/5 detik | `kodereseller` | `'Terlalu banyak request produk, silakan tunggu 5 detik.'` |
| `/admin/*` aksi | 30/15 menit | IP | `Rate limit exceeded.` |
| `POST /login` | 5/15 menit | IP | — |

`routes/index.js:184-202`, express-rate-limit memory store → **single instance**. Bot pusat = 1 kodereseller per uplink → limit per uplink, tidak saling makan. ✅

### 4.5 Smart routing & stok
- XLA/AKRAB V1 multi-source: `resolveBestSource` bisa pindah supplier; tolak jika semua modal ≥ `harga_jual` (`XlaSourceService`).
- Stok 0 → 400 `Stok sedang kosong/ditutup` (`:161-165`).
- RDA: antrean penuh → tolak **tanpa menyentuh saldo** (`:167-182`).
- Pesan tolak supplier dinormalisasi per channel (`classifyRuangKuota:1825`, classifier OrderDigital `:2060-2112`) — `terlalu_cepat`/`gateway_error` → **pending** (bukan gagal), sisanya failed/pending sesuai pesan. Bot tidak perlu tafsir ulang: cukup ikuti status ICS.

### 4.6 Verifikasi akun (prasyarat transaksi)
`is_active=1` + `verif=1` + `email` terisi (`TransactionService.js:87-105`). Bot tidak bisa cek `verif` dari API (`/reseller/profile` tidak mengekspos) → gap kecil: tambah `verif`/`is_active` di profil, atau bot biarkan ICS menolak dengan pesan jelas.

---

## 5. Model uang vs kode — verifikasi aritmetika

Contoh PRD #3.2 (modal_bot 5.000, markup 1.000/level, deposit 10.000):

| Langkah | Perhitungan di kode ICS | Hasil |
|---|---|---|
| Bot POST `/reseller/trx` `product_code=XDA13` (`modal_bot` = `price` katalog = 5.000), `markup_amount = profit U = 1.000` | `totalRequired = 5000 + 1000 = 6000` | saldo U 10.000 → **4.000** |
| Sub-ledger bot | D3 saldo −8.000 (bayar 8.000), D1 +1.000, D2 +1.000 | 4.000 = saldo U ✅ |
| Refund gagal | `saldo += harga + markup_amount = 6.000` (`:1179-1181`, `WebhookController.js:253-264`) | kembali 10.000 ✅ |
| Komisi 2.000 | tidak dikirim ke ICS → tetap di `users.saldo` U | tidak dipotong ✅ |
| Liabilitas bot | 4.000 (sub-ledger) + 1.000 (profit U) = 5.000; kas owner = 10.000 − 5.000 (modal ke supplier) = 5.000 | ≤ ✅ |

**Kesimpulan: model uang PRD konsisten dengan mekanika ICS tanpa perubahan.** Syarat: bot selalu kirim `markup_amount = Σ profit rantai`, dan harga produk yang ditampilkan downline = `modal_bot` (`price` katalog) + Σ markup rantai.

**Satu jebakan:** `harga` ICS = `harga_original + api_global_markups` (= `modal_bot`). Kalau admin ICS mengubah `api_global_markups` di tengah transaksi, harga katalog bot bisa usang. Bot wajib re-fetch harga saat order (katalog 5 detik cache) dan snapshot harga di antrean.

---

## 6. OAuth: kontrak vs kebutuhan PRD, dan desain pemisahan WL/bot

### 6.1 Ketidakcocokan alur (PRD #2.2 harus dibalik)
PRD: `GET /oauth/start` (bot) → authorize ICS. Realita: authorize ICS **wajib JWT login** (`userGuard`) — tidak bisa dipanggil S2S dari bot.

Alur yang benar:
1. Tombol dashboard ICS → `GET /sso?redirect_uri=<BOT_CALLBACK>&client=bot` (frontend ICS, sudah ada halaman `/sso`).
2. User login dashboard (kalau belum → redirect `/login?next=...`).
3. Frontend POST `/sso/authorize` `{redirect_uri}` → dapat `code`.
4. Frontend redirect ke `<BOT_CALLBACK>&code=<code>` (query `state` bot ikut terbawa — `url.searchParams.set('code', code)` mempertahankan query, `frontend/app/sso/page.js:45-46`).
5. Bot POST `/sso/verify` `{code, client_secret}`.

### 6.2 `state`
ICS **tidak** meneruskan/memvalidasi state. Solusi tanpa ubah ICS: state ditanam bot di query `redirect_uri`-nya sendiri (langkah 4 di atas mempertahankannya). Bot wajib validasi sendiri (sekali pakai, 10 menit, HMAC). Allowlist ICS dicek `startsWith` (`SSOController.js:75`) — URI dengan query tetap lolos, tapi ini juga berarti **query bebas**; keamanan state sepenuhnya tanggung jawab bot.

### 6.3 Pemisahan WL vs bot (keputusan 2026-12-03) — desain persis

**Schema/env:**
```
SSO_CLIENT_SECRET_WL=<existing value>
SSO_CLIENT_SECRET_BOT=<baru>
ALLOWED_REDIRECT_URIS_WL=https://apps-ku.com/callback
ALLOWED_REDIRECT_URIS_BOT=https://bot.example/oauth/callback
```

**`SSOController.authorize`** (`:47-90`):
```js
const client = (req.query.client || req.body?.client || 'wl').toLowerCase();
if (!['wl', 'bot'].includes(client)) return 400;
const allowListStr = process.env[`ALLOWED_REDIRECT_URIS_${client.toUpperCase()}`] || '';
// validate targetUri.startsWith(allowed)
authCodes.set(code, { kodereseller, client, expires_at });
// auto-webhook WL HANYA jika client === 'wl'
```

**`SSOController.verify`** (`:107-150`):
```js
const secret = process.env[`SSO_CLIENT_SECRET_${authData.client.toUpperCase()}`] || process.env.SSO_CLIENT_SECRET;
if (client_secret !== secret) 401;
const token = jwt.sign({ kodereseller, type: 'sso_token', aud: authData.client }, secret);
// payload response: + kodereseller: user.kodereseller
```

**`resellerMiddleware.resellerAuth`** (`:61-104`):
```js
if (decoded.type === 'sso_token') {
  if (decoded.aud !== 'wl') return 403 'Token bukan untuk platform ini';
  // ... existing path
} else if (decoded.type === 'wl_integration_token') {
  // legacy, tetap diterima sampai rotasi
}
```

**Webhook bot (FR-24)** — sisi ICS:
- Env/setting: `BOT_WEBHOOK_URL` (default kosong) — **bukan hardcode port** (3000 lokal = frontend).
- `pushResellerWebhook:43` → jika `trx.order_source === 'bot'` → kirim ke `BOT_WEBHOOK_URL` dengan signature `X-Signature` (secret baru `BOT_WEBHOOK_SECRET`) + log `reseller_callback_logs` dengan `kodereseller` uplink.
- `pushDepositWebhook:12` → deposit tidak punya `order_source`; tambahkan `order_source` ke baris deposit `rekap` (dari body `POST /reseller/deposit`) atau kolom baru, agar deposit downline ikut aturan ini.
- `sso/authorize`: auto-webhook WL **di-skip** saat `client === 'bot'` (jangan timpa webhook WL uplink).

**Route bot (`/bot/*`)** bila dibutuhkan nanti: middleware `botGuard` cek `aud === 'bot'`.

### 6.4 Keamanan yang harus ditutup sebelum produksi
1. `ALLOWED_REDIRECT_URIS` kosong → semua URI diterima (`SSOController.js:79-81`). Wajib diisi.
2. `X-Global-Secret` default hardcoded di kode (`ResellerController.js:141`, `ResellerDepositController.js:65`) — wajib override env.
3. `WL_SECRET` default `'WLICS2026'` (`ResellerController.js:332`) — cek `x-wl-secret` opsional, wajib env kuat.
4. SSO code memory-only: restart server = code hilang (user harus ulang). Acceptable (TTL 5 menit), tapi perlu diketahui bot.
5. `users.kodereseller` **tanpa UNIQUE index** (`schema.sql:293-313`) — duplikat kodereseller bisa terjadi; `JOIN` di `pushResellerWebhook`/`processIfMatch` bisa mengembalikan >1 baris. Catatan risiko, bukan bloker bot.

---

## 7. Admin (owner bot = `is_admin`)

- Jalur: `adminGuard = [verifyToken, isAdmin]` (`routes/index.js:67`) — JWT login + cek DB `is_admin/is_active` (`authMiddleware.js:89-115`). **Tidak ada API-key scope admin.**
- Audit: `admin_audit_log` tabel ada (`schema.sql:8-19`), dipakai sebagian controller (product catalog `ProductCatalogController.audit`, admin users). Transaksi admin (`update-saldo`) tidak semua tercatat.
- Endpoint yang relevan bot: `POST /admin/update-saldo` (koreksi saldo manual), `GET /admin/dump`, `GET /admin/rekap`.
- **Gap S2S:** JWT admin butuh OTP login dan expired (30 hari max "remember me"). Bot tidak bisa memegangnya aman jangka panjang. **Tunda** — operasi sengketa saldo manual via dashboard (PRD #4 Non-Goals sudah tepat).

---

## 8. Gap implementasi sisi ICS (final, urutan kerja)

| # | Item | Ukuran | File |
|---|---|---|---|
| 1 | `kodereseller` di payload `sso/verify` | 1 baris | `SSOController.js:157` |
| 2 | `order_source` opsional di body `/reseller/trx` (whitelist `bot`) + teruskan ke `TransactionService.createTransaction` | ~5 baris | `ResellerController.js:301,335` |
| 3 | Cabang `order_source='bot'` di `NotificationService` (jangan jatuh ke email default) | ~5 baris | `NotificationService.js:210-221` |
| 4 | Pemisahan OAuth `client`/`aud` + 2 secret + 2 allowlist + `resellerAuth` tolak `aud != 'wl'` + skip auto-webhook saat `client=bot` | ~25 baris | `SSOController.js`, `resellerMiddleware.js` |
| 5 | Webhook bot: env `BOT_WEBHOOK_URL` + `BOT_WEBHOOK_SECRET`, percabangan di `pushResellerWebhook`/`pushDepositWebhook`, `order_source` di deposit | ~30 baris | `ResellerController.js:41`, `ResellerDepositController.js:12` |
| 6 | Isi `ALLOWED_REDIRECT_URIS_*` produksi + override `X-Global-Secret`/`WL_SECRET` | env | `.env` |
| 7 | (opsional) `is_active`/`verif` di `/reseller/profile` | ~3 baris | `ResellerController.js:218` |
| 8 | (opsional) `GET /reseller/deposits?from&to` untuk rekonsiliasi | ~20 baris | controller baru kecil |
| 9 | (opsional) `error_code` eksplisit pada penolakan supplier | sedang | semua classifier |
| 10 | (tunda) admin S2S, API tulis nomor WA, webhook kedua per kredensial | — | — |

**Frontend ICS:** tombol "Mulai gunakan WhatsApp untuk Transaksi" di dashboard → `GET /sso?redirect_uri=<BOT_CALLBACK>&client=bot` + copy teks halaman `/sso` (sekarang tulisannya "White-Label Platform", perlu dinamis per client).

---

## 9. Risiko sisi bot yang belum tertutup PRD (catatan untuk owner bot)

1. **48-jam anti-duplicate** (#4.1): downline top-up nomor sama produk sama dalam 2 hari → ditolak ICS. Bot harus menampilkan pesan apa adanya, bukan menganggap error sistem.
2. **Refid global UNIQUE** (#4.3): antrean bot wajib persisten + refid tidak boleh di-generate ulang setelah restart.
3. **Harga bisa usang** (#5 jebakan): snapshot harga saat enqueue; saat POST ke ICS, harga aktual = katalog saat itu. Bot harus memvalidasi ulang sebelum POST.
4. **Deposit BCA matching by nominal** (#2.6): butuh rekonsiliasi; webhook deposit TANPA HMAC — bot wajib validasi `X-Global-Secret` saja.
5. **`timeout_pending`** (#2.4): bot menahan hold tanpa batas waktu sampai final; harus ada eskalasi manual owner (ICS sudah alert admin > 1 jam).
6. **Rate limit 30 trx/menit per uplink** (#4.4): antrean FIFO bot memang dibutuhkan di sini, bukan untuk dedup.
7. **Katalog CND**: `stok` CND = 9999 sentinel (`ProductService.js:2032`), bukan stok nyata — bot tidak boleh menampilkan angka itu ke downline.

---

## 10. Revisi PRD → v12 (STATUS: sudah diterapkan di PRD v12)

Sudah masuk PRD v11 (dipertahankan):
- #2.2: alur OAuth dibalik (tombol dashboard ICS → `/sso` → code → verify), state ditanam di query redirect_uri bot.
- #2.1: definisi harga dipertegas (`modal_supplier`/`modal_bot`/`harga_jual_bot`) + #2.2 katalog (`/reseller/products` sekali fetch + cache, **bukan** `/api/products`).
- #US-002: code TTL 5 menit; `kode_reseller` dari payload verify (setelah gap #1 ditutup) atau decode JWT.
- #US-004/FR-6/FR-9/FR-10: katalog via `/reseller/products`; `modal_bot` sebagai dasar potong/harga.
- #US-004/US-005: batasan 48-jam anti-duplicate + duplicate-pending ICS sebagai perilaku yang diteruskan ke mitra.
- #US-005: refid antrean wajib unik global + persisten (bukan regenerate).
- #US-009: deposit webhook TANPA HMAC - validasi `X-Global-Secret`; matching by nominal FIFO; wajib rekonsiliasi.
- #12: pertanyaan tuntas (jawaban #13).

Baru masuk PRD v12 (koreksi kontradiksi v11):
- #3 Goals & FR-5: "API transaksi web" → `POST /reseller/trx` (API reseller), markup_amount = Σ profit rantai.
- #9: rate limit diketahui (30 trx/menit, 1 katalog/5 detik); hapus "refresh token" → token SSO JWT tanpa expiry, enkripsi at-rest.
- #US-002: alur OAuth diselaraskan penuh dengan #6.1 (authorize butuh JWT dashboard; bot simpan state + redirect `/sso`; state divalidasi bot).
- #US-004/FR-6: CND stok sentinel 9999 tidak ditampilkan ke mitra.
- FR-26 baru: guard ICS (anti-dup 48 jam, duplicate-pending, anti-loss, RDA, stok 0) diteruskan apa adanya.

Belum di PRD (opsional, YAGNI):
- (tidak ada blocker tersisa)
