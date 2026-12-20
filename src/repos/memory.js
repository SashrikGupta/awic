// Long-term memory per chat: short notes the agent saves ONLY when a member explicitly asks
// ("remember …", "don't forget …") and removes when asked to forget. Capped at
// MEMORY_TOKEN_CAP tokens per chat; the owner can view, add and delete notes on the dashboard.
import { getDb } from '../db.js'
import { nowSec } from '../util/time.js'

export const MEMORY_TOKEN_CAP = 1500
export const MAX_NOTE_CHARS = 500

/** Rough token count (Gemini averages ~4 characters per token for English / Hinglish). */
export const estimateTokens = (text) => Math.ceil(String(text || '').length / 4)

// An explicit request to remember or forget. Only then is the memory tool offered to the model.
export const MEMORY_INTENT_RE =
  /\b(remember|memori[sz]e|don'?t forget|do not forget|never forget|keep in mind|note (?:this|that|it) down|note down|save (?:this|that) (?:in|to) (?:your )?memory|yaad (?:rakh|rakhna|rakho|rakhiyo|kar lo|karlo)|bhool(?:na)? mat|forget|bhool ja\w*|remove from (?:your )?memory|delete from (?:your )?memory)\b/i

export const hasMemoryIntent = (text) => MEMORY_INTENT_RE.test(String(text || ''))

export const listNotes = (chatId) => getDb().prepare('SELECT * FROM memory_notes WHERE chat_id = ? ORDER BY id').all(chatId)

/** { chat_id: number of notes } */
export const noteCounts = () => Object.fromEntries(getDb().prepare('SELECT chat_id, COUNT(*) n FROM memory_notes GROUP BY chat_id').all().map((r) => [r.chat_id, r.n]))

export const memoryTokens = (chatId) => listNotes(chatId).reduce((n, r) => n + estimateTokens(r.text), 0)

/** Returns { note } or { error: 'empty' | 'too_long' | 'full', used, cap }. */
export function addNote(chatId, text, addedBy = null) {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  if (!t) return { error: 'empty' }
  if (t.length > MAX_NOTE_CHARS) return { error: 'too_long' }
  const used = memoryTokens(chatId)
  if (used + estimateTokens(t) > MEMORY_TOKEN_CAP) return { error: 'full', used, cap: MEMORY_TOKEN_CAP }
  const { lastInsertRowid } = getDb()
    .prepare('INSERT INTO memory_notes (chat_id, text, added_by, created_at) VALUES (?, ?, ?, ?)')
    .run(chatId, t, addedBy ? String(addedBy).slice(0, 100) : null, nowSec())
  return { note: getDb().prepare('SELECT * FROM memory_notes WHERE id = ?').get(lastInsertRowid) }
}

/** Delete one note; with chatId, only if it belongs to that chat. Returns the deleted row or null. */
export function deleteNote(id, chatId = null) {
  const row = getDb().prepare('SELECT * FROM memory_notes WHERE id = ?').get(Number(id))
  if (!row || (chatId && row.chat_id !== chatId)) return null
  getDb().prepare('DELETE FROM memory_notes WHERE id = ?').run(row.id)
  return row
}
