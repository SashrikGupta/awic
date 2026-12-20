import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { initDb } from '../src/db.js'
import * as settings from '../src/settings.js'
import { loadChats, upsertChat, updateChat, getChat, isEnabled, triggerWordsFor, systemPromptFor, normalizeTriggerWords } from '../src/repos/chats.js'
import { insertMessage, recentMessages, saveBotMessage, getMessage } from '../src/repos/messages.js'
import { logCall, countOkToday } from '../src/repos/aiCalls.js'
import { runRetention } from '../src/cron/maintenance.js'

before(() => {
  initDb(':memory:')
  settings.loadSettings()
  loadChats()
})

test('settings: defaults, typed values, hard ceilings', () => {
  assert.equal(settings.get('USER_COOLDOWN_SEC'), 30)
  assert.equal(settings.get('LANGSMITH_TRACING'), false)
  assert.equal(settings.set('DATA_BUDGET_MB', 5000), 'Max size of data/ (MB) cannot be above 2048')
  assert.equal(settings.set('DATA_BUDGET_MB', 1500), null)
  assert.equal(settings.get('DATA_BUDGET_MB'), 1500)
  assert.equal(settings.set('MEMORY_LIMIT_MB', 900), 'Max process memory (MB) cannot be above 512')
  assert.equal(settings.set('IMAGE_PROVIDER', 'nope').startsWith('Provider must be one of'), true)
  assert.equal(settings.set('LANGSMITH_API_KEY', 'lsv2SECRET1234'), null)
  const ui = settings.listForUi().known.find((k) => k.key === 'LANGSMITH_API_KEY')
  assert.equal(ui.value, '••••1234')
  assert.equal(settings.get('GROQ_FALLBACK_ON'), false) // every new feature starts off
  assert.equal(settings.get('ELEVENLABS_MODEL'), 'eleven_v3')
  assert.equal(settings.set('MY_CUSTOM', 'abc'), null)
  assert.ok(settings.listForUi().custom.some((c) => c.key === 'MY_CUSTOM'))
  assert.equal(settings.listForUi().custom.some((c) => c.key.startsWith('_')), false)
  assert.equal(settings.set('bad key!', 'x'), 'Invalid key name: bad key!')
})

test('chats: new chats start disabled; updates hit db and cache', () => {
  upsertChat('1@g.us', { name: 'Friends', isGroup: true })
  assert.equal(isEnabled('1@g.us'), false)
  updateChat('1@g.us', { enabled: true, mode: 'all', daily_cap: 3 })
  assert.equal(getChat('1@g.us').mode, 'all')
  loadChats() // reload from db
  assert.equal(getChat('1@g.us').enabled, 1)
  assert.equal(updateChat('1@g.us', { mode: 'x' }), 'mode must be owner or all')
})

test('messages: recent excludes trigger; bot save marks echo row', () => {
  for (let i = 0; i < 5; i++) insertMessage({ chat_id: '1@g.us', msg_id: `m${i}`, ts: 1000 + i, text: `t${i}` })
  const rows = recentMessages('1@g.us', 3, 'm4')
  assert.deepEqual(rows.map((r) => r.msg_id), ['m1', 'm2', 'm3'])
  insertMessage({ chat_id: '1@g.us', msg_id: 'b1', ts: 2000, text: 'echo', from_me: 1 })
  saveBotMessage({ chat_id: '1@g.us', msg_id: 'b1', ts: 2000, text: 'echo', raw_message: '{}' })
  assert.equal(getMessage('1@g.us', 'b1').is_bot, 1)
})

test('caps count only ok rows for today', () => {
  logCall({ chatId: '1@g.us', source: 'whatsapp', status: 'ok' })
  logCall({ chatId: '1@g.us', source: 'whatsapp', status: 'error' })
  logCall({ chatId: null, source: 'web', status: 'ok' })
  assert.equal(countOkToday('1@g.us'), 1)
  assert.equal(countOkToday(), 2)
})

test('retention deletes rows older than RETENTION_DAYS', () => {
  const now = 100 * 86400
  insertMessage({ chat_id: '1@g.us', msg_id: 'old', ts: now - 31 * 86400, text: 'old' })
  insertMessage({ chat_id: '1@g.us', msg_id: 'new', ts: now - 29 * 86400, text: 'new' })
  const deleted = runRetention(now)
  assert.ok(deleted >= 1)
  assert.equal(getMessage('1@g.us', 'old'), undefined)
  assert.ok(getMessage('1@g.us', 'new'))
})

test('per-chat trigger words and system prompt, with global fallback', () => {
  upsertChat('2@g.us', { name: 'Team', isGroup: true })
  let c = getChat('2@g.us')
  assert.deepEqual(triggerWordsFor(c), settings.getList('TRIGGER_WORDS'))
  assert.equal(systemPromptFor(c), settings.get('SYSTEM_PROMPT'))

  c = updateChat('2@g.us', { trigger_words: ' @jarvis ,, Hey  Jarvis, @JARVIS ', system_prompt: '  Talk like a pirate.  ' })
  assert.equal(c.trigger_words, '@jarvis, Hey Jarvis')
  assert.deepEqual(triggerWordsFor(c), ['@jarvis', 'Hey Jarvis'])
  assert.equal(systemPromptFor(c), 'Talk like a pirate.')

  loadChats() // survives a reload from SQLite
  assert.equal(getChat('2@g.us').trigger_words, '@jarvis, Hey Jarvis')
  assert.equal(getChat('2@g.us').system_prompt, 'Talk like a pirate.')

  assert.equal(updateChat('2@g.us', { trigger_words: '@j, x' }), 'Each trigger word needs at least 2 characters')
  assert.match(updateChat('2@g.us', { system_prompt: 'x'.repeat(8001) }), /too long/)

  c = updateChat('2@g.us', { trigger_words: '', system_prompt: '   ' }) // empty = back to global
  assert.equal(c.trigger_words, null)
  assert.equal(c.system_prompt, null)
  assert.deepEqual(triggerWordsFor(c), settings.getList('TRIGGER_WORDS'))
  assert.equal(normalizeTriggerWords('a1, A1 , b2'), 'a1, b2')
})
