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
}
