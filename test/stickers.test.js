// Stickers: WebP conversion, learning (vision call, seen counts, contexts, caps), eviction,
// send_sticker guards (fit score, one per message, hourly cap, switch, schedules), starter pack.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Jimp } from 'jimp'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awic-stk-'))
process.env.DATA_DIR = dataDir

const { initDb, getDb, closeDb } = await import('../src/db.js')
const settings = await import('../src/settings.js')
const keys = await import('../src/repos/keys.js')
const { loadChats, upsertChat, updateChat } = await import('../src/repos/chats.js')
const { insertMessage, getMessage } = await import('../src/repos/messages.js')
const stickers = await import('../src/repos/stickers.js')
const { onSticker, queueLearn, makeStarterPack, MIN_FIT_SCORE } = await import('../src/agent/stickers.js')
const { toStickerWebp, clearBackground, isWebp, MAX_STICKER_BYTES } = await import('../src/media/stickers.js')
const { runAgent } = await import('../src/agent/runAgent.js')

const CHAT = '1203630011@g.us'
let pngBytes
let webpBytes
let geminiReply = () => [{ text: 'haha' }]
let learnJson = '{"meaning":"facepalm","emotion":"exasperated","use_when":"someone says something silly"}'
const gemini = []
let imageCalls = 0

const fake = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    if (req.url.includes(':generateContent')) {
      gemini.push(body)
      const learning = body.generationConfig?.responseMimeType === 'application/json'
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: learning ? [{ text: learnJson }] : geminiReply(body) }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 } }))
    }
    // Cloudflare text-to-image: a different picture each time
    imageCalls++
    const img = new Jimp({ width: 64, height: 64, color: 0xffffffff })
    for (let x = 10; x < 54; x++) img.setPixelColor(0x0000ffff + ((imageCalls * 40) << 16), x, 10 + (imageCalls % 40))
    img.getBuffer('image/png').then((png) => {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(png)
    })
  })
})

const toolNames = (b) => (b.tools || []).flatMap((t) => (t.functionDeclarations || []).map((f) => f.name))
const stickerCall = (id, score) => ({ functionCall: { name: 'send_sticker', args: { sticker_id: id, fit_score: score } } })
let seq = 0
const say = (text, extra = {}) => insertMessage({ chat_id: CHAT, msg_id: `t${++seq}`, sender_name: 'Rahul', ts: 1_700_000_000 + seq, text, ...extra })

function learned(sha, meaning = null, extra = {}) {
  const rel = `stickers/test/${sha}.webp`
  fs.mkdirSync(path.join(dataDir, 'stickers/test'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, rel), webpBytes)
  const s = stickers.addSticker({ chatId: CHAT, sha, path: rel, bytes: webpBytes.length, ...extra })
  return meaning ? stickers.setMeaning(s.id, { meaning, emotion: 'x', use_when: 'y' }) : s
}

before(async () => {
  // a red square on white: the white border should turn transparent
  const img = new Jimp({ width: 300, height: 200, color: 0xffffffff })
  for (let x = 100; x < 200; x++) for (let y = 50; y < 150; y++) img.setPixelColor(0xff0000ff, x, y)
  pngBytes = await img.getBuffer('image/png')
  webpBytes = (await toStickerWebp(pngBytes)).buffer
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${fake.address().port}`
  initDb(':memory:')
  settings.loadSettings()
  loadChats()
  keys.addKey('gemini', { secret: 'g' })
  keys.addKey('cloudflare', { secret: 'tok', account_id: 'acc' })
  settings.set('GEMINI_BASE_URL', base)
  settings.set('CLOUDFLARE_BASE_URL', `${base}/client/v4`)
  settings.set('IMAGE_PROVIDER', 'cloudflare')
  upsertChat(CHAT, { name: 'Sticker gang', isGroup: true })
  updateChat(CHAT, { enabled: true, mode: 'all' })
})
after(() => {
  fake.closeAllConnections?.()
  fake.close()
  closeDb()
  fs.rmSync(dataDir, { recursive: true, force: true })
})
beforeEach(() => {
  for (const t of ['stickers', 'messages', 'ai_calls']) getDb().prepare(`DELETE FROM ${t}`).run()
  gemini.length = 0
  geminiReply = () => [{ text: 'haha' }]
  settings.set('STICKER_LEARNING_ON', true)
  settings.set('STICKER_REPLIES_ON', true)
  settings.set('STICKER_SENDS_PER_CHAT_PER_HOUR', 2)
})

test('picture -> 512x512 WebP sticker under 100 KB; the plain background around it is cleared', async () => {
  assert.ok(isWebp(webpBytes))
  assert.ok(webpBytes.length <= MAX_STICKER_BYTES)
  const canvas = new Jimp({ width: 10, height: 10, color: 0xffffffff })
  canvas.setPixelColor(0x000000ff, 5, 5)
  const share = clearBackground(canvas.bitmap)
  assert.equal(share, 0.99)
  assert.equal(canvas.bitmap.data[(5 * 10 + 5) * 4 + 3], 255) // the subject stays
  assert.equal(canvas.bitmap.data[3], 0) // a corner is transparent
})

test('a new sticker is learned once (one vision call with the chat context); the message gets its meaning', async () => {
  say('Rahul: I forgot my own birthday')
  const s = learned('aa11')
  say('[sticker]', { msg_id: 'stk1', media_type: 'sticker' })
  const r = await queueLearn(CHAT, s.id, { context: 'Rahul: I forgot my own birthday', msgId: 'stk1' })
  assert.equal(r.meaning, 'facepalm')
  const req = gemini[0]
  assert.equal(req.contents[0].parts[0].inline_data.mime_type, 'image/webp')
  assert.match(req.contents[0].parts[1].text, /forgot my own birthday/)
  assert.equal(getMessage(CHAT, 'stk1').text, '[sticker: facepalm]')
  assert.equal(getDb().prepare("SELECT kind, status FROM ai_calls").get().kind, 'sticker')
})

test('a known sticker is counted and its moments kept (last 3), with no AI call', async () => {
  const s = learned('bb22', 'mind blown')
  for (let i = 0; i < 4; i++) {
    say(`wow fact number ${i}`)
    say('[sticker]', { msg_id: `seen${i}`, media_type: 'sticker' })
    await onSticker({}, { id: `seen${i}`, sticker: { sha: 'bb22' } }, CHAT, null)
  }
  const after = stickers.getSticker(s.id)
  assert.equal(after.seen_count, 5)
  assert.equal(stickers.contextsOf(after).length, 3)
  assert.match(stickers.contextsOf(after).at(-1), /wow fact number 3/)
  assert.equal(getMessage(CHAT, 'seen3').text, '[sticker: mind blown]')
  assert.equal(gemini.length, 0)
})

test('learning is off by switch, and capped per day', async () => {
  settings.set('STICKER_LEARNING_ON', false)
  assert.equal(await onSticker({}, { id: 'x', sticker: { sha: 'cc33' } }, CHAT, null), null)
  settings.set('STICKER_LEARN_DAILY_CAP', 0)
  const s = learned('dd44')
  assert.equal(await queueLearn(CHAT, s.id), null)
  assert.equal(gemini.length, 0)
  settings.set('STICKER_LEARN_DAILY_CAP', 20)
})

test('a full collection drops its least-used learned sticker', () => {
  const keep = learned('e1', 'loved')
  stickers.noteSeen(keep.id)
  const drop = learned('e2', 'meh')
  learned('e3', 'new')
  const gone = stickers.evictOverflow(CHAT, 2)
  assert.deepEqual(gone.map((g) => g.id), [drop.id])
  assert.equal(stickers.listChatStickers(CHAT).length, 2)
})

test('send_sticker: sent only at fit 9+, one per message, text kept', async () => {
  const s = learned('f1', 'party time')
  const s2 = learned('f2', 'clap')
  geminiReply = () => [{ text: 'Happy birthday!' }, stickerCall(s.id, 10), stickerCall(s2.id, 10)]
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'aaj mera birthday hai', sendToChat: false })
  assert.deepEqual(r.outputs.map((o) => o.type), ['text', 'sticker'])
  assert.equal(r.text, 'Happy birthday!')
  assert.deepEqual(r.stickerIds, [s.id])
  assert.match(JSON.stringify(gemini[0].systemInstruction), new RegExp(`#${s.id}: party time`))

  geminiReply = () => [{ text: 'ok' }, stickerCall(s.id, MIN_FIT_SCORE - 2)]
  const low = await runAgent({ source: 'web', chatId: CHAT, prompt: 'hmm', sendToChat: false })
  assert.deepEqual(low.outputs.map((o) => o.type), ['text'])
})

test('asked for a sticker: always sent, picked by the server when the model just talks or says nothing', async () => {
  learned('h1', 'party time')
  const lol = learned('h2', 'laughing out loud')
  // the model answers with text only: the closest sticker by meaning goes with it
  geminiReply = () => [{ text: 'Le bhai!' }]
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'bhai ek laughing sticker bhej de', sendToChat: false })
  assert.deepEqual(r.outputs.map((o) => o.type), ['text', 'sticker'])
  assert.deepEqual(r.stickerIds, [lol.id])
  assert.match(JSON.stringify(gemini.at(-1).systemInstruction), /asking you for a sticker/)
  // an empty answer still gets the sticker instead of an error
  geminiReply = () => [{ text: '' }]
  const empty = await runAgent({ source: 'web', chatId: CHAT, prompt: 'send a sticker', sendToChat: false })
  assert.deepEqual(empty.outputs.map((o) => o.type), ['sticker'])
  // the model's own pick is sent even with a low fit score, because it was asked for
  geminiReply = () => [stickerCall(lol.id, 3)]
  const low = await runAgent({ source: 'web', chatId: CHAT, prompt: 'sticker do', sendToChat: false })
  assert.deepEqual(low.stickerIds, [lol.id])
})

test('cooldown: a trigger a few seconds early waits and runs; a second one meanwhile is skipped', async () => {
  settings.set('USER_COOLDOWN_SEC', 5)
  geminiReply = () => [{ text: 'hi' }]
  const who = '91999@s.whatsapp.net'
  const before = gemini.length
  await runAgent({ source: 'whatsapp', chatId: CHAT, prompt: 'one', userJid: who }).catch(() => {})
  assert.equal(gemini.length, before + 1)
  const t0 = Date.now()
  const second = runAgent({ source: 'whatsapp', chatId: CHAT, prompt: 'two', userJid: who }).catch((e) => ({ status: 'threw', e }))
  await new Promise((r) => setTimeout(r, 100))
  const third = await runAgent({ source: 'whatsapp', chatId: CHAT, prompt: 'three', userJid: who })
  assert.equal(third.status, 'cooldown') // only one message per person waits
  await second
  assert.ok(Date.now() - t0 >= 4000, 'second waited out the cooldown')
  assert.equal(gemini.length, before + 2) // ...and then reached the model
  // a text follow-up to a voice note is not held by the cooldown
  await runAgent({ source: 'whatsapp', chatId: CHAT, prompt: 'aur ek baat', userJid: who, skipCooldown: true }).catch(() => {})
  assert.equal(gemini.length, before + 3)
  settings.set('USER_COOLDOWN_SEC', 30)
})

test('"make a sticker of …" is a picture request, not a sticker ask', async () => {
  const { asksForSticker } = await import('../src/agent/stickers.js')
  assert.equal(asksForSticker('send a sticker'), true)
  assert.equal(asksForSticker('ek sticker bhejo'), true)
  assert.equal(asksForSticker('make a sticker of a cat'), false)
  assert.equal(asksForSticker('sticker banao mera'), false)
  assert.equal(asksForSticker('what a sick ticker'), false)
})

test('send_sticker is not offered when off, on schedules, or after the hourly limit', async () => {
  learned('g1', 'lol')
  settings.set('STICKER_REPLIES_ON', false)
  await runAgent({ source: 'web', chatId: CHAT, prompt: 'joke', sendToChat: false })
  assert.equal(toolNames(gemini.at(-1)).includes('send_sticker'), false)
  settings.set('STICKER_REPLIES_ON', true)
  await runAgent({ source: 'cron', chatId: CHAT, prompt: 'good morning', sendToChat: false }).catch(() => {})
  assert.equal(toolNames(gemini.at(-1)).includes('send_sticker'), false)
  const now = Math.floor(Date.now() / 1000)
  for (let i = 0; i < 2; i++) insertMessage({ chat_id: CHAT, msg_id: `bs${i}`, is_bot: 1, ts: now - 60, text: '[sticker: lol]', media_type: 'sticker' })
  await runAgent({ source: 'web', chatId: CHAT, prompt: 'joke', sendToChat: false })
  assert.equal(toolNames(gemini.at(-1)).includes('send_sticker'), false)
})

test('starter pack: generated with the image provider, stored as stickers for every chat', async () => {
  const r = await makeStarterPack({ only: ['lol', 'clap'] })
  assert.deepEqual(r.made, ['lol', 'clap'])
  const starter = stickers.listStarter()
  assert.equal(starter.length, 2)
  assert.equal(starter[0].chat_id, null)
  assert.equal(starter[0].source, 'starter')
  assert.ok(isWebp(fs.readFileSync(path.join(dataDir, starter[0].path))))
  assert.equal(fs.readdirSync(path.join(dataDir, 'generated')).length, 0) // the raw image is not kept
  assert.ok(stickers.usableStickers(CHAT).some((s) => s.meaning === 'laughing out loud'))
  // running it again makes only what is missing
  assert.equal((await makeStarterPack({ only: ['lol'] })).made.length, 0)
})
