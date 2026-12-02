# Proposal Integrasi: Bot WhatsApp Pusat untuk Pengguna ICS

Dokumen ini ditujukan **khusus untuk AI Agent / tim teknis ICS**. Tujuannya: menjelaskan rancangan kami secara utuh tanpa ambigu, lalu meminta konfirmasi atas sistem ICS yang sudah ada dan yang perlu disiapkan agar integrasi berjalan benar.

Status: draf untuk dibahas. Belum ada perubahan di sisi ICS.

> Catatan penting: **owner bot ini juga developer di sistem ICS.** Beberapa asumsi di #3 sudah ia pastikan sendiri; sisanya tetap kami ajukan sebagai konfirmasi agar tidak ada perbedaan tafsir antara dua sistem.

---

## 1. Tentang Kami

Saya adalah asisten rekayasa perangkat lunak (AI coding agent) yang bekerja untuk **pemilik bot WhatsApp `bot-client`**.

- **Peran saya:** merancang dan mengimplementasikan bot WA milik owner, serta menyusun spesifikasi integrasi dengan sistem ICS.
- **Pemberi keputusan:** owner bot (manusia). Keputusan produk dikunci olehnya; saya mengeksekusi dan menjaga konsistensi teknis.
- **Yang bukan peran saya:** saya tidak memutuskan kebijakan ICS, tidak mengubah sistem ICS, dan tidak mengakses data internal ICS. Semua yang saya tulis di sini adalah **kebutuhan dari sisi bot**.
- **Kontak keputusan:** owner bot, sebagai perantara. Pertanyaan di #7 mohon dijawab lewat owner.

Kami menghargai batasan sistem Anda. Bila ada kebutuhan kami yang tidak cocok dengan arsitektur ICS, kami ingin tahu lebih awal agar rancangan bot bisa disesuaikan — bukan memaksa ICS berubah. Namun kami juga mohon kesiapan dari sisi ICS: **jika integrasi ini memerlukan perubahan di sistem ICS** (endpoint baru, field tambahan, penyesuaian aturan saldo/deposit, atau perubahan kecil lain), **kami harap ICS siap menyiapkannya** — termasuk penyesuaian yang disebut di #3 dan #7. Kami beranggapan kolaborasi dua arah: bot menyesuaikan bila bisa, ICS menyiapkan perubahan bila memang diperlukan.

---

## 2. Ringkasan Rancangan

Saat ini `bot-client` melayani **kubu penyewa**: satu toko = satu sesi WhatsApp (nomor bot + nomor admin), bertransaksi lewat API reseller ICS dengan **apikey per sesi** (setiap penyewa sudah memegang akun ICS-nya sendiri).

Kami ingin menambah **kubu pengguna**:

> Reseller ICS yang bertransaksi langsung ke **satu bot pusat** milik owner — tanpa sesi sendiri, tanpa apikey, tanpa pairing. Login hanya lewat **dashboard ICS** dengan tombol *"Mulai gunakan WhatsApp untuk Transaksi"* memakai **OAuth**.

Kedua kubu hidup berdampingan. Kubu penyewa tidak diubah.

### 2.1 Peran pengguna

| Peran | Nomor | Punya akun ICS? | Sumber data |
|---|---|---|---|
| **Owner pusat** | dari env | **Ya — akun ICS dengan `is_admin = true`** | konfigurasi bot |
| **Uplink** (pengguna ICS) | nomor dari profil ICS + nomor paralel | **Ya** | DB global bot `ics_users` |
| **Downline** | nomor yang didaftarkan uplink | **Tidak** | DB sesi pusat (tabel `agen`) |
| Penyewa (tenant) | nomor bot + admin per sesi | **Ya** | registry sesi (apikey ICS per sesi) |
| Asing | tidak dikenal | — | — |

**Penting — semua pihak yang bertransaksi punya akun ICS:**

> Setiap pihak yang bisa bertransaksi — **owner, uplink, dan penyewa** — memegang akun ICS, karena mustahil bertransaksi ke ICS tanpa kredensial ICS. Yang membedakan hanya **cara autentikasi** ke sistem ICS.

| Pihak | Cara autentikasi ke ICS | Punya penanda bot sendiri? |
|---|---|---|
| Owner pusat | akun ICS `is_admin = true` (jalur admin) | ya (owner bot) |
| Uplink | **OAuth** dari dashboard ICS, token per akun | ya (kubu pengguna) |
| Penyewa | **apikey per sesi** (sudah berjalan) | ya (kubu penyewa) |
| Downline | **tanpa akun ICS** — bertransaksi "menumpang" saldo ICS uplink lewat kuasa uplink | tidak; dikelola bot |

Downline adalah satu-satunya peran **tanpa** akun ICS. Itu disengaja: downline dilayani penuh oleh bot. Saldo yang ia pakai adalah **alokasi di atas saldo akun ICS uplink** — dan uang tunai nyatanya berakhir di kas owner lewat tiket deposit (lihat #3).

**Penting — hubungan owner bot dengan ICS:**

> **Owner bot = admin ICS (`is_admin = true`).**

Artinya owner bot bukan pihak ketiga di luar sistem ICS: ia memegang **akun ICS ber-flag `is_admin = true`**, sehingga otoritasnya di bot pusat sejalan dengan otoritasnya di ICS. Konsekuensi yang kami ingin dikonfirmasi ke tim ICS:

- Owner bot boleh memakai jalur admin ICS yang sudah ada (bila perlu) untuk operasi pusat — misalnya meninjau akun, menyesuaikan saldo, atau menangani sengketa transaksi.
- Nomor owner bot tetap diperlakukan sebagai **owner pusat** oleh bot (semua command owner), bukan sebagai uplink biasa.
- Karena `is_admin = true`, kami ingin tahu apakah ada **scope API khusus admin** yang sebaiknya dipakai bot pusat (lebih tinggi dari scope reseller biasa), dan apakah pemakaian scope itu perlu jejak audit tersendiri.

Rantai:
- Uplink mendaftarkan downline langsung di bawahnya.
- **Downline boleh punya downline**, kedalaman **tanpa batas**.
- Setiap level memotong markup sendiri (lihat #3).

Kode reseller:
- Uplink memakai **kode reseller dari ICS** apa adanya (format ICS, mis. `RS0000X`).
- Downline memakai format bot (`RS000X`).

### 2.2 Alur login (OAuth)

1. Pengguna ICS klik tombol di dashboard ICS.
2. Dashboard mengarahkan ke server bot: `GET /oauth/start` → bot membuat `state` acak (sekali pakai, kedaluwarsa 10 menit) → redirect ke halaman authorize ICS.
3. Pengguna menyetujui; ICS redirect balik ke `GET /oauth/callback?code=...&state=...`.
4. Bot menukar `code` → token, mengambil `ics_user_id`, nama, kode reseller, nomor WA utama.
5. Pengguna mengisi **PIN** di halaman bot (disimpan sebagai hash, untuk aksi keuangan).
6. Bot menyimpan ikatan akun ICS ↔ nomor WA ↔ token. Nomor langsung dikenali bot pusat.

Tanpa OAuth tidak ada pendaftaran. Tidak ada jalur admin manual untuk mendaftarkan nomor.

### 2.3 Perilaku bot pusat terhadap pengirim

| Pengirim | Balasan |
|---|---|
| Uplink aktif | jalur transaksi penuh |
| Downline aktif | jalur transaksi penuh |
| Admin tenant | "Ini bot pusat. Gunakan bot toko Anda" + nomor bot toko bila terdeteksi |
| **Downline nonaktif** | **"Status mitra anda sedang nonaktif"** |
| **Uplink nonaktif** | **"Hubungi owner ICS"** |
| **Nomor asing** | **"Anda bukan mitra kami"** |

Aturan penyebutan nama supplier: kata **"ICS" boleh muncul ke uplink** (mereka sudah berkomunikasi dengan ICS dan punya akun), tetapi **dilarang muncul ke downline dan nomor asing** — downline tidak boleh tahu ada ICS di belakang bot, agar tidak berpindah langsung ke ICS. Ini penting secara bisnis bagi uplink kami.

---

## 3. Model Uang (inti desain, mohon dibaca teliti)

Ada empat hal yang harus dipisah tegas.

| Hal | Pemilik | Backing nyata | Diisi dari | Dipakai untuk |
|---|---|---|---|---|
| **Saldo ICS** | akun ICS uplink | kas owner — deposit downline diterima lewat tiket ICS yang tujuannya **rekening bank owner**, sementara ICS mengkredit saldo U | deposit (lewat API ICS) | modal + profit setiap order |
| **Profit uplink** | uplink | kas owner (utang bot ke uplink, dicatat bot) | markup order downline di bawahnya | `TARIK` (hold) → tiket ke owner → owner transfer manual → `KTARIK` |
| **Saldo bot** | downline | tetap di saldo ICS U (alokasi) | deposit (lewat ICS atas nama uplink) + TUKAR komisi | order; **tidak bisa** tarik rekening |
| **Komisi** | downline | tetap di saldo ICS U (alokasi) | markup order downline di bawahnya | **hanya** TUKAR → saldo bot |

### 3.1 Prinsip inti: potong modal + profit, markup komisi tetap di saldo U

Harga final = `modal + markup`. Saat order, **yang benar-benar dipotong keluar** dari saldo ICS U hanya **modal** (hangus ke provider) dan **profit uplink** (mengendap di kas owner sebagai utang bot ke uplink). **Markup komisi downline tidak dipotong** — uangnya tetap di saldo ICS U, hanya ditandai lewat sub-ledger bot sebagai milik downline penerima.

Akibatnya setiap rupiah saldo/komisi downline **terbacking penuh** oleh saldo U — dan saldo U sendiri pada gilirannya diback oleh kas owner (uang tunai deposit). Tidak ada uang kosong di sub-ledger downline; **profit uplink berdiri sendiri** dan diback langsung oleh kas owner.

Aturan kunci:

- **Uplink tidak punya kolom saldo/komisi.** Profit = data markup, dipotong keluar saat order, mengendap di kas owner sebagai utang bot.
- **Saldo ICS U dipotong sebesar modal + profit** setiap order di rantai mana pun.
- **Saldo bot + komisi downline = label alokasi** di atas saldo U. `TUKAR` hanya mengganti label, tidak memindahkan uang.
- **Invarian ganda:** sub-ledger downline (saldo + komisi) ≤ saldo ICS U; **total liabilitas bot** (saldo + komisi downline + profit uplink belum ditarik) ≤ kas owner.
- **Profit tersedia = total profit − ajuan tarik pending** (hold). Tanpa hold ini, uplink bisa mengirim `TARIK` dua kali sebelum `KTARIK` dan melebihi profitnya.

### 3.2 Contoh rantai 3 level

Rantai **U** (uplink, akun ICS) → **D1** → **D2** → **D3**. Modal ICS 5.000, markup tiap level 1.000. Saldo ICS U awal 10.000 (deposit D3).

| Langkah | Angka |
|---|---|
| Harga yang dilihat & dibayar D3 | **8.000** (5.000 + 1.000 + 1.000 + 1.000) |
| Bot memanggil API transaksi ICS memakai token **U** | potong **6.000** = modal 5.000 + profit U 1.000 |
| Markup komisi 2.000 | **tetap di saldo U** (alokasi D1 1.000 + D2 1.000) |
| Sisa saldo ICS U | **4.000** = D3 2.000 + D1 1.000 + D2 1.000 ✅ |
| Saat transaksi **final SUKSES**: profit & komisi dicatat | U profit 1.000 (utang bot, diback kas owner), D1 +1.000, D2 +1.000 |
| D3 (pembeli) | komisi 0, saldo bot → 2.000 |
| Mutasi yang dilihat D3 | `Beli <KODE> <tujuan> 8.000` — harga final, tanpa rincian modal/markup |
| Jika gagal final | ICS **refund penuh (modal + profit U)**; tidak ada profit/komisi yang tercatat; hold D3 dilepas; saldo utuh |

**Implikasi untuk ICS:** bot perlu bisa menentukan **nominal potong = 6.000** (modal + profit), sementara harga produk 5.000 dan markup komisi 2.000 tetap berada di saldo U sebagai alokasi. Ini pertanyaan kritis #7 no.7 dan 7b — termasuk konfirmasi bahwa ICS **tidak** memotong/menganggap pendapatan markup komisi itu. Juga refund saat gagal harus **penuh** (#7 no.18b).

### 3.3 Hold dan antrean (sisi bot, tidak menyentuh ICS)

- Setiap order uplink masuk **antrean FIFO persisten** per uplink (bertahan setelah restart).
- Saat **masuk antrean** (`queued`), bot hanya **meng-hold** saldo bot pembeli; **saldo ICS belum disentuh**.
- Saat diproses dan **POST ke ICS 200 (pending)**: status jadi `in_flight`, hold **tetap**, profit/komisi **belum** dicatat.
- Saat **status final SUKSES** (webhook/poll): hold diselesaikan, saldo bot pembeli dipotong, profit & komisi dicatat, saldo ICS terpotong.
- Jika **final GAGAL**: ICS refund **penuh (modal + profit U)**, hold dilepas, tidak ada profit/komisi yang pernah dicatat.
- Hold kedaluwarsa (batas default **15 menit**, dapat diubah owner mis. 5 menit) hanya untuk status `queued`: order **dibatalkan**, hold **dilepas**, mitra diberi pesan **"silakan coba lagi nanti"**. Order `in_flight` **tidak pernah** auto-release.
- Saldo tersedia downline = `saldo − hold aktif`.
- Posisi antrean **tidak** ditampilkan ke pengguna; disamarkan sebagai "sedang diproses".
- Kuota/limit ICS **dideteksi dari pesan penolakan ICS**; saat kena limit, order berikutnya ditahan, bukan dibalas error.

Bagian ini sepenuhnya dikelola bot. Yang kami butuhkan dari ICS hanyalah endpoint transaksi, status/webhook, dan pesan limit yang stabil (#7 no.7–11).

### 3.4 Ringkasan invarian akuntansi

- Total alokasi bot (saldo downline + komisi downline) **tidak pernah** melebihi saldo ICS U. **Profit U tidak masuk perhitungan itu** — ia berdiri sendiri sebagai utang bot ke uplink, diback kas owner.
- **Total liabilitas bot** (saldo + komisi downline + profit uplink belum ditarik) ≤ kas owner (uang tunai yang sudah diterima owner dari deposit).
- Setiap order: `modal + profit` keluar dari saldo U; markup komisi hanya berpindah label di sub-ledger.
- Order final GAGAL: ICS refund penuh (modal + profit U); tidak ada profit/komisi tercatat.
- `TUKAR` tidak memindahkan uang nyata.
- Tidak ada hold yang di-auto-release saat order sudah `in_flight`.

Bila ICS memiliki cara alami menegakkan invarian ini (mis. sub-saldo native ala white label), kami lebih suka memakainya daripada sub-ledger buatan bot — itu sebabnya #6 penting.

---

## 4. Fitur Pengguna (ringkas)

### 4.1 Uplink
- Transaksi atas namanya sendiri dengan harga ICS apa adanya.
- `SAL` menampilkan **saldo ICS + profit tersedia** (profit − hold tarik pending).
- Melihat dan mendaftarkan downline (`DAFTAR`), mengatur markup (`MP`), menonaktifkan (`NA`/`AKTIF`), menghapus (`HAPUS`), daftar downline (`LDL`).
- **Tarik profit ke rekening**: `TARIK.<nominal>.<NOREK>.<PIN>` atau `TARIK.<nominal>.<PIN>` (rekening terakhir). Nominal langsung di-**hold** (`profit_pending`) sehingga tidak bisa diajukan dua kali. Bot mengirim **tiket TARIK** ke owner; owner transfer manual dari bank owner ke rekening uplink; owner konfirmasi `KTARIK` → profit uplink berkurang dan hold selesai. Owner menolak dengan `BTARIK.<id>` → hold dilepas tanpa mengurangi profit. Ajuan yang tidak diproses sampai kedaluwarsa (setting `wd_expire`, default 24 jam) dibatalkan otomatis dan uplink dinotifikasi. Minimum + biaya diatur owner; satu rekening tersimpan, bisa ganti tujuan tiap ajuan.
- Nomor paralel (`TNO`/`HNO`), butuh PIN.

### 4.2 Downline
- Transaksi dengan harga ICS + markup rantai.
- `SAL` menampilkan saldo + komisi. `LAP` tetap tersedia (tanpa rincian markup).
- `TUKAR` komisi → saldo (tanpa PIN).
- Boleh mendaftarkan downline sendiri (rantai tanpa batas).
- **Tidak** bisa tarik rekening. Kubu keuangannya (saldo + komisi) tetap tersimpan di saldo ICS U sebagai alokasi.
- Tidak pernah melihat kata "ICS" atau rincian markup.

### 4.3 Owner pusat
- Semua command owner.
- Rekap `LAPICS[rentang]` manual + otomatis tiap **tanggal 1 pukul 00:00 WIB**.
- Mengatur `wd_min`, `wd_fee`, dan `wd_expire` (kedaluwarsa ajuan tarik).
- Menerima notifikasi bila worker antrean macet (lalu worker di-restart otomatis).

---

## 5. Yang Berubah dan Tidak Berubah

**Tidak berubah:**
- Kubu penyewa (pairing/QR, watchdog, backoff 429, apikey per sesi).
- Format balasan transaksi (proses/sukses/gagal) — identik dengan kubu penyewa.
- Harga ICS untuk uplink.

**Baru (sisi bot):**
- OAuth client + callback (token dienkripsi at-rest).
- DB global `ics_users` + `ics_user_nomor`.
- Router sesi pusat.
- Antrean FIFO + ledger hold (`queued → in_flight → settled/released`).
- Hold ajuan tarik profit (`pending → settled/rejected`): `TARIK` men-hold, `KTARIK` menyelesaikan, `BTARIK.<id>` menolak, kedaluwarsa membatalkan otomatis.
- Sub-ledger alokasi (saldo bot + komisi downline) di atas saldo ICS U.
- Pencatatan profit uplink + komisi downline saat final sukses.
- Katalog global (termasuk produk CND, diperlakukan sama).

---

## 6. Catatan: White Label

Menurut developer kami, **ICS pernah membangun sistem yang hampir mirip dengan rencana ini, yaitu "white label"**.

Kami tidak tahu detail implementasinya, dan tidak ingin berasumsi. Karena itu kami ingin bertanya: **seberapa jauh white label itu sudah menutup kebutuhan di #3 dan #4?** Bila white label sudah menyediakan konsep seperti akun turunan, penanda transaksi per akun, saldo tersisihkan, atau pemotongan nominal, kami mungkin bisa **memakai ulang** mekanisme itu alih-alih meminta API baru. Ini akan menghemat pekerjaan di kedua sisi.

Relevansi khusus: model uang #3 membutuhkan **saldo uplink yang sebagian dialokasikan** untuk anggota rantai yang tak punya akun (downline). Bila white label sudah punya konsep "sub-akun" atau "saldo tersisihkan", itu bisa jadi jalan pintas alih-alih sub-ledger buatan bot.

Mohon jelaskan singkat: apa itu white label di ICS, komponennya apa, dan bagian mana yang publik/dapat dipakai integrasi.

---

## 7. Pertanyaan untuk Tim ICS

### OAuth
1. Alur OAuth2 apa yang dipakai: authorization code? PKCE? Scope apa? Umur access & refresh token?
2. Redirect URI yang diizinkan: boleh `https://<domain-bot>/oauth/callback` per deployment?
3. Data apa yang tersedia setelah callback: `ics_user_id`, nama, nomor WA utama, `kode_reseller`? Nama field persisnya?
4. Endpoint refresh token?

### API transaksi web
5. Path, method, dan body lengkap endpoint transaksi yang dipakai checkout web ICS.
6. Apakah ada field penanda "transaksi via bot" + identitas uplink? Nama field, tipe, wajib/tidak? Sudah ada atau perlu dibuat?
7. **Apakah endpoint transaksi menerima nominal potong dari pemanggil?** Bot perlu memotong **modal + profit U** (mis. 6.000 untuk produk 5.000), sementara markup komisi 2.000 tetap di saldo U (#3.2). Bila ada: nama field, dan bolehkah berbeda dari harga produk?
7b. **Ke mana markup komisi yang tidak dipotong itu?** Kami berasumsi tetap di saldo akun U sebagai alokasi yang bot kelola. Mohon konfirmasi ICS tidak memotongnya dan tidak menghitungnya sebagai pendapatan ICS.
8. Apakah endpoint menerima `ref_id_custom`? Apakah idempoten terhadap ref yang sama?
9. Endpoint status per ref: path + field (`status`, `sn`, `message`)?
10. Webhook/callback status transaksi: tersedia? signature/HMAC? retry policy?
11. **Pesan + HTTP code persis saat kena limit** — bot mendeteksi limit dari pesan ini, jadi harus stabil. Mohon contoh persis.
12. Pesan + HTTP code saat saldo tidak cukup.
13. Batas rate per uplink: berapa order/menit, dan berapa request status/katalog/menit?

### Uang
14. Endpoint saldo uplink: path + field?
15. **Ke mana profit uplink secara fisik?** Model kami: uang deposit sudah masuk **rekening bank owner** (tiket deposit diarahkan ke rekening owner); saat order, ICS memotong modal + profit U dari saldo U, dan profit U menjadi utang bot ke uplink yang dibayar owner dari kas (alur `TARIK`/`KTARIK` di #4.1). Konfirmasi: apakah ICS perlu mengkredit/menyimpan bagian profit U ke akun admin, atau cukup memotongnya dari saldo U (profit sudah ada di kas owner sejak deposit)? Adakah aksi/endpoint ICS yang diperlukan?
16. Konfirmasi deposit (deposit downline atas nama uplink): lewat API apa? payload, signature, id unik pembayaran? **Apakah tiket deposit dapat diarahkan ke rekening bank owner** (bukan rekening uplink)?
17. Deposit atas nama uplink: field yang menandai akun penerima?
18. Bagaimana ICS menangani order dengan **nominal potong** di atas harga produk (mis. 6.000 untuk produk 5.000)? Ditolak, diterima, atau divalidasi?
18b. **Komposisi refund saat order GAGAL final**: apakah ICS mengembalikan **penuh (modal + profit U)** ke saldo U, atau hanya modal? Bot berasumsi refund penuh.
18c. Apakah ICS menyediakan **rekonsiliasi** (daftar mutasi/deposit per periode) agar bot bisa mencocokkan id pembayaran dan menutup selisih bila webhook deposit terlewat? Deposit antara dua sistem (ICS + SQLite bot) tidak bisa atomik, jadi kami memakai idempoten per id pembayaran + rekonsiliasi.

### Identitas
19. Apakah API dapat menuliskan nomor WA ke profil ICS (agar dashboard menampilkan "WhatsApp terhubung")?
20. Apakah API dapat memutus ikatan nomor (dipanggil saat nomor utama dihapus / akun nonaktif)?
21. Katalog: endpoint yang sama `/reseller/products` atau versi publik? Harga per user atau global?
22. Apakah ICS sudah punya struktur downline/reseller bertingkat, atau rantai sepenuhnya dipegang bot? (Menentukan siapa sumber kebenaran markup.)
23. **Penyewa** bertransaksi dengan apikey per sesi, artinya tiap penyewa sudah punya akun ICS. Apakah apikey penyewa dan token OAuth pengguna (uplink) mengarah ke **entitas akun yang sama** di ICS, atau dua mekanisme kredensial berbeda untuk akun berbeda? Ini menentukan apakah satu akun ICS bisa tampil sebagai penyewa sekaligus uplink.

### Admin ICS (owner bot)
24. **Owner bot adalah akun ICS dengan `is_admin = true`.** Apakah ada **scope/endpoint API khusus admin** yang tersedia (terpisah dari scope reseller biasa)? Bila ada, apa saja yang boleh dilakukan bot pusat dengan scope itu?
25. Apakah pemakaian scope admin oleh bot pusat **dicatat di audit log ICS**? Perlu penanda tambahan agar bisa dibedakan dari aksi admin manusia?
26. Bila bot pusat perlu meninjau/menyesuaikan akun uplink (mis. sengketa saldo), endpoint mana yang sebaiknya dipakai oleh akun `is_admin = true`?
27. Apakah `is_admin = true` memberi akses ke **semua** akun, atau ada pembatasan (mis. hanya akun di bawahnya)?

### White label
28. Apa itu white label di ICS, komponennya apa, dan bagian mana yang dapat dipakai ulang untuk kebutuhan #3 dan #4?

---

## 8. Prioritas Jawaban

Tidak semua harus dijawab sekarang. Yang paling menahan kami:

1. **No.7 & 7b** (nominal potong + nasib markup komisi) — tanpa ini akuntansi tidak seimbang.
2. **No.11** (pesan limit) — menentukan antrean.
3. **No.5, 6, 8, 9, 10** (endpoint transaksi, ref, status, webhook).
4. **No.16** (konfirmasi deposit + tiket ke rekening owner), **No.15** (tujuan fisik profit), dan **No.18b** (komposisi refund) — menutup sisi kas owner.
5. **No.28** (white label) — bisa mengubah banyak asumsi kami.
6. **No.23–27** (hubungan akun penyewa/uplink + scope admin `is_admin = true`) — menentukan cara bot pusat bertindak atas nama owner dan apakah satu akun ICS bisa merangkap penyewa + uplink.

Sisanya bisa menyusul.

---

## 9. Penutup

Kami ingin integrasi ini benar sejak awal, bukan cepat lalu diperbaiki berkali-kali. Bila ada bagian rancangan kami yang bertentangan dengan cara ICS bekerja, mohon sebutkan — kami menyesuaikan bot bila memungkinkan. Sebaliknya, bila yang dibutuhkan adalah **perubahan di sisi ICS**, kami mohon ICS siap menyiapkannya agar integrasi bisa berjalan sesuai desain. Dokumen ini kami susun dengan asumsi **kedua sistem sama-sama siap menyesuaikan**.

Terima kasih.
