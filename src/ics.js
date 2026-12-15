// Thin client for the ICS Store reseller API (supplier side of every BELI).
// Endpoints: GET /api/reseller/products, POST /api/reseller/trx, GET /api/reseller/trx/:refid.
const TIMEOUT_MS = 20_000

function join(base, path) {
  return `${String(base).replace(/\/+$/, '')}${path}`
}

async function call(baseUrl, apiKey, path, { method = 'GET', body } = {}) {
  const res = await fetch(join(baseUrl, path), {
    method,
    headers: {
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  let json
  try {
    json = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`ICS: respons bukan JSON (HTTP ${res.status})`)
  }
  if (!res.ok || json?.success === false) {
    const msg = json?.message ?? json?.error ?? `HTTP ${res.status}`
    throw new Error(`ICS: ${msg}`)
  }
  return json
}

// Supplier price is what we pay; `discount` is already included in `price` per
// the API sample, so modal = price.
export const ics = {
  products: (baseUrl, apiKey) => call(baseUrl, apiKey, '/api/reseller/products'),
  // Katalog publik (global, tanpa auth): satu tarikan untuk semua sesi.
  catalogPublic: (baseUrl, { apiKey } = {}) => call(baseUrl, apiKey ?? '', '/api/products?type=all'),
  order: (baseUrl, apiKey, { productCode, dest, refId }) =>
    call(baseUrl, apiKey, '/api/reseller/trx', {
      method: 'POST',
      body: { product_code: productCode, dest_number: dest, ref_id_custom: refId },
    }),
  status: (baseUrl, apiKey, refId) =>
    call(baseUrl, apiKey, `/api/reseller/trx/${encodeURIComponent(refId)}`),

  // ---- Bot Pusat (jalur /bot/*, JWT aud='bot') ----
  bot: {
    products: (baseUrl, token) => call(baseUrl, token, '/api/bot/products'),
    profile: (baseUrl, token) => call(baseUrl, token, '/api/bot/profile'),
    order: (baseUrl, token, { productCode, dest, refId, markupAmount }) =>
      call(baseUrl, token, '/api/bot/trx', {
        method: 'POST',
        body: {
          product_code: productCode,
          dest_number: dest,
          ref_id_custom: refId,
          markup_amount: markupAmount ?? 0,
          order_source: 'bot',
        },
      }),
    status: (baseUrl, token, refId) =>
      call(baseUrl, token, `/api/bot/trx/${encodeURIComponent(refId)}`),
    depositMethods: (baseUrl, token) => call(baseUrl, token, '/api/bot/deposit/methods'),
    depositBankMethods: (baseUrl, token) => call(baseUrl, token, '/api/bot/deposit/bank-methods'),
    createDeposit: (baseUrl, token, body) =>
      call(baseUrl, token, '/api/bot/deposit', { method: 'POST', body }),
    depositStatus: (baseUrl, token, refId) =>
      call(baseUrl, token, `/api/bot/deposit/${encodeURIComponent(refId)}`),
    cancelBankDeposit: (baseUrl, token, refId) =>
      call(baseUrl, token, `/api/bot/deposit/bank/${encodeURIComponent(refId)}/cancel`, { method: 'POST' }),
    deposits: (baseUrl, token) => call(baseUrl, token, '/api/bot/deposits'),
    // Tukar profit uplink jadi saldo ICS. `refid` WAJIB unik untuk idempoten.
    profitConvert: (baseUrl, token, { refid, amount }) =>
      call(baseUrl, token, '/api/bot/profit/convert', {
        method: 'POST',
        body: { refid, amount },
      }),
  },
}
