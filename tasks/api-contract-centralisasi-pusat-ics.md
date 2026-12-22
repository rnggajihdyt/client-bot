# Kontrak API: Centralisasi Bot Pusat ke ICS

Status: draft untuk review bersama tim web ICS.
Tanggal: 22-12-2026.
PRD acuan: `tasks/prd-centralisasi-pusat-ics.md`.
Cakupan: kubu pusat dan backend ICS. Kubu penyewa tidak berubah.

## 1. Prinsip

- ICS adalah sumber kebenaran akun, referral, hierarki, markup, saldo, komisi, order, deposit, transfer, dan mutasi.
- Bot pusat tidak menyimpan saldo, komisi, hold, atau ledger transaksi.
- Bot boleh menyimpan data link sementara: `ics_user_id`, nomor, token terenkripsi, status aktivasi, dan state OTP.
- Harga, pembagian komisi, hold saldo, refund, dan idempotensi diputuskan ICS.
- Semua nominal adalah integer rupiah. Tidak ada desimal.
- Nomor telepon dinormalisasi ke bentuk lokal `08...`.
- Kode dan produk memakai huruf kapital.
- Tanggal API memakai ISO 8601 dengan offset. Contoh `2026-12-22T10:15:30+07:00`.
- Respons sukses memakai pola yang sudah dipakai ICS: `{ "success": true, "data": ..., "message": "..." }`.
- Respons gagal memakai: `{ "success": false, "code": "KODE_ERROR", "message": "..." }`.

## 2. Autentikasi

### 2.1 Service ke service

Dipakai bot server untuk resolve identitas, aktivasi, migrasi, dan command owner.

Header:

```
Authorization: Bearer <BOT_SERVICE_KEY>
X-Bot-Request-Id: <uuid>
```

Aturan:

- `BOT_SERVICE_KEY` hanya ada di environment bot dan ICS.
- Dibatasi IP allowlist server bot bila memungkinkan.
- Setiap request diaudit dengan request id.
- Service key tidak boleh dipakai dari browser atau aplikasi pengguna.

### 2.2 Token pengguna

Dipakai untuk operasi atas nama satu akun ICS.

Header:

```
Authorization: Bearer <bot_access_token>
```

Aturan token:

- Access token JWT, `aud = "bot"`, `sub = <user_id>`, `jti` unik, umur 15 menit.
- Refresh token opaque, disimpan sebagai hash di ICS, umur 30 hari, dirotasi setiap refresh.
- Token dapat dicabut per sesi atau seluruh sesi akun.
- Tidak memakai API key Developer API dan tidak menyimpan `api_key_plain` untuk bot.
- Token tidak boleh masuk log bot maupun ICS.

### 2.3 Webhook ICS ke bot

Header:

```
X-ICS-Event: trx.final
X-ICS-Timestamp: 2026-12-22T10:15:30+07:00
X-ICS-Signature: sha256=<hex hmac>
```

Signature = HMAC-SHA256 dari `<timestamp>.<raw_body>` memakai `ICS_BOT_WEBHOOK_SECRET`.
Bot menolak timestamp lebih dari 5 menit dan signature salah.
Bot wajib idempoten berdasarkan `event` + `id`.

### 2.4 Verifikasi PIN

- PIN diverifikasi ICS pada endpoint yang membutuhkan `pin`.
- PIN dikirim hanya pada body request, tidak pernah di query string.
- Respons tidak boleh memuat PIN atau hash PIN.
- Rekomendasi: kolom PIN ICS di-hash dan tidak lagi plaintext.

## 3. Perubahan Model Data ICS

Tabel atau kolom baru. Nama dapat disesuaikan tim ICS selama semantik dan field respons kontrak tetap.

### 3.1 `users`

Tambahan:

| Kolom | Tipe | Aturan |
|---|---|---|
| `referral_code` | varchar(16) | unik dan wajib untuk semua akun, termasuk admin; 8 karakter kapital tanpa karakter ambigu |
| `referred_by_user_id` | int | FK users, nullable untuk akun lama/root |
| `komisi` | bigint | default 0, saldo komisi berjalan; harus sama dengan `SUM(commission_ledger.amount)` untuk akun tersebut |
| `alamat` | varchar(255) | default kosong |
| `pin_hash` | varchar(255) | bila migrasi PIN dilakukan |
| `bot_activated_at` | datetime | nullable |
| `network_status` | enum | `active`, `inactive`; default `active`; kontrol upline; memblokir web dan bot |
| `activation_source` | enum | `web_referral`, `bot_downline`, `migration`, `admin_ics`; untuk audit aktivasi awal |

Field metadata nonaktif yang sudah tersedia di tabel `users`:

| Kolom | Tipe aktual | Aturan |
|---|---|---|
| `deactivated_at` | datetime | Waktu akun dinonaktifkan |
| `deactivated_by` | varchar(50) | Kode reseller admin atau nilai `admin` dari jalur admin saat ini |
| `deactivate_reason` | varchar(255) | Teks alasan bebas; dapat diisi alasan nonaktif massal berdasarkan periode evaluasi |
| `reactivated_at` | datetime | Waktu akun diaktifkan kembali |
| `reactivated_by` | varchar(50) | Kode reseller admin atau nilai `admin` dari jalur admin saat ini |

Tidak ada enum alasan nonaktif khusus di kode saat ini. Alasan nonaktif memakai teks bebas.

Tambahan indeks:

- unique `referral_code`
- unique `email` setelah normalisasi, bila memungkinkan
- index `referred_by_user_id`
- index `network_status`

Catatan:

- `users.saldo` tetap menjadi saldo belanja dan sudah ada di skema aktual.
- `users.komisi` adalah kolom baru untuk saldo komisi berjalan dan belum ada di skema aktual. Saldo komisi hanya bisa dipindahkan lewat `TUKAR`.
- `users.verif` dan `users.is_active` tetap dipakai.
- `users.kodereseller` tetap ada untuk kompatibilitas web.
- `referral_code` terpisah dari `kodereseller`.
- Semua akun termasuk admin wajib memiliki `referral_code`. Backfill berlaku untuk seluruh baris `users`. Admin dapat menjadi sponsor referral.
- Pendaftaran web dengan referral dan pendaftaran bot oleh upline wajib menulis `verif = 1`, `is_active = 1`, `network_status = 'active'`, dan `activation_source` yang sesuai (`web_referral` atau `bot_downline`) dalam satu transaksi.
- Pendaftaran web wajib mengisi `referred_by_user_id` dengan pemilik `referral_code`. Akun baru otomatis menjadi downline langsung sponsor dan muncul pada `GET /api/bot/downlines?scope=direct` milik sponsor.
- Markup edge sponsor ke anak default 0 jika tidak diisi saat pendaftaran web. Markup dapat diubah setelah akun dibuat.
- Rantai komisi dihitung dari relasi `referred_by_user_id` dan `network_markups`, bukan dari `kodereseller`.
- Aktivasi bot lewat OTP dan email tidak mengubah `is_active`, `verif`, atau `network_status`.
- `network_status` hanya boleh diubah oleh upline langsung lewat endpoint status downline. `network_status = inactive` menutup akses web dan bot downline.
- Login web, sesi web yang masih aktif, dan setiap endpoint web terautentikasi wajib memeriksa `is_active`, `verif`, dan `network_status`.
- Setelah `is_active` menjadi 0, termasuk karena fitur nonaktif massal berdasarkan periode evaluasi, hanya endpoint admin ICS yang boleh mengubahnya kembali menjadi 1. Endpoint bot tidak menyediakan operasi ini.
- Reaktivasi oleh admin ICS tidak mengubah `network_status`. Akses web dan bot mengikuti `network_status` terakhir.
- Setiap aktivasi awal, nonaktif, dan reaktivasi wajib masuk audit dengan aktor dan alasan.

### 3.2 `user_phones`

| Kolom | Tipe | Aturan |
|---|---|---|
| `id` | bigint | PK |
| `user_id` | int | FK users |
| `phone` | varchar(20) | unik global, bentuk `08...` |
| `is_primary` | tinyint | satu nomor utama per user |
| `created_at` | datetime | |

Nomor utama sebaiknya disalin dari `users.nomor` saat migrasi.

### 3.3 `bot_tokens`

| Kolom | Tipe | Aturan |
|---|---|---|
| `id` | bigint | PK |
| `user_id` | int | FK users |
| `jti` | varchar(64) | unik |
| `refresh_hash` | varchar(255) | hash refresh token |
| `access_expires_at` | datetime | |
| `refresh_expires_at` | datetime | |
| `status` | enum | `active`, `revoked`, `expired` |
| `created_at` | datetime | |
| `revoked_at` | datetime | nullable |

### 3.4 `bot_activation_challenges`

| Kolom | Tipe | Aturan |
|---|---|---|
| `id` | varchar(36) | PK, UUID |
| `user_id` | int | FK users |
| `phone` | varchar(20) | nomor yang diverifikasi |
| `otp_hash` | varchar(255) | hash OTP |
| `otp_try` | int | default 0 |
| `expires_at` | datetime | 5 menit |
| `verified_at` | datetime | nullable |
| `completed_at` | datetime | nullable |
| `status` | enum | `pending`, `verified`, `completed`, `expired` |
| `created_at` | datetime | |

### 3.5 `network_markups`

Satu baris mewakili satu edge sponsor ke child. `product_code` null berarti markup umum.

| Kolom | Tipe | Aturan |
|---|---|---|
| `id` | bigint | PK |
| `sponsor_user_id` | int | FK users, parent |
| `child_user_id` | int | FK users, anak langsung |
| `product_code` | varchar(50) | nullable untuk markup umum |
| `markup` | int | >= 0 |
| `scope` | enum | `edge` untuk MP, `bulk` untuk MP2 |
| `created_at` | datetime | |
| `updated_at` | datetime | |

Aturan:

- Untuk `scope = edge` dan `product_code` terisi: unik `(sponsor_user_id, child_user_id, product_code)`.
- Untuk `scope = edge` dan `product_code` null: unik `(sponsor_user_id, child_user_id)`.
- Untuk `scope = bulk` dan `product_code` terisi: unik `(sponsor_user_id, product_code)`.
- Prioritas harga: `edge` produk > `bulk` produk sponsor > markup umum edge.
- `child_user_id` wajib punya `referred_by_user_id = sponsor_user_id`.

### 3.6 `commission_ledger`

Tabel baru khusus rekap komisi. Tabel ini menjadi sumber riwayat dan mutasi saldo komisi. Mutasi saldo belanja tetap memakai `rekap`.

| Kolom | Tipe | Aturan |
|---|---|---|
| `id` | bigint | PK |
| `user_id` | int | FK users; pemilik saldo komisi |
| `type` | enum | `commission_in`, `commission_out` |
| `amount` | bigint | bertanda; positif untuk `commission_in`, negatif untuk `commission_out` |
| `komisi_after` | bigint | saldo komisi setelah mutasi |
| `refid` | varchar(100) | refid order untuk `commission_in`; refid konversi untuk `commission_out` |
| `note` | varchar(255) | keterangan standar tanpa rincian markup leluhur |
| `created_at` | datetime | |

Aturan:

- `users.komisi` adalah saldo berjalan untuk pembacaan cepat dan wajib sama dengan `SUM(amount)` seluruh baris pengguna di `commission_ledger`.
- Saat order final sukses, setiap leluhur mendapat satu baris `commission_in` per order refid.
- Saat `TUKAR` berhasil, pengguna mendapat tepat satu baris `commission_out` dengan nominal negatif sebesar komisi yang ditukar.
- Unik `(user_id, type, refid)` untuk idempotensi. Satu order refid tidak boleh mencatat `commission_in` dua kali untuk pengguna yang sama. Satu refid konversi tidak boleh mencatat `commission_out` dua kali.
- `commission_out` tidak boleh membuat saldo komisi negatif.
- `commission_out` dan baris masuk `rekap` ditulis dalam satu transaksi dengan pembaruan `users.komisi` dan `users.saldo`.

### 3.7 `rekap` (sudah ada)

Gunakan `rekap` aktual sebagai riwayat mutasi saldo belanja dan transaksi. Kolom yang sudah dipakai antara lain `status`, `kodeproduk`, `harga`, `saldo_awal`, `saldo_akhir`, `nomor`, `kodereseller`, `refid` unik, `time`, `message`, `order_source`, dan `nama_produk`.

Aturan:

- Semua perubahan `users.saldo` wajib disertai baris `rekap` dengan `saldo_awal` dan `saldo_akhir` yang konsisten.
- `AutoSyncService` menghitung saldo dari `rekap` dan mengenali kode penambah saldo lewat `DEPOSIT_CODES`: `DEPOSIT_MANUAL`, `QRIS`, `TOKOPAY`, `BANK_TRANSFER`, `TOPUP`, `TIKET`, `QRISV2`, `DEPOSIT`. Kode di luar daftar itu dianggap pengurang saldo.
- Untuk `TUKAR` komisi, baris `rekap` mengikuti format `convertProfit` dengan `refid = PV<refid_konversi>` (menggantikan `PROFITCV-<refid>` di kode aktual), `kodeproduk = 'DEPOSIT'`, `nama_produk = 'Tukar Profit'`, `harga = nominal`, `status = 'success'`, `saldo_awal`, `saldo_akhir`, `order_source = 'bot'`.
- Kode aktual `POST /api/bot/profit/convert` sudah menulis baris `rekap` dengan format tersebut dan menjaga idempotensi lewat `bot_profit_conversions` (unik `refid`), tetapi `refid` aktual masih `PROFITCV-<refid>`. Tabel `commission_ledger` dan perubahan `refid` menjadi `PV<refid>` belum ada di kode aktual dan perlu ditambahkan.

### 3.8 `bot_transfers`

| Kolom | Tipe | Aturan |
|---|---|---|
| `id` | varchar(36) | PK |
| `from_user_id` | int | FK users |
| `to_user_id` | int | FK users |
| `amount` | bigint | > 0 |
| `note` | varchar(255) | |
| `status` | enum | `active`, `cancelled` |
| `created_at` | datetime | |
| `cancelled_at` | datetime | nullable |

Aturan:

- Penerima wajib downline langsung pengirim.
- Saldo pengirim berkurang saat dibuat.
- Pembatalan mengembalikan saldo ke pengirim dan mengurangi saldo penerima jika saldo penerima cukup.
- Pembatalan memilih transfer `active` terakhir yang cocok `(from_user_id, to_user_id, amount)`.

### 3.9 Deposit

Gunakan `deposit_requests` yang sudah ada dengan `kodereseller` milik pengguna. Tambahan yang disarankan:

- `user_id` untuk menghindari perubahan kode.
- `order_source = 'bot'`.
- Status final memakai `approved` untuk sukses dan `rejected`/`expired`/`cancelled` untuk gagal.

Kredit deposit masuk ke `users.saldo` pengguna sendiri, bukan uplink.

### 3.10 Order

Gunakan `rekap` yang sudah ada. Tambahan yang disarankan:

- simpan `buyer_user_id`, `harga_final`, `referral_chain_snapshot`, `commission_snapshot`.
- `order_source = 'bot'`.
- status mengikuti state machine ICS yang ada.

## 4. Format Data Umum

### 4.1 Objek user ringkas

```json
{
  "user_id": 123,
  "kodereseller": "RS00123",
  "referral_code": "LH5S7MMV",
  "nama": "Budi",
  "phone": "081234567890",
  "email": "budi@example.com",
  "email_set": true,
  "is_active": true,
  "verif": 1,
  "network_status": "active",
  "effective_status": "active",
  "status": "active",
  "saldo": 50000,
  "komisi": 2500,
  "pin_set": true,
  "bot_activated": true,
  "referred_by": {
    "user_id": 99,
    "referral_code": "AB12CD34",
    "nama": "Sari"
  }
}
```

Catatan status:

- `network_status` adalah kontrol akses jaringan oleh upline langsung untuk web dan bot.
- `effective_status` adalah hasil gabungan status akun, verifikasi, aktivasi bot untuk kanal bot, dan `network_status`.
- Akses web efektif bila `is_active = true`, `verif = 1`, dan `network_status = active`.
- Akses bot efektif bila akses web efektif dan aktivasi bot/email sudah selesai.
- `status` dipertahankan sebagai alias status efektif untuk kanal yang sedang meminta.

### 4.2 Objek downline

```json
{
  "user_id": 124,
  "kodereseller": "RS00124",
  "referral_code": "ZX98YU76",
  "nama": "Ani",
  "phone": "081298765432",
  "is_active": true,
  "verif": 1,
  "network_status": "active",
  "effective_status": "active",
  "status": "active",
  "saldo": 10000,
  "komisi": 500,
  "markup_general": 1000,
  "sponsor_user_id": 123,
  "created_at": "2026-12-22T10:15:30+07:00"
}
```

### 4.3 Objek harga

```json
{
  "product_code": "XDA13",
  "nama": "Paket Data",
  "harga_dasar": 5000,
  "markup_total": 2000,
  "harga_final": 7000,
  "status": "available",
  "stok": 10
}
```

`markup_total` hanya untuk internal/admin. Bot tidak menampilkan rincian ini kepada pengguna biasa.

## 5. Endpoint Service

Semua endpoint di bagian ini memakai service auth.

### 5.1 Resolve identitas

`POST /api/bot/service/resolve`

Request:

```json
{
  "phones": ["081234567890", "081298765432"]
}
```

Response:

```json
{
  "success": true,
  "data": {
    "matches": [
      {
        "phone": "081234567890",
        "user_id": 123,
        "kodereseller": "RS00123",
        "referral_code": "LH5S7MMV",
        "nama": "Budi",
        "is_active": true,
        "verif": 1,
        "network_status": "active",
        "effective_status": "active",
        "status": "active",
        "email_set": true,
        "pin_set": true,
        "bot_activated": true
      }
    ],
    "unknown": ["081200000000"]
  }
}
```

Catatan:

- `is_active`, `verif`, `network_status`, `effective_status`, `deactivate_reason` wajib dikembalikan agar bot dan web dapat membedakan nonaktif akun, nonaktif jaringan, dan aktivasi bot belum selesai.
- `status` adalah alias `effective_status` untuk kompatibilitas. Nilai: `active`, `inactive`, `not_found`.
- Bot memakai hasil ini untuk routing; web memakai field yang sama untuk gate login dan sesi.
- Jangan mengembalikan token di endpoint ini.

### 5.2 Buat akun untuk migrasi atau backoffice

`POST /api/bot/service/accounts`

Request:

```json
{
  "sponsor_referral_code": "AB12CD34",
  "nama": "Ani",
  "alamat": "Bandung",
  "phone": "081298765432",
  "email": "ani@example.com",
  "pin": "1234",
  "markup_general": 1000,
  "auto_active": true,
  "legacy_code": "RS0007",
  "legacy_source": "bot-pusat-local"
}
```

Response:

```json
{
  "success": true,
  "data": {
    "user_id": 124,
    "kodereseller": "RS00124",
    "referral_code": "ZX98YU76",
    "phone": "081298765432",
    "is_active": true,
    "verif": 1,
    "network_status": "active",
    "effective_status": "active",
    "status": "active",
    "email_set": true,
    "pin_set": true,
    "referred_by_user_id": 123
  }
}
```

Aturan:

- `sponsor_referral_code` wajib untuk akun non-root.
- `pin` wajib jika `pin_set` belum ada.
- `email` opsional untuk pendaftaran bot; jika kosong, aktivasi wajib mengisi email.
- `auto_active = true` menetapkan `verif = 1`, `is_active = 1`, dan `network_status = 'active'` tanpa menunggu admin. `activation_source` diisi sesuai asal pendaftaran (`web_referral`, `bot_downline`, atau `migration`).
- `auto_active = false` hanya boleh untuk migrasi akun lama yang memang nonaktif.
- `network_status` akun baru default `active`.
- `legacy_code` hanya untuk audit migrasi, bukan alias permanen.

### 5.3 Mulai aktivasi

`POST /api/bot/service/activations`

Request:

```json
{
  "user_id": 124,
  "phone": "081298765432"
}
```

Response:

```json
{
  "success": true,
  "data": {
    "challenge_id": "7c1f6a3e-6d1e-4c7e-8d5f-123456789abc",
    "otp": "123456",
    "expires_at": "2026-12-22T10:20:30+07:00",
    "resend_cooldown_seconds": 60
  }
}
```

Aturan:

- ICS membuat OTP dan mengembalikannya ke bot melalui service auth agar bot mengirim WhatsApp.
- OTP 6 digit, berlaku 5 menit, maksimum 5 percobaan.
- Kirim ulang dibatasi 60 detik.
- Nomor harus milik akun atau nomor baru yang akan diikat.

### 5.4 Verifikasi OTP

`POST /api/bot/service/activations/{challenge_id}/verify`

Request:

```json
{ "otp": "123456" }
```

Response:

```json
{
  "success": true,
  "data": {
    "activation_token": "opaque-short-token",
    "expires_in": 600,
    "requires_email": true,
    "requires_pin": false
  }
}
```

Error:

- `OTP_INVALID`
- `OTP_EXPIRED`
- `OTP_TOO_MANY_ATTEMPTS`
- `ACTIVATION_NOT_FOUND`

### 5.5 Selesaikan aktivasi dan terbitkan token

`POST /api/bot/service/activations/{challenge_id}/complete`

Request:

```json
{
  "activation_token": "opaque-short-token",
  "email": "ani@example.com",
  "pin": "1234"
}
```

Response:

```json
{
  "success": true,
  "data": {
    "user_id": 124,
    "access_token": "<jwt>",
    "refresh_token": "<opaque>",
    "expires_in": 900,
    "user": {
      "user_id": 124,
      "kodereseller": "RS00124",
      "referral_code": "ZX98YU76",
      "nama": "Ani",
      "phone": "081298765432",
      "email": "ani@example.com",
      "email_set": true,
      "saldo": 0,
      "komisi": 0,
      "pin_set": true,
      "bot_activated": true
    }
  }
}
```

Aturan:

- `email` wajib bila `requires_email = true`.
- `pin` wajib bila `requires_pin = true`.
- Email harus valid dan belum dipakai akun lain.
- Token lama yang masih aktif dicabut saat aktivasi baru selesai.
- Setelah sukses, status challenge menjadi `completed`.

### 5.6 Cabut token

`POST /api/bot/service/tokens/revoke`

Request:

```json
{
  "user_id": 124,
  "reason": "admin_revoke"
}
```

Response:

```json
{ "success": true, "data": { "revoked": 1 } }
```

### 5.7 Adjust saldo owner

`POST /api/bot/service/owner/balance`

Request:

```json
{
  "actor_phone": "081200000001",
  "target_code": "ZX98YU76",
  "direction": "add",
  "amount": 50000,
  "note": "TOPUP owner"
}
```

Response:

```json
{
  "success": true,
  "data": {
    "target": {
      "user_id": 124,
      "kodereseller": "RS00124",
      "referral_code": "ZX98YU76",
      "nama": "Ani",
      "saldo": 50000,
      "komisi": 0
    },
    "mutation_id": 9001
  }
}
```

Aturan:

- `direction`: `add` untuk TOPUP, `sub` untuk KSAL.
- `actor_phone` harus ada di allowlist `BOT_OWNER_PHONES` ICS.
- `target_code` menerima `referral_code` atau `kodereseller`.
- Saldo tidak boleh negatif.
- Wajib menulis audit dan baris `rekap` dengan `kodeproduk = 'TOPUP'` untuk `add` atau `kodeproduk = 'KSAL'` untuk `sub`, lengkap dengan `saldo_awal`, `saldo_akhir`, dan `order_source = 'bot'`. Jangan mengubah `users.saldo` tanpa baris `rekap` karena `AutoSyncService` menghitung ulang saldo dari `rekap`.

### 5.8 Laporan global owner

`GET /api/bot/service/owner/reports?from=2026-12-01&to=2026-12-31&actor_phone=081200000001`

Response:

```json
{
  "success": true,
  "data": {
    "summary": {
      "trx_count": 100,
      "omzet": 700000,
      "modal": 500000,
      "komisi": 200000,
      "success": 90,
      "failed": 10
    },
    "accounts": [
      {
        "user_id": 123,
        "kodereseller": "RS00123",
        "referral_code": "LH5S7MMV",
        "nama": "Budi",
        "trx_count": 10,
        "omzet": 70000,
        "komisi": 5000
      }
    ],
    "transactions": [
      {
        "refid": "BT1766000000000",
        "user_id": 123,
        "kode": "XDA13",
        "tujuan": "081234567890",
        "harga_final": 7000,
        "status": "success",
        "sn": "12345",
        "created_at": "2026-12-22T10:15:30+07:00"
      }
    ]
  }
}
```

Batas data besar memakai pagination `limit` dan `cursor`.

## 6. Endpoint Pengguna

Semua endpoint di bagian ini memakai token pengguna.

### 6.1 Profil

`GET /api/bot/me`

Response `data`:

```json
{
  "user_id": 123,
  "kodereseller": "RS00123",
  "referral_code": "LH5S7MMV",
  "referral_link": "https://ics.example/register?ref=LH5S7MMV",
  "nama": "Budi",
  "alamat": "Jakarta",
  "phone": "081234567890",
  "email": "budi@example.com",
  "email_set": true,
  "is_active": true,
  "verif": 1,
  "network_status": "active",
  "effective_status": "active",
  "saldo": 50000,
  "komisi": 2500,
  "pin_set": true,
  "status": "active",
  "bot_activated": true,
  "sponsor": {
    "user_id": 99,
    "referral_code": "AB12CD34",
    "nama": "Sari"
  }
}
```

### 6.2 Ubah profil

`PATCH /api/bot/me`

Request:

```json
{
  "nama": "Budi Santoso",
  "email": "budi.baru@example.com"
}
```

Aturan:

- Minimal satu field.
- Nama maksimal 100 karakter.
- Email valid dan unik.
- Perubahan email tercatat di audit.

### 6.3 Ubah PIN

`POST /api/bot/me/pin`

Request:

```json
{
  "old_pin": "1234",
  "new_pin": "5678"
}
```

Aturan:

- PIN 4 sampai 6 digit angka.
- `old_pin` wajib benar.
- Respons tidak memuat PIN.

### 6.4 Nomor

`GET /api/bot/me/phones`

Response:

```json
{
  "success": true,
  "data": {
    "primary": "081234567890",
    "numbers": ["081234567890", "081298765432"]
  }
}
```

`POST /api/bot/me/phones`

```json
{
  "phone": "081298765432",
  "pin": "1234"
}
```

`POST /api/bot/me/phones/remove`

```json
{
  "phone": "081298765432",
  "pin": "1234"
}
```

Aturan:

- Nomor utama tidak bisa dihapus.
- Nomor tidak boleh dipakai akun lain.
- Nomor baru harus diverifikasi OTP sebelum dipakai untuk routing, kecuali endpoint menerima `skip_otp` khusus admin.

### 6.5 Downline

`GET /api/bot/downlines?scope=direct`

`GET /api/bot/downlines?scope=subtree&code=ZX98YU76`

Response:

```json
{
  "success": true,
  "data": {
    "downlines": [
      {
        "user_id": 124,
        "kodereseller": "RS00124",
        "referral_code": "ZX98YU76",
        "nama": "Ani",
        "phone": "081298765432",
        "is_active": true,
        "verif": 1,
        "network_status": "active",
        "effective_status": "active",
        "status": "active",
        "saldo": 10000,
        "komisi": 500,
        "markup_general": 1000,
        "sponsor_user_id": 123
      }
    ]
  }
}
```

Aturan:

- `scope=direct` hanya anak langsung.
- `scope=subtree` hanya keturunan dari akun pemanggil.
- Akun lain di luar subtree tidak boleh terlihat.
- Status yang ditampilkan harus memuat status akun ICS dan status jaringan agar bot dan web dapat membedakan nonaktif sistem/admin dan nonaktif upline.

`GET /api/bot/downlines/{code}`

Mengembalikan detail satu downline dalam subtree. Untuk `SD`, `CEKMARKUP`, dan `CMP`.

### 6.6 Daftarkan downline

`POST /api/bot/downlines`

Request:

```json
{
  "nama": "Ani",
  "alamat": "Bandung",
  "phone": "081298765432",
  "pin": "1234",
  "actor_pin": "1234",
  "markup_general": 1000
}
```

Response:

```json
{
  "success": true,
  "data": {
    "user_id": 124,
    "kodereseller": "RS00124",
    "referral_code": "ZX98YU76",
    "nama": "Ani",
    "phone": "081298765432",
    "is_active": true,
    "verif": 1,
    "network_status": "active",
    "effective_status": "active",
    "status": "active",
    "markup_general": 1000,
    "requires_activation": true
  }
}
```

Aturan:

- Sponsor adalah pemilik token.
- `actor_pin` diverifikasi.
- `pin` adalah PIN awal downline.
- Email downline boleh kosong dan wajib diisi saat aktivasi.
- `markup_general` opsional, default 0. `REG` mengirim nilai markup, `DAFTAR` mengirim 0.
- Akun langsung aktif di ICS: set `verif = 1`, `is_active = 1`, `network_status = 'active'`, dan `activation_source = 'bot_downline'` dalam satu transaksi. Tidak perlu persetujuan admin.
- `requires_activation = true` hanya berarti pengguna belum menyelesaikan OTP/email/token bot, bukan akun ICS belum aktif.
- Aktivasi bot tidak mengubah `is_active`, `verif`, atau `network_status`.

### 6.7 Status dan hapus downline

`POST /api/bot/downlines/{code}/status`

```json
{
  "action": "active",
  "pin": "1234"
}
```

`action`: `active` atau `inactive`.

Respons:

```json
{
  "success": true,
  "data": {
    "user_id": 124,
    "referral_code": "ZX98YU76",
    "network_status": "active",
    "effective_status": "active",
    "is_active": true,
    "status": "active"
  }
}
```

`DELETE /api/bot/downlines/{code}`

```json
{ "pin": "1234" }
```

Aturan:

- Hanya downline langsung.
- `action` hanya mengubah `network_status`, tidak pernah mengubah `is_active` atau `verif` ICS.
- `action = inactive` selalu diizinkan, menutup akses web dan bot downline, dan menulis audit aktor upline.
- `action = active` ditolak dengan kode `REACTIVATION_ADMIN_ONLY` jika `is_active = 0` atau `verif != 1`. Upline tidak boleh mengaktifkan kembali akun yang dinonaktifkan sistem bulanan atau admin ICS.
- Jika akun ICS aktif, `action = active` membuka `network_status` untuk web dan bot. Akses bot tetap mengikuti syarat aktivasi bot dan email.
- Web wajib menolak login dan sesi aktif downline dengan `network_status = inactive` memakai kode `NETWORK_INACTIVE`.
- Hapus ditolak jika masih punya downline.
- Hapus bersifat menonaktifkan jaringan dan menandai arsip, bukan menghapus akun ICS atau riwayat saldo/mutasi.
- Tidak ada endpoint bot untuk mengaktifkan kembali akun yang dinonaktifkan sistem atau admin. Operasi itu hanya tersedia di admin ICS.

### 6.8 Reset PIN downline

`POST /api/bot/downlines/{code}/pin/reset`

```json
{ "pin": "1234" }
```

Aturan:

- Hanya downline langsung.
- PIN target direset ke `1234`.
- Respons tidak memuat PIN.

### 6.9 Markup

`GET /api/bot/downlines/{code}/markups`

Response:

```json
{
  "success": true,
  "data": {
    "general": 1000,
    "products": [
      { "product_code": "XDA13", "markup": 2000, "scope": "edge" }
    ]
  }
}
```

`PUT /api/bot/downlines/{code}/markup`

```json
{ "markup": 1000, "pin": "1234" }
```

`DELETE /api/bot/downlines/{code}/markup`

```json
{ "pin": "1234" }
```

`PUT /api/bot/downlines/{code}/markups/{product_code}`

```json
{ "markup": 2000, "pin": "1234" }
```

`DELETE /api/bot/downlines/{code}/markups/{product_code}`

```json
{ "pin": "1234" }
```

`PUT /api/bot/markups/bulk/{product_code}`

```json
{ "markup": 1500, "pin": "1234" }
```

`DELETE /api/bot/markups/bulk/{product_code}`

```json
{ "pin": "1234" }
```

Aturan:

- Semua endpoint markup hanya untuk edge pemilik token ke downline langsung.
- `bulk` berlaku ke semua downline langsung.
- Markup negatif ditolak.
- Perubahan markup tidak mengubah order yang sudah dibuat.

### 6.10 Harga dan produk

`GET /api/bot/products?q=&limit=100`

Response:

```json
{
  "success": true,
  "data": {
    "products": [
      {
        "product_code": "XDA13",
        "nama": "Paket Data",
        "harga_dasar": 5000,
        "harga_final": 7000,
        "status": "available",
        "stok": 10,
        "kategori": "DATA"
      }
    ]
  }
}
```

Aturan:

- `harga_final` dihitung untuk pemilik token.
- `CH` memakai endpoint ini dan mengurutkan di bot atau ICS.
- Rincian markup tidak wajib dikirim ke pengguna biasa.

`GET /api/bot/downlines/{code}/price/{product_code}`

Response:

```json
{
  "success": true,
  "data": {
    "product_code": "XDA13",
    "markup": 1000,
    "source": "general",
    "harga_upline": 7000,
    "harga_downline": 8000
  }
}
```

Dipakai `CMP`. `source`: `mp`, `mp2`, atau `general`.

#### Endpoint web ICS

Web memakai JWT sesi pengguna, bukan token bot. Harga selalu dihitung server-side untuk pengguna yang sedang login.

`GET /api/products?q=&limit=100`

Header: `Authorization: Bearer <jwt>`

Response:

```json
{
  "success": true,
  "data": {
    "products": [
      {
        "product_code": "XDA13",
        "nama": "Paket Data",
        "kategori": "DATA",
        "harga_final": 7000,
        "status": "available",
        "stok": 10,
        "discount": 0,
        "label": null
      }
    ]
  }
}
```

Aturan:

- `harga_final` dihitung untuk pemilik JWT.
- Pengguna biasa tidak menerima `harga_dasar`, `markup_total`, atau rincian markup leluhur.
- Admin/owner boleh menerima tambahan `harga_dasar` dan `markup_total`.
- Bila JWT tidak ada, endpoint mengikuti kebijakan akses web saat ini. Harga hierarki hanya untuk pengguna terautentikasi.

`GET /api/products/{product_code}/price`

Header: `Authorization: Bearer <jwt>`

Response:

```json
{
  "success": true,
  "data": {
    "product_code": "XDA13",
    "nama": "Paket Data",
    "harga_final": 7000,
    "status": "available",
    "stok": 10,
    "computed_at": "2026-12-22T10:15:30+07:00"
  }
}
```

Aturan:

- Dipakai web untuk menampilkan harga sebelum checkout.
- `harga_final` dihitung ulang saat request.
- Admin/owner boleh menerima tambahan `harga_dasar` dan `markup_total`.

`GET /api/downlines/{referral_code}/price/{product_code}`

Header: `Authorization: Bearer <jwt>`

Response:

```json
{
  "success": true,
  "data": {
    "child_code": "ZX98YU76",
    "product_code": "XDA13",
    "markup": 1000,
    "source": "mp",
    "harga_upline": 7000,
    "harga_downline": 8000
  }
}
```

Aturan:

- Hanya untuk downline langsung pemilik JWT.
- `source`: `mp`, `mp2`, atau `general`.
- Dipakai halaman markup web untuk menampilkan markup efektif dan harga anak.

Saat checkout, web memakai `POST /api/trx` yang sudah ada. Backend wajib menghitung ulang harga dari hierarki dan memakai harga saat order. Field `harga_final` di respons order adalah harga yang benar-benar dipakai. Jika harga berubah sejak katalog dimuat, respons memuat `harga_final` terbaru; web wajib menampilkannya sebelum pengguna melanjutkan bila alur checkout memerlukan konfirmasi ulang.

### 6.11 Order

`POST /api/bot/trx`

Request:

```json
{
  "product_code": "XDA13",
  "dest_number": "081234567890",
  "ref_id_custom": "BT1766000000000"
}
```

Response sukses langsung:

```json
{
  "success": true,
  "data": {
    "refid": "BT1766000000000",
    "status": "success",
    "product_code": "XDA13",
    "dest_number": "081234567890",
    "harga_final": 7000,
    "saldo_after": 43000,
    "sn": "12345",
    "message": "Transaksi sukses"
  }
}
```

Response pending:

```json
{
  "success": true,
  "data": {
    "refid": "BT1766000000000",
    "status": "pending",
    "harga_final": 7000,
    "saldo_after": 43000,
    "message": "Transaksi sedang diproses"
  }
}
```

Response queued:

```json
{
  "success": true,
  "data": {
    "refid": "BT1766000000000",
    "status": "queued",
    "harga_final": 7000,
    "message": "Antrean penuh, akan diproses otomatis"
  }
}
```

Response gagal final:

```json
{
  "success": true,
  "data": {
    "refid": "BT1766000000000",
    "status": "failed",
    "harga_final": 7000,
    "saldo_after": 50000,
    "message": "Stok kosong"
  }
}
```

Aturan:

- `ref_id_custom` wajib dan idempoten per `buyer_user_id + refid`.
- ICS menghitung harga final dari hierarki. Field `markup_amount` dari klien tidak dipakai.
- Saat order dibuat, ICS membuat hold saldo.
- Status `success` dan `failed` adalah final. `pending` dan `queued` bukan final.
- Saat sukses final, ICS memotong saldo, mencatat komisi semua leluhur, dan menutup hold.
- Saat gagal final, ICS melepas hold dan tidak mencatat komisi.
- ICS memeriksa email, status akun, produk, stok, saldo, anti-duplikat, dan rate limit.
- Single-flight per akun untuk mencegah dua request saldo yang sama.

`GET /api/bot/trx/{refid}`

Response memakai objek yang sama dengan status.

`GET /api/bot/trx/last?dest_number=081234567890`

Mengembalikan transaksi terakhir milik pemilik token untuk nomor tujuan. Dipakai `CEK`.

`GET /api/bot/trx?from=&to=&scope=subtree&limit=100&cursor=`

Dipakai `LAP`.

Aturan:

- `scope=self` hanya transaksi pemilik token.
- `scope=subtree` transaksi pemilik token dan keturunannya.
- ICS membatasi data sesuai subtree pemanggil.

### 6.12 Deposit

`GET /api/bot/deposit/methods`

`GET /api/bot/deposit/bank-methods`

Format respons mengikuti endpoint yang sudah ada. QRIS tidak ditampilkan untuk bot pusat.

`POST /api/bot/deposit`

```json
{
  "method": "bca",
  "amount": 100000,
  "ref_id_custom": "BCA1766000000000"
}
```

Response:

```json
{
  "success": true,
  "data": {
    "refid": "BCA1766000000000",
    "status": "pending",
    "base_amount": 100000,
    "unique_code": 123,
    "amount": 100123,
    "bank_code": "bca",
    "bank_name": "BCA",
    "account_no": "1234567890",
    "account_name": "NAMA OWNER",
    "expires_at": "2026-12-22T13:15:30+07:00"
  }
}
```

Aturan:

- Deposit atas nama pemilik token, bukan uplink.
- `ref_id_custom` idempoten.
- Satu tiket pending aktif per pengguna.
- ICS mengkredit `users.saldo` setelah pembayaran final sukses.

`GET /api/bot/deposit/{refid}`

Mengembalikan status tiket. Status final: `success` atau `failed`.

`POST /api/bot/deposit/{refid}/cancel`

Membatalkan tiket bank yang masih pending.

### 6.13 TUKAR komisi

`POST /api/bot/profit/convert` (endpoint aktual; perlu diperluas agar mendebit saldo komisi)

Request:

```json
{
  "refid": "TK1766000000000",
  "amount": 1000,
  "pin": "1234"
}
```

Bot mengirim nominal komisi yang diminta. Untuk `TUKAR` tanpa nominal, bot membaca saldo komisi terbaru lalu mengirim nominal tersebut. ICS tetap mengunci akun dan memvalidasi saldo komisi saat konversi; bot tidak menjadi sumber kebenaran saldo.

Response:

```json
{
  "success": true,
  "data": {
    "amount": 1000,
    "fee": 0,
    "net": 1000,
    "saldo_after": 51000,
    "komisi_after": 1500,
    "refid": "TK1766000000000",
    "already": false
  }
}
```

Aturan:

- Untuk `TUKAR` seluruh komisi, bot mengirim `amount` sebesar saldo komisi terbaru. ICS tetap memvalidasi ulang terhadap saldo komisi terkunci.
- Sebagian wajib PIN.
- Tidak ada fee kecuali owner menetapkan kebijakan baru di ICS.
- Idempoten per `refid`. Permintaan ulang mengembalikan hasil yang sama (`already: true`), bukan menambah saldo lagi. Refid yang sudah dipakai akun lain ditolak `409`.
- Endpoint aktual menjaga idempotensi global lewat `bot_profit_conversions` (`refid` unik). Pertahankan tabel itu sebagai penjaga idempoten; baris `commission_out` hanya ditulis setelah insert idempoten berhasil.
- Dalam satu transaksi, ICS mengunci baris `users`, menulis satu baris `commission_out` bernilai negatif di `commission_ledger`, memperbarui `users.komisi` dan `users.saldo`, lalu menulis satu baris masuk `rekap` dengan `refid = PV<refid>` (menggantikan `PROFITCV-<refid>` di kode aktual), `kodeproduk = 'DEPOSIT'`, `nama_produk = 'Tukar Profit'`, dan `order_source = 'bot'`.
- Kode aktual `POST /api/bot/profit/convert` sudah melakukan pembaruan `users.saldo`, baris `rekap` tersebut, dan idempotensi lewat `bot_profit_conversions`. Yang belum ada di kode aktual adalah `commission_ledger`, `users.komisi`, dan baris keluar komisi. Endpoint ini wajib menambahkan bagian itu tanpa mengubah format baris `rekap` yang sudah dibaca `AutoSyncService`.

### 6.14 Transfer saldo

`POST /api/bot/transfers`

```json
{
  "to_code": "ZX98YU76",
  "amount": 10000,
  "note": "tambahan modal",
  "pin": "1234"
}
```

Response:

```json
{
  "success": true,
  "data": {
    "transfer_id": "8f2e...",
    "from_user_id": 123,
    "to_user_id": 124,
    "amount": 10000,
    "note": "tambahan modal",
    "saldo_after": 40000
  }
}
```

Aturan:

- Hanya downline langsung.
- Saldo pengirim harus cukup.
- PIN wajib.
- Mutasi `transfer_out` dan `transfer_in` dicatat sebagai baris `rekap` dengan `saldo_awal`, `saldo_akhir`, dan `order_source = 'bot'`. Kode penambah saldo untuk penerima wajib dikenali `AutoSyncService`; bila memakai kode baru, tambahkan ke `DEPOSIT_CODES`.

`POST /api/bot/transfers/cancel`

```json
{
  "to_code": "ZX98YU76",
  "amount": 10000,
  "pin": "1234"
}
```

Response:

```json
{
  "success": true,
  "data": {
    "transfer_id": "8f2e...",
    "amount": 10000,
    "saldo_after": 50000
  }
}
```

Aturan:

- Membatalkan transfer `active` terakhir yang cocok.
- Saldo penerima harus cukup untuk ditarik kembali.
- Mutasi `transfer_cancel` dicatat untuk kedua pihak sebagai baris `rekap` dengan `saldo_awal` dan `saldo_akhir` yang konsisten.

### 6.15 Mutasi

`GET /api/bot/mutations?from=&to=&types=&only_manual=0&limit=100&cursor=`

Response:

```json
{
  "success": true,
  "data": {
    "mutations": [
      {
        "id": 9001,
        "type": "order_settle",
        "bucket": "saldo",
        "amount": -7000,
        "saldo_after": 43000,
        "refid": "BT1766000000000",
        "note": "Beli XDA13 081234567890",
        "created_at": "2026-12-22T10:15:30+07:00"
      }
    ],
    "next_cursor": null
  }
}
```

Aturan:

- `types` dipisah koma.
- `bucket = saldo` dibaca dari `rekap`; `bucket = komisi` dibaca dari `commission_ledger`.
- Respons menormalisasi baris `commission_ledger` menjadi `bucket = 'komisi'`, `type = commission_in|commission_out`, `amount`, dan `saldo_after = komisi_after`.
- `commission_in` dan `commission_out` hanya berasal dari `commission_ledger`.
- `only_manual=1` untuk `REK2`: hanya `topup`, `ksal`, `deposit`, `transfer_out`, `transfer_in`, `transfer_cancel`, `adjustment`.
- Mutasi milik pengguna sendiri.

### 6.16 Laporan transaksi

`GET /api/bot/reports/transactions?from=&to=&scope=subtree&limit=100&cursor=`

Response:

```json
{
  "success": true,
  "data": {
    "transactions": [
      {
        "refid": "BT1766000000000",
        "user_id": 124,
        "kode": "XDA13",
        "tujuan": "081234567890",
        "harga_final": 7000,
        "status": "success",
        "sn": "12345",
        "created_at": "2026-12-22T10:15:30+07:00"
      }
    ],
    "next_cursor": null
  }
}
```

Aturan:

- `scope=self` atau `subtree`.
- `from` dan `to` inklusif untuk tanggal WIB.
- `LAP` memakai `scope=subtree`.
- Bot memformat tanggal dan jam ke WIB.

### 6.17 Refresh token

`POST /api/bot/token/refresh`

```json
{ "refresh_token": "<opaque>" }
```

Response sama dengan aktivasi complete: access token baru, refresh token baru, `expires_in`.
Refresh token lama langsung dicabut.

## 7. Error dan Pemetaan Pesan Bot

Format error:

```json
{
  "success": false,
  "code": "INVALID_PIN",
  "message": "PIN salah"
}
```

Kode minimal:

| Kode | HTTP | Pesan bot yang disarankan |
|---|---|---|
| `INVALID_PIN` | 400 | PIN salah |
| `EMAIL_REQUIRED` | 403 | Email belum terdaftar. Selesaikan aktivasi terlebih dahulu. |
| `ACCOUNT_INACTIVE` | 403 | Status mitra anda sedang nonaktif |
| `NETWORK_INACTIVE` | 403 | Akses akun dinonaktifkan upline Anda |
| `REACTIVATION_ADMIN_ONLY` | 403 | Akun dinonaktifkan sistem. Hanya admin yang dapat mengaktifkan kembali. |
| `ACCOUNT_NOT_FOUND` | 404 | Anda bukan mitra kami |
| `NOT_DIRECT_DOWNLINE` | 403 | Bukan downline langsung Anda |
| `DOWNLINE_HAS_CHILDREN` | 409 | Tidak bisa dihapus: masih memiliki downline |
| `INSUFFICIENT_SALDO` | 402 | Saldo Anda tidak cukup |
| `INSUFFICIENT_COMMISSION` | 400 | Komisi Anda tidak cukup |
| `PRODUCT_NOT_FOUND` | 404 | Produk tidak ditemukan |
| `PRODUCT_UNAVAILABLE` | 400 | Produk sedang kosong/ditutup |
| `DUPLICATE_REF` | 409 | Transaksi sudah pernah diproses |
| `DUPLICATE_PENDING` | 409 | Masih ada transaksi pending untuk nomor ini |
| `RATE_LIMITED` | 429 | Terlalu banyak request, coba lagi nanti |
| `REFERRAL_INVALID` | 400 | Kode referral tidak valid |
| `REFERRAL_SELF` | 400 | Tidak boleh memakai referral sendiri |
| `PHONE_TAKEN` | 409 | Nomor sudah terdaftar |
| `EMAIL_TAKEN` | 409 | Email sudah terdaftar |
| `OTP_INVALID` | 400 | Kode OTP salah |
| `OTP_EXPIRED` | 410 | Kode OTP kedaluwarsa |
| `OTP_TOO_MANY_ATTEMPTS` | 429 | Terlalu banyak percobaan OTP |
| `DEPOSIT_PENDING` | 409 | Masih ada deposit menunggu pembayaran |
| `DEPOSIT_NOT_FOUND` | 404 | Tiket tidak ditemukan |
| `TRANSFER_NOT_FOUND` | 404 | Transfer tidak ditemukan |
| `BALANCE_NEGATIVE` | 400 | Saldo tidak mencukupi untuk operasi ini |

Bot wajib menyaring kata "ICS" dari `message` sebelum dikirim ke pengguna biasa atau asing.

## 8. Webhook

### 8.1 `trx.final`

```json
{
  "event": "trx.final",
  "id": "evt_123",
  "created_at": "2026-12-22T10:15:30+07:00",
  "data": {
    "refid": "BT1766000000000",
    "buyer_user_id": 124,
    "buyer_phone": "081298765432",
    "buyer_name": "Ani",
    "buyer_code": "ZX98YU76",
    "product_code": "XDA13",
    "dest_number": "081234567890",
    "status": "success",
    "harga_final": 7000,
    "saldo_after": 3000,
    "sn": "12345",
    "message": ""
  }
}
```

Bot mengirim notifikasi final ke nomor pembeli dengan format yang sudah ada.
Status `failed` mengirim notifikasi gagal. Status success hanya sekali per `refid`.
Deposit tidak dikirim sebagai `trx.final`; deposit hanya memakai `deposit.final`.

### 8.2 `deposit.final`

```json
{
  "event": "deposit.final",
  "id": "evt_124",
  "created_at": "2026-12-22T10:15:30+07:00",
  "data": {
    "refid": "BCA1766000000000",
    "user_id": 124,
    "phone": "081298765432",
    "status": "success",
    "amount": 100123,
    "base_amount": 100000,
    "bank_name": "BCA",
    "saldo_after": 110123
  }
}
```

Bot mengirim notifikasi saldo bertambah dengan format yang berlaku saat ini, memakai `bank_name` untuk label tiket deposit.

### 8.3 `transfer.received`

```json
{
  "event": "transfer.received",
  "id": "evt_125",
  "created_at": "2026-12-22T10:15:30+07:00",
  "data": {
    "transfer_id": "8f2e...",
    "from_user_id": 123,
    "from_code": "LH5S7MMV",
    "to_user_id": 124,
    "to_phone": "081298765432",
    "amount": 10000,
    "note": "tambahan modal",
    "saldo_after": 10000
  }
}
```

### 8.4 `account.status`

```json
{
  "event": "account.status",
  "id": "evt_126",
  "created_at": "2026-12-22T10:15:30+07:00",
  "data": {
    "user_id": 124,
    "phone": "081298765432",
    "is_active": false,
    "verif": 1,
    "network_status": "active",
    "effective_status": "inactive",
    "status": "inactive",
    "deactivated_by": "RS00001",
    "deactivate_reason": "Opsi Oktober 2026: tidak ada transaksi dalam periode evaluasi"
  }
}
```

Aturan:

- `deactivated_by` dan `deactivate_reason` mengikuti kolom yang sudah ada di `users`. `deactivate_reason` adalah teks bebas dari admin, termasuk alasan nonaktif massal berdasarkan periode evaluasi.
- Perubahan `network_status` oleh upline mengirim event yang sama dengan `is_active = true`, `network_status = inactive`, `effective_status = inactive`, `status = inactive`; kolom nonaktif akun tidak berubah. Berlaku untuk blokir web dan bot.
- Webhook status akun hanya memberi tahu bot. Bot tidak boleh mengubah status ICS berdasarkan payload.
- Reaktivasi oleh admin ICS mengirim event dengan `is_active = true` dan `status` mengikuti `network_status` terakhir. Akses web dan bot mengikuti `network_status` terakhir.
- ICS mengirim ulang dengan backoff sampai bot membalas 2xx.
- Bot menyimpan `event.id` yang sudah diproses agar notifikasi tidak dobel.
- Bot tidak boleh mempercayai payload untuk mengubah saldo. Semua saldo tetap di ICS.

## 9. Rate Limit

Saran batas awal:

| Operasi | Batas |
|---|---|
| Resolve identitas | 120 per menit per server |
| Order | 30 per menit per akun, dan antrean per akun |
| Cek status | 60 per menit per akun |
| Produk | 60 per menit per akun |
| Aktivasi | 5 per 10 menit per nomor |
| Register downline | 10 per jam per akun |
| Mutasi/laporan | 30 per menit per akun |

Nilai final ditentukan tim ICS. Bot harus menangani `429` dan `RATE_LIMITED` tanpa menampilkan error mentah.

## 10. Kompatibilitas dan Perubahan Endpoint Lama

| Endpoint lama | Status | Catatan |
|---|---|---|
| `/api/bot/profile` | dipertahankan | Tambah `komisi`, `referral_code`, `email_set`, `pin_set`. |
| `/api/bot/products` | diubah | Harga mengikuti hierarki pemilik token. |
| `/api/bot/trx` | diubah | Hapus ketergantungan `markup_amount`; harga dan komisi dihitung ICS. |
| `/api/bot/trx/:refid` | dipertahankan | Format status tetap. |
| `/api/bot/deposit/methods` | dipertahankan | QRIS tidak dipakai bot pusat. |
| `/api/bot/deposit/bank-methods` | dipertahankan | |
| `/api/bot/deposit` | diubah | Deposit atas akun pemilik token dan `order_source=bot`. |
| `/api/bot/deposit/:refid` | dipertahankan | |
| `/api/bot/deposit/bank/:refid/cancel` | dipertahankan | |
| `/api/bot/profit/convert` | diperluas | Tetap memakai path aktual. Tambah debit `commission_ledger`, validasi saldo komisi, dan hapus ketergantungan profit uplink lokal. |
| `/api/bot/change-phone` | dipertahankan | Dipakai alur ganti nomor. |
| `/sso/authorize` | tidak dipakai untuk downline | Downline memakai aktivasi OTP. OAuth web tetap boleh untuk akun yang sudah terhubung. |
| `/sso/verify` | tidak dipakai untuk downline | Tidak lagi mewajibkan Developer API untuk bot. |

## 11. Kontrak Migrasi

Bot mengirim data migrasi dalam batch melalui service auth:

`POST /api/bot/service/migrations/bot-pusat`

```json
{
  "batch_id": "mig-20261222-001",
  "uplinks": [
    {
      "ics_user_id": 12,
      "kodereseller": "RS00012",
      "referral_code": "AB12CD34",
      "phone": "081200000001"
    }
  ],
  "accounts": [
    {
      "legacy_code": "RS0007",
      "legacy_parent_code": "ADM001",
      "sponsor_ics_user_id": 12,
      "nama": "Ani",
      "alamat": "Bandung",
      "phone": "081298765432",
      "nomor_lain": ["081211112222"],
      "saldo": 50000,
      "komisi": 2500,
      "status": "active",
      "pin_hash_legacy": "..."
    }
  ],
  "markups": [
    {
      "legacy_parent_code": "ADM001",
      "legacy_child_code": "RS0007",
      "product_code": null,
      "scope": "edge",
      "markup": 1000
    }
  ]
}
```

Aturan:

- Batch idempoten per `batch_id`.
- Respons memuat jumlah akun dibuat, jumlah akun sudah ada, dan error per baris.
- Migrasi harus bisa dijalankan ulang tanpa menggandakan akun, nomor, saldo, atau markup.
- Saldo awal dimasukkan sebagai baris `rekap` idempoten dengan `kodeproduk = 'DEPOSIT'`, `status = 'success'`, `saldo_awal = 0`, `saldo_akhir = saldo_migrasi`, `order_source = 'migration'`, dan `message` bertanda migrasi. Komisi awal dimasukkan sebagai baris `commission_in` idempoten di `commission_ledger` dengan `refid` migrasi dan `note` bertanda migrasi.
- PIN hash lama tidak dipakai. Akun hasil migrasi wajib aktivasi dan set PIN ICS.
- Riwayat lama tidak wajib diimpor ke ICS. Riwayat baru dimulai dari cutover.

## 12. Checklist Kontrak

- [ ] Tim ICS menyetujui auth service dan token bot scoped.
- [ ] Tim ICS menyetujui pendaftaran web dan bot langsung aktif tanpa persetujuan admin.
- [ ] Tim ICS menyetujui `network_status` terpisah dari `is_active`, memblokir web dan bot, dan reaktivasi akun nonaktif hanya oleh admin ICS.
- [ ] Tim ICS memastikan login, sesi aktif, dan endpoint web menolak `network_status = inactive` dengan kode `NETWORK_INACTIVE`.
- [ ] Tim ICS menyetujui nama field respons.
- [ ] Tim ICS menyetujui tabel `commission_ledger` sebagai rekap komisi, kolom baru `users.komisi`, dan unique `(user_id, type, refid)`.
- [ ] Tim ICS memastikan `TUKAR` menulis satu baris `commission_out` di `commission_ledger` dan satu baris `DEPOSIT` masuk di `rekap` dalam satu transaksi.
- [ ] Tim ICS menyediakan endpoint resolve, register, aktivasi, token, markup, downline, saldo, komisi, order, deposit, transfer, mutasi, laporan, owner, migrasi.
- [ ] Tim ICS menyediakan webhook final order, deposit, transfer, dan status akun.
- [ ] Tim ICS menyiapkan allowlist owner.
- [ ] Tim web menyiapkan register dengan referral dan halaman kode/tautan referral.
- [ ] Tim web menyiapkan aktivasi bot dan pencabutan token.
- [ ] Bot menyiapkan adapter API baru dan test kontrak.
- [ ] Bot menghapus pemakaian ledger lokal setelah cutover.
