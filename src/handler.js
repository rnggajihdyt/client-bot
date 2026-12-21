import { rmSync } from 'node:fs'
import { config } from './config.js'
import { parseCommand, extractText, markRead, senderNumbers, normalizeNohp, displayNohp, toJid } from './utils.js'
import { getCommand, unknownCommandText, nearestCommand } from './commands/registry.js'
import { getPrefix } from './settings.js'
import { parsePpob } from './parse.js'
import { openDb } from './db.js'
import * as registry from './registry.js'
import { wipeSessionStore } from './runtime.js'
import { formatRupiah, parseNumber } from './money.js'
import { parseRange } from './report.js'
import { formatText } from './menus.js'
import { icsConfig } from './webhook.js'
import { apiKeyPrompt, extractApiKey, setupApiKey, sameNumberProblem, sessionReadyText } from './apikey.js'
import { createHumanController } from './human.js'
import { tryDirectOrder } from './commands/supplier.js'
import { stripSupplierLabel } from './orders.js'
import { getIcsDb } from './icsuser/db.js'
import { resolvePusatIdentity } from './icsuser/identity.js'
import { routePusat } from './icsuser/router.js'
import { pusatReplyText } from './icsuser/notify.js'
import { handlePusatCommand, isPusatCommand, tryPusatDirectOrder, listPusatCommandNames } from './icsuser/commands.js'
import { wdSettings } from './icsuser/withdraw.js'
import { ensureBotSchema } from './icsuser/ledger.js'
import { teksLappusat } from './icsuser/report.js'

const commandPrefix = config.commandPrefix
const owners = (process.env.OWNERS ?? '')
  .split(',')
  .map((s) => s.replace(/\D/g, ''))
  .filter(Boolean)

const NOT_MITRA = 'Anda bukan mitra kami'
const INACTIVE = 'Akun Anda nonaktif'
const UNKNOWN_COOLDOWN_MS = 24 * 60 * 60 * 1000
const SESSION_DIR = config.sessionDir
const sessionPath = (id) => `${SESSION_DIR}/${id}.sqlite`

// DB global ICS hidup satu per proses (sama seperti katalog): semua sesi pusat
// membaca identitas uplink dari file ini.
let icsDbHandle = null
function icsUserDb() {
  if (!icsDbHandle) icsDbHandle = getIcsDb(config.icsUsersPath)
  return icsDbHandle
}

// Super admin (OWNERS) commands — handled before the mitra command table.
const SUPER_COMMANDS = new Set(['sesi', 'sesibuat', 'sesion', 'sesioff', 'sesihapus', 'laptrx', 'webreport'])

// Owner-only utility commands: work for OWNERS even without an agen row here.
const SUPER_ONLY_COMMANDS = new Set(['status', 'sessions', 'cmd', 'env', 'restart'])

// Owner pusat: setting penukaran profit + laporan (US-007/011).
const OWNER_PUSAT_CMDS = new Set(['wd', 'lappusat'])

// Menu kubu pengguna: di sesi pusat selalu dilayani menu pusat, tak pernah menu
// tenant (TIKET/QRIS) walau pengirim owner/super yang bukan uplink.
const PUSAT_MENU_CMDS = new Set([
  'all',
  'format',
  'format1',
  'format2',
  'format3',
  'format4',
  'format5',
  'format6',
  'format7',
  'format8',
  'format9',
  'format10',
  'menu',
])

// Menu owner pusat (super): FORMAT10.
const OWNER_PUSAT_MENU = formatText('format10', { kubu: 'pusat', ownerPusat: true })

// A deactivated mitra may still read its own status, the menus and reach admin.
const ALLOWED_WHEN_INACTIVE = new Set([
  'sal',
  'format',
  'format1',
  'format2',
  'format3',
  'format4',
  'format5',
  'format6',
  'format7',
  'format8',
  'format9',
  'format10',
  'all',
  'menu',
  'help',
  'k',
])

// While the session has no supplier key only these get through; the key itself
// is accepted from any reply (see the setup gate in handleMessage).
const ALLOWED_WITHOUT_APIKEY = new Set([
  'format',
  'format1',
  'format2',
  'format3',
  'format4',
  'format5',
  'format6',
  'format7',
  'format8',
  'format9',
  'format10',
  'all',
  'menu',
  'help',
  'k',
])

// Incoming button/list replies arrive as ordinary `message` events with a
// buttonsResponseMessage / listResponseMessage payload — not a separate event.
function extractSelectedId(message) {
  return (
    message?.buttonsResponseMessage?.selectedButtonId ??
    message?.templateButtonReplyMessage?.selectedId ??
    message?.listResponseMessage?.singleSelectReply?.selectedRowId ??
    undefined
  )
}

// `send` that never throws: a failed publish must not crash the process.
async function safeSend(client, jid, text, opts, log) {
  try {
    return await client.message.send(jid, text, opts)
  } catch (err) {
    log?.warn({ err, jid }, 'send failed')
    return undefined
  }
}

// Session directory lives in `.data/sessions/_registry.sqlite` so the super
// admin manages every session from any connected number. `runtime` lets a
// super admin connect a new session without restarting the process.
export function attachHandlers(rawClient, sessionId, logger, runtime = null, human = null) {
  const log = logger.child({ sessionId })
  const h = human ?? createHumanController(rawClient, sessionId, logger)
  const client = h.client
  const prefixFor = () => getPrefix(sessionId, commandPrefix)
  const db = openDb(sessionPath(sessionId))
  const unknownReplied = new Map()
  let dbClosed = false
  const closeDb = () => {
    if (dbClosed) return
    dbClosed = true
    h.stop()
    db.close()
  }

  log.info(
    { prefix: prefixFor(), effective: prefixFor() === '' ? 'none' : prefixFor() },
    'command prefix resolved'
  )

  client.on('message', async (event) => {
    // A deleted session's handler stays registered on its (dead) client; drop
    // the message instead of reopening a DB that was just wiped.
    if (dbClosed) return
    try {
      await handleMessage(event)
    } catch (err) {
      // Last-resort guard: never let one bad message crash the bot.
      log.error({ err, remoteJid: event.key?.remoteJid }, 'unhandled message error')
    }
  })

  async function handleMessage(event) {
    if (event.key.fromMe) return
    if (!event.key.remoteJid) return

    // Group messages are ignored silently by default to avoid spam/ban triggers.
    const ignoreGroups = (process.env.IGNORE_GROUPS ?? (config.ignoreGroups ? 'true' : 'false')) !== 'false'
    if (ignoreGroups && event.key.remoteJid.endsWith('@g.us')) return

    const selectedId = extractSelectedId(event.message)
    const text = selectedId ?? extractText(event.message)
    if (!text) return

    // -- auth gate (checked BEFORE markRead so strangers are never blue-ticked) --
    // Try every candidate number: in groups the chat JID is a group address,
    // so the sender's number may only appear on the *Alt field.
    const numbers = senderNumbers(event)
    let mitra
    for (const n of numbers) {
      mitra = db.findAgenByNohp(n)
      if (mitra) break
    }
    const isSuper = owners.some((o) => numbers.includes(o))
    const isAdmin = Boolean(mitra && mitra.senior_id == null)

    // -- gerbang sesi pusat (kubu pengguna ICS) --
    // Sesi pusat = sesi bootstrap owner (tanpa admin_nohp). Owner tetap lolos
    // ke semua command super; identitas lain dirutekan (uplink/downline/tenant/asing).
    const pusatSession = registry.isBootstrapSession(sessionId) && !registry.getSession(sessionId)?.admin_nohp
    let pusatIdentity = null
    if (pusatSession) {
      pusatIdentity = resolvePusatIdentity({ icsDb: icsUserDb(), sessionDb: db, numbers })
      // Owner (isSuper) tak pernah diblokir rute: ia tetap bisa menjangkau menu
      // super walau nomornya juga terikat sebagai uplink.
      if (!isSuper) {
        const decision = routePusat({ identity: pusatIdentity })
        if (!decision.proceed) {
          await h.onIncoming()
          if (config.autoRead) await markRead(client, event)
          await safeSend(client, event.key.remoteJid, decision.reply, undefined, log)
          return
        }
      }
    }

    if (!mitra && !isSuper && !pusatIdentity) {
      const mode = String(process.env.UNKNOWN_SENDER_MODE ?? config.unknownSenderMode ?? 'always').toLowerCase()
      if (mode === 'ignore') return
      if (mode === 'once') {
        const key = numbers[0] ?? event.key.remoteJid
        const lastAt = unknownReplied.get(key) ?? 0
        if (Date.now() - lastAt < UNKNOWN_COOLDOWN_MS) return
        unknownReplied.set(key, Date.now())
      }
      await h.onIncoming()
      if (config.autoRead) await markRead(client, event)
      await safeSend(client, event.key.remoteJid, NOT_MITRA, undefined, log)
      return
    }

    await h.onIncoming()
    if (config.autoRead) await markRead(client, event)

    const prefix = prefixFor()

    // Admin number = bot number: nothing to operate. The bot cannot be its own
    // admin, so every message gets a correction instead of a command result.
    const session = registry.getSession(sessionId)
    if (!isSuper && session && sameNumberProblem(session.admin_nohp, session.pairing_phone)) {
      await safeSend(
        client,
        event.key.remoteJid,
        `*Session ${sessionId} salah konfigurasi*\nNomor admin = nomor bot (${displayNohp(session.pairing_phone)}).\n` +
          `Hapus dan buat ulang dari nomor owner:\nSESIHAPUS.${sessionId}\nSESIBUAT.${sessionId}.<nomoradmin>.<nomorbot>.<label>`,
        undefined,
        log
      )
      return
    }

    let parsed
    if (selectedId) parsed = { cmd: selectedId.toLowerCase(), args: [] }
    else if (prefix && text.trim().startsWith(prefix)) parsed = parseCommand(text, prefix)
    else parsed = parsePpob(text)
    // Super admin (OWNERS) yang belum punya API key tetap boleh mengisi lewat chat
    // (sesi tanpa agen owner tidak punya jalan lain). Dihitung sebelum `parsed`:
    // tanpa itu APIKEY.KEY jatuh ke menu super.
    const superApiKey = isSuper && extractApiKey(text) && !db.getSetting('ics_apikey')
    if (!parsed) return

    // Rute command kubu pengguna (uplink/downline) lebih dulu, sebelum guard
    // tenant/super. Command pusat tak didaftarkan ke registry global.
    // Owner yang juga uplink tetap boleh menjalankan command owner/super:
    // biarkan jatuh ke routing owner di bawah, hak owner tetap aktif.
    const pusatKind = pusatIdentity?.kind
    const ownerOverride =
      isSuper &&
      (OWNER_PUSAT_CMDS.has(parsed.cmd) ||
        SUPER_COMMANDS.has(parsed.cmd) ||
        SUPER_ONLY_COMMANDS.has(parsed.cmd) ||
        parsed.cmd === 'topup')
    if ((pusatKind === 'uplink' || pusatKind === 'downline') && !ownerOverride) {
      const pctx = {
        client,
        event,
        args: parsed.args,
        rawText: text,
        log,
        sessionId,
        db,
        icsDb: icsUserDb(),
        pusatIdentity,
        icsUser: pusatIdentity?.kind === 'uplink' ? pusatIdentity.user : null,
        pusatReply: (t) => (pusatIdentity ? pusatReplyText(pusatIdentity, t) : t),
        isSuper,
        owners,
      }
      if (isPusatCommand(parsed.cmd)) {
        try {
          await handlePusatCommand({ ...pctx, cmd: parsed.cmd })
        } catch (err) {
          log.error({ err, cmd: parsed.cmd }, 'pusat command failed')
          await safeSend(client, event.key.remoteJid, `Command ${parsed.cmd} gagal diproses, coba lagi.`, undefined, log)
        }
        return
      }
      // Shorthand beli tanpa prefix: "KODE TUJUAN" / "TUJUAN KODE" (juga titik
      // & multi baris), hanya bila kode cocok katalog bot. Mirip tenant.
      if (await tryPusatDirectOrder(pctx)) return
      // Format tak dikenal untuk kubu pengguna: sarankan command pusat terdekat.
      const near = nearestCommand(parsed.cmd, listPusatCommandNames())
      const hint = near ? `Mungkin maksud Anda: ${near.toUpperCase()}` : `Ketik FORMAT untuk daftar format.`
      await safeSend(client, event.key.remoteJid, `Format tdk dikenal.\nSaran :\n${hint}`, undefined, log)
      return
    }

    // Sesi pusat: menu selalu menu kubu pengguna, bukan menu tenant (TIKET/QRIS)
    // maupun super. Uplink/downline sudah ditangani blok di atas; sisanya di sini
    // berarti owner (super) atau identitas pusat lain yang bukan pengguna.
    if (pusatSession && PUSAT_MENU_CMDS.has(parsed.cmd)) {
      const menuIdentity = pusatIdentity ?? { kind: 'foreign' }
      const menuKey = parsed.cmd === 'menu' ? 'format' : parsed.cmd
      try {
        await handlePusatCommand({
          client,
          event,
          args: parsed.args,
          rawText: text,
          log,
          sessionId,
          db,
          icsDb: icsUserDb(),
          pusatIdentity: menuIdentity,
          icsUser: menuIdentity.kind === 'uplink' ? menuIdentity.user : null,
          pusatReply: (t) => pusatReplyText(menuIdentity, t),
          cmd: menuKey,
          isSuper,
          owners,
        })
      } catch (err) {
        log.error({ err, cmd: parsed.cmd }, 'pusat menu failed')
        await safeSend(client, event.key.remoteJid, `Command ${parsed.cmd} gagal diproses, coba lagi.`, undefined, log)
      }
      return
    }

    // Owner pusat di sesi pusat: TOPUP tanpa PIN (tanpa identitas uplink/downline).
    if (pusatSession && isSuper && parsed.cmd === 'topup') {
      const ownIdentity = pusatIdentity ?? { kind: 'foreign' }
      try {
        await handlePusatCommand({
          client,
          event,
          args: parsed.args,
          rawText: text,
          log,
          sessionId,
          db,
          icsDb: icsUserDb(),
          pusatIdentity: ownIdentity,
          icsUser: ownIdentity.kind === 'uplink' ? ownIdentity.user : null,
          pusatReply: (t) => pusatReplyText(ownIdentity, t),
          cmd: parsed.cmd,
          isSuper,
          owners,
        })
      } catch (err) {
        log.error({ err, cmd: parsed.cmd }, 'pusat command failed')
        await safeSend(client, event.key.remoteJid, `Command ${parsed.cmd} gagal diproses, coba lagi.`, undefined, log)
      }
      return
    }

    // Owner pusat: proses ajuan tarik uplink + setting WD. Dipisah dari super
    // (SESI/LAPTRX) supaya bisa dipakai owner mana pun di sesi pusat.
    if (isSuper && OWNER_PUSAT_CMDS.has(parsed.cmd)) {
      await handleOwnerPusat(event, parsed)
      return
    }

    // Super admin (OWNERS): session management + cross-session reports, whether
    // or not it also happens to be a root admin in this session. Owner-only
    // utilities must not depend on an agen row in *this* session's DB.
    const ownerUtility = isSuper && SUPER_ONLY_COMMANDS.has(parsed.cmd) && getCommand(parsed.cmd)
    if (!ownerUtility && !superApiKey && isSuper && SUPER_COMMANDS.has(parsed.cmd)) {
      await handleSuper(event, parsed)
      return
    }
    if (!ownerUtility && !superApiKey && !mitra && !pusatIdentity) {
      await handleSuper(event, { cmd: '', args: [] }) // prints the super menu
      return
    }

    // Onboarding gate: a session admin without a supplier key can do nothing
    // that moves money. No timeout - every message re-prompts, and only a key
    // ICS actually accepts gets stored.
    if (isAdmin) {
      const candidate = extractApiKey(text)
      if (candidate && (isSuper || !db.getSetting('ics_apikey'))) {
        try {
          const r = await setupApiKey(db, candidate)
          db.setSetting('ready_notified', '1')
          await safeSend(
            client,
            event.key.remoteJid,
            sessionReadyText(sessionId, { total: r.total, available: r.available }),
            undefined,
            log
          )
        } catch (err) {
          log.warn({ err: err?.message }, 'apikey ditolak ICS')
          await safeSend(
            client,
            event.key.remoteJid,
            `API key belum benar: ${stripSupplierLabel(err.message)}\nKirim lagi: APIKEY.KEY`,
            undefined,
            log
          )
        }
        return
      }
      if (!db.getSetting('ics_apikey') && !ALLOWED_WITHOUT_APIKEY.has(parsed.cmd)) {
        await safeSend(client, event.key.remoteJid, apiKeyPrompt(), undefined, log)
        return
      }
    }

    // Deactivated mitra: only read-only status/menu commands get through.
    const deactivated = Boolean(mitra && !mitra.aktif && !isAdmin)

    if (deactivated && !ALLOWED_WHEN_INACTIVE.has(parsed.cmd)) {
      await safeSend(client, event.key.remoteJid, INACTIVE, undefined, log)
      return
    }

    const ctx = {
      client,
      event,
      args: parsed.args,
      rawText: text,
      log,
      sessionId,
      owners,
      prefix,
      mitra,
      isAdmin,
      isSuper,
      deactivated,
      db,
      pusatIdentity,
      icsUser: pusatIdentity?.kind === 'uplink' ? pusatIdentity.user : null,
      // Balasan untuk kubu pengguna: saring label "ICS" kecuali ke uplink.
      pusatReply: (t) => (pusatIdentity ? pusatReplyText(pusatIdentity, t) : t),
    }

    const command = getCommand(parsed.cmd)
    if (!command) {
      // Direct shorthand order: KODE.TUJUAN[.PIN], swapped, or multi-line batch.
      if (mitra && !deactivated) {
        try {
          if (await tryDirectOrder(ctx)) return
        } catch (err) {
          log.error({ err, rawText: text }, 'direct order failed')
          await safeSend(client, event.key.remoteJid, 'Transaksi gagal diproses', { quote: event }, log)
          return
        }
      }
      // Owner gets the session menu instead of silence; a mitra with no prefix
      // is ignored (typing random text must not spam the chat).
      // Mitra juga dibalas dengan saran format (dulu diam); super tetap ke menu.
      if (isSuper) {
        // Di sesi pusat: owner = super, satu entitas → menu gabungan.
        if (pusatSession) await safeSend(client, event.key.remoteJid, OWNER_PUSAT_MENU, undefined, log)
        else await handleSuper(event, { cmd: '', args: [] })
        return
      }
      await safeSend(client, event.key.remoteJid, unknownCommandText(prefix, parsed.cmd), { quote: event }, log)
      return
    }

    try {
      await command.handler(ctx)
    } catch (err) {
      log.error({ err, cmd: parsed.cmd }, 'command failed')
      await safeSend(client, event.key.remoteJid, `Command failed: ${prefix}${parsed.cmd}`, { quote: event }, log)
    }
  }

  // ---- owner pusat: setting tukar komisi uplink + laporan (US-007/011) ----
  async function handleOwnerPusat(event, parsed) {
    const jid = event.key.remoteJid
    const reply = (msg) => safeSend(client, jid, stripSupplierLabel(msg), undefined, log)
    ensureBotSchema(db)
    const args = parsed.args

    if (parsed.cmd === 'lappusat') {
      const range = parseRange(args[0])
      await reply(teksLappusat(db, range))
      return
    }

    // wd — tampilkan/ubah setting tukar komisi uplink. Format: WD | WD.MIN.N | WD.FEE.N
    if (parsed.cmd === 'wd') {
      const [key, ...valParts] = args
      if (!key) {
        const s = wdSettings(db)
        return reply(
          `*Setting tukar komisi uplink*\n` +
            `wd_min: Rp${formatRupiah(s.min)}\n` +
            `wd_fee: Rp${formatRupiah(s.fee)}\n\n` +
            `Ubah: WD.MIN.NOMINAL | WD.FEE.NOMINAL`
        )
      }
      // Nominal boleh pakai titik ribuan (mis. 50.000) — parser memecah titik,
      // jadi gabungkan lagi sisa argumen sebelum parse.
      const val = parseNumber(valParts.join(''))
      if (!Number.isFinite(val) || val < 0) return reply('Nilai tidak valid')
      const map = { min: 'wd_min', fee: 'wd_fee' }
      const setting = map[String(key).toLowerCase()]
      if (!setting) return reply('Kunci tidak dikenal. Pakai MIN/FEE')
      db.setSetting(setting, val)
      return reply(`Setting ${setting} diubah menjadi Rp${formatRupiah(val)}.`)
    }
  }


  async function handleSuper(event, parsed) {
    const jid = event.key.remoteJid
    const reply = (msg, to) => safeSend(client, to ?? jid, msg, undefined, log)
    const commands = {
      sesi: () => listSessions(reply),
      sesibuat: () => registerSession(reply, parsed.args),
      sesion: () => setSessionStatus(reply, parsed.args, 'on'),
      sesioff: () => setSessionStatus(reply, parsed.args, 'off'),
      sesihapus: () => deleteSession(reply, parsed.args),
      laptrx: () => lapTrx(reply, parsed.args),
      // Web report disembunyikan sementara: command tetap dikenal tapi tidak
      // mencetak link. Aktifkan lagi dengan mengembalikan ownerReportUrlFor(...).
      webreport: () => reply('Web report belum diaktifkan.'),
    }
    const fn = commands[parsed.cmd]
    if (!fn) {
      await reply(OWNER_PUSAT_MENU)
      return
    }
    try {
      await fn()
    } catch (err) {
      log.error({ err, cmd: parsed.cmd }, 'super command failed')
      await reply(`Command failed: ${parsed.cmd}`)
    }
  }

  async function listSessions(reply) {
    const rows = registry.listSessions()
    if (!rows.length) {
      await reply('Belum ada session. Buat: SESIBUAT.<id>.<nomoradmin>.<nomorwa>.<label>')
      return
    }
    const lines = rows.map((s) => {
      const role = registry.isOwnerSession(s)
        ? `owner ${owners.map(displayNohp).join(',') || '-'}`
        : `admin ${displayNohp(s.admin_nohp) || '-'}`
      const wa = displayNohp(s.wa_nohp || s.pairing_phone) || '-'
      const status = s.status === 'pairing' ? 'pairing (perlu taut ulang)'
        : s.status === 'pairing_hold' ? 'pairing (menunggu SESION)'
        : s.status
      return `• ${s.id} — ${role} — WA ${wa} — ${status}${s.label ? ` — ${s.label}` : ''}`
    })
    await reply(`*Sessions:*\n${lines.join('\n')}\n\nLaporan: LAPTRX.<id>.<periode>`)
  }

  // SESIBUAT.ID.NOMORADMIN.NOMORWA[LABEL]
  // Admin number and bot number are both required and must differ: the bot's
  // phone cannot also be its own admin. Then the session connects right away so
  // the pairing code is requested automatically.
  async function registerSession(reply, args) {
    const [id, adminRaw, waRaw, ...rest] = args
    if (!id || !adminRaw || !waRaw) {
      await reply('Gunakan format: SESIBUAT.<id>.<nomoradmin>.<nomorwa>.<label>\nNomor admin wajib beda dengan nomor bot (WA).')
      return
    }
    if (!/^[a-z0-9_-]+$/i.test(id)) {
      await reply('ID hanya huruf/angka/-/_')
      return
    }
    const adminNohp = normalizeNohp(adminRaw)
    if (!adminNohp) {
      await reply('Nomor admin tidak valid')
      return
    }
    if (!/^\+?\d{8,15}$/.test(waRaw)) {
      await reply('Nomor WA bot tidak valid (token ke-3 wajib: SESIBUAT.<id>.<nomoradmin>.<nomorwa>.<label>)')
      return
    }
    const pairingPhone = normalizeNohp(waRaw)
    if (sameNumberProblem(adminNohp, pairingPhone)) {
      await reply('Nomor admin tidak boleh sama dengan nomor bot (WA)')
      return
    }
    // A bot waiting to be (re)paired by QR is identified by its env id, not by a
    // registry row yet — accept it so pusat can still serve admins.
    const existing = registry.getSession(id)
    if (existing && !registry.isOwnerSession(existing)) {
      await reply(`Session ${id} sudah ada`)
      return
    }
    const label = rest.join(' ')

    // A bootstrap (QR) row exists but carries no admin yet: adopt it instead of
    // refusing, so pusat keeps its already-paired credentials.
    if (existing) {
      registry.updateSessionAdmin(id, { label: label || existing.label, adminNohp, pairingPhone })
    } else {
      const row = registry.createSession({ id, label, adminNohp, pairingPhone })
      if (!row) {
        await reply(`Session ${id} sudah ada`)
        return
      }
    }

    // Seed the new session with its admin (root) so DAFTAR/CH work immediately.
    const sdb = openDb(sessionPath(id))
    try {
      if (!sdb.findAgenByNohp(adminNohp)) {
        sdb.createAgen({ nama: 'Admin', kota: '', nohp: adminNohp, seniorId: null, markup: 0, pin: config.ownerPin })
      }
    } finally {
      sdb.close()
    }

    if (existing) {
      await reply(`Session *${id}* diadopsi (admin ${adminNohp}, WA ${pairingPhone}). Kredensial tetap dipertahankan.`)
      await startRuntimeSession(reply, id)
      return
    }

    await reply(`Session *${id}* terdaftar (admin ${adminNohp}, WA ${pairingPhone}). Menyambungkan + minta kode pairing…`)
    // Stale WhatsApp credentials from an earlier pairing would silently resume
    // the old device instead of asking for a code.
    try {
      await wipeSessionStore(id)
    } catch (err) {
      log.warn({ err: err?.message, id }, 'session store wipe failed')
    }
    await startRuntimeSession(reply, id)
  }

  // Connects a session now. `notify(text)` delivers pairing codes and link
  // status back to the owner chat; admin onboarding is sent by the session's
  // own client once its socket opens (see src/runtime.js).
  async function startRuntimeSession(reply, id, { rearm = false } = {}) {
    if (!runtime) {
      await reply(`Runtime belum siap, restart bot lalu SESION.${id}`)
      return
    }
    await runtime.startSession(id, {
      notify: (text) => reply(text),
      rearm,
    })
  }

  async function setSessionStatus(reply, args, status) {
    const id = args[0]
    if (!id) {
      await reply(`Gunakan format: ${status === 'on' ? 'SESION' : 'SESIOFF'}.<id>`)
      return
    }
    if (!registry.getSession(id)) {
      await reply('Session tidak ditemukan')
      return
    }
    if (status === 'on') {
      // Membersihkan status pairing/pairing_hold supaya permintaan kode dimulai ulang.
      const wasPairing = ['pairing', 'pairing_hold'].includes(registry.getSession(id)?.status)
      registry.setSessionStatus(id, 'on')
      await reply(`Session ${id} dinyalakan. Menyambungkan + minta kode pairing…`)
      await startRuntimeSession(reply, id, { rearm: wasPairing })
      return
    }
    if (registry.isBootstrapSession(id)) {
      await reply(`Session utama (${id}) tidak boleh dinonaktifkan.`)
      return
    }
    await stopRuntimeSession(id)
    await reply(`Session ${id} OFF.`)
  }

  async function stopRuntimeSession(id) {
    if (runtime) await runtime.stopSession(id)
    else registry.setSessionStatus(id, 'off')
  }

  async function deleteSession(reply, args) {
    const id = args[0]
    if (!id) {
      await reply('Gunakan format: SESIHAPUS.<id>')
      return
    }
    if (!registry.getSession(id)) {
      await reply('Session tidak ditemukan')
      return
    }
    if (registry.isBootstrapSession(id)) {
      await reply(`Session utama (${id}) tidak boleh dihapus.`)
      return
    }
    await stopRuntimeSession(id)
    registry.removeSession(id)
    // Irreversible: the session DB and the stored WhatsApp credentials are
    // wiped, so re-creating the same id starts from a fresh pairing.
    try {
      rmSync(sessionPath(id), { force: true })
    } catch (err) {
      log.warn({ err: err?.message, id }, 'session db remove failed')
    }
    try {
      await wipeSessionStore(id)
    } catch (err) {
      log.warn({ err: err?.message, id }, 'session store wipe failed')
    }
    await reply(`Session ${id} dihapus beserta DB & kredensialnya.`)
  }

  // Read-only: any session's transactions, no mitra row needed.
  async function lapTrx(reply, args) {
    const id = args[0]
    if (!id) {
      await reply('Gunakan format: LAPTRX.<id>.<periode>')
      return
    }
    if (!registry.getSession(id)) {
      await reply('Session tidak ditemukan')
      return
    }
    const { from, to, label } = parseRange(args[1])
    const sdb = openDb(sessionPath(id))
    try {
      const sum = sdb.profitSummary({ from, to })
      const list = sdb.listTransaksi({ from, to, limit: 10 })
      const lines = list.map(
        (t) =>
          `• ${t.id_trx} ${t.agen_kode ?? '-'} ${t.produk_kode} → ${displayNohp(t.tujuan)} ${formatRupiah(t.harga_efektif)}`
      )
      const head =
        `*Transaksi ${id}* (${label})\n` +
        `Trx: ${sum.trx} Omzet: ${formatRupiah(sum.omzet)}\n` +
        `Modal: ${formatRupiah(sum.modal)} Komisi Jaringan: ${formatRupiah(sum.komisi)}\n` +
        `Profit: ${formatRupiah(sum.profit)}`
      await reply(lines.length ? `${head}\n\n${lines.join('\n')}` : `${head}\n\nBelum ada transaksi`)
    } finally {
      sdb.close()
    }
  }

  return { db, close: closeDb }
}
