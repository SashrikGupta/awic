// messages.upsert pipeline. Order is fixed:
// extract -> allowlist -> save (+photo) -> own-message check -> trigger -> staleness -> owner -> dispatch
import * as settings from '../settings.js'
import { log } from '../log.js'
import { getChat, upsertChat, triggerWordsFor } from '../repos/chats.js'
import { insertMessage, getMessage } from '../repos/messages.js'
import { downloadPhoto } from '../media/photos.js'
import { runAgent } from '../agent/runAgent.js'
import { extract } from './extract.js'
import { findTrigger, isStale, isOwner, mentionsBot, stripMentions } from './trigger.js'
import { sentIds } from './send.js'
import { wa } from './socket.js'
import { nowSec } from '../util/time.js'

const logger = log.child({ mod: 'handler' })
const seenIdFormats = new Set()

function noteIdFormat(...jids) {
  for (const j of jids) {
    if (!j) continue
    const fmt = j.slice(j.indexOf('@'))
    if (!seenIdFormats.has(fmt)) {
      seenIdFormats.add(fmt)
      logger.info({ format: fmt, example: j }, 'new WhatsApp ID format seen')
    }
  }
}

export async function onMessages({ messages, type }, sock) {
  for (const m of messages || []) {
    try {
      await handleOne(m, type, sock)
    } catch (err) {
      logger.error({ err: err.message, id: m?.key?.id }, 'message handling failed')
    }
  }
}

async function handleOne(m, upsertType, sock) {
  // 1. skip empty / system messages
  const info = extract(m)
  if (!info) return
  logger.debug({ remoteJid: info.chatId, alt: info.chatIdAlt, fromMe: info.fromMe, type: upsertType }, 'upsert')
  noteIdFormat(info.chatId, info.senderJid, info.senderAlt)

  // 2. allowlist: unknown chats are recorded (disabled) so they show on the page; nothing is saved
  const chat = getChat(info.chatId) || getChat(info.chatIdAlt)
  if (!chat) {
    upsertChat(info.chatId, { name: !info.isGroup && !info.fromMe ? info.senderName : null, isGroup: info.isGroup })
    return
  }
  if (!chat.enabled) {
    if (!chat.name && !info.isGroup && !info.fromMe && info.senderName) upsertChat(chat.chat_id, { name: info.senderName })
    return
  }
  const chatId = chat.chat_id
  const prefix = settings.get('REPLY_PREFIX').trim()
  const isBot = sentIds.has(info.id) || (info.fromMe && !!prefix && info.text.startsWith(prefix))

  // 3-4. save, start photo download
  insertMessage({
    chat_id: chatId,
    msg_id: info.id,
    sender_jid: info.fromMe ? wa.me?.id || null : info.senderJid,
    sender_name: isBot ? 'AWIC' : info.senderName,
    from_me: info.fromMe ? 1 : 0,
    is_bot: isBot ? 1 : 0,
    ts: info.ts || nowSec(),
    text: info.text,
    media_type: info.mediaType,
    quoted_id: info.quotedId,
  })
  // backlog photos (older than the stale limit, e.g. after a reconnect) are not downloaded:
  // their links have often expired, and fetching them all at once floods memory and WhatsApp
  const freshPhoto = info.mediaType === 'image' && !isBot && !isStale(info.ts || nowSec(), nowSec(), settings.get('STALE_MESSAGE_SEC'))
  const photo = freshPhoto ? downloadPhoto(m, { ...info, chatId }, sock) : null

  // 5. never answer ourselves
  if (isBot) return

  // 6. trigger: words anywhere, a real @mention of the bot's number, or a reply to a bot message
  let prompt = null
  const t = findTrigger(info.text, triggerWordsFor(chat))
  if (t) prompt = t.prompt
  else if (!info.fromMe && mentionsBot(info.mentioned, wa.selfIds)) prompt = stripMentions(info.text, wa.selfIds)
  else if (settings.get('REPLY_TO_BOT_TRIGGERS') && info.quotedId && (sentIds.has(info.quotedId) || getMessage(chatId, info.quotedId)?.is_bot)) {
    prompt = info.text
  }
  if (prompt === null) return

  // 7. backlog after a reconnect never fires AI calls
  if (isStale(info.ts, nowSec(), settings.get('STALE_MESSAGE_SEC'))) {
    logger.info({ chatId, id: info.id }, 'stale trigger ignored')
    return
  }

  // 8. owner mode
  if (chat.mode === 'owner' && !isOwner(info, sentIds, settings.getList('OWNER_JIDS'))) {
    logger.debug({ chatId }, 'non-owner trigger ignored (owner mode)')
    return
  }

  // photo attached to the trigger, or quoted by it
  let imagePath = null
  let imageNote = null
  if (photo) {
    imagePath = await photo
    if (!imagePath) imageNote = 'The photo in this message could not be stored.'
  } else if (info.quotedId && info.quotedIsImage) {
    imagePath = getMessage(chatId, info.quotedId)?.media_path || null
    if (!imagePath) imageNote = 'The quoted photo is not available (too large, expired or deleted). Answer from the text and say so.'
  }

  // 9. dispatch (not awaited: one slow AI call must not hold up the rest of the batch)
  runAgent({
    source: 'whatsapp',
    chatId,
    prompt,
    triggerMsg: m,
    userJid: info.fromMe ? wa.me?.id || 'me' : info.senderAlt || info.senderJid,
    senderName: info.senderName,
    quotedText: info.quotedText,
    imagePath,
    imageNote,
    excludeId: info.id,
  }).catch((err) => logger.error({ err: err.message, chatId }, 'runAgent failed'))
}
