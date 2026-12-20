// Cloudflare image provider against a local fake of the Workers AI REST API.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awic-img-'))
process.env.DATA_DIR = dataDir

const { initDb } = await import('../src/db.js')
const settings = await import('../src/settings.js')
const { generateImage } = await import('../src/agent/image.js')
const { toAgentError } = await import('../src/agent/llm.js')
const keys = await import('../src/repos/keys.js')

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
let last = null // { url, auth, type, body }
let reply = null // (req) => [status, headers, body]

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    last = { url: req.url, auth: req.headers.authorization, type: req.headers['content-type'] || '', body: Buffer.concat(chunks).toString() }
    const [status, headers, body] = reply(req)
    res.writeHead(status, headers)
    res.end(body)
  })
})

before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  initDb(':memory:')
  settings.loadSettings()
  settings.set('IMAGE_PROVIDER', 'cloudflare')
  keys.addKey('cloudflare', { secret: 'tok456', account_id: 'acc123' })
  settings.set('CLOUDFLARE_BASE_URL', `http://127.0.0.1:${server.address().port}/client/v4`)
})
after(() => {
  server.closeAllConnections?.()
  server.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

const ok = () => [200, { 'content-type': 'application/json' }, JSON.stringify({ result: { image: JPEG.toString('base64') }, success: true, errors: [] })]

test('cloudflare flux-1-schnell: JSON request, base64 JPEG saved', async () => {
  settings.set('CLOUDFLARE_IMAGE_MODEL', '@cf/black-forest-labs/flux-1-schnell')
  reply = ok
  const out = await generateImage('a cat on a bike')
  assert.equal(last.url, '/client/v4/accounts/acc123/ai/run/@cf/black-forest-labs/flux-1-schnell')
  assert.equal(last.auth, 'Bearer tok456')
  assert.match(last.type, /application\/json/)
  assert.deepEqual(JSON.parse(last.body), { prompt: 'a cat on a bike' })
  assert.equal(out.mimeType, 'image/jpeg')
  assert.equal(out.model, 'cloudflare/@cf/black-forest-labs/flux-1-schnell')
  assert.deepEqual(fs.readFileSync(path.join(dataDir, out.file)), JPEG)
})

test('cloudflare flux-2: multipart request; raw image bytes accepted', async () => {
  settings.set('CLOUDFLARE_IMAGE_MODEL', '@cf/black-forest-labs/flux-2-klein-4b')
  reply = () => [200, { 'content-type': 'image/png' }, Buffer.from([0x89, 0x50, 0x4e, 0x47])]
  const out = await generateImage('a robot')
  assert.match(last.type, /^multipart\/form-data; boundary=/)
  assert.match(last.body, /name="prompt"\r\n\r\na robot\r\n/)
  assert.match(last.body, /name="width"\r\n\r\n1024\r\n/)
  assert.equal(out.mimeType, 'image/png')
})

test('cloudflare daily free limit maps to rate_limited; missing token is a setup error', async () => {
  settings.set('CLOUDFLARE_IMAGE_MODEL', '@cf/black-forest-labs/flux-1-schnell')
  reply = () => [429, { 'content-type': 'application/json' }, JSON.stringify({ success: false, errors: [{ code: 4006, message: 'you have used up your daily free allocation of 10,000 neurons' }] })]
  const err = await generateImage('x').catch((e) => e)
  assert.equal(toAgentError(err).status, 'rate_limited')

  const [k] = keys.listKeys('cloudflare')
  keys.updateKey(k.id, { enabled: false })
  const err2 = await generateImage('x').catch((e) => e)
  assert.equal(err2.publicText, 'Image generation is not set up yet.')
  keys.updateKey(k.id, { enabled: true })
})
