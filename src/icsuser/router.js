import { displayNohp } from '../utils.js'

// Gerbang sesi pusat (kubu pengguna). Mengembalikan keputusan rute untuk satu
// identitas. `proceed: true` → lanjut ke alur command; `proceed: false` →
// kirim `reply` lalu berhenti (teks persis sesuai PRD US-003).
export function routePusat({ identity }) {
  if (!identity) return { proceed: true }

  switch (identity.kind) {
    case 'uplink':
    case 'downline':
      return { proceed: true }

    case 'uplink-inactive':
      return { proceed: false, reply: 'Hubungi owner ICS' }

    case 'downline-inactive':
      return { proceed: false, reply: 'Status mitra anda sedang nonaktif' }

    case 'tenant-admin': {
      const t = identity.tenant
      const bot = displayNohp(t.pairing_phone || t.wa_nohp || '')
      return {
        proceed: false,
        reply: `Ini bot pusat. Gunakan bot toko Anda${bot ? ` (nomor ${bot})` : ''}`,
      }
    }

    default:
      return { proceed: false, reply: 'Anda bukan mitra kami' }
  }
}
