import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { initDb } from '../src/db.js'
import { loadSettings } from '../src/settings.js'
import { loadChats } from '../src/repos/chats.js'
import { createApp } from '../src/web/server.js'

let server
let base

before(async () => {
  initDb(':memory:')
  loadSettings()
  loadChats()
  server = createApp().listen(0, '127.0.0.1')
  await new Promise((r) => server.once('listening', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => {
  server.closeAllConnections?.()
  server.close()
})

const post = (path, body, headers = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })

test('healthz is public', async () => {
  const r = await fetch(`${base}/healthz`)
  assert.equal(r.status, 200)
  assert.ok('whatsapp' in (await r.json()))
})

test('api routes need a session', async () => {
  assert.equal((await fetch(`${base}/api/status`)).status, 401)
  assert.equal((await fetch(`${base}/api/settings`)).status, 401)
})

test('login works, cookie grants access, non-JSON writes are refused', async () => {
  const r = await post('/login', { password: '19092004' })
  assert.equal(r.status, 200)
  const cookie = r.headers.get('set-cookie').split(';')[0]
  assert.match(r.headers.get('set-cookie'), /HttpOnly/)
  assert.match(r.headers.get('set-cookie'), /SameSite=Strict/)
  const s = await fetch(`${base}/api/settings`, { headers: { cookie } })
  assert.equal(s.status, 200)
  const bad = await fetch(`${base}/api/settings`, { method: 'PUT', headers: { cookie, 'content-type': 'text/plain' }, body: 'x' })
  assert.equal(bad.status, 415)
  const pg = await post('/api/trigger', { prompt: 'hi' }, { cookie })
  const body = await pg.json()
  assert.equal(body.status, 'error') // no Gemini key in tests
  assert.match(body.error, /No Gemini key set/)
})

test('sixth wrong password in an hour gets 429', async () => {
  const codes = []
  for (let i = 0; i < 6; i++) codes.push((await post('/login', { password: 'nope' })).status)
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429])
})
