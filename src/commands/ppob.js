import { register } from './registry.js'
import { MENU_KEYS, formatText } from '../menus.js'

const ADMIN_ONLY = 'Khusus admin'
const OWNER_ONLY = 'Khusus owner'

for (const key of MENU_KEYS) {
  // Menu kubu penyewa. Kubu pusat dilayani manual di handler.js/icsuser.
  const name = key === 'format' ? 'format' : key
  register({
    name,
    description: `Menu ${key.toUpperCase()}`,
    handler({ client, event, isAdmin, isSuper }) {
      if (key === 'format9' && !isAdmin) return client.message.send(event.key.remoteJid, ADMIN_ONLY)
      if (key === 'format10' && !isSuper) return client.message.send(event.key.remoteJid, OWNER_ONLY)
      const text = formatText(key, { kubu: 'penyewa', adminPenyewa: Boolean(isAdmin), ownerPusat: Boolean(isSuper) })
      return client.message.send(event.key.remoteJid, text ?? 'Format tidak tersedia')
    },
  })
}

// FORMAT1 = grup pertama (sama dengan FORMAT).
register({
  name: 'format1',
  description: 'Menu FORMAT1',
  handler({ client, event }) {
    return client.message.send(event.key.remoteJid, formatText('format', { kubu: 'penyewa' }))
  },
})
