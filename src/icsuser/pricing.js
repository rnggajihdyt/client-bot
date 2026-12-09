import { getIcsDb } from './db.js'

// Harga Bot Pusat. `modal_bot` = `price` katalog /bot/products. Harga jual =
// modal_bot + Σ markup rantai. Markup rantai dipecah:
//   - markup uplink (root rantai) → profit U (dipotong keluar dari saldo ICS U)
//   - markup downline senior   → komisi (tetap di saldo ICS U sebagai alokasi)
// Pembeli tidak menyumbang markup untuk dirinya sendiri.

// `ancestors` = rantai senior pembeli, terdekat dulu, uplink terakhir.
// Setiap node: { kode, markup, isUplink? }. Node uplink wajib isUplink=true.
export function splitMarkup(ancestors = []) {
  let profitU = 0
  let komisi = 0
  const komisiDetail = []
  for (const a of ancestors) {
    const m = Math.max(0, Number(a?.markup) || 0)
    if (!m) continue
    if (a.isUplink) profitU += m
    else {
      komisi += m
      komisiDetail.push({ kode: a.kode, nominal: m })
    }
  }
  return { profitU, komisi, markupTotal: profitU + komisi, komisiDetail }
}

export function priceBreakdown(modalBot, ancestors = []) {
  const modal = Math.max(0, Number(modalBot) || 0)
  const split = splitMarkup(ancestors)
  return { modalBot: modal, ...split, hargaFinal: modal + split.markupTotal }
}

// Harga dari katalog bot + rantai. Mengembalikan status produk juga agar CH
// bisa memberi label [K]/[G] (stok 0 / gangguan).
export function resolveBotPrice(db, kode, ancestors = []) {
  const p = db.getBotKatalog(kode)
  if (!p) return { ok: false, error: 'produk tidak ditemukan' }
  return { ok: true, produk: p, ...priceBreakdown(p.harga_modal, ancestors) }
}

// Snapshot rantai saat order: simpan kode+markup+peran agar pembagian profit/
// komisi tidak berubah bila markup diubah kemudian (PRD US-004/US-006).
export function snapshotChain(ancestors = []) {
  return ancestors.map((a) => ({
    kode: String(a.kode ?? ''),
    markup: Math.max(0, Number(a.markup) || 0),
    is_uplink: a.isUplink ? 1 : 0,
  }))
}
