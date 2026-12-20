import { getDb } from '../db.js'
import { nowSec } from '../util/time.js'

export const listSchedules = () => getDb().prepare('SELECT * FROM schedules ORDER BY id').all()

export const getSchedule = (id) => getDb().prepare('SELECT * FROM schedules WHERE id = ?').get(id)

export function createSchedule({ chat_id, name, cron, kind, prompt, enabled = 1, as_voice = 0 }) {
  const { lastInsertRowid } = getDb()
    .prepare('INSERT INTO schedules (chat_id, name, cron, kind, prompt, enabled, as_voice, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(chat_id, name || null, cron, kind, prompt, enabled ? 1 : 0, as_voice ? 1 : 0, nowSec())
  return getSchedule(lastInsertRowid)
}

export function updateSchedule(id, s) {
  getDb()
    .prepare('UPDATE schedules SET chat_id = ?, name = ?, cron = ?, kind = ?, prompt = ?, enabled = ?, as_voice = ? WHERE id = ?')
    .run(s.chat_id, s.name || null, s.cron, s.kind, s.prompt, s.enabled ? 1 : 0, s.as_voice ? 1 : 0, id)
  return getSchedule(id)
}

export const deleteSchedule = (id) => getDb().prepare('DELETE FROM schedules WHERE id = ?').run(id).changes

export function recordRun(id, status) {
  getDb().prepare('UPDATE schedules SET last_run_at = ?, last_status = ? WHERE id = ?').run(nowSec(), String(status).slice(0, 200), id)
}
