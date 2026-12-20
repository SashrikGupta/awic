// Self-learning summary: trigger, background job, injection into the context, switch, routes,
// and media staying out of history and summaries.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awic-sum-'))
process.env.DATA_DIR = dataDir

const { initDb, getDb, closeDb } = await import('../src/db.js')
const settings = await import('../src/settings.js')
const keys = await import('../src/repos/keys.js')
const { loadChats, upsertChat, updateChat } = await import('../src/repos/chats.js')
const { insertMessage } = await import('../src/repos/messages.js')
const { getSummary, setSummary } = await import('../src/repos/summaries.js')
const { summaryDue, historyWindow, queueSummary, summarizeChat } = await import('../src/agent/summarize.js')
const { runAgent } = await import('../src/agent/runAgent.js')
const { buildContext } = await import('../src/agent/prompt.js')
const { createApp } = await import('../src/web/server.js')

const CHAT = '1203630009@g.us'
const bodies = [] // { kind: 'summary' | 'reply', json }
let summaryText = '- Rahul plans a Goa trip in March\n- Running joke: Priya\'s chai'

const fake = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const json = JSON.parse(Buffer.concat(chunks).toString())
    const sys = JSON.stringify(json.systemInstruction || '')
    const kind = /keep the long-term memory/.test(sys) ? 'summary' : 'reply'
    bodies.push({ kind, json })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: kind === 'summary' ? summaryText : 'ok!' }] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 },
    }))
  })
})

let web
let base
let cookie

function fillChat(n, { chars = 200, from = 1_000_000 } = {}) {
  for (let i = 0; i < n; i++) {
    insertMessage({ chat_id: CHAT, msg_id: `m${from + i}`, sender_name: i % 2 ? 'Rahul' : 'Priya', ts: from + i * 60, text: `msg ${i} ${'x'.repeat(chars)}` })
  }
}

before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  initDb(':memory:')
  settings.loadSettings()
  loadChats()
  keys.addKey('gemini', { secret: 'test-key' })
  settings.set('GEMINI_BASE_URL', `http://127.0.0.1:${fake.address().port}`)
  settings.set('HISTORY_MESSAGES', 10)
  settings.set('SUMMARY_TRIGGER_CHARS', 2000)
  upsertChat(CHAT, { name: 'Trip gang', isGroup: true })
  updateChat(CHAT, { enabled: true, mode: 'all' })
  web = createApp().listen(0, '127.0.0.1')
  await new Promise((r) => web.once('listening', r))
  base = `http://127.0.0.1:${web.address().port}`
  const r = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: '19092004' }) })
  cookie = r.headers.get('set-cookie').split(';')[0]
})
after(() => {
  for (const s of [fake, web]) {
    s.closeAllConnections?.()
    s.close()
  }
  closeDb()
  fs.rmSync(dataDir, { recursive: true, force: true })
})
beforeEach(() => {
  getDb().prepare('DELETE FROM messages').run()
  getDb().prepare('DELETE FROM chat_summaries').run()
  getDb().prepare('DELETE FROM ai_calls').run()
  bodies.length = 0
  settings.set('MEMORY_SUMMARY_ON', false)
})

test('due only when switched on and enough chat has left the context', () => {
  fillChat(10) // all inside the 10-message window
  assert.equal(summaryDue(CHAT, historyWindow(CHAT).startTs), false)
  fillChat(20, { from: 2_000_000 }) // the first 10 (2,000+ chars) are now outside
  assert.equal(summaryDue(CHAT, historyWindow(CHAT).startTs), false) // switch off
  settings.set('MEMORY_SUMMARY_ON', true)
  assert.equal(summaryDue(CHAT, historyWindow(CHAT).startTs), true)
  // once covered, it's not due again until another 2,000 characters pile up
  setSummary(CHAT, 'old', historyWindow(CHAT).startTs - 1)
  assert.equal(summaryDue(CHAT, historyWindow(CHAT).startTs), false)
})

test('a reply queues one background job; the summary covers only what left the context', async () => {
  settings.set('MEMORY_SUMMARY_ON', true)
  fillChat(30)
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'hi', sendToChat: false })
  assert.equal(r.status, 'ok')
  // the job runs after the reply, through the same AI slot
  for (let i = 0; i < 100 && !getSummary(CHAT); i++) await new Promise((res) => setTimeout(res, 20))
  const s = getSummary(CHAT)
  assert.match(s.summary, /Goa trip/)
  assert.equal(s.covered_until_ts, historyWindow(CHAT).startTs - 60) // the newest message outside the window
  const sumReq = bodies.find((b) => b.kind === 'summary').json
  const sent = JSON.stringify(sumReq.contents)
  assert.match(sent, /msg 0 /)
  assert.doesNotMatch(sent, /msg 29 /) // still in the recent window, not summarized
  const kinds = getDb().prepare('SELECT kind, status FROM ai_calls ORDER BY id').all()
  assert.deepEqual(kinds, [{ kind: 'text', status: 'ok' }, { kind: 'summary', status: 'ok' }])
})

test('the summary is part of the context only while the switch is on', async () => {
  setSummary(CHAT, '- Rahul is the trip planner', 0)
  fillChat(3)
  await runAgent({ source: 'web', chatId: CHAT, prompt: 'who plans trips?', sendToChat: false })
  assert.doesNotMatch(JSON.stringify(bodies.at(-1).json.systemInstruction), /trip planner/)
  settings.set('MEMORY_SUMMARY_ON', true)
  await runAgent({ source: 'web', chatId: CHAT, prompt: 'who plans trips?', sendToChat: false })
  assert.match(JSON.stringify(bodies.at(-1).json.systemInstruction), /running summary of older messages[^"]*Rahul is the trip planner/)
})

test('media never reach history or the summarizer: only placeholders', async () => {
  settings.set('MEMORY_SUMMARY_ON', true)
  insertMessage({ chat_id: CHAT, msg_id: 'p1', sender_name: 'Priya', ts: 500, text: 'look', media_type: 'image', media_path: 'photos/x.jpg' })
  insertMessage({ chat_id: CHAT, msg_id: 'v1', sender_name: 'Rahul', ts: 501, text: '[voice note]', media_type: 'audio' })
  insertMessage({ chat_id: CHAT, msg_id: 's1', sender_name: 'Rahul', ts: 502, text: '[sticker: facepalm]', media_type: 'sticker' })
  const ctx = buildContext(getDb().prepare('SELECT * FROM messages ORDER BY ts').all(), 5000)
  assert.match(ctx, /\[photo\] look/)
  assert.match(ctx, /\[voice note\]/)
  assert.match(ctx, /\[sticker: facepalm\]/)
  assert.doesNotMatch(ctx, /photos\/x\.jpg|base64/)
  fillChat(12, { from: 3_000_000 })
  await summarizeChat(CHAT, { fresh: true })
  const req = JSON.stringify(bodies.find((b) => b.kind === 'summary').json)
  assert.doesNotMatch(req, /inline_?[dD]ata|base64|photos\/x\.jpg/)
  assert.match(req, /\[photo\] look/)
})

test('website: view, edit, download, regenerate, clear (login needed)', async () => {
  const id = encodeURIComponent(CHAT)
  assert.equal((await fetch(`${base}/api/chats/${id}/summary`)).status, 401)
  const call = (method, p, body) => fetch(base + p, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
  assert.equal((await (await call('GET', `/api/chats/${id}/summary`)).json()).summary, '')
  const edited = await (await call('PUT', `/api/chats/${id}/summary`, { summary: '- hand written' })).json()
  assert.equal(edited.summary, '- hand written')
  const md = await call('GET', `/api/chats/${id}/summary.md`)
  assert.match(md.headers.get('content-disposition'), /Trip-gang-summary\.md/)
  assert.match(await md.text(), /# Trip gang: what AWIC remembers\n\n- hand written/)
  // regenerate with nothing outside the window yet
  assert.equal((await call("POST", `/api/chats/${id}/summary/regenerate`, {})).status, 400)
  fillChat(25)
  summaryText = '- fresh summary'
  const regen = await (await call("POST", `/api/chats/${id}/summary/regenerate`, {})).json()
  assert.equal(regen.summary, '- fresh summary')
  assert.doesNotMatch(JSON.stringify(bodies.at(-1).json.contents), /hand written/) // fresh = old summary ignored
  assert.equal((await (await call('DELETE', `/api/chats/${id}/summary`)).json()).summary, '')
})

test('queueSummary: one job per chat at a time, nothing when not due', async () => {
  settings.set('MEMORY_SUMMARY_ON', true)
  assert.equal(await queueSummary(CHAT), null) // nothing to summarize
  fillChat(30)
  const [a, b] = [queueSummary(CHAT), queueSummary(CHAT)]
  assert.ok(await a)
  assert.equal(await b, null)
  assert.equal(bodies.filter((x) => x.kind === 'summary').length, 1)
})
