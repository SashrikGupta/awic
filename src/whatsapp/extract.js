// Pure helpers: turn a Baileys WAMessage into the fields we store and act on.
import { normalizeMessageContent, getContentType } from 'baileys'
import { toNum } from '../util/time.js'

// Messages that carry no chat content
const SKIP_TYPES = new Set([
  'protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'messageContextInfo',
  'pollUpdateMessage', 'keepInChatMessage', 'pinInChatMessage', 'encReactionMessage',
  'callLogMesssage', 'bcallMessage', 'requestPhoneNumberMessage', 'deviceSentMessage',
])

const MEDIA = {
  imageMessage: 'image',
  videoMessage: 'video',
  ptvMessage: 'video',
  audioMessage: 'audio',
  documentMessage: 'document',
  stickerMessage: 'sticker',
}

/** Text of an (already normalized) content object, without placeholders. */
export function textOf(content) {
  if (!content) return ''
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.pollCreationMessage?.name ||
    content.pollCreationMessageV3?.name ||
    ''
  )
}

export const userPart = (jid) => String(jid || '').split('@')[0].split(':')[0]

export const isGroupJid = (jid) => String(jid || '').endsWith('@g.us')

/**
 * Returns null for system / empty messages, otherwise:
 * { id, chatId, chatIdAlt, isGroup, fromMe, senderJid, senderAlt, senderName, ts,
 *   text, mediaType, quotedId, quotedText, mentioned, fileLength, mimetype }
 */
export function extract(m) {
  if (!m?.message || !m.key?.remoteJid) return null
  const content = normalizeMessageContent(m.message)
  if (!content) return null
  const type = getContentType(content)
  if (!type || SKIP_TYPES.has(type)) return null

  const chatId = m.key.remoteJid
  if (chatId === 'status@broadcast' || chatId.endsWith('@newsletter') || chatId.endsWith('@broadcast')) return null
  const isGroup = isGroupJid(chatId)
  const fromMe = !!m.key.fromMe
  const mediaType = MEDIA[type] || null
  const body = content[type] && typeof content[type] === 'object' ? content[type] : {}
  const ctx = body.contextInfo || {}

  let text = textOf(content)
  if (mediaType && mediaType !== 'image') text = `[${mediaType}]${text ? ' ' + text : ''}`
  if (!text && !mediaType) {
    // location, contact, poll, etc: keep a short placeholder so history makes sense
    text = `[${type.replace(/Message(V\d)?$/, '')}]`
  }

  const quotedContent = ctx.quotedMessage ? normalizeMessageContent(ctx.quotedMessage) : null
  const quotedText = quotedContent ? textOf(quotedContent) || (quotedContent.imageMessage ? '[photo]' : '') : ''

  return {
    id: m.key.id,
    chatId,
    chatIdAlt: m.key.remoteJidAlt || null,
    isGroup,
    fromMe,
    senderJid: isGroup ? m.key.participant || null : fromMe ? null : chatId,
    senderAlt: isGroup ? m.key.participantAlt || null : fromMe ? null : m.key.remoteJidAlt || null,
    senderName: m.pushName || null,
    ts: toNum(m.messageTimestamp),
    text,
    mediaType,
    quotedId: ctx.stanzaId || null,
    quotedText,
    quotedIsImage: !!quotedContent?.imageMessage,
    mentioned: Array.isArray(ctx.mentionedJid) ? ctx.mentionedJid : [],
    fileLength: content.imageMessage ? toNum(content.imageMessage.fileLength) : 0,
    mimetype: content.imageMessage?.mimetype || null,
  }
}
