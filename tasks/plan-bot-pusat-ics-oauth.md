# Rencana Implementasi: Bot Pusat Pengguna ICS

Rujukan: `tasks/prd-bot-pusat-ics-oauth.md` (v6).

Urutan kerja disusun supaya tiap langkah bisa di-commit terpisah dan kubu penyewa tetap jalan. Langkah bertanda **[blokir]** butuh jawaban agent ICS dulu.

## Fase 0 — Pondasi tanpa ketergantungan ICS (bisa mulai sekarang)

**L0.1 DB global `ics_users`** (US-001)
- Modul `src/icsuser/db.js`: buka `.data/ics_users.sqlite`, tabel `ics_users` + `ics_user_nomor`, migrasi idempoten.
- Uplink **tanpa** kolom `saldo`/`komisi` (profit disimpan sebagai data markup).
- Test: buat → baca ulang → normalisasi `0…` → konflik unik ditolak.

**L0.2 Router pesan pusat** (US-003)
- `src/icsuser/router.js`: `resolveSender(nohp)` → `{ kind: 'uplink'|'downline'|'tenant'|'stranger' }`.
- Handler: asing → "Anda bukan mitra kami"; downline nonaktif → "Status mitra anda sedang nonaktif"; uplink nonaktif → "Hubungi owner ICS"; tenant → pesan arahan.
- Penyaring "ICS": boleh jalur uplink, dilarang jalur downline/asing.
- Test: 4 jenis pengirim + 2 status nonaktif + pembalasan asing + penyaring "ICS" per jalur.

**L0.3 Antrean FIFO persisten** (US-005) — tanpa pemanggilan ICS
- Tabel `order_queue` di DB sesi pusat; `enqueue`, `peekPerUplink`, `markDone`, `markFailed`.
- Tabel `saldo_hold` (hanya saldo downline); helper `saldoTersedia(agenId) = saldo - hold aktif`.
- Worker kerangka + heartbeat + restart worker + notif owner.
- Test: FIFO per uplink, restart mempertahankan antrean, heartbeat macet memicu notif, hold downline mengurangi saldo tersedia, hold dilepas saat gagal, hold kedaluwarsa 15 menit.

**L0.4 Pencatatan profit + komisi** (US-006, FR-22)
- Tabel profit uplink (data markup, dipotong keluar), terpisah dari `agen.saldo`/`agen.komisi`.
- Sub-ledger alokasi di atas saldo ICS U; helper catat profit + `addKomisi` downline sekali, dipanggil saat **final SUKSES**.
- Invarian: sub-ledger bot ≤ saldo ICS U.
- Test: order sukses final → profit tercatat + komisi downline naik, sub-ledger masih ≤ saldo U; order pending → belum dicatat; order gagal → tidak ada pencatatan.

**L0.5 Pengaturan tarik profit** (US-011)
- Setting `wd_min`, `wd_fee`; perintah owner `WDSET.MIN.NOMINAL`, `WDSET.FEE.NOMINAL`.
- Default `wd_min`/`wd_fee` menunggu keputusan owner (diatur nanti); test pakai nilai contoh.
- Rekening tarik: satu tersimpan per uplink, ganti tujuan per ajuan.
- Test: tolak di bawah minimum, biaya dipotong dari profit, ajuan lama tak terpengaruh.

## Fase 1 — [blokir] OAuth + transaksi dasar

**L1.1 OAuth client + callback** (US-002) — butuh #12 no.1–4
**L1.2 Transaksi web API** (US-004) — butuh #12 no.5–9, 11
**L1.3 Status order: webhook + poll** (US-004) — butuh #12 no.9

## Fase 2 — [blokir] Uang

**L2.1 Deteksi limit & antrean aktif** (US-005) — butuh #12 no.11 (pesan limit persis)
**L2.2 Komisi berjenjang + saldo downline** (US-006) — butuh #12 no.14, 18, 22
**L2.3 Pencairan profit (tarik rekening)** (US-007) — tanpa API ICS; pembayaran diproses owner. Butuh keputusan `wd_min`/`wd_fee`
**L2.4 Deposit downline via API ICS** (US-009) — butuh #12 no.16–18

## Fase 2b — Prasyarat mutlak

**[blokir] Nominal potong di API order** (#12 no.7, 7b, 18). Bot harus bisa menentukan potong = modal + profit, sementara markup komisi tidak dipotong (tetap di saldo U sebagai alokasi). Tanpa ini, akuntansi tidak seimbang. Jangan mulai Fase 2 sebelum ini jelas.

## Fase 3 — Pelengkap

**L3.1 Nomor paralel** (US-008)
**L3.2 Laporan manual + otomatis** (US-010)

## Aturan kerja

- Kubu penyewa tidak disentuh: semua kode baru di `src/icsuser/`.
- Tiap langkah: `node --test "test/*.test.js"` harus hijau sebelum commit, lalu push.
- Format balasan order tidak berubah; pakai `formatOrderStatus` / `settledText`.
- Label supplier ("ICS") tidak boleh muncul di balasan mana pun.

## Yang harus dikirim ke agent ICS sekarang

Ambil daftar #12 PRD (22 poin). Prioritas yang menahan Fase 1–2:
6 (field penanda bot), 7 (amount total + ref idempoten), 9 (endpoint status), 10 (webhook), 11 (pesan limit), 15 (API transfer profit), 16 (konfirmasi deposit).
