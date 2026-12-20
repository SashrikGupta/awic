import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findTrigger, findImageRequest, looksLikeImageRequest, isStale, isOwner, mentionsBot, stripMentions } from '../src/whatsapp/trigger.js'
import { extract } from '../src/whatsapp/extract.js'
import { buildContext, formatRow } from '../src/agent/prompt.js'
import { Gate } from '../src/agent/gating.js'
import { classifyError, toAgentError, withRetry, thinkingFor } from '../src/agent/llm.js'
import { validateCron } from '../src/cron/scheduler.js'
import { createVoiceFollowups } from '../src/whatsapp/voiceFollowup.js'

const WORDS = ['@awic bot', '@awicbot', '@awic']

test('trigger: matches anywhere, case-insensitive, longest word wins', () => {
  assert.deepEqual(findTrigger('@AWIC bot what is up', WORDS), { word: '@awic bot', prompt: 'what is up' })
  assert.equal(findTrigger('hey @awic, summarise this', WORDS).prompt, 'hey summarise this')
  assert.equal(findTrigger('yo @awicbot tell a joke', WORDS).prompt, 'yo tell a joke')
  assert.equal(findTrigger('@awic', WORDS).prompt, '')
  assert.equal(findTrigger('what do you think @Awic Bot?', WORDS).prompt, 'what do you think')
})

test('trigger: no false positives', () => {
  assert.equal(findTrigger('@awicx hi', WORDS), null)
  assert.equal(findTrigger('email me at foo@awic.com', WORDS), null)
  assert.equal(findTrigger('nothing here', WORDS), null)
  assert.equal(findTrigger('', WORDS), null)
})

test('image request words', () => {
  const w = ['imagine', 'draw', '/img']
  assert.equal(findImageRequest('imagine a cat on a bike', w), 'a cat on a bike')
  assert.equal(findImageRequest('Draw: a sunset', w), 'a sunset')
  assert.equal(findImageRequest('/img dragon', w), 'dragon')
  assert.equal(findImageRequest('can you imagine that', w), null)
  assert.equal(findImageRequest('imagination is great', w), null)
})

test('free-text image requests', () => {
  for (const s of [
    'give image of the above in a detailed flow diagram',
    'Hey can you give the flow diagamr image of this system design',
    'make an image of a friendly robot',
    'draw me a picture of a dog',
    'ek photo banao of a sunset',
    'create a logo for my cafe',
    'generate 3 images of cats',
  ]) assert.equal(looksLikeImageRequest(s), true, s)
  for (const s of [
    'what is in this image',
    'describe this photo please',
    'give me a summary of this picture',
    'can you read the text in this image',
    'make a plan for the trip',
    'what is the capital of France?',
    // reviewer's false positives: about an existing photo, not a new one
    'send me the photo from yesterday',
    'can you make sense of this pic',
    'show me the logo of google',
    'give me tips for my profile picture',
    'give me the photo you sent',
    'make this photo smaller',
    '',
  ]) assert.equal(looksLikeImageRequest(s), false, s)
})

test('staleness boundary', () => {
  assert.equal(isStale(1000, 1300, 300), false)
  assert.equal(isStale(1000, 1301, 300), true)
})

test('owner check: shared number and dedicated number, phone JID and LID', () => {
  const sent = new Set(['BOT1'])
  assert.equal(isOwner({ fromMe: true, id: 'X' }, sent, []), true)
  assert.equal(isOwner({ fromMe: true, id: 'BOT1' }, sent, []), false)
  assert.equal(isOwner({ fromMe: false, id: 'Y', senderJid: '919999@s.whatsapp.net' }, sent, []), false)
  const owners = ['919999@s.whatsapp.net', '12345@lid']
  assert.equal(isOwner({ fromMe: false, id: 'Y', senderJid: '919999:3@s.whatsapp.net' }, sent, owners), true)
  assert.equal(isOwner({ fromMe: false, id: 'Y', senderJid: '12345@lid' }, sent, owners), true)
  assert.equal(isOwner({ fromMe: false, id: 'Y', senderJid: '777@lid', senderAlt: '919999@s.whatsapp.net' }, sent, owners), true)
  assert.equal(isOwner({ fromMe: false, id: 'Y', senderJid: '777@lid' }, sent, owners), false)
})

test('mentions of the bot', () => {
  const self = ['918888@s.whatsapp.net', '5555@lid']
  assert.equal(mentionsBot(['5555@lid'], self), true)
  assert.equal(mentionsBot(['111@lid'], self), false)
  assert.equal(stripMentions('@5555 hello there', self), 'hello there')
})

const key = (o = {}) => ({ remoteJid: '123@g.us', id: 'M1', fromMe: false, participant: '777@lid', participantAlt: '919999@s.whatsapp.net', ...o })

test('extract: text, captions, media, quoted, senders', () => {
  let e = extract({ key: key(), message: { conversation: 'hi' }, messageTimestamp: 100, pushName: 'Ravi' })
  assert.equal(e.text, 'hi')
  assert.equal(e.senderJid, '777@lid')
  assert.equal(e.senderAlt, '919999@s.whatsapp.net')
  assert.equal(e.senderName, 'Ravi')
  assert.equal(e.ts, 100)
  assert.equal(e.isGroup, true)

  e = extract({ key: key(), message: { extendedTextMessage: { text: 'reply', contextInfo: { stanzaId: 'Q1', quotedMessage: { conversation: 'orig' } } } }, messageTimestamp: 1 })
  assert.equal(e.text, 'reply')
  assert.equal(e.quotedId, 'Q1')
  assert.equal(e.quotedText, 'orig')

  e = extract({ key: key(), message: { imageMessage: { caption: '@awic what is this', fileLength: 1234, mimetype: 'image/jpeg' } }, messageTimestamp: 1 })
  assert.equal(e.mediaType, 'image')
  assert.equal(e.text, '@awic what is this')
  assert.equal(e.fileLength, 1234)

  e = extract({ key: key(), message: { videoMessage: { caption: 'lol' } }, messageTimestamp: 1 })
  assert.equal(e.mediaType, 'video')
  assert.equal(e.text, '[video] lol')

  e = extract({ key: key({ remoteJid: '919999@s.whatsapp.net', participant: undefined, fromMe: true }), message: { conversation: 'self' }, messageTimestamp: 1 })
  assert.equal(e.isGroup, false)
  assert.equal(e.fromMe, true)
  assert.equal(e.senderJid, null)

  assert.equal(extract({ key: key(), message: { reactionMessage: { text: '👍' } } }), null)
  assert.equal(extract({ key: key(), message: { protocolMessage: {} } }), null)
  assert.equal(extract({ key: key(), message: null }), null)
  assert.equal(extract({ key: key({ remoteJid: 'status@broadcast' }), message: { conversation: 'x' } }), null)
})

test('context builder: order, format, placeholders, trimming', () => {
  const rows = [
    { ts: 0, sender_name: 'A', text: 'first', from_me: 0, is_bot: 0 },
    { ts: 60, sender_name: 'B', text: 'look', media_type: 'image', from_me: 0, is_bot: 0 },
    { ts: 120, sender_name: null, text: '🤖 hello', from_me: 1, is_bot: 1 },
  ]
  const ctx = buildContext(rows, 10_000, '🤖 ')
  assert.deepEqual(ctx.split('\n'), ['[05:30] A: first', '[05:31] B: [photo] look', '[05:32] AWIC: hello'])
  const trimmed = buildContext(rows, 40, '🤖 ')
  assert.ok(trimmed.length <= 40)
  assert.ok(trimmed.endsWith('AWIC: hello'))
  assert.equal(formatRow({ ts: 0, sender_jid: '9199@s.whatsapp.net', text: 'x' }), '[05:30] 9199: x')
})

test('gating: cooldown with a fake clock', () => {
  let t = 0
  const g = new Gate({ now: () => t })
  assert.equal(g.cooldownOk('u1', 30), true)
  t = 29_999
  assert.equal(g.cooldownOk('u1', 30), false)
  assert.equal(g.cooldownOk('u2', 30), true)
  t = 30_000
  assert.equal(g.cooldownOk('u1', 30), true)
  assert.equal(g.cooldownOk('u1', 0), true)
  t = 41_000
  assert.equal(g.cooldownLeft('u1', 30), 19) // last allowed at 30 s; 19 s to go
})

test('gating: one at a time, bounded queue', async () => {
  const g = new Gate({ maxWaiting: 2 })
  assert.equal(await g.acquire(), true)
  const w1 = g.acquire()
  const w2 = g.acquire()
  assert.equal(await g.acquire(), false) // third waiter: busy
  g.release()
  assert.equal(await w1, true)
  g.release()
  assert.equal(await w2, true)
  g.release()
  assert.equal(g.active, false)
  assert.equal(g.once('k'), true)
  assert.equal(g.once('k'), false)
})

test('error mapping: 429, 5xx, timeout, safety', () => {
  assert.equal(classifyError(Object.assign(new Error('x'), { status: 429 })), 'rate_limited')
  assert.equal(classifyError(new Error('[GoogleGenerativeAI Error]: [429 Too Many Requests] RESOURCE_EXHAUSTED')), 'rate_limited')
  assert.equal(classifyError(new Error('[503 Service Unavailable] overloaded')), 'server')
  assert.equal(classifyError(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })), 'timeout')
  assert.equal(classifyError(new Error('Candidate was blocked due to SAFETY')), 'blocked')
  assert.equal(toAgentError(new Error('[429 Too Many Requests]')).publicText, "I've hit the free limit, try again later.")
  assert.equal(toAgentError(new Error('weird')).status, 'error')
})

test('retry: once on 5xx, never on 429', async () => {
  let calls = 0
  const flaky = async () => { calls++; if (calls === 1) throw Object.assign(new Error('boom'), { status: 500 }); return 'ok' }
  assert.equal(await withRetry(flaky, { sleepFn: async () => {} }), 'ok')
  assert.equal(calls, 2)
  calls = 0
  const limited = async () => { calls++; throw Object.assign(new Error('quota'), { status: 429 }) }
  await assert.rejects(withRetry(limited, { sleepFn: async () => {} }))
  assert.equal(calls, 1)
})

test('thinking config per model family', () => {
  assert.deepEqual(thinkingFor('gemini-2.5-flash'), { thinkingBudget: 0 })
  assert.equal(thinkingFor('gemini-2.5-flash-lite'), undefined)
  assert.deepEqual(thinkingFor('gemini-3-flash-preview'), { thinkingLevel: 'LOW' })
})

test('cron validation incl. minimum interval', () => {
  assert.equal(validateCron('5 * * * *', 60), null)
  assert.equal(validateCron('0 9 * * *', 60), null)
  assert.match(validateCron('* * * * *', 60), /minimum/)
  assert.match(validateCron('*/30 * * * *', 60), /minimum/)
  assert.match(validateCron('0,59 * * * *', 60), /minimum/)
  assert.match(validateCron('bad', 60), /5-field/)
  assert.match(validateCron('0 0 0 9 * *', 60), /5-field/)
  assert.match(validateCron('99 * * * *', 60), /Invalid/)
})

test('voice follow-up: a bare tag after a voice note is dropped; tag + words is one text follow-up', () => {
  let t = 1000
  const f = createVoiceFollowups({ now: () => t, windowSec: 90 })
  const k = 'g@g.us|devam'
  assert.equal(f.classify(k, { prompt: '' }), null) // no voice note yet: handled as usual
  f.noteVoice(k, 'VOICE1')
  t += 6
  assert.equal(f.classify(k, { prompt: '', quotedVoiceId: 'VOICE1' }), 'dismiss') // "@chaatbot" on the same voice note
  assert.equal(f.classify(k, { prompt: ' 🙏 ' }), 'dismiss') // still only the tag (and an emoji)
  assert.equal(f.classify('g@g.us|heer', { prompt: '' }), null) // someone else: not affected
  assert.equal(f.classify(k, { prompt: '', quotedVoiceId: 'OTHER' }), null) // a different voice note: a new request
  assert.equal(f.classify(k, { prompt: 'x', isVoice: true }), null) // another voice note: a new request
  assert.equal(f.classify(k, { prompt: 'aur kal ka plan bata' }), 'followup')
  assert.equal(f.classify(k, { prompt: 'aur ek baat' }), null) // only one follow-up per voice note
  f.noteVoice(k, 'VOICE2')
  t += 91
  assert.equal(f.classify(k, { prompt: '' }), null) // too late: handled as usual
})
