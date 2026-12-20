// Dashboard routes for the reference library, memory and the kill switch.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Jimp } from 'jimp'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awic-weblib-'))
process.env.DATA_DIR = dataDir

const { initDb } = await import('../src/db.js')
const { loadSettings } = await import('../src/settings.js')
const { loadChats, upsertChat } = await import('../src/repos/chats.js')
const { createApp } = await import('../src/web/server.js')

const CHAT = '1203630002@g.us'
let server
let base
let cookie

before(async () => {
  initDb(':memory:')
  loadSettings()
  loadChats()
  upsertChat(CHAT, { name: 'Group', isGroup: true })
  server = createApp().listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${server.address().port}`
  const r = await fetch(`${base}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: '19092004' }) })
  cookie = r.headers.get('set-cookie').split(';')[0]
})
after(() => {
  server.closeAllConnections?.()
  server.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

const call = (method, p, body) =>
  fetch(base + p, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })

test('library: upload past the 1 MB JSON limit, list, serve, edit, delete', async () => {
  // a noisy 1024x1024 JPEG is well over 1 MB as base64
  const img = new Jimp({ width: 1024, height: 1024, color: 0x000000ff })
  for (let i = 0; i < img.bitmap.data.length; i++) img.bitmap.data[i] = (i * 7919) % 251
  const b64 = (await img.getBuffer('image/jpeg', { quality: 100 })).toString('base64')
  assert.ok(b64.length > 1024 * 1024)

  const id = encodeURIComponent(CHAT)
  const created = await call('POST', `/api/chats/${id}/library`, { name: 'people', description: 'A = Rahul', image: `data:image/jpeg;base64,${b64}` })
  assert.equal(created.status, 200, await created.clone().text())
  const ref = await created.json()

  const list = await (await call('GET', `/api/chats/${id}/library`)).json()
  assert.equal(list.max, 3)
  assert.equal(list.items.length, 1)
  const served = await call('GET', ref.url)
  assert.equal(served.status, 200)
  assert.match(served.headers.get('content-type'), /image\/jpeg/)

  const edited = await (await call('PATCH', `/api/library/${ref.id}`, { description: 'A = Rahul, B = Priya' })).json()
  assert.equal(edited.description, 'A = Rahul, B = Priya')
  const chats = await (await call('GET', '/api/chats')).json()
  assert.equal(chats.find((c) => c.chat_id === CHAT).refs, 1)

  assert.equal((await call('DELETE', `/api/library/${ref.id}`)).status, 200)
  assert.equal((await call('GET', ref.url)).status, 404)

  // other routes keep the 1 MB limit
  const big = await call('PUT', '/api/settings', { TRIGGER_WORDS: 'x'.repeat(1.5 * 1024 * 1024) })
  assert.equal(big.status, 413)
})

test('memory notes and the kill switch from the dashboard', async () => {
  const id = encodeURIComponent(CHAT)
  const m = await (await call('POST', `/api/chats/${id}/memory`, { text: 'Standup is at 10' })).json()
  assert.equal(m.notes.length, 1)
  assert.equal(m.cap, 1500)
  assert.ok(m.used > 0)
  const after = await (await call('DELETE', `/api/memory/${m.notes[0].id}`)).json()
  assert.equal(after.notes.length, 0)

  assert.equal((await (await call('POST', '/api/agent', { down: true })).json()).down, true)
  assert.equal((await (await call('GET', '/api/status')).json()).agent.down, true)
  const r = await (await call('POST', '/api/trigger', { prompt: 'hi' })).json()
  assert.equal(r.status, 'paused')
  assert.equal((await (await call('POST', '/api/agent', { down: false })).json()).down, false)
})
