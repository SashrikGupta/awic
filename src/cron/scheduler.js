// Owner schedules from the `schedules` table, run in-process with node-cron in IST.
// kind 'message' sends the text as-is; kind 'prompt' runs the AI agent with it.
import cron from 'node-cron'
import { TZ } from '../config.js'
import { log } from '../log.js'
import * as settings from '../settings.js'
import { listSchedules, getSchedule, recordRun } from '../repos/schedules.js'
import { isEnabled } from '../repos/chats.js'
import { runAgent } from '../agent/runAgent.js'
import { sendText } from '../whatsapp/send.js'

const logger = log.child({ mod: 'cron' })
const tasks = new Map() // schedule id -> task

/** Returns an error string, or null when `expr` is a valid 5-field expression no more frequent than minMinutes. */
export function validateCron(expr, minMinutes) {
  const e = String(expr || '').trim()
  if (e.split(/\s+/).length !== 5) return 'Use a 5-field cron expression: minute hour day month weekday'
  if (!cron.validate(e)) return 'Invalid cron expression'
  const task = cron.createTask(e, () => {}, { timezone: TZ })
  try {
    const runs = task.getNextRuns(400).map((d) => d.getTime())
    for (let i = 1; i < runs.length; i++) {
      const gapMin = (runs[i] - runs[i - 1]) / 60_000
      if (gapMin < minMinutes) return `Fires every ${Math.round(gapMin)} min; the minimum is ${minMinutes} min`
    }
  } finally {
    task.destroy()
  }
  return null
}

/** Next run times (ISO) for the page. */
export function nextRuns(expr, n = 3) {
  try {
    const task = cron.createTask(expr, () => {}, { timezone: TZ })
    const runs = task.getNextRuns(n)
    task.destroy()
    return runs.map((d) => d.toISOString())
  } catch {
    return []
  }
}

export async function runSchedule(id) {
  const s = getSchedule(id)
  if (!s) return { status: 'missing' }
  let status
  if (!isEnabled(s.chat_id)) {
    status = 'skipped: chat disabled'
  } else if (s.kind === 'message') {
    try {
      await sendText(s.chat_id, s.prompt)
      status = 'ok'
    } catch (err) {
      status = `error: ${err.message}`
    }
  } else {
    const r = await runAgent({ source: 'cron', chatId: s.chat_id, prompt: s.prompt })
    status = r.status === 'ok' ? 'ok' : `${r.status}${r.error ? ': ' + r.error : ''}`
  }
  recordRun(id, status)
  logger.info({ id, chatId: s.chat_id, status }, 'schedule ran')
  return { status }
}

function register(s) {
  unregister(s.id)
  if (!s.enabled) return
  if (validateCron(s.cron, 1)) {
    logger.warn({ id: s.id, cron: s.cron }, 'invalid stored schedule skipped')
    return
  }
  const task = cron.schedule(s.cron, () => runSchedule(s.id).catch((err) => logger.error({ id: s.id, err: err.message }, 'schedule failed')), {
    timezone: TZ,
    name: `schedule-${s.id}`,
    noOverlap: true,
  })
  tasks.set(s.id, task)
}

function unregister(id) {
  const t = tasks.get(id)
  if (t) {
    t.destroy()
    tasks.delete(id)
  }
}

/** Stop and re-register one schedule after a change (or remove it if deleted). */
export function refreshSchedule(id) {
  const s = getSchedule(id)
  if (s) register(s)
  else unregister(id)
}

export function startScheduler() {
  for (const s of listSchedules()) register(s)
  logger.info({ count: tasks.size, minInterval: settings.get('MIN_CRON_INTERVAL_MIN') }, 'schedules registered')
}

export function stopScheduler() {
  for (const id of [...tasks.keys()]) unregister(id)
}
