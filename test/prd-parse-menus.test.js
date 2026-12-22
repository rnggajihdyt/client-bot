import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parsePpob, mergeThousands } from '../src/parse.js'
import { formatText, MENU_KEYS } from '../src/menus.js'
import { isPusatCommand, listPusatCommandNames } from '../src/icsuser/commands.js'

test('parser: field titik, spasi aman, ribuan, K raw, TIKET id, BATAL.TIKET, tanggal', () => {
  const reg = parsePpob('REG.Budi Santoso.Jl Melati No 5.628123.500.1234')
  assert.equal(reg.cmd, 'reg')
  assert.deepEqual(reg.args, ['Budi Santoso', 'Jl Melati No 5', '628123', '500', '1234'])

  assert.deepEqual(parsePpob('TIKET.10.000.bca').args, ['10000', 'bca'])
  assert.deepEqual(parsePpob('ADD.RS0001.1.500.000.1234').args, ['RS0001', '1500000', '1234'])
  assert.deepEqual(parsePpob('MP.RS0001.PULSA10=1.500.1234').args, ['RS0001', 'PULSA10=1500', '1234'])
  assert.deepEqual(parsePpob('LAP.15-12-2026').args, ['15-12-2026'])
  assert.deepEqual(parsePpob('REK.17/12/2026').args, ['17/12/2026'])

  const k = parsePpob('K.tolong cek. harga paket 10.000  ya')
  assert.equal(k.cmd, 'k')
  assert.equal(k.rawArg, 'tolong cek. harga paket 10.000  ya')
  assert.deepEqual(k.args, ['tolong cek. harga paket 10.000  ya'])
  assert.deepEqual(parsePpob('K.').args, [])

  assert.deepEqual(parsePpob('TIKET.D0001'), { cmd: 'tiket', args: ['D0001'] })
  assert.deepEqual(parsePpob('BATAL.TIKET'), { cmd: 'batal', args: ['TIKET'] })
  assert.deepEqual(parsePpob('BATAL.TIKET.D0001'), { cmd: 'batal', args: ['TIKET', 'D0001'] })

  assert.equal(mergeThousands('10.000 dan 1.500.000'), '10000 dan 1500000')
})

test('menu FORMAT1-10: teks, placeholder lowercase, footer bersyarat, tanpa command lama', () => {
  const all = MENU_KEYS.map((k) => formatText(k, { kubu: 'penyewa', adminPenyewa: true, ownerPusat: true }))
  for (const key of MENU_KEYS) {
    const t = formatText(key, { kubu: 'penyewa', adminPenyewa: true, ownerPusat: true })
    assert.ok(t, key)
    assert.doesNotMatch(t, /<[A-Z]/, `placeholder uppercase di ${key}`)
    assert.doesNotMatch(t, /\bBTL\b/, `BTL muncul di ${key}`)
  }
  const f1to8 = all.slice(0, 8).join('\n')
  assert.doesNotMatch(f1to8, /\bTOPUP\b/, 'TOPUP tidak boleh di FORMAT1-8')
  assert.match(all[4], /^Hapus Downline: HAPUS\.<kodeRS>\.<pin>$/m)
  assert.doesNotMatch(formatText('format5', { kubu: 'pusat' }), /HAPUS/)

  const pusat2 = formatText('format2', { kubu: 'pusat' })
  assert.match(pusat2, /^Tiket Deposit: TIKET\.<jmlh>\.<bank>$/m)
  assert.doesNotMatch(pusat2, /QRIS/)
  const penyewa2 = formatText('format2', { kubu: 'penyewa' })
  assert.match(penyewa2, /^Tiket Deposit: TIKET\.<jmlh>$/m)
  assert.match(penyewa2, /^Deposit QRIS: QRIS\.<jmlh>$/m)

  assert.match(formatText('format8', { adminPenyewa: true }), /lanjut FORMAT9$/)
  assert.doesNotMatch(formatText('format8', { adminPenyewa: true }), /FORMAT10/)
  assert.match(formatText('format8', { ownerPusat: true }), /lanjut FORMAT10$/)
  assert.doesNotMatch(formatText('format8', { ownerPusat: true }), /FORMAT9/)
  assert.match(
    formatText('format8', { adminPenyewa: true, ownerPusat: true }),
    /lanjut FORMAT9\nlanjut FORMAT10$/
  )
  assert.doesNotMatch(formatText('format8', {}), /lanjut FORMAT(9|10)/)

  assert.match(formatText('format9', { adminPenyewa: true }), /TOPUP\.<kodeRS>\.<jmlh>\.<pin>/)
  assert.equal(formatText('format9', { ownerPusat: true }), null)
  assert.match(formatText('format10', { ownerPusat: true }), /^Topup Saldo: TOPUP\.<kodeRS>\.<jmlh>$/m)
  assert.match(formatText('format10', { ownerPusat: true }), /^Laporan Bot: LAPPUSAT\.<periode>$/m)
  assert.doesNotMatch(formatText('format10', { ownerPusat: true }), /LAPICS/)
  assert.doesNotMatch(formatText('format10', { ownerPusat: true }), /ICS/)
  assert.equal(formatText('format10', { adminPenyewa: true }), null)
})

test('command lama dihapus dari dispatch pusat', () => {
  const names = listPusatCommandNames()
  for (const old of ['mpn', 'lmpn', 'aktif', 'gpn', 'tno', 'hno', 'lno', 'btiket', 'tsal', 'mkp', 'cs', 'prdk', 'sync', 'ksal']) {
    assert.equal(isPusatCommand(old), false, old)
  }
  for (const cmd of ['format', 'format10', 'reg', 'mp', 'mp2', 'delmp', 'delmp2', 'delmp3', 'add', 'trans', 'bataltrans', 'topup', 'lap', 'rek', 'rek2', 'tukar', 'tiket', 'batal', 'k', 'awa', 'hwa', 'list', 'rpin', 'un', 'gp']) {
    assert.equal(isPusatCommand(cmd), true, cmd)
  }
  assert.equal(isPusatCommand('hapus'), false)
})
