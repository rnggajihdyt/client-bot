// Sumber teks menu FORMAT1-10 bersama kedua kubu (PRD #6).
const FORMAT1 = `Transaksi: <produk>.<nomor>.<pin>
Saldo: SAL.pin
Harga: CH.<awalan produk>
Cek Status: CEK.<nomor>
Komplain: K.<pesan>
lanjut FORMAT2`

const FORMAT2_PUSAT = `Tiket Deposit: TIKET.<jmlh>.<bank>
Cek Tiket: TIKET.<id>
Batal Tiket: BATAL.TIKET
Kode Referral: REF
Cek Status: CEK.<nomor>
Daftar Downline: DAFTAR.<nama>.<alamat>.<nohp>.<pin>
Daftar Downline+Markup: REG.<nama>.<alamat>.<nohp>.<markup>.<pin>
Saldo Downline: SD.<kodeRS>
Transfer Saldo: ADD.<kodeRS>.<jmlh>.<pin>
lanjut FORMAT3`

const FORMAT2_PENYEWA = `Tiket Deposit: TIKET.<jmlh>
Deposit QRIS: QRIS.<jmlh>
Cek Tiket: TIKET.<id>
Batal Tiket: BATAL.TIKET
Cek Status: CEK.<nomor>
Daftar Downline: DAFTAR.<nama>.<alamat>.<nohp>.<pin>
Daftar Downline+Markup: REG.<nama>.<alamat>.<nohp>.<markup>.<pin>
Saldo Downline: SD.<kodeRS>
Transfer Saldo: ADD.<kodeRS>.<jmlh>.<pin>
lanjut FORMAT3`

const FORMAT3 = `List Downline: LDL
Sub-Downline: LDL.<kodeRS>
Ubah Markup: MARKUP.<kodeRS>.<markup>.<pin>
Transfer+Keterangan: TRANS.<kodeRS>.<jmlh>.<keterangan>.<pin>
Batal Transfer: BATALTRANS.<kodeRS>.<jmlh>.<pin>
lanjut FORMAT4`

const FORMAT4 = `Lap Trx Terakhir: LAP
Lap Trx/Tgl: LAP.<tgl>
Lap Mutasi: REK
Lap Mutasi/Tgl: REK.<tgl>
Mutasi Manual/Tiket/Transfer: REK2
Tukar Semua Komisi: TUKAR
Tukar Komisi: TUKAR.<jmlh>.<pin>
lanjut FORMAT5`

const FORMAT5 = `Aktifkan Downline: A.<kodeRS>.<pin>
Nonaktifkan Downline: NA.<kodeRS>.<pin>
Reset PIN Downline: RPIN.<kodeRS>.<pin>
Hapus Downline: HAPUS.<kodeRS>.<pin>
Ubah Nama: UN.<nama>.<pin>
Pin: GP.<pinlama>.<pinbaru>
lanjut FORMAT6`

const FORMAT5_PUSAT = `Aktifkan Downline: A.<kodeRS>.<pin>
Nonaktifkan Downline: NA.<kodeRS>.<pin>
Reset PIN Downline: RPIN.<kodeRS>.<pin>
Ubah Nama: UN.<nama>.<pin>
Pin: GP.<pinlama>.<pinbaru>
lanjut FORMAT6`

const FORMAT6 = `Cek Markup Downline: CEKMARKUP.<kodeRS>.<pin>
Cek Markup Produk: CMP.<kodeRS>.<produk>.<pin>
Cek Semua Markup: CMP.<kodeRS>.<pin>
Ubah Markup Produk: MP.<kodeRS>.<produk>=<markup>.<pin>
Markup Semua Downline: MP2.<produk>=<markup>.<pin>
lanjut FORMAT7`

const FORMAT6_PUSAT = `Cek Markup Downline: CEKMARKUP.<kodeRS>.<pin>
Cek Markup Produk: CMP.<kodeRS>.<produk>.<pin>
Cek Semua Markup: CMP.<kodeRS>.<pin>
Ubah Markup Produk: MP.<kodeRS>.<produk>=<markup>.<pin>
Markup Semua Downline: MP2.<produk>=<markup>.<pin>
Markup Global: MG (lihat) | MG.<markup>.<pin>
Hapus Markup Global: DELMG.<pin>
MP2 Prefix: MP2F (lihat) | MP2F.<prefix>=<markup>.<pin>
Hapus MP2 Prefix: DELMP2F.<prefix>.<pin>
Prioritas: MP > MP2 produk > MP2 Prefix (prefix terpanjang) > Umum > Global. Global hanya ke downline langsung, tidak diwariskan.
lanjut FORMAT7`

const FORMAT7 = `Tambah WA: AWA.<nomor>.<pin>
Hapus WA: HWA.<nomor>.<pin>
List Pengirim: LIST`

const FORMAT8_BASE = `Hapus Markup: DELMP.<kodeRS>.<produk>.<pin>
Hapus Markup Umum: DELMP2.<kodeRS>.<pin>
Hapus Markup Produk: DELMP3.<produk>.<pin>`

const FORMAT9 = `Topup Saldo: TOPUP.<kodeRS>.<jmlh>.<pin>
Kurang Saldo: KSAL.<kodeRS>.<jmlh>.<pin>
API Key: APIKEY.<key>
List Produk: LPRDK
Rekening Deposit: TPAY.<bank>.<no>.<a/n>
Hapus Rekening: HPAY.<bank>
Simpan QRIS: TQRIS
Hapus QRIS: HQRIS
Daftar Tiket Pending: TLIST
Konfirmasi Deposit: TDEP.<id>.<pin>`

const FORMAT10 = `Topup Saldo: TOPUP.<kodeRS>.<jmlh>
Kurang Saldo: KSAL.<kodeRS>.<jmlh>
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
Link Web Report: WEBREPORT`

export const MENU_KEYS = ['format', 'format2', 'format3', 'format4', 'format5', 'format6', 'format7', 'format8', 'format9', 'format10']

export function formatText(key, { kubu = 'penyewa', adminPenyewa = false, ownerPusat = false } = {}) {
  const k = String(key ?? '').toLowerCase()
  if (k === 'format' || k === 'format1') return FORMAT1
  if (k === 'format2') return kubu === 'pusat' ? FORMAT2_PUSAT : FORMAT2_PENYEWA
  if (k === 'format3') return FORMAT3
  if (k === 'format4') return FORMAT4
  if (k === 'format5') return kubu === 'pusat' ? FORMAT5_PUSAT : FORMAT5
  if (k === 'format6') return kubu === 'pusat' ? FORMAT6_PUSAT : FORMAT6
  if (k === 'format7') return FORMAT7
  if (k === 'format8') {
    const foot = []
    if (adminPenyewa) foot.push('lanjut FORMAT9')
    if (ownerPusat) foot.push('lanjut FORMAT10')
    return foot.length ? `${FORMAT8_BASE}\n${foot.join('\n')}` : FORMAT8_BASE
  }
  if (k === 'format9') return adminPenyewa ? FORMAT9 : null
  if (k === 'format10') return ownerPusat ? FORMAT10 : null
  return null
}
