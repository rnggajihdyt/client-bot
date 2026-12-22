# PRD: Centralisasi Bot Pusat ke ICS dengan Hierarki Referral

Status: draft untuk review.
Tanggal: 22-12-2026.
Cakupan: kubu pusat saja. Kubu penyewa tidak berubah.
Menggantikan bagian model uang, kepemilikan akun downline, deposit, dan laporan pada `tasks/prd-bot-pusat-ics-oauth.md` (v12) yang bertentangan dengan dokumen ini.
Kontrak teknis pendamping: `tasks/api-contract-centralisasi-pusat-ics.md`.

## 1. Fakta Awal

- Backend ICS di produksi belum memiliki tabel atau endpoint referral, markup jaringan, komisi uplink, atau saldo downline terpusat.
- Bot pusat saat ini masih menyimpan downline di tabel lokal `agen`, saldo/komisi di SQLite sesi pusat, dan ledger order/deposit di tabel `order_queue`, `saldo_hold`, `profit_ledger`, `deposit_ticket`, `deposit_seen`, `tarik_hold`.
- Akun ICS sudah memiliki `users.kodereseller`, `users.saldo`, `api_keys`, `rekap`, dan `deposit_requests`. SSO bot saat ini mewajibkan akun ICS login web dan memiliki Developer API aktif.
- Endpoint aktual `POST /api/bot/profit/convert` memakai `bot_profit_conversions` untuk idempotensi, lalu menambah `users.saldo` dan menulis baris `DEPOSIT` ke `rekap`. Endpoint ini tidak mengurangi komisi atau memvalidasi saldo komisi, jadi belum memenuhi kebutuhan `TUKAR` komisi.
- `AutoSyncService` menghitung ulang saldo dari `rekap`; kode `DEPOSIT` termasuk daftar penambah saldo. Karena itu kredit saldo dari `TUKAR` wajib tetap menghasilkan baris `rekap` dengan saldo awal/akhir yang benar.
- Pendaftaran ICS saat ini memerlukan aktivasi oleh admin. Perubahan ini membuat pendaftaran referral web dan pendaftaran bot langsung aktif tanpa menunggu admin.
- Karena itu perombakan ini adalah perubahan gabungan ICS dan bot pusat. Bot tidak bisa menjadi sumber kebenaran baru.

## 2. Tujuan

- Semua akun, hierarki referral, markup jaringan, saldo, komisi, order, deposit, transfer, dan mutasi kubu pusat disimpan dan dihitung di ICS.
- Bot pusat menjadi thin client: identify nomor WA lewat ICS, panggil API ICS, kirim balasan WA.
- Setiap pengguna baru wajib mendaftar memakai kode referral yang valid.
- Setiap pengguna otomatis memiliki kode referral dan tautan pendaftaran sendiri, dengan kedalaman jaringan tanpa batas.
- Semua leluhur pada rantai menerima komisi sesuai markup edge masing-masing.
- Perintah bot lama tetap tersedia dengan format yang sama, tetapi backend-nya ICS.
- Data lokal pusat yang masih berlaku dimigrasikan penuh sebelum cutover.

## 3. Non-Goals

- Tidak mengubah kubu penyewa, pairing, sesi tenant, atau command admin tenant.
- Tidak membuat UI baru di bot selain penyesuaian teks menu/verifikasi yang disebut dokumen ini.
- Tidak memindahkan penarikan saldo ke rekening bank melalui bot pusat. Penarikan bank menjadi fitur web ICS.
- Tidak mempertahankan ledger lokal pusat setelah cutover.
- Tidak mengubah format balasan transaksi, status, dan menu di luar yang disebut dokumen ini.

## 4. Keputusan Terkunci

1. Cakupan centralisasi hanya kubu pusat.
2. ICS menyimpan sumber kebenaran akun, referral, markup, saldo, komisi, order, deposit, transfer, dan mutasi.
3. Setiap pengguna baru wajib memakai kode referral. Pendaftaran tanpa referral ditolak.
4. Kode referral dibuat terpisah dari `kodereseller`, contoh format `LH5S7MMV`.
5. Setiap pengguna memiliki kode referral dan tautan pendaftaran sendiri.
6. Markup per edge: markup umum untuk downline, markup produk per downline, dan markup produk untuk semua downline langsung. Prioritas MP > MP2 > markup umum.
7. Harga beli = harga dasar ICS + jumlah markup semua edge dari pembeli sampai root. Pembeli tidak dikenai markup miliknya sendiri.
8. Semua leluhur menerima komisi sebesar markup edge masing-masing setelah transaksi final sukses.
9. Komisi masuk ke saldo komisi akun ICS penerima. `TUKAR` memindahkan komisi ke saldo belanja di ICS.
10. Saldo, komisi, hold, transfer, topup, dan mutasi tidak lagi disimpan di bot pusat.
11. Akun yang didaftarkan lewat web dengan referral maupun lewat bot (`DAFTAR`/`REG`) langsung aktif di ICS tanpa persetujuan admin. Tidak ada gerbang Developer API atau OAuth tambahan untuk bisa memakai bot.
12. Aktivasi bot memakai OTP ke nomor WhatsApp pengguna. Email wajib diisi sebelum pengguna bisa memakai bot sepenuhnya.
13. Token bot khusus, scoped, berumur pendek, dapat di-refresh, dan dapat dicabut. Tidak memakai API key Developer API.
14. PIN command sensitif memakai PIN ICS. Bot tidak menyimpan PIN.
15. Order dan deposit diproses ICS. Bot hanya meneruskan input dan menampilkan status.
16. Data lokal pusat dimigrasikan dengan strategi freeze lalu migrasi final.
17. Perintah lama dipertahankan dengan backend ICS, kecuali perintah penarikan profit lokal yang dipindahkan ke web ICS.
18. Nonaktif massal berdasarkan periode evaluasi menetapkan akun nonaktif. Akun yang nonaktif karena fitur tersebut atau admin hanya dapat diaktifkan kembali oleh admin ICS, bukan oleh upline.

## 5. Peran dan Identitas

| Peran | Identitas | Sumber kebenaran |
|---|---|---|
| Owner pusat | nomor di `OWNERS` bot | env bot, dicocokkan dengan allowlist nomor owner di ICS untuk audit |
| Pengguna ICS | akun ICS aktif yang nomor WA-nya terverifikasi | ICS |
| Downline | pengguna ICS yang punya sponsor | ICS |
| Penyewa | admin dan sesi tenant | registry sesi bot, tidak berubah |
| Asing | nomor tidak terdaftar | ditolak bot |

Aturan identitas:

- Satu nomor WA terverifikasi hanya boleh terikat ke satu akun ICS.
- Nomor utama dan nomor paralel semuanya disimpan di ICS.
- Bot mencari identitas pengirim dengan nomor pengirim dan nomor alternatif pesan melalui API resolve ICS.
- Akun nonaktif ditolak dengan pesan yang sama seperti perilaku bot pusat sekarang.
- Pengguna yang sudah punya akun ICS tetapi belum menyelesaikan aktivasi bot diarahkan ke alur OTP dan email.
- Kata "ICS" tetap dilarang muncul di balasan ke pengguna biasa dan nomor asing. Aturan ini diuji sebagai substring.

### 5.1 Dua Lapis Status

Status akun dipisah menjadi dua lapis:

| Lapis | Field | Pemilik | Fungsi |
|---|---|---|---|
| Status akun ICS | `is_active` dan `verif` | ICS | Status resmi akun. Pendaftaran referral dan admin ICS menetapkan aktif. Nonaktif massal berdasarkan periode evaluasi dan admin ICS menetapkan nonaktif. |
| Status jaringan mitra | `network_status` | Upline langsung | Upline hanya bisa mengaktifkan atau menonaktifkan akses downline di web dan bot. |

Aturan:

- Akun baru hasil pendaftaran web dengan referral atau pendaftaran bot oleh upline langsung aktif di ICS: `verif = 1` dan `is_active = 1`. Tidak ada persetujuan admin untuk aktivasi awal.
- Akses web dan bot efektif hanya jika akun ICS aktif, sudah terverifikasi, dan `network_status` aktif.
- Akses bot membutuhkan syarat tambahan: aktivasi bot lewat OTP dan email. Aktivasi bot tidak mengubah `is_active`, `verif`, atau `network_status` ICS.
- `A` dan `NA` hanya mengubah `network_status`. Saat `network_status = inactive`, akses web dan bot downline sama-sama ditutup. Bot tidak pernah mengubah `is_active` atau `verif` ICS.
- Saat akun dinonaktifkan oleh fitur nonaktif massal berdasarkan periode evaluasi atau admin ICS, `network_status` tidak diubah.
- `A` ditolak jika akun ICS sedang nonaktif karena fitur nonaktif massal berdasarkan periode evaluasi atau admin ICS. Hanya admin ICS yang boleh mengaktifkan kembali akun tersebut.
- Jika `network_status` sedang aktif dan admin ICS mengaktifkan kembali akun, akses web pulih otomatis dan akses bot pulih jika aktivasi bot sudah selesai.
- Jika `network_status` sedang nonaktif, akses web dan bot tetap nonaktif sampai upline menjalankan `A` setelah akun ICS aktif.
- Login web, sesi web yang masih aktif, dan endpoint web pengguna wajib menolak akun dengan `network_status = inactive`.
- Bot tidak menyediakan jalur untuk mengaktifkan kembali akun yang dinonaktifkan sistem atau admin ICS.
- Perubahan status akun mengisi metadata nonaktif yang sudah tersedia di ICS: `deactivated_at`, `deactivated_by`, `deactivate_reason`, `reactivated_at`, dan `reactivated_by`.
- Alasan nonaktif disimpan sebagai teks bebas dari admin, termasuk alasan nonaktif massal berdasarkan periode evaluasi. Tidak ada kode alasan baku khusus.
- Sumber aktivasi awal dicatat di audit ICS dan field `activation_source` dengan nilai `web_referral`, `bot_downline`, `migration`, atau `admin_ics`.
- Bot dan web membedakan nonaktif akun (`is_active = 0`), nonaktif jaringan (`network_status = inactive`), dan aktivasi bot yang belum selesai berdasarkan field status masing-masing.
- Balasan ke pengguna tidak boleh menyebut kata "ICS". Gunakan istilah netral seperti "dinonaktifkan sistem" atau "dinonaktifkan admin" bila diperlukan.

## 6. Referral dan Pendaftaran

### 6.1 Kode dan Tautan

- Setiap akun, termasuk admin, memiliki `referral_code` unik, 8 karakter alfanumerik kapital, tanpa karakter ambigu.
- Setiap akun memiliki tautan pendaftaran web: `<ICS_WEB_BASE>/register?ref=<referral_code>`.
- Kode dan tautan dapat dilihat lewat web ICS dan perintah bot `REF`.
- Pengguna lama yang sudah ada mendapat kode referral hasil backfill. Pengguna lama yang belum punya sponsor menjadi root jaringan.
- Pengguna baru tidak boleh menjadi root. `referred_by_user_id` wajib terisi.

### 6.2 Jalur Pendaftaran

Pendaftaran web:

- Form register ICS menerima `referral_code` wajib.
- Jika kode tidak valid atau sponsor nonaktif, pendaftaran ditolak.
- ICS menetapkan `referred_by_user_id` ke pemilik kode referral. Akun baru otomatis menjadi downline langsung sponsor tersebut.
- Relasi downline langsung berlaku penuh: muncul di `LDL` sponsor, terkena markup edge sponsor, dan masuk rantai komisi leluhur saat transaksi sukses.
- Akun baru langsung `verif = 1` dan `is_active = 1` tanpa persetujuan admin.
- Aktivasi awal dicatat di audit ICS dengan sumber `web_referral`.
- Email wajib valid dan unik.

Pendaftaran bot:

- Format tetap `DAFTAR.<nama>.<alamat>.<nohp>.<pin>` dan `REG.<nama>.<alamat>.<nohp>.<markup>.<pin>`.
- Pelaksana harus pengguna ICS aktif, sudah menyelesaikan aktivasi bot, dan punya email.
- Sponsor adalah pelaksana command. Kode referral pelaksana dipakai secara implisit.
- Akun baru dibuat di ICS, langsung `verif = 1` dan `is_active = 1` tanpa persetujuan admin, serta mendapat `kodereseller` dan `referral_code` baru.
- Aktivasi awal dicatat di audit ICS dengan sumber `bot_downline`.
- Status jaringan awal anak adalah aktif.
- `REG` sekaligus membuat markup umum edge sponsor ke anak sebesar nilai markup. `DAFTAR` memakai markup 0.
- Bot mengirim pemberitahuan ke nomor downline berisi identitas dan instruksi aktivasi. Pemberitahuan tidak memuat kata "ICS" atau rincian internal.
- Downline baru belum bisa bertransaksi sebelum menyelesaikan OTP, email, dan memperoleh token bot.

### 6.3 Aktivasi Bot

- Bot meminta challenge OTP ke ICS, mengirim OTP ke WhatsApp nomor terdaftar, lalu memverifikasi OTP ke ICS.
- Setelah OTP benar, pengguna wajib mengisi email jika akun belum punya email.
- Untuk akun hasil migrasi yang belum punya PIN ICS, pengguna juga wajib menetapkan PIN baru.
- ICS menerbitkan access token dan refresh token bot setelah email dan PIN valid.
- Bot menyimpan token terenkripsi di DB link lokal. Token tidak pernah ditulis ke log.
- Aktivasi ulang atau pencabutan akses dapat dilakukan lewat web ICS. Bot tidak boleh memakai token yang sudah dicabut.
- Tidak ada alur Developer API otomatis dan tidak ada OAuth wajib untuk downline yang didaftarkan lewat bot atau web.

### 6.4 Aturan Anti-Salah-Guna

- Referral diri sendiri, siklus, dan sponsor nonaktif ditolak.
- Nomor dan email harus unik.
- Pembuatan akun dari bot dibatasi rate limit per pelaksana dan per nomor.
- Setiap perubahan hierarki, status akun, markup, dan saldo memiliki audit log di ICS.

## 7. Model Harga, Saldo, dan Komisi

### 7.1 Harga

Untuk produk dengan harga dasar `H` dan pembeli `B`:

`harga_final(B) = H + jumlah markup(edge) pada lintasan B -> parent -> ... -> root`

- Markup sebuah edge milik parent yang mendaftarkan child.
- Prioritas nilai markup edge untuk produk `P`: MP milik child untuk `P` > MP2 milik parent untuk `P` > markup umum milik child.
- Markup boleh 0. Markup negatif ditolak.
- Harga final dihitung ICS saat quote dan saat order. Bot tidak mengirim nominal markup ke ICS.
- Web ICS memakai resolver harga yang sama dengan bot. Katalog web menghitung harga untuk pengguna yang login dari hierarki, dan checkout menghitung ulang harga.
- Jika harga berubah antara quote dan order, ICS memakai harga saat order dan mengembalikannya di respons. Bot dan web menampilkan harga dari respons ICS.

### 7.2 Pembayaran dan Komisi

- Saat order dibuat, ICS menahan saldo belanja pembeli sebesar harga final. Saldo tidak boleh negatif.
- Saat transaksi final sukses:
  - saldo belanja pembeli dipotong sebesar harga final;
  - harga dasar dibayarkan ke mekanisme supplier ICS yang sudah ada;
  - setiap leluhur menerima komisi sebesar markup edge menuju anak pada lintasan pembeli;
  - setiap penerimaan ditulis sebagai baris `commission_in` bernilai positif di tabel baru `commission_ledger`, satu baris per penerima dan refid order, dengan `komisi_after`;
  - komisi dicatat tepat satu kali per refid;
  - hold pembeli ditutup.
- Saat transaksi final gagal:
  - hold pembeli dilepas;
  - tidak ada komisi yang dicatat;
  - saldo pembeli utuh.
- Saat transaksi masih pending atau queued:
  - hold tetap aktif;
  - saldo belum dipotong permanen;
  - komisi belum dicatat.
- Komisi tidak boleh dicairkan ke rekening bank dari bot. Komisi hanya bisa dipindahkan ke saldo belanja lewat `TUKAR`.
- Setiap `TUKAR` yang berhasil menulis dua catatan dalam satu transaksi:
  - baris keluar `commission_out` dengan nominal negatif dan `komisi_after` di tabel baru `commission_ledger`;
  - baris masuk di tabel `rekap` sebagai penambah saldo belanja, mengikuti format `POST /api/bot/profit/convert`: `refid = PV<refid>` (menggantikan `PROFITCV-<refid>` di kode aktual), `kodeproduk = 'DEPOSIT'`, `nama_produk = 'Tukar Profit'`, `status = 'success'`, `saldo_awal`, `saldo_akhir`, dan `order_source = 'bot'`.
- Kode ICS saat ini sudah menulis baris `rekap` dengan format tersebut dan menjaga idempotensi lewat `bot_profit_conversions`, tetapi `refid` aktual masih `PROFITCV-<refid>`. Yang perlu ditambahkan untuk usulan ini adalah `commission_ledger`, saldo komisi `users.komisi`, dan perubahan `refid` menjadi `PV<refid>`.
- `commission_ledger` adalah sumber utama riwayat komisi. `users.komisi` menyimpan saldo berjalan untuk pembacaan cepat dan harus selalu sama dengan total `commission_ledger` per pengguna.
- Konversi komisi idempoten per `refid`, tidak boleh menambah saldo dua kali, dan tidak boleh membuat komisi negatif.
- Mutasi yang terlihat pengguna hanya menampilkan nominal final dan keterangan standar, tanpa rincian markup leluhur.

### 7.3 Invarian Saldo

- Total saldo belanja dan hold di ICS harus konsisten dengan `rekap`. Total saldo komisi harus konsisten dengan `SUM(commission_ledger.amount)` per pengguna.
- ICS tidak boleh mengizinkan saldo belanja negatif.
- Satu refid order tidak boleh memotong saldo, mencatat komisi, atau mengkreditkan deposit dua kali.
- Bot tidak memiliki saldo atau komisi lokal setelah cutover.

## 8. Peran Owner Pusat

- Owner pusat tetap dikenali dari nomor di `OWNERS`.
- `TOPUP.<kode>.<jmlh>` dan `KSAL.<kode>.<jmlh>` mengubah saldo belanja akun ICS target tanpa PIN, dengan audit aktor.
- Target adalah `referral_code` pengguna. ICS juga boleh menerima `kodereseller` untuk kebutuhan admin, tetapi bot menampilkan kode referral.
- `LAPPUSAT` mengambil laporan global ICS.
- Owner tidak perlu menjadi akun ICS untuk menjalankan command owner.

## 9. Command Bot

Semua format lama dipertahankan kecuali perubahan yang disebut di bawah. Target `<kode>` pada command jaringan adalah `referral_code`.

| Command | Perilaku baru |
|---|---|
| `<produk>.<nomor>.<pin>` | ICS menghitung harga dari hierarki, menahan saldo, membuat order, dan membagi komisi saat sukses final. |
| `BELI.<produk>.<nomor>.<pin>` | Sama seperti order shorthand. |
| `CH.<awalan>` | Daftar harga efektif pengirim dari ICS, urut termurah. |
| `SAL` | `SAL.<pin>` atau `SAL` sesuai perilaku sekarang; membaca saldo dan komisi ICS. |
| `CEK.<nomor>` | Transaksi terakhir pengirim untuk nomor tujuan dari ICS, format balasan tetap. |
| `K.<pesan>` | Bot meneruskan pesan ke `OWNERS` dengan identitas pengirim dari ICS. |
| `REF` | Command baru, menampilkan kode referral dan tautan pendaftaran pengguna. Tanpa PIN. |
| `DAFTAR` / `REG` | Membuat akun ICS aktif di bawah pelaksana, lalu memicu aktivasi OTP. |
| `SD.<kode>` | Saldo downline langsung dari ICS. |
| `LDL` / `LDL.<kode>` | Downline langsung atau sub-downline dari ICS. |
| `MARKUP.<kode>.<markup>.<pin>` | Mengubah markup umum edge pelaksana ke downline langsung. |
| `MP.<kode>.<produk>=<markup>.<pin>` | Mengubah markup produk edge pelaksana ke downline langsung. |
| `MP2.<produk>=<markup>.<pin>` | Mengubah markup produk untuk semua downline langsung pelaksana. |
| `DELMP`, `DELMP2`, `DELMP3` | Menghapus override markup di ICS. |
| `CEKMARKUP.<kode>.<pin>` | Membaca markup umum dan saldo downline langsung dari ICS. |
| `CMP.<kode>.<produk>.<pin>` / `CMP.<kode>.<pin>` | Membaca markup produk atau semua markup downline langsung dari ICS. |
| `A`, `NA` | `A` dan `NA` hanya mengubah `network_status` downline langsung dan berlaku untuk akses web maupun bot. `A` ditolak jika akun ICS nonaktif karena sistem atau admin; hanya admin ICS yang dapat mengaktifkan kembali. `HAPUS` tidak tersedia di bot pusat. |
| `RPIN.<kode>.<pin>` | Reset PIN ICS downline langsung menjadi PIN awal. |
| `UN.<nama>.<pin>` | Mengubah nama di profil ICS. |
| `GP.<pinlama>.<pinbaru>` | Mengubah PIN ICS. |
| `AWA.<nomor>.<pin>` / `HWA.<nomor>.<pin>` | Menambah atau menghapus nomor paralel di ICS. |
| `LIST` | Menampilkan daftar nomor akun dari ICS. |
| `TUKAR` / `TUKAR.<jmlh>.<pin>` | Memindahkan semua atau sebagian komisi ICS ke saldo belanja ICS. |
| `ADD.<kode>.<jmlh>.<pin>` / `TRANS.<kode>.<jmlh>.<ket>.<pin>` | Transfer saldo ke downline langsung di ICS. |
| `BATALTRANS.<kode>.<jmlh>.<pin>` | Membatalkan transfer aktif terakhir yang cocok di ICS. |
| `TIKET` | Menampilkan metode bank dan tiket pending milik pengguna dari ICS. |
| `TIKET.<jmlh>.<bank>` | Membuat tiket deposit atas akun pengguna sendiri di ICS. QRIS tidak tersedia. |
| `TIKET.<id>` | Status tiket deposit dari ICS. |
| `BATAL.TIKET` / `BATAL.TIKET.<id>` | Membatalkan tiket pending milik pengguna di ICS. |
| `LAP` / `LAP.<tgl>` | Laporan transaksi subtree pengguna dari ICS. |
| `REK` / `REK.<tgl>` | Mutasi milik pengguna dari ICS. `REK2` hanya tipe manual, tiket, dan transfer. |
| `TOPUP.<kode>.<jmlh>` | Owner menambah saldo belanja akun ICS target. |
| `KSAL.<kode>.<jmlh>` | Owner mengurangi saldo belanja akun ICS target. |
| `LAPPUSAT.<periode>` | Laporan global ICS untuk owner. |

Perubahan menu:

- `FORMAT2` kubu pusat menambahkan `Kode Referral: REF`.
- `FORMAT5` kubu pusat menghapus `HAPUS` karena sama dengan `NA`.
- `FORMAT10` menghapus `WD` karena tidak ada lagi profit uplink lokal. Bila owner tetap butuh pengaturan penarikan bank, pengaturan itu ada di web ICS.
- Menu lain tidak berubah kecuali teks yang menyebut kode agen dapat tetap memakai istilah kode.

Perintah yang dipindahkan ke web ICS:

- `TARIK`, `KTARIK`, `BTARIK` tidak lagi dijalankan bot pusat karena tidak ada ledger profit lokal.
- Penarikan saldo ke rekening bank dilakukan di web ICS.

## 10. Deposit, Transfer, dan Laporan

- Deposit pengguna pusat dibuat atas akun ICS pengguna itu sendiri, bukan atas nama uplink. Ini berbeda dari PRD v12.
- Tiket deposit memakai rekening bank milik owner yang dikelola ICS. Kredit saldo dilakukan ICS setelah pembayaran terkonfirmasi.
- Bot hanya menampilkan status tiket dari ICS dan meneruskan pembatalan. Bot tidak menyimpan `deposit_ticket` atau `deposit_seen`.
- Notifikasi deposit final dikirim ke nomor pengguna oleh bot berdasarkan webhook atau polling ICS.
- Transfer saldo hanya ke downline langsung. Pembatalan transfer memakai aturan ICS yang idempoten dan mencatat mutasi balik.
- `LAP` menampilkan transaksi pengguna dan subtree-nya. `REK` selalu menampilkan mutasi milik pengguna sendiri. `LAPPUSAT` menampilkan seluruh transaksi.
- Semua waktu laporan dikonversi ke WIB oleh ICS atau bot dengan acuan yang sama. Batch tanggal mengikuti perilaku `LAP.<tgl>` yang sudah ada.

## 11. Integrasi dan Keamanan

- Bot dan ICS memakai kontrak di `tasks/api-contract-centralisasi-pusat-ics.md`.
- Bot server memakai service key khusus server-ke-server untuk resolve identitas, aktivasi, migrasi, dan command owner.
- Operasi pengguna memakai token bot scoped per akun, dengan access token berumur pendek, refresh token yang dirotasi, dan pencabutan.
- PIN diverifikasi di ICS. Bot tidak pernah menyimpan atau mengirim balik PIN di respons.
- Webhook ICS ke bot ditandatangani HMAC dan memiliki timestamp untuk mencegah replay. Bot memproses event final secara idempoten.
- Secret, token, PIN, dan API key tidak boleh masuk log.
- Rate limit ICS untuk order, status, katalog, resolve identitas, dan aktivasi.
- Kata "ICS" tetap disaring dari semua balasan ke pengguna biasa dan nomor asing.

## 12. Migrasi Data dan Cutover

### 12.1 Inventaris Sumber Lokal

Sumber lokal pusat yang perlu ditangani:

- `ics_users`, `ics_user_nomor`: identitas uplink ICS yang sudah terhubung.
- `agen`, `agen_nomor`: downline lokal, turunan, nomor paralel, saldo, komisi, status, PIN hash.
- `agen.markup`, `agen_markup_produk`, `agen_jaringan_markup`: markup edge.
- `agen_transfer`: transfer saldo.
- `transaksi`, `mutasi`: riwayat lokal.
- `deposit`, `deposit_ticket`, `deposit_seen`: tiket dan riwayat deposit.
- `order_queue`, `saldo_hold`, `profit_ledger`, `tarik_hold`, `uplink_root`, `uplink_rekening`: ledger dan antrean pusat.

### 12.2 Pemetaan

- Akun ICS lama menjadi akun ICS yang sama, ditambah `referral_code`.
- Root agen uplink lokal tidak dibuat sebagai pengguna baru; root itu dipetakan ke akun ICS uplink pemilik `uplink_root`.
- Setiap baris `agen` selain root dipetakan ke akun ICS baru.
- Sponsor akun hasil migrasi mengikuti `senior_id` ke atas; anak dari root mendapat sponsor akun ICS uplink.
- Saldo dan komisi dipindahkan ke ICS. Jumlah saldo dan komisi per akun harus cocok sebelum dan sesudah migrasi.
- Nomor utama dan nomor paralel dipindahkan ke tabel nomor ICS.
- Markup umum edge diambil dari `agen.markup` child.
- Markup produk edge diambil dari `agen_markup_produk` milik child per produk.
- Markup produk untuk semua anak langsung diambil dari `agen_jaringan_markup` milik parent per produk.
- Riwayat transaksi, mutasi, transfer, dan deposit lama diarsipkan lokal dan tidak dibaca bot setelah cutover. Riwayat baru dibaca dari ICS.
- PIN hash lokal tidak dipakai ulang. Pengguna hasil migrasi menetapkan PIN ICS saat aktivasi.
- Email pengguna hasil migrasi diisi saat aktivasi bot. Akun ICS lama memakai email ICS yang sudah ada.

### 12.3 Prosedur Cutover

1. Backup database bot pusat, database ICS, dan konfigurasi.
2. Umumkan jadwal freeze ke pengguna pusat.
3. Aktifkan mode beku: tolak order dan deposit baru di bot pusat.
4. Selesaikan semua order in-flight dan queued sampai final. Tiket deposit pending diberitahukan lalu dibatalkan; dana yang masuk saat freeze direkonsiliasi manual sebelum lanjut.
5. Ekspor data lokal, jalankan migrasi ke ICS dalam satu transaksi atau batch idempoten yang dapat diulang.
6. Verifikasi laporan selisih: jumlah akun, rantai sponsor, jumlah saldo, jumlah komisi, jumlah markup, jumlah nomor.
7. Uji baca command bot pusat terhadap ICS: `SAL`, `CH`, `LDL`, `SD`, `REK`, `LAP`, `REF`, `CEK`.
8. Uji satu order dan satu deposit kecil di lingkungan uji, termasuk pembagian komisi semua level dan refund saat gagal.
9. Aktifkan bot pusat mode ICS, lepaskan freeze.
10. Pantau order, deposit, aktivasi, dan error API minimal 24 jam.

### 12.4 Rollback

- Sebelum ada transaksi baru di ICS, rollback dilakukan dengan mengembalikan snapshot dan menonaktifkan flag mode ICS.
- Setelah ada saldo atau order baru di ICS, rollback tidak boleh mengembalikan saldo lama begitu saja. Perbaikan dilakukan maju di ICS dengan rekonsiliasi.

## 13. User Stories dan Acceptance Criteria

### US-01: ICS menjadi sumber kebenaran akun dan jaringan
- [x] ICS memiliki tabel referral, nomor pengguna, markup jaringan, ledger komisi (`commission_ledger`), token bot, transfer, dan audit. Mutasi saldo memakai `rekap` yang sudah ada.
- [x] Setiap akun punya `referral_code` unik dan tautan pendaftaran.
- [x] Semua akun lama mendapat kode referral melalui backfill idempoten.

### US-02: Pendaftaran wajib referral dan aktif otomatis
- [x] Register web tanpa referral ditolak.
- [x] Register web dengan referral valid mengikat `referred_by_user_id` ke sponsor dan akun otomatis menjadi downline langsung sponsor.
- [x] Register web dan bot dengan referral valid membuat akun ICS langsung `verif = 1` dan `is_active = 1` tanpa persetujuan admin.
- [x] Register bot memakai `DAFTAR`/`REG` lama dan menetapkan sponsor ke pelaksana.
- [x] Referral diri sendiri, siklus, sponsor nonaktif, nomor duplikat, dan email duplikat ditolak.
- [x] Sumber aktivasi awal tercatat di audit ICS dengan nilai `web_referral`, `bot_downline`, `migration`, atau `admin_ics`.

### US-02A: Nonaktif sistem dan admin hanya bisa dibuka admin
- [x] Nonaktif massal berdasarkan periode evaluasi menetapkan `is_active = 0` dan mengisi `deactivated_at`, `deactivated_by`, serta `deactivate_reason` berupa teks dari admin.
- [x] Admin ICS dapat menonaktifkan akun dengan metadata yang sama.
- [x] Tidak ada kode alasan baku khusus untuk nonaktif massal atau admin.
- [x] `NA` upline hanya menonaktifkan `network_status` dan memblokir akses web serta bot downline.
- [x] `A` upline tidak dapat mengaktifkan akun yang `is_active = 0`; ICS menolak dengan kode khusus.
- [x] Hanya aksi admin ICS yang dapat mengubah `is_active` kembali menjadi 1 setelah nonaktif sistem atau admin.
- [x] Setelah admin ICS mengaktifkan kembali, akses web dan bot mengikuti `network_status` terakhir.
- [x] Login, sesi aktif, dan endpoint web menolak downline dengan `network_status = inactive`.

### US-03: Aktivasi bot dan email
- [x] Downline baru menerima OTP di WhatsApp terdaftar.
- [x] OTP diverifikasi ICS, lalu pengguna wajib mengisi email sebelum token bot diterbitkan.
- [x] Aktivasi bot tidak mengubah `is_active` atau `verif` akun.
- [x] Akun hasil migrasi tanpa PIN menetapkan PIN ICS saat aktivasi.
- [x] Operasi transaksi ditolak dengan pesan yang sesuai jika email belum ada.
- [x] Bot tidak menyimpan PIN dan tidak mencatat token di log.

### US-04: Harga bertingkat dan komisi semua leluhur
- [x] Harga efektif = harga dasar + jumlah markup edge pada lintasan pembeli ke root.
- [x] Prioritas MP > MP2 > markup umum berlaku per edge.
- [x] Semua leluhur menerima komisi sesuai markup edge masing-masing hanya setelah transaksi final sukses.
- [x] Setiap penerimaan komisi tercatat sebagai `commission_in` di `commission_ledger` dengan `komisi_after`.
- [x] Transaksi pending belum mencatat komisi; transaksi gagal tidak mencatat komisi dan melepas hold.
- [x] Perhitungan dan pencatatan komisi idempoten per refid.

### US-05: Semua saldo dan mutasi di ICS
- [x] Bot pusat tidak lagi menulis saldo, komisi, hold, atau mutasi ke SQLite lokal.
- [x] `SAL`, `SD`, `REK`, `REK2`, `LAP` membaca ICS.
- [x] `TUKAR` memindahkan komisi ke saldo belanja di ICS dalam satu transaksi: satu baris `commission_out` di `commission_ledger` dan satu baris `DEPOSIT` masuk di `rekap` dengan saldo awal/akhir.
- [x] `ADD`, `TRANS`, `BATALTRANS` hanya ke downline langsung dan tercatat di ICS.
- [x] Owner `TOPUP`/`KSAL` mengubah saldo ICS target dengan audit.

### US-06: Order dan deposit lewat ICS
- [x] Order bot memakai token pengguna scoped dan harga dihitung ICS.
- [x] Hold saldo aktif selama pending; refund hold saat gagal; potong final saat sukses.
- [x] Deposit dibuat atas akun pengguna sendiri dan dikreditkan ICS.
- [x] Bot menerima webhook final dan mengirim notifikasi ke nomor pengguna tanpa menyebut "ICS".
- [x] `CEK` dan `TIKET` mengambil data dari ICS.

### US-07: Command dan menu tetap kompatibel
- [x] Format command lama tetap dikenali sesuai tabel command.
- [x] `REF` tersedia dan tercantum di `FORMAT2` kubu pusat.
- [x] `FORMAT10` tidak lagi memuat `WD`.
- [x] Perintah yang dipindahkan ke web tidak lagi dijalankan bot pusat.
- [x] Balasan tidak memuat karakter section sign dan tidak memuat kata "ICS" ke pengguna biasa/asing.

### US-08: Migrasi penuh dan cutover aman
- [ ] Migrasi memetakan seluruh pohon downline, nomor, markup, saldo, dan komisi.
- [ ] Laporan selisih akun, saldo, komisi, dan markup nol sebelum cutover.
- [ ] Order dan deposit pending diselesaikan atau dibatalkan sebelum switch.
- [ ] Mode beku dan rollback sebelum transaksi baru diuji.
- [ ] Ledger lokal pusat tidak dipakai lagi setelah cutover.

## 14. Metrik Keberhasilan

- Nol selisih saldo dan komisi antara laporan migrasi dan ICS saat cutover.
- Nol order yang memotong saldo dua kali atau mencatat komisi dua kali.
- Nol balasan ke pengguna biasa atau asing yang memuat kata "ICS".
- Semua command pusat berjalan dengan ICS sebagai satu-satunya sumber data uang dan jaringan.
- Waktu respons command baca di bawah batas wajar operasional dan tidak memblokir sesi WhatsApp lain.

## 15. Pertanyaan Terbuka untuk Tim Web ICS

1. Path frontend register yang dipakai untuk tautan referral dan apakah query `ref` sudah didukung.
2. Apakah kolom PIN ICS akan di-hash sebelum cutover atau perlu migrasi terpisah.
3. Format webhook ICS ke bot dan apakah webhook order/deposit yang ada dapat dipakai ulang dengan payload pengguna.
4. Ketersediaan endpoint laporan subtree dan mutasi di backend ICS.
5. Kebijakan penarikan saldo/komisi di web ICS agar bot tidak perlu command `TARIK`.

## 16. Rencana Implementasi Bertahap

1. Sepakati kontrak API.
2. Implementasi ICS: skema referral, markup, saldo/komisi, order, deposit, transfer, laporan, token bot, webhook.
3. Implementasi web ICS: register referral, tampilkan kode/tautan, aktivasi bot, pencabutan token, penarikan bank.
4. Implementasi adapter bot pusat dan test kontrak.
5. Uji migrasi pada salinan data produksi.
6. Freeze, migrasi, cutover, dan monitoring.
7. Hapus kode ledger pusat lama setelah masa aman.
