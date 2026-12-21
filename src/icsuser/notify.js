import { stripSupplierLabel } from '../orders.js'

// Semua balasan kubu pusat tidak boleh menyebut nama "ICS" ke siapa pun
// (termasuk uplink/owner). Filter label supplier tetap dipertahankan.
export function pusatReplyText(_identity, text) {
  return stripSupplierLabel(text)
}
