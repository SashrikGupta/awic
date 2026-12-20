// All outgoing WhatsApp traffic goes through here: enabled-chat guard, per-chat
// queue (one send per SEND_GAP_SEC), reply prefix, and the sentIds set that stops
// the bot from answering itself.
import { generateMessageIDV2, BufferJSON } from 'baileys'
import { wa } from './socket.js'
import * as settings from '../settings.js'
import { isEnabled } from '../repos/chats.js'
import { saveBotMessage } from '../repos/messages.js'
import { log } from '../log.js'
import { nowSec, sleep } from '../util/time.js'

const logger = log.child({ mod: 'send' })

const MAX_SENT_IDS = 1000
export const sentIds = new Set()

function remember(id) {
  sentIds.add(id)
  if (sentIds.size > MAX_SENT_IDS) sentIds.delete(sentIds.values().next().value)
}

const tails = new Map() // chatId -> Promise
const lastSendAt = new Map() // chatId -> ms

export const GLOBAL_SEND_GAP_MS = 1000 // across all chats, so several schedules at once can't burst
let globalTail = Promise.resolve()
let lastAnySendAt = 0

/** Runs `fn` after every earlier send (any chat) and at least GLOBAL_SEND_GAP_MS after the last one. */
function throughGlobalGap(fn) {
  const run = globalTail.then(async () => {
    const wait = lastAnySendAt + GLOBAL_SEND_GAP_MS - Date.now()
    if (wait > 0) await sleep(wait)
    try {
      return await fn()
    } finally {
      lastAnySendAt = Date.now()
    }
  })
  globalTail = run.catch(() => {})
  return run
}

function enqueue(chatId, fn) {
  const prev = tails.get(chatId) || Promise.resolve()
  const run = prev.then(async () => {
    const gap = settings.get('SEND_GAP_SEC') * 1000
    const wait = (lastSendAt.get(chatId) || 0) + gap - Date.now()
    if (wait > 0) await sleep(wait) // per-chat gap first, so one slow chat doesn't hold the others
    try {
      return await throughGlobalGap(fn)
    } finally {
      lastSendAt.set(chatId, Date.now())
    }
  })
  tails.set(chatId, run.catch(() => {}))
  if (tails.size > 5000) tails.clear() // bounded: an entry is only a settled promise
  if (lastSendAt.size > 5000) lastSendAt.clear()
  return run
}

function guard(chatId) {
  if (!wa.sock || wa.status !== 'connected') throw new Error('WhatsApp is not connected')
  if (!isEnabled(chatId)) throw new Error('Chat is not enabled')
}

async function sendRaw(chatId, content, { quoted, text, mediaType = null, mediaPath = null } = {}) {
  guard(chatId)
  const id = generateMessageIDV2(wa.sock.user?.id)
  remember(id) // before sending: the upsert echo can arrive before sendMessage resolves
  const sent = await wa.sock.sendMessage(chatId, content, { messageId: id, ...(quoted ? { quoted } : {}) })
  const msgId = sent?.key?.id || id
  remember(msgId)
  try {
    saveBotMessage({
      chat_id: chatId,
      msg_id: msgId,
      ts: nowSec(),
      text,
      media_type: mediaType,
      media_path: mediaPath,
      quoted_id: quoted?.key?.id || null,
      raw_message: sent?.message ? JSON.stringify(sent.message, BufferJSON.replacer) : null,
    })
  } catch (err) {
    logger.warn({ err: err.message }, 'could not save bot message')
  }
  return sent
}

export const prefixed = (text) => `${settings.get('REPLY_PREFIX')}${text}`

/** Send text with the reply prefix, quoting `quoted` when given. */
export function sendText(chatId, text, quoted = null) {
  const body = prefixed(text)
  return enqueue(chatId, () => sendRaw(chatId, { text: body }, { quoted, text: body }))
}

export function sendImage(chatId, buffer, caption, quoted = null, mediaPath = null) {
  const body = caption ? prefixed(caption) : settings.get('REPLY_PREFIX').trim()
  return enqueue(chatId, () =>
    sendRaw(chatId, { image: buffer, caption: body }, { quoted, text: body, mediaType: 'image', mediaPath }),
  )
}

/**
 * A voice note from voice.tts(): { buffer, ptt, mimetype, seconds, waveform, text }. History keeps
 * "[voice note] <what was said>" so later context knows what the bot said.
 */
export function sendVoice(chatId, v, quoted = null) {
  const text = `${v.ptt ? '[voice note]' : '[audio]'} ${v.text || ''}`.trim()
  const content = { audio: v.buffer, mimetype: v.mimetype, ptt: !!v.ptt, seconds: v.seconds }
  if (v.ptt) content.waveform = v.waveform
  return enqueue(chatId, () => sendRaw(chatId, content, { quoted, text, mediaType: 'audio' }))
}

/** A WebP sticker; history keeps "[sticker: meaning]". */
export function sendSticker(chatId, webp, meaning = '', quoted = null, animated = false) {
  const text = meaning ? `[sticker: ${meaning}]` : '[sticker]'
  return enqueue(chatId, () => sendRaw(chatId, { sticker: webp, isAnimated: !!animated }, { quoted, text, mediaType: 'sticker' }))
}

/** Hourglass-style reaction on a trigger message. Never throws. */
export async function react(chatId, key, emoji = '⏳') {
  try {
    guard(chatId)
    await enqueue(chatId, () => wa.sock.sendMessage(chatId, { react: { text: emoji, key } }))
  } catch (err) {
    logger.debug({ err: err.message }, 'react failed')
  }
}
