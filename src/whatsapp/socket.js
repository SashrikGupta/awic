// One Baileys socket per process. Handles QR, reconnect with backoff, and the
// loggedOut / connectionReplaced stop conditions.
import fs from 'node:fs'
import path from 'node:path'
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, jidNormalizedUser, BufferJSON } from 'baileys'
import qrcodeTerminal from 'qrcode-terminal'
import QRCode from 'qrcode'
import { config } from '../config.js'
import { log } from '../log.js'
import { getBotRaw } from '../repos/messages.js'

const logger = log.child({ mod: 'wa' })

/** Shared connection state, read by the web page and the sender. */
export const wa = {
  sock: null,
  status: 'starting', // starting | qr | connecting | connected | reconnecting | logged_out | replaced | stopped
  qrDataUrl: null,
  me: null, // { id, lid, name }
  selfIds: [],
  lastError: null,
}

let handlers = {}
let attempt = 0
let reconnectTimer = null
let stopping = false
let startPromise = null
const fastRestarts = [] // times of recent 'restart required' reconnects

const authDir = () => path.join(config.dataDir, 'auth')

/**
 * Start (or restart) the one WhatsApp connection. Concurrent calls (backoff timer + a
 * dashboard "reconnect") share one start, and the previous socket is closed first, so two
 * sessions on the same login can never run at once.
 */
export function startSocket(h) {
  if (h) handlers = h
  if (!startPromise) startPromise = openSocket().finally(() => (startPromise = null))
  return startPromise
}

async function openSocket() {
  stopping = false
  clearTimeout(reconnectTimer)
  wa.status = wa.status === 'starting' ? 'starting' : 'connecting'
  const old = wa.sock
  wa.sock = null // the old socket's close event now looks stale and is ignored
  try {
    old?.end(undefined)
  } catch { /* already closed */ }

  const { state, saveCreds } = await useMultiFileAuthState(authDir())
  let version
  try {
    ;({ version } = await fetchLatestBaileysVersion())
  } catch {
    /* fall back to the version bundled with Baileys */
  }

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger: log.child({ mod: 'baileys' }, { level: 'warn' }),
    markOnlineOnConnect: false, // keeps the owner's phone notifications working
    syncFullHistory: false,
    getMessage: async (key) => {
      const raw = key?.id ? getBotRaw(key.id) : null
      return raw ? JSON.parse(raw, BufferJSON.reviver) : undefined
    },
  })
  wa.sock = sock

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async (u) => {
    if (sock !== wa.sock) return // stale socket
    const { connection, lastDisconnect, qr } = u
    if (qr) {
      wa.status = 'qr'
      qrcodeTerminal.generate(qr, { small: true })
      logger.info('Scan the QR above (or open the web dashboard) with WhatsApp > Linked devices')
      try {
        wa.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 280 })
      } catch {
        wa.qrDataUrl = null
      }
    }
    if (connection === 'open') {
      attempt = 0
      wa.status = 'connected'
      wa.qrDataUrl = null
      wa.lastError = null
      const u0 = sock.user || {}
      wa.me = { id: u0.id ? jidNormalizedUser(u0.id) : null, lid: u0.lid ? jidNormalizedUser(u0.lid) : null, name: u0.name || u0.notify || null }
      wa.selfIds = [wa.me.id, wa.me.lid].filter(Boolean)
      logger.info({ me: wa.me }, 'WhatsApp connected')
      try {
        await handlers.onOpen?.(sock)
      } catch (err) {
        logger.warn({ err: err.message }, 'onOpen failed')
      }
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      wa.lastError = lastDisconnect?.error?.message || null
      if (stopping) {
        wa.status = 'stopped'
        return
      }
      if (code === DisconnectReason.loggedOut) {
        wa.status = 'logged_out'
        logger.error('Logged out from WhatsApp. Use "Unlink & re-pair" on the dashboard (or clear data/auth) and scan a new QR.')
        return
      }
      if (code === DisconnectReason.connectionReplaced) {
        wa.status = 'replaced'
        logger.error('Connection replaced: another AWIC instance is running with the same login. Not reconnecting.')
        return
      }
      // 'restart required' normally reconnects at once, but never more than 3 times a minute
      const now = Date.now()
      while (fastRestarts.length && now - fastRestarts[0] > 60_000) fastRestarts.shift()
      const fast = code === DisconnectReason.restartRequired && fastRestarts.length < 3
      if (fast) fastRestarts.push(now)
      const delay = fast ? 500 : Math.min(60_000, 2000 * 2 ** attempt)
      attempt++
      wa.status = 'reconnecting'
      logger.warn({ code, delay }, 'WhatsApp connection closed, reconnecting')
      reconnectTimer = setTimeout(() => startSocket().catch((err) => logger.error({ err: err.message }, 'reconnect failed')), delay)
    }
  })

  sock.ev.on('messages.upsert', (ev) => {
    if (sock !== wa.sock) return
    Promise.resolve(handlers.onMessages?.(ev, sock)).catch((err) => logger.error({ err: err.message }, 'messages.upsert handler failed'))
  })
  for (const name of ['groups.upsert', 'groups.update', 'group-participants.update']) {
    sock.ev.on(name, (ev) => {
      if (sock !== wa.sock) return
      Promise.resolve(handlers.onGroupEvent?.(name, ev, sock)).catch((err) => logger.warn({ err: err.message }, `${name} handler failed`))
    })
  }
  return sock
}

export function stopSocket() {
  stopping = true
  clearTimeout(reconnectTimer)
  try {
    wa.sock?.end(undefined)
  } catch { /* ignore */ }
  wa.status = 'stopped'
}

/** Owner-requested: log out, delete data/auth, start again to show a fresh QR. */
export async function relink() {
  stopping = true
  clearTimeout(reconnectTimer)
  try {
    await wa.sock?.logout('relink')
  } catch { /* may already be logged out */ }
  try {
    wa.sock?.end(undefined)
  } catch { /* ignore */ }
  fs.rmSync(authDir(), { recursive: true, force: true })
  wa.status = 'connecting'
  wa.me = null
  wa.selfIds = []
  attempt = 0
  await startSocket()
}

/** Restart without logging out (after a 'replaced' or 'logged_out' state was fixed). */
export async function reconnect() {
  stopSocket()
  attempt = 0
  wa.status = 'connecting'
  await startSocket()
}
