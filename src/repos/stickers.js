// Stickers the bot knows: learned per chat (chat_id set) or the generated starter pack
// (chat_id NULL, usable in every chat). Files live in data/stickers/; rows carry what each
// sticker means and when it fits, learned once and refined every time people use it.
import { getDb } from '../db.js'
import { nowSec } from '../util/time.js'

export const MAX_CONTEXTS = 3

const row = (id) => getDb().prepare('SELECT * FROM stickers WHERE id = ?').get(Number(id))
export const getSticker = row

/** The chat's own sticker with this file hash (starter stickers are matched too). */
export function findSticker(chatId, sha) {
  return getDb().prepare('SELECT * FROM stickers WHERE sha = ? AND (chat_id = ? OR chat_id IS NULL) ORDER BY chat_id IS NULL LIMIT 1').get(sha, chatId)
}

export function addSticker({ chatId = null, sha, path, bytes = 0, animated = false, source = 'learned', meaning = null, emotion = null, useWhen = null, context = null }) {
  const now = nowSec()
  const { lastInsertRowid } = getDb()
    .prepare(`INSERT INTO stickers (chat_id, sha, path, bytes, animated, meaning, emotion, use_when, contexts, source, seen_count, last_seen, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(chatId, sha, path, bytes, animated ? 1 : 0, meaning, emotion, useWhen, JSON.stringify(context ? [context] : []), source, source === 'learned' ? 1 : 0, source === 'learned' ? now : null, now)
  return row(lastInsertRowid)
}

export function setMeaning(id, { meaning, emotion, use_when }) {
  const clip = (v, n) => (v == null ? null : String(v).replace(/\s+/g, ' ').trim().slice(0, n) || null)
  getDb().prepare('UPDATE stickers SET meaning = ?, emotion = ?, use_when = ? WHERE id = ?').run(clip(meaning, 80), clip(emotion, 30), clip(use_when, 160), Number(id))
  return row(id)
}

export const contextsOf = (s) => {
  try {
    const v = JSON.parse(s?.contexts || '[]')
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

/** Someone used a sticker we know: count it and remember the moment (last MAX_CONTEXTS). */
export function noteSeen(id, context = null) {
  const s = row(id)
  if (!s) return null
  const ctx = context ? [...contextsOf(s), String(context).slice(0, 200)].slice(-MAX_CONTEXTS) : contextsOf(s)
  getDb().prepare('UPDATE stickers SET seen_count = seen_count + 1, last_seen = ?, contexts = ? WHERE id = ?').run(nowSec(), JSON.stringify(ctx), s.id)
  return row(id)
}

export function markSent(id) {
  getDb().prepare('UPDATE stickers SET sent_count = sent_count + 1, last_sent = ? WHERE id = ?').run(nowSec(), Number(id))
}

/** Stickers the agent may send in a chat (its own learned ones + the starter pack), most used first. */
export function usableStickers(chatId, limit = 25) {
  return getDb()
    .prepare(`SELECT * FROM stickers WHERE (chat_id = ? OR chat_id IS NULL) AND meaning IS NOT NULL AND path IS NOT NULL
      ORDER BY (seen_count + sent_count) DESC, COALESCE(last_seen, created_at) DESC LIMIT ?`)
    .all(chatId, limit)
}

export const listChatStickers = (chatId) =>
  getDb().prepare('SELECT * FROM stickers WHERE chat_id = ? ORDER BY (seen_count + sent_count) DESC, id DESC').all(chatId)

export const listStarter = () => getDb().prepare('SELECT * FROM stickers WHERE chat_id IS NULL ORDER BY id').all()

export const stickerCounts = () =>
  Object.fromEntries(getDb().prepare('SELECT chat_id, COUNT(*) n FROM stickers WHERE chat_id IS NOT NULL GROUP BY chat_id').all().map((r) => [r.chat_id, r.n]))

/** Delete one row; returns it (the caller removes the file) or null. */
export function deleteSticker(id) {
  const s = row(id)
  if (!s) return null
  getDb().prepare('DELETE FROM stickers WHERE id = ?').run(s.id)
  return s
}

/** While a chat holds more than `max` learned stickers, drop the least used. Returns the dropped rows. */
export function evictOverflow(chatId, max) {
  const extra = getDb().prepare("SELECT COUNT(*) n FROM stickers WHERE chat_id = ? AND source = 'learned'").get(chatId).n - max
  if (extra <= 0) return []
  const victims = getDb()
    .prepare(`SELECT * FROM stickers WHERE chat_id = ? AND source = 'learned'
      ORDER BY (seen_count + sent_count) ASC, COALESCE(last_seen, created_at) ASC LIMIT ?`)
    .all(chatId, extra)
  const del = getDb().prepare('DELETE FROM stickers WHERE id = ?')
  getDb().transaction(() => victims.forEach((v) => del.run(v.id)))()
  return victims
}

/** Stickers the bot sent in a chat during the last hour (from its own messages). */
export function sentLastHour(chatId, now = nowSec()) {
  return getDb().prepare("SELECT COUNT(*) n FROM messages WHERE chat_id = ? AND is_bot = 1 AND media_type = 'sticker' AND ts > ?").get(chatId, now - 3600).n
}

/** Paths of a chat's stickers (for purge / chat removal). */
export const chatStickerPaths = (chatId) => getDb().prepare('SELECT path FROM stickers WHERE chat_id = ? AND path IS NOT NULL').all(chatId).map((r) => r.path)
