import { getDb } from '../db.js'

export function insertMessage(row) {
  getDb()
    .prepare(`INSERT OR IGNORE INTO messages
      (chat_id, msg_id, sender_jid, sender_name, from_me, is_bot, ts, text, media_type, media_path, quoted_id, raw_message)
      VALUES (@chat_id, @msg_id, @sender_jid, @sender_name, @from_me, @is_bot, @ts, @text, @media_type, @media_path, @quoted_id, @raw_message)`)
    .run({ sender_jid: null, sender_name: null, from_me: 0, is_bot: 0, text: null, media_type: null, media_path: null, quoted_id: null, raw_message: null, ...row })
}

/** Bot-sent message: insert, or mark the row the upsert echo already saved. */
export function saveBotMessage(row) {
  getDb()
    .prepare(`INSERT INTO messages (chat_id, msg_id, sender_jid, sender_name, from_me, is_bot, ts, text, media_type, media_path, quoted_id, raw_message)
      VALUES (@chat_id, @msg_id, NULL, 'AWIC', 1, 1, @ts, @text, @media_type, @media_path, @quoted_id, @raw_message)
      ON CONFLICT(chat_id, msg_id) DO UPDATE SET is_bot = 1, sender_name = 'AWIC', raw_message = excluded.raw_message,
        media_path = COALESCE(excluded.media_path, media_path)`)
    .run({ media_type: null, media_path: null, quoted_id: null, raw_message: null, ...row })
}

export function setMediaPath(chatId, msgId, mediaPath) {
  getDb().prepare('UPDATE messages SET media_path = ? WHERE chat_id = ? AND msg_id = ?').run(mediaPath, chatId, msgId)
}

export function setMessageText(chatId, msgId, text) {
  getDb().prepare('UPDATE messages SET text = ? WHERE chat_id = ? AND msg_id = ?').run(text, chatId, msgId)
}

export function getMessage(chatId, msgId) {
  return getDb().prepare('SELECT * FROM messages WHERE chat_id = ? AND msg_id = ?').get(chatId, msgId)
}

/** Raw message content of a bot-sent row, by id only (Baileys getMessage for retries). */
export function getBotRaw(msgId) {
  return getDb().prepare('SELECT raw_message FROM messages WHERE msg_id = ? AND raw_message IS NOT NULL').get(msgId)?.raw_message
}

/** Last `limit` rows for a chat, oldest first, optionally excluding one message. */
export function recentMessages(chatId, limit, excludeId = null) {
  return getDb()
    .prepare('SELECT * FROM messages WHERE chat_id = ? AND msg_id IS NOT ? ORDER BY ts DESC, rowid DESC LIMIT ?')
    .all(chatId, excludeId, limit)
    .reverse()
}

export function countByChat() {
  return Object.fromEntries(getDb().prepare('SELECT chat_id, COUNT(*) n FROM messages GROUP BY chat_id').all().map((r) => [r.chat_id, r.n]))
}

/** Delete all rows of a chat. Returns the media paths to remove from disk. */
export function purgeChat(chatId) {
  const db = getDb()
  const paths = db.prepare('SELECT media_path FROM messages WHERE chat_id = ? AND media_path IS NOT NULL').all(chatId).map((r) => r.media_path)
  const { changes } = db.prepare('DELETE FROM messages WHERE chat_id = ?').run(chatId)
  return { deleted: changes, paths }
}

/** One retention batch: rows older than `cutoff` (unix sec). Caller removes files, then calls deleteRows. */
export function oldBatch(cutoff, limit = 500) {
  return getDb().prepare('SELECT rowid, media_path FROM messages WHERE ts < ? LIMIT ?').all(cutoff, limit)
}

export function deleteRows(rowids) {
  const db = getDb()
  const del = db.prepare('DELETE FROM messages WHERE rowid = ?')
  db.transaction((ids) => { for (const id of ids) del.run(id) })(rowids)
}
