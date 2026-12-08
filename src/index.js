// Boot: config -> db -> settings -> chats -> web -> cron -> guard -> WhatsApp. Graceful shutdown.
import path from 'node:path'
import { config } from './config.js'
import { log } from './log.js'
import { initDb, closeDb } from './db.js'
import { loadSettings } from './settings.js'
import { loadChats, seedChats } from './repos/chats.js'
import { startWeb } from './web/server.js'
import { startScheduler, stopScheduler } from './cron/scheduler.js'
import { startMaintenance, stopMaintenance } from './cron/maintenance.js'
import { startGuard, stopGuard } from './guard.js'
import { startSocket, stopSocket } from './whatsapp/socket.js'
import { onMessages } from './whatsapp/handler.js'
import { syncGroups, upsertSelfChats, onGroupEvent } from './whatsapp/groups.js'
import { flushTraces } from './agent/tracing.js'

process.on('unhandledRejection', (err) => log.error({ err: err?.message || String(err) }, 'unhandled rejection'))
process.on('uncaughtException', (err) => log.error({ err: err?.message, stack: err?.stack }, 'uncaught exception'))

initDb(path.join(config.dataDir, 'awic.db'))
loadSettings()
loadChats()
seedChats(config.seedChatIds)

const server = await startWeb()
startScheduler()
startMaintenance()
startGuard()

startSocket({
  onMessages,
  onGroupEvent,
  onOpen: async (sock) => {
    upsertSelfChats()
    await syncGroups(sock)
  },
}).catch((err) => log.error({ err: err.message }, 'WhatsApp failed to start'))

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  log.info({ signal }, 'shutting down')
  const force = setTimeout(() => process.exit(1), 10_000)
  force.unref()
  stopScheduler()
  stopMaintenance()
  stopGuard()
  stopSocket()
  await new Promise((r) => server.close(r))
  await flushTraces()
  closeDb()
  process.exit(signal === 'SIGTERM' && process.exitCode ? process.exitCode : 0)
}
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
