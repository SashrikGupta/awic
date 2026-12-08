// System jobs (not in the schedules table), all in IST.
import fs from 'node:fs'
import path from 'node:path'
import cron from 'node-cron'
import { TZ, config } from '../config.js'
import { log } from '../log.js'
import * as settings from '../settings.js'
import { compactDb } from '../db.js'
import { measureData } from '../guard.js'
import { pruneIdleChats } from '../repos/chats.js'
import { oldBatch, deleteRows } from '../repos/messages.js'
import { trimCalls } from '../repos/aiCalls.js'
import { removeFile } from '../media/photos.js'

const logger = log.child({ mod: 'maintenance' })
const jobs = []

/** Delete messages older than RETENTION_DAYS, files first, then rows, 500 per transaction. */
export function runRetention(nowSec = Math.floor(Date.now() / 1000)) {
  const days = settings.get('RETENTION_DAYS')
  if (!days || days <= 0) return 0
  const cutoff = nowSec - days * 86400
  let total = 0
  for (;;) {
    const batch = oldBatch(cutoff, 500)
    if (!batch.length) break
    for (const r of batch) removeFile(r.media_path)
    deleteRows(batch.map((r) => r.rowid))
    total += batch.length
  }
  // generated images follow the same retention
  const genDir = path.join(config.dataDir, 'generated')
  for (const f of fs.existsSync(genDir) ? fs.readdirSync(genDir) : []) {
    const abs = path.join(genDir, f)
    if (fs.statSync(abs).mtimeMs / 1000 < cutoff) fs.rmSync(abs, { force: true })
  }
  if (total) logger.info({ deleted: total, days }, 'retention done')
  return total
}

export function startMaintenance() {
  const opts = { timezone: TZ, noOverlap: true }
  jobs.push(
    cron.schedule('30 3 * * *', () => runRetention(), { ...opts, name: 'retention' }),
    cron.schedule('40 3 * * *', () => logger.info({ deleted: trimCalls(90) }, 'ai_calls trimmed'), { ...opts, name: 'trim-ai-calls' }),
    cron.schedule('0 4 * * 0', () => {
      const ran = compactDb(settings.get('DATA_BUDGET_MB') * 1024 * 1024 - measureData())
      logger.info({ vacuum: ran }, ran ? 'vacuum done' : 'vacuum skipped (not enough room in data/), WAL checkpointed')
    }, { ...opts, name: 'vacuum' }),
    cron.schedule('50 3 * * *', () => logger.info({ removed: pruneIdleChats() }, 'idle chats pruned'), { ...opts, name: 'prune-chats' }),
  )
}

export function stopMaintenance() {
  for (const j of jobs) j.destroy()
  jobs.length = 0
}
