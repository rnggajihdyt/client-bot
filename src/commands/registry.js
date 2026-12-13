// Minimal command registry. Add a command = import its file + register it.
const commands = new Map()

export function register(command) {
  commands.set(command.name, command)
  return command
}

export function getCommand(name) {
  return commands.get(name)
}

export function listCommands() {
  return [...commands.values()].sort((a, b) => a.name.localeCompare(b.name))
}

// Levenshtein distance (jumlah edit) untuk cari command terdekat.
function levenshtein(a, b) {
  const s = String(a ?? '')
  const t = String(b ?? '')
  const m = s.length
  const n = t.length
  if (!m) return n
  if (!n) return m
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    const cur = [i]
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    prev = cur
  }
  return prev[n]
}

// Command terdekat dari `input` di antara `names`. null bila input kosong.
export function nearestCommand(input, names = []) {
  const q = String(input ?? '').trim().toLowerCase()
  if (!q) return null
  let best = null
  let bestD = Infinity
  for (const raw of names) {
    const name = String(raw).toLowerCase()
    const d = levenshtein(q, name)
    if (d < bestD) {
      bestD = d
      best = raw
    }
  }
  // Terlalu jauh (mis. ketik kalimat acak) → tak menyarankan apa pun.
  const limit = Math.max(2, Math.floor(q.length / 2))
  return bestD <= limit ? best : null
}

// Fallback guidance when a command isn't recognized.
export function unknownCommandText(prefix = '', input = '') {
  const near = nearestCommand(
    input,
    listCommands().map((c) => c.name)
  )
  const suggest = near
    ? `Mungkin maksud Anda: ${prefix}${near.toUpperCase()}`
    : `<${prefix}CH>.<KODEPRODUK> / ketik ${prefix ? `${prefix}FORMAT` : 'FORMAT'}`
  return `Format tdk dikenal.\nSaran :\n${suggest}`
}
