# PRD: Perombakan Menu dan Format Command Bot (Kubu Pusat dan Penyewa)

## 1. Pendahuluan

Bot WhatsApp memiliki dua kubu:

- Kubu pusat (pengguna): uplink ICS dan downline di bawahnya.
- Kubu penyewa: admin sesi (root agen) dan jaringan downline-nya.

Saat ini menu kedua kubu masih memakai FORMAT1 sampai FORMAT4, format command lama, dan aturan markup yang berbeda antara pusat dan penyewa. Perubahan ini menyeragamkan format command yang fungsinya sama di kedua kubu, sambil mempertahankan perbedaan command yang memang berbeda fungsi karena arsitektur tiap kubu berbeda.

Hasil akhir yang diharapkan:

- Menu `FORMAT` sampai `FORMAT8` untuk semua user, dengan penyesuaian di FORMAT2 untuk deposit kubu penyewa.
- `FORMAT9` khusus admin sesi kubu penyewa dan `FORMAT10` khusus owner pusat (termasuk command super admin).
- Semua command di menu benar-benar berfungsi, bukan hanya teks.
- Aturan markup seragam: MP, MP2, lalu markup umum, dengan penjumlahan per level rantai.
- Command lama diganti total tanpa alias.
- Tidak ada teks bot yang menyebut nama "ICS".

## 2. Tujuan

- Menyediakan menu bertingkat yang sama untuk command yang fungsinya sama di kedua kubu.
- Menyesuaikan menu/command bila fungsi dan arsitektur kubu berbeda, terutama deposit.
- Menghapus seluruh command dan alias lama, lalu menggantinya dengan format baru.
- Menyamakan model harga dan markup di kedua kubu.
- Menambahkan transfer saldo, batal transfer, topup manual, cek status transaksi, komplain, dan pengecekan markup.
- Memastikan laporan transaksi dan mutasi bisa difilter per tanggal dalam WIB.
- Memastikan owner nomor `.env` bisa berperan ganda: owner penyewa, owner pusat, uplink pusat (lewat OAuth), dan admin penyewa.
- Menjaga perilaku order, antrean, deposit, dan refund yang sudah ada.

## 3. Peran dan Cakupan

### 3.1 Kubu Pusat

- Uplink: akun ICS yang terhubung lewat OAuth, menjadi root rantai agen di sesi pusat.
- Downline: agen yang didaftarkan di bawah root uplink.
- Owner pusat: nomor di `OWNERS` (`process.env.OWNERS`), boleh menjalankan command owner pusat dan super admin, termasuk `TOPUP`.

Catatan saldo:

- Saldo uplink pusat adalah saldo ICS eksternal. Uplink tidak memiliki saldo bot.
- Saldo downline pusat adalah saldo bot di database sesi pusat.
- Karena itu `ADD`/`TRANS`/`BATALTRANS` di kubu pusat hanya berlaku bagi downline yang memiliki saldo bot. Uplink pusat tidak dapat memakai `ADD`/`TRANS`.

Deposit pusat:

- Deposit memakai ICS otomatis.
- Command pembuatan tiket memakai bank/metode dari API ICS.
- Konfirmasi deposit otomatis lewat webhook/rekonsiliasi ICS.
- QRIS deprecated dan tidak tersedia di kubu pusat.

### 3.2 Kubu Penyewa

- Admin sesi (root agen): nomor admin sesi, boleh menjalankan `TOPUP`, `KSAL`, dan command admin sesi lain di FORMAT9.
- Downline: agen di bawah root, bisa bertingkat (anak, cucu, dan seterusnya).
- Semua agen di kubu penyewa memiliki saldo bot.

Deposit penyewa:

- Deposit diatur manual oleh admin sesi.
- Admin mengatur rekening bank dan gambar QRIS.
- Command deposit penyewa: `TIKET.<jmlh>`, `QRIS.<jmlh>`, cek `TIKET.<id>`, dan batal `BATAL.TIKET` (opsional `BATAL.TIKET.<id>`), semuanya tanpa PIN.
- Konfirmasi deposit dilakukan manual oleh admin dengan `TDEP.<id>.<pin>`.

### 3.3 Owner Multi-Role dan Menu Khusus

Nomor owner di `.env` (`OWNERS`) harus bisa berperan sekaligus:

- Owner penyewa (command super/owner sesi yang sudah ada).
- Owner pusat (command owner pusat yang sudah ada dan `TOPUP`).
- Admin penyewa (admin sesi/root agen pada sesi penyewa).
- Uplink pusat (akun ICS terhubung lewat OAuth seperti reseller ICS biasa).

Routing tidak boleh memblokir owner ketika ia juga terikat sebagai uplink. Jika nomor owner menjadi uplink pusat, command pusat dijalankan dengan identitas uplink tersebut; hak owner pusat tetap aktif.

Menu berdasarkan peran:

- Semua user: `FORMAT` sampai `FORMAT8` (FORMAT2 mengikuti kubu).
- Admin sesi kubu penyewa: tambahan `FORMAT9`; footer FORMAT8 menampilkan `lanjut FORMAT9`.
- Owner pusat (`OWNERS`): tambahan `FORMAT10`; footer FORMAT8 menampilkan `lanjut FORMAT10`.
- Jika nomor adalah admin penyewa sekaligus owner pusat, FORMAT8 menampilkan `lanjut FORMAT9` lalu `lanjut FORMAT10`.
- FORMAT9 dan FORMAT10 tetap bisa diketik langsung oleh user yang berhak; user tidak berhak ditolak atau diarahkan ke FORMAT.

## 4. Model Harga dan Markup

### 4.1 Tiga Jenis Markup

Untuk setiap edge parent ke child (markup yang menjadi pendapatan parent):

1. MP: markup satu produk untuk satu downline tertentu.
   - Diset oleh uplink langsung dari kodeRS target.
   - Paling spesifik, menang atas MP2 dan markup umum.
2. MP2: markup satu produk untuk semua downline langsung milik penyetel.
   - Menang atas markup umum.
   - Berlaku untuk downline langsung dan efeknya menjalar ke seluruh turunan melalui rantai harga.
   - Menjadi nilai bawaan untuk downline baru di bawah penyetel.
3. Markup umum: markup semua produk untuk satu downline.
   - Diset lewat `REG` saat pendaftaran atau `MARKUP` setelahnya.
   - Hanya dipakai jika produk tersebut tidak punya MP dan tidak punya MP2.

Ketiganya tidak dijumlahkan. Untuk satu edge dan satu produk, hanya satu yang dipakai dengan urutan prioritas MP > MP2 > markup umum.

### 4.2 Penjumlahan Antar Level

Harga tetap dijumlahkan per level rantai:

- Harga downline = harga upline + markup upline untuk edge tersebut.
- Harga sub-downline = harga downline + markup downline untuk edge tersebut.
- Komisi tiap level berasal dari markup edge masing-masing.

Contoh:

- Modal produk X = 46.000.
- Uplink set `MP2.X=500.1234`; downline langsung A memakai markup 500. Harga A = 46.500.
- A set `MP2.X=500.1234`; sub-downline B memakai markup 500. Harga B = 46.500 + 500 = 47.000.
- Cucu C di bawah B menanggung akumulasi markup leluhur karena harganya dihitung dari harga B ditambah markup B.

Contoh prioritas pada downline A:

- Markup umum A = 1000.
- MP2 produk XDA31 milik uplink = 500.
- MP untuk A produk XDA31 = 300.
- Harga A untuk XDA31 memakai markup 300.
- Harga A untuk produk lain tanpa MP/MP2 memakai markup umum 1000.

### 4.3 Fallback Setelah Hapus

Menghapus markup tidak menghapus jenis lain:

- Hapus MP: edge kembali memakai MP2 jika ada, lalu markup umum, lalu 0.
- Hapus markup umum: edge kembali memakai MP atau MP2 jika ada, lalu 0.
- Hapus MP2: edge kembali memakai MP atau markup umum jika ada, lalu 0.

### 4.4 Daftar dan Registrasi

- `DAFTAR` tanpa markup: markup umum agen baru = 0. Produk yang punya MP2 pendaftar tetap memakai MP2 tersebut.
- `REG` dengan markup: markup umum agen baru = nilai markup yang ditulis.
- PIN pada `DAFTAR` dan `REG` adalah PIN pembuat (bukan PIN agen baru).
- PIN awal agen baru tetap 1234 dan agen baru menerima pesan sambutan berisi kode agen dan PIN.
- Generator kode agen tidak diubah: root/admin sesi memakai `ADM` + 3 digit (contoh `ADM001`), mitra/downline memakai `RS` + 4 digit (contoh `RS0001`). Kode reseller uplink pusat dari akun eksternal ditampilkan apa adanya.

### 4.5 Perubahan pada Kubu Penyewa

- `root.markup` (markup general admin) dan `produk.markup` (markup global produk admin) dihapus dari perhitungan harga dan dari command admin.
- Command `MKP` dihapus.
- `LPRDK` tetap ada sebagai command admin, tetapi tidak lagi menampilkan markup general; tampilkan informasi produk yang relevan tanpa markup global.
- Admin penyewa memakai skema yang sama: `MARKUP` untuk markup umum per downline, `MP2` untuk markup produk bagi semua downline langsung, `MP` untuk markup produk satu downline.
- Harga admin sendiri tetap memakai harga modal katalog.

### 4.6 Perubahan pada Kubu Pusat

- Uplink adalah root rantai. Harga uplink sendiri = modal bot.
- Downline memakai rantai yang sama seperti penyewa.

### 4.7 Data Lama

- `agen.markup` yang sudah ada tetap dibaca sebagai markup umum.
- `agen_jaringan_markup` yang sudah ada tetap dibaca sebagai MP2 (key penyetel + produk).
- MP membutuhkan penyimpanan baru: target agen (child) + kode produk + nilai markup.
- Nilai `root.markup` dan `produk.markup` lama tidak lagi memengaruhi harga setelah migrasi logika.

## 5. Parser dan Format Input

- Pemisah field adalah titik.
- Spasi aman di dalam field dan tidak memisahkan argumen. Contoh: `REG.Firnan Cell.Jl Merdeka No 1.081234567890.1000.1234`.
- Placeholder di menu memakai huruf kecil di dalam tanda `<...>`, misalnya `<jmlh>`, `<pin>`, `<kodeRS>`, `<nama>`, `<alamat>`, bukan `<NOMINAL>`.
- Nominal boleh memakai titik ribuan seperti parser tiket sekarang. Pola angka berpemisah ribuan digabung sebelum pemisahan field. Contoh: `50.000` menjadi `50000`.
- Nominal tanpa titik juga diterima. Contoh: `500000`.
- `K.<pesan>`: seluruh sisa teks setelah titik pertama menjadi isi pesan, boleh mengandung titik dan spasi.
- Shorthand order tanpa prefix masih boleh memakai spasi. Contoh: `XDA31 081234567890` tetap dikenali sebagai order jika kode produk ada di katalog.
- Order dengan titik juga didukung. Contoh: `XDA31.081234567890.pin`.
- Command lama tidak lagi dikenali dan tidak menjadi alias.
- Jika command tidak dikenali, balasan tetap memberi saran command terdekat atau arahan `Ketik FORMAT`.

## 6. Menu FORMAT

Aturan tampilan:

- `FORMAT` menampilkan grup pertama.
- `FORMAT2` sampai `FORMAT8` menampilkan grup berikutnya.
- `FORMAT9` hanya untuk admin sesi kubu penyewa.
- `FORMAT10` hanya untuk owner pusat.
- Judul grup tidak ditampilkan untuk FORMAT1-8.
- Isi grup mengikuti teks di bawah, termasuk baris `lanjut FORMAT...`.
- Grup terakhir tanpa baris lanjut, kecuali FORMAT8 untuk role yang berhak atas FORMAT9/FORMAT10.
- Menu FORMAT1 dan FORMAT3-8 sama untuk kedua kubu; FORMAT2 berbeda pada blok deposit.
- `TOPUP` tidak ditampilkan di FORMAT1-8; ditampilkan di FORMAT9 (admin penyewa) dan FORMAT10 (owner pusat).
- `BTL.<trxid>.<pin>` untuk batalkan transaksi order dihapus dari menu dan kode.
- `BATAL.TIKET` dipakai di kedua kubu untuk membatalkan tiket deposit, tetapi implementasinya mengikuti sistem masing-masing kubu.
- `HAPUS` ditampilkan di FORMAT5.

### 6.1 FORMAT (grup pertama, kedua kubu)

```
Transaksi: <produk>.<nomor>.<pin>
Saldo: SAL.pin
Harga: CH.<awalan produk>
Cek Status: CEK.<nomor>
Komplain: K.<pesan>
lanjut FORMAT2
```

Catatan: command `SAL` tidak memerlukan parameter PIN. Bot menerima `SAL` dan `SAL.pin`.

### 6.2 FORMAT2 kubu pusat

```
Tiket Deposit: TIKET.<jmlh>.<bank>
Cek Tiket: TIKET.<id>
Batal Tiket: BATAL.TIKET
Cek Status: CEK.<nomor>
Daftar Downline: DAFTAR.<nama>.<alamat>.<nohp>.<pin>
Daftar Downline+Markup: REG.<nama>.<alamat>.<nohp>.<markup>.<pin>
Saldo Downline: SD.<kodeRS>
Transfer Saldo: ADD.<kodeRS>.<jmlh>.<pin>
lanjut FORMAT3
```

### 6.3 FORMAT2 kubu penyewa

```
Tiket Deposit: TIKET.<jmlh>
Deposit QRIS: QRIS.<jmlh>
Cek Tiket: TIKET.<id>
Batal Tiket: BATAL.TIKET
Cek Status: CEK.<nomor>
Daftar Downline: DAFTAR.<nama>.<alamat>.<nohp>.<pin>
Daftar Downline+Markup: REG.<nama>.<alamat>.<nohp>.<markup>.<pin>
Saldo Downline: SD.<kodeRS>
Transfer Saldo: ADD.<kodeRS>.<jmlh>.<pin>
lanjut FORMAT3
```

### 6.4 FORMAT3 (kedua kubu)

```
List Downline: LDL
Sub-Downline: LDL.<kodeRS>
Ubah Markup: MARKUP.<kodeRS>.<markup>.<pin>
Transfer+Keterangan: TRANS.<kodeRS>.<jmlh>.<keterangan>.<pin>
Batal Transfer: BATALTRANS.<kodeRS>.<jmlh>.<pin>
lanjut FORMAT4
```

### 6.5 FORMAT4 (kedua kubu)

```
Lap Trx Terakhir: LAP
Lap Trx/Tgl: LAP.<tgl>
Lap Mutasi: REK
Lap Mutasi/Tgl: REK.<tgl>
Mutasi Manual/Tiket/Transfer: REK2
Tukar Semua Komisi: TUKAR
Tukar Komisi: TUKAR.<jmlh>.<pin>
lanjut FORMAT5
```

### 6.6 FORMAT5 (kedua kubu)

```
Aktifkan Downline: A.<kodeRS>.<pin>
Nonaktifkan Downline: NA.<kodeRS>.<pin>
Reset PIN Downline: RPIN.<kodeRS>.<pin>
Hapus Downline: HAPUS.<kodeRS>.<pin>
Ubah Nama: UN.<nama>.<pin>
Pin: GP.<pinlama>.<pinbaru>
lanjut FORMAT6
```

### 6.7 FORMAT6 (kedua kubu)

```
Cek Markup Downline: CEKMARKUP.<kodeRS>.<pin>
Cek Markup Produk: CMP.<kodeRS>.<produk>.<pin>
Cek Semua Markup: CMP.<kodeRS>.<pin>
Ubah Markup Produk: MP.<kodeRS>.<produk>=<markup>.<pin>
Markup Semua Downline: MP2.<produk>=<markup>.<pin>
lanjut FORMAT7
```

### 6.8 FORMAT7 (kedua kubu)

```
Tambah WA: AWA.<nomor>.<pin>
Hapus WA: HWA.<nomor>.<pin>
List Pengirim: LIST
```

### 6.9 FORMAT8 (kedua kubu, footer bersyarat)

```
Hapus Markup: DELMP.<kodeRS>.<produk>.<pin>
Hapus Markup Umum: DELMP2.<kodeRS>.<pin>
Hapus Markup Produk: DELMP3.<produk>.<pin>
```

Footer tambahan di FORMAT8:

- Admin sesi penyewa: tambah baris `lanjut FORMAT9`.
- Owner pusat: tambah baris `lanjut FORMAT10`.
- Admin penyewa yang juga owner pusat: tambah `lanjut FORMAT9` lalu `lanjut FORMAT10`.
- User biasa/uplink/downline non-owner: tanpa footer.

### 6.10 FORMAT9 khusus admin sesi kubu penyewa

```
Topup Saldo: TOPUP.<kodeRS>.<jmlh>.<pin>
Kurang Saldo: KSAL.<kodeRS>.<jmlh>.<pin>
API Key: APIKEY.<key>
List Produk: LPRDK
Rekening Deposit: TPAY.<bank>.<no>.<a/n>
Hapus Rekening: HPAY.<bank>
Simpan QRIS: TQRIS
Hapus QRIS: HQRIS
Daftar Tiket Pending: TLIST
Konfirmasi Deposit: TDEP.<id>.<pin>
```

### 6.11 FORMAT10 khusus owner pusat

```
Topup Saldo: TOPUP.<kodeRS>.<jmlh>
Tukar Komisi Uplink: WD
Minimum Tukar: WD.MIN.<n>
Biaya Tukar: WD.FEE.<n>
Laporan Bot: LAPPUSAT.<periode>
Daftar Session: SESI
Buat Session: SESIBUAT.<id>.<nomoradmin>.<nomorwa>.<label>
Nyalakan Session: SESION.<id>
Matikan Session: SESIOFF.<id>
Hapus Session: SESIHAPUS.<id>
Transaksi Session: LAPTRX.<id>.<periode>
Status Server: STATUS
Session Live: SESSIONS
Restart Session: RESTART.<id>
Config Aktif: ENV
Semua Command: CMD
Link Web Report: WEBREPORT
```

Catatan FORMAT10:

- `TOPUP` untuk owner pusat dijalankan tanpa PIN.
- `TOPUP` untuk admin sesi penyewa di FORMAT9 wajib PIN admin.

## 7. Spesifikasi Command

### 7.1 Transaksi dan Cek

- `<produk>.<nomor>.<pin>`: beli produk. Perilaku order, harga, antrean, dan finalisasi mengikuti alur yang sudah ada di masing-masing kubu.
- `CH.<awalan produk>`: cek harga produk, urut termurah, memakai harga efektif rantai pengirim.
- `CEK.<nomor>`: mengambil transaksi terakhir milik pengirim untuk nomor tujuan tersebut, lalu membalas dengan format persis:
  ```
  @<dd/mm/yy>
  <kodeAgen> <produk>.<tujuan> <hh:mm> <Status> SN: <sn>
  ```
  Contoh sukses:
  ```
  @21/12/26
  RS0001 XDA31.0777777 18:39 Sukses SN: 12345
  ```
  Contoh pending:
  ```
  @21/12/26
  RS0001 XDA31.0777777 18:39 Pending SN: 
  ```
  Aturan CEK:
  - `<kodeAgen>` adalah kode agen pengirim.
  - `<produk>` kode produk dan `<tujuan>` nomor tujuan, dipisah titik.
  - Tanggal dan jam diambil dari waktu transaksi dibuat dalam WIB; tanggal `dd/mm/yy`, jam `hh:mm`.
  - Status: transaksi sukses menjadi `Sukses`, gagal menjadi `Gagal`, diproses/pending menjadi `Pending`.
  - `SN:` hanya diisi bila status sukses; gagal dan pending dikosongkan setelah `SN: `.
  - Hanya transaksi terakhir untuk nomor tujuan tersebut milik pengirim sendiri.
  - Jika tidak ditemukan, balas `Transaksi tidak ditemukan`.
  - Tidak ada mode `CEK` tanpa argumen untuk daftar pending.
- `K.<pesan>`: mengirim pesan komplain ke owner pusat di kubu pusat, atau ke admin sesi di kubu penyewa. Isi pesan adalah seluruh sisa teks setelah titik pertama.
  - Di kubu penyewa, jika pesan mengandung ID tiket deposit `D0001` sampai `D9999`, logika lama `CS` dipertahankan: bot mencari tiket, menyertakan status tiket ke admin, dan membalas konfirmasi ke pengirim.
- `SAL` atau `SAL.pin`: menampilkan saldo. Uplink pusat menampilkan saldo ICS, komisi total, dan komisi tersedia. Downline dan agen penyewa menampilkan saldo dan komisi sesuai format yang berlaku.

### 7.2 Deposit

#### Kubu pusat

- Tetap 3 field untuk membuat tiket: `TIKET.<jmlh>.<bank>`.
- `TIKET.<jmlh>.<bank>`: membuat tiket deposit transfer bank sesuai metode yang tersedia di API pusat. Validasi minimum, maksimum, kode unik, dan satu tiket pending per pemilik mengikuti aturan pusat yang sudah ada. Tanpa PIN.
- `TIKET.<id>`: menampilkan status tiket milik pengirim berdasarkan `refid` pusat. Argumen pertama yang bukan nominal (mengandung huruf) diperlakukan sebagai `id`. Tidak memakai format `D0001`.
- `TIKET` tanpa argumen: menampilkan daftar metode bank, tiket pending bila ada, dan arahan `BATAL.TIKET`.
- `BATAL.TIKET`: membatalkan tiket deposit pending. Tanpa argumen membatalkan satu-satunya tiket pending atau menampilkan daftar pilihan; `BATAL.TIKET.<id>` membatalkan tiket pending dengan `refid` tersebut. Tanpa PIN.
- Tidak ada QRIS di kubu pusat.
- Balasan sukses pembuatan tiket mengikuti gaya kubu penyewa, dengan penjelasan konfirmasi otomatis:
  ```
  Tiket dibuat pada Tanggal <dd/mm> <hh:mm:ss> WIB
  Silahkan Transfer Rp. <total>
  <BANK> <nomor rekening>
  A.N <nama pemilik>

  Saldo bertambah otomatis setelah pembayaran terkonfirmasi.
  Berlaku s/d <dd/mm hh:mm:ss> WIB
  ```
  Contoh:
  ```
  Tiket dibuat pada Tanggal 21/12 15:48:50 WIB
  Silahkan Transfer Rp. 55.123
  BANK 123456
  A.N Nama

  Saldo bertambah otomatis setelah pembayaran terkonfirmasi.
  Berlaku s/d 21/12 16:48:50 WIB
  ```
  Baris `Berlaku s/d` dihilangkan bila API tidak mengirim waktu kedaluwarsa.
- Status tiket `TIKET.<id>` menampilkan status, nominal + kode unik = total, rekening, waktu dibuat, dan waktu selesai bila sudah sukses.
- Konfirmasi sukses tetap otomatis lewat webhook/rekonsiliasi pusat. Notifikasi mengikuti perilaku pusat yang ada untuk downline dan uplink, tanpa kata `ICS`.
- Kata `ICS` di seluruh balasan pusat yang terkait deposit wajib diganti kata netral.

#### Kubu penyewa

- `TIKET.<jmlh>`: membuat tiket deposit transfer bank. Rekening tujuan diambil dari pengaturan admin sesi. Tanpa PIN. Nominal minimal dan TTL mengikuti aturan penyewa yang berlaku. Balasan tiket bank wajib persis:
  ```
  Tiket dibuat pada Tanggal <dd/mm> <hh:mm:ss> WIB
  Silahkan Transfer Rp. <total>
  <BANK> <nomor rekening>
  A.N <nama pemilik>

  Jika 10 menit Saldo tidak bertambah silahkan lapor CS
  Ketik K.<pesan>
  Tiket Open jam 08.00 - 23.00
  ```
  Contoh:
  ```
  Tiket dibuat pada Tanggal 21/12 15:48:50 WIB
  Silahkan Transfer Rp. 55.123
  BANK 123456
  A.N Nama

  Jika 10 menit Saldo tidak bertambah silahkan lapor CS
  Ketik K.<pesan>
  Tiket Open jam 08.00 - 23.00
  ```
  Catatan: command `CS` dan `CS.<pesan>` dihapus total. Baris pada tiket memakai `Ketik K.<pesan>` karena `CS` tidak lagi dikenali.
- `QRIS.<jmlh>`: membuat tiket deposit QRIS. Gambar QRIS diambil dari pengaturan admin sesi; jika belum diatur, tolak dengan pesan yang berlaku. Tanpa PIN.
- `TIKET.<id>`: menampilkan status satu tiket milik pengirim, misalnya `TIKET.D0001`.
- `TIKET` tanpa argumen: menampilkan format atau tiket pending sesuai perilaku lama.
- `BATAL.TIKET`: membatalkan tiket deposit pending milik pengirim. Tanpa argumen membatalkan tiket pending yang ada atau menampilkan pilihan; opsional `BATAL.TIKET.<id>`. Tanpa PIN.
- `TDEP.<id>.<pin>`: admin sesi menandai tiket lunas dan menambah saldo mitra. Wajib PIN admin. Hanya di FORMAT9.

### 7.3 Downline dan Markup

- `DAFTAR.<nama>.<alamat>.<nohp>.<pin>`: mendaftarkan downline baru dengan markup umum 0. PIN adalah PIN pembuat. Alamat menggantikan field kota lama.
- `REG.<nama>.<alamat>.<nohp>.<markup>.<pin>`: mendaftarkan downline baru dengan markup umum sesuai nilai markup. PIN adalah PIN pembuat.
- `SD.<kodeRS>`: menampilkan nama, kode RS, upline, dan saldo downline langsung. Baris Level dihilangkan karena data level tidak tersedia.
  Contoh:
  ```
  Downline Anda Firnan Cell, ID RS0001, Upline ADM001, Saldo 213.932
  ```
- `LDL`: daftar downline langsung.
- `LDL.<kodeRS>`: daftar sub-downline milik kodeRS.
- `MARKUP.<kodeRS>.<markup>.<pin>`: mengubah markup umum downline langsung.
- `MP.<kodeRS>.<produk>=<markup>.<pin>`: menyetel markup produk untuk satu downline langsung. Menimpa MP2 dan markup umum untuk produk itu.
- `MP2.<produk>=<markup>.<pin>`: menyetel markup produk untuk semua downline langsung penyetel, sekaligus menjadi nilai bawaan bagi downline baru.
- `DELMP.<kodeRS>.<produk>.<pin>`: menghapus MP.
- `DELMP2.<kodeRS>.<pin>`: menghapus markup umum downline.
- `DELMP3.<produk>.<pin>`: menghapus MP2.
- `A.<kodeRS>.<pin>`: mengaktifkan downline.
- `NA.<kodeRS>.<pin>`: menonaktifkan downline.
- `RPIN.<kodeRS>.<pin>`: mereset PIN downline menjadi 1234. PIN di akhir adalah PIN pengirim. Target menerima pemberitahuan.
- `HAPUS.<kodeRS>.<pin>`: menghapus downline. Downline yang masih memiliki downline ditolak.
- `UN.<nama>.<pin>`: mengubah nama akun sendiri. Di pusat berlaku untuk uplink (data akun ICS) dan downline (data agen); di penyewa untuk agen.
- `GP.<pinlama>.<pinbaru>`: mengganti PIN akun sendiri. Urutan argumen adalah PIN lama lalu PIN baru. Di pusat berlaku untuk uplink (data akun ICS) dan downline (data agen); di penyewa untuk agen.

Semua aksi markup, aktivasi, reset, dan hapus hanya berlaku untuk downline langsung dari pengirim dan wajib PIN pengirim.

### 7.4 Transfer dan Topup

- `ADD.<kodeRS>.<jmlh>.<pin>`: transfer saldo ke downline langsung. Saldo pengirim berkurang, saldo penerima bertambah. Hanya pengirim yang merupakan upline langsung dari target.
- `TRANS.<kodeRS>.<jmlh>.<keterangan>.<pin>`: sama seperti `ADD` tetapi menyertakan keterangan transfer. Keterangan boleh mengandung spasi.
- `BATALTRANS.<kodeRS>.<jmlh>.<pin>`: membatalkan transfer terakhir dari pengirim ke kodeRS dengan nominal tersebut.
  - Hanya pengirim asal transfer yang boleh membatalkan.
  - Saldo penerima harus cukup; jika sudah terpakai dan tidak cukup, pembatalan ditolak.
  - Jika ada beberapa transfer dengan nominal sama, yang dibatalkan adalah transfer terakhir yang belum dibatalkan.
  - Saldo penerima berkurang dan saldo pengirim kembali bertambah.
- Di kubu pusat, uplink tidak memiliki saldo bot sehingga `ADD`, `TRANS`, dan `BATALTRANS` hanya dapat dijalankan oleh downline pusat untuk sub-downline-nya. Uplink pusat yang mencoba command tersebut menerima balasan penjelasan bahwa saldo bot tidak tersedia untuk uplink.
- Di kubu penyewa, admin sesi dan downline memiliki saldo bot; transfer berlaku dari pemilik saldo ke downline langsungnya.
- `TOPUP.<kodeRS>.<jmlh>.<pin>`: menambah saldo agen secara manual oleh admin sesi kubu penyewa. Wajib PIN admin. Target semua agen dalam jaringan sesi. Saldo admin tidak berkurang. Tercatat di `REK2` sebagai mutasi tambah saldo manual, lengkap dengan admin, target, jumlah, dan waktu.
- `TOPUP.<kodeRS>.<jmlh>`: menambah saldo agen secara manual oleh owner pusat. Tanpa PIN. Target semua agen dalam jaringan sesi pusat. Saldo owner tidak berkurang. Tercatat di `REK2`.
- `KSAL.<kodeRS>.<jmlh>.<pin>`: admin sesi kubu penyewa mengurangi saldo agen dalam jaringan sesi. Wajib PIN admin. Saldo target tidak boleh negatif. Tercatat di `REK2` sebagai mutasi kurang saldo manual.
- Owner pusat tidak memakai `KSAL`.

### 7.5 Laporan dan Komisi

- `LAP`: laporan transaksi 6 jam terakhir.
- `LAP.<tgl>`: laporan transaksi satu hari penuh untuk tanggal tersebut.
- Tanggal menerima format `DD`, `DD-MM-YYYY`, atau `DD/MM/YYYY`, dihitung dalam zona WIB.
  - `DD` berarti tanggal tersebut pada bulan dan tahun berjalan WIB. Contoh `LAP.17` = tanggal 17 bulan berjalan.
  - Tanggal tidak valid (misalnya `LAP.31` di bulan yang hanya 30 hari) ditolak dengan panduan format tanggal, tidak boleh jatuh ke laporan hari ini.
- Cakupan laporan mengikuti role yang sudah berlaku:
  - Kubu pusat uplink: seluruh jaringan di bawah uplink.
  - Kubu pusat downline: diri sendiri dan turunannya.
  - Kubu penyewa admin sesi: seluruh sesi.
  - Kubu penyewa mitra: diri sendiri dan turunannya.
- `REK`: laporan mutasi saldo lengkap.
- `REK.<tgl>`: mutasi saldo untuk tanggal tertentu.
- `REK2`: hanya mutasi manual (termasuk TOPUP dan KSAL), tiket deposit, dan transfer saldo. Transaksi produk tidak masuk `REK2`.
- Untuk uplink pusat yang tidak memiliki saldo bot, `REK` menampilkan riwayat transaksi jaringan dan deposit seperti perilaku lama, dengan filter tanggal baru; `REK2` menampilkan deposit dan transfer di jaringan tersebut.
- Format setiap baris `LAP` dan `LAP.<tgl>` wajib sama persis di kedua kubu:
  ```
  <kode>.<tujuan> Rp<harga> @<dd/mm hh:mm:ss> =<Sukses|Gagal>
  ```
- `LAP` tanpa header. `LAP.<tgl>` menampilkan header `Tgl. <dd/mm/yy>` di baris pertama sebelum daftar transaksi.
  Contoh `LAP.17-12-2026`:
  ```
  Tgl. 17/12/26
  XDA31.0877777777 Rp55.000 @17/12 15:48:50 =Sukses
  XDA31.08777777772 Rp55.000 @17/12 16:48:50 =Sukses
  XDA31.08777777773 Rp55.000 @17/12 17:48:50 =Sukses
  ```
  Aturan baris LAP:
  - Kode produk dan nomor tujuan dipisah titik.
  - Harga memakai awalan `Rp` tanpa spasi.
  - Waktu memakai format `@dd/mm hh:mm:ss` dalam WIB.
  - Status hanya `Sukses` atau `Gagal`.
  - Tidak ada akhiran kode agen dan tidak ada header ringkasan Omzet/Modal/Komisi.
  - Header `Tgl. DD/MM/YY` hanya muncul pada `LAP.<tgl>`, tidak pada `LAP`.
  - Jika jumlah baris melebihi batas satu pesan WA, baris boleh dipecah ke beberapa pesan, tetapi setiap baris tetap memakai format yang sama.
- Format baris mutasi `REK`/`REK.<tgl>`/`REK2` mengikuti contoh:
  ```
  19/12 07.10 Trx XDA31 -55.000 saldo 1.945.000
  19/12 08.00 Tiket deposit +500.000 saldo 2.445.000
  19/12 09.00 Transfer ke RS001 -100.000 saldo 2.345.000
  ```
- `TUKAR`: menukar semua komisi tersedia.
- `TUKAR.<jmlh>.<pin>`: menukar sebagian komisi.
  - Uplink pusat: komisi ditukar menjadi saldo ICS dengan mekanisme, fee, dan minimum yang sudah berlaku.
  - Downline pusat dan downline penyewa: komisi ditukar menjadi saldo bot tanpa minimum.
  - Admin sesi penyewa tidak memiliki komisi; `TUKAR` dan `TUKAR.<jmlh>.<pin>` ditolak dengan pesan tidak berhak.
  - Penukaran gagal tidak boleh mengurangi komisi.

### 7.6 Pengecekan Markup

Semua pengecekan hanya untuk downline langsung pengirim.

- `CEKMARKUP.<kodeRS>.<pin>`: menampilkan nama, kode, markup umum, dan saldo downline. Ada catatan bahwa markup umum belum tentu yang dipakai jika produk punya MP atau MP2. Baris Level dihilangkan.
  Contoh:
  ```
  Markup Downline
  Nama: Firnan Cell
  Kode: RS0001
  Markup Umum: 500
  Saldo: 213.932
  ```
- `CMP.<kodeRS>.<produk>.<pin>`: menampilkan markup efektif untuk produk tersebut sesuai prioritas MP > MP2 > markup umum, tidak dijumlahkan. Sertakan sumber markup (MP, MP2, atau markup umum), harga upline, dan harga downline. Kode produk harus persis.
  Contoh:
  ```
  Markup Produk
  Nama: Firnan Cell
  Kode: RS0001
  Produk: XDA31
  Markup: 500
  Harga Downline: 55.500
  ```
- `CMP.<kodeRS>.<pin>`: hanya menampilkan daftar markup MP per produk milik downline tersebut, bukan semua produk.
  Contoh:
  ```
  Semua Markup
  RS0001 Firnan Cell
  XDA31: 500
  XDA10: 300
  XL10: 250
  ```
- Jika data markup belum ada, balas `Tidak ada data. Saldo [saldo pengirim].`

### 7.7 Nomor Pengirim (Nomor Paralel)

- `AWA.<nomor>.<pin>`: menambahkan nomor pengirim/paralel. Perilaku sama dengan TNO lama.
- `HWA.<nomor>.<pin>`: menghapus nomor pengirim/paralel. Perilaku sama dengan HNO lama.
- `LIST`: daftar nomor pengirim milik akun. Format balasan wajib sama di kedua kubu:
  ```
  LIST <kode>-<nama>:
  <nomor utama>
  <nomor paralel 1>
  <nomor paralel 2>
  ```
  Contoh:
  ```
  LIST RS0001-Firnan Cell:
  087778787878
  08676867676
  ```
  - `<kode>` = kode agen/reseller milik pengirim; `<nama>` = nama akun pengirim.
  - Nomor utama di baris pertama, lalu nomor paralel satu per baris.
  - Nomor memakai bentuk lokal `08...`.
  - Tanpa PIN.

### 7.8 Command Admin Penyewa (FORMAT9)

- `TOPUP.<kodeRS>.<jmlh>.<pin>`: lihat 7.4.
- `KSAL.<kodeRS>.<jmlh>.<pin>`: lihat 7.4.
- `APIKEY.<key>`: menyimpan API key supplier milik sesi.
- `LPRDK`: daftar produk katalog sesi; tanpa markup general.
- `TPAY.<bank>.<no>.<a/n>`: menambah rekening deposit sesi.
- `HPAY.<bank>`: menghapus rekening deposit sesi.
- `TQRIS`: menyimpan gambar QRIS dari pesan/reply yang menyertai.
- `HQRIS`: menghapus metode QRIS.
- `TLIST`: daftar tiket deposit pending.
- `TDEP.<id>.<pin>`: konfirmasi tiket lunas dan kredit saldo mitra.

Command `TSAL` lama diganti oleh `TOPUP`. Command `MKP` dan `BTL.IDEPOSIT.PIN` lama dihapus; batal tiket memakai `BATAL.TIKET`.

### 7.9 Command Owner Pusat dan Super Admin (FORMAT10)

- `TOPUP.<kodeRS>.<jmlh>`: lihat 7.4, tanpa PIN.
- `WD`, `WD.MIN.<n>`, `WD.FEE.<n>`: lihat dan ubah setting tukar komisi uplink.
- `LAPPUSAT.<periode>`: laporan bot pusat per periode.
- `SESI`, `SESIBUAT.<id>.<nomoradmin>.<nomorwa>.<label>`, `SESION.<id>`, `SESIOFF.<id>`, `SESIHAPUS.<id>`, `LAPTRX.<id>.<periode>`, `STATUS`, `SESSIONS`, `RESTART.<id>`, `ENV`, `CMD`, `WEBREPORT`: command super admin yang sudah ada, disesuaikan ke format titik dan placeholder huruf kecil.

## 8. Penghapusan Teks "ICS"

- Semua balasan bot di kedua kubu tidak boleh menyebut "ICS".
- Gunakan kata netral: "owner", "admin", "saldo", "sesi", dan sebagainya.
- Filter balasan yang sudah ada tetap dipertahankan, ditambah audit seluruh string yang dikirim ke user.
- Berlaku juga untuk balasan ke owner/admin.

## 9. Perubahan Data dan Teknis

### 9.1 Parser

- Ganti parser command agar memisahkan field berdasarkan titik dan mempertahankan spasi di dalam field.
- Tetap dukung penggabungan titik ribuan sebelum pemisahan field.
- Tangani `K.` secara khusus dengan mengambil sisa teks mentah.
- Pertahankan jalur shorthand order spasi melalui parser order yang sudah ada.
- Command `TIKET.<id>` penyewa dikenali dari pola ID tiket (`D0001`), bukan dianggap nominal.

### 9.2 Markup

- Tambah penyimpanan MP per target agen dan produk.
- Gunakan penyimpanan MP2 yang ada (`agen_jaringan_markup`) dengan semantik prioritas baru.
- Ubah perhitungan harga di jalur pusat dan penyewa menjadi urutan MP > MP2 > markup umum.
- Hapus kontribusi `root.markup` dan `produk.markup` pada harga penyewa.
- Samakan perhitungan komisi/ancestors dengan aturan prioritas baru.
- Pastikan tampilan harga di `CH`, order, dan `CMP` memakai fungsi yang sama.

### 9.3 Mutasi dan Transfer

- Tambah pencatatan transfer untuk mendukung `BATALTRANS` (pengirim, penerima, nominal, keterangan, waktu, status batal).
- Tambah tipe mutasi untuk transfer, topup manual, dan kurang saldo manual agar bisa difilter di `REK2`.
- Semua operasi saldo harus atomik dalam transaksi database dan tidak boleh membuat saldo negatif.
- `REK2` mencakup tipe manual, tiket deposit, dan transfer; tipe transaksi produk dikecualikan.

### 9.4 Data untuk CEK

- `CEK.<nomor>` tidak memerlukan penyimpanan teks finalisasi; cukup field transaksi yang sudah ada: kode agen, kode produk, tujuan, status, SN, dan waktu dibuat.
- Pastikan jalur pusat dan penyewa menyimpan `sn` dan waktu dibuat sehingga format `@dd/mm/yy` dan `<kodeAgen> <produk>.<tujuan> <hh:mm> <Status> SN: <sn>` bisa direkonstruksi konsisten.
- Status transaksi yang belum final (queued/proses/diproses) dipetakan ke `Pending` dengan SN kosong.

### 9.5 Menu dan Routing

- Perbarui handler pusat dan penyewa agar mendaftarkan command baru dan menghapus alias lama.
- Menu FORMAT1-8 memakai sumber teks bersama; FORMAT2 memilih varian deposit berdasarkan kubu.
- Tambah FORMAT9 dan FORMAT10 dengan kontrol akses role.
- Footer FORMAT8 bersyarat role.
- Command admin/owner lama yang tidak ditampilkan di menu utama tetap tersedia di FORMAT9/FORMAT10.
- Routing owner multi-role harus memprioritaskan identitas yang tepat tanpa memblokir akses owner.
- `K.<pesan>` penyewa mempertahankan deteksi ID tiket deposit untuk penerusan konfirmasi ke admin.

### 9.6 File Terdampak

- `src/parse.js`: parser titik, ribuan, raw `K`, kompatibilitas order spasi.
- `src/db.js`: skema dan query markup MP/MP2/markup umum, harga, mutasi, transfer.
- `src/orders.js`: snapshot markup dan komisi penyewa.
- `src/icsuser/order.js`: markup dan komisi pusat.
- `src/icsuser/pricing.js`: perhitungan harga efektif.
- `src/icsuser/commands.js`: handler pusat, menu, laporan, transfer, topup, markup, pengecekan, deposit pusat.
- `src/icsuser/ledger.js`: mutasi dan data transfer.
- `src/commands/ppob.js`: menu penyewa, FORMAT9, footer FORMAT8.
- `src/commands/ppob-core.js`: handler penyewa, transfer, topup/ksal, markup, pengecekan, K, laporan.
- `src/commands/deposit.js`: tiket dan QRIS penyewa tanpa PIN, BATAL.TIKET, TDEP, admin deposit.
- `src/commands/supplier.js`: CEK, REK, produk, finalisasi.
- `src/handler.js`: routing owner multi-role, menu, hak akses FORMAT9/10, command admin.
- `src/icsuser/notify.js` dan string balasan lain: penghapusan kata "ICS".
- `test/*.test.js`: pembaruan dan penambahan test.

## 10. User Stories

### US-001: Menu FORMAT bertingkat

**Description:** Sebagai user, saya ingin menu FORMAT sampai FORMAT10 sesuai role dan kubu agar format command mudah dipahami.

**Acceptance Criteria:**
- [x] `FORMAT` menampilkan grup pertama tanpa judul dan diakhiri `lanjut FORMAT2`.
- [x] `FORMAT2` kubu pusat berisi `TIKET.<jmlh>.<bank>` dan `BATAL.TIKET`.
- [x] `FORMAT2` kubu penyewa berisi `TIKET.<jmlh>`, `QRIS.<jmlh>`, `TIKET.<id>`, dan `BATAL.TIKET`.
- [x] `FORMAT3` sampai `FORMAT8` sesuai teks dan sama untuk kedua kubu.
- [x] Placeholder memakai huruf kecil di dalam `<...>`, misalnya `<jmlh>`.
- [x] `FORMAT8` menampilkan footer `lanjut FORMAT9` untuk admin penyewa, `lanjut FORMAT10` untuk owner pusat, keduanya untuk owner yang juga admin, dan tanpa footer untuk user biasa.
- [x] `FORMAT9` hanya dapat diakses admin sesi penyewa dan berisi daftar command admin.
- [x] `FORMAT10` hanya dapat diakses owner pusat dan berisi command owner pusat dan super admin.
- [x] `BTL` order tidak muncul; `HAPUS` ada di FORMAT5; `TOPUP` tidak muncul di FORMAT1-8.
- [x] Test otomatis memverifikasi teks setiap grup dan footer bersyarat.

### US-002: Command lama dihapus

**Description:** Sebagai user, saya ingin command lama tidak lagi dikenali agar tidak ada perilaku ganda.

**Acceptance Criteria:**
- [x] Alias lama seperti MPN, LMPN, AKTIF, GPN, TNO, HNO, LNO, BTIKET, TSAL, MKP, CS, dan CS.pesan tidak lagi dikenali dengan perilaku lama.
- [x] Command baru di menu berfungsi di kedua kubu.
- [x] Command tak dikenal memberi saran format atau `Ketik FORMAT`.

### US-003: Prioritas markup

**Description:** Sebagai pengelola jaringan, saya ingin MP menang atas MP2 dan markup umum agar harga sesuai kesepakatan.

**Acceptance Criteria:**
- [x] MP menang atas MP2 dan markup umum untuk produk dan downline yang sama.
- [x] MP2 menang atas markup umum.
- [x] Markup umum dipakai jika MP dan MP2 tidak ada.
- [x] Nilai markup tidak dijumlahkan untuk satu edge dan satu produk.
- [x] Penjumlahan tetap terjadi antar level rantai.
- [x] Test unit mencakup ketiga jenis markup dan fallback setelah hapus.

### US-004: Daftar dan registrasi downline

**Description:** Sebagai uplink/admin, saya ingin mendaftarkan downline dengan atau tanpa markup umum.

**Acceptance Criteria:**
- [x] `DAFTAR.nama.alamat.nohp.pin` membuat downline dengan markup umum 0 dan PIN pembuat terverifikasi.
- [x] `REG.nama.alamat.nohp.markup.pin` membuat downline dengan markup umum sesuai nilai.
- [x] Agen baru mendapat PIN 1234 dan pesan sambutan.
- [x] Spasi di nama dan alamat tidak memecah field.
- [x] PIN salah ditolak.

### US-005: Ubah dan hapus markup

**Description:** Sebagai uplink/admin, saya ingin mengatur dan menghapus markup downline.

**Acceptance Criteria:**
- [x] `MARKUP` mengubah markup umum downline langsung.
- [x] `MP.kodeRS.produk=nilai.pin` menyetel MP.
- [x] `MP2.produk=nilai.pin` menyetel MP2 untuk semua downline langsung dan downline baru.
- [x] `DELMP`, `DELMP2`, dan `DELMP3` menghapus jenis masing-masing dan fallback berjalan.
- [x] Hanya downline langsung yang bisa menjadi target.
- [x] PIN pengirim diverifikasi.

### US-006: Transfer saldo dan batal transfer

**Description:** Sebagai agen dengan saldo bot, saya ingin transfer saldo ke downline langsung dan membatalkan transfer yang salah.

**Acceptance Criteria:**
- [x] `ADD` dan `TRANS` mengurangi saldo pengirim dan menambah saldo penerima secara atomik.
- [x] Transfer ditolak jika target bukan downline langsung atau saldo tidak cukup.
- [x] `TRANS` menyimpan dan menampilkan keterangan transfer.
- [x] `BATALTRANS` hanya bisa dilakukan pengirim asal, membatalkan transfer terakhir dengan nominal yang sama, dan ditolak jika saldo penerima tidak cukup.
- [x] Di kubu pusat, uplink tidak dapat menjalankan ADD/TRANS/BATALTRANS.
- [x] Di kubu penyewa, admin dan downline yang punya saldo cukup dapat transfer ke downline langsung.
- [x] Test unit mencakup transfer sukses, gagal, batal sukses, dan batal ditolak.

### US-007: Topup dan koreksi saldo manual

**Description:** Sebagai owner pusat atau admin penyewa, saya ingin menambah saldo agen secara manual dan tercatat.

**Acceptance Criteria:**
- [x] `TOPUP.<kodeRS>.<jmlh>` di kubu pusat hanya bisa dijalankan owner pusat tanpa PIN.
- [x] `TOPUP.<kodeRS>.<jmlh>.<pin>` di kubu penyewa hanya bisa dijalankan admin sesi dengan PIN benar.
- [x] `KSAL.<kodeRS>.<jmlh>.<pin>` hanya untuk admin sesi penyewa, saldo target tidak negatif.
- [x] Saldo admin/owner tidak berkurang.
- [x] Target harus agen dalam jaringan sesi.
- [x] Mutasi TOPUP/KSAL tercatat di `REK2` dengan admin, target, jumlah, dan waktu.
- [x] User biasa ditolak.

### US-008: Laporan per tanggal dan rekap mutasi

**Description:** Sebagai agen, saya ingin laporan transaksi 6 jam terakhir, laporan per tanggal, dan mutasi lengkap atau khusus manual.

**Acceptance Criteria:**
- [x] `LAP` menampilkan transaksi 6 jam terakhir sesuai cakupan role.
- [x] `LAP.tgl` menerima `DD` (bulan/tahun berjalan WIB), `DD-MM-YYYY`, dan `DD/MM/YYYY` dalam WIB; tanggal tidak valid ditolak dengan panduan format dan tidak jatuh ke hari ini.
- [x] `LAP.tgl` menampilkan satu hari penuh dengan header `Tgl. <dd/mm/yy>` di baris pertama; `LAP` tanpa header.
- [x] Setiap baris `LAP` dan `LAP.tgl` di kedua kubu berformat `<kode>.<tujuan> Rp<harga> @<dd/mm hh:mm:ss> =<Sukses|Gagal>`, tanpa akhiran kode agen dan tanpa header ringkasan.
- [x] Waktu pada baris LAP memakai WIB.
- [x] `REK` menampilkan seluruh mutasi saldo; `REK.tgl` memfilter tanggal.
- [x] `REK2` hanya menampilkan mutasi manual, tiket deposit, dan transfer, bukan transaksi produk.
- [x] Format baris REK/REK2 mengikuti contoh tanggal jam keterangan nominal saldo.

### US-009: Tukar komisi

**Description:** Sebagai agen atau uplink, saya ingin menukar semua atau sebagian komisi.

**Acceptance Criteria:**
- [x] `TUKAR` menukar semua komisi tersedia.
- [x] `TUKAR.jumlah.pin` menukar nominal tertentu.
- [x] Uplink pusat mengikuti fee dan minimum yang berlaku; downline tanpa minimum.
- [x] Admin sesi penyewa ditolak dengan pesan tidak berhak.
- [x] Kegagalan tidak mengurangi komisi.

### US-010: Cek markup, saldo downline, dan status transaksi

**Description:** Sebagai uplink/admin, saya ingin memeriksa markup downline langsung, saldo downline, dan status transaksi terakhir suatu nomor.

**Acceptance Criteria:**
- [x] `SD` menampilkan nama, kode, upline, dan saldo tanpa baris Level.
- [x] `CEKMARKUP` menampilkan format sesuai contoh tanpa baris Level dan catatan prioritas.
- [x] `CMP` dengan produk menampilkan markup efektif, sumber, harga upline, dan harga downline.
- [x] `CMP` tanpa produk hanya menampilkan daftar MP per produk.
- [x] Data kosong dibalas `Tidak ada data. Saldo [saldo pengirim].`
- [x] `CEK.nomor` membalas dua baris: `@<dd/mm/yy>` lalu `<kodeAgen> <produk>.<tujuan> <hh:mm> <Status> SN: <sn>`, memakai WIB; Pending/Gagal tanpa SN; status sukses `Sukses`; jika tidak ada balas `Transaksi tidak ditemukan`.

### US-011: Komplain

**Description:** Sebagai user, saya ingin mengirim komplain ke owner pusat atau admin penyewa.

**Acceptance Criteria:**
- [x] `K.pesan` meneruskan seluruh sisa teks setelah titik pertama.
- [x] Di kubu pusat pesan dikirim ke owner pusat; di kubu penyewa dikirim ke admin sesi.
- [x] Di kubu penyewa, ID tiket deposit dalam pesan dideteksi dan statusnya disertakan ke admin.
- [x] Pesan dengan titik dan spasi tidak terpotong.
- [x] User mendapat konfirmasi pengiriman.

### US-012: Nomor pengirim

**Description:** Sebagai user, saya ingin menambah, menghapus, dan melihat nomor pengirim.

**Acceptance Criteria:**
- [x] `AWA` menambah nomor dengan perilaku TNO lama.
- [x] `HWA` menghapus nomor dengan perilaku HNO lama.
- [x] `LIST` menampilkan header `LIST <kode>-<nama>:` lalu nomor utama dan paralel satu per baris.
- [x] PIN diverifikasi.

### US-013: Owner multi-role

**Description:** Sebagai owner, saya ingin nomor owner dapat berperan sebagai owner penyewa, owner pusat, admin penyewa, dan uplink pusat.

**Acceptance Criteria:**
- [x] Owner tetap bisa menjalankan command super/owner lama.
- [x] Owner bisa menjalankan `TOPUP` tanpa PIN di sesi pusat dan command FORMAT10.
- [x] Owner dengan akun uplink OAuth bisa menjalankan command pusat sebagai uplink.
- [x] Owner sebagai admin penyewa bisa menjalankan `TOPUP` dengan PIN dan command FORMAT9.
- [x] Owner sebagai admin penyewa sekaligus owner pusat melihat FORMAT9 dan FORMAT10.
- [x] Routing tidak memblokir owner di sesi pusat.

### US-014: Deposit per kubu

**Description:** Sebagai user, saya ingin command deposit sesuai sistem kubu masing-masing.

**Acceptance Criteria:**
- [x] Kubu pusat: `TIKET.<jmlh>.<bank>` membuat tiket via API pusat, `TIKET.<id>` menampilkan status tiket berdasarkan refid pusat, dan `BATAL.TIKET` / `BATAL.TIKET.<id>` membatalkan tiket pending tanpa PIN.
- [x] Balasan sukses buat tiket pusat mengikuti gaya penyewa: Tanggal, Silahkan Transfer, rekening, A.N, baris kosong, lalu keterangan saldo bertambah otomatis dan masa berlaku; tanpa kata ICS.
- [x] Kubu penyewa: `TIKET.<jmlh>` dan `QRIS.<jmlh>` membuat tiket lokal tanpa PIN.
- [x] Kubu penyewa: `TIKET.<id>` menampilkan status tiket dan `BATAL.TIKET` / `BATAL.TIKET.<id>` membatalkan tiket pending tanpa PIN.
- [x] Kubu penyewa: QRIS ditolak jika admin belum mengatur gambar QRIS.
- [x] Admin penyewa: `TDEP.<id>.<pin>`, `TPAY`, `HPAY`, `TQRIS`, `HQRIS`, `TLIST` berfungsi.
- [x] Kubu pusat tidak menawarkan QRIS.

### US-015: Reset PIN dan akun

**Description:** Sebagai uplink/admin, saya ingin mereset PIN downline dan mengelola akun sendiri.

**Acceptance Criteria:**
- [x] `RPIN.<kodeRS>.<pin>` memverifikasi PIN pengirim dan mereset PIN target menjadi 1234.
- [x] Target menerima pemberitahuan reset PIN.
- [x] `UN.<nama>.<pin>` dan `GP.<pinlama>.<pinbaru>` bekerja di kedua kubu, termasuk uplink pusat.
- [x] PIN lama salah ditolak.

### US-016: Tanpa teks ICS

**Description:** Sebagai pemilik produk, saya ingin bot tidak menyebut nama "ICS" ke user mana pun.

**Acceptance Criteria:**
- [x] Pencarian string pada balasan bot tidak menemukan "ICS".
- [x] Berlaku untuk pusat, penyewa, owner, dan admin.
- [x] Test memverifikasi minimal command utama tidak mengandung "ICS".

## 11. Functional Requirements

- FR-1: Menu `FORMAT` sampai `FORMAT8` tersedia di kedua kubu; FORMAT2 memilih varian deposit sesuai kubu.
- FR-2: `FORMAT9` hanya untuk admin sesi penyewa dan `FORMAT10` hanya untuk owner pusat; footer FORMAT8 bersyarat role.
- FR-3: Command lama dihapus tanpa alias, kecuali nama command baru yang memang sama fungsinya.
- FR-4: Parser memisahkan field dengan titik, mempertahankan spasi, menggabungkan ribuan, mendukung `K.` raw, dan mendeteksi `TIKET.<id>`.
- FR-5: Order shorthand spasi tetap berjalan.
- FR-6: Harga per edge memilih satu markup dengan prioritas MP > MP2 > markup umum.
- FR-7: Harga antar level dijumlahkan dan komisi mengikuti markup edge masing-masing level.
- FR-8: MP disimpan per target downline dan produk; MP2 per penyetel dan produk; markup umum di agen.
- FR-9: `root.markup` dan `produk.markup` tidak lagi memengaruhi harga penyewa; `MKP` dan `TSAL` dihapus.
- FR-10: `DAFTAR` membuat markup umum 0; `REG` membuat markup umum sesuai input; PIN adalah PIN pembuat; PIN awal agen 1234.
- FR-11: `MARKUP`, `MP`, `MP2`, `DELMP`, `DELMP2`, `DELMP3` berfungsi di kedua kubu.
- FR-12: `ADD` dan `TRANS` memindahkan saldo ke downline langsung secara atomik; `TRANS` menyimpan keterangan.
- FR-13: `BATALTRANS` membatalkan transfer terakhir yang cocok oleh pengirim asal jika saldo penerima cukup.
- FR-14: `TOPUP` pusat oleh owner tanpa PIN; `TOPUP` penyewa oleh admin dengan PIN; `KSAL` hanya admin penyewa; keduanya target dalam jaringan sesi dan tercatat di `REK2`.
- FR-15: Uplink pusat tidak dapat memakai ADD/TRANS/BATALTRANS.
- FR-16: `SD`, `LDL`, `LDL.kodeRS`, `CEKMARKUP`, `CMP`, `CMP.kodeRS` sesuai format, tanpa baris Level, dan hanya untuk downline langsung.
- FR-17: `CEK.nomor` membalas `@<dd/mm/yy>` lalu `<kodeAgen> <produk>.<tujuan> <hh:mm> <Status> SN: <sn>` untuk transaksi terakhir nomor tujuan milik pengirim; status Sukses/Gagal/Pending, SN hanya untuk Sukses, waktu WIB dari waktu transaksi dibuat; tidak ditemukan dibalas `Transaksi tidak ditemukan`.
- FR-18: `K.pesan` diteruskan ke owner pusat atau admin penyewa; penyewa mempertahankan deteksi ID tiket deposit.
- FR-19: `LAP` 6 jam terakhir; `LAP.tgl` satu hari penuh dengan header `Tgl. <dd/mm/yy>` di baris pertama; tanggal menerima `DD` (bulan/tahun berjalan WIB), `DD-MM-YYYY`, atau `DD/MM/YYYY` dalam WIB; tanggal tidak valid ditolak dengan panduan format; cakupan per role; setiap baris LAP di kedua kubu berformat `<kode>.<tujuan> Rp<harga> @<dd/mm hh:mm:ss> =<Sukses|Gagal>` memakai WIB tanpa akhiran kode agen dan tanpa header ringkasan Omzet/Modal/Komisi.
- FR-20: `REK` mutasi lengkap; `REK.tgl` per tanggal; `REK2` hanya manual, tiket, transfer.
- FR-21: `TUKAR` dan `TUKAR.jumlah.pin` berfungsi; uplink minimum, downline tanpa minimum, admin penyewa ditolak; gagal tidak mengurangi komisi.
- FR-22: `A`, `NA`, `RPIN`, `HAPUS`, `UN`, `GP` berfungsi; `RPIN` reset target ke 1234; `GP` memakai urutan PIN lama lalu PIN baru; `UN`/`GP` berlaku untuk uplink pusat.
- FR-23: `AWA` menambah dan `HWA` menghapus nomor pengirim dengan perilaku TNO/HNO lama; `LIST` membalas `LIST <kode>-<nama>:` diikuti nomor utama dan nomor paralel satu per baris, tanpa PIN.
- FR-24: Kubu pusat: `TIKET.<jmlh>.<bank>` membuat tiket, `TIKET.<id>` cek status berdasarkan refid pusat, `BATAL.TIKET` / `BATAL.TIKET.<id>` batal tanpa PIN; balasan sukses gaya penyewa dengan keterangan konfirmasi otomatis; tanpa QRIS dan tanpa teks ICS.
- FR-25: Kubu penyewa: `TIKET.<jmlh>`, `QRIS.<jmlh>`, `TIKET.<id>`, `BATAL.TIKET` tanpa PIN; admin `TDEP`, `TPAY`, `HPAY`, `TQRIS`, `HQRIS`, `TLIST` berfungsi.
- FR-26: Owner `.env` dapat berperan ganda dan terhubung sebagai uplink lewat OAuth.
- FR-27: Tidak ada teks bot yang menyebut "ICS".
- FR-28: Semua operasi saldo atomik dan tidak menghasilkan saldo negatif.

## 12. Non-Goals

- Tidak menambah alias command lama.
- Tidak mengubah generator kode agen: tetap `ADM` + 3 digit untuk root/admin sesi dan `RS` + 4 digit untuk mitra/downline.
- Tidak menambah command baru di luar daftar final (FORMAT1-10).
- Tidak menyentuh frontend atau backend web ICS kecuali bila diperlukan untuk endpoint yang sudah ada.
- Tidak mengubah desain database di luar kolom/tabel yang dibutuhkan markup dan transfer.
- Tidak menyamakan paksa command yang memang berbeda fungsi antara pusat dan penyewa (contoh: deposit dan konfirmasi manual).
- Tidak mengubah perilaku command super/admin yang tidak terkait format, kecuali format argumen disesuaikan ke titik dan placeholder huruf kecil.

## 13. Pertimbangan Teknis

- Semua perhitungan harga harus memakai satu sumber logika yang sama untuk pusat dan penyewa agar tidak ada perbedaan `CH`, order, dan `CMP`.
- Perubahan parser berdampak ke semua command; test parser wajib mencakup ribuan, spasi, titik, `K.`, `TIKET.<id>`, dan order shorthand.
- Penghapusan `root.markup` dan `produk.markup` dari harga adalah perubahan besar pada kubu penyewa; test regresi komisi dan harga wajib dijalankan.
- Deposit pusat memakai API ICS dan konfirmasi otomatis; deposit penyewa memakai tabel deposit lokal dan konfirmasi admin; jangan mencampur jalur keduanya.
- Mutasi transfer dan topup/ksal harus membawa metadata admin/pengirim/penerima/keterangan untuk kebutuhan `REK2` dan audit.
- `CEK` memakai field transaksi yang sudah ada; pastikan `sn` dan `created_at` tersedia di jalur pusat dan penyewa.
- Data lama `agen.markup` dan `agen_jaringan_markup` tetap kompatibel dengan skema baru.

## 14. Metrik Keberhasilan

- Semua test lama yang relevan diperbarui dan lulus dengan `node --test "test/*.test.js"`.
- Setiap command di FORMAT1-FORMAT10 memiliki test atau verifikasi manual yang menunjukkan hasil sesuai spesifikasi.
- Tidak ada balasan bot yang mengandung string "ICS".
- Perhitungan harga MP, MP2, markup umum, dan penjumlahan antar level cocok dengan contoh pada PRD.
- Menu kedua kubu sesuai perbedaan yang disepakati: deposit pusat otomatis, deposit penyewa manual dengan TIKET dan QRIS.

## 15. Rencana Verifikasi

Kirim hasil tes berikut setelah implementasi:

- `FORMAT` sampai `FORMAT10` (termasuk footer FORMAT8 untuk admin dan owner, serta penolakan akses FORMAT9/10 bagi yang tidak berhak).
- `SAL` (tanpa PIN).
- `CH.<awalan produk>`.
- `DAFTAR` dan `REG` (termasuk pesan sambutan downline baru).
- Ubah markup: `MARKUP`, `MP`, `MP2`, `DELMP`, `DELMP2`, `DELMP3`.
- Transfer saldo: `ADD`, `TRANS`, `BATALTRANS`, `TOPUP` (pusat tanpa PIN, penyewa dengan PIN), `KSAL`.
- `SD`, `LDL`, `CEKMARKUP`, `CMP` produk, `CMP` semua.
- Laporan per tanggal: `LAP`, `LAP.tgl`, `REK`, `REK.tgl`, `REK2`.
- Tukar komisi: `TUKAR` dan `TUKAR.jmlh.pin` (termasuk penolakan admin penyewa).
- `CEK`, `K` (termasuk ID tiket D0001 di penyewa), `AWA`, `HWA`, `LIST`.
- `A`, `NA`, `RPIN`, `HAPUS`, `UN`, `GP`.
- Deposit pusat: `TIKET.<jmlh>.<bank>`, `TIKET.<id>` (refid pusat), `BATAL.TIKET`, `BATAL.TIKET.<id>`.
- Deposit penyewa: `TIKET.<jmlh>`, `QRIS.<jmlh>`, `TIKET.<id>`, `BATAL.TIKET`, `TDEP`, `TPAY`, `HPAY`, `TQRIS`, `HQRIS`, `TLIST`.
- Command FORMAT10: `WD`, `LAPPUSAT`, dan command super yang relevan.

## 16. Open Questions

- Apakah pesan `K.<pesan>` perlu disimpan di database untuk audit, atau cukup diteruskan ke owner/admin? Implementasi awal: diteruskan ke owner/admin; penyimpanan ditambahkan bila diperlukan.
- Untuk `CMP.<kodeRS>.<produk>.<pin>`, "harga upline" adalah harga jual di level pengirim, dan harga downline adalah harga upline ditambah markup edge terpilih. Perlu dikonfirmasi bila ada definisi lain saat implementasi.
- Jika ada beberapa nomor di `OWNERS`, apakah pesan `K` dari kubu pusat dikirim ke semua nomor owner atau hanya owner pertama? Implementasi awal: semua nomor `OWNERS`.
