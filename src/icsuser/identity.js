import * as registry from '../registry.js'
import { normalizeNohp } from '../utils.js'

// Resolusi identitas pengirim di sesi pusat. Urutan prioritas:
//   1. uplink ICS (wa_nohp + nomor paralel) — paling kuat
//   2. downline (agen di DB sesi pusat)
//   3. admin tenant (nomor admin session lain di registry)
//   4. asing
export function resolvePusatIdentity({ icsDb, sessionDb, numbers }) {
  const list = numbers.map((n) => String(n ?? '').replace(/\D/g, '')).filter(Boolean)
  if (!list.length) return { kind: 'foreign' }

  if (icsDb) {
    for (const n of list) {
      const u = icsDb.findByNohp(n)
      if (u) return { kind: u.aktif ? 'uplink' : 'uplink-inactive', user: u, nohp: normalizeNohp(n) }
    }
  }

  if (sessionDb) {
    for (const n of list) {
      const a = sessionDb.findAgenByNohp(n)
      if (a) return { kind: a.aktif ? 'downline' : 'downline-inactive', agen: a, nohp: normalizeNohp(n) }
    }
  }

  const tenant = findTenantByAdmin(list)
  if (tenant) return { kind: 'tenant-admin', tenant }

  return { kind: 'foreign' }
}

// Resolusi identitas versi centralisasi: sumber kebenaran ICS lewat service
// auth POST /api/bot/service/resolve. Tidak membaca `agen` lokal.
export async function resolvePusatIdentityIcs({ api, numbers }) {
  const list = numbers.map((n) => normalizeNohp(n)).filter(Boolean)
  if (!list.length) return { kind: 'foreign' }
  const res = await api.resolve(list)
  const matches = res?.data?.matches ?? []
  const m =
    list.map((phone) => matches.find((candidate) => normalizeNohp(candidate.phone) === phone)).find(Boolean) ?? matches[0]
  if (!m) {
    const tenant = findTenantByAdmin(list)
    return tenant ? { kind: 'tenant-admin', tenant } : { kind: 'foreign' }
  }
  const base = {
    user: m,
    userId: m.user_id,
    nohp: normalizeNohp(m.phone),
    match: m,
  }
  if (m.is_active === false || Number(m.verif) !== 1) return { kind: 'account-inactive', ...base }
  if (m.network_status === 'inactive') return { kind: 'network-inactive', ...base }
  if (m.bot_activated === false || m.email_set === false) return { kind: 'needs-activation', ...base }
  return { kind: 'user', ...base }
}

// Temukan session tenant yang nomor adminnya cocok. Sesi pusat (owner) tidak
// dianggap tenant. Admin dipakai, bukan pairing_phone/wa (itu nomor bot).
export function findTenantByAdmin(numbers) {
  const target = numbers.map((n) => String(n ?? '').replace(/\D/g, '')).filter(Boolean)
  if (!target.length) return null
  let sessions
  try {
    sessions = registry.listSessions()
  } catch {
    return null
  }
  for (const s of sessions) {
    if (registry.isOwnerSession(s)) continue
    const admin = String(s.admin_nohp ?? '').replace(/\D/g, '')
    if (admin && target.includes(admin)) return s
  }
  return null
}
