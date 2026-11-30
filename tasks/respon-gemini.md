Secara keseluruhan, rancangan PRD ini **sangat matang dari sisi struktur dan batasan ruang lingkup**. Pemisahan kubu penyewa vs kubu pengguna, penggunaan *ledger hold* (`saldo_hold`), penyamaran antrean FIFO agar user tidak melihat error limit, serta daftar 22 pertanyaan ke agent ICS di §12 menunjukkan arsitekturnya sudah dipikirkan sampai level operasional.

Namun, ada **2 celah logika fatal pada model uang & status transaksi** yang perlu diperbaiki sebelum masuk tahap coding, plus beberapa catatan keamanan.

---

### 1. Celah Akuntansi: Komisi Downline Jadi "Uang Kosong" Saat `TUKAR`

Coba simulasikan angka dari contoh 3 level di §2:

* D3 deposit **10.000** → Saldo ICS U = **10.000**, Saldo bot D3 = **10.000**.
* D3 order (modal 5.000, markup U 1.000, D1 1.000, D2 1.000 → harga final **8.000**).
* Sesuai PRD, bot POST ke ICS dan memotong **8.000** dari Saldo ICS U:
* Sisa Saldo ICS U = **2.000** (selisih markup **3.000** masuk ke kas ICS/Owner).
* Sisa Saldo bot D3 = **2.000**.
* Profit U = **1.000** (aman, nanti ditarik dari kas ICS/Owner).
* Komisi D1 = **1.000**, Komisi D2 = **1.000**.



**Masalahnya muncul saat D1 dan D2 mengetik `TUKAR`:**

* Saldo bot D1 jadi **1.000**, Saldo bot D2 jadi **1.000**.
* Total saldo bot yang beredar di bawah U sekarang: `2.000 (D3) + 1.000 (D1) + 1.000 (D2)` = **4.000**.
* Padahal **Saldo ICS U tinggal 2.000**.

Saat D1 atau D2 belanja memakai saldo hasil `TUKAR`, order mereka akan gagal karena Saldo ICS U kurang 2.000—uang 2.000 tersebut masih tertahan di kas ICS karena sebelumnya dipotong penuh 8.000.

**Solusi yang bisa dipilih:**

* **Opsi A (Tetap potong 8.000 di ICS):** Saat downline menjalankan `TUKAR` komisi → saldo bot, bot **wajib menembak API transfer/top-up dari kas ICS ke Saldo ICS U** sebesar nominal yang ditukar. Jadi begitu D1/D2 menukar komisi, Saldo ICS U ikut naik dan saldo bot tetap 100% ter-backup.
* **Opsi B (ICS hanya memotong modal + profit U = 6.000, atau modal saja = 5.000):** Jika ICS hanya memotong **5.000** (modal), sisa Saldo ICS U adalah **5.000** (`2.000 D3 + 1.000 D1 + 1.000 D2 + 1.000 Profit U`). Semua saldo bot otomatis ter-backup tanpa perlu API transfer saat `TUKAR`, tapi konsekuensinya profit U sudah langsung berada di Saldo ICS U (tidak perlu fitur pindah profit → saldo ICS).

---

### 2. Risiko Pembagian Profit/Komisi Saat `POST Sukses` (Bukan `Final Sukses`)

Di US-004, US-005, dan §11 poin 10 tertulis:

> *"Saat POST ke ICS berhasil: hold direalisasikan, profit uplink + komisi downline dicatat."*

Pada sistem PPOB/top-up, respons `POST` berhasil (HTTP 200) biasanya baru berarti transaksi berstatus **PENDING / DIPROSES**, bukan **SUKSES**.

* **Skenario bahaya:** D3 order → `POST` sukses (status masih pending) → D1 langsung dapat komisi +1.000 → D1 langsung `TUKAR` dan belanja. Dua menit kemudian, webhook ICS masuk dengan status **GAGAL** (nomor tujuan salah / gangguan provider).
* Karena komisi sudah terlanjur dibagikan dan dipakai, kamu terpaksa melakukan *clawback* (penarikan ulang) yang justru bertentangan dengan keputusan terkunci di §11 poin 10 (*"tanpa penarikan ulang"*).

**Perbaikan:**

* **Saat enqueue:** Saldo bot D3 di-`held`.
* **Saat `POST` sukses (Pending):** Status antrean berubah jadi `in_flight` / `pending`, saldo bot D3 tetap `held` (jangan dilepas, jangan dicatat sebagai profit/komisi dulu).
* **Saat Webhook/Poll = `SUKSES` (Final):** Baru ubah hold menjadi `settled`, dan catat profit U + komisi D1/D2.
* **Saat Webhook/Poll = `GAGAL` (Final):** Ubah hold menjadi `released` (saldo D3 kembali), tanpa perlu menarik ulang profit/komisi apa pun.

---

### 3. Catatan Teknis & Keamanan Tambahan

* **Enkripsi Token OAuth di SQLite (US-001):** Sudah bagus `token_ref` tidak masuk log, tapi sebaiknya tambahkan syarat di AC bahwa `access_token` dan `refresh_token` wajib dienkripsi *at rest* (misal AES-256-GCM dengan key di `.env`). Jika file `.data/ics_users.sqlite` bocor, saldo ICS seluruh uplink tidak langsung bisa dikuras.
* **Race Condition Hold Kedaluwarsa (> 1 jam) di US-005:** Pastikan aturan *auto-release* hold > 1 jam **hanya berlaku untuk status `queued**` (belum pernah di-POST ke ICS). Jangan pernah *auto-release* order yang sudah `in_flight` (sudah terkirim ke ICS tapi webhook belum datang), karena kalau tiba-tiba transaksi sukses di belakang, bot rugi.
* **Proteksi Brute-Force PIN (US-007 & US-008):** Karena PIN dipakai untuk tarik dana dan tambah nomor paralel (`TNO`), tambahkan batas percobaan salah (misal salah 5x → kunci sementara 15 menit + notifikasi ke nomor utama).
* **Prioritas Pertanyaan §12:** Poin **#7** (apakah API order menerima nominal custom/harga final) dan **#15** (API transfer ke saldo ICS) adalah *blocker* paling krusial karena langsung menentukan apakah model uang di §2 bisa dieksekusi atau harus direvisi ke Opsi B.

Kalau mau, kita bisa langsung rapikan bagian §2 dan US-005 di draf PRD ini agar alur *state* hold dan akuntansi komisinya sinkron sebelum diserahkan ke agent ICS.