// Rolling per-chat summary: what happened before the recent-messages window, kept by the
// agent itself (agent/summarize.js) and editable on the website.
import { getDb } from '../db.js'
import { nowSec } from '../util/time.js'

export const MAX_SUMMARY_CHARS = 12_000

export const getSummary = (chatId) => getDb().prepare('SELECT * FROM chat_summaries WHERE chat_id = ?').get(chatId) || null

export function setSummary(chatId, summary, coveredUntilTs) {
  const text = String(summary || '').trim().slice(0, MAX_SUMMARY_CHARS)
  getDb()
    .prepare(`INSERT INTO chat_summaries (chat_id, summary, covered_until_ts, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(chat_id) DO UPDATE SET summary = excluded.summary, covered_until_ts = excluded.covered_until_ts, updated_at = excluded.updated_at`)
    .run(chatId, text, Math.max(0, Math.floor(coveredUntilTs || 0)), nowSec())
  return getSummary(chatId)
}

/** Owner edit: new text, same coverage. */
export function editSummary(chatId, summary) {
  const cur = getSummary(chatId)
  return setSummary(chatId, summary, cur?.covered_until_ts || 0)
}

export const clearSummary = (chatId) => getDb().prepare('DELETE FROM chat_summaries WHERE chat_id = ?').run(chatId).changes > 0

export const listSummaries = () => getDb().prepare('SELECT * FROM chat_summaries ORDER BY updated_at DESC').all()

/** Characters of chat text newer than `afterTs` and older than `beforeTs` (the part not in context). */
export function overflowChars(chatId, afterTs, beforeTs) {
  return getDb()
    .prepare('SELECT COALESCE(SUM(LENGTH(text)), 0) n FROM messages WHERE chat_id = ? AND ts > ? AND ts < ?')
    .get(chatId, afterTs, beforeTs).n
}

/** Rows newer than `afterTs` and older than `beforeTs`, newest `limit` of them, oldest first. */
export function overflowRows(chatId, afterTs, beforeTs, limit = 2000) {
  return getDb()
    .prepare('SELECT * FROM messages WHERE chat_id = ? AND ts > ? AND ts < ? ORDER BY ts DESC, rowid DESC LIMIT ?')
    .all(chatId, afterTs, beforeTs, limit)
    .reverse()
}
