// Sticker self-learning and sticker replies.
//   learning (STICKER_LEARNING_ON): a new sticker in an enabled chat is saved and one Gemini vision
//     call learns what it means and when it fits; every later use counts it and keeps the moment.
//   replies (STICKER_REPLIES_ON): the agent sees the chat's stickers and may add ONE, only when it
//     rates the fit 9/10 or better; the server enforces the score, one per message and an hourly cap.
//   starter pack: 12 original reaction stickers made once with the image provider.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import * as settings from '../settings.js'
import { log } from '../log.js'
import { getChat } from '../repos/chats.js'
import { recentMessages, setMessageText } from '../repos/messages.js'
import { logCall, countKindToday, countUsedToday, countImagesTodayUtc } from '../repos/aiCalls.js'
import {
  findSticker, addSticker, setMeaning, noteSeen, evictOverflow, usableStickers, sentLastHour, getSticker, listStarter,
} from '../repos/stickers.js'
import { downloadMedia, absMedia, chatSlug, removeFile } from '../media/photos.js'
import { toStickerWebp } from '../media/stickers.js'
import { formatRow } from './prompt.js'
import { geminiGenerate } from './gemini.js'
import { generateImage } from './image.js'
import { toAgentError } from './errors.js'
import { gate } from './gating.js'
import { reserve, release } from '../guard.js'

const logger = log.child({ mod: 'stickers' })

export const MAX_STICKER_DOWNLOAD = 1024 * 1024
export const MIN_FIT_SCORE = 9
export const MAX_STICKERS_IN_PROMPT = 25

// ---------- learning ----------

const LEARN_PROMPT = (context) => `This is a WhatsApp sticker someone sent in a chat.${context ? `\nThe messages just before it:\n${context}\n` : ''}
Return JSON only: {"meaning": what it expresses, max 8 words (include any text written on it),
 "emotion": one word, "use_when": when it would be a fitting reply, max 15 words}.`

/** The last few messages before a sticker, as text (context for learning and for "seen" notes). */
function contextBefore(chatId, excludeId, n = 5) {
  return recentMessages(chatId, n, excludeId).map((r) => formatRow(r, settings.get('REPLY_PREFIX'))).join('\n').slice(-1200)
}

/** One Gemini vision call: what the sticker means. Updates the row. */
export async function learnSticker(id, context = '') {
  const s = getSticker(id)
  if (!s?.path) throw new Error('sticker file missing')
  const data = fs.readFileSync(absMedia(s.path))
  const { text, usage } = await geminiGenerate([{ inline_data: { mime_type: 'image/webp', data: data.toString('base64') } }, { text: LEARN_PROMPT(context) }], { json: true, maxOutputTokens: 300, timeoutMs: 30_000 })
  let parsed = {}
  try {
    parsed = JSON.parse(text.replace(/^```(?:json)?|```$/g, '').trim())
  } catch { /* handled below */ }
  if (Array.isArray(parsed)) parsed = parsed[0] || {}
  if (!parsed.meaning) throw new Error(`no meaning in the answer: ${text.slice(0, 100)}`)
  return { sticker: setMeaning(id, parsed), usage }
}

const learning = new Set()

/** Learn in the background through the AI slot, within the caps. Never throws. */
export function queueLearn(chatId, id, { context = '', msgId = null } = {}) {
  if (learning.has(id)) return Promise.resolve(null)
  learning.add(id)
  return (async () => {
    if (!(await gate.acquire())) return null
    try {
      const chat = getChat(chatId)
      if (!chat?.enabled) return null
      if (countKindToday('sticker') >= settings.get('STICKER_LEARN_DAILY_CAP')) return null
      if (countUsedToday() >= settings.get('GLOBAL_DAILY_CAP') || countUsedToday(chatId) >= chat.daily_cap) return null
      try {
        const { sticker, usage } = await learnSticker(id, context)
        logCall({ chatId, source: 'whatsapp', kind: 'sticker', model: settings.get('GEMINI_MODEL'), status: 'ok', inputTokens: usage.input, outputTokens: usage.output, detail: `learned: ${sticker.meaning}` })
        if (msgId) setMessageText(chatId, msgId, `[sticker: ${sticker.meaning}]`)
        logger.info({ chatId, id, meaning: sticker.meaning }, 'sticker learned')
        return sticker
      } catch (err) {
        const e = toAgentError(err)
        logCall({ chatId, source: 'whatsapp', kind: 'sticker', model: settings.get('GEMINI_MODEL'), status: e.status, error: e.message })
        logger.warn({ chatId, id, err: e.message.slice(0, 200) }, 'sticker learning failed')
        return null
      }
    } finally {
      gate.release()
    }
  })().finally(() => learning.delete(id))
}

/**
 * Handler hook for a sticker message in an enabled chat (not the bot's, not stale). Known sticker:
 * count it and keep the moment (no AI call). New one: save it and queue the learning call.
 */
export async function onSticker(m, info, chatId, sock) {
  if (!settings.get('STICKER_LEARNING_ON') || !info.sticker?.sha) return null
  const sha = info.sticker.sha
  const known = findSticker(chatId, sha)
  if (known) {
    const context = recentMessages(chatId, 2, info.id).map((r) => formatRow(r, settings.get('REPLY_PREFIX'))).join(' / ')
    const s = noteSeen(known.id, context || null)
    if (s.meaning) setMessageText(chatId, info.id, `[sticker: ${s.meaning}]`)
    else if (s.path) queueLearn(chatId, s.id, { context: contextBefore(chatId, info.id), msgId: info.id })
    return s
  }
  if (countKindToday('sticker') >= settings.get('STICKER_LEARN_DAILY_CAP')) return null
  const rel = path.posix.join('stickers', chatSlug(chatId), `${sha.slice(0, 32)}.webp`)
  const file = await downloadMedia(m, { chatId, id: info.id, fileLength: info.sticker.fileLength, what: 'sticker' }, sock, { rel, maxBytes: MAX_STICKER_DOWNLOAD, msgRow: false })
  if (!file) return null
  const s = addSticker({ chatId, sha, path: file, bytes: fs.statSync(absMedia(file)).size, animated: info.sticker.animated })
  for (const old of evictOverflow(chatId, settings.get('STICKERS_PER_CHAT_MAX'))) {
    removeFile(old.path)
    logger.info({ chatId, id: old.id, meaning: old.meaning }, 'sticker collection full: least-used sticker dropped')
  }
  queueLearn(chatId, s.id, { context: contextBefore(chatId, info.id), msgId: info.id })
  return s
}

// ---------- replies ----------

/** Stickers the agent may use now in this chat, or [] when replies are off / the hour is used up. */
export function stickerChoices(chatId, source) {
  if (!chatId || source === 'cron' || !settings.get('STICKER_REPLIES_ON')) return []
  if (sentLastHour(chatId) >= settings.get('STICKER_SENDS_PER_CHAT_PER_HOUR')) return []
  return usableStickers(chatId, MAX_STICKERS_IN_PROMPT)
}

export function stickerGuide(list, { asked = false } = {}) {
  if (asked) {
    return (
      'The user is asking you for a sticker: call send_sticker with the one from this list that best fits the chat right now ' +
      '(fit_score 10). You may add one short line of text with it, or none.\n' +
      list.map((s) => `#${s.id}: ${s.meaning}${s.emotion ? ` (${s.emotion})` : ''}${s.use_when ? `. Use when: ${s.use_when}` : ''}`).join('\n')
    )
  }
  return (
    'Stickers you can add to your answer (call send_sticker), ONLY when one fits this exact moment perfectly, like a friend would ' +
    'drop it: never more than one, never instead of answering a real question, and not in most messages. Rate the fit honestly; ' +
    `anything below ${MIN_FIT_SCORE}/10 is not sent.\n` +
    list.map((s) => `#${s.id}: ${s.meaning}${s.emotion ? ` (${s.emotion})` : ''}${s.use_when ? `. Use when: ${s.use_when}` : ''}`).join('\n')
  )
}

export const STICKER_TOOL = {
  type: 'function',
  function: {
    name: 'send_sticker',
    description: 'Add one sticker from the list to your answer. Only when it fits the moment perfectly; your text answer is still sent.',
    parameters: {
      type: 'object',
      properties: {
        sticker_id: { type: 'integer', description: 'The number after # in the sticker list.' },
        fit_score: { type: 'integer', description: 'How perfectly it fits this exact moment, 1-10. Be strict: 9-10 only when it is obviously the right reaction.' },
      },
      required: ['sticker_id', 'fit_score'],
    },
  },
}

/**
 * True when the message asks the bot for a sticker ("send a sticker", "ek sticker bhej", "sticker do").
 * "make / create a sticker of …" is a picture request and goes to image generation instead.
 */
export function asksForSticker(text) {
  const t = String(text || '').toLowerCase()
  if (!/\bstickers?\b/.test(t)) return false
  return !/\b(make|create|generate|draw|design|bana|banao|banado|bnao)\b/.test(t)
}

const WORDS = (s) => new Set(String(s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2))

/**
 * The offered sticker that best matches the conversation, for an explicit ask the model did not
 * answer with a sticker: most shared words with its meaning / emotion / "use when", else the most used.
 */
export function pickSticker(offered, ...texts) {
  if (!offered?.length) return null
  const want = WORDS(texts.join(' '))
  let best = offered[0]
  let bestScore = 0
  for (const s of offered) {
    const have = WORDS(`${s.meaning} ${s.emotion || ''} ${s.use_when || ''}`)
    let score = 0
    for (const w of want) if (have.has(w)) score++
    if (score > bestScore) { best = s; bestScore = score }
  }
  return best
}

/** Server-side guards for one send_sticker call. Returns { sticker } or { dropped: reason }. */
export function checkStickerCall(args, { chatId, offered, alreadySent, asked = false }) {
  if (alreadySent) return { dropped: 'only one sticker per message' }
  const score = Number(args?.fit_score)
  // someone asked for a sticker: any offered one will do, whatever the model rated it
  if (!asked && !(score >= MIN_FIT_SCORE)) return { dropped: `fit score ${Number.isFinite(score) ? score : '?'} below ${MIN_FIT_SCORE}` }
  const s = offered.find((x) => x.id === Number(args?.sticker_id))
  if (!s) return { dropped: 'not one of the offered stickers' }
  if (sentLastHour(chatId) >= settings.get('STICKER_SENDS_PER_CHAT_PER_HOUR')) return { dropped: 'hourly sticker limit reached' }
  return { sticker: s }
}

// ---------- starter pack ----------

export const STARTER_PACK = [
  { key: 'facepalm', meaning: 'facepalm, I can\'t believe this', emotion: 'exasperated', use_when: 'someone says or does something silly or obvious' },
  { key: 'lol', meaning: 'laughing out loud', emotion: 'amused', use_when: 'a genuinely funny joke or moment' },
  { key: 'mind blown', meaning: 'mind blown', emotion: 'amazed', use_when: 'a surprising fact or a brilliant idea' },
  { key: 'thumbs up', meaning: 'thumbs up, sounds good', emotion: 'approving', use_when: 'agreeing to a plan or confirming something' },
  { key: 'crying laughing', meaning: 'crying with laughter', emotion: 'hysterical', use_when: 'something hilariously embarrassing or absurd' },
  { key: 'shocked', meaning: 'shocked, what?!', emotion: 'shocked', use_when: 'unexpected news or a plot twist' },
  { key: 'sleepy', meaning: 'so sleepy, good night', emotion: 'tired', use_when: 'late night chat, saying good night, boring topic' },
  { key: 'party', meaning: 'party time, celebration', emotion: 'excited', use_when: 'birthdays, results, wins, weekend plans' },
  { key: 'side eye', meaning: 'suspicious side eye', emotion: 'suspicious', use_when: 'someone says something sus or makes an excuse' },
  { key: 'clap', meaning: 'applause, well done', emotion: 'proud', use_when: 'congratulating someone on an achievement' },
  { key: 'hmm', meaning: 'hmm, thinking', emotion: 'pensive', use_when: 'a tricky question or a doubtful claim' },
  { key: 'sad', meaning: 'sad, that hurts', emotion: 'sad', use_when: 'bad news, a loss, a cancelled plan' },
]

const starterPrompt = (p) =>
  `A cute round cartoon cat mascot showing "${p.key}" (${p.meaning}), big expressive face, sticker style, bold clean lines, ` +
  'thick white outline around the character, centered, plain flat white background, no text, no letters.'

/** Make the starter stickers that don't exist yet (each is one image call). Returns { made, failed, skipped }. */
export async function makeStarterPack({ only = null } = {}) {
  const have = new Set(listStarter().map((s) => s.meaning))
  const todo = STARTER_PACK.filter((p) => !have.has(p.meaning) && (!only || only.includes(p.key)))
  const result = { made: [], failed: [], skipped: STARTER_PACK.length - todo.length }
  for (const p of todo) {
    if (countImagesTodayUtc(Date.now(), 'image') >= settings.get('IMAGE_DAILY_CAP')) {
      result.failed.push({ key: p.key, error: 'daily image cap reached' })
      continue
    }
    let img = null
    try {
      img = await generateImage(starterPrompt(p))
      logCall({ source: 'web', kind: 'image', model: img.model, status: 'ok', detail: `starter sticker: ${p.key}` })
      const { buffer } = await toStickerWebp(fs.readFileSync(absMedia(img.file)))
      const sha = crypto.createHash('sha256').update(buffer).digest('hex')
      const rel = path.posix.join('stickers', 'starter', `${sha.slice(0, 32)}.webp`)
      if (!(await reserve(buffer.length))) throw new Error('data/ storage budget is full')
      try {
        fs.mkdirSync(path.dirname(absMedia(rel)), { recursive: true })
        fs.writeFileSync(absMedia(rel), buffer)
      } catch (err) {
        release(buffer.length) // nothing written: give the room back
        throw err
      }
      addSticker({ chatId: null, sha, path: rel, bytes: buffer.length, source: 'starter', meaning: p.meaning, emotion: p.emotion, useWhen: p.use_when })
      result.made.push(p.key)
    } catch (err) {
      const e = toAgentError(err)
      if (!img) logCall({ source: 'web', kind: 'image', model: `image/${settings.get('IMAGE_PROVIDER')}`, status: e.status, error: e.message, detail: `starter sticker: ${p.key}` })
      result.failed.push({ key: p.key, error: e.publicText || e.message })
    } finally {
      if (img) removeFile(img.file) // only the sticker is kept
    }
  }
  return result
}
