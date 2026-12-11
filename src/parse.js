// PPOB command parser: tokens may be separated by `.` or whitespace, case-insensitive.
// "BELI.PULSA10.0812.PIN" -> { cmd: 'beli', args: ['pulsa10','0812','pin'] }
export function parsePpob(text) {
  if (!text) return null
  let t = text.trim()
  if (!t) return null
  // Titik ribuan bukan pemisah argumen: "50.000" / "1.000.000" digabung dulu
  // agar nominal tak terpotong. Hanya grup 1-3 digit diikuti (.3digit)+ yang
  // digabung, jadi nomor telepon (>=4 digit awal, mis. 0812.345) tak tersentuh.
  t = t.replace(/\b\d{1,3}(?:\.\d{3})+\b/g, (m) => m.replace(/\./g, ''))
  const parts = t.split(/[.\s]+/).filter(Boolean)
  if (!parts.length) return null
  return { cmd: parts[0].toLowerCase(), args: parts.slice(1) }
}
