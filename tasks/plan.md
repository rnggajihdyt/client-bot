# Plan Implementasi: Bot Pusat ICS (OAuth)

Untuk: AI Agent `bot-client` (Botwa).
Sumber kebenaran: `integration/prd-bot-pusat-ics-oauth.md` (v13) + `tasks/analysis-bot-pusat-ics.md` (kontrak kode ICS).
Sifat: rencana kerja. Bukan keputusan baru — turunan langsung PRD v11.

Catatan v13 (2026-12-06): semua endpoint Bot Pusat memakai prefix `/bot/*` (`botAuth`, JWT `aud='bot'`). Kontrak `/reseller/*` tetap untuk WL. Plan ini sudah diselaraskan; sisi ICS sudah menyediakan `/bot/*`.

---

## 0. Ringkas

Tambah **kubu pengguna** ke bot pusat: reseller ICS login via OAuth dashboard ICS, transaksi lewat bot tanpa apikey/pairing. Kubu penyewa **tidak disentuh**. Downline (tanpa akun ICS) menumpang saldo ICS uplink; bot jaga sub-ledger alokasi.

Dua sisi kerja:
- **Sisi bot** (mayoritas, ini fokus plan): modul baru `src/icsuser/`.
- **Sisi ICS** (prasyarat, dikerjakan di repo ICS `D:\code\icsweb`): lihat #6.

---

## 1. Prasyarat sebelum mulai

1. Baca `prd-bot-pusat-ics-oauth.md` #2 (model uang), #11 (keputusan dikunci), #13 (kontrak ICS).
2. Baca `tasks/analysis-bot-pusat-ics.md` #2 (kontrak endpoint persis) + #8 (gap ICS).
3. Konfirmasi sisi ICS #6 sudah/sedang dikerjakan. Bot tidak bisa final tanpa `kodereseller` di payload verify + pemisahan OAuth `aud`.
4. Siapkan env bot:
   - `SSO_CLIENT_SECRET_BOT`, `ICS_SSO_BASE`, `BOT_PUBLIC_URL`, `ALLOWED_REDIRECT_URIS` sisi ICS = `https://<bot>/oauth/callback`.
   - `TOKEN_ENC_KEY` (AES-256-GCM, 32 byte) untuk enkripsi token at-rest.
   - `ICS_API_BASE`, `BOT_WEBHOOK_SECRET` (validasi `X-Signature`/`X-Global-Secret` webhook bot).
   - `OWNERS` (nomor owner pusat).

---

## 2. Struktur modul (baru, `src/icsuser/`)

```
src/icsuser/
  db.js            // buka .data/ics_users.sqlite, migrasi idempoten
  schema.sql       // ics_users, ics_user_nomor, order_queue, saldo_hold,
                   // tarik, deposit_seen, profit_ledger, settings
  oauth.js         // /oauth/start, /oauth/callback (state, code→token, PIN)
  tokenStore.js    // AES-256-GCM encrypt/decrypt; token_ref (hash) spt log
  identity.js      // resolve pengirim: uplink | downline | tenant | asing
  catalog.js       // fetch /bot/products SEKALI (token service), cache 60s
  pricing.js       // hitung rantai markup, snapshot harga saat order
  ledger.js        // sub-ledger: saldo bot, komisi, hold, profit uplink
  queue.js         // FIFO persisten per uplink, worker tunggal
  order.js         // POST /bot/trx, webhook + poll, idempoten per ref
  deposit.js       // POST /bot/deposit + deposit_seen + rekonsiliasi
  withdraw.js      // TARIK hold → tiket owner → KTARIK/BTARIK/kedaluwarsa
  router.js        // gerbang pesan sesi pusat (US-003)
  commands.js      // DAFTAR/MP/NA/AKTIF/HAPUS/GPN/LDL/TUKAR/SAL/LAP/TNO/HNO/TARIK...
  notify.js        // stripSupplierLabel utk downline/asing
  report.js        // LAPICS manual + cron tgl 1 00:00 WIB
```

Kubu penyewa (`src/` existing) tidak diubah. Router pusat = sesi bootstrap owner (tanpa `admin_nohp`); `isOwnerSession` tidak diubah artinya.

---

## 3. Skema data (SQLite `.data/ics_users.sqlite`)

```
ics_users(ics_user_id PK, nama, kode_reseller UNIQUE, wa_nohp, pin_hash,
          token_ref, aktif, created_at, updated_at)
ics_user_nomor(nohp PK, ics_user_id, created_at)          -- nohp lokal 0...
order_queue(id PK, uplink_id, refid, payload, status,     -- queued|in_flight|
          created_at, expires_at)                          -- settled|released
saldo_hold(id PK, agen_id, id_trx, nominal, status,       -- held|in_flight|
          created_at)                                      -- settled|released
tarik(id PK, ics_user_id, nominal, norek, status,         -- pending|settled|
          expires_at, created_at)                          -- rejected
deposit_seen(payment_id PK, ics_user_id, nominal, created_at)
profit_ledger(ics_user_id, amount, kind, refid, created_at) -- profit uplink
settings(key PK, value)   -- wd_min, wd_fee, wd_expire, queue_expire
```

Downline reuse skema `agen` existing (`saldo`+`komisi`+`senior_id`). Uplink **tanpa** kolom saldo/komisi; profit di `profit_ledger`.

---

## 4. To-do berfase (petakan US/FR)

### Fase A — Fondasi (US-001, US-002) ✅
- [x] `db.js` + skema inline, migrasi idempoten (buka 2x tidak gandakan). `schema.sql` terpisah dilewati: skema tetap satu blok, `CREATE TABLE IF NOT EXISTS`.
- [x] `normalizeNohp` → semua nomor `0…`.
- [x] `tokenStore.js` AES-256-GCM; `token_ref` = ciphertext, **tak pernah** masuk log.
- [x] `oauth.js`:
  - `GET /oauth/start` form PIN → `state` acak (sekali pakai, TTL 10 mnt) → redirect ke halaman `/sso` ICS. Bot **tidak** memanggil `/sso/authorize` sendiri (butuh JWT login dashboard).
  - Alur ICS (analisis #6.1): tombol dashboard → `/sso` (login JWT) → ICS `POST /sso/authorize` → frontend redirect ke `<BOT_CALLBACK>?code=<code>&state=<bot>` (query `state` bot ikut terbawa).
  - `GET /oauth/callback` → tukar `code` (`POST /sso/verify {code, client_secret}`), ambil `ics_user_id, nama, phone`. `kode_reseller` dari payload verify (fallback decode JWT).
  - `state` validasi bot sendiri (sekali pakai, TTL 10 mnt; acak DB-backed — HMAC tidak perlu).
  - PIN wajib saat OAuth → `pin_hash` (dipegang baris `oauth_state` sampai callback).
  - Nomor sudah terikat akun lain → tolak, jangan timpa.
- [x] Test: state salah/kedaluwarsa ditolak; `token_ref` tak muncul di log (8 test PASS).

### Fase B — Identitas & router (US-003) ✅
- [x] `identity.js` resolve: `ics_users`+`ics_user_nomor` → `agen` → tenant registry → asing. Prioritas uplink > downline > admin tenant > asing.
- [x] `router.js` gerbang `UNKNOWN_SENDER_MODE` sesi pusat:
  - uplink/downline aktif → transaksi
  - admin tenant → "Ini bot pusat. Gunakan bot toko Anda" (+no toko bila ada)
  - asing → **"Anda bukan mitra kami"**
  - downline nonaktif → **"Status mitra anda sedang nonaktif"**
  - uplink nonaktif → **"Hubungi owner ICS"**
- [x] `notify.js` `pusatReplyText` pakai `stripSupplierLabel`; kata "ICS" hanya ke uplink.
- [x] Owner pusat tetap punya semua command owner (gate pusat dilewati `isSuper`).
- [x] Test 7 PASS (identitas, prioritas, teks router persis, label).

### Fase C — Katalog & harga (US-004, FR-6, FR-9) ✅
- [x] `catalog.js`: fetch `GET /bot/products` **sekali** pakai token service, cache 60s, serve semua uplink. **Jangan** `/api/products`.
- [x] `pricing.js`: `modal_bot` = `price` katalog. `harga_jual_bot = modal_bot + Σ markup rantai`. Snapshot rantai + harga saat order.
- [x] CND ikut (perlakuan sama); sentinel stok 9999 CND disimpan apa adanya.
- [x] Rate limit: 1 fetch/60s jauh di bawah 1 req/5s ICS. Aman.
- [x] `getIcsDb` handle tunggal per path per proses (hindari lock SQLite). Test 7 PASS.

### Fase D — Order, antrean, hold (US-004, US-005, FR-7, FR-11, FR-20, FR-24, FR-25, FR-26) ✅
- [x] `queue.js`: FIFO persisten per uplink (tabel `order_queue`), `nextQueued`/`queuedFor`/`listInFlight`, status `queued|in_flight|settled|failed|released`.
- [x] `ledger.js` `saldo_hold`: saat `queued` hold saldo bot downline; uplink order tanpa hold. `availableSaldo` = saldo − hold aktif. `profit_ledger` untuk profit U.
- [x] `order.js` POST `/bot/trx` `{product_code, dest_number, ref_id_custom, markup_amount, order_source:'bot'}`:
  - `markup_amount = Σ profit rantai` (hanya `is_uplink`). Komisi downline **tidak** dikirim.
  - POST 200 pending → `in_flight`, hold tetap, profit/komisi **belum** dicatat.
  - Final SUKSES (webhook `/bot/webhook` + poll `GET /bot/trx/:refid`) → settle: potong saldo bot, catat profit+komisi sekali, idempoten per ref.
  - Final GAGAL → hold dilepas; tak ada profit/komisi.
  - `timeout_pending` → bukan final, hold tetap.
- [x] `refid` unik global `BOT-<base36>-<hex>`, tak di-generate ulang (tersimpan di baris antrean).
- [x] Guard ICS (anti-dup, anti-loss, RDA penuh, stok 0) diteruskan lewat `cleanSupplierReason`.
- [x] Auto-release `queue_expire` (default 15 mnt) **hanya** `queued`: batalkan + lepas hold + "silakan coba lagi nanti". `in_flight` tak pernah.
- [x] Worker FIFO tunggal (`processQueueOnce`) + poll cadangan + auto-release di tick poller (`pollBotPusat`). Deteksi limit dari pesan ICS (`LIMIT_RE`).
- [x] Webhook bot `POST /bot/webhook` validasi `X-Signature` HMAC-SHA256 (`BOT_WEBHOOK_SECRET`); tanpa signature valid ditolak. Test 9 PASS.

### Fase E — Downline & markup (US-006) ✅
- [x] `commands.js`: dispatch manual (bukan registry global, kubu penyewa tak disentuh). `DAFTAR` dari uplink/downline aktif; uplink pertama kali otomatis membuat **root agen** per uplink (`uplink_root` → agen_id). Kedalaman tanpa batas.
- [x] `MP/NA/AKTIF/HAPUS/GPN/LDL` bekerja seperti tenant (parent-attribution).
- [x] Semantik markup **parent-attribution** (PRD #2.1): node N.markup = earning N.senior_id. Uplink→profit (dari markup anak root); downline→komisi (dari markup anak langsungnya). Snapshot rantai saat order. Fix `buildAncestors` di order.js (sebelumnya self-attribution, salah).
- [x] `TUKAR` komisi→saldo (tanpa PIN). Downline tak bisa tarik rekening.
- [x] Downline tak lihat rincian markup / kata "ICS" — semua balasan lewat `pusatReply` (`stripSupplierLabel`).
- [x] BELI pusat → `placeBotOrder` (dari `ctx.pusatIdentity`, bukan `ctx.mitra`). Uplink/downline. Test Fase E 3 PASS (root mapping, buildAncestors parent-attribution, walk root).

### Fase F — Saldo, tarik, nomor paralel (US-007, US-008, US-011)
- [ ] `SAL` uplink = saldo ICS + profit tersedia (profit − `tarik.pending`); `SAL` downline = saldo + komisi.
- [ ] `withdraw.js`: `TARIK.<nominal>.<NOREK>.<PIN>` / `TARIK.<nominal>.<PIN>` → hold `profit_pending` → tiket owner → `KTARIK` (turunkan profit + lepas hold) / `BTARIK.<id>` (lepas tanpa turun) / kedaluwarsa `wd_expire` (default 24 jam, auto-batal).
- [ ] `wd_min`/`wd_fee` di `settings`; di bawah minimum ditolak; biaya dipotong, bersih tampil.
- [ ] `TNO.NOHP.PIN`/`HNO.NOHP.PIN` tanpa batas; satu akun ICS per nomor; nomor utama tak bisa diganti dari bot.
- [ ] Lupa PIN → ulang OAuth; tanpa lock.

### Fase G — Deposit (US-009, FR-14)
- [ ] `deposit.js` POST `/bot/deposit` (atas nama uplink) + `/bot/deposit/methods`.
- [ ] Tiket tujuan rekening global owner (`bca_account_no`, owner=admin ICS) — tanpa field baru.
- [ ] Konfirmasi → tambah saldo bot downline. Idempoten `deposit_seen` + rekonsiliasi berkala (bukan atomik).
- [ ] Webhook deposit **tanpa HMAC** → validasi `X-Global-Secret` saja.
- [ ] Notif ke downline + uplink.

### Fase H — Laporan (US-010, FR-16)
- [ ] `report.js` `LAPICS[HARI|BULAN|YYYY-MM-DD|DD-MM-YYYY]` → chat owner.
- [ ] Cron tgl 1 00:00 WIB (bulan lalu).
- [ ] Rekap per akun ICS + downline: jumlah, omzet, modal_bot, markup, status.

---

## 5. Kontrak ICS yang dipakai bot (dari analisis, jangan ditafsir ulang)

| Kebutuhan | Endpoint | Catatan |
|---|---|---|
| Tukar code | `POST /sso/verify` | butuh `kodereseller` di payload (gap #1 ICS) |
| Order | `POST /bot/trx` | `markup_amount` dipotong di atas `harga`; idempoten per `refid+kodereseller` |
| Status | `GET /bot/trx/:refid` | poll cadangan |
| Katalog | `GET /bot/products` | global, 1 req/5s, `price`=modal_bot |
| Saldo | `GET /bot/profile` | `balance` |
| Deposit | `POST /bot/deposit` | rekening global owner |
| Webhook trx | `api_keys.webhook_url`/bot | HMAC `X-Signature`+`X-Global-Secret`, retry 5x |
| Webhook deposit | idem | **tanpa HMAC**, hanya `X-Global-Secret` |

Guard ICS yang bot **tidak boleh** lawan:
- Anti-dup 48 jam (`kodeproduk+nomor` sukses) → teruskan pesan tolak apa adanya.
- `refid` UNIQUE global → jangan reuse.
- Rate 429 → antrean FIFO (bukan dedup).
- `timeout_pending` → hold, jangan lepas.
- Anti-loss `harga < harga_supplier` → bot tak bisa jual di bawah modal.

---

## 6. Prasyarat sisi ICS (repo `D:\code\icsweb`, dikerjakan terpisah)

Urutan (dari analisis #8):
1. `kodereseller` di payload `sso/verify` (1 baris, `SSOController.js`).
2. `order_source` opsional di `POST /reseller/trx` + teruskan ke service + cabang `NotificationService`.
3. Pemisahan OAuth: `client`/`aud` (`wl`|`bot`), `SSO_CLIENT_SECRET_WL/BOT`, 2 allowlist, `resellerAuth` tolak `aud!='wl'`, skip auto-timpa webhook saat `client=bot`.
4. Webhook bot: env `BOT_WEBHOOK_URL`+`BOT_WEBHOOK_SECRET`, percabangan `pushResellerWebhook`/`pushDepositWebhook`, `order_source` di deposit.
5. Isi `ALLOWED_REDIRECT_URIS_*` + override `X-Global-Secret`/`WL_SECRET`.
6. Opsional: `is_active`/`verif` di profil; endpoint rekonsiliasi; `error_code`.

Katalog: **tidak ada** perubahan ICS (Bot Pusat pakai `/bot/products`, jalur WL `/reseller/products`).

---

## 7. Verifikasi & test

- Unit: pricing rantai (3 level, contoh PRD #2.2: 8.000 = potong 6.000 + 2.000 alokasi).
- Unit: refund gagal = saldo utuh; idempoten webhook/poll (tak dobel catat).
- Unit: hold lifecycle (queued→in_flight→settled/released); `in_flight` tak auto-release.
- Unit: `timeout_pending` tidak melepas hold.
- Integrasi: OAuth state salah/kdl → tolak; nomor terikat ganda → tolak.
- Invarian: sub-ledger downline ≤ saldo ICS U; liabilitas ≤ kas owner.
- Typecheck/lint passes tiap fase.

---

## 8. Risiko (jaga)

1. Harga usang → snapshot + re-fetch saat order.
2. Refid reuse → UNIQUE global, persisten.
3. Deposit webhook lewat (Automa mati) → rekonsiliasi + fallback admin.
4. `users.kodereseller` tanpa UNIQUE (sisi ICS) → JOIN webhook bisa >1 baris; eskalasi admin.
5. Token leak → `aud` pemisahan + enkripsi at-rest + `token_ref` bukan token.
6. Rate memory store ICS = single instance → jangan andalkan antrean lintas instance.

---

## 9. Urutan eksekusi disarankan

Fase A → B → C → (ICS #6 paralel) → D → E → F → G → H.
Setiap fase: tulis kode + 1 self-check runnable (assert, tanpa framework) → commit.