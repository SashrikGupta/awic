// Owner schedules from the `schedules` table, run in-process with node-cron in IST.
// kind 'message' sends the text as-is; kind 'prompt' runs the AI agent with it.
import cron from 'node-cron'
import { TZ } from '../config.js'
import { log } from '../log.js'
import * as settings from '../settings.js'
import { listSchedules, getSchedule, recordRun } from '../repos/schedules.js'
import { isEnabled, getChat } from '../repos/chats.js'
import { logCall, countUsedToday } from '../repos/aiCalls.js'
import { runAgent } from '../agent/runAgent.js'
import { sendText, sendVoice } from '../whatsapp/send.js'
import { tts, voiceBlocker } from '../agent/voice.js'
import { toAgentError } from '../agent/llm.js'

const logger = log.child({ mod: 'cron' })
const tasks = new Map() // schedule id -> task

/** Shortest allowed gap between runs; the setting is clamped too, this is a second floor. */
export const minIntervalMin = () => Math.max(60, settings.get('MIN_CRON_INTERVAL_MIN'))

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

/** A fixed message as a voice note; when voice can't run, it goes out as text. Returns the status. */
async function sendFixedVoice(s) {
  const why = voiceBlocker()
  if (!why) {
    try {
      const v = await tts(s.prompt)
      await sendVoice(s.chat_id, v)
      logCall({ chatId: s.chat_id, source: 'cron', kind: 'voice', model: v.model, status: 'ok', outputTokens: v.chars, detail: `said: ${v.text}` })
      return 'ok'
    } catch (err) {
      const e = toAgentError(err)
      logCall({ chatId: s.chat_id, source: 'cron', kind: 'voice', model: `elevenlabs/${settings.get('ELEVENLABS_MODEL')}`, status: e.status, error: e.message })
      await sendText(s.chat_id, s.prompt)
      return `ok (sent as text: ${e.message.slice(0, 120)})`
    }
  }
  await sendText(s.chat_id, s.prompt)
  return `ok (sent as text: voice ${why === 'off' ? 'is switched off' : why === 'capped' ? 'budget used up' : 'not set up'})`
}

export async function runSchedule(id) {
  const s = getSchedule(id)
  if (!s) return { status: 'missing' }
  let status
  if (!isEnabled(s.chat_id)) {
    status = 'skipped: chat disabled'
  } else if (s.kind === 'message') {
    // fixed messages use no AI, but they count against the same daily caps so a
    // schedule (or "Run now") can never flood a chat
    const chat = getChat(s.chat_id)
    if (countUsedToday() >= settings.get('GLOBAL_DAILY_CAP') || countUsedToday(s.chat_id) >= chat.daily_cap) {
      status = 'skipped: daily cap reached'
    } else {
      try {
        status = s.as_voice ? await sendFixedVoice(s) : (await sendText(s.chat_id, s.prompt), 'ok')
        logCall({ chatId: s.chat_id, source: 'cron', kind: 'message', status: 'ok' })
      } catch (err) {
        status = `error: ${err.message}`
      }
    }
  } else {
    const r = await runAgent({ source: 'cron', chatId: s.chat_id, prompt: s.prompt, forceVoice: !!s.as_voice })
    status = r.status === 'ok' ? 'ok' : `${r.status}${r.error ? ': ' + r.error : ''}`
  }
  recordRun(id, status)
  logger.info({ id, chatId: s.chat_id, status }, 'schedule ran')
  return { status }
}

function register(s) {
  unregister(s.id)
  if (!s.enabled) return
  // same minimum as the API (never below 60 min), so an old or hand-edited row can't fire every minute
  const err = validateCron(s.cron, minIntervalMin())
  if (err) {
    logger.warn({ id: s.id, cron: s.cron, err }, 'stored schedule not registered')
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
