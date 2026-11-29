# PRD: Bot Pusat untuk Pengguna ICS (OAuth)

Status: draf v4 — keputusan operator terkunci (§11). Model uang 4 kantong + ledger hold sudah final. Blok yang bergantung API ICS menunggu jawaban agent ICS (§12, 23 poin).

## 1. Introduction

Bot WA sekarang melayani **kubu penyewa**: satu toko = satu sesi (nomor bot + nomor admin), transaksi lewat API reseller ICS dengan apikey per sesi.

Perombakan menambah **kubu pengguna**: reseller ICS yang bertransaksi langsung ke **satu bot pusat** milik owner, tanpa sesi sendiri dan tanpa apikey. Login hanya lewat **dashboard ICS** (tombol "Mulai gunakan WhatsApp untuk Transaksi") memakai OAuth. Setelah login, nomor WA profil ICS-nya terikat ke akun ICS dan ia bisa bertransaksi.

Kubu penyewa tidak diubah; kedua kubu hidup berdampingan.

## 2. Model Uang (inti desain)

Empat kantong uang yang harus dipisah tegas:

| Kantong | Pemilik | Diisi | Dipakai |
|---|---|---|---|
| Saldo ICS | akun ICS uplink | deposit (gateway ICS → webhook bot) | modal setiap order di rantai mana pun |
| Saldo bot | uplink (akun ICS) | deposit + TUKAR komisi | order, tarik rekening, pindah ke saldo ICS |
| Komisi | uplink & downline | markup order downline di bawahnya | **hanya** TUKAR → saldo bot |
| Saldo bot downline | downline (tanpa akun ICS) | deposit ke ICS uplink + TUKAR komisi | order; **tidak bisa** tarik ke rekening |

Aturan tiap kantong:

- **Saldo ICS** hanya dimiliki uplink (akun ICS). Semua order di rantai memotong saldo ICS uplink.
- **Saldo bot**: uplink boleh tarik rekening + pindah ke saldo ICS. Downline hanya boleh dipakai order dan di-TUKAR (komisi → saldo). Downline **tidak** bisa tarik rekening.
- **Komisi**: bukan uang nyata. Hanya bisa jadi saldo via `TUKAR` (sudah ada di kode: `db.addKomisi` + `TUKAR`).
- **Saldo bot downline** = "display" saldo di bot. Angkanya cermin dari saldo ICS uplink yang sudah disisihkan untuknya, bukan kantong terpisah di ICS.

### Alur downline berjenjang (contoh 3 level)

Rantai **U** (uplink, akun ICS) → **D1** → **D2** → **D3**. Modal ICS 5.000, markup tiap level 1.000.

| Langkah | Angka |
|---|---|
| Harga yang dilihat & dibayar D3 | 8.000 (5.000 + 1.000 + 1.000 + 1.000) |
| Bot POST ke ICS memakai token **U** | potong **8.000** dari saldo ICS U |
| Komisi dibagikan | U +1.000, D1 +1.000, D2 +1.000 (kolom `komisi`) |
| D3 (pembeli) | komisi 0, saldo bot -8.000 |
| Mutasi D3 di `REK` | `Beli <KODE> <tujuan> 8.000` — harga final, tanpa rincian modal/markup |
| Order gagal | komisi 3.000 ditarik kembali dari 3 penerima, saldo bot D3 dipulihkan |

### Alur deposit downline

1. D3 deposit 10.000 lewat gateway ICS atas nama **U**.
2. ICS kirim webhook ke bot → **saldo ICS U +10.000**.
3. Bot juga menambah **saldo bot D3 +10.000** sebagai "display" (dana yang sudah disisihkan untuknya).
4. D3 order → saldo bot D3 berkurang, saldo ICS U berkurang pada jumlah yang sama.

Konsekuensi yang harus dijaga:

- Saldo bot downline **tidak boleh** melebihi sisa saldo ICS uplink; kalau uplink memakai saldo ICS untuk dirinya sendiri, display downline harus diturunkan (`saldo bot downline` = klaim, bukan uang bebas).
- Kalau saldo ICS uplink tidak cukup, order **gagal**; saldo bot mitra dipulihkan.
- Order gagal: komisi yang sudah dibagikan ditarik kembali.
- Uplink nonaktif tidak memblokir downline (harga penuh, tetap jalan).

## 3. Goals

- Satu nomor bot pusat melayani banyak akun ICS tanpa tabrakan data.
- Tanpa apikey dan tanpa pairing untuk kubu pengguna; ikatan hanya lewat OAuth dashboard ICS.
- Order kubu pengguna memakai API transaksi **web** ICS (bukan API reseller), dengan penanda bot + identitas uplink.
- Harga kubu pengguna = harga ICS apa adanya; markup hanya berlaku ke downline.
- Nomor tak terdaftar tidak pernah dibalas.
- Format balasan transaksi identik dengan kubu penyewa.

## 4. Non-Goals

- Tidak mengubah pairing/QR, watchdog, backoff 429 kubu penyewa.
- Tidak ada registrasi dari WhatsApp tanpa OAuth; tidak ada jalur admin manual untuk mendaftarkan nomor.
- Tidak ada UI baru di sisi bot.
- Tidak ada laporan realtime.
- Tidak mengubah format balasan order yang sudah berlaku.
- Migrasi tenant → kubu pengguna dibuat PRD terpisah.

## 5. Peran

| Peran | Nomor | Sumber kebenaran |
|---|---|---|
| Owner pusat | `OWNERS` | env |
| Pengguna ICS (uplink) | nomor utama dari profil ICS + nomor paralel | DB global `ics_users` |
| Downline | nomor didaftarkan uplink via `DAFTAR` | DB sesi pusat (`agen`, tanpa akun ICS) |
| Penyewa (tenant) | admin + nomor bot per sesi | registry sesi |
| Asing | tidak dikenal | diam total |

Kode reseller:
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
- [ ] `GET /oauth/start` membuat `state` acak, simpan, redirect ke authorize ICS
- [ ] `GET /oauth/callback` tukar `code` → token, ambil `ics_user_id`, `nama`, `kode_reseller`, nomor utama
- [ ] `state` sekali pakai, kedaluwarsa 10 menit, salah → ditolak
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
- [ ] Nomor asing → **diam total** (tidak dibalas, tidak ditandai dibaca, selamanya)
- [ ] Owner pusat tetap punya semua command owner
- [ ] Typecheck/lint passes

### US-004: Transaksi pengguna ICS & downline
**Description:** Sebagai pengguna ICS, saya transaksi lewat bot pusat dan saldo ICS saya terpotong.

**Acceptance Criteria:**
- [ ] Katalog global apa adanya, produk CND ikut (perlakuan sama seperti produk lain)
- [ ] Order dikirim ke API transaksi **web** ICS dengan penanda "via bot" + identitas uplink
- [ ] Uplink: bayar harga ICS. Downline: bayar harga ICS + markup rantai uplink
- [ ] Saldo ICS dipotong sebesar harga final yang dibayar mitra
- [ ] Markup ditambahkan ke saldo bot tiap uplink di rantai (snapshot saat order)
- [ ] Mutasi mitra hanya menampilkan harga final (tanpa rincian modal/markup)
- [ ] Balasan proses/sukses/gagal identik format kubu penyewa
- [ ] Status akhir: webhook ICS utama, poll `GET` per ref cadangan, idempoten
- [ ] Alasan gagal lewat `cleanSupplierReason` (tanpa label supplier, tanpa info refund internal)
- [ ] Order gagal: markup rantai dikembalikan
- [ ] Typecheck/lint passes

### US-005: Antrean per uplink (FIFO, disamarkan)
**Description:** Sebagai pengguna ICS, order saya tetap masuk walau kuota ICS sedang penuh, dan terasa realtime.

**Acceptance Criteria:**
- [ ] Setiap order uplink masuk antrean FIFO persisten (bertahan setelah restart)
- [ ] Antrean diproses berurutan per uplink; kuota limit dideteksi dari **pesan penolakan ICS yang menyebut limit**
- [ ] Saat order kena limit: order berikutnya ditahan di antrean, bukan dibalas error
- [ ] User menerima balasan `… akan diproses @HH:MM …` saat masuk antrean (sama seperti sukses masuk)
- [ ] **Ledger hold**: saat masuk antrean, saldo bot mitra di-hold (bukan dipotong final) di tabel `saldo_hold`; saldo ICS belum disentuh
- [ ] Saat POST ke ICS berhasil: hold direalisasikan (saldo bot mitra dipotong, komisi dibagikan, saldo ICS terpotong oleh ICS)
- [ ] Saat order gagal: hold dilepas (saldo bot mitra pulih), komisi tidak pernah dibagikan
- [ ] Hold kedaluwarsa (mis. antrean macet > 1 jam) → dilepas + order ditandai gagal
- [ ] Saldo yang bisa dibelanjakan = `saldo - hold aktif`
- [ ] Posisi antrean tidak ditampilkan ke user (disamarkan); hanya log internal
- [ ] Worker antrean macet: notifikasi owner pusat **dan** restart worker otomatis
- [ ] Typecheck/lint passes

### US-006: Downline & markup berjenjang
**Description:** Sebagai pengguna ICS, saya bisa punya downline dan dapat markup dari transaksi mereka.

**Acceptance Criteria:**
- [ ] `DAFTAR` mendaftarkan downline tanpa akun ICS (nomor WA saja, skema `agen` di DB sesi pusat)
- [ ] Downline punya kolom `saldo` dan `komisi` (skema `agen` sudah mendukung, tidak perlu tabel baru)
- [ ] `MP`, `NA`, `AKTIF`, `HAPUS`, `GPN`, `LDL` bekerja seperti tenant
- [ ] Markup berjenjang dihitung dari rantai senior, di-snapshot saat order
- [ ] Setiap uplink **dan** downline di rantai menerima **komisi** (kolom `komisi`), bukan langsung saldo
- [ ] Komisi hanya bisa jadi saldo lewat `TUKAR` (perilaku `TUKAR` yang sudah ada)
- [ ] Downline tidak bisa tarik rekening atau pindah ke saldo ICS
- [ ] Downline tidak melihat rincian markup di `CH`, `SAL`, `REK`, `LAP`
- [ ] Typecheck/lint passes

### US-007: Saldo bot & pencairan
**Description:** Sebagai pengguna ICS, saya bisa mencairkan markup atau memindahkannya jadi modal.

**Acceptance Criteria:**
- [ ] Saldo bot uplink bertambah dari deposit + `TUKAR` komisi
- [ ] Saldo bot downline bertambah dari deposit (webhook ICS atas nama uplink) + `TUKAR` komisi
- [ ] Display saldo downline tidak boleh melebihi sisa saldo ICS uplink; kelebihan diturunkan saat uplink memakai saldonya
- [ ] Ajuan tarik rekening: **uplink saja**, isi rekening saat mengajukan, status menunggu, admin pusat konfirmasi manual; minimum + biaya dari setting owner
- [ ] Pindah saldo bot → saldo ICS: **uplink saja**, memakai API transfer ICS; gagal API = saldo bot dikembalikan
- [ ] PIN wajib untuk tarik + pindah + tambah/hapus nomor paralel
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

### US-009: Deposit downline via gateway ICS
**Description:** Sebagai downline, deposit saya menambah saldo ICS uplink dan tampil sebagai saldo saya di bot.

**Acceptance Criteria:**
- [ ] Deposit selalu atas nama **uplink** (downline tak punya akun ICS)
- [ ] Webhook gateway ICS menambah saldo ICS uplink
- [ ] Bot sekaligus menambah **saldo bot downline** sebagai display dana tersisihkan
- [ ] Kedua penambahan terjadi dalam satu transaksi DB (atomik)
- [ ] Webhook idempoten terhadap id pembayaran yang sama
- [ ] Notifikasi deposit dikirim ke downline dan uplink
- [ ] Typecheck/lint passes

### US-010: Laporan akhir periode
**Description:** Sebagai owner pusat, saya dapat rekap pengguna ICS di akhir periode lewat chat.

**Acceptance Criteria:**
- [ ] Rekap per akun ICS + per downline: jumlah transaksi, omzet, modal, markup, status
- [ ] Dapat difilter rentang tanggal
- [ ] Dikirim ke chat owner pusat saja
- [ ] Manual: perintah `LAPICS[HARI|BULAN|YYYY-MM-DD|DD-MM-YYYY]`
- [ ] Otomatis: dikirim ke chat owner tiap tanggal 1 (bulan sebelumnya)
- [ ] Typecheck/lint passes

### US-011: Pengaturan tarik saldo oleh owner
**Description:** Sebagai owner pusat, saya bisa mengatur minimum dan biaya penarikan saldo bot.

**Acceptance Criteria:**
- [ ] Setting `wd_min` dan `wd_fee` per deployment, diubah lewat perintah owner
- [ ] Penarikan di bawah minimum ditolak dengan pesan nominal minimum
- [ ] Biaya dipotong dari nominal; jumlah bersih tampil di ajuan tarik
- [ ] Perubahan setting tidak memengaruhi ajuan yang sudah dibuat
- [ ] Typecheck/lint passes

## 7. Functional Requirements

- FR-1: DB global `ics_users` + `ics_user_nomor`; semua nomor bentuk `0…`.
- FR-2: OAuth authorization-code; server bot client; `state` sekali pakai; PIN diisi saat OAuth.
- FR-3: Callback memetakan akun ICS → nomor utama; konflik ditolak.
- FR-4: Router pusat: uplink/downline → transaksi; admin tenant → arahan; asing → diam.
- FR-5: Order memakai API transaksi web ICS dengan field penanda bot + identitas uplink.
- FR-6: Katalog global; CND ikut, tanpa perlakuan khusus.
- FR-7: Status: webhook utama + poll cadangan; idempoten per ref.
- FR-8: Alasan gagal selalu `cleanSupplierReason`.
- FR-9: Harga uplink = harga ICS; harga downline = harga ICS + markup rantai.
- FR-10: Saldo ICS dipotong sebesar harga final; komisi ke kolom `komisi` tiap uplink/downline rantai; mutasi mitra = harga final saja.
- FR-11: Antrean FIFO persisten per uplink; deteksi limit dari pesan ICS; hold saldo saat masuk antrean; disamarkan sebagai "diproses".
- FR-12: Saldo bot: deposit + TUKAR komisi; uplink bisa tarik rekening / pindah ke saldo ICS; downline hanya order + TUKAR.
- FR-13: Nomor paralel tanpa batas; satu akun ICS per nomor.
- FR-14: Deposit downline via webhook gateway ICS → saldo ICS uplink + saldo bot downline (atomik).
- FR-15: PIN wajib untuk keuangan + nomor.
- FR-16: Laporan akhir periode per akun ICS, manual (`LAPICS`) + otomatis tanggal 1, ke chat owner.
- FR-17: Minimum & biaya tarik saldo bot diatur owner (setting per deployment).
- FR-18: Worker antrean macet → notifikasi owner + restart otomatis.
- FR-19: Uplink nonaktif tidak memblokir downline; downline tetap bayar harga penuh.
- FR-20: Ledger hold `saldo_hold`: saldo dapat dibelanjakan = `saldo - hold aktif`; hold dilepas saat gagal/kedaluwarsa.
- FR-21: Display saldo downline tidak boleh melebihi sisa saldo ICS uplink.

## 8. Design Considerations

- Sesi pusat = sesi bootstrap owner (tanpa `admin_nohp`). Router tidak boleh mengubah arti `isOwnerSession`.
- Handler punya gerbang `UNKNOWN_SENDER_MODE`; untuk sesi pusat dipaksa `ignore` pada jalur kubu pengguna agar asing diam, tanpa mengubah perilaku tenant.
- Modul baru di `src/icsuser/`; kubu penyewa tak disentuh.
- Format order tetap `formatOrderStatus` dan `settledText`.
- Downline memakai skema `agen` yang ada di DB sesi pusat; uplink ICS disimpan di DB global dan direferensikan sebagai root rantai markup.

## 9. Technical Considerations

- Batas rate API web ICS belum diketahui → pertanyaan ke agent ICS.
- Antrean persisten: tabel `order_queue` di DB sesi pusat, worker tunggal, `SELECT ... WHERE status='queued' ORDER BY id` per uplink.
- Mutasi downline tidak boleh memperlihatkan `markup_admin`/`markup_total`; hanya `harga_efektif`.
- Token OAuth perlu refresh token agar bot bisa bertindak atas nama uplink tanpa interaksi ulang.
- Deteksi nomor tenant memakai registry (`admin_nohp`, `pairing_phone`).
- Setting `wd_min` / `wd_fee` disimpan di DB sesi pusat; perintah owner untuk mengubahnya.
- Worker antrean dipantau heartbeat; macet → log + notif owner + restart worker (bukan restart proses bot).
- Tabel `saldo_hold`: `agen_id`, `id_trx`, `nominal`, `created_at`, `status` (`held|settled|released`). Sumber kebenaran saldo yang boleh dibelanjakan.
- Skema `agen` sudah punya `saldo` + `komisi` + `addKomisi` + `TUKAR`; kubu pengguna memakai ulang, tanpa tabel saldo baru.
- Prasyarat keras: API order ICS harus menerima **jumlah tagihan total** (harga final), bukan harga dasar. Kalau tidak, selisih markup tertinggal di saldo ICS → uang dobel.

## 10. Success Metrics

- Pengguna ICS bisa transaksi < 1 menit setelah klik tombol di dashboard ICS.
- Nol order dobel akibat POST diulang.
- Nol balasan ke nomor asing.
- Nol kebocoran kata "ICS"/nama supplier dan nol kebocoran markup ke downline.
- Antrean tidak membuat user melihat error limit.

## 11. Keputusan Operator (dikunci)

1. **Mutasi downline**: `Beli <KODE> <tujuan>` + nominal final. Tanpa rincian modal/markup.
2. **Pindah saldo bot → ICS**: tanpa minimum, tanpa biaya.
3. **Tarik ke rekening**: minimum + biaya **dapat diatur owner** (setting per deployment), proses manual admin pusat; SLA mengikuti setting. **Hanya uplink.**
4. **Uplink nonaktif**: downline tetap bisa transaksi harga penuh (sama seperti tenant).
5. **Laporan**: manual (`LAPICS[rentang]`) **dan** otomatis tiap tanggal 1 ke chat owner.
6. **Worker antrean macet**: notifikasi ke owner pusat + restart worker otomatis.
7. **Downline punya `saldo` + `komisi`**: komisi hanya bisa jadi saldo via `TUKAR`; tidak bisa tarik rekening karena komisi bukan markup nyata. Saldo downline wajib ada karena downline juga deposit; deposit masuk ke saldo ICS uplink **dan** tampil sebagai saldo downline di bot.
8. **API ICS wajib memotong total harga** (harga final termasuk markup), bukan harga dasar.
9. **Ledger hold** dipakai untuk memisahkan "dipesan" dari "terpotong".

## 12. Pertanyaan untuk agent ICS (perantara: owner)

### OAuth
1. Alur OAuth2: authorization code (+PKCE?), scope, umur access & refresh token?
2. Redirect URI yang diizinkan: boleh `https://<bot>/oauth/callback` per deployment?
3. Data yang tersedia setelah callback: `ics_user_id`, nama, nomor WA utama, `kode_reseller`? Nama field?
4. Endpoint refresh token?

### API transaksi web
5. Path, method, body lengkap endpoint transaksi yang dipakai checkout web?
6. Field penanda "via bot" + identitas uplink: nama field, tipe, wajib/tidak? Sudah ada atau perlu dibuat?
7. **Apakah endpoint transaksi menerima jumlah tagihan (amount/price) dari pemanggil?** Wajib untuk memotong total harga final, bukan harga dasar. Kalau ada: nama field, boleh lebih besar dari harga produk?
8. Menerima `ref_id_custom`? Idempoten terhadap ref sama?
9. Endpoint status per ref: path + field (`status`, `sn`, `message`)?
10. Webhook/callback: tersedia? signature/HMAC? retry policy?
11. **Pesan + HTTP code persis saat kena limit** (bot mendeteksi limit dari pesan ini — wajib stabil).
12. Pesan + HTTP code saat saldo tidak cukup.
13. Batas rate per uplink: berapa order/menit, dan berapa request status/katalog/menit?

### Uang
14. Endpoint saldo uplink: path + field?
15. API transfer saldo bot → saldo ICS (termasuk kredit saldo dari deposit downline): ada? path, body, idempoten?
16. Webhook pembayaran gateway ICS (deposit downline): payload, signature, id unik pembayaran?
17. Deposit atas nama uplink: field yang menandai akun penerima?
18. Apakah sistem ICS saat ini punya konsep "saldo tersisihkan per downline"? Kalau tidak, bot yang mengelola display-nya — perlu konfirmasi ICS tak akan menagih dua kali.
19. Bagaimana ICS menangani order yang harganya di atas harga produk (markup)? Ditolak, diterima, atau ada validasi?

### Identitas
20. API menuliskan nomor WA ke profil ICS (dashboard menampilkan "WhatsApp terhubung")?
21. API memutus ikatan nomor (dipanggil saat HNO nomor utama / akun nonaktif)?
22. Katalog: endpoint yang sama `/reseller/products` atau versi publik? Harga per user atau global?
23. Apakah ICS sudah punya struktur downline/reseller bertingkat, atau bot yang sepenuhnya memegang rantai? (Menentukan siapa sumber kebenaran rantai markup.)
