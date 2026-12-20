// Voice notes: text cleaning, the voice-note rule, the agent's own choice, budgets, key
// rotation and voice schedules, against fakes of Gemini, ElevenLabs and the WhatsApp socket.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awic-voice-'))
process.env.DATA_DIR = dataDir

const { initDb, getDb, closeDb } = await import('../src/db.js')
const settings = await import('../src/settings.js')
const keys = await import('../src/repos/keys.js')
const { loadChats, upsertChat, updateChat } = await import('../src/repos/chats.js')
const { runAgent } = await import('../src/agent/runAgent.js')
const { speechText, oggSeconds, waveformOf, isOgg } = await import('../src/agent/voice.js')
const { createSchedule } = await import('../src/repos/schedules.js')
const { runSchedule } = await import('../src/cron/scheduler.js')
const { wa } = await import('../src/whatsapp/socket.js')

const CHAT = '1203630010@g.us'

// an Ogg/Opus stub: first page with OpusHead (pre-skip 312), last page granule = 3 s
function oggStub() {
  const b = Buffer.alloc(240, 7)
  b.write('OggS', 0, 'ascii')
  b.write('OpusHead', 28, 'ascii')
  b.writeUInt16LE(312, 38)
  b.write('OggS', 150, 'ascii')
  b.writeBigUInt64LE(BigInt(48000 * 3 + 312), 156)
  return b
}

let geminiParts = () => [{ text: 'theek hai bhai' }]
const gemini = [] // request bodies
const eleven = [] // { key, voice, body }
let elevenStatus = new Map() // key -> status

const fake = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    if (req.url.includes(':generateContent')) {
      gemini.push(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts: geminiParts(body) }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4, totalTokenCount: 13 } }))
    }
    const m = /^\/v1\/text-to-speech\/([^?]+)\?output_format=(\w+)/.exec(req.url)
    if (m) {
      const key = req.headers['xi-api-key']
      eleven.push({ key, voice: m[1], format: m[2], body })
      const st = elevenStatus.get(key)
      if (st) {
        res.writeHead(st, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ detail: { status: 'quota_exceeded', message: 'This request exceeds your quota.' } }))
      }
      res.writeHead(200, { 'content-type': 'audio/ogg' })
      return res.end(oggStub())
    }
    res.writeHead(404)
    res.end()
  })
})

const sent = [] // what the fake WhatsApp socket was asked to send
const lastVoiceRow = () => getDb().prepare("SELECT * FROM ai_calls WHERE kind = 'voice' ORDER BY id DESC LIMIT 1").get()

before(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${fake.address().port}`
  initDb(':memory:')
  settings.loadSettings()
  loadChats()
  keys.addKey('gemini', { secret: 'g-key' })
  keys.addKey('elevenlabs', { secret: 'el-1' })
  settings.set('GEMINI_BASE_URL', base)
  settings.set('ELEVENLABS_BASE_URL', base)
  settings.set('ELEVENLABS_VOICE_ID', 'voice123')
  settings.set('SEND_GAP_SEC', 1)
  upsertChat(CHAT, { name: 'Voice gang', isGroup: true })
  updateChat(CHAT, { enabled: true, mode: 'all' })
  fs.mkdirSync(path.join(dataDir, 'media'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'media', 'in.ogg'), oggStub())
  wa.sock = { user: { id: '91000@s.whatsapp.net' }, sendMessage: async (jid, content) => { sent.push({ jid, content }); return { key: { id: `S${sent.length}` }, message: {} } } }
  wa.status = 'connected'
})
after(() => {
  wa.sock = null
  fake.closeAllConnections?.()
  fake.close()
  closeDb()
  fs.rmSync(dataDir, { recursive: true, force: true })
})
beforeEach(() => {
  gemini.length = 0
  eleven.length = 0
  sent.length = 0
  elevenStatus = new Map()
  geminiParts = () => [{ text: 'theek hai bhai' }]
  getDb().prepare('DELETE FROM ai_calls').run()
  settings.set('VOICE_REPLIES_ON', true)
  settings.set('VOICE_DAILY_CHAR_CAP', 500)
  settings.set('ELEVENLABS_MODEL', 'eleven_v3')
})

test('speech text: no prefix, emojis, links or markdown; tags only on v3/v4; cut at a sentence', () => {
  assert.equal(speechText('🤖 *Haan* bhai 😂 dekho https://x.com/a [laughs] [dance]', { model: 'eleven_v3', maxChars: 400 }), 'Haan bhai dekho link [laughs]')
  assert.equal(speechText('Haan [Laughs] bhai [whispers] sun', { model: 'eleven_multilingual_v2', maxChars: 400 }), 'Haan bhai sun')
  assert.equal(speechText('Pehla vakya hai. Doosra vakya bahut lamba hai aur chalta rehta hai', { model: 'eleven_v3', maxChars: 40 }), 'Pehla vakya hai.')
  assert.equal(speechText('😂🔥 [laughs]', { model: 'eleven_v3', maxChars: 400 }), '') // nothing to say
})

test('ogg helpers: duration from the last granule, 64-bar waveform', () => {
  assert.equal(isOgg(oggStub()), true)
  assert.equal(oggSeconds(oggStub()), 3)
  const w = waveformOf(oggStub())
  assert.equal(w.length, 64)
  assert.ok([...w].every((x) => x >= 0 && x <= 100))
})

test('voice-note rule: the audio is heard once and the answer comes back as a voice note', async () => {
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: '(sent you a voice note: listen to it and answer it)', audioPath: 'media/in.ogg', forceVoice: true, sendToChat: false })
  assert.equal(r.status, 'ok')
  const parts = gemini[0].contents.at(-1).parts
  const audio = parts.find((p) => p.inlineData)
  assert.equal(audio.inlineData.mimeType, 'audio/ogg')
  assert.equal(audio.inlineData.data, oggStub().toString('base64'))
  assert.match(JSON.stringify(gemini[0].systemInstruction), /sent a voice note[^"]*answer will be sent as a voice note/)
  assert.equal(eleven.length, 1)
  assert.deepEqual(eleven[0], { key: 'el-1', voice: 'voice123', format: 'opus_48000_64', body: { text: 'theek hai bhai', model_id: 'eleven_v3' } })
  assert.equal(r.voiceFiles.length, 1)
  assert.ok(fs.readFileSync(path.join(dataDir, r.voiceFiles[0])).toString('ascii', 0, 4) === 'OggS')
  const row = lastVoiceRow()
  assert.equal(row.status, 'ok')
  assert.equal(row.output_tokens, 'theek hai bhai'.length)
})

test('voice-note rule with voice off: text, plus why', async () => {
  settings.set('VOICE_REPLIES_ON', false)
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'x', audioPath: 'media/in.ogg', forceVoice: true, sendToChat: false })
  assert.equal(eleven.length, 0)
  assert.match(r.text, /^theek hai bhai\n\n\(Voice replies are switched off, so here it is in text\.\)$/)
})

test('daily character budget: over it, the voice note becomes text', async () => {
  settings.set('VOICE_DAILY_CHAR_CAP', 10)
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'x', forceVoice: true, sendToChat: false })
  assert.equal(eleven.length, 0)
  assert.match(r.text, /used up for today/)
  assert.equal(lastVoiceRow().status, 'voice_capped')
})

test('the agent decides: reply_with_voice is offered when voice is ready, never on schedules', async () => {
  const names = (b) => (b.tools || []).flatMap((t) => (t.functionDeclarations || []).map((f) => f.name))
  geminiParts = (b) => (names(b).includes('reply_with_voice') ? [{ text: 'ignored' }, { functionCall: { name: 'reply_with_voice', args: { text: '[excited] Happy birthday Rahul!' } } }] : [{ text: 'plain' }])
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'rahul ko voice note mein wish karo', sendToChat: false })
  assert.equal(r.voiceFiles.length, 1)
  assert.equal(eleven[0].body.text, '[excited] Happy birthday Rahul!')

  settings.set('VOICE_REPLIES_ON', false)
  await runAgent({ source: 'web', chatId: CHAT, prompt: 'voice note bhejo', sendToChat: false })
  assert.equal(names(gemini.at(-1)).includes('reply_with_voice'), false)
  settings.set('VOICE_REPLIES_ON', true)
  await runAgent({ source: 'cron', chatId: CHAT, prompt: 'good morning', sendToChat: false }).catch(() => {})
  assert.equal(names(gemini.at(-1)).includes('reply_with_voice'), false)
})

test('ElevenLabs keys rotate: an out-of-credits key is skipped', async () => {
  keys.addKey('elevenlabs', { secret: 'el-2' })
  elevenStatus.set('el-1', 401)
  const r = await runAgent({ source: 'web', chatId: CHAT, prompt: 'x', forceVoice: true, sendToChat: false })
  assert.deepEqual(eleven.map((e) => e.key), ['el-1', 'el-2'])
  assert.equal(r.voiceFiles.length, 1)
  const k1 = keys.listKeys('elevenlabs').find((k) => k.secret === 'el-1')
  keys.updateKey(k1.id, { enabled: false })
})

test('voice schedules: a fixed message goes out as a WhatsApp voice note', async () => {
  const s = createSchedule({ chat_id: CHAT, cron: '0 9 * * *', kind: 'message', prompt: 'Suprabhat sabko!', as_voice: 1 })
  const r = await runSchedule(s.id)
  assert.equal(r.status, 'ok')
  const voice = sent.find((x) => x.content.audio)
  assert.equal(voice.content.ptt, true)
  assert.equal(voice.content.mimetype, 'audio/ogg; codecs=opus')
  assert.equal(voice.content.seconds, 3)
  assert.equal(voice.content.waveform.length, 64)
  // voice off: same schedule goes out as text and says so
  settings.set('VOICE_REPLIES_ON', false)
  const r2 = await runSchedule(s.id)
  assert.match(r2.status, /sent as text: voice is switched off/)
  assert.ok(sent.some((x) => /Suprabhat/.test(x.content.text || '')))
})
