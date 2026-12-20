// Key pools (rotate on limits / bad keys, one round, sticky on the key that worked), the
// Gemini -> Groq -> OpenRouter layers, migration 5 and the .env importer.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awic-keys-'))
process.env.DATA_DIR = dataDir

const { initDb, closeDb, getDb, MIGRATIONS } = await import('../src/db.js')
const settings = await import('../src/settings.js')
const keys = await import('../src/repos/keys.js')
const { withKeyPool, rotationOrder } = await import('../src/agent/keyPool.js')
const { invokeWithFallback, messageText, classifyError } = await import('../src/agent/llm.js')
const { parseKeyFile } = await import('../src/tools/importKeys.js')
const { SystemMessage, HumanMessage } = await import('@langchain/core/messages')

// fake providers: each key's behaviour is set in `behaviour` (status code, or 'ok')
const behaviour = new Map()
const seen = [] // { provider, key, body }
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    const send = (status, json) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(json))
    }
    if (req.url.includes(':generateContent')) {
      const key = req.headers['x-goog-api-key']
      seen.push({ provider: 'gemini', key, body })
      const b = behaviour.get(key) ?? 'ok'
      if (b !== 'ok') return send(b, { error: { code: b, message: b === 429 ? 'Resource has been exhausted (e.g. check quota).' : b === 400 ? 'API key not valid. Please pass a valid API key.' : 'boom', status: b === 429 ? 'RESOURCE_EXHAUSTED' : 'X' } })
      return send(200, { candidates: [{ content: { role: 'model', parts: [{ text: `gemini says hi (${key})` }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 } })
    }
    if (req.url.endsWith('/chat/completions')) {
      const provider = req.url.startsWith('/or/') ? 'openrouter' : 'groq'
      const key = String(req.headers.authorization || '').replace(/^Bearer /, '')
      seen.push({ provider, key, body })
      const b = behaviour.get(key) ?? 'ok'
      if (b !== 'ok') return send(b, { error: { message: b === 429 ? 'Rate limit reached' : 'Invalid API Key', type: 'x' } })
      return send(200, {
        id: 'c1', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: `${provider} says hi` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      })
    }
    send(404, {})
  })
})

const msgs = () => [new SystemMessage('be brief'), new HumanMessage({ content: [{ type: 'text', text: 'hello' }, { type: 'image_url', image_url: 'data:image/jpeg;base64,/9j/AAAA' }] })]

before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  initDb(':memory:')
  settings.loadSettings()
  settings.set('GEMINI_BASE_URL', base)
  settings.set('GROQ_BASE_URL', base)
  settings.set('OPENROUTER_BASE_URL', `${base}/or`)
})
after(() => {
  server.closeAllConnections?.()
  server.close()
  closeDb()
  fs.rmSync(dataDir, { recursive: true, force: true })
})
beforeEach(() => {
  getDb().prepare('DELETE FROM api_keys').run()
  behaviour.clear()
  seen.length = 0
  settings.set('GROQ_FALLBACK_ON', false)
  settings.set('OPENROUTER_FALLBACK_ON', false)
})

test('migration 5: old single keys move into the pools and the settings are cleared', () => {
  const file = path.join(dataDir, 'v4.db')
  const old = new Database(file)
  for (const m of MIGRATIONS.slice(0, 4)) old.exec(m)
  old.pragma('user_version = 4')
  const ins = old.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)")
  ins.run('GEMINI_API_KEY', ' AIzaOLD1 ')
  ins.run('CLOUDFLARE_ACCOUNT_ID', 'acc1')
  ins.run('CLOUDFLARE_API_TOKEN', 'cftok')
  ins.run('CLOUDFLARE_EDIT_API_TOKEN', '') // empty: nothing to move
  ins.run('POLLINATIONS_API_KEY', 'pk')
  ins.run('GEMINI_MODEL', 'gemini-2.5-flash')
  old.close()
  // run the remaining migrations through initDb on this file, then look at it directly
  closeDb()
  initDb(file)
  const rows = getDb().prepare('SELECT provider, secret, account_id FROM api_keys ORDER BY provider').all()
  assert.deepEqual(rows, [
    { provider: 'cloudflare', secret: 'cftok', account_id: 'acc1' },
    { provider: 'gemini', secret: 'AIzaOLD1', account_id: null },
    { provider: 'pollinations', secret: 'pk', account_id: null },
  ])
  const left = getDb().prepare('SELECT key FROM settings ORDER BY key').all().map((r) => r.key)
  assert.deepEqual(left, ['GEMINI_MODEL'])
  assert.equal(getDb().pragma('user_version', { simple: true }), MIGRATIONS.length)
  closeDb()
  // back to the shared in-memory db
  initDb(':memory:')
  settings.loadSettings()
  const base = `http://127.0.0.1:${server.address().port}`
  settings.set('GEMINI_BASE_URL', base)
  settings.set('GROQ_BASE_URL', base)
  settings.set('OPENROUTER_BASE_URL', `${base}/or`)
})

test('migration 5 adopts an api_keys table staged ahead of time, without duplicating keys', async () => {
  const { API_KEYS_DDL } = await import('../src/db.js')
  const file = path.join(dataDir, 'staged.db')
  const old = new Database(file)
  for (const m of MIGRATIONS.slice(0, 4)) old.exec(m)
  old.pragma('user_version = 4')
  old.exec(API_KEYS_DDL)
  old.prepare("INSERT INTO api_keys (provider, label, secret, position, created_at) VALUES ('gemini', 'gemini 1', 'AIzaSAME', 0, 0), ('groq', 'groq 1', 'gsk1', 0, 0)").run()
  old.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('GEMINI_API_KEY', 'AIzaSAME', 0)").run()
  old.close()
  closeDb()
  initDb(file)
  assert.deepEqual(getDb().prepare('SELECT provider, secret FROM api_keys ORDER BY provider, position').all(), [
    { provider: 'gemini', secret: 'AIzaSAME' },
    { provider: 'groq', secret: 'gsk1' },
  ])
  assert.equal(getDb().prepare("SELECT COUNT(*) n FROM settings WHERE key = 'GEMINI_API_KEY'").get().n, 0)
  closeDb()
  initDb(':memory:')
  settings.loadSettings()
  const base = `http://127.0.0.1:${server.address().port}`
  settings.set('GEMINI_BASE_URL', base)
  settings.set('GROQ_BASE_URL', base)
  settings.set('OPENROUTER_BASE_URL', `${base}/or`)
})

test('keys repo: validation, masking, dedupe, order, account IDs for Cloudflare', () => {
  assert.equal(keys.addKey('nope', { secret: 'x' }).error, 'Unknown provider')
  assert.equal(keys.addKey('gemini', { secret: '  ' }).error, 'Paste the key first')
  assert.equal(keys.addKey('cloudflare', { secret: 'tok' }).error, 'The account ID is needed too')
  const a = keys.addKey('gemini', { secret: 'AIzaKEY-A1234' }).key
  assert.equal(keys.addKey('gemini', { secret: 'AIzaKEY-A1234' }).error, 'That key is already in the list')
  const b = keys.addKey('gemini', { secret: 'AIzaKEY-B5678', label: 'second' }).key
  assert.deepEqual(keys.listKeys('gemini').map((k) => k.id), [a.id, b.id])
  keys.moveKey(b.id, -1)
  assert.deepEqual(keys.listKeys('gemini').map((k) => k.id), [b.id, a.id])
  const ui = keys.keysForUi().find((p) => p.id === 'gemini')
  assert.equal(ui.keys[0].masked, '••••5678')
  assert.equal(JSON.stringify(keys.keysForUi()).includes('AIzaKEY'), false) // never a secret on the page
  keys.updateKey(b.id, { enabled: false })
  assert.deepEqual(keys.usableKeys('gemini').map((k) => k.id), [a.id])
})

test('pool: 429 then 401 then success; the next call starts on the key that worked', async () => {
  for (const s of ['kA', 'kB', 'kC']) keys.addKey('gemini', { secret: s })
  behaviour.set('kA', 429)
  behaviour.set('kB', 401)
  const out = await invokeWithFallback(msgs())
  assert.equal(messageText(out.msg), 'gemini says hi (kC)')
  assert.equal(out.fallback, null)
  assert.deepEqual(seen.map((s) => s.key), ['kA', 'kB', 'kC'])
  const byKey = Object.fromEntries(keys.listKeys('gemini').map((k) => [k.secret, k]))
  assert.match(byKey.kA.last_error, /^rate_limited/)
  assert.match(byKey.kB.last_error, /^auth/)
  assert.ok(byKey.kC.last_ok_at)

  seen.length = 0
  behaviour.clear()
  await invokeWithFallback(msgs())
  assert.deepEqual(seen.map((s) => s.key), ['kC']) // sticky
})

test('pool: every key failing stops after exactly one round', async () => {
  for (const s of ['k1', 'k2', 'k3']) {
    keys.addKey('gemini', { secret: s })
    behaviour.set(s, 429)
  }
  const err = await invokeWithFallback(msgs()).catch((e) => e)
  assert.equal(classifyError(err), 'rate_limited')
  assert.deepEqual(seen.map((s) => s.key), ['k1', 'k2', 'k3'])
})

test('pool: a safety block or bad request is not retried on other keys', async () => {
  for (const s of ['s1', 's2']) keys.addKey('gemini', { secret: s })
  let calls = 0
  const err = await withKeyPool('gemini', async () => {
    calls++
    throw new Error('[GoogleGenerativeAI Error]: Candidate was blocked due to SAFETY')
  }).catch((e) => e)
  assert.match(err.message, /SAFETY/)
  assert.equal(calls, 1)
  assert.equal(keys.listKeys('gemini').every((k) => !k.last_error), true) // not the key's fault
})

test('pool: no key at all is a setup error naming the provider', async () => {
  const err = await withKeyPool('groq', async () => 'x').catch((e) => e)
  assert.match(err.message, /No Groq key set/)
  assert.equal(err.publicText, 'AI is not set up yet.')
})

test('rotation order starts on the most recent success', () => {
  const order = rotationOrder([{ id: 1, last_ok_at: 5 }, { id: 2, last_ok_at: 9 }, { id: 3 }])
  assert.deepEqual(order.map((k) => k.id), [2, 3, 1])
  assert.deepEqual(rotationOrder([{ id: 1 }, { id: 2 }]).map((k) => k.id), [1, 2])
})

test('fallback: Gemini out of quota -> Groq answers (text only), only when switched on', async () => {
  keys.addKey('gemini', { secret: 'g1' })
  keys.addKey('groq', { secret: 'gsk1' })
  behaviour.set('g1', 429)
  // switch off: the Gemini error comes back
  const err = await invokeWithFallback(msgs()).catch((e) => e)
  assert.equal(classifyError(err), 'rate_limited')
  assert.equal(seen.some((s) => s.provider === 'groq'), false)

  settings.set('GROQ_FALLBACK_ON', true)
  seen.length = 0
  const out = await invokeWithFallback(msgs())
  assert.equal(messageText(out.msg), 'groq says hi')
  assert.equal(out.model, 'groq/openai/gpt-oss-120b')
  assert.match(out.fallback, /exhausted|quota|429/i)
  const groq = seen.find((s) => s.provider === 'groq').body
  assert.equal(groq.model, 'openai/gpt-oss-120b')
  assert.ok(groq.max_completion_tokens >= 1024 || groq.max_tokens >= 1024)
  const sent = JSON.stringify(groq.messages)
  assert.equal(sent.includes('base64'), false) // the photo never reaches the text-only model
  assert.match(sent, /cannot see it/)
})

test('fallback: no Gemini key at all also falls through; Groq fails -> OpenRouter layer', async () => {
  keys.addKey('groq', { secret: 'gskBAD' })
  keys.addKey('openrouter', { secret: 'sk-or-1' })
  behaviour.set('gskBAD', 401)
  settings.set('GROQ_FALLBACK_ON', true)
  settings.set('OPENROUTER_FALLBACK_ON', true)
  const out = await invokeWithFallback(msgs())
  assert.equal(messageText(out.msg), 'openrouter says hi')
  assert.equal(out.model, `openrouter/${settings.get('OPENROUTER_MODEL')}`)
  assert.match(out.fallback, /No Gemini key/)
  assert.deepEqual(seen.map((s) => s.provider), ['groq', 'openrouter'])
})

test('.env importer: JSON arrays, comma lists, quotes; ignores unrelated keys', () => {
  const parsed = parseKeyFile([
    `GROQ_KEY_COLLECTION = '["gsk_a" , "gsk_b"]'`,
    'OPEN_ROUTER_KEY_COLLECTION="sk-or-1,sk-or-2"',
    'GEMINI_KEY_COLLECTION = \'["AIza1"]\'',
    'GEMINI_MODEL=gemini-2.5-flash',
    'LANGSMITH_API_KEY = "lsv2_x"',
    'E2B_API_KEY = "e2b_x"',
    '# GROQ_API_KEY=commented',
  ].join('\n'))
  assert.deepEqual(parsed.map((p) => [p.provider, p.secrets]), [
    ['groq', ['gsk_a', 'gsk_b']],
    ['openrouter', ['sk-or-1', 'sk-or-2']],
    ['gemini', ['AIza1']],
  ])
})
