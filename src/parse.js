// PPOB command parser baru: field dipisah titik, spasi aman di dalam field,
// titik ribuan digabung dulu, `K.` mengambil sisa teks mentah.
function mergeThousands(text) {
  return String(text ?? '').replace(/\b\d{1,3}(?:\.\d{3})+\b/g, (m) => m.replace(/\./g, ''))
}

export function parsePpob(text) {
  if (!text) return null
  const trimmed = String(text).trim()
  if (!trimmed) return null

  // K.<pesan>: seluruh sisa teks setelah titik pertama dipertahankan mentah.
  const k = trimmed.match(/^K\.([\s\S]*)$/i)
  if (k) {
    const rest = k[1]
    return { cmd: 'k', args: rest.trim() ? [rest] : [], rawArg: rest }
  }

  // Titik ribuan bukan pemisah field: "50.000" -> "50000" sebelum split.
  const t = mergeThousands(trimmed)
  const parts = t
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!parts.length) return null
  return { cmd: parts[0].toLowerCase(), args: parts.slice(1) }
}

export { mergeThousands }
