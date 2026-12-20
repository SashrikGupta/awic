// The orchestrator end to end, against local fakes of Gemini and Cloudflare Workers AI:
// reference library, image-to-image inputs, memory tool, per-turn limits, kill switch.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { Jimp } from 'jimp'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awic-agent-'))
process.env.DATA_DIR = dataDir

const { initDb, closeDb, MIGRATIONS } = await import('../src/db.js')
const settings = await import('../src/settings.js')
const { loadChats, upsertChat, updateChat, getChat, setAgentDown, isAgentDown } = await import('../src/repos/chats.js')
const { createRef, updateRef, deleteRef, listRefs, findRefs, tilesOf, findTile, refreshTiles } = await import('../src/repos/library.js')
const { addNote, listNotes, deleteNote, hasMemoryIntent, MEMORY_TOKEN_CAP } = await import('../src/repos/memory.js')
const { runAgent } = await import('../src/agent/runAgent.js')
const { bindNames } = await import('../src/agent/graph.js')
const { parseDetections } = await import('../src/agent/detect.js')
const { parseServerRoom } = await import('../src/whatsapp/trigger.js')
const { getDb } = await import('../src/db.js')
const keys = await import('../src/repos/keys.js')
const { peekSize, toJpeg } = await import('../src/media/images.js')

const CHAT = '1203630001@g.us'
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])

let geminiReply = null // (body) => parts
let detectReply = '[]' // JSON text the fake Gemini returns for tile detection
const geminiBodies = []
const cfRequests = []
let cfReply = null

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    if (req.url.includes(':generateContent')) {
      const json = JSON.parse(body.toString())
      if (json.generationConfig?.responseMimeType === 'application/json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: detectReply }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 60 } }))
        return
      }
      geminiBodies.push(json)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: geminiReply(json) }, finishReason: 'STOP', index: 0 }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
      }))
      return
    }
    cfRequests.push({ url: req.url, type: req.headers['content-type'] || '', body: body.toString('latin1') })
    const [status, json] = cfReply ? cfReply() : [200, { success: true, errors: [], result: { image: JPEG.toString('base64') } }]
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(json))
  })
})

const call = (name, args) => ({ functionCall: { name, args } })
const toolNames = (body) => (body.tools || []).flatMap((t) => (t.functionDeclarations || []).map((f) => f.name))
const systemText = (body) => JSON.stringify(body.systemInstruction || body.system_instruction || body.contents?.[0] || '')

async function pngB64(w, h, color = 0xff0000ff) {
  const img = new Jimp({ width: w, height: h, color })
  return (await img.getBuffer('image/png')).toString('base64')
}

before(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  initDb(':memory:')
  settings.loadSettings()
  loadChats()
  keys.addKey('gemini', { secret: 'test-key' })
  settings.set('GEMINI_MODEL', 'gemini-2.5-flash-lite')
  settings.set('GEMINI_BASE_URL', base)
  settings.set('IMAGE_PROVIDER', 'cloudflare')
  keys.addKey('cloudflare', { secret: 'tok', account_id: 'acc' })
  settings.set('CLOUDFLARE_BASE_URL', `${base}/client/v4`)
  upsertChat(CHAT, { name: 'Friends', isGroup: true })
  updateChat(CHAT, { enabled: true, mode: 'all' })
})
after(() => {
  server.closeAllConnections?.()
  server.close()
  fs.rmSync(dataDir, { recursive: true, force: true })
})
beforeEach(() => {
  geminiBodies.length = 0
  cfRequests.length = 0
  cfReply = null
  getDb().prepare('DELETE FROM ai_calls').run()
})

test('migration 3: per-chat cap 50 -> 100, new chats get 100', () => {
  const file = path.join(dataDir, 'old.db')
  const old = new Database(file)
  old.exec(MIGRATIONS[0])
  old.exec(MIGRATIONS[1])
  old.pragma('user_version = 2')
  old.prepare("INSERT INTO chats (chat_id, enabled, daily_cap, created_at, updated_at) VALUES ('a', 1, 50, 0, 0), ('b', 1, 30, 0, 0)").run()
  old.close()
  const db = initDb(file)
  assert.deepEqual(db.prepare('SELECT chat_id, daily_cap FROM chats ORDER BY chat_id').all(), [{ chat_id: 'a', daily_cap: 100 }, { chat_id: 'b', daily_cap: 30 }])
  closeDb()
  initDb(':memory:') // back to a fresh db for the other tests
  settings.loadSettings()
  loadChats()
  assert.equal(settings.get('DEFAULT_CHAT_DAILY_CAP'), 100)
  assert.equal(upsertChat('x@s.whatsapp.net', {}).daily_cap, 100)
  // restore the shared setup
  keys.addKey('gemini', { secret: 'test-key' })
  settings.set('GEMINI_MODEL', 'gemini-2.5-flash-lite')
  settings.set('GEMINI_BASE_URL', `http://127.0.0.1:${server.address().port}`)
  settings.set('IMAGE_PROVIDER', 'cloudflare')
  keys.addKey('cloudflare', { secret: 'tok', account_id: 'acc' })
  settings.set('CLOUDFLARE_BASE_URL', `http://127.0.0.1:${server.address().port}/client/v4`)
  upsertChat(CHAT, { name: 'Friends', isGroup: true })
  updateChat(CHAT, { enabled: true, mode: 'all' })
})

test('@server_room commands', () => {
  assert.deepEqual(parseServerRoom('@server_room spin down agent'), { command: 'down' })
  assert.deepEqual(parseServerRoom('  @Server_Room: Spin Up Agent'), { command: 'up' })
  assert.deepEqual(parseServerRoom('@server room status'), { command: 'status' })
  assert.deepEqual(parseServerRoom('@server_room'), { command: 'help' })
  assert.equal(parseServerRoom('hey @server_room spin down'), null) // must lead the message
  assert.equal(parseServerRoom('@awic spin down agent'), null)
})

test('kill switch: nothing reaches the AI while down', async () => {
  geminiReply = () => [{ text: 'hello' }]
  setAgentDown(true)
  assert.equal(isAgentDown(), true)
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'hi', sendToChat: false })
  assert.equal(r.status, 'paused')
  assert.equal(geminiBodies.length, 0)
  setAgentDown(false)
  const ok = await runAgent({ source: 'web', chatId: CHAT, prompt: 'hi', sendToChat: false })
  assert.equal(ok.status, 'ok')
  assert.equal(ok.text, 'hello')
})

test('images: size from the header, shrink to 1024 without enlarging, refuse non-images', async () => {
  const big = Buffer.from(await pngB64(2000, 1500), 'base64')
  assert.deepEqual(peekSize(big), { w: 2000, h: 1500 })
  const out = await toJpeg(big)
  assert.equal(out.width, 1024)
  assert.equal(out.height, 768)
  assert.equal(out.buffer[0], 0xff)
  const small = await toJpeg(Buffer.from(await pngB64(300, 200), 'base64'))
  assert.equal(small.width, 300)
  await assert.rejects(toJpeg(Buffer.from('definitely not an image, just text')), /not an image/)
})

test('library: max 3, unique names, "photo" reserved, update and delete remove files', async () => {
  const img = await pngB64(1600, 1600)
  const a = await createRef(CHAT, { name: 'people', description: 'Collage: A = Rahul, B = Priya, C = Aman', image: `data:image/png;base64,${img}` })
  assert.equal(typeof a, 'object', a)
  assert.ok(fs.existsSync(path.join(dataDir, a.path)))
  assert.match(a.path, /^library\//)
  assert.match(await createRef(CHAT, { name: 'People', description: 'x', image: img }), /already/)
  assert.match(await createRef(CHAT, { name: 'photo', description: 'x', image: img }), /reserved/)
  assert.match(await createRef(CHAT, { name: 'x', description: '', image: img }), /Describe/)
  assert.match(await createRef(CHAT, { name: 'bad', description: 'x', image: Buffer.from('nope nope nope nope').toString('base64') }), /not a usable image/)
  const b = await createRef(CHAT, { name: 'places', description: 'Collage: 1 = Goa beach, 2 = office', image: img })
  const c = await createRef(CHAT, { name: 'logos', description: 'Collage: X = company logo', image: img })
  assert.equal(typeof c, 'object')
  assert.match(await createRef(CHAT, { name: 'fourth', description: 'x', image: img }), /already has 3/)

  const oldPath = c.path
  const c2 = await updateRef(c.id, { description: 'Collage: X = AWIC logo, Y = cafe logo', image: await pngB64(64, 64, 0x00ff00ff) })
  assert.equal(c2.description, 'Collage: X = AWIC logo, Y = cafe logo')
  assert.notEqual(c2.path, oldPath)
  assert.ok(!fs.existsSync(path.join(dataDir, oldPath)))
  assert.deepEqual(findRefs(CHAT, ['{Places}', 'nope', 'people', 'places']).map((r) => r.name), ['places', 'people'])

  assert.equal(deleteRef(b.id), true)
  assert.ok(!fs.existsSync(path.join(dataDir, b.path)))
  assert.equal(listRefs(CHAT).length, 2)
})

test('bindNames: {name} -> "the first image", unknown braces dropped', () => {
  assert.equal(bindNames('Put C from {people} on {Photo}, wearing {hat}', ['people', 'photo']), 'Put C from the first image on the second image, wearing hat')
})

test('orchestrator: sees memory + library descriptions, edit_image sends library inputs to the klein model', async () => {
  addNote(CHAT, 'Rahul is vegetarian', 'Test')
  geminiReply = () => [call('edit_image', { images: ['people', 'unknown', 'logos'], prompt: 'Person A from {people} holding logo X from {logos}', caption: 'Rahul with the logo' })]
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'make rahul hold our logo', sendToChat: false })
  assert.equal(r.status, 'ok', r.error)
  assert.equal(r.imageFiles.length, 1)

  const g = geminiBodies[0]
  assert.deepEqual(toolNames(g).sort(), ['edit_image', 'generate_image']) // no memory tool without an explicit ask
  const sys = systemText(g)
  assert.match(sys, /Rahul is vegetarian/)
  assert.match(sys, /people: Collage: A = Rahul/)
  assert.match(sys, /logos: Collage: X = AWIC logo/)

  assert.equal(cfRequests.length, 1)
  const cf = cfRequests[0]
  assert.match(cf.url, /flux-2-klein-4b$/)
  assert.match(cf.type, /multipart\/form-data/)
  assert.match(cf.body, /name="input_image_0"/)
  assert.match(cf.body, /name="input_image_1"/)
  assert.doesNotMatch(cf.body, /name="input_image_2"/)
  assert.match(cf.body, /A brand-new wide illustration with exactly two characters together in one scene, one from each reference image\. Person A from the first image holding logo X from the second image/)

  const rows = getDb().prepare('SELECT kind, status, input_tokens FROM ai_calls').all()
  assert.deepEqual(rows, [{ kind: 'edit', status: 'ok', input_tokens: 100 }])
})

test('memory tool: offered only on an explicit ask, capped, scoped to the chat', async () => {
  assert.equal(hasMemoryIntent('remember that Aman hates mornings'), true)
  assert.equal(hasMemoryIntent('yaad rakhna kal meeting hai'), true)
  assert.equal(hasMemoryIntent('what did Aman say about mornings?'), false)

  const before = listNotes(CHAT).length
  geminiReply = () => [call('update_memory', { action: 'add', text: 'Aman hates mornings', reply: 'Noted!' })]
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'remember that Aman hates mornings', sendToChat: false })
  assert.equal(r.status, 'ok', r.error)
  assert.equal(r.text, 'Noted!')
  assert.ok(toolNames(geminiBodies[0]).includes('update_memory'))
  assert.equal(listNotes(CHAT).length, before + 1)
  assert.equal(getDb().prepare('SELECT kind FROM ai_calls').get().kind, 'memory')

  // without the ask, a memory call (not offered) is never applied
  const r2 = await runAgent({ source: 'web', chatId: CHAT, prompt: 'Aman hates mornings', sendToChat: false })
  assert.notEqual(r2.status, 'ok')
  assert.equal(listNotes(CHAT).length, before + 1)

  // cap
  const big = 'x'.repeat(480)
  while (!addNote(CHAT, big).error);
  assert.equal(addNote(CHAT, big).error, 'full')
  assert.ok(listNotes(CHAT).reduce((n, x) => n + Math.ceil(x.text.length / 4), 0) <= MEMORY_TOKEN_CAP)
  // a note from another chat can't be deleted through this chat
  const other = listNotes(CHAT)[0]
  assert.equal(deleteNote(other.id, 'someone-else@g.us'), null)
  for (const n of listNotes(CHAT)) deleteNote(n.id)
})

test('per turn: at most 2 images; a flagged image is reported, earlier ones still delivered', async () => {
  geminiReply = () => [1, 2, 3].map((i) => call('generate_image', { prompt: `cat number ${i}`, caption: `cat ${i}` }))
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'make 3 cat images', sendToChat: false })
  assert.equal(r.status, 'ok')
  assert.equal(r.imageFiles.length, 2)
  assert.equal(cfRequests.length, 2)
  assert.match(cfRequests[0].url, /flux-1-schnell$/)

  let n = 0
  cfReply = () => (++n === 1 ? [200, { success: true, errors: [], result: { image: JPEG.toString('base64') } }] : [400, { success: false, errors: [{ code: 3030, message: 'Your output has been flagged' }] }])
  const r2 = await runAgent({ source: 'web', chatId: CHAT, prompt: 'make 2 cat images', sendToChat: false })
  assert.equal(r2.status, 'ok')
  assert.equal(r2.imageFiles.length, 1)
  assert.match(r2.partialError, /flagged/)

  cfReply = () => [400, { success: false, errors: [{ code: 3030, message: 'Your output has been flagged' }] }]
  geminiReply = () => [call('generate_image', { prompt: 'something' })]
  const r3 = await runAgent({ source: 'web', chatId: CHAT, prompt: 'make an image of something', sendToChat: false })
  assert.equal(r3.status, 'blocked')
})

test('image-to-image cap is separate from the text-to-image cap', async () => {
  settings.set('EDIT_DAILY_CAP', '0')
  geminiReply = () => [call('edit_image', { images: ['people'], prompt: 'A from {people} as a cartoon' })]
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'cartoon of A', sendToChat: false })
  assert.equal(r.status, 'image_capped')
  assert.equal(cfRequests.length, 0)
  settings.remove('EDIT_DAILY_CAP')
  assert.equal(getChat(CHAT).daily_cap, 100)
})

test('tile detection: parse and validate Gemini boxes', () => {
  const t = parseDetections('```json\n[{"label":"Devam Patel","box_2d":[0,0,330,480]},{"label":"devam patel","box_2d":[0,0,330,480]},{"label":"Tiny","box_2d":[5,5,10,10]},{"label":"Bad"},{"label":"Kshitij Trivedi","box_2d":[0,520,330,1200]}]\n```')
  assert.deepEqual(t, [{ label: 'Devam Patel', box: [0, 0, 330, 480] }, { label: 'Kshitij Trivedi', box: [0, 520, 330, 1000] }])
  assert.deepEqual(parseDetections('not json'), [])
  assert.deepEqual(parseDetections('{"tiles":[{"label":"A","box_2d":[0,0,500,500]}]}'), [{ label: 'A', box: [0, 0, 500, 500] }])
})

test('collage tiles: split on upload, picked by name, only the needed crops reach the image model', async () => {
  const G = '1203630009@g.us'
  upsertChat(G, { name: 'Founders', isGroup: true })
  updateChat(G, { enabled: true, mode: 'all' })
  detectReply = JSON.stringify([
    { label: 'Devam Patel', box_2d: [0, 0, 330, 480] },
    { label: 'Kshitij Trivedi', box_2d: [0, 520, 330, 1000] },
    { label: 'Sashrik Gupta', box_2d: [340, 0, 660, 480] },
  ])
  const people = await createRef(G, { name: 'org_people', description: 'Grid of the founders', image: await pngB64(1024, 1024) })
  assert.equal(people.tileError, null)
  const tiles = tilesOf(people)
  assert.deepEqual(tiles.map((t) => t.label), ['Devam Patel', 'Kshitij Trivedi', 'Sashrik Gupta'])
  for (const t of tiles) assert.ok(fs.existsSync(path.join(dataDir, t.path)))
  assert.equal(findTile(people, 'kshitij').label, 'Kshitij Trivedi')
  assert.equal(findTile(people, 'Sana'), null)

  detectReply = '[]' // a single subject: no tiles
  const bot = await createRef(G, { name: 'chaatbot', description: 'Robot mascot', image: await pngB64(512, 512, 0xffffffff) })
  assert.deepEqual(tilesOf(bot), [])

  geminiReply = () => [call('edit_image', {
    images: ['org_people:Devam', 'Kshitij Trivedi', 'chaatbot', 'org_people:Nobody'],
    prompt: '{org_people:Devam} and {Kshitij Trivedi} scolding {chaatbot} in an office',
    caption: 'Uh oh',
  })]
  const r = await runAgent({ source: 'web', chatId: G, prompt: 'devam and kshitij scolding chaatbot', sendToChat: false })
  assert.equal(r.status, 'ok', r.error)
  const sys = systemText(geminiBodies.at(-1))
  assert.match(sys, /Single tiles, pass as \\"org_people:<label>\\": Devam Patel, Kshitij Trivedi, Sashrik Gupta/)
  const cf = cfRequests.at(-1)
  assert.ok(cf.body.includes('name="input_image_2"'))
  assert.ok(!cf.body.includes('name="input_image_3"'), 'an unknown tile must not add the whole collage')
  assert.ok(cf.body.includes('A brand-new wide illustration with exactly three characters together in one scene, one from each reference image. the first image and the second image scolding the third image in an office'))
  const row = getDb().prepare("SELECT detail FROM ai_calls WHERE kind = 'edit' ORDER BY id DESC").get()
  assert.match(row.detail, /^inputs: org_people:Devam Patel, org_people:Kshitij Trivedi, chaatbot \| prompt: A brand-new wide illustration/)

  // safeguard: Gemini picks text-to-image for named library people -> switched to image-to-image with their tiles
  geminiReply = () => [call('generate_image', { prompt: 'Flat cartoon: Kshitij Trivedi in a black blazer and Devam waving at a party', caption: 'Party' })]
  const sw = await runAgent({ source: 'web', chatId: G, prompt: 'make a picture of kshitij and devam at a party', sendToChat: false })
  assert.equal(sw.status, 'ok', sw.error)
  const swReq = cfRequests.at(-1)
  assert.ok(/klein-4b$/.test(swReq.url), 'switched to the edit model')
  assert.ok(swReq.body.includes('name="input_image_1"') && !swReq.body.includes('name="input_image_2"'))
  assert.ok(swReq.body.includes('the character from the first image in a black blazer and the character from the second image waving'))

  // replacing the image re-splits it and removes the old crops; deleting removes everything
  detectReply = JSON.stringify([{ label: 'Hetvi Patel', box_2d: [0, 0, 500, 500] }, { label: 'Heer Ramavat', box_2d: [500, 500, 1000, 1000] }])
  const replaced = await updateRef(people.id, { image: await pngB64(800, 800, 0x00ff00ff) })
  assert.deepEqual(tilesOf(replaced).map((t) => t.label), ['Hetvi Patel', 'Heer Ramavat'])
  for (const t of tiles) assert.ok(!fs.existsSync(path.join(dataDir, t.path)))
  const again = await refreshTiles(people.id)
  assert.equal(tilesOf(again).length, 2)
  assert.ok(deleteRef(people.id))
  for (const t of tilesOf(again)) assert.ok(!fs.existsSync(path.join(dataDir, t.path)))
  detectReply = '[]'
})
