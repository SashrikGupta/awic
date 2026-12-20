// Regression tests for the limits review: caps count failures, image cap, notices, settings
// ceilings, schedules, photo byte limit, WAL compaction, trace stripping, idle-chat pruning.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awic-limits-'))
process.env.DATA_DIR = dataDir

const { initDb, getDb, compactDb, closeDb } = await import('../src/db.js')
const settings = await import('../src/settings.js')
const { loadChats, upsertChat, updateChat, getChat, pruneIdleChats } = await import('../src/repos/chats.js')
const { logCall, countUsedToday, countImagesTodayUtc } = await import('../src/repos/aiCalls.js')
const { Gate } = await import('../src/agent/gating.js')
const { validateCron, minIntervalMin } = await import('../src/cron/scheduler.js')
const { byteLimit } = await import('../src/media/photos.js')
const { stripImages } = await import('../src/agent/tracing.js')

before(() => {
  initDb(path.join(dataDir, 'awic.db')) // a real file, so WAL behaviour is real
  settings.loadSettings()
  loadChats()
})
after(() => {
  closeDb() // Windows can't delete an open SQLite file (EBUSY)
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('caps count failed attempts; only capped rows are free', () => {
  for (const status of ['ok', 'error', 'rate_limited', 'blocked', 'image_capped', 'capped']) logCall({ chatId: 'c1', source: 'whatsapp', status })
  assert.equal(countUsedToday('c1'), 5)
  assert.equal(countUsedToday(), 5)
})

test('image cap counts image attempts (failed too) since 00:00 UTC', () => {
  logCall({ chatId: 'c1', source: 'whatsapp', kind: 'image', status: 'ok' })
  logCall({ chatId: 'c1', source: 'whatsapp', kind: 'image', status: 'error' })
  logCall({ chatId: 'c1', source: 'whatsapp', kind: 'image', status: 'capped' })
  assert.equal(countImagesTodayUtc(), 2)
  // a row from before today's 00:00 UTC is not counted
  getDb().prepare("INSERT INTO ai_calls (ts, day, source, kind, status) VALUES (?, 'x', 'web', 'image', 'ok')").run(Math.floor(Date.now() / 86400_000) * 86400 - 1)
  assert.equal(countImagesTodayUtc(), 2)
})

test('limit settings have hard floors and ceilings (API and hand-edited DB)', () => {
  assert.match(settings.set('USER_COOLDOWN_SEC', 0), /cannot be below 5/)
  assert.match(settings.set('GLOBAL_DAILY_CAP', 5000), /cannot be above 1000/)
  assert.match(settings.set('MIN_CRON_INTERVAL_MIN', 1), /cannot be below 60/)
  assert.match(settings.set('SEND_GAP_SEC', 99999999), /cannot be above 60/)
  assert.match(settings.set('IMAGE_DAILY_CAP', 1000), /cannot be above 200/)
  assert.match(settings.set('MAX_PHOTO_MB', 500), /cannot be above 10/)
  // a value written straight into the DB is clamped on read
  getDb().prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('USER_COOLDOWN_SEC', '0', 0)").run()
  settings.loadSettings()
  assert.equal(settings.get('USER_COOLDOWN_SEC'), 5)
  assert.equal(settings.get('IMAGE_DAILY_CAP'), 50)
  assert.equal(updateChat('nope', { daily_cap: 1 }), 'Unknown chat')
  upsertChat('g1@g.us', { name: 'G', isGroup: true })
  assert.match(updateChat('g1@g.us', { daily_cap: 501 }), /0 to 500/)
})

test('schedules: never more often than every 60 minutes', () => {
  assert.equal(minIntervalMin(), 60)
  assert.match(validateCron('* * * * *', minIntervalMin()), /minimum is 60/)
  assert.match(validateCron('*/30 * * * *', minIntervalMin()), /minimum is 60/)
  assert.equal(validateCron('0 9 * * *', minIntervalMin()), null)
})

test('gate: notice budget and prune-only memory relief', () => {
  let t = 0
  const g = new Gate({ now: () => t })
  for (let i = 0; i < 20; i++) assert.equal(g.budget('n:c1:day', 20), true)
  assert.equal(g.budget('n:c1:day', 20), false)
  assert.equal(g.budget('n:c2:day', 20), true)
  g.cooldownOk('old', 30)
  t = 20_000
  g.cooldownOk('live', 30)
  t = 31_000
  g.pruneExpired(30)
  assert.equal(g.lastByUser.has('old'), false) // expired, dropped
  assert.equal(g.cooldownOk('live', 30), false) // still cooling down: not reset by memory relief
})

test('photo download is cut off at the byte limit, whatever size the sender declared', async () => {
  const chunks = Array.from({ length: 10 }, () => Buffer.alloc(1024 * 1024))
  let written = 0
  const sink = new Writable({ write(c, _e, cb) { written += c.length; cb() } })
  await assert.rejects(pipeline(Readable.from(chunks), byteLimit(3 * 1024 * 1024), sink), /larger than 3 MB/)
  assert.ok(written <= 3 * 1024 * 1024)
})

test('WAL is truncated after compaction; VACUUM is skipped without room', () => {
  const db = getDb()
  db.exec('CREATE TABLE IF NOT EXISTS filler (t TEXT)')
  const ins = db.prepare('INSERT INTO filler (t) VALUES (?)')
  db.transaction(() => { for (let i = 0; i < 20000; i++) ins.run('x'.repeat(200)) })()
  db.exec('DELETE FROM filler')
  const wal = path.join(dataDir, 'awic.db-wal')
  assert.ok(fs.statSync(wal).size > 1024 * 1024)
  assert.equal(compactDb(1024), false) // not enough room: checkpoint only
  assert.equal(fs.statSync(wal).size, 0)
  assert.equal(compactDb(Infinity), true)
  assert.equal(fs.statSync(wal).size, 0)
  assert.equal(db.pragma('journal_size_limit', { simple: true }), 67108864)
})

test('traces never carry photos', () => {
  const big = 'data:image/jpeg;base64,' + 'A'.repeat(5000)
  const out = stripImages({ messages: [[{ content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: big }] }]] })
  assert.equal(out.messages[0][0].content[0].text, 'hi')
  assert.match(out.messages[0][0].content[1].image_url, /^\[image omitted/)
})

test('idle stranger chats are pruned; groups, enabled and configured chats stay', () => {
  const old = Math.floor(Date.now() / 1000) - 40 * 86400
  upsertChat('stranger@s.whatsapp.net', {})
  upsertChat('friend@s.whatsapp.net', {})
  updateChat('friend@s.whatsapp.net', { enabled: true })
  upsertChat('tuned@s.whatsapp.net', {})
  updateChat('tuned@s.whatsapp.net', { system_prompt: 'be nice' })
  getDb().prepare('UPDATE chats SET updated_at = ?').run(old)
  loadChats()
  assert.equal(pruneIdleChats(30), 1)
  assert.equal(getChat('stranger@s.whatsapp.net'), undefined)
  assert.ok(getChat('friend@s.whatsapp.net'))
  assert.ok(getChat('tuned@s.whatsapp.net'))
  assert.ok(getChat('g1@g.us'))
})
