import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

// Token SSO ICS (JWT tanpa expiry) disimpan terenkripsi at-rest. `token_ref`
// yang dipersist = ciphertext AES-256-GCM, bukan token polos. Kunci dari env
// TOKEN_ENC_KEY (hex/base64, 32 byte). Bila kosong, turunkan dari ICS_API_KEY
// agar deploy lama tidak langsung pecah — tapi produksi wajib set kunci sendiri.
const ALGO = 'aes-256-gcm'

function keyFromSecret(secret) {
  return createHash('sha256').update(String(secret)).digest()
}

export function tokenKey(env = process.env) {
  const raw = env.TOKEN_ENC_KEY
  if (raw) {
    const buf = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64')
    if (buf.length === 32) return buf
    return keyFromSecret(raw)
  }
  return keyFromSecret(env.ICS_API_KEY ?? 'bot-pusat-dev-key')
}

// Reversible: token utuh dibutuhkan untuk memanggil ICS atas nama uplink.
export function encryptToken(token, key = tokenKey()) {
  if (!token) return ''
  const iv = randomBytes(12)
  const cipher = createCipheriv(ALGO, key, iv)
  const enc = Buffer.concat([cipher.update(String(token), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`
}

export function decryptToken(payload, key = tokenKey()) {
  if (!payload || !String(payload).startsWith('v1:')) return ''
  const [, ivB64, tagB64, dataB64] = String(payload).split(':')
  try {
    const decipher = createDecipheriv(ALGO, key, Buffer.from(ivB64, 'base64'))
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8')
  } catch {
    return ''
  }
}

// Log tidak butuh token, hanya penanda pendek untuk audit.
export function tokenFingerprint(token) {
  if (!token) return ''
  return createHash('sha256').update(String(token)).digest('hex').slice(0, 12)
}
