// Thin client untuk kontrak tasks/api-contract-centralisasi-pusat-ics.md.
// Bot pusat tidak menyimpan saldo/komisi/ledger; modul ini hanya memanggil ICS.
import { randomUUID } from 'node:crypto'

const TIMEOUT_MS = 60_000

export class IcsApiError extends Error {
  constructor(message, { code = '', status = 0, payload = null } = {}) {
    super(message)
    this.name = 'IcsApiError'
    this.code = code
    this.status = status
    this.payload = payload
  }
}

export function joinUrl(base, path) {
  return `${String(base ?? '').replace(/\/+$/, '')}${path}`
}

function isOk(res, json) {
  return res.ok && json?.success !== false
}

function toError(res, json, text) {
  const code = json?.code ?? ''
  const msg = json?.message ?? json?.error ?? (text || `HTTP ${res.status}`)
  return new IcsApiError(msg, { code, status: res.status, payload: json })
}

// `auth` = { type: 'service' } | { type: 'user', token }.
// Service selalu membawa Authorization + X-Bot-Request-Id (kontrak 2.1).
async function call(baseUrl, path, { method = 'GET', body, auth, fetchImpl } = {}) {
  const doFetch = fetchImpl ?? auth?.fetchImpl ?? fetch
  const headers = {}
  if (auth?.type === 'service') {
    if (!auth.serviceKey) throw new IcsApiError('BOT_SERVICE_KEY belum diatur')
    headers.Authorization = `Bearer ${auth.serviceKey}`
    headers['X-Bot-Request-Id'] = auth.requestId ?? randomUUID()
  } else if (auth?.type === 'user') {
    if (!auth.token) throw new IcsApiError('Token pengguna tidak tersedia')
    headers.Authorization = `Bearer ${auth.token}`
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  const res = await doFetch(joinUrl(baseUrl, path), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    throw new IcsApiError(`Respons bukan JSON (HTTP ${res.status})`, { status: res.status })
  }
  if (!isOk(res, json)) throw toError(res, json, text)
  return json
}

function query(params = {}) {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue
    qs.set(k, String(v))
  }
  const s = qs.toString()
  return s ? `?${s}` : ''
}

const enc = encodeURIComponent

// Endpoint service (kontrak bagian 5) dan pengguna (bagian 6).
// Semua fungsi mengembalikan `data` mentah dari ICS; error dilempar sebagai
// IcsApiError supaya pemanggil bisa memetakan `code` ke pesan bot.
export function createIcsApi({ baseUrl, serviceKey, fetchImpl } = {}) {
  const svc = () => ({ type: 'service', serviceKey, fetchImpl })
  const usr = (token) => ({ type: 'user', token, fetchImpl })

  return {
    // ---- service ----
    resolve: (phones) =>
      call(baseUrl, '/api/bot/service/resolve', { method: 'POST', body: { phones }, auth: svc() }),
    createAccount: (body) =>
      call(baseUrl, '/api/bot/service/accounts', { method: 'POST', body, auth: svc() }),
    startActivation: (body) =>
      call(baseUrl, '/api/bot/service/activations', { method: 'POST', body, auth: svc() }),
    verifyActivation: (challengeId, otp) =>
      call(baseUrl, `/api/bot/service/activations/${enc(challengeId)}/verify`, {
        method: 'POST',
        body: { otp },
        auth: svc(),
      }),
    completeActivation: (challengeId, body) =>
      call(baseUrl, `/api/bot/service/activations/${enc(challengeId)}/complete`, {
        method: 'POST',
        body,
        auth: svc(),
      }),
    revokeToken: (body) =>
      call(baseUrl, '/api/bot/service/tokens/revoke', { method: 'POST', body, auth: svc() }),
    ownerBalance: (body) =>
      call(baseUrl, '/api/bot/service/owner/balance', { method: 'POST', body, auth: svc() }),
    ownerReports: (params) =>
      call(baseUrl, `/api/bot/service/owner/reports${query(params)}`, { auth: svc() }),
    ownerWdSettings: (params) =>
      call(baseUrl, `/api/bot/service/owner/wd-settings${query(params)}`, { auth: svc() }),
    ownerUpdateWdSettings: (body) =>
      call(baseUrl, '/api/bot/service/owner/wd-settings', { method: 'PUT', body, auth: svc() }),
    migrate: (body) =>
      call(baseUrl, '/api/bot/service/migrations/bot-pusat', { method: 'POST', body, auth: svc() }),

    // ---- pengguna ----
    me: (token) => call(baseUrl, '/api/bot/me', { auth: usr(token) }),
    updateMe: (token, body) => call(baseUrl, '/api/bot/me', { method: 'PATCH', body, auth: usr(token) }),
    changePin: (token, body) =>
      call(baseUrl, '/api/bot/me/pin', { method: 'POST', body, auth: usr(token) }),
    phones: (token) => call(baseUrl, '/api/bot/me/phones', { auth: usr(token) }),
    addPhone: (token, body) =>
      call(baseUrl, '/api/bot/me/phones', { method: 'POST', body, auth: usr(token) }),
    removePhone: (token, body) =>
      call(baseUrl, '/api/bot/me/phones/remove', { method: 'POST', body, auth: usr(token) }),
    downlines: (token, params = {}) =>
      call(baseUrl, `/api/bot/downlines${query(params)}`, { auth: usr(token) }),
    downline: (token, code) =>
      call(baseUrl, `/api/bot/downlines/${enc(code)}`, { auth: usr(token) }),
    registerDownline: (token, body) =>
      call(baseUrl, '/api/bot/downlines', { method: 'POST', body, auth: usr(token) }),
    downlineStatus: (token, code, body) =>
      call(baseUrl, `/api/bot/downlines/${enc(code)}/status`, { method: 'POST', body, auth: usr(token) }),
    deleteDownline: (token, code, body) =>
      call(baseUrl, `/api/bot/downlines/${enc(code)}`, { method: 'DELETE', body, auth: usr(token) }),
    resetDownlinePin: (token, code, body) =>
      call(baseUrl, `/api/bot/downlines/${enc(code)}/pin/reset`, { method: 'POST', body, auth: usr(token) }),
    markups: (token, code) =>
      call(baseUrl, `/api/bot/downlines/${enc(code)}/markups`, { auth: usr(token) }),
    setMarkup: (token, code, body) =>
      call(baseUrl, `/api/bot/downlines/${enc(code)}/markup`, { method: 'PUT', body, auth: usr(token) }),
    delMarkup: (token, code, body) =>
      call(baseUrl, `/api/bot/downlines/${enc(code)}/markup`, { method: 'DELETE', body, auth: usr(token) }),
    setProductMarkup: (token, code, productCode, body) =>
      call(baseUrl, `/api/bot/downlines/${enc(code)}/markups/${enc(productCode)}`, {
        method: 'PUT',
        body,
        auth: usr(token),
      }),
    delProductMarkup: (token, code, productCode, body) =>
      call(baseUrl, `/api/bot/downlines/${enc(code)}/markups/${enc(productCode)}`, {
        method: 'DELETE',
        body,
        auth: usr(token),
      }),
    setBulkMarkup: (token, productCode, body) =>
      call(baseUrl, `/api/bot/markups/bulk/${enc(productCode)}`, { method: 'PUT', body, auth: usr(token) }),
    delBulkMarkup: (token, productCode, body) =>
      call(baseUrl, `/api/bot/markups/bulk/${enc(productCode)}`, {
        method: 'DELETE',
        body,
        auth: usr(token),
      }),
    globalMarkup: (token) => call(baseUrl, '/api/bot/markups/global', { auth: usr(token) }),
    setGlobalMarkup: (token, body) =>
      call(baseUrl, '/api/bot/markups/global', { method: 'PUT', body, auth: usr(token) }),
    delGlobalMarkup: (token, body) =>
      call(baseUrl, '/api/bot/markups/global', { method: 'DELETE', body, auth: usr(token) }),
    prefixMarkups: (token) => call(baseUrl, '/api/bot/markups/prefix', { auth: usr(token) }),
    setPrefixMarkup: (token, prefix, body) =>
      call(baseUrl, `/api/bot/markups/prefix/${enc(String(prefix ?? '').trim().toUpperCase())}`, {
        method: 'PUT',
        body,
        auth: usr(token),
      }),
    delPrefixMarkup: (token, prefix, body) =>
      call(baseUrl, `/api/bot/markups/prefix/${enc(String(prefix ?? '').trim().toUpperCase())}`, {
        method: 'DELETE',
        body,
        auth: usr(token),
      }),
    products: (token, params = {}) =>
      call(baseUrl, `/api/bot/products${query(params)}`, { auth: usr(token) }),
    downlinePrice: (token, code, productCode) =>
      call(baseUrl, `/api/bot/downlines/${enc(code)}/price/${enc(productCode)}`, { auth: usr(token) }),
    order: (token, body) =>
      call(baseUrl, '/api/bot/trx', { method: 'POST', body, auth: usr(token) }),
    trxStatus: (token, refid) =>
      call(baseUrl, `/api/bot/trx/${enc(refid)}`, { auth: usr(token) }),
    trxLast: (token, destNumber) =>
      call(baseUrl, `/api/bot/trx/last${query({ dest_number: destNumber })}`, { auth: usr(token) }),
    trxList: (token, params = {}) =>
      call(baseUrl, `/api/bot/trx${query(params)}`, { auth: usr(token) }),
    depositMethods: (token) => call(baseUrl, '/api/bot/deposit/methods', { auth: usr(token) }),
    depositBankMethods: (token) => call(baseUrl, '/api/bot/deposit/bank-methods', { auth: usr(token) }),
    createDeposit: (token, body) =>
      call(baseUrl, '/api/bot/deposit', { method: 'POST', body, auth: usr(token) }),
    depositStatus: (token, refid) =>
      call(baseUrl, `/api/bot/deposit/${enc(refid)}`, { auth: usr(token) }),
    deposits: (token, params = {}) =>
      call(baseUrl, `/api/bot/deposits${query(params)}`, { auth: usr(token) }),
    cancelDeposit: (token, refid) =>
      call(baseUrl, `/api/bot/deposit/${enc(refid)}/cancel`, { method: 'POST', auth: usr(token) }),
    profitConvert: (token, body) =>
      call(baseUrl, '/api/bot/profit/convert', { method: 'POST', body, auth: usr(token) }),
    transfer: (token, body) =>
      call(baseUrl, '/api/bot/transfers', { method: 'POST', body, auth: usr(token) }),
    cancelTransfer: (token, body) =>
      call(baseUrl, '/api/bot/transfers/cancel', { method: 'POST', body, auth: usr(token) }),
    mutations: (token, params = {}) =>
      call(baseUrl, `/api/bot/mutations${query(params)}`, { auth: usr(token) }),
    reports: (token, params = {}) =>
      call(baseUrl, `/api/bot/reports/transactions${query(params)}`, { auth: usr(token) }),
    refresh: (refreshToken) =>
      call(baseUrl, '/api/bot/token/refresh', {
        method: 'POST',
        body: { refresh_token: refreshToken },
        auth: { type: 'none' },
        fetchImpl,
      }),
  }
}

// Instance default dari env. `getTokens/saveTokens` menghubungkan adapter ke
// link DB lokal (token terenkripsi). Access token di-refresh sekali saat 401.
export function icsApiFromEnv(env = process.env) {
  return createIcsApi({
    baseUrl: env.ICS_API_BASE || env.ICS_BASE_URL || 'https://api.ics-store.my.id',
    serviceKey: env.BOT_SERVICE_KEY || '',
  })
}

export function createUserSession({ api, tokens, saveTokens }) {
  let cur = tokens
  const clear = async () => {
    cur = null
    await saveTokens?.({ access_token: '', refresh_token: '', expires_in: 0 })
  }
  async function withToken(fn) {
    if (!cur?.access_token) throw new IcsApiError('Aktivasi bot belum selesai')
    try {
      return await fn(cur.access_token)
    } catch (err) {
      if (!(err instanceof IcsApiError) || err.status !== 401) throw err
      // Token sudah dicabut (mis. lewat web): jangan coba refresh, hapus sesi lokal.
      if (err.code === 'TOKEN_REVOKED' || !cur.refresh_token) {
        await clear()
        throw err
      }
      let fresh
      try {
        fresh = await api.refresh(cur.refresh_token)
      } catch (refreshError) {
        if (refreshError instanceof IcsApiError && refreshError.status === 401) await clear()
        throw refreshError
      }
      const d = fresh?.data ?? {}
      if (!d.access_token) throw err
      cur = { access_token: d.access_token, refresh_token: d.refresh_token, expires_in: d.expires_in }
      await saveTokens?.(cur)
      try {
        return await fn(cur.access_token)
      } catch (retryError) {
        if (retryError instanceof IcsApiError && retryError.status === 401) await clear()
        throw retryError
      }
    }
  }
  return { withToken, tokens: () => cur }
}

export const __test = { call, query }
