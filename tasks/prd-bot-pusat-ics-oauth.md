# PRD: Bot Pusat untuk Pengguna ICS (OAuth)

## 1. Introduction

Bot WA sekarang melayani **kubu penyewa**: satu toko = satu nomor bot + satu nomor admin, transaksi lewat API reseller ICS dengan apikey per sesi.

Perombakan ini menambah **kubu pengguna**: reseller ICS yang bertransaksi langsung ke **bot pusat** (satu nomor milik owner bot), tanpa membuat sesi sendiri dan tanpa apikey. Login hanya lewat **dashboard ICS** (tombol "Mulai gunakan WhatsApp untuk Transaksi"), memakai OAuth. Setelah login, nomor WA-nya terikat ke akun ICS dan ia bisa langsung bertransaksi.

Kubu penyewa tidak diubah dan tetap berjalan berdampingan.

## 2. Goals

- Satu nomor bot pusat melayani banyak pengguna ICS tanpa tabrakan data.
- Tanpa input apikey dan tanpa pairing untuk kubu pengguna; ikatan hanya via OAuth dari dashboard ICS.
- Transaksi kubu pengguna memotong **saldo akun ICS**, harga sama dengan web ICS (tanpa markup dasar).
- Markup downline kubu pengguna masuk **saldo bot**, bisa dicairkan ke rekening atau dipindah ke saldo ICS.
- Nomor yang tidak terdaftar tidak pernah dibalas (diam total).
- Format balasan transaksi identik dengan kubu penyewa yang sudah berlaku.

## 3. Non-Goals

- Tidak ada perubahan pada alur pairing/QR, watchdog, dan 429 kubu penyewa.
- Tidak ada registrasi mandiri dari WhatsApp (tanpa OAuth) dan tidak ada jalur admin manual untuk mendaftarkan nomor kubu pengguna.
- Tidak ada UI baru di sisi bot; semua pendaftaran terjadi di dashboard ICS.
- Tidak ada laporan realtime; laporan hanya dibuat di akhir periode.
- Tidak ada perubahan pada format balasan order yang sudah disepakati.

## 4. Definisi Peran

| Peran | Nomor | Sumber kebenaran |
|---|---|---|
| Owner pusat | `OWNERS` | env |
| Pengguna ICS | nomor WA dari akun ICS, terikat via OAuth | DB global `ics_users` |
| Penyewa (tenant) | admin + nomor bot per sesi | registry sesi |
| Asing | tidak dikenal | — (diam) |

## 5. User Stories

### US-001: Skema DB global pengguna ICS
**Description:** Sebagai developer, saya perlu tempat menyimpan ikatan akun ICS ↔ nomor WA ↔ token agar pengguna dikenali di bot pusat.

**Acceptance Criteria:**
- [ ] DB baru `.data/ics_users.sqlite` dengan tabel `ics_users`
- [ ] Kolom: `ics_user_id` (unik), `nama`, `wa_nohp`, `token_ref`, `aktif`, `created_at`, `updated_at`
- [ ] Tabel `ics_user_nomor` untuk nomor paralel (`ics_user_id`, `nohp`, unik per nomor)
- [ ] Semua nomor disimpan dalam bentuk lokal `0…` (pakai `normalizeNohp`)
- [ ] Migrasi idempoten: membuka DB dua kali tidak menggandakan data
- [ ] Typecheck/lint passes

### US-002: OAuth client di server bot
**Description:** Sebagai pengguna ICS, saya klik tombol di dashboard ICS dan bot langsung mengenali nomor saya, sehingga saya tak perlu pairing atau apikey.

**Acceptance Criteria:**
- [ ] Endpoint `GET /oauth/start` membuat `state` acak dan redirect ke authorize ICS
- [ ] Endpoint `GET /oauth/callback` menukar `code` → token, mengambil `ics_user_id` + nomor WA
- [ ] `state` sekali pakai, kedaluwarsa 10 menit, ditolak bila tidak cocok
- [ ] Bila nomor sudah terikat akun ICS lain: tolak dengan pesan jelas, jangan timpa
- [ ] Sukses: baris `ics_users` dibuat/diperbarui, lalu redirect ke halaman sukses
- [ ] Token disimpan sebagai referensi (`token_ref`), bukan plaintext di log
- [ ] Typecheck/lint passes

### US-003: Router pesan bot pusat
**Description:** Sebagai pengguna ICS, saya chat nomor pusat lalu langsung bisa transaksi; nomor lain tidak mengganggu.

**Acceptance Criteria:**
- [ ] Pesan masuk ke sesi pusat: cek `ics_users` (termasuk nomor paralel)
- [ ] Terdaftar & aktif → jalur transaksi pengguna ICS
- [ ] Nomor admin tenant → balas singkat "Ini bot pusat. Gunakan bot toko Anda." dan, bila bot tokonya terdeteksi, sebutkan nomornya
- [ ] Nomor tak dikenal → **diam total** (tidak dibalas, tidak ditandai dibaca)
- [ ] Owner pusat tetap punya seluruh command owner
- [ ] Typecheck/lint passes

### US-004: Transaksi pengguna ICS
**Description:** Sebagai pengguna ICS, saya transaksi lewat bot pusat dan saldo akun ICS saya terpotong.

**Acceptance Criteria:**
- [ ] Katalog global dipakai apa adanya (termasuk produk CND)
- [ ] Order dikirim ke API transaksi web ICS dengan penanda "via bot" dan identitas `ics_user_id`
- [ ] Tidak ada pemotongan saldo bot untuk transaksi dasar
- [ ] Balasan proses/sukses/gagal identik format kubu penyewa
- [ ] Status akhir diambil dari webhook ICS, dengan poll `GET` per ref sebagai cadangan
- [ ] Gagal dari supplier memakai `cleanSupplierReason` (tanpa label ICS, tanpa info refund internal)
- [ ] Typecheck/lint passes

### US-005: Downline & markup pengguna ICS
**Description:** Sebagai pengguna ICS, saya bisa punya downline; markup mereka masuk saldo bot saya.

**Acceptance Criteria:**
- [ ] Struktur downline memakai skema agen yang ada, dipisah per `ics_user_id` (bukan per sesi)
- [ ] Markup di-snapshot saat order (sama seperti tenant)
- [ ] Komisi masuk saldo bot pengguna ICS, bukan saldo ICS
- [ ] Order downline tetap memotong saldo ICS downline
- [ ] Typecheck/lint passes

### US-006: Saldo bot pengguna ICS
**Description:** Sebagai pengguna ICS, saya bisa mencairkan markup atau memindahkannya jadi modal transaksi.

**Acceptance Criteria:**
- [ ] Saldo bot hanya bertambah dari markup downline (tanpa deposit manual)
- [ ] Ajuan tarik ke rekening tercatat dengan status menunggu; admin pusat konfirmasi transfer manual
- [ ] Pindah saldo bot → saldo ICS mengurangi saldo bot dan memanggil API ICS; bila API gagal, saldo bot dikembalikan
- [ ] Tidak ada tiket/QRIS untuk kubu pengguna
- [ ] Typecheck/lint passes

### US-007: Nomor paralel pengguna ICS
**Description:** Sebagai pengguna ICS, saya bisa menambah nomor WA lain yang tetap terhubung ke akun ICS saya.

**Acceptance Criteria:**
- [ ] `TNO.NOHP.PIN` menambah nomor paralel tanpa batas jumlah
- [ ] `HNO.NOHP.PIN` menghapus nomor paralel
- [ ] Semua nomor paralel mewarisi akun ICS dan saldo yang sama
- [ ] Nomor paralel tidak boleh dipakai dua akun ICS berbeda
- [ ] Typecheck/lint passes

### US-008: Laporan akhir periode
**Description:** Sebagai admin pusat, saya bisa melihat rekap per pengguna ICS di akhir periode.

**Acceptance Criteria:**
- [ ] Command/laporan menghasilkan rekap per `ics_user_id` dan per downline
- [ ] Isi: jumlah transaksi, omzet, modal, markup/komisi, status
- [ ] Dapat difilter rentang tanggal
- [ ] Typecheck/lint passes

## 6. Functional Requirements

- FR-1: DB global `ics_users` + `ics_user_nomor`; semua nomor bentuk `0…`.
- FR-2: OAuth authorization-code flow; server bot sebagai client; `state` sekali pakai.
- FR-3: Callback memetakan `ics_user_id` → nomor WA utama; konflik ditolak, bukan ditimpa.
- FR-4: Router bot pusat: pengguna terdaftar → transaksi; admin tenant → pesan arahan; asing → diam.
- FR-5: Order kubu pengguna memakai API transaksi web ICS dengan field penanda bot.
- FR-6: Katalog global, tanpa filter CND untuk kubu pengguna.
- FR-7: Status akhir: webhook ICS utama, poll per ref cadangan; idempoten terhadap ref yang sama.
- FR-8: Alasan gagal selalu lewat `cleanSupplierReason`; tak ada label supplier di balasan mana pun.
- FR-9: Downline & komisi memakai skema tenant; komisi ke saldo bot.
- FR-10: Saldo bot: hanya dari markup; dipakai untuk tarik rekening atau pindah ke saldo ICS.
- FR-11: Nomor paralel tanpa batas, satu akun ICS, unik global.
- FR-12: Laporan akhir periode per pengguna ICS.

## 7. Design Considerations

- Sesi pusat saat ini adalah sesi bootstrap owner (tanpa `admin_nohp`). Router tidak boleh mengubah arti `isOwnerSession`.
- Handler punya gerbang lama untuk nomor tak dikenal (`UNKNOWN_SENDER_MODE`). Untuk sesi pusat, mode harus dipaksa `ignore` khusus jalur pengguna agar asing tetap diam, tanpa mengubah perilaku sesi tenant.
- Semua modul baru di `src/icsuser/` supaya kubu penyewa tak tersentuh.
- Format order tetap `formatOrderStatus` dan `settledText` yang ada.

## 8. Technical Considerations

- Batas rate ICS: `GET /reseller/products` 30 req/10 dtk, `POST /trx` 2 req/dtk. Untuk jalur web, angka bisa berbeda → konfirmasi ke agent ICS.
- Satu bot pusat melayani banyak pengguna: butuh rate limit per `ics_user_id` (angka menunggu jawaban ICS).
- Token OAuth disimpan agar bot bisa memanggil API atas nama user tanpa interaksi ulang; perlu refresh token.
- Deteksi nomor tenant untuk pesan arahan memakai registry sesi (`admin_nohp`, `pairing_phone`).

## 9. Success Metrics

- Pengguna ICS bisa transaksi < 1 menit setelah klik tombol di dashboard ICS.
- Tidak ada order dobel akibat POST diulang (idempotensi ref).
- Nol balasan terkirim ke nomor asing.
- Nol kebocoran kata "ICS"/nama supplier di balasan ke mitra/pengguna.

## 10. Open Questions

### Untuk owner bot (bisa dijawab sekarang)
1. Kolom penanda bot + identitas user di API web ICS: apakah field-nya sudah ada atau perlu dibuat ICS?
2. Format saldo ICS: satuan rupiah integer?
3. Konfirmasi tarik saldo bot: otomatis atau wajib admin pusat?
4. Nomor paralel pengguna ICS: boleh dipakai untuk login dashboard ICS juga?

### Untuk agent ICS (perantara: owner)
1. OAuth2: alur apa (authorization code + PKCE?), scope, umur access/refresh token?
2. Redirect URI yang diizinkan: apakah boleh `https://<bot>/oauth/callback` per deployment?
3. Setelah callback, data apa yang tersedia (user id, nama, nomor WA utama)? Nama field?
4. API transaksi web: path, method, body lengkap, dan field penanda "via bot" + identitas user?
5. Apakah API transaksi web menerima `ref_id_custom` dan idempoten terhadap ref yang sama?
6. Endpoint status per ref: path + field (`status`, `sn`, `message`)?
7. Webhook/callback ke bot: tersedia? Signature/HMAC? Retry policy?
8. Endpoint katalog global: apakah sama dengan `/reseller/products`, atau ada versi publik?
9. Endpoint saldo user: path + field?
10. API untuk menuliskan nomor WA ke profil ICS (agar dashboard menampilkan "WhatsApp terhubung") dan untuk memutus ikatan?
11. Rate limit API web (order, status, saldo, katalog) per user dan global?
12. Apa pesan dan HTTP code saat saldo user kurang di API web?
13. Apakah ada API untuk memindahkan saldo bot → saldo ICS, atau harus lewat mekanisme deposit ICS?
