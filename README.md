# bot_client

Bot PPOB WhatsApp multi-session production-ready, dibangun di atas [`zapo-js`](https://zapo.to). Satu proses Node memegang banyak nomor WhatsApp: satu **bot pusat** (owner/super admin) dan banyak **bot admin** (satu per toko/session). Semua state di SQLite — kredensial WhatsApp, agen, produk, transaksi — sehingga restart tidak pernah meminta pairing ulang.

**Arsitektur singkat**

```
                    ┌────────────────────────── satu proses Node ──────────────────────────┐
                    │                                                                      │
  Nomor pusat  ◄────┤  WaClient "pusat"   ── DB .data/sessions/pusat.sqlite                 │
  (OWNERS)          │        ▲                                                             │
                    │        │  SESIBUAT / SESION / SESIHAPUS / LAPTRX / STATUS / RESTART   │
  Nomor toko A ◄────┤  WaClient "tokoku"  ── DB .data/sessions/tokoku.sqlite  ── admin toko │
  Nomor toko B ◄────┤  WaClient "toko2"   ── DB .data/sessions/toko2.sqlite   ── admin      │
                    │                                                                      │
                    │  webhook server :8080  ◄── ICS callback (sukses/gagal + SN)           │
                    │  poller 60s          ─── jaring pengaman transaksi pending           │
                    └──────────────────────────────────────────────────────────────────────┘
```

- Multi-session: satu proses, banyak akun WA, DB terpisah per session.
- Penyimpanan SQLite (kredensial auth + state signal + data PPOB persisten).
- Pairing via QR (terminal) **atau** kode 8 karakter (dikirim ke chat owner).
- Reconnect otomatis dengan backoff eksponensial + watchdog anti-flap.
- Registry perintah + parser (`CMD.args`), menu PPOB verbatim.
- Logging Pino (pretty di console).
- Supervisor opsional: restart saat crash + cycle restart tiap N jam.

## Persyaratan

- Node.js **22.13+** (`node:sqlite` bawaan, tanpa native addon).

## Instalasi

```bash
npm install
```

## Konfigurasi (env / `.env`)

| Var | Default | Keterangan |
|---|---|---|
| `OWNERS` | *(kosong)* | Nomor HP (digit, tanpa `+`) dipisah koma = **super admin**. Wajib diisi. Contoh: `OWNERS=6285642927473` |
| `DEFAULT_SESSION` | `owner` | Id sesi bootstrap (bot pusat / owner) saat registry masih kosong |
| `SESSIONS` | `DEFAULT_SESSION` | Daftar id sesi bootstrap (dipakai hanya saat registry kosong) |
| `COMMAND_PREFIX` | *(kosong)* | Prefix perintah. Kosong = tanpa prefix (semua teks = perintah, gaya bot-menu) |
| `PAIRING_PHONE` | *(kosong)* | Nomor WA default kalau session tidak punya nomor sendiri (fallback kode pairing) |
| `PAIRING_MODE` | `both` | `qr` \| `code` \| `both` (runtime: kode pairing per session; QR hanya fallback bootstrap) |
| `STORE_PATH` | `.auth/state.sqlite` | File SQLite kredensial WhatsApp **semua** session |
| `SESSION_DIR` | `.data/sessions` | DB PPOB per session: `<SESSION_DIR>/<sessionId>.sqlite` + `_registry.sqlite` |
| `SETTINGS_PATH` | `.auth/settings.json` | Setelan runtime per session (mis. prefix) |
| `AUTOREAD` | `false` | `true` = tandai pesan masuk sudah dibaca (centang biru) setelah jeda baca singkat |
| `HUMAN_MODE` | `normal` | Perilaku natural: `normal` (<500ms total baca+ketik, idle offline 2-5m, warm-up 2-5s, jitter reconnect) \| `fast` \| `off` (otomatis `off` di test) |
| `UNKNOWN_SENDER_MODE` | `always` | Nomor asing non-mitra (chat pribadi): `always` (balas "Anda bukan mitra kami") \| `once` (1x/24 jam) \| `ignore` (diam) |
| `IGNORE_GROUPS` | `true` | `true` = abaikan pesan grup (`@g.us`) secara diam-diam |
| `OWNER_PIN` | `1234` | PIN awal admin yang di-seed `SESIBUAT` (segera ganti via `GP`) |
| `LOG_LEVEL` | `info` | Level Pino |
| `WEBHOOK_BASE_URL` | *(kosong)* | Base URL publik bot, mis. `https://bot.example.com` — menyusun URL webhook yang diberikan ke ICS |
| `WEBHOOK_PORT` | `8080` | Port lokal server webhook (`POST /webhook/<token>/<sessionId>`) |
| `ICS_BASE_URL` | `https://api.ics-store.my.id` | Base URL API supplier ICS |
| `ICS_API_KEY` | *(kosong)* | Fallback API key ICS kalau session belum punya key sendiri |
| `PRODUCT_CACHE_TTL_SEC` | `60` | Cache TTL (detik) status & harga produk ICS untuk `CH`/`BELI` (single-flight refresh saat basi) |
| `SYNC_INTERVAL_MIN` | `15` | Interval cron auto-sync katalog produk ICS (menit); `0` = matikan cron |
| `REPORT_PORT` | `8090` | Port web report (read-only dashboard per session) |
| `REPORT_HOST` | `127.0.0.1` | Bind host web report |
| `REPORT_TOKEN` | *(kosong)* | Token query `?token=...` untuk web report. Kosong = hanya localhost. Wajib di-set kalau dibuka dari luar |
| `REPORT_BASE_URL` | *(kosong)* | Base URL publik untuk link report per user, mis. `https://report.example.com`. Kosong = `http://localhost:REPORT_PORT` (link hanya jalan di mesin bot) |
| `OWNER_REPORT_SESSION` | `owner` | Id session owner untuk link owner `/<KODE>/report` (tampilan admin penuh). Default `owner` |
| `CYCLE_HOURS` | `10` | (supervisor) restart proses tiap N jam; `0` = tanpa cycle restart |
| `WATCH_CHANGES` | `true` | (supervisor) auto-restart child saat `index.js`, `src/**`, atau `.env` berubah tanpa mereset uptime |

## Menjalankan

```bash
npm start              # langsung
npm run dev            # dev: restart saat file berubah
npm run start:safe     # produksi: lewat supervisor (auto-restart + cycle)
npm test               # seluruh test
```

## Uptime / auto-restart

`supervisor.js` menjalankan `index.js` sebagai child process:

- **Restart saat crash** — child mati → start ulang. Backoff 1s → 2s → 4s … maks 60s, kembali ke 1s kalau run terakhir sehat > 5 menit.
- **Auto-restart saat file berubah** — memantau `index.js`, `src/**`, dan `.env` (debounced 500ms, mengabaikan `.auth/`, `.data/`, `logs/`, `*.sqlite*`). Child dimatikan rapi lewat IPC agar koneksi & handle SQLite tertutup bersih lalu langsung di-start ulang tanpa backoff (`WATCH_CHANGES=false` untuk mematikan).
- **Uptime kontinu** — proses supervisor tetap hidup terus dan meneruskan `SUPERVISOR_STARTED_AT` ke child, sehingga `Uptime proses` di perintah `STATUS` tetap berjalan terus-menerus walau `index.js` mengalami reload/restart.
- **Cycle restart** — child di-restart tiap `CYCLE_HOURS` jam (default 10) agar memori/koneksi tidak menumpuk. Kredensial tersimpan, jadi tidak pairing ulang.
- **Log supervisor** — `logs/supervisor.log` selain console.
- `SIGINT`/`SIGTERM` diteruskan ke child supaya `disconnect()` sempat jalan rapi.

Supaya tetap hidup setelah terminal/SSH ditutup, jalankan sebagai service:

```bash
# Linux (systemd)
sudo tee /etc/systemd/system/wa-bot.service >/dev/null <<'EOF'
[Unit]
Description=WA PPOB bot
After=network-online.target

[Service]
WorkingDirectory=/opt/bot_client
ExecStart=/usr/bin/node supervisor.js
Restart=always
RestartSec=5
User=bot

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl enable --now wa-bot
```

Windows (PowerShell, [nssm](https://nssm.cc)):

```powershell
nssm install WABot "C:\Program Files\nodejs\node.exe" "supervisor.js"
nssm set WABot AppDirectory D:\code\bot_client
nssm start WABot
```

Di dalam proses juga ada pengaman tambahan:

- **Reconnect policy** — reconnect tanpa batas untuk sebab transien (`stream_error_*`, keepalive timeout, dsb.).
- **FATAL (tidak reconnect)** — `stream_error_replaced`, `stream_error_device_removed`, `stream_error_force_logout`, `failure_not_authorized`, `failure_banned`, `failure_locked`, `failure_bad_user_agent`, `primary_identity_key_change`. `stream_error_force_login` (515) **bukan** fatal.
- **Watchdog** — client yang tidak pernah stabil 3 menit sejak start di-rebuild dari nol; flap yang cepat tetap terakumulasi dan kena rebuild.

## Menyiapkan sesi dari nol

### 1) Bot pusat (owner) — pairing QR

Sesi pusat adalah sesi pertama dan tidak bisa dibuat lewat `SESIBUAT` (perintah itu butuh bot yang sudah hidup untuk menerima perintah). Bootstrap-nya lewat env:

1. Kosongkan data lama (hanya saat memulai benar-benar bersih):
   ```powershell
   Remove-Item -Recurse -Force .data\sessions      # DB PPOB + registry
   Remove-Item -Force .auth\state.sqlite*          # kredensial WA semua nomor
   ```
2. `.env`:
   ```
   OWNERS=6285642927473
   DEFAULT_SESSION=pusat
   ```
3. `npm run start:safe` → **QR muncul di terminal** → scan dari WhatsApp pusat: *Perangkat tertaut → Tautkan perangkat*.
4. Saat `auth_paired`, sesi otomatis terdaftar di registry sebagai sesi **owner** (label `Owner (QR)`, nomor WA bot tercatat dari `meJid`, tanpa admin toko) → start berikutnya resume kredensial, tanpa scan ulang.

Selama dipakai sebagai bot utama, sesi pusat tidak punya admin sendiri: perintah uang (`SAL`, `BELI`, …) dijawab menu/gate. Perintah owner (`STATUS`, `SESI`, `SESIBUAT`, `RESTART`, …) tetap jalan tanpa perlu baris agen di DB sesi.

### 2) Bot admin (per toko) — pairing kode

Dari nomor owner, chat **bot pusat**:

```
SESIBUAT.tokoku.628895560325.62856429274736[Toko Rangga]
```

- Format: `SESIBUAT.ID.NOMORADMIN.NOMORBOT[LABEL]`
- `ID` — huruf/angka/-/`_`, jadi nama DB + nama sesi.
- `NOMORADMIN` — WA admin toko; **wajib** dan **tidak boleh sama** dengan nomor bot. Prompt APIKEY & pesan onboarding dikirim ke nomor ini.
- `NOMORBOT` — WA yang akan dipairing sebagai bot toko; **wajib**, beda dari admin.
- Runtime langsung connect dan minta **kode 8 karakter**, dikirim balik ke chat owner:

  ```
  *Pairing tokoku*
  Nomor: 62856429274736
  Kode: ABCD-EFGH

  Buka WhatsApp di nomor itu → Perangkat tertaut → Tautkan dengan nomor telepon, lalu masukkan kode.
  ```

- Masukkan kode di WhatsApp nomor bot (kedaluwarsa ± beberapa menit; kalau mati, `RESTART.tokoku` memicu kode baru).
- Kode juga dikirim otomatis ke nomor admin sesi lewat sesi pusat, jadi tetap sampai walau koneksi sesi itu mati tepat setelah kode terbit (kode sama tidak diulang dalam 10 menit).
- Minta kode diulang dengan jeda menaik (15 dtk → 2 mnt, maks 6 percobaan) supaya tidak kena `429 rate-overlimit` dari WhatsApp saat permintaan beruntun.
- Sesi hanya boleh minta kode satu per satu (antrean global), dan kalau 429: jeda 5 → 15 → 30 menit, lalu putaran ditutup sampai ada `SESION` manual.
- Sesi yang perangkatnya dicabut ditandai status `pairing` di `SESI`: watchdog hanya membangunnya ulang tiap 15 menit (bukan 3 menit), dan admin dapat satu pesan peringatan (maks sekali per 30 menit). Taut ulang dengan `SESION.ID`, lalu masukkan kode yang dikirim.
- Kalau kode sudah kedaluwarsa **sekali** tanpa tertaut, sesi berhenti minta kode dan masuk status `pairing_hold` (watchdog tidak menyentuhnya). Bot mengirim pesan ke **nomor owner pusat** (`OWNERS`): "kirim `SESION.ID` saat siap"; admin minta kode lagi saat benar-benar siap, tidak dibanjiri kode.
- Sesi pusat (`owner`) dinyalakan paling dulu: ia yang mengantar kode sesi lain. Kalau pesan belum bisa terkirim (pusat belum terbuka), pesan ditunda dan dikirim begitu ada sesi yang terhubung; klien mana pun dipakai sebagai cadangan.
- Kalau nomor pusat sendiri yang lepas, tautkan pusat sendirian dulu (scan QR di log, karena pusat tanpa nomor admin), baru sesi lain menyusul satu per satu.
- Sesudah tertaut: DB sesi di-seed admin (kode `OWN01`, PIN `OWNER_PIN`), onboarding APIKEY otomatis dikirim ke nomor admin (lihat di bawah).

### 3) Adopsi sesi bootstrap lewat `SESIBUAT`

Baris registry `Bootstrap (QR)` (admin & nomor bot kosong) **diadopsi**, bukan ditolak: `SESIBUAT.pusat.6285642927473.6281230999[Pusat]` mengisi admin + nomor bot tanpa menyentuh kredensial — sesi tetap hidup, tidak pairing ulang. Berguna untuk menaikkan sesi pusat jadi sesi yang punya admin.

### 4) Onboarding supplier (APIKEY ICS)

Begitu sesi pertama kali connect — sesi baru maupun resume — bot mengirim prompt ke **nomor admin**:

1. Selama belum ada key valid: setiap pesan admin dijawab prompt API key (tanpa batas waktu). Hanya `format`/`format1`-`format10`/`all`/`menu`/`help`/`K` yang dilayani; perintah uang terkunci.
2. Admin kirim `APIKEY.<KEY>` (atau paste key hex 64 karakter langsung). Key **diuji dulu** ke `GET /api/reseller/products` — kalau ICS menolak, key tidak disimpan dan prompt diulang.
3. Key valid → tersimpan di DB sesi (`settings.ics_apikey`) + produk langsung tersinkron; bot mengirim **URL webhook** sesi.
4. Salin URL itu ke dashboard ICS → Webhook. Katalog produk selanjutnya otomatis tersinkron lewat cache TTL (`CH`/`BELI`) dan cron berkala (`SYNC_INTERVAL_MIN`).

> `WEBHOOK_BASE_URL` wajib bisa diakses publik oleh ICS (port → `WEBHOOK_PORT`). Token webhook acak 24 byte per sesi, stabil, disimpan di DB sesi.

## Perintah

Semua perintah case-insensitive. Field dipisah titik (`.`); spasi di dalam field (nama, alamat, keterangan) aman; nominal boleh pakai titik ribuan (`10.000`); `K.<pesan>` mengambil seluruh sisa teks setelah titik pertama apa adanya. Order shorthand spasi (`KODE TUJUAN`, `TUJUAN KODE`, multi baris, multi nomor) tetap jalan. Tanpa `COMMAND_PREFIX`, teks apa pun dianggap perintah; teks tak dikenal dibalas saran format (`Ketik FORMAT`).

Menu dua kubu: `FORMAT` sampai `FORMAT8` sama untuk fungsi yang sama (FORMAT2 beda blok deposit), `FORMAT9` hanya admin sesi kubu penyewa, `FORMAT10` hanya owner pusat/super admin. Placeholder memakai huruf kecil di dalam `<...>`.

### Perintah bersama (kedua kubu)

| Perintah | Format | Keterangan |
|---|---|---|
| `SAL` | `SAL` / `SAL.pin` | Saldo, komisi, dalam proses, terpakai hari ini. Uplink pusat: saldo dari API + komisi tersedia |
| `CH` | `CH.<awalan produk>` | Daftar harga per awalan kode/kategori (urut termurah) |
| `BELI` / langsung | `KODE.TUJUAN[.PIN]` / `TUJUAN.KODE` / multi baris / `BELI.KODE.TUJUAN[.PIN]` | Order ke supplier (bisa tanpa `BELI`, tanpa PIN, bolak-balik, multi baris/nomor); saldo ditahan, status `proses` sampai webhook/cron |
| `CEK` | `CEK.<nomor>` | Dua baris: `@<dd/mm/yy>` lalu `<kodeAgen> <produk>.<tujuan> <hh:mm> <Status> SN: <sn>` (WIB). Transaksi terakhir milik pengirim untuk nomor itu. Tidak ada: `Transaksi tidak ditemukan` |
| `K` | `K.<pesan>` | Teruskan komplain: kubu pusat ke semua nomor `OWNERS`, kubu penyewa ke admin sesi. Sisa teks mentah setelah titik pertama. Di penyewa, ID tiket (`D0001`) dideteksi dan statusnya disertakan ke admin |
| `DAFTAR` | `DAFTAR.<nama>.<alamat>.<nohp>.<pin>` | Daftar downline langsung dengan markup umum 0; PIN = PIN pembuat; agen baru dapat PIN `1234` + sambutan |
| `REG` | `REG.<nama>.<alamat>.<nohp>.<markup>.<pin>` | Sama seperti `DAFTAR` dengan markup umum sesuai input |
| `SD` | `SD.<kodeRS>` | Nama, kode, upline, saldo downline langsung (tanpa baris Level) |
| `LDL` / `LDL.<kodeRS>` | `LDL` | Daftar downline langsung / sub-downline milik kodeRS |
| `MARKUP` | `MARKUP.<kodeRS>.<markup>.<pin>` | Ubah markup umum downline langsung |
| `MP` | `MP.<kodeRS>.<produk>=<markup>.<pin>` | Setel markup produk untuk satu downline langsung (menang atas MP2 dan umum) |
| `MP2` | `MP2.<produk>=<markup>.<pin>` | Setel markup produk untuk semua downline langsung + downline baru |
| `DELMP` / `DELMP2` / `DELMP3` | `DELMP.<kodeRS>.<produk>.<pin>` / `DELMP2.<kodeRS>.<pin>` / `DELMP3.<produk>.<pin>` | Hapus MP / hapus markup umum downline / hapus MP2; harga fallback otomatis MP > MP2 > umum |
| `ADD` | `ADD.<kodeRS>.<jmlh>.<pin>` | Transfer saldo ke downline langsung (atomik) |
| `TRANS` | `TRANS.<kodeRS>.<jmlh>.<keterangan>.<pin>` | Transfer saldo + keterangan (keterangan boleh berspasi) |
| `BATALTRANS` | `BATALTRANS.<kodeRS>.<jmlh>.<pin>` | Batalkan transfer terakhir oleh pengirim asal dengan nominal sama; ditolak jika saldo penerima kurang. Di kubu pusat uplink ditolak (tanpa saldo bot) |
| `LAP` | `LAP` | Transaksi 6 jam terakhir sesuai cakupan role (admin sesi: seluruh sesi; uplink pusat: jaringan; downline: diri + turunan) |
| `LAP.<tgl>` | `LAP.17` / `LAP.17-12-2026` / `LAP.17/12/2026` | Satu hari penuh WIB, header `Tgl. <dd/mm/yy>`. Tanggal invalid ditolak dengan panduan format |
| `REK` / `REK.<tgl>` | `REK` / `REK.17-12-2026` | Mutasi saldo lengkap / per tanggal (baris `DD/MM HH.mm <keterangan> ±nominal saldo <saldo>` + `Saldo akhir ...`). Uplink pusat: format lama Beli/Refund + Deposit dengan filter tanggal |
| `REK2` | `REK2` | Hanya mutasi manual (`TOPUP`/`KSAL`), tiket deposit, dan transfer; transaksi produk tidak masuk |
| `TUKAR` / `TUKAR.<jmlh>.<pin>` | `TUKAR` | Tukar semua / sebagian komisi. Uplink pusat: ikut minimum + fee yang berlaku. Downline: tanpa minimum. Admin sesi penyewa ditolak |
| `CEKMARKUP` | `CEKMARKUP.<kodeRS>.<pin>` | Markup umum downline langsung (tanpa baris Level) |
| `CMP` | `CMP.<kodeRS>.<produk>.<pin>` / `CMP.<kodeRS>.<pin>` | Markup efektif + sumber + harga upline + harga downline / daftar semua MP. Data kosong: `Tidak ada data. Saldo <saldo pengirim>.` |
| `A` / `NA` | `A.<kodeRS>.<pin>` / `NA.<kodeRS>.<pin>` | Aktifkan / nonaktifkan downline langsung |
| `HAPUS` | `HAPUS.<kodeRS>.<pin>` | Hapus downline langsung (ditolak jika masih punya downline) |
| `RPIN` | `RPIN.<kodeRS>.<pin>` | Reset PIN downline ke `1234`; PIN di akhir adalah PIN pengirim; target diberi tahu |
| `UN` | `UN.<nama>.<pin>` | Ubah nama akun sendiri (pusat: uplink di data akun ICS atau downline di data agen) |
| `GP` | `GP.<pinlama>.<pinbaru>` | Ganti PIN akun sendiri (pusat berlaku juga untuk uplink) |
| `AWA` / `HWA` | `AWA.<nomor>.<pin>` / `HWA.<nomor>.<pin>` | Tambah / hapus nomor pengirim paralel |
| `LIST` | `LIST` | `LIST <kode>-<nama>:` lalu nomor utama + nomor paralel satu per baris, format lokal `08...`, tanpa PIN |

Aturan markup: harga per edge memilih satu markup dengan prioritas `MP` > `MP2` > markup umum (tidak dijumlah untuk edge yang sama); markup antar level rantai dijumlahkan. Komisi tiap level mengikuti markup edge masing-masing. `root.markup` dan `produk.markup` lama tidak lagi memengaruhi harga penyewa. Kode agen tidak berubah: `ADM001` untuk root/admin sesi, `RS0001` untuk mitra.

### Deposit

| Kubu | Perintah | Keterangan |
|---|---|---|
| Pusat | `TIKET.<jmlh>.<bank>` | Buat tiket transfer bank via API pusat (tanpa PIN) |
| Pusat | `TIKET.<id>` | Status tiket berdasarkan `refid` pusat (argumen bukan nominal / mengandung huruf) |
| Pusat | `BATAL.TIKET` / `BATAL.TIKET.<id>` | Batalkan tiket pending tanpa PIN |
| Penyewa | `TIKET.<jmlh>` | Buat tiket transfer bank lokal (tanpa PIN), ID pendek `D0001` + kode unik 3 digit |
| Penyewa | `QRIS.<jmlh>` | Buat tiket QRIS (tanpa PIN); ditolak jika admin belum mengatur gambar QRIS |
| Penyewa | `TIKET` / `TIKET.<id>` | Tampilkan format/pending / status tiket (`TIKET.D0001`) |
| Penyewa | `BATAL.TIKET` / `BATAL.TIKET.<id>` | Batalkan tiket pending tanpa PIN |

Kubu pusat tidak menawarkan QRIS; konfirmasi deposit otomatis lewat webhook/rekonsiliasi pusat. Balasan sukses tiket pusat mengikuti gaya penyewa (Tanggal, Silahkan Transfer, rekening, A.N, keterangan saldo bertambah otomatis, masa berlaku). Command lama `BTL`, `BTIKET`, `CS`, `CS.<pesan>` dihapus.

### Admin session (FORMAT9, khusus kubu penyewa)

| Perintah | Format | Keterangan |
|---|---|---|
| `TOPUP` | `TOPUP.<kodeRS>.<jmlh>.<pin>` | Tambah saldo agen dalam jaringan sesi; wajib PIN admin; saldo admin tetap; tercatat di `REK2` |
| `KSAL` | `KSAL.<kodeRS>.<jmlh>.<pin>` | Kurangi saldo agen dalam jaringan sesi; wajib PIN admin; saldo target tidak boleh negatif; tercatat di `REK2` |
| `APIKEY` | `APIKEY.<key>` | Simpan API key supplier (validasi dulu), balas URL webhook |
| `LPRDK` | `LPRDK` | Daftar produk + modal + markup + status supplier |
| `TPAY` | `TPAY.<bank>.<no>.<a/n>` | Tambah/ubah rekening deposit (banyak bank = baris berbeda di tiket) |
| `HPAY` | `HPAY.<bank>` | Hapus rekening deposit |
| `TQRIS` / `HQRIS` | `TQRIS` / `HQRIS` | Simpan (kirim gambar) / hapus gambar QRIS |
| `TLIST` | `TLIST` | Daftar tiket deposit pending (kode, mitra, nominal, kode unik, rekening, waktu) |
| `TDEP` | `TDEP.<id>.<pin>` | Konfirmasi tiket deposit lunas → saldo mitra bertambah + notifikasi |

### Owner pusat & super admin (FORMAT10, khusus `OWNERS`)

| Perintah | Format | Fungsi |
|---|---|---|
| `TOPUP` | `TOPUP.<kodeRS>.<jmlh>` | Tambah saldo agen dalam jaringan sesi pusat, tanpa PIN; saldo owner tetap; tercatat di `REK2` |
| `WD` / `WD.MIN.<n>` / `WD.FEE.<n>` | `WD` | Lihat / ubah setting minimum dan fee tukar komisi uplink |
| `LAPPUSAT` | `LAPPUSAT.<periode>` | Laporan bot pusat per periode (`HARI`/`BULAN`/`MINGGU`, `DD`, `YYYY-MM`, `MM-YYYY`, `YYYY-MM-DD`, `DD-MM-YYYY`, `DD/MM/YYYY`; kosong = hari ini). Rekap per akun + per downline. Juga dikirim otomatis ke semua `OWNERS` tiap tanggal 1 pukul 00.00 WIB untuk bulan lalu |
| `SESI` | `SESI` | Daftar session terdaftar + nomor WA + status |
| `SESIBUAT` | `SESIBUAT.<id>.<nomoradmin>.<nomorwa>.<label>` | Daftarkan session, seed admin, langsung connect + minta kode pairing; mengadopsi baris bootstrap |
| `SESION` / `SESIOFF` | `SESION.<id>` / `SESIOFF.<id>` | Nyala/matikan session (connect/disconnect tanpa restart proses). Sesi utama (owner) tidak boleh dinonaktifkan |
| `SESIHAPUS` | `SESIHAPUS.<id>` | Permanen: stop + hapus baris registry + DB sesi + kredensial WA. Sesi utama (owner) dilindungi |
| `LAPTRX` | `LAPTRX.<id>.<periode>` | Transaksi session mana pun |
| `STATUS` | `STATUS` | Uptime proses & OS, RSS/heap, RAM sistem, versi Node |
| `SESSIONS` | `SESSIONS` | Daftar session + status live |
| `RESTART` | `RESTART.<id>` | Connect ulang session; kode pairing baru dikirim kalau perlu |
| `ENV` | `ENV` | Ringkasan config aktif (nilai sensitif dimasking) |
| `CMD` | `CMD` | Semua perintah terdaftar |
| `WEBREPORT` | `WEBREPORT` | Link web report owner (saat ini dinonaktifkan sementara) |

Perintah owner bekerja dari **semua** sesi yang hidup dan tidak diblokir routing uplink/downline. Nomor `OWNERS` bisa berperan ganda: owner pusat, admin sesi penyewa, owner penyewa, dan uplink pusat lewat OAuth.

### Menu

`FORMAT` / `FORMAT1` sampai `FORMAT10` menampilkan grup menu sesuai kubu dan role. Footer `FORMAT8` bersyarat: `lanjut FORMAT9` untuk admin sesi penyewa, `lanjut FORMAT10` untuk owner pusat, keduanya untuk owner yang juga admin. `PRDK` & `SYNC` dihapus — katalog otomatis sinkron (cron + cache TTL). `LAPICS` sudah diganti `LAPPUSAT`; tidak ada balasan bot yang memuat teks "ICS".

## Alur transaksi (supplier ICS, async dua fase)

```
mitra: BELI.PULSA10.0812xxxx
  │
  ├─ 1. Saldo dipotong, trx disimpan status='proses',
  │     snapshot komisi tiap uplink disimpan di komisi_dibagikan
  ├─ 2. POST {ICS_BASE_URL}/api/reseller/trx  (product_code, dest_number, ref_id_custom = idTrx)
  │     ditolak langsung → status 'gagal', refund penuh, mitra diberi tahu
  │
  ├─ 3a. Webhook ICS → POST {WEBHOOK_BASE_URL}/webhook/<token>/<sessionId>
  │      { refid, status, kode_produk, nomor_tujuan, supplier_trxid, note }
  └─ 3b. Cron 60 dtk: pending > 60 dtk dicek GET /api/reseller/trx/:refid  (jaring pengaman)
         │
         ├─ success → status 'sukses', SN disimpan, komisi dibayar, mitra dinotifikasi
         └─ failed  → status 'gagal', harga_efektif direfund penuh
```

- Penyelesaian **selalu** lewat `src/orders.js:finalize()` — idempoten: `sukses` kedua diabaikan, baris terminal (`sukses`/`gagal`/`batal`) mengabaikan webhook telat.
- **Deposit kubu penyewa** (`src/commands/deposit.js`): mitra `TIKET.<jmlh>` atau `QRIS.<jmlh>` tanpa PIN → tiket lokal dengan **ID pendek `D0001`** dan **kode unik 3 digit** (total transfer = nominal + kode unik). Rekening diatur admin via `TPAY.<bank>.<no>.<a/n>`, dihapus via `HPAY.<bank>`, gambar QRIS via `TQRIS`/`HQRIS`. Mitra membatalkan dengan `BATAL.TIKET` / `BATAL.TIKET.<id>` (tanpa PIN); admin mengonfirmasi lunas dengan `TDEP.<id>.<pin>` → saldo bertambah, mutasi tercatat, notifikasi ke mitra. Satu tiket pending per mitra. Instruksi tiket memakai `Ketik K.<pesan>`; pesan `K` yang memuat ID tiket (mis. `D0001`) diteruskan ke admin beserta status tiket.
- **Deposit kubu pusat**: `TIKET.<jmlh>.<bank>` membuat tiket lewat API pusat, `TIKET.<id>` mengecek status berdasarkan `refid` pusat, `BATAL.TIKET` / `BATAL.TIKET.<id>` membatalkan tiket pending tanpa PIN. Konfirmasi sukses otomatis lewat webhook/rekonsiliasi pusat. Tidak ada QRIS.
- **Tidak ada pembatalan order**: order yang sudah `proses` hanya berakhir lewat webhook/poller (`sukses`/`gagal`). `BATAL.TIKET` hanya untuk tiket deposit, bukan order.
- **Anti order ganda per tujuan**: selama masih ada transaksi `proses` ke nomor tujuan yang sama (dinormalisasi `08…`/`628…`), order berikutnya ditolak lokal (`GAGAL. Tujuan masih diproses (ID)`) — tidak ada potong saldo, tidak ada POST ke supplier. Ini menahan retry transport WhatsApp maupun tap ganda. Tujuan lain tetap jalan.
- Komisi dibayar **hanya** saat `sukses`, sesuai snapshot saat order (markup diubah belakangan tidak memengaruhi trx lama). Admin **tidak memakai sistem komisi**: seluruh markup edge milik admin (`MARKUP` umum + `MP`/`MP2` yang dipasang admin ke downline langsungnya) masuk ke **Profit Admin** (`markup_admin`), sedangkan tiap markup pada level di bawahnya masuk sebagai **komisi** uplink masing-masing tanpa batas kedalaman (`Omzet = Modal + Profit Admin + Komisi Jaringan`).
- Harga efektif = `produk.harga_modal` (harga supplier) + jumlah markup tiap edge sepanjang rantai. Tiap edge memilih satu nilai dengan prioritas `MP` > `MP2` > markup umum. `root.markup` dan `produk.markup` lama tidak dipakai lagi.
- Buyer dinotifikasi via nomor tersimpan di `agen`; client offline hanya di-log — state tetap benar, `SAL`/`CEK` menunjukkan kebenarannya.
- **Format balasan seragam**: Respon transaksi (awal, batch, maupun webhook/poller) mengikuti format standar:
  `<Nama Produk> <KODE>.<TUJUAN> <STATUS>. <Keterangan/SN> Sal <saldo> @HH:MM`
  *(contoh: `XL AXIS Data 38Gb Reguler + Lokal XDA38.085731409131 GAGAL. Nomor tujuan salah. Sal 1.911.411 @14:19`)*
- **Sanitasi error supplier**: Pesan error teknis supplier (seperti kata "ICS" atau saldo operasional supplier habis) otomatis disanitasi menjadi pesan netral yang ramah untuk downline/uplink. Bila saldo supplier habis, sistem otomatis mengirimkan peringatan darurat ke nomor WhatsApp admin toko.

## Peran & data

| Peran | Siapa | Hak |
|---|---|---|
| **Super admin** | nomor di `OWNERS` | Kelola session, lihat transaksi semua session, status server, `LAPPUSAT`, `TOPUP` tanpa PIN. Tidak butuh jadi mitra. |
| **Admin session** | root di DB sesi (`senior_id IS NULL`), didaftarkan via `SESIBUAT` | Markup (`MARKUP`/`MP`/`MP2`), produk, downline, `LAP` seluruh session-nya, `TOPUP`/`KSAL` dengan PIN, menerima `K` |
| **Uplink** | anak langsung admin | Transaksi + `LAP` jaringannya sendiri |
| **Mitra** | downline | Transaksi, kelola downline-nya sendiri |

- **Nomor HP selalu bentuk lokal `08…`** — di balasan bot, DB, dan input. Nomor yang diketik `62…`/`8…` otomatis dinormalkan sebelum disimpan; pengiriman WhatsApp memakai `62…` di baliknya (`toJid`). Migrasi otomatis saat DB/registry dibuka, plus `node scripts/fix-nohp.mjs`.
- **DB terpisah per session** (`.data/sessions/<id>.sqlite`): tabel `agen`, `agen_nomor`, `produk`, `transaksi`, `mutasi`, `deposit`, `settings`. Tidak ada data yang bocor antar admin.
- **Registry** `.data/sessions/_registry.sqlite`: id, label, admin, nomor WA, status. Semua sesi di registry otomatis di-connect saat start.
- **Kredensial WA** `.auth/state.sqlite` satu file untuk semua session, dipisah per `sessionId`.
- Nomor paralel (`AWA`/`HWA`/`LIST`) membuat beberapa JID diakui sebagai mitra yang sama.
- Mitra nonaktif hanya bisa `SAL`/`format`/`all`/`menu`/`help` sampai diaktifkan ulang uplink.

## Penyesuaian

### Custom prefix saat runtime

```
!setprefix #
```

- Hanya `OWNERS` yang bisa; persist ke `SETTINGS_PATH`, bertahan restart; maks 3 karakter tanpa spasi.
- `COMMAND_PREFIX` kosong = tanpa prefix (default).

### Menambah perintah

Buat file di `src/commands/`, misal `src/commands/mycmd.js`:

```js
import { register } from './registry.js'

register({
  name: 'mycmd',
  description: 'What it does',
  async handler({ client, event, args }) {
    await client.message.send(event.key.remoteJid, `You said: ${args.join(' ')}`)
  },
})
```

Lalu import di `index.js`:

```js
import './src/commands/mycmd.js'
```

Selesai — tanpa mengubah core. Handler menerima `{ client, event, args, log, sessionId, mitra, isAdmin, isSuper, deactivated, db, prefix, owners }`.

### Helpers

- `src/helpers.js` — `sendButtons(client, jid, { text, footer, buttons })`, `sendMedia(client, jid, { type, media, mimetype, caption })`
- `src/utils.js` — `extractText`, `parseCommand`, `senderNumbers`, `normalizeNohp`, `markRead`

> Catatan: media tanpa processor ter-upload tapi bisa tanpa preview/dimensi. Pasang `@zapo-js/media-utils` + `ffmpeg` bila perlu media proper.

## Alat bantu (scripts)

| Script | Fungsi |
|---|---|
| `node scripts/inspect-store.mjs` | Lihat session id mana saja yang punya kredensial di `.auth/state.sqlite` |
| `node scripts/wipe-session-store.mjs <id>` | Hapus kredensial WA satu session (bot harus stop; file store terkunci) |
| `node scripts/fix-nohp.mjs` | Perbaikan satu kali nomor HP lama di DB |

## Web report

Dashboard read-only per session (sama seperti `LAP`, tapi lengkap): KPI omzet/profit/modal/komisi/deposit, grafik omzet harian, produk terlaris, uplink & komisi jaringan, tabel agen (saldo & performa), transaksi (filter status + pencarian + paging), deposit, dan mutasi.

**Siapa lihat apa** (scope = viewer + semua downline, kedalaman berapa pun):

- **Owner / super admin**: daftar semua sesi toko (sesi owner sendiri tidak muncul karena tidak punya agen). Pilih sesi → default viewer = admin root sesi itu; bisa ganti "Lihat sebagai" ke agen mana pun di sesi tersebut.
- **Admin toko** (agen root sesi): seluruh jaringan di bawahnya — omzet, profit, modal, komisi jaringan, uplink, tabel agen, transaksi/deposit/mutasi semua agen.
- **Mitra / downline (level mana pun, termasuk yang punya downline sendiri)**: **hanya dirinya sendiri**. Omzet & jumlah transaksi miliknya, deposit & mutasi saldonya, tanpa profit admin, modal, komisi jaringan, maupun uplink. Ini ditegakkan di server (bukan cuma disembunyikan di UI): angka profit/modal/komisi di-nol-kan dan daftar transaksi di-scope ke dirinya.

Parameter: `session`, `viewer` (kode agen), `from`, `to`, `token`.

**Link per user** (`SAL`/`LAP` menyertakan URL): `<REPORT_BASE_URL>/<KODE>/report` — kode 8 karakter, hash stabil dari kombinasi session + kode agen, jadi tidak ada `?session=`/`?viewer=` yang bisa melebarkan scope. Kode itu sendiri adalah kredensial: siapa pun yang pegang link melihat jaringan agen itu saja. Set `REPORT_BASE_URL` agar link bisa dibuka dari HP (mis. lewat tunnel/nginx yang meneruskan ke `REPORT_PORT`).

**Link owner** (`WEBREPORT` dari nomor owner mengirim URL ini): `<REPORT_BASE_URL>/<KODE>/report` dengan kode dari `reportCode(OWNER_REPORT_SESSION ?? 'owner', '')`. Dashboard-nya menampilkan sidebar berisi semua session toko (session `owner` tidak pernah muncul) dan membuka session terpilih dalam tampilan admin penuh — sama seperti admin toko itu melihat laporannya. Cukup set `REPORT_BASE_URL`; session `owner` dipakai otomatis (override lewat `OWNER_REPORT_SESSION`).

**Jalan dengan PM2**: `pm2 start ecosystem.config.json` (isi `.env` dibaca lewat `--env-file-if-exists=.env`). Lihat `pm2 logs bot-client`, `pm2 restart bot-client`, dan `pm2 save && pm2 startup` agar hidup lagi setelah reboot.

- Buka `http://127.0.0.1:8090` (default). `REPORT_PORT`/`REPORT_HOST` untuk ubah.
- Akses dari luar: set `REPORT_TOKEN`, lalu buka `http://host:8090/?token=<token>` (+ `&session=...&viewer=...` untuk scope tertentu).
- Owner: ketik `WEBREPORT` dari nomor owner → balasan berisi link `/<KODE>/report`. Link itu membuka dashboard dengan sidebar berisi **semua session toko** (session `owner` tidak pernah muncul); memilih satu session menampilkan laporannya persis seperti admin toko itu melihatnya. Butuh `REPORT_BASE_URL`.
- Multi owner: isi `OWNERS=628111,628222` — setiap nomor dapat **link sendiri** dari `WEBREPORT` (slot = nomornya). Mencabut satu owner cukup dengan menghapus nomornya dari `OWNERS`: link owner itu langsung mati, link owner lain tetap jalan.
- DB dibuka **read-only** — report tidak pernah mengubah/memigrasi data bot, aman jalan berdampingan dengan bot.
- API JSON: `/api/sessions`, `/api/viewers?session=`, `/api/report`, `/api/transaksi`, `/api/deposit`, `/api/mutasi` (semua terima `session`, `viewer`, `from`, `to`).
- UI: `web/report.html` (tanpa build step, tanpa dependency tambahan).

## Struktur

```
index.js                    entry: registry-only startup, webhook server, poller, graceful shutdown
supervisor.js               auto-restart + cycle restart + continuous uptime (npm run start:safe)
src/config.js               env config
src/store.js                store zapo bersama (SQLite) untuk semua session
src/registry.js             daftar session (id, admin, nomor WA, status) — _registry.sqlite
src/runtime.js              start/stop/rebuild session, pairing kode & QR, reconnect, watchdog
src/human.js                layer perilaku human-like (<500ms delay, typing, presence, jitter)
src/db.js                   per-session SQLite (agen/produk/transaksi/mutasi/settings) + openDb()
src/handler.js              pesan → auth gate → dispatch + perintah super admin
src/apikey.js               gate onboarding: validasi + simpan apikey ICS, prompt ke admin
src/ics.js                  client API ICS (products / trx / status)
src/orders.js               finalize transaksi: sukses (komisi) / gagal (refund), idempoten
src/webhook.js              server webhook ICS + cron poller pending
src/reportweb.js            server web report read-only (API /api/*) + agregasi laporan
src/reportcode.js           kode 8 karakter + URL report per user (SAL/LAP)
web/report.html             UI dashboard report (tanpa build step)
src/commands/registry.js    command map
src/commands/demo.js        ping / menu / help
src/menus.js                teks FORMAT1-10 bersama kedua kubu + footer bersyarat
src/commands/ppob.js        command menu FORMAT + guard role FORMAT9/FORMAT10
src/commands/ppob-core.js   SAL/CH/DAFTAR/REG/LDL/SD/MARKUP/MP/MP2/DELMP*/ADD/TRANS/BATALTRANS/TOPUP/KSAL/TUKAR/A/NA/RPIN/HAPUS/UN/GP/AWA/HWA/LIST/K/CMP
src/commands/deposit.js     TIKET/QRIS/BATAL.TIKET/TPAY/HPAY/TDEP/TLIST/TQRIS/HQRIS — tiket deposit lokal
src/commands/supplier.js    BELI/CEK/REK/REK2/APIKEY
src/icsuser/commands.js     command kubu pusat (uplink/downline/owner): SAL/CH/DAFTAR/REG/MARKUP/MP/SD/CEKMARKUP/CMP/ADD/TRANS/BATALTRANS/TOPUP/TUKAR/LAP/REK/REK2/TIKET/BATAL.TIKET/K/A/NA/RPIN/HAPUS/UN/GP/AWA/HWA/LIST
src/icsuser/deposit.js      tiket deposit bank pusat (API pusat) + status/batal
src/icsuser/oauth.js        OAuth uplink pusat (SSO + OTP + PIN), termasuk nomor OWNERS
src/icsuser/report.js       rekap LAPPUSAT per akun + downline, laporan otomatis bulanan
src/icsuser/ledger.js       skema order_queue/hold/komisi/profit kubu pusat
src/catalog.js              cache TTL + single-flight refresh (CH/BELI) + cron auto-sync supplier
src/commands/owner.js       STATUS/SESSIONS/RESTART/ENV/CMD (owner only)
src/commands/prefix.js      setprefix (owner only)
src/report.js               parseRange (HARI/BULAN/tanggal) untuk LAP/LAPPUSAT/LAPTRX
src/auth.js                 hash/verify PIN
src/money.js                format/parse rupiah (menolak nominal negatif)
src/parse.js                parser perintah PPOB: titik, ribuan, spasi, K. raw, TIKET.<id>, BATAL.TIKET
src/settings.js             setelan runtime per session (prefix)
src/helpers.js              send helpers (buttons/media)
src/utils.js                text/parse/format helpers
test/catalog.test.js        cache TTL, single-flight refresh, auto-sync cron
test/human.test.js          human-like behavior, delay budget <500ms, typing/presence
test/integration.test.js    end-to-end handler penyewa/owner + checklist PRD
test/icsuser-prd.test.js    end-to-end kubu pusat: markup, transfer, laporan, deposit, ICS
test/prd-parse-menus.test.js parser baru + teks FORMAT1-10 + command lama
test/ppob.test.js           parser & harga efektif (MP/MP2/umum)
test/pairing-flow.test.js   state machine pairing (auth_qr/re-arm)
test/runtime-reconnect.test.js  keputusan reconnect per close reason + watchdog
test/supervisor.test.js     supervisor file watcher & continuous uptime
test/utils.test.js          utilitas + self-check
test/webhook.test.js        webhook/token/finalize idempoten
```

## Pemecahan masalah

| Gejala | Sebab & langkah |
|---|---|
| Kode pairing tidak muncul ke chat owner | Sesi startup memang mencetak ke **log**, bukan chat (chat owner belum ada saat bootstrap). Cek log `Pairing <id> nomor ...` |
| Kode pairing salah/kedaluwarsa | `RESTART.ID` → kode baru. `auth_pairing_required` dengan `forceManual` otomatis minta ulang |
| Sesi terhapus masih membalas pesan | Kredensial lama nyangkut di store: `node scripts/wipe-session-store.mjs <id>` (bot stop dulu) |
| `session db remove failed` saat `SESIHAPUS` | File DB terkunci proses lain (Windows). Stop proses pemakai file, hapus manual |
| Sesi tidak hidup setelah restart | Cek `_registry.sqlite` (`node scripts/inspect-store.mjs` untuk kredensial). Startup hanya connect isi registry; env hanya dipakai saat registry kosong |
| Webhook ICS tidak sampai | `WEBHOOK_BASE_URL` harus publik; cek token & id di URL; cron poller tetap menyelesaikan pending ≤ 60 dtk kemudian |
| Bot admin = nomor admin sendiri | Ditolak sejak `SESIBUAT`. Sesi lama yang salah konfigurasi membalas peringatan salah konfigurasi di setiap pesan |
| `API key belum benar` berulang | Key memang ditolak ICS (uji nyata ke endpoint produk). Key salah tidak pernah tersimpan |

## Tests

```bash
npm test        # seluruh test (node:test)
```

207 test cases lulus 100%:
Cakupan: parser titik/ribuan/spasi/`K.` raw/`TIKET.<id>`/`BATAL.TIKET`, menu FORMAT1-10 + footer bersyarat, penghapusan command lama, markup MP > MP2 > umum per edge + penjumlahan antar level, DAFTAR/REG, transfer ADD/TRANS/BATALTRANS, TOPUP/KSAL, LAP/LAP.tgl/REK/REK.tgl/REK2, TUKAR sebagian/semua, SD/CEKMARKUP/CMP/CEK, A/NA/RPIN/HAPUS/UN/GP, AWA/HWA/LIST, deposit pusat (TIKET bank, TIKET.<id>, BATAL.TIKET) dan penyewa (TIKET/QRIS/TDEP/TPAY/HPAY/TQRIS/HQRIS/TLIST), `K` ke owner/admin, LAPPUSAT, tanpa teks "ICS", owner multi-role + OAuth uplink, gate apikey & onboarding, transaksi async + refund + idempoten webhook/poller, sanitasi error supplier, SESIBUAT, pairing/reconnect/watchdog, human-like, cache katalog, supervisor uptime.
