// The only module that writes to `chats`. SQLite and the in-memory Map change together.
import { getDb } from '../db.js'
import * as settings from '../settings.js'
import { nowSec } from '../util/time.js'

const cache = new Map()

export function loadChats() {
  cache.clear()
  for (const row of getDb().prepare('SELECT * FROM chats').all()) cache.set(row.chat_id, row)
}

export const getChat = (chatId) => (chatId ? cache.get(chatId) : undefined)

export const isEnabled = (chatId) => !!getChat(chatId)?.enabled

export function listChats() {
  return [...cache.values()].sort((a, b) => b.enabled - a.enabled || (a.name || a.chat_id).localeCompare(b.name || b.chat_id))
}

/** Insert a chat we just learned about (always disabled), or refresh its name. Never touches `enabled`. */
export function upsertChat(chatId, { name, isGroup, forceName = false } = {}) {
  const existing = cache.get(chatId)
  const now = nowSec()
  if (!existing) {
    getDb()
      .prepare('INSERT OR IGNORE INTO chats (chat_id, name, is_group, enabled, mode, daily_cap, created_at, updated_at) VALUES (?, ?, ?, 0, \'owner\', ?, ?, ?)')
      .run(chatId, name || null, isGroup ? 1 : 0, settings.get('DEFAULT_CHAT_DAILY_CAP'), now, now)
  } else if (name && (forceName || !existing.name) && name !== existing.name) {
    getDb().prepare('UPDATE chats SET name = ?, updated_at = ? WHERE chat_id = ?').run(name, now, chatId)
  } else {
    return existing
  }
  const row = getDb().prepare('SELECT * FROM chats WHERE chat_id = ?').get(chatId)
  cache.set(chatId, row)
  return row
}

/** "@bob, Hey Bob ,,@bob" -> "@bob, Hey Bob" (trimmed, de-duplicated case-insensitively). */
export function normalizeTriggerWords(value) {
  const seen = new Set()
  const out = []
  for (const w of String(value ?? '').split(',').map((s) => s.trim().replace(/\s+/g, ' '))) {
    if (!w || seen.has(w.toLowerCase())) continue
    seen.add(w.toLowerCase())
    out.push(w)
  }
  return out.join(', ')
}

/** This chat's trigger words, or the global TRIGGER_WORDS when it has none. */
export function triggerWordsFor(chat) {
  const own = normalizeTriggerWords(chat?.trigger_words)
  return own ? own.split(', ') : settings.getList('TRIGGER_WORDS')
}

/** This chat's system prompt, or the global SYSTEM_PROMPT when it has none. */
export function systemPromptFor(chat) {
  return String(chat?.system_prompt || '').trim() || settings.get('SYSTEM_PROMPT')
}

/** Change enabled / mode / daily_cap / name / trigger_words / system_prompt. Returns the updated row or an error string. */
export function updateChat(chatId, patch) {
  const row = cache.get(chatId)
  if (!row) return 'Unknown chat'
  const next = { ...row }
  if (patch.enabled !== undefined) next.enabled = patch.enabled ? 1 : 0
  if (patch.mode !== undefined) {
    if (!['owner', 'all'].includes(patch.mode)) return 'mode must be owner or all'
    next.mode = patch.mode
  }
  if (patch.daily_cap !== undefined) {
    const cap = Number(patch.daily_cap)
    if (!Number.isInteger(cap) || cap < 0 || cap > 500) return 'daily_cap must be a whole number from 0 to 500'
    next.daily_cap = cap
  }
  if (patch.name !== undefined) next.name = String(patch.name).slice(0, 200) || null
  if (patch.trigger_words !== undefined) {
    const words = normalizeTriggerWords(patch.trigger_words)
    if (words.length > 500) return 'Trigger words are too long (max 500 characters)'
    if (words && words.split(', ').some((w) => w.length < 2)) return 'Each trigger word needs at least 2 characters'
    next.trigger_words = words || null
  }
  if (patch.system_prompt !== undefined) {
    const prompt = String(patch.system_prompt ?? '').trim()
    if (prompt.length > 8000) return 'System prompt is too long (max 8000 characters)'
    next.system_prompt = prompt || null
  }
  next.updated_at = nowSec()
  getDb()
    .prepare('UPDATE chats SET enabled = ?, mode = ?, daily_cap = ?, name = ?, trigger_words = ?, system_prompt = ?, updated_at = ? WHERE chat_id = ?')
    .run(next.enabled, next.mode, next.daily_cap, next.name, next.trigger_words ?? null, next.system_prompt ?? null, next.updated_at, chatId)
  cache.set(chatId, next)
  return next
}

/**
 * Every unknown sender gets a (disabled) row so it shows on the page. Drop the ones nobody
 * turned on or configured and that have been quiet for `days`, so strangers messaging the
 * number can't grow the table forever. Groups, enabled chats and chats with schedules stay.
 */
export function pruneIdleChats(days = 30, now = nowSec()) {
  const removed = getDb()
    .prepare(`DELETE FROM chats WHERE enabled = 0 AND is_group = 0 AND trigger_words IS NULL AND system_prompt IS NULL
      AND updated_at < ? AND chat_id NOT IN (SELECT chat_id FROM schedules)
      AND chat_id NOT IN (SELECT chat_id FROM ref_images) AND chat_id NOT IN (SELECT chat_id FROM memory_notes)`)
    .run(now - days * 86400).changes
  if (removed) loadChats()
  return removed
}

// ---------- agent kill switch ("@server_room spin down agent") ----------
// Stored as an internal setting so it survives restarts. While down, nothing reaches the
// AI (WhatsApp, schedules, web); messages are still stored.

export const isAgentDown = () => settings.getInternal('_agent_down') === '1'

export const agentDownSince = () => Number(settings.getInternal('_agent_down_at') || 0) || null

export function setAgentDown(down) {
  settings.setInternal('_agent_down', down ? '1' : '0')
  settings.setInternal('_agent_down_at', down ? String(nowSec()) : '')
}

/** First boot only: enable SEED_CHAT_IDS in owner mode. */
export function seedChats(ids) {
  if (settings.getInternal('_seeded')) return
  for (const id of ids) {
    upsertChat(id, {})
    updateChat(id, { enabled: true, mode: 'owner' })
  }
  settings.setInternal('_seeded', '1')
}
