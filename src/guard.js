// Resource guard: data/ never grows past DATA_BUDGET_MB (hard max 2 GB), the VM disk
// stays under DISK_MAX_PERCENT, and process memory stays under MEMORY_LIMIT_MB.
// Every cleanup is reported: dashboard event, WhatsApp self-chat notice, log.
import fs from 'node:fs'
import path from 'node:path'
import { config } from './config.js'
import { log } from './log.js'
import * as settings from './settings.js'
import { getDb, compactDb } from './db.js'
import { oldBatch, deleteRows } from './repos/messages.js'
import { removeFile } from './media/photos.js'
import { isEnabled } from './repos/chats.js'
import { wa } from './whatsapp/socket.js'
import { sendText } from './whatsapp/send.js'
import { gate } from './agent/gating.js'

const logger = log.child({ mod: 'guard' })
const MB = 1024 * 1024
const TRIGGER = 0.9 // start cleaning at 90% of the budget
const TARGET = 0.75 // clean down to 75%

export const usage = { dataBytes: 0, measuredAt: 0, disk: null, rssBytes: 0, memLimitBytes: 0 }

// ---------- events + notifications ----------

export function listEvents() {
  try {
    return JSON.parse(settings.getInternal('_guard_events') || '[]')
  } catch {
    return []
  }
}

let lastWaNotice = 0
export async function notify(kind, text) {
  logger.warn({ kind }, text)
  const events = [{ ts: Math.floor(Date.now() / 1000), kind, text }, ...listEvents()].slice(0, 50)
  settings.setInternal('_guard_events', JSON.stringify(events))
  // WhatsApp notice to the owner's self-chat, at most one every 10 minutes
  const self = wa.me?.id
  if (self && isEnabled(self) && Date.now() - lastWaNotice > 10 * 60_000) {
    lastWaNotice = Date.now()
    try {
      await sendText(self, `[AWIC guard] ${text}`)
    } catch (err) {
      logger.debug({ err: err.message }, 'guard notice not sent')
    }
  }
}

// ---------- disk ----------

function dirSize(dir) {
  let total = 0
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) total += dirSize(p)
    else {
      try {
        total += fs.statSync(p).size
      } catch { /* vanished */ }
    }
  }
  return total
}

export function measureData() {
  usage.dataBytes = dirSize(config.dataDir)
  usage.measuredAt = Date.now()
  return usage.dataBytes
}

async function measureDisk() {
  if (process.env.HOST_DISK_GUARD !== 'true') return (usage.disk = null)
  try {
    const s = await fs.promises.statfs(config.dataDir)
    const total = s.blocks * s.bsize
    const free = s.bavail * s.bsize
    usage.disk = { total, used: total - free, percent: ((total - free) / total) * 100 }
  } catch {
    usage.disk = null
  }
  return usage.disk
}

const budgetBytes = () => settings.get('DATA_BUDGET_MB') * MB

/** Generated images, oldest first. */
function generatedFiles() {
  const dir = path.join(config.dataDir, 'generated')
  try {
    return fs.readdirSync(dir).map((f) => path.posix.join('generated', f)).sort()
  } catch {
    return []
  }
}

/** Compact the db only when VACUUM's temporary copies fit inside the data/ budget. */
function compact() {
  const ran = compactDb(budgetBytes() - usage.dataBytes)
  if (!ran) logger.warn('VACUUM skipped: not enough room in data/ for its temporary copy (WAL checkpointed instead)')
}

let cleaning = false
let lastDiskNotice = 0
const DATA_SHARE_TO_CLEAN = 0.25 // data/ must be at least this share of used disk before history is deleted for disk space

/**
 * Delete oldest data until under target. `reason` says why it ran.
 * Order: generated images -> oldest messages (+ their photos) -> old ai_calls.
 */
export async function cleanup(reason, isOver) {
  if (cleaning) return
  cleaning = true
  const before = usage.dataBytes
  let images = 0
  let rows = 0
  try {
    for (const f of generatedFiles()) {
      if (!isOver()) break
      const abs = path.join(config.dataDir, f)
      const size = fs.statSync(abs, { throwIfNoEntry: false })?.size || 0
      removeFile(f)
      usage.dataBytes -= size
      images++
    }
    while (isOver()) {
      const batch = oldBatch(Number.MAX_SAFE_INTEGER, 500)
      if (!batch.length) break
      for (const r of batch) {
        if (!r.media_path) continue
        const size = fs.statSync(path.join(config.dataDir, r.media_path), { throwIfNoEntry: false })?.size || 0
        removeFile(r.media_path)
        usage.dataBytes -= size
      }
      deleteRows(batch.map((r) => r.rowid))
      rows += batch.length
      if (rows % 5000 === 0) {
        compact()
        measureData()
      }
    }
    if (rows) compact()
    if (isOver()) getDb().prepare('DELETE FROM ai_calls WHERE ts < ?').run(Math.floor(Date.now() / 1000) - 7 * 86400)
    measureData()
    await measureDisk()
    const freed = Math.max(0, before - usage.dataBytes)
    await notify(
      'cleanup',
      `${reason}. Deleted ${images} generated image(s) and ${rows} oldest message(s), freed ${(freed / MB).toFixed(0)} MB. data/ is now ${(usage.dataBytes / MB).toFixed(0)} MB of ${settings.get('DATA_BUDGET_MB')} MB.`,
    )
  } catch (err) {
    logger.error({ err: err.message }, 'cleanup failed')
  } finally {
    cleaning = false
  }
}

/** Full check: data/ budget, then whole-disk percent on the VM. */
export async function checkDisk() {
  measureData()
  const budget = budgetBytes()
  if (usage.dataBytes > budget * TRIGGER) {
    await cleanup(`data/ reached ${(usage.dataBytes / MB).toFixed(0)} MB (limit ${budget / MB} MB)`, () => usage.dataBytes > budget * TARGET)
  }
  const disk = await measureDisk()
  const max = settings.get('DISK_MAX_PERCENT')
  if (disk && disk.percent > max) {
    // Only delete chat history when data/ is a real part of the problem. If something else
    // filled the disk (Docker images, a deploy, logs), deleting history would not fix it:
    // reserve() already refuses new photos/images while the disk is over the limit.
    if (usage.dataBytes >= disk.used * DATA_SHARE_TO_CLEAN) {
      const targetUsed = disk.total * ((max - 5) / 100)
      const startUsed = disk.used
      const startData = usage.dataBytes
      await cleanup(`VM disk reached ${disk.percent.toFixed(1)}% (limit ${max}%)`, () => startUsed - (startData - usage.dataBytes) > targetUsed && usage.dataBytes > 0)
    } else if (Date.now() - lastDiskNotice > 3600_000) {
      lastDiskNotice = Date.now()
      await notify(
        'disk',
        `VM disk at ${disk.percent.toFixed(1)}% (limit ${max}%), but data/ is only ${(usage.dataBytes / MB).toFixed(0)} MB, so chat history was NOT deleted. New photos and images are paused until there is room. Free space on the VM (e.g. docker system prune).`,
      )
    }
  }
}

/**
 * Called before writing a file (photo, generated image). Returns false when there is no room:
 * data/ would pass its budget, or (on the VM) the whole disk is already over DISK_MAX_PERCENT.
 */
export async function reserve(bytes) {
  const budget = budgetBytes()
  if (usage.dataBytes + bytes > budget * TRIGGER) await checkDisk()
  if (usage.dataBytes + bytes > budget) return false
  if (usage.disk && usage.disk.percent > settings.get('DISK_MAX_PERCENT')) return false
  usage.dataBytes += bytes
  return true
}

/** Give back part of a reservation (the file turned out smaller, or was never written). */
export function release(bytes) {
  if (bytes > 0) usage.dataBytes = Math.max(0, usage.dataBytes - bytes)
}

// ---------- memory ----------

function cgroupLimit() {
  for (const f of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const v = fs.readFileSync(f, 'utf8').trim()
      const n = Number(v)
      if (v !== 'max' && Number.isFinite(n) && n > 0 && n < 1e15) return n
    } catch { /* not in a cgroup */ }
  }
  return Infinity
}

let restarting = false
let lastMemNotice = 0
export async function checkMemory() {
  const limit = Math.min(settings.get('MEMORY_LIMIT_MB') * MB, cgroupLimit())
  usage.memLimitBytes = limit
  usage.rssBytes = process.memoryUsage().rss
  if (usage.rssBytes > limit * 0.8) {
    gate.pruneExpired(settings.get('USER_COOLDOWN_SEC')) // keep live cooldowns and notice keys
    globalThis.gc?.()
    usage.rssBytes = process.memoryUsage().rss
    if (usage.rssBytes > limit * 0.95 && !restarting) {
      restarting = true
      await notify('restart', `Memory at ${(usage.rssBytes / MB).toFixed(0)} MB of ${(limit / MB).toFixed(0)} MB. Restarting the bot cleanly to free it.`)
      process.kill(process.pid, 'SIGTERM') // graceful shutdown; Docker restarts the container
    } else if (usage.rssBytes > limit * 0.8 && Date.now() - lastMemNotice > 10 * 60_000) {
      lastMemNotice = Date.now()
      await notify('memory', `Memory high: ${(usage.rssBytes / MB).toFixed(0)} MB of ${(limit / MB).toFixed(0)} MB. Cleared caches.`)
    }
  }
}

let timers = []
export function startGuard() {
  checkDisk().catch((err) => logger.error({ err: err.message }, 'disk check failed'))
  timers = [
    setInterval(() => checkDisk().catch((err) => logger.error({ err: err.message }, 'disk check failed')), 5 * 60_000),
    setInterval(() => checkMemory().catch(() => {}), 30_000),
  ]
  for (const t of timers) t.unref()
}

export function stopGuard() {
  for (const t of timers) clearInterval(t)
}
