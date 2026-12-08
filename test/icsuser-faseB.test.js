import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'icsuser-faseB-'))
process.env.SESSION_DIR = join(dir, 'sessions')
process.env.KATALOG_PATH = join(dir, 'katalog.sqlite')
process.env.ICS_USERS_PATH = join(dir, 'ics_users.sqlite')

const { openIcsDb } = await import('../src/icsuser/db.js')
const { openDb } = await import('../src/db.js')
const { openRegistry, createSession, closeRegistry } = await import('../src/registry.js')
const { resolvePusatIdentity, findTenantByAdmin } = await import('../src/icsuser/identity.js')
const { routePusat } = await import('../src/icsuser/router.js')
const { pusatReplyText } = await import('../src/icsuser/notify.js')

openRegistry(join(dir, 'registry.sqlite'))
createSession({ id: 'toko1', adminNohp: '0811111', pairingPhone: '0819999' })

const icsDb = openIcsDb(process.env.ICS_USERS_PATH)
icsDb.upsertUser({ icsUserId: 'U1', nama: 'Uplink', nohp: '08123456789', pinHash: 'h', tokenRef: 't' })
icsDb.bindNomor('U1', '08777000')

const sessionDb = openDb(join(dir, 'sessions', 'owner.sqlite'))
const root = sessionDb.createAgen({ nama: 'Admin', kota: '', nohp: '08222', seniorId: null, markup: 0, pin: '1234' })
sessionDb.createAgen({ nama: 'Downline', kota: '', nohp: '08333', seniorId: root.id, markup: 500, pin: '1234' })
sessionDb.createAgen({ nama: 'Mati', kota: '', nohp: '08444', seniorId: root.id, markup: 0, pin: '1234' })
sessionDb.raw.prepare(`UPDATE agen SET aktif = 0 WHERE nohp = '08444'`).run()

test('identity: uplink utama lolos', () => {
  const id = resolvePusatIdentity({ icsDb, sessionDb, numbers: ['628123456789'] })
  assert.equal(id.kind, 'uplink')
  assert.equal(id.user.nama, 'Uplink')
})

test('identity: uplink nomor paralel', () => {
  const id = resolvePusatIdentity({ icsDb, sessionDb, numbers: ['628777000'] })
  assert.equal(id.kind, 'uplink')
})

test('identity: downline & downline nonaktif', () => {
  assert.equal(resolvePusatIdentity({ icsDb, sessionDb, numbers: ['08333'] }).kind, 'downline')
  assert.equal(resolvePusatIdentity({ icsDb, sessionDb, numbers: ['08444'] }).kind, 'downline-inactive')
})

test('identity: uplink menang atas downline (prioritas)', () => {
  const id = resolvePusatIdentity({ icsDb, sessionDb, numbers: ['08333', '08123456789'] })
  assert.equal(id.kind, 'uplink')
})

test('identity: admin tenant terdeteksi, asing sisanya', () => {
  assert.equal(findTenantByAdmin(['0811111'])?.id, 'toko1')
  assert.equal(resolvePusatIdentity({ icsDb, sessionDb, numbers: ['0899999'] }).kind, 'foreign')
})

test('router: teks persis per peran', () => {
  const cases = [
    ['uplink', { proceed: true }],
    ['downline', { proceed: true }],
    ['uplink-inactive', { proceed: false, reply: 'Hubungi owner ICS' }],
    ['downline-inactive', { proceed: false, reply: 'Status mitra anda sedang nonaktif' }],
    ['foreign', { proceed: false, reply: 'Anda bukan mitra kami' }],
  ]
  for (const [kind, expected] of cases) {
    const d = routePusat({ identity: { kind } })
    assert.equal(d.proceed, expected.proceed, kind)
    if (expected.reply) assert.equal(d.reply, expected.reply, kind)
  }
  const tenant = routePusat({
    identity: { kind: 'tenant-admin', tenant: { id: 'toko1', pairing_phone: '0819999' } },
  })
  assert.equal(tenant.proceed, false)
  assert.match(tenant.reply, /Ini bot pusat\. Gunakan bot toko Anda/)
  assert.match(tenant.reply, /0819999/)
})

test('notify: label ICS disaring untuk downline, lolos untuk uplink', () => {
  const text = 'Saldo ICS Store Anda kurang. Hubungi ICS.'
  assert.match(pusatReplyText({ kind: 'uplink' }, text), /ICS/)
  assert.doesNotMatch(pusatReplyText({ kind: 'downline' }, text), /ICS/)
  assert.doesNotMatch(pusatReplyText({ kind: 'foreign' }, text), /ICS/)
})

process.on('exit', () => {
  try {
    sessionDb.close()
    icsDb.close()
    closeRegistry()
  } catch {}
})
