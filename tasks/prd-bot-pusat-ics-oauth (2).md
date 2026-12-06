# PRD: Bot Pusat untuk Pengguna ICS (OAuth)

Status: draf v13: model uang final: ICS potong **modal_bot + profit U** dari saldo U, markup komisi downline **tetap di saldo U** (alokasi sub-ledger bot). Profit/komisi dicatat saat final SUKSES. Gagal final = **refund penuh** (modal_bot + profit U). Profit uplink mengendap di **kas owner** sebagai utang bot ke uplink; pencairan lewat `TARIK` (hold), owner transfer manual, lalu `KTARIK` (atau `BTARIK`/kedaluwarsa melepas hold). Label "ICS" boleh ke uplink, dilarang ke downline/asing. **Endpoint Bot Pusat memakai prefix `/bot/*`** (wajib JWT `aud='bot'`); `/reseller/*` tetap jalur WL (kompatibilitas).

Perubahan v13 (penyelarasan kontrak API Bot Pusat ke prefix `/bot/*`, per 2026-12-06):
- **Kontrak bot produksi memakai `/bot/*`** untuk profil, katalog, order, status, deposit, dan rekonsiliasi deposit. Rute `/bot/*` memakai `botAuth` dan hanya menerima JWT `aud='bot'`; API key plain tidak berlaku. Rute `/reseller/*` memakai `resellerAuth` dan menolak `aud='bot'`; kontrak `/reseller/*` tetap kompatibilitas WL api key. (#3, US-004, US-009, FR-5, FR-6, FR-7, FR-14, #13.9b)
- **Order**: `POST /bot/trx` body `{product_code, dest_number, ref_id_custom, markup_amount, order_source:'bot'}`. Status: `GET /bot/trx/:refid`.
- **Katalog**: `GET /bot/products` (satu token service, cache 60 dtk, harga global identik).
- **Profil/saldo**: `GET /bot/profile` memberi `balance`.
- **Deposit**: `POST /bot/deposit` + `GET /bot/deposit/methods` + `GET /bot/deposit/:ref_id_custom`. Rekonsiliasi: `GET /bot/deposits`.
- Webhook inbound & deposit bot via `BOT_WEBHOOK_URL` (tidak berubah dari v12). Path callback ditentukan bot, tidak dikunci PRD.

Perubahan v12 (koreksi kontradiksi v11 terhadap kode ICS, per 2026-12-04):
- **Endpoint order saat itu**: `POST /reseller/trx` (kontrak WL; prefix khusus bot dipastikan kemudian, lihat v13). `markup_amount` = Σ profit rantai, komisi downline tidak dikirim.
- **Rate limit diketahui** (bukan "belum diketahui"): 30 trx/menit, 1 katalog/5 detik per `kodereseller`. (#9)
- **Tanpa refresh token**: token SSO = JWT `wl_integration_token` tanpa expiry, dienkripsi at-rest. (#9). Ketentuan jalur Bot Pusat dan `aud='bot'` dijelaskan pada v13.
- **Alur OAuth diselaraskan** dengan #13 no.1 / analisis #6.1: authorize ICS butuh JWT login dashboard; bot hanya simpan `state` + redirect ke halaman `/sso` ICS; `state` divalidasi bot sendiri. (US-002)
- **CND stok sentinel 9999** tidak ditampilkan ke mitra. (US-004, FR-6)
- **FR-26 baru**: guard ICS (anti-dup 48 jam, duplicate-pending < 1 menit, anti-loss, RDA penuh, stok 0) diteruskan apa adanya, bukan error sistem.

Perubahan v11 (klarifikasi harga & katalog, per 2026-12-04):
- **Istilah harga dipertegas** (#2.1): `modal_bot` = `price` dari endpoint katalog reseller (`/reseller/products` untuk WL, `/bot/products` untuk Bot Pusat) = `harga_original + api_global_markup` (fallback `harga_final` bila markup API produk itu = 0). `modal_supplier` = `rekap.harga_supplier`. `harga_jual_bot` = `modal_bot + Σ markup rantai`.
- **Keputusan katalog saat v11**: bot memakai `/reseller/products` satu kali dengan satu token service. Keputusan v13 menggantinya dengan `/bot/products` agar token bot terisolasi; cache dan harga global tetap.

Perubahan v10 (jawaban agent ICS per 2026-12-03, rincian di #13):
- **"Modal" = PoV reseller ICS**: yang dipotong ICS bukan harga supplier, melainkan `harga` (harga ICS yang dilihat uplink) + `markup_amount`. Contoh #3.2 tetap berlaku.
- **Webhook dipisah per `order_source`**: ICS mengirim webhook order bot ke tujuan webhook bot, tidak menimpa webhook WL. Lihat #13.4.
- **"Tanpa apikey"** berarti uplink tidak perlu menyetel apikey di sisi bot; pendaftaran Developer API ICS sekali tetap prasyarat SSO.
- `state` OAuth: ICS tidak meneruskannya; bot menanam `state` di query `redirect_uri` sendiri. Code TTL ICS = **5 menit** (bukan 10).
- Status ICS `timeout_pending` **bukan** gagal — bot tidak boleh melepas hold / mencatat profit-komisi.

Perubahan v9 (hasil review v8):
- Frasa "tanggung jawab uplink" dihapus; invarian #11.12 berlaku tunggal.
- Kalimat "selisih = profit" dibetulkan: sub-ledger downline (saldo + komisi) = sisa saldo ICS U setelah potong (selisih 0); **profit uplink berdiri sendiri**, backed by kas owner.
- Deposit "atomik" diganti "idempoten per id pembayaran + rekonsiliasi" (dua sistem berbeda tidak bisa satu transaksi DB).
- Antrean: order `queued` yang melewati batas waktu **dibatalkan + hold dilepas + pesan "silakan coba lagi nanti"**, bukan dibiarkan di antrean (mencegah double-spend).
- Refund final GAGAL = **penuh** (modal + profit U).
- Profit uplink mengendap di kas owner sebagai utang bot; pencairan lewat `TARIK` → tiket ke owner → transfer manual → `KTARIK` mengurangi profit. Ajuan tarik di-**hold** (`profit_pending`) sampai `KTARIK`, ditolak lewat `BTARIK.<id>`, atau kedaluwarsa — mencegah double-withdraw.
- CND: kubu pengguna (pusat) **ikut**; kubu penyewa tetap membuang CND.

## 1. Introduction

Bot WA sekarang melayani **kubu penyewa**: satu toko = satu sesi (nomor bot + nomor admin), transaksi lewat API reseller ICS dengan apikey per sesi.

Perombakan menambah **kubu pengguna**: reseller ICS yang bertransaksi langsung ke **satu bot pusat** milik owner, tanpa sesi sendiri dan tanpa apikey. Login hanya lewat **dashboard ICS** (tombol "Mulai gunakan WhatsApp untuk Transaksi") memakai OAuth. Setelah login, nomor WA profil ICS-nya terikat ke akun ICS dan ia bisa bertransaksi.

Kubu penyewa tidak diubah; kedua kubu hidup berdampingan.

## 2. Model Uang (inti desain)

Uang tunai nyata berakhir di **kas owner** (owner = admin ICS). Deposit downline diterima lewat tiket ICS yang tujuannya **rekening bank owner**, sementara ICS mengkredit **saldo akun ICS uplink** sebagai kewajiban yang dipegang owner. Di atasnya bot menjaga **sub-ledger alokasi** (siapa pemilik bagian mana). Empat hal yang harus dipisah tegas:

| Hal | Pemilik | Backing | Diisi | Dipakai |
|---|---|---|---|---|
| Saldo ICS | akun ICS uplink | kas owner (uang tunai sudah diterima owner) | deposit | modal + profit setiap order |
| Profit uplink | uplink | kas owner (utang bot ke uplink) | markup order downline | `TARIK` (hold) → owner transfer manual → `KTARIK` |
| Saldo bot | downline (tanpa akun ICS) | **tetap di saldo ICS U** (alokasi) | deposit + TUKAR komisi | order; **tidak bisa** tarik ke rekening |
| Komisi | downline | **tetap di saldo ICS U** (alokasi) | markup order downline | **hanya** TUKAR → saldo bot |

### Prinsip inti: "potong modal + profit, markup komisi tetap di saldo U"

**Definisi harga (dipertegas v11, diperbarui v13; sumber: analisis kode ICS):**

| Istilah | Formula | Makna | Lokasi kode |
|---|---|---|---|
| `modal_supplier` | `harga_original` (atau kandidat supplier termurah) | HPP yang dibayar ICS ke supplier | `TransactionService.js:189` → `rekap.harga_supplier` |
| `modal_bot` | `price` dari `/bot/products` = `harga_original + api_global_markup` (fallback `harga_final` kalau markup API produk itu = 0) | Harga yang **dipotong** dari saldo uplink saat order | `ResellerController.js:322-329` → `rekap.harga` |
| `harga_jual_bot` | `modal_bot + Σ markup rantai` | Harga yang dilihat & dibayar downline | bot |

`modal_bot` = PoV reseller ICS: yang dipotong ICS bukan harga supplier, melainkan `harga` (harga ICS yang dilihat uplink) + `markup_amount`. Data katalog dibaca bot dari `/bot/products`; jalur WL tetap memakai `/reseller/products`. `modal_supplier` tidak pernah dipakai ICS sebagai dasar potong. **Bot wajib memakai `modal_bot` (bukan `modal_supplier`) sebagai modal.**

Saat order, dibayar harga final (`modal_bot + markup`). Yang **benar-benar dipotong keluar** dari saldo ICS U hanya:

- **modal_bot** → hangus ke provider, dan
- **profit uplink** → mengendap di kas owner sebagai utang bot ke uplink, bukan hilang dan bukan masuk saldo U.

**Markup komisi downline TIDAK dipotong.** Uangnya **tetap di saldo ICS U**, hanya ditandai lewat sub-ledger bot sebagai milik downline penerima. Jadi setiap rupiah saldo bot downline (dan setiap komisi) **terbacking 100% oleh uang nyata di saldo ICS U**. Tidak ada uang kosong di sub-ledger downline; profit uplink berdiri sendiri dan diback oleh kas owner.

Aturan tiap bagian:

- **Saldo ICS** = uang nyata milik akun uplink. Semua order memakai saldo ini.
- **Profit uplink bukan saldo bot.** Tidak ada kolom `saldo`/`komisi` untuk uplink. Profit dipotong keluar saat order, mengendap di kas owner sebagai utang bot ke uplink; pencairan lewat `TARIK` → tiket ke owner → owner transfer manual → `KTARIK` mengurangi profit. **Profit tersedia = total profit − ajuan tarik pending** (hold); tanpa ini uplink bisa `TARIK` dua kali sebelum `KTARIK` dan melebihi profit.
- **Saldo bot & komisi downline** hanya label di sub-ledger bot; fisiknya selalu di saldo ICS U. `TUKAR` hanya memindahkan label komisi → saldo bot, **tidak** memindahkan uang.
- **Downline tak bisa tarik rekening** (hanya order + TUKAR).

### Alur downline berjenjang (contoh 3 level)

Rantai **U** (uplink, akun ICS) → **D1** → **D2** → **D3**. Modal ICS 5.000, markup tiap level 1.000. Saldo ICS U awal **10.000** (deposit D3).

| Langkah | Saldo ICS U | Sub-ledger bot |
|---|---|---|
| Awal | 10.000 | D3 saldo 10.000 |
| D3 order; harga final 8.000 | | |
| ICS potong **6.000** = modal_bot 5.000 (hangus) + profit U 1.000 (ke kas owner) | **4.000** | D3 saldo → 2.000 |
| Markup komisi 2.000 **tetap di saldo U** (alokasi) | 4.000 | D1 komisi 1.000, D2 komisi 1.000 |
| Cek | 4.000 = D3 2.000 + D1 1.000 + D2 1.000 ✅ | |
| D1 `TUKAR` | tetap 4.000 (hanya ganti label) | D1 komisi 1.000 → saldo bot 1.000 |
| D1 order final 1.000 | potong sesuai komposisi order berikutnya | D1 saldo → 0 |

| Langkah | Angka |
|---|---|
| Harga yang dilihat & dibayar D3 | 8.000 (5.000 + 1.000 + 1.000 + 1.000) |
| Yang dipotong keluar dari saldo U | 6.000 (modal_bot 5.000 + profit U 1.000) |
| Yang tetap di saldo U (alokasi komisi) | 2.000 (D1 1.000 + D2 1.000) |
| Profit U | 1.000, ke kas owner sebagai utang bot; dicairkan lewat `TARIK` + transfer manual owner + `KTARIK` |
| Mutasi D3 di `REK` | `Beli <KODE> <tujuan> 8.000` — harga final, tanpa rincian modal/markup |
| Order gagal (final) | ICS refund **penuh** (modal_bot + profit U); hold D3 dilepas; saldo utuh |

### 2.2 Sumber harga & katalog (keputusan v13)

**Katalog Bot Pusat diambil SEKALI dari `GET /bot/products`** memakai **satu token service** (akun ICS owner/uplink designated), lalu di-cache di bot (mis. 60 detik) dan dipakai untuk **semua uplink**. Tidak ada fetch per-uplink. Jalur WL tetap memakai `GET /reseller/products`.

Alasan (dikonfirmasi kode ICS):
- Harga `/bot/products` **global** — dihitung dari katalog global + `api_global_markups` global, tidak menyentuh data user (`ResellerController.js:251-268`). Semua `kodereseller` dapat `price` identik.
- `price` = `modal_bot` yang **persis** dipotong `/bot/trx` (formula identik `ResellerController.js:322-329`). Bot tidak boleh hitung ulang modal sendiri.
- Harga berubah / stok menyusut cepat → cache pendek (60s) membuat bot selalu hampir realtime tanpa membanjiri ICS. Di sisi ICS `ProductService` sudah cache stok 5s, produk 5m.
- Rate limit `GET /bot/products` = 1 req/5s per `kodereseller` (`routes/index.js:195-202`); dengan 1 token + cache 60s, tidak tercapai.

**JANGAN pakai `GET /api/products` untuk katalog bot.** Endpoint itu publik & mengembalikan **harga retail** (`harga_final = harga_original + general_markup − discount`), **bukan** `modal_bot`. Memakainya membuat bot salah hitung modal → bisa rugi diam-diam saat `api_global_markup` ≠ `general_markup`. (Mengubah `/api/products` agar mengekspos harga reseller juga ditolak: membocorkan harga reseller ke publik & menduplikasi logika harga.)

Prasyarat token service: Developer API ICS aktif (gate `ApiKeyService.getInfo` di `/sso/authorize`). Satu token service Bot Pusat harus JWT SSO dengan `aud='bot'` dan kredensial akun yang aktif; token ini hanya boleh dipakai pada `/bot/*`. Ia digunakan untuk katalog bersama. Order memakai token SSO uplink terkait melalui `/bot/trx`. Jalur WL memakai token `aud='wl'` atau API key plain hanya pada `/reseller/*`.

### Alur deposit downline

1. D3 deposit 10.000 lewat `POST /bot/deposit` atas nama **U**; ICS menerbitkan tiket deposit dengan tujuan **rekening bank owner**, sehingga uang tunai masuk ke owner dan saldo akun ICS U bertambah 10.000.
2. ICS konfirmasi ke bot → bot menambah **saldo bot D3 +10.000** di sub-ledger (alokasi atas saldo U itu). Konfirmasi idempoten per id pembayaran.
3. D3 order → saldo bot D3 berkurang, dan saldo ICS U berkurang sebesar modal_bot + profit; markup komisi tetap.
4. Pencairan ke uplink: uplink ajukan `TARIK.<nominal>.<NOREK>.<PIN>` (atau `TARIK.<nominal>.<PIN>` pakai rekening terakhir) → bot **menahan** nominal itu sebagai `profit_pending` (hold) → bot kirim tiket TARIK ke owner → owner transfer manual dari bank owner ke rekening uplink → owner konfirmasi `KTARIK` → profit U berkurang dan hold dilepas. Jika ditolak/gagal transfer, owner `BTARIK.<id>` → hold dilepas tanpa mengurangi profit. Jika tidak diproses sampai kedaluwarsa, hold dilepas otomatis.

Konsekuensi yang harus dijaga:

- Invarian ganda:
  - **Sub-ledger downline** (saldo bot + komisi) **harus selalu ≤** saldo ICS U. Setelah modal_bot + profit dipotong, sub-ledger = saldo ICS U (selisih 0); selisih positif = dana U yang belum dialokasikan ke downline.
  - **Total liabilitas bot** (semua saldo bot downline + semua komisi downline + profit uplink yang belum ditarik) **≤ kas owner**. Selisihnya = ekuitas owner.
- Kalau saldo ICS U tidak cukup, order **gagal**; saldo bot mitra dipulihkan.
- Profit/komisi baru dicatat **setelah status final SUKSES** (webhook/poll), bukan saat POST 200 pending; tanpa penarikan ulang.
- Order final **GAGAL** → ICS refund **penuh** (modal + profit U); hold downline dilepas; tidak ada profit/komisi yang dicatat.
- Uplink nonaktif tidak memblokir downline (harga penuh, tetap jalan).

## 3. Goals

- Satu nomor bot pusat melayani banyak akun ICS tanpa tabrakan data.
- Tanpa apikey dan tanpa pairing untuk kubu pengguna; ikatan hanya lewat OAuth dashboard ICS.
- Order kubu pengguna memakai `POST /bot/trx` (jalur Bot Pusat, bukan "API web" dashboard), dengan penanda bot + identitas uplink.
- Harga kubu pengguna = harga ICS apa adanya (`modal_bot` dari `/bot/products`, satu katalog global di-cache); markup hanya berlaku ke downline.
- Nomor asing dibalas "Anda bukan mitra kami"; nomor asing yang bukan pelanggan tidak dibiarkan menggantung.
- Format balasan transaksi identik dengan kubu penyewa.

## 4. Non-Goals

- Tidak mengubah pairing/QR, watchdog, backoff 429 kubu penyewa.
- Tidak ada registrasi dari WhatsApp tanpa OAuth; tidak ada jalur admin manual untuk mendaftarkan nomor.
- Tidak ada UI baru di sisi bot.
- Tidak ada laporan realtime.
- Tidak mengubah format balasan order yang sudah berlaku.
- Migrasi tenant → kubu pengguna dibuat PRD terpisah.
- Ganti nomor utama (HP hilang) ditunda — belum ada jalur bot; ditangani admin ICS di dashboard.

## 5. Peran

| Peran | Nomor | Sumber kebenaran |
|---|---|---|
| Owner pusat | `OWNERS` | env |
| Pengguna ICS (uplink) | nomor utama dari profil ICS + nomor paralel | DB global `ics_users` |
| Downline | nomor didaftarkan uplink via `DAFTAR` | DB sesi pusat (`agen`, tanpa akun ICS) |
| Penyewa (tenant) | admin + nomor bot per sesi | registry sesi |
| Asing | tidak dikenal | dibalas "Anda bukan mitra kami" |

Rantai:
- Downline boleh punya downline; kedalaman **tanpa batas**.
- Uplink mendaftarkan downline langsung di bawahnya; tiap downline boleh mendaftarkan downline sendiri.
- Kode reseller:
  - Pengguna ICS memakai **kode reseller dari ICS** apa adanya (format ICS `RS0000X`).
  - Downline memakai format bot `RS000X`.

## 6. User Stories

### US-001: DB global pengguna ICS
**Description:** Sebagai developer, saya perlu menyimpan ikatan akun ICS ↔ nomor WA ↔ token agar pengguna dikenali di bot pusat.

**Acceptance Criteria:**
- [ ] DB baru `.data/ics_users.sqlite`, tabel `ics_users`: `ics_user_id` (unik), `nama`, `kode_reseller`, `wa_nohp`, `pin_hash`, `token_ref`, `aktif`, `created_at`, `updated_at`
- [ ] Tabel `ics_user_nomor`: `ics_user_id`, `nohp` (unik global), `created_at`
- [ ] Semua nomor bentuk lokal `0…` (`normalizeNohp`)
- [ ] Migrasi idempoten (buka dua kali tidak menggandakan data)
- [ ] Typecheck/lint passes

### US-002: OAuth client + callback di server bot
**Description:** Sebagai pengguna ICS, saya klik tombol di dashboard ICS dan bot langsung mengenali nomor saya.

**Acceptance Criteria:**
- [ ] Alur OAuth mengikuti #13 no.1 + analisis #6.1: tombol dashboard ICS → halaman `/sso` ICS (wajib login JWT) → ICS `POST /sso/authorize {redirect_uri}` → frontend ICS redirect ke `<BOT_CALLBACK>&code=<code>` (query `state` bot ikut terbawa) → bot `POST /sso/verify {code, client_secret}`. Bot **tidak** bisa memanggil `/sso/authorize` sendiri (butuh JWT login dashboard); `GET /oauth/start` bot hanya menyimpan `state` + redirect ke halaman `/sso` ICS
- [ ] `GET /oauth/callback` tukar `code` → token, ambil `ics_user_id`, `nama`, `kode_reseller`, nomor utama. `kode_reseller` berasal dari payload verify (setelah gap ICS #1 ditutup); fallback decode JWT `wl_integration_token` bila belum ditambahkan
- [ ] `state` sekali pakai, kedaluwarsa 10 menit, salah → ditolak (code ICS TTL 5 menit; bot wajib menanam `state` sendiri di query `redirect_uri` karena ICS tidak meneruskannya)
- [ ] PIN wajib diisi saat OAuth (disimpan sebagai `pin_hash`, tidak pernah plaintext)
- [ ] Nomor sudah terikat akun ICS lain → tolak, jangan timpa
- [ ] Sukses → baris `ics_users` dibuat/diperbarui, redirect halaman sukses
- [ ] `token_ref` tidak pernah masuk log
- [ ] Typecheck/lint passes

### US-003: Router pesan bot pusat
**Description:** Sebagai pengguna ICS, saya chat nomor pusat dan langsung bisa transaksi; nomor lain tidak mengganggu.

**Acceptance Criteria:**
- [ ] Pesan masuk sesi pusat: cek `ics_users` + `ics_user_nomor`, lalu `agen` (downline)
- [ ] Uplink/downline aktif → jalur kubu pengguna
- [ ] Nomor admin tenant → balas "Ini bot pusat. Gunakan bot toko Anda" + nomor bot toko bila terdeteksi
- [ ] Nomor asing → balas **"Anda bukan mitra kami"** (sekali, tanpa membuka sesi transaksi)
- [ ] Downline nonaktif → balas **"Status mitra anda sedang nonaktif"**
- [ ] Uplink nonaktif → balas **"Hubungi owner ICS"** (kata "ICS" boleh ke uplink)
- [ ] Kesehatan kata "ICS"/label supplier: boleh ke uplink (sudah kenal ICS), **dilarang** ke downline dan asing
- [ ] Owner pusat tetap punya semua command owner
- [ ] Typecheck/lint passes

### US-004: Transaksi pengguna ICS & downline
**Description:** Sebagai pengguna ICS, saya transaksi lewat bot pusat dan saldo ICS saya terpotong.

**Acceptance Criteria:**
- [ ] Katalog global apa adanya (dari `GET /bot/products`, satu token service, cache), produk CND ikut (perlakuan sama seperti produk lain); `stok` sentinel CND (9999) tidak ditampilkan ke downline — hanya label availability
- [ ] Order dikirim ke `POST /bot/trx` (API Bot Pusat, `Authorization: Bearer` JWT SSO uplink dengan `aud='bot'`) body `{product_code, dest_number, ref_id_custom, markup_amount, order_source:'bot'}` dengan penanda "via bot" + identitas uplink
- [ ] `markup_amount` = Σ profit rantai (profit U + profit senior uplink); komisi downline **tidak** dikirim (tidak dipotong ICS)
- [ ] Uplink: bayar harga ICS. Downline: bayar harga ICS + markup rantai uplink
- [ ] `modal_bot` = `price` dari `/bot/products` (bukan `harga_final` retail); snapshot harga saat order; re-fetch/validasi sebelum POST
- [ ] Saldo ICS dipotong = **modal_bot + profit uplink**; markup komisi downline **tetap di saldo ICS U** sebagai alokasi (tidak dipotong)
- [ ] Profit uplink + komisi downline dicatat **saat status final SUKSES** (webhook/poll, snapshot rantai saat order), bukan saat enqueue maupun saat POST 200 pending
- [ ] POST 200 = status `in_flight`/pending: hold tetap, profit/komisi belum dicatat
- [ ] Mutasi mitra hanya menampilkan harga final (tanpa rincian modal/markup)
- [ ] Balasan proses/sukses/gagal identik format kubu penyewa
- [ ] Status akhir: webhook ICS utama, poll `GET /bot/trx/:refid` cadangan, idempoten
- [ ] Alasan gagal lewat `cleanSupplierReason` (tanpa label supplier, tanpa info refund internal)
- [ ] Order gagal (final): tidak ada profit/komisi yang dicatat; hold downline dilepas
- [ ] Typecheck/lint passes

### US-005: Antrean per uplink (FIFO, disamarkan)
**Description:** Sebagai pengguna ICS, order saya tetap masuk walau kuota ICS sedang penuh, dan terasa realtime.

**Acceptance Criteria:**
- [ ] Setiap order uplink masuk antrean FIFO persisten (bertahan setelah restart)
- [ ] Antrean diproses berurutan per uplink; kuota limit dideteksi dari **pesan penolakan ICS yang menyebut limit**
- [ ] Saat order kena limit: order berikutnya ditahan di antrean, bukan dibalas error
- [ ] User menerima balasan `… akan diproses @HH:MM …` saat masuk antrean (sama seperti sukses masuk)
- [ ] **Ledger hold**: saat masuk antrean, saldo bot pembeli (downline) di-hold (bukan dipotong final) di tabel `saldo_hold`; saldo ICS belum disentuh. Order uplink tidak butuh hold (uplink tak punya saldo bot)
- [ ] POST 200 pending: status antrean `in_flight`, hold **tetap**, profit/komisi **belum** dicatat
- [ ] Status final SUKSES: hold diselesaikan (saldo bot downline dipotong), profit uplink + komisi downline dicatat, saldo ICS terpotong oleh ICS
- [ ] Status final GAGAL: hold dilepas (saldo bot downline pulih), profit/komisi tidak pernah dicatat
- [ ] Hold kedaluwarsa (antrean macet > 15 menit, batas dapat diubah owner) **hanya untuk status `queued`**: order **dibatalkan**, hold **dilepas**, mitra diberi pesan **"… silakan coba lagi nanti"**; order `in_flight` tidak pernah auto-release. Antrean tetap tanpa batas panjang; yang lewat batas tidak dibiarkan menggantung agar saldo tidak terkunci palsu (double-spend)
- [ ] Saldo tersedia downline = `saldo - hold aktif`
- [ ] Posisi antrean tidak ditampilkan ke user (disamarkan); hanya log internal
- [ ] Antrean tanpa batas panjang per uplink (tidak ada penolakan karena penuh)
- [ ] Worker antrean macet: notifikasi owner pusat **dan** restart worker otomatis
- [ ] Typecheck/lint passes

### US-006: Downline & markup berjenjang
**Description:** Sebagai pengguna ICS, saya bisa punya downline dan dapat markup dari transaksi mereka.

**Acceptance Criteria:**
- [ ] `DAFTAR` mendaftarkan downline tanpa akun ICS (nomor WA saja, skema `agen` di DB sesi pusat)
- [ ] Hanya uplink/downline aktif yang bisa `DAFTAR`; downline boleh mendaftarkan downline sendiri (kedalaman tanpa batas)
- [ ] Downline punya kolom `saldo` dan `komisi` (skema `agen` sudah mendukung, tidak perlu tabel baru)
- [ ] `MP`, `NA`, `AKTIF`, `HAPUS`, `GPN`, `LDL` bekerja seperti tenant
- [ ] Markup berjenjang dihitung dari seluruh rantai senior (tanpa batas level), di-snapshot saat order
- [ ] Uplink di rantai menerima **profit** (data profit di sisi bot, dipotong keluar dari saldo U, bukan kolom saldo/komisi)
- [ ] Downline di rantai menerima **komisi** (label di sub-ledger bot; fisiknya tetap di saldo ICS U)
- [ ] Komisi hanya bisa jadi saldo lewat `TUKAR` (tanpa PIN, perilaku `TUKAR` yang sudah ada)
- [ ] Downline tidak bisa tarik rekening atau pindah ke saldo ICS
- [ ] Downline tidak melihat rincian markup di `CH`, `SAL`, `REK`, `LAP`; kata "ICS" tidak muncul di balasan downline
- [ ] Typecheck/lint passes

### US-007: Saldo bot & pencairan
**Description:** Sebagai pengguna ICS, saya bisa merealisasikan profit; sebagai downline, saya bisa memakai saldo.

**Acceptance Criteria:**
- [ ] Uplink **tidak** punya kolom saldo/komisi; profit hanya data markup di sisi bot (dipotong keluar saat order, dibayar owner)
- [ ] Saldo bot downline bertambah dari deposit (lewat ICS atas nama uplink) + `TUKAR` komisi; fisiknya tetap di saldo ICS U
- [ ] Saldo downline = saldo bot miliknya; fisiknya terbacking oleh saldo ICS U (invarian #11.12), bukan "tanggung jawab uplink"
- [ ] Ajuan tarik rekening: **uplink saja**, dari profit, lewat `TARIK.<nominal>.<NOREK>.<PIN>` atau `TARIK.<nominal>.<PIN>` (rekening terakhir); bot kirim tiket TARIK ke owner; owner transfer manual lalu konfirmasi `KTARIK` → profit uplink berkurang; rekening tersimpan satu per uplink, bisa diganti tujuan saat mengajukan; minimum + biaya dari setting owner
- [ ] **Hold profit saat ajuan tarik**: saat `TARIK` diterima, nominal langsung di-hold sebagai `profit_pending` (tabel/tanda pada catatan tarik, status `pending`); profit tersedia = total profit − `profit_pending`; ajuan melebihi profit tersedia → ditolak dengan pesan sisa profit
- [ ] Siklus ajuan tarik: `pending` → `KTARIK` (owner, transfer selesai) → profit berkurang, hold selesai; `BTARIK.<id>` (owner) → ditolak, hold dilepas tanpa mengurangi profit; kedaluwarsa (batas diatur owner, default 24 jam) → dibatalkan otomatis, hold dilepas, uplink dinotifikasi
- [ ] `SAL` uplink menampilkan **saldo ICS + profit tersedia** (profit − hold pending)
- [ ] Profit sudah dipotong keluar dari saldo U saat order, jadi **tidak perlu** fitur "pindah profit → saldo ICS"; pencairan hanya tarik ke rekening yang diproses owner
- [ ] `SAL` downline menampilkan saldo + komisi; `LAP` downline tetap tersedia (tanpa rincian markup)
- [ ] PIN wajib untuk tarik + tambah/hapus nomor paralel (TUKAR tidak perlu PIN)
- [ ] Lupa PIN → ulangi OAuth dari dashboard untuk set PIN baru; tidak ada lock karena PIN salah
- [ ] Typecheck/lint passes

### US-008: Nomor paralel
**Description:** Sebagai pengguna ICS, saya bisa menambah nomor WA lain yang terhubung akun ICS yang sama.

**Acceptance Criteria:**
- [ ] `TNO.NOHP.PIN` menambah nomor paralel tanpa batas jumlah
- [ ] `HNO.NOHP.PIN` menghapus nomor paralel
- [ ] Semua nomor paralel mewarisi akun ICS, dan otentikasi platfrom tetap lewat OAuth di dashboard ICS
- [ ] Nomor tidak boleh dipakai dua akun ICS
- [ ] Nomor utama tak bisa diganti dari bot; pemulihan dilakukan admin di database ICS
- [ ] Typecheck/lint passes

### US-009: Deposit downline via API ICS
**Description:** Sebagai downline, deposit saya menambah saldo ICS uplink dan tampil sebagai saldo saya di bot.

**Acceptance Criteria:**
- [ ] Deposit selalu atas nama **uplink** (downline tak punya akun ICS)
- [ ] Bot memakai `POST /bot/deposit` dan `GET /bot/deposit/methods` dengan JWT SSO `aud='bot'`; cek tiket lewat `GET /bot/deposit/:ref_id_custom`
- [ ] ICS menerbitkan tiket deposit dengan tujuan **rekening bank owner**; uang tunai masuk ke owner, saldo akun ICS uplink bertambah
- [ ] Bot sekaligus menambah **saldo bot downline** (dana tersisihkan untuknya)
- [ ] Kedua penambahan (saldo ICS di sistem ICS + saldo bot di SQLite) **tidak atomik**; diganti **idempoten per id pembayaran + rekonsiliasi** berkala
- [ ] Konfirmasi idempoten terhadap id pembayaran yang sama (tabel `deposit_seen`)
- [ ] Notifikasi deposit dikirim ke downline dan uplink
- [ ] Typecheck/lint passes

### US-010: Laporan akhir periode
**Description:** Sebagai owner pusat, saya dapat rekap pengguna ICS di akhir periode lewat chat.

**Acceptance Criteria:**
- [ ] Rekap per akun ICS + per downline: jumlah transaksi, omzet, modal, markup, status
- [ ] Dapat difilter rentang tanggal
- [ ] Dikirim ke chat owner pusat saja
- [ ] Manual: perintah `LAPICS[HARI|BULAN|YYYY-MM-DD|DD-MM-YYYY]`
- [ ] Otomatis: dikirim ke chat owner tiap tanggal 1 pukul 00:00 WIB (bulan sebelumnya)
- [ ] Typecheck/lint passes

### US-011: Pengaturan tarik saldo oleh owner
**Description:** Sebagai owner pusat, saya bisa mengatur minimum dan biaya penarikan profit uplink.

**Acceptance Criteria:**
- [ ] Setting `wd_min` dan `wd_fee` per deployment, diubah lewat perintah owner
- [ ] Setting `wd_expire` (kedaluwarsa ajuan tarik pending, default 24 jam), diubah lewat perintah owner
- [ ] Ajuan kedaluwarsa: otomatis dibatalkan, hold profit dilepas, uplink dinotifikasi
- [ ] Penarikan di bawah minimum ditolak dengan pesan nominal minimum
- [ ] Biaya dipotong dari nominal; jumlah bersih tampil di ajuan tarik
- [ ] Perubahan setting tidak memengaruhi ajuan yang sudah dibuat
- [ ] Typecheck/lint passes

## 7. Functional Requirements

- FR-1: DB global `ics_users` + `ics_user_nomor`; semua nomor bentuk `0…`.
- FR-2: OAuth authorization-code; server bot client; `state` sekali pakai; PIN diisi saat OAuth.
- FR-3: Callback memetakan akun ICS → nomor utama; konflik ditolak.
- FR-4: Router pusat: uplink/downline → transaksi; admin tenant → arahan; asing → balas "Anda bukan mitra kami"; downline nonaktif → "Status mitra anda sedang nonaktif"; uplink nonaktif → "Hubungi owner ICS".
- FR-4b: Kata "ICS" hanya boleh muncul di balasan ke uplink; dilarang di balasan downline dan asing.
- FR-5: Order Bot Pusat memakai `POST /bot/trx` (jalur bot, JWT `aud='bot'`) dengan field penanda bot + identitas uplink; `markup_amount` = Σ profit rantai, komisi downline tidak dikirim. Jalur WL tetap `POST /reseller/trx` (kompatibilitas).
- FR-5b: Tarik profit memakai hold: `profit_tersedia = total_profit − total_tarik_pending`; `TARIK` men-hold nominal, `KTARIK` mengurangi profit + melepas hold, `BTARIK.<id>` / kedaluwarsa melepas hold tanpa mengurangi profit.
- FR-6: Katalog Bot Pusat dari `GET /bot/products` dengan **satu token service**, cache di bot, dipakai semua uplink (harga global identik). CND ikut, tanpa perlakuan khusus (stok sentinel 9999 tidak ditampilkan ke mitra). **Bukan `/api/products`** (itu harga retail, bukan `modal_bot`).
- FR-7: Status Bot Pusat: webhook utama ke `BOT_WEBHOOK_URL` + poll cadangan `GET /bot/trx/:refid`; idempoten per ref. ICS memisahkan tujuan webhook berdasarkan `order_source`: order `bot` dikirim ke webhook bot, order lain ke webhook WL yang sudah ada — tidak menimpa.
- FR-8: Alasan gagal selalu `cleanSupplierReason`.
- FR-9: Harga uplink = `modal_bot` (harga ICS, `price` `/bot/products`); harga downline = `modal_bot` + markup rantai.
- FR-10: Saldo ICS dipotong **modal_bot + profit uplink**; markup komisi downline **tetap di saldo ICS U** (alokasi sub-ledger). Profit + komisi dicatat saat **final SUKSES**; mutasi mitra = harga final saja.
- FR-11: Antrean FIFO persisten per uplink; deteksi limit dari pesan ICS; hold saldo downline saat masuk antrean; disamarkan sebagai "diproses".
- FR-12: Saldo bot hanya milik downline: deposit + TUKAR komisi; hanya order + TUKAR, tanpa tarik rekening. Fisiknya tetap di saldo ICS U. Uplink hanya profit (tarik ke rekening).
- FR-13: Nomor paralel tanpa batas; satu akun ICS per nomor.
- FR-14: Deposit downline lewat `POST /bot/deposit` dan `GET /bot/deposit/methods` atas nama uplink → tiket deposit ke **rekening bank owner** → status tiket lewat `GET /bot/deposit/:ref_id_custom`; saldo ICS U + saldo bot downline; rekonsiliasi memakai `GET /bot/deposits`; proses **idempoten per id pembayaran** (`deposit_seen`) + rekonsiliasi berkala (dua sistem berbeda tidak bisa satu transaksi atomik). Jalur WL tetap memakai endpoint `/reseller/*`.
- FR-15: PIN wajib untuk tarik + tambah/hapus nomor; `TUKAR` tanpa PIN.
- FR-16: Laporan akhir periode per akun ICS, manual (`LAPICS`) + otomatis tanggal 1, ke chat owner.
- FR-17: Minimum & biaya tarik profit diatur owner (setting per deployment); kedaluwarsa ajuan tarik pending (`wd_expire`) juga dapat diatur.
- FR-18: Worker antrean macet → notifikasi owner + restart otomatis.
- FR-19: Uplink nonaktif tidak memblokir downline; downline tetap bayar harga penuh.
- FR-20: Ledger hold `saldo_hold`: saldo tersedia downline = `saldo - hold aktif`; hold dilepas saat final gagal; auto-release (15 menit, batas dapat diubah owner) hanya untuk status `queued` dan **membatalkan order** + melepas hold + pesan "silakan coba lagi nanti"; order `in_flight` tidak pernah auto-release.
- FR-21: Uplink tidak punya kolom saldo/komisi; profit hanya data markup (dipotong keluar saat order, mengendap di kas owner sebagai utang bot). Saldo downline terbacking oleh saldo ICS U (invarian FR-23); bukan aturan "tanggung jawab uplink".
- FR-22: Rantai: uplink menerima profit (dipotong keluar), downline menerima komisi (alokasi di saldo U); dicatat sekali saat **final SUKSES**, bukan saat POST pending.
- FR-23: Sub-ledger bot (saldo bot + komisi downline) harus selalu ≤ saldo ICS U. Ini invarian wajib.
- FR-24: Order bot membawa penanda `order_source = 'bot'` + identitas uplink; ICS meneruskan webhook status order tersebut ke tujuan webhook bot (terpisah dari webhook WL), berdasarkan `order_source`.
- FR-25: `timeout_pending` ICS bukan status gagal - bot tetap menahan hold dan tidak mencatat profit/komisi sampai status final (success/failed) datang dari webhook atau poll.
- FR-26: Guard ICS diteruskan apa adanya ke mitra (bukan dianggap error sistem, `cleanSupplierReason`): anti-duplicate 48 jam (`kodeproduk + nomor` sukses terakhir; CND bebas), duplicate-pending < 1 menit, anti-loss `harga < harga_supplier`, RDA antrean penuh, stok 0. Bot tidak perlu menafsir ulang - cukup ikuti status/pesan ICS.
- FR-27: Prefix `/bot/*` adalah kontrak API Bot Pusat dan wajib `botAuth` dengan JWT `aud='bot'`; mencakup profile, products, trx, status, deposit methods, deposit, status deposit, dan daftar deposits. Prefix `/reseller/*` tetap jalur WL di bawah `resellerAuth` (token `aud='wl'` atau API key plain); token `aud='bot'` ditolak. Endpoint webhook callback tidak termasuk API request prefix ini dan tujuannya ditentukan `BOT_WEBHOOK_URL`.

## 8. Design Considerations

- Sesi pusat = sesi bootstrap owner (tanpa `admin_nohp`). Router tidak boleh mengubah arti `isOwnerSession`.
- Handler punya gerbang `UNKNOWN_SENDER_MODE`; untuk sesi pusat dipaksa membalas "Anda bukan mitra kami" pada nomor asing (jalur kubu pengguna), tanpa mengubah perilaku tenant.
- Penyaring label "ICS": boleh di jalur uplink; dipaksa `stripSupplierLabel` di jalur downline dan asing.
- Rantai tanpa batas: setiap agen menyimpan `senior_id` hingga uplink sebagai root; snapshot rantai saat order.
- Modul baru di `src/icsuser/`; kubu penyewa tak disentuh.
- Format order tetap `formatOrderStatus` dan `settledText`.
- Downline memakai skema `agen` yang ada di DB sesi pusat; uplink ICS disimpan di DB global dan direferensikan sebagai root rantai markup.
- Profit uplink **tidak** memakai kolom `agen.saldo`/`agen.komisi`; dicatat di tabel data profit bot (lewat catatan transaksi) dan dicairkan lewat owner.
- Sub-ledger bot menjaga alokasi saldo bot + komisi downline **di atas** saldo ICS U; tidak ada tabel uang terpisah, hanya catatan alokasi.

## 9. Technical Considerations

- Batas rate ICS (diketahui, #13 no.13): `POST /bot/trx` 30/menit, `GET /bot/products` 1/5 detik, per `kodereseller` (memory store, single instance). Bot jaga antrean FIFO agar tidak kena 429. Angka sama berlaku alias WL `/reseller/trx` dan `/reseller/products`; keduanya tetap kontrak WL.
- Antrean persisten: tabel `order_queue` di DB sesi pusat, worker tunggal, `SELECT ... WHERE status='queued' ORDER BY id` per uplink.
- Mutasi downline tidak boleh memperlihatkan `markup_admin`/`markup_total`; hanya `harga_efektif`.
- Token SSO = JWT `wl_integration_token` **tanpa refresh token** (#13 no.4); **dienkripsi at-rest** (mis. AES-256-GCM, key di `.env`), `token_ref` tidak masuk log.
- Deteksi nomor tenant memakai registry (`admin_nohp`, `pairing_phone`).
- Setting `wd_min` / `wd_fee` disimpan di DB sesi pusat; perintah owner untuk mengubahnya.
- Worker antrean dipantau heartbeat; macet → log + notif owner + restart worker (bukan restart proses bot).
- Tabel `saldo_hold`: `agen_id`, `id_trx`, `nominal`, `created_at`, `status` (`held|in_flight|settled|released`). Sumber kebenaran saldo downline yang boleh dibelanjakan.
- Tabel `tarik_hold` (atau kolom status pada catatan tarik): `ics_user_id`, `id_tarik`, `nominal`, `created_at`, `expires_at`, `status` (`pending|settled|rejected`). Profit tersedia = total profit − Σ`pending`. Sumber kebenaran profit uplink yang boleh diajukan.
- Downline memakai ulang skema `agen` (`saldo` + `komisi` + `addKomisi` + `TUKAR`); uplink memakai tabel profit terpisah, tanpa kolom saldo/komisi.
- Uplink & downline menyumbang ke rantai: uplink menyumbang **profit** (dipotong keluar), downline menyumbang **komisi** (alokasi di saldo U). Keduanya dicatat sekali saat **final SUKSES**.
- Deposit downline lewat API ICS (gateway = sebutan sistem ICS). Detail endpoint/webhook masuk topik AGENT ICS.
- **Model potong**: API order ICS memotong **modal_bot + profit** dari saldo U; markup komisi **tidak** dipotong dan dipertahankan di saldo U sebagai alokasi. Invarian: sub-ledger bot ≤ saldo ICS U.
- Auto-release hold 15 menit (batas dapat diubah owner, mis. 5 menit) **hanya** untuk status `queued`, dan bentuknya **pembatalan order**: hold dilepas + mitra diberi pesan "silakan coba lagi nanti"; order `in_flight` tidak pernah di-auto-release.

## 10. Success Metrics

- Pengguna ICS bisa transaksi < 1 menit setelah klik tombol di dashboard ICS.
- Nol order dobel akibat POST diulang (refid UNIQUE global persisten).
- Nol balasan transaksi ke nomor asing (asing hanya dapat "Anda bukan mitra kami").
- Nol kebocoran kata "ICS"/nama supplier ke downline/asing, nol kebocoran markup ke downline.
- Antrean tidak membuat user melihat error limit (rate 429 FIFO).
- Tidak ada `refid` yang didaur ulang setelah restart (persisten).

## 11. Keputusan Operator (dikunci)

1. **Mutasi downline**: `Beli <KODE> <tujuan>` + nominal final. Tanpa rincian modal/markup.
2. **Uplink tidak punya saldo bot/komisi**: profit = data markup; dipotong keluar saat order dan dibayar owner.
3. **Model potong (final)**: ICS memotong **modal_bot + profit U** dari saldo U. Markup komisi downline **tidak** dipotong; tetap di saldo U sebagai alokasi sub-ledger bot. Contoh 8.000 = potong 6.000 (modal_bot 5.000 + profit 1.000), 2.000 komisi tetap di saldo U.
4. **Tidak ada "pindah profit → saldo ICS"**: profit sudah dipotong keluar saat order. Realisasi hanya tarik ke rekening.
5. **Tarik ke rekening**: hanya uplink, dari profit; `TARIK` me-hold nominal (`profit_pending`) sebelum tiket; minimum + biaya + kedaluwarsa **dapat diatur owner** (setting per deployment), pembayaran diproses owner; `KTARIK` menyelesaikan, `BTARIK.<id>` menolak, kedaluwarsa membatalkan otomatis.
6. **Downline punya `saldo` + `komisi`**: `TUKAR` (tanpa PIN) hanya memindahkan label komisi → saldo bot; uangnya sudah ada di saldo U. Tidak bisa tarik rekening. Deposit lewat API ICS atas nama uplink.
7. **Uplink nonaktif**: downline tetap bisa transaksi harga penuh (sama seperti tenant).
8. **Laporan**: manual (`LAPICS[rentang]`) **dan** otomatis tiap tanggal 1 ke chat owner.
9. **Worker antrean macet**: notifikasi ke owner pusat + restart worker otomatis.
10. **Hold dulu, bagi saat final SUKSES**: profit/komisi baru dicatat saat status final sukses (webhook/poll), bukan saat POST 200 pending; tanpa penarikan ulang.
11. **Saldo tersedia downline** = `saldo − hold aktif`; order uplink tidak butuh hold.
12. **Invarian**: sub-ledger bot (saldo bot + komisi downline) tidak boleh melebihi saldo ICS U. Ini bukan aturan "tanggung jawab uplink"; ini konsistensi akuntansi bot.
13. **Gateway = sebutan sistem ICS**; deposit tetap lewat API ICS. Detail masuk topik AGENT ICS.
14. **Ledger hold** memisahkan "dipesan" (`queued`/`in_flight`) dari "terpotong" (`settled`).
15. **Sesi pusat** = sesi bootstrap owner (tanpa `admin_nohp`). Uplink mendaftarkan downline sendiri; downline boleh punya downline, kedalaman tanpa batas.
16. **Nomor asing** dibalas "Anda bukan mitra kami". **Downline nonaktif** → "Status mitra anda sedang nonaktif". **Uplink nonaktif** → "Hubungi owner ICS".
17. **Kata "ICS" boleh ke uplink** (sudah kenal ICS), **dilarang** ke downline (agar tak berpindah ke ICS) dan asing.
18. **Ganti nomor utama** ditunda; ditangani admin ICS di dashboard.
19. **Lupa PIN** → OAuth ulang. **Tanpa lock** karena PIN salah.
20. **`SAL` uplink** = saldo ICS + profit tersedia; **`SAL` downline** = saldo + komisi. `LAP` downline tetap ada.
21. **Hold kedaluwarsa** (15 menit, batas dapat diubah owner, mis. 5 menit) hanya untuk `queued`; antrean tanpa batas panjang. Saat batas lewat: order **dibatalkan**, hold dilepas, mitra diberi pesan **"silakan coba lagi nanti"** (bukan dibiarkan di antrean).
22. **Rekening tarik**: satu rekening tersimpan per uplink, bisa ganti tujuan tiap ajuan.
23. **Laporan otomatis** tiap tanggal 1 pukul 00:00 WIB.
24. **Token OAuth dienkripsi at-rest**; auto-release hold tidak menyentuh order `in_flight`.
25. **Deposit downline**: atas nama uplink; tiket deposit ICS tujuannya **rekening bank owner** — uang tunai masuk ke owner, saldo akun ICS U bertambah. Proses **idempoten per id pembayaran** + rekonsiliasi, bukan atomik.
26. **Profit uplink mengendap di kas owner** sebagai utang bot ke uplink; pencairan lewat `TARIK.<nominal>.<NOREK>.<PIN>` atau `TARIK.<nominal>.<PIN>` (rekening terakhir) → nominal langsung di-**hold** (`profit_pending`) → bot kirim tiket TARIK ke owner → owner transfer manual dari bank owner → owner konfirmasi `KTARIK` → profit berkurang + hold dilepas. Owner bisa menolak lewat `BTARIK.<id>` (hold dilepas tanpa mengurangi profit); ajuan tidak diproses sampai kedaluwarsa dibatalkan otomatis. Fitur ajukan tarik tetap disediakan ke uplink.
27. **Refund final GAGAL = penuh** (modal + profit U): hold downline dilepas, tidak ada profit/komisi yang tercatat, saldo utuh.

## 12. Pertanyaan untuk agent ICS (perantara: owner)

### OAuth
1. Alur OAuth2: authorization code (+PKCE?), scope, umur access & refresh token?
2. Redirect URI yang diizinkan: boleh `https://<bot>/oauth/callback` per deployment?
3. Data yang tersedia setelah callback: `ics_user_id`, nama, nomor WA utama, `kode_reseller`? Nama field?
4. Endpoint refresh token?

### API transaksi WL / bot
5. Path, method, body lengkap endpoint transaksi yang dipakai checkout web?
6. Field penanda "via bot" + identitas uplink: nama field, tipe, wajib/tidak? Sudah ada atau perlu dibuat?
7. **Apakah endpoint transaksi menerima nominal tagihan dari pemanggil**, agar bot bisa menentukan **jumlah potong = modal + profit** (markup komisi tidak ikut dipotong)? Nama field, dan bolehkah berbeda dari harga produk?
7b. **Ke mana markup komisi (yang tidak dipotong) disimpan?** Kami berasumsi tetap di saldo akun U sebagai alokasi (bot yang menjaga sub-ledger). Konfirmasi bahwa ICS tidak memotongnya dan tidak menghitungnya sebagai pendapatan ICS.
8. Menerima `ref_id_custom`? Idempoten terhadap ref sama?
9. Endpoint status per ref: path + field (`status`, `sn`, `message`)?
10. Webhook/callback: tersedia? signature/HMAC? retry policy?
11. **Pesan + HTTP code persis saat kena limit** (bot mendeteksi limit dari pesan ini — wajib stabil).
12. Pesan + HTTP code saat saldo tidak cukup.
13. Batas rate per uplink: berapa order/menit, dan berapa request status/katalog/menit?

### Uang
14. Endpoint saldo uplink: path + field?
15. **Ke mana profit uplink secara fisik?** Model kami: uang deposit sudah masuk rekening bank owner; saat order, ICS memotong modal + profit U dari saldo U, dan profit U menjadi utang bot ke uplink yang dibayar owner dari kas. Konfirmasi: apakah ICS perlu mengkredit/menyimpan bagian profit U ke akun admin, atau cukup memotongnya dari saldo U (profit sudah ada di kas owner sejak deposit)? Adakah aksi ICS yang diperlukan?
16. Konfirmasi deposit lewat API ICS (deposit downline atas nama uplink): payload, signature, id unik pembayaran? Apakah tiket deposit bisa diarahkan ke **rekening bank owner** (bukan rekening uplink)?
17. Deposit atas nama uplink: field yang menandai akun penerima?
18. Bagaimana ICS menangani order yang nominalnya di atas harga produk (mis. 6.000 untuk produk 5.000)? Ditolak, diterima, atau ada validasi?
19. **Komposisi refund saat order GAGAL final**: apakah ICS mengembalikan **penuh (modal + profit U)** ke saldo U, atau hanya modal? Bot berasumsi refund penuh.
20. Apakah ICS menyediakan **rekonsiliasi** (daftar mutasi/deposit per periode) agar bot bisa mencocokkan id pembayaran dan menutup selisih bila webhook deposit terlewat?

### Identitas
21. API menuliskan nomor WA ke profil ICS (dashboard menampilkan "WhatsApp terhubung")?
22. API memutus ikatan nomor (dipanggil saat HNO nomor utama / akun nonaktif)?
23. Katalog: endpoint yang sama `/reseller/products` atau versi publik? Harga per user atau global? (Untuk Bot Pusat: `/bot/products`.)
24. Apakah ICS sudah punya struktur downline/reseller bertingkat, atau bot yang sepenuhnya memegang rantai? (Menentukan siapa sumber kebenaran rantai markup.)

## 13. Jawaban Agent ICS (2026-12-03, dicocokkan kode ICS master)

Sumber rincian: `tasks/analysis-bot-pusat-ics.md`. Jawaban singkat:

### OAuth
1. Authorization-code sederhana: `POST /sso/authorize` (wajib JWT login dashboard) + `POST /sso/verify {code, client_secret}`. Tanpa PKCE/scope/refresh token. Code TTL **5 menit**, sekali pakai.
2. Allowlist wajib per client, `ALLOWED_REDIRECT_URIS_WL` dan `ALLOWED_REDIRECT_URIS_BOT` (comma-separated). Allowlist kosong/tidak ada menolak authorize dengan 403. Allowlist harus dikonfigurasi untuk kedua client sebelum digunakan.
3. Payload verify: `ics_user_id, username, name, email, phone, balance, wl_integration_token, counters`. **`kodereseller` belum ada → ICS tambah 1 field.** `phone` = `users.nomor` tanpa akhiran JID.
4. Tidak ada refresh token. `wl_integration_token` = JWT tanpa expiry. **Pemisahan WL vs bot** (keputusan): token diberi `aud`/`client` (`wl` | `bot`), dua `SSO_CLIENT_SECRET_*`, dua allowlist, dan `resellerAuth` menolak `aud != 'wl'` — leak satu tidak membuka platform lain.
5. Kontrak API reseller WL: `POST /reseller/trx`, body `{product_code, dest_number, ref_id_custom, markup_amount}`, apikey via `Authorization: Bearer`. Bot Pusat memakai alias terisolasi `POST /bot/trx`, JWT `aud='bot'`.
6. Kolom internal `rekap.order_source` ada, API menerima field opsional `order_source` (whitelist `bot`) di body transaksi WL dan bot.
7. **Ya** — `markup_amount` diterima dan dipotong di atas `harga`: `totalRequired = harga + markupVal` (TransactionService). **Definisi `harga` = `modal_bot` = harga ICS yang dilihat uplink** (`price` dari `/reseller/products` dan `/bot/products` = `harga_original + api_global_markups`, fallback `harga_final` bila markup API = 0), bukan harga supplier (lihat 18).
7b. Ya, aman: hanya `markup_amount` yang dipotong. Markup komisi tidak dikirim = tidak pernah keluar dari `users.saldo`, tidak dicatat sebagai pendapatan ICS.
8. Ya, `ref_id_custom`; idempoten — ref sama → `Transaksi sudah ada`, tidak potong ulang (dicek per `refid + kodereseller`).
9. Status WL: `GET /reseller/trx/:refid` → `{refid, product, dest, status, sn, message, price, last_update}`. Status Bot Pusat: `GET /bot/trx/:refid` dengan response yang sama; `message` sudah lewat sanitasi supplier.
9b. **Endpoint Bot Pusat (keputusan ICS)**: prefix `/bot/*` dipertahankan sebagai alias terisolasi dari `/reseller/*`. Rute `/bot/*` memakai `botAuth` dan hanya menerima JWT `aud='bot'`; rute `/reseller/*` memakai `resellerAuth` dan menolak `aud='bot'`. API key plain hanya berlaku jalur WL. Kontrak bot produksi: `GET /bot/profile`, `GET /bot/products`, `POST /bot/trx`, `GET /bot/trx/:refid`, `GET /bot/deposit/methods`, `POST /bot/deposit`, `GET /bot/deposit/:ref_id_custom`, `GET /bot/deposits`. Prefix `/reseller/*` tetap kontrak WL/kompatibilitas. Keputusan ini didokumentasikan di `docs/report-bot-pusat-ics.md`.
9c. Deposit BCA otomatis mengkredit **penuh** `rekap.harga` yang cocok dengan nominal mutasi (termasuk kode unik bila termasuk nominal tiket). Jalur bot ditentukan `rekap.order_source='bot'`; webhook mengirim event `deposit.success`/`deposit.failed` ke `BOT_WEBHOOK_URL` dengan refid dan amount penuh. Path callback penerima ditentukan bot lewat `BOT_WEBHOOK_URL`; PRD tidak mengunci path callback itu.
10. Webhook: transaksi bot memakai `X-Signature` (HMAC-SHA256, secret `BOT_WEBHOOK_SECRET`) + `X-Global-Secret`; deposit bot memakai `X-Global-Secret` saja. Pesanan non-bot tetap ke `api_keys.webhook_url` per kodereseller, tidak menimpa. Retry 5x (0/3/6/12/24s), log `reseller_callback_logs`.
11. Rate limit API = HTTP **429**, teks tetap: `'Terlalu banyak request transaksi, silakan coba lagi setelah 1 menit.'` / `'...silakan tunggu 5 detik.'`. Penolakan level supplier **tidak stabil** (sudah dibersihkan `cleanSupplierReason`) — bot jangan deteksi limit dari teks; saran: ICS tambah `error_code` eksplisit.
12. HTTP **402**, `Saldo operasional tidak cukup. Saldo Anda: Rp X, Dibutuhkan: Rp Y`.
13. 30 trx/menit dan 1 katalog/5 detik, per `kodereseller` (memory store, single instance). Berlaku sama pada alias `/bot/*` dan `/reseller/*`.

### Uang
14. Profil/saldo WL: `GET /reseller/profile` → `balance`/`saldo` (= `users.saldo`). Bot Pusat: `GET /bot/profile`, response sama. `order_source` tetap dibawa di rekap deposit untuk routing webhook.
15. Tidak perlu aksi ICS. `markup_amount` tercatat di `rekap.markup_amount` = utang bot ke uplink; dibayar owner dari kas. `locked_profit_balance` + `/reseller/profit/deduct` **deprecated V3**; jangan dipakai.
16. WL memakai `POST /reseller/deposit` + `/reseller/deposit/methods`; Bot Pusat memakai `POST /bot/deposit` + `GET /bot/deposit/methods`; tiket transfer bank dengan **unique code** per deposit; rekening tujuan = **setting global** (`bca_account_no`/`bca_account_name`) yang diatur admin — owner bot = admin, jadi "rekening bank owner" tercapai tanpa field baru.
17. Tidak perlu field penerima; apikey/token sudah mengikat akun penerima.
18. Nominal di atas harga produk diterima tanpa validasi khusus (hanya cek saldo). Catatan: **anti-loss guard** menolak order jika `harga < harga_supplier` (HTTP 400) — bot wajib memakai `harga` ≥ modal supplier; tidak bisa harga di bawah modal.
18b. Refund gagal final = **penuh** `harga + markup_amount`, dua jalur (phase-2 TransactionService + webhook `refundUserBalanceWithProfitReverse`). ✅
18c. Endpoint rekonsiliasi deposit kini tersedia: WL `GET /reseller/deposits`, Bot Pusat `GET /bot/deposits`.

### Identitas
19. Baca saja via `phone` di payload verify; API tulis nomor WA belum ada — lewat dashboard admin.
20. Belum ada; lewat dashboard admin.
21. Katalog WL: `/reseller/products`; Bot Pusat: `/bot/products`. Harga global per katalog (bukan per user). **Keputusan v13**: bot fetch sekali dengan satu token service, cache; bukan `/api/products` (harga retail, bukan `modal_bot`).
22. ICS **tidak punya** struktur downline bertingkat → rantai & markup sumber kebenarannya bot. ✅ sesuai PRD.
23. Ya, apikey dan token SSO menunjuk entitas sama (`users` per `kodereseller`) — satu akun bisa merangkap penyewa + uplink.

### Admin & WL
24. Tidak ada scope API admin; jalur admin = JWT login + `users.is_admin` (cek DB). Belum ada credential admin server-to-server — gap, tunda.
25. Audit log parsial (helper `audit()` di sebagian controller), tidak semua route admin tercatat.
26. Belum ada jalur S2S untuk admin — tunda (operasi manual owner via dashboard).
27. Admin = akses penuh semua akun.
28. WL ICS = SSO + `wl_integration_token` + `markup_amount` (Cross-Profit Lock) + webhook bertanda tangan + deposit API. **Bukan sub-akun** — tidak ada saldo tersisihkan native, tidak ada downline bertingkat. Sub-ledger di sisi bot tetap dibutuhkan.

### Kerja sisi ICS hasil jawaban ini (urutan)
1. Kerja wajib yang selesai: `kodereseller` di payload verify; `order_source` opsional pada order WL `POST /reseller/trx` dan bot `POST /bot/trx` + cabang routing `NotificationService`; isi `ALLOWED_REDIRECT_URIS` produksi.
2. Wajib keamanan: pemisahan kredensial OAuth (`client`/`aud`, dua secret, dua allowlist, `resellerAuth` tolak `aud != 'wl'`); webhook bot dipisah per `order_source` (tujuan webhook bot via env/setting, **bukan hardcode port** — port 3000 lokal sudah dipakai frontend).
3. Opsional: `is_active`/`verif` di `GET /reseller/profile` (WL) dan `GET /bot/profile` (Bot Pusat); endpoint rekonsiliasi kini tersedia sebagai `GET /reseller/deposits` dan `GET /bot/deposits`; `error_code` penolakan supplier.
4. Tunda (YAGNI): webhook kedua per kredensial, admin S2S, API tulis nomor WA.
