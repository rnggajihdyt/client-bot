import { stripSupplierLabel } from '../orders.js'

// Kata/label "ICS" hanya boleh muncul ke uplink. Untuk downline & asing semua
// balasan disaring. Dipakai handler pusat saat mengirim teks ke identitas non-uplink.
export function pusatReplyText(identity, text) {
  if (identity?.kind === 'uplink') return String(text ?? '')
  return stripSupplierLabel(text)
}
