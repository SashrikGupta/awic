import { getDb } from '../db.js'
import { dayKey, nowSec } from '../util/time.js'

export function logCall({ chatId, userJid, source, kind = 'text', model, inputTokens, outputTokens, status, error, detail }) {
  getDb()
    .prepare(`INSERT INTO ai_calls (ts, day, chat_id, user_jid, source, kind, model, input_tokens, output_tokens, status, error, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(nowSec(), dayKey(), chatId || null, userJid || null, source, kind, model || null, inputTokens ?? null, outputTokens ?? null, status,
      error ? String(error).slice(0, 500) : null, detail ? String(detail).slice(0, 2500) : null)
}

/** Successful calls today (IST): for one chat, or for all chats when chatId is omitted. */
export function countOkToday(chatId) {
  const day = dayKey()
  if (chatId === undefined) return getDb().prepare("SELECT COUNT(*) n FROM ai_calls WHERE day = ? AND status = 'ok'").get(day).n
  return getDb().prepare("SELECT COUNT(*) n FROM ai_calls WHERE day = ? AND chat_id IS ? AND status = 'ok'").get(day, chatId).n
}

/**
 * Calls today (IST) that count toward the caps: every run that got past the gate,
 * failed or not (a failed Gemini/Cloudflare call can still cost quota). Only 'capped'
 * rows are free. For one chat, or for all chats when chatId is omitted.
 */
export function countUsedToday(chatId) {
  const day = dayKey()
  // voice notes have their own character budget (VOICE_DAILY_CHAR_CAP), so they don't use up replies
  if (chatId === undefined) return getDb().prepare("SELECT COUNT(*) n FROM ai_calls WHERE day = ? AND status != 'capped' AND kind != 'voice'").get(day).n
  return getDb().prepare("SELECT COUNT(*) n FROM ai_calls WHERE day = ? AND chat_id IS ? AND status != 'capped' AND kind != 'voice'").get(day, chatId).n
}

/** Calls of one kind today (IST), failed ones included (they can still cost quota). */
export function countKindToday(kind) {
  return getDb().prepare("SELECT COUNT(*) n FROM ai_calls WHERE day = ? AND kind = ? AND status != 'capped'").get(dayKey(), kind).n
}

/** Characters spoken today (IST) by successful voice notes; stored in output_tokens. */
export function voiceCharsToday() {
  return getDb().prepare("SELECT COALESCE(SUM(output_tokens), 0) n FROM ai_calls WHERE day = ? AND kind = 'voice' AND status = 'ok'").get(dayKey()).n
}

/**
 * Image attempts since 00:00 UTC (when Cloudflare's free Neurons reset), failed ones included.
 * kind 'image' = text-to-image, 'edit' = image-to-image.
 */
export function countImagesTodayUtc(now = Date.now(), kind = 'image') {
  const since = Math.floor(now / 86400_000) * 86400
  return getDb().prepare("SELECT COUNT(*) n FROM ai_calls WHERE ts >= ? AND kind = ? AND status != 'capped'").get(since, kind).n
}

/** Today's (IST) successful calls by kind: { text: 12, image: 2, voice: 1, ... }. */
export function todayByKind() {
  return Object.fromEntries(getDb().prepare("SELECT kind, COUNT(*) n FROM ai_calls WHERE day = ? AND status = 'ok' GROUP BY kind").all(dayKey()).map((r) => [r.kind, r.n]))
}

export function todayByStatus() {
  return getDb().prepare('SELECT status, COUNT(*) n FROM ai_calls WHERE day = ? GROUP BY status').all(dayKey())
}

/** Per day and chat for the last `days` days. */
export function usage(days = 7) {
  const since = dayKey(Date.now() - (days - 1) * 86400_000)
  return getDb()
    .prepare(`SELECT day, chat_id, COUNT(*) calls, SUM(status = 'ok') ok,
        COALESCE(SUM(input_tokens), 0) input_tokens, COALESCE(SUM(output_tokens), 0) output_tokens
      FROM ai_calls WHERE day >= ? GROUP BY day, chat_id ORDER BY day DESC`)
    .all(since)
}

export function recentCalls(limit = 30) {
  return getDb().prepare('SELECT * FROM ai_calls ORDER BY id DESC LIMIT ?').all(limit)
}

export function trimCalls(olderThanDays = 90) {
  return getDb().prepare('DELETE FROM ai_calls WHERE ts < ?').run(nowSec() - olderThanDays * 86400).changes
}
