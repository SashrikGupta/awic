// Single entry point for every trigger (WhatsApp, cron, web). Order:
// chat check -> kill switch -> caps -> cooldown -> queue -> caps again (inside the slot) -> LangGraph agent -> send.
// Every run that gets past the gate is logged and counts toward the caps, failed or not.
// Every notice the bot posts (too fast, limit, error) is rate-limited and has a daily budget per chat.
import fs from 'node:fs'
import path from 'node:path'
import * as settings from '../settings.js'
import { log } from '../log.js'
import { config } from '../config.js'
import { getChat, systemPromptFor, isAgentDown } from '../repos/chats.js'
import { logCall, countUsedToday } from '../repos/aiCalls.js'
import { sendText, sendImage, sendVoice, sendSticker, react } from '../whatsapp/send.js'
import { getSticker, markSent } from '../repos/stickers.js'
import { absMedia } from '../media/photos.js'
import { dayKey } from '../util/time.js'
import { gate } from './gating.js'
import { agentGraph } from './graph.js'
import { toAgentError } from './llm.js'
import { tracingCallbacks } from './tracing.js'
import { queueSummary } from './summarize.js'
import { tts, voiceBlocker } from './voice.js'
import crypto from 'node:crypto'

const logger = log.child({ mod: 'agent' })

export const MAX_PROMPT_CHARS = 2000
export const NOTICES_PER_CHAT_PER_DAY = 20
/** A trigger at most this many seconds into someone's cooldown waits and then runs. */
export const COOLDOWN_GRACE_SEC = 10

/** True when the chat (or, for the playground, the whole bot) has used up its calls today. */
function capReached(chat, playground) {
  if (countUsedToday() >= settings.get('GLOBAL_DAILY_CAP')) return true
  return !playground && countUsedToday(chat.chat_id) >= chat.daily_cap
}

const VOICE_FALLBACK = {
  off: 'Voice replies are switched off, so here it is in text.',
  no_key: "Voice notes aren't set up yet, so here it is in text.",
  no_voice: "Voice notes aren't set up yet, so here it is in text.",
  capped: 'Voice notes are used up for today, so here it is in text.',
  error: "Couldn't make the voice note, so here it is in text.",
}

/**
 * Turn each { type: 'voice', text } output into audio (ElevenLabs). When voice can't run, the
 * output becomes text: with a one-line reason when the voice-note rule asked for voice, silently
 * when the agent only chose to speak. Each attempt is logged as kind 'voice' (chars in output_tokens).
 */
async function renderVoices(outputs, { chatId, userJid, source, forceVoice, saveFile }) {
  for (const o of outputs) {
    if (o.type !== 'voice') continue
    let why = voiceBlocker()
    if (!why) {
      try {
        o.audio = await tts(o.text)
        logCall({ chatId, userJid, source, kind: 'voice', model: o.audio.model, status: 'ok', outputTokens: o.audio.chars, detail: `said: ${o.audio.text}` })
        if (saveFile) {
          const rel = path.posix.join('generated', `${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${o.audio.ptt ? 'ogg' : 'mp3'}`)
          fs.mkdirSync(path.join(config.dataDir, 'generated'), { recursive: true })
          fs.writeFileSync(path.join(config.dataDir, rel), o.audio.buffer)
          o.file = rel
        }
        continue
      } catch (err) {
        const e = toAgentError(err)
        logCall({ chatId, userJid, source, kind: 'voice', model: `elevenlabs/${settings.get('ELEVENLABS_MODEL')}`, status: e.status, error: e.message })
        logger.warn({ chatId, err: e.message.slice(0, 200) }, 'voice note failed, sending text')
        why = e.status === 'voice_capped' ? 'capped' : 'error'
      }
    }
    o.type = 'text'
    if (forceVoice) o.text = `${o.text}

(${VOICE_FALLBACK[why] || VOICE_FALLBACK.error})`
  }
  return outputs
}

/**
 * @returns {Promise<{ status: 'ok'|'capped'|'cooldown'|'busy'|'rate_limited'|'blocked'|'error'|'disabled'|'paused', text?: string, imageFile?: string, imageFiles?: string[], error?: string }>}
 */
export async function runAgent({
  source, chatId = null, prompt = '', triggerMsg = null, userJid = null, senderName = null,
  quotedText = null, imagePath = null, imageNote = null, excludeId = null, sendToChat = true,
  audioPath = null, forceVoice = false, skipCooldown = false,
}) {
  // Web "playground" (no chat): no chat checks, nothing sent.
  const playground = source === 'web' && !chatId
  const chat = playground ? null : getChat(chatId)
  const deliver = !playground && (source !== 'web' || sendToChat)
  const quoted = source === 'whatsapp' ? triggerMsg : null
  const day = dayKey()
  const hour = Math.floor(Date.now() / 3600_000)
  prompt = String(prompt ?? '').slice(0, MAX_PROMPT_CHARS)

  // notice(): post a short notice at most once per `key`, within the chat's daily notice budget. Never throws.
  const notice = async (key, text) => {
    if (!deliver || !gate.once(key)) return
    if (!gate.budget(`notices:${chatId}:${day}`, NOTICES_PER_CHAT_PER_DAY)) {
      logger.info({ chatId, key }, 'notice budget for today used up, staying quiet')
      return
    }
    try {
      await sendText(chatId, text, quoted)
    } catch (err) {
      logger.warn({ chatId, err: err.message }, 'notice not sent')
    }
  }
  const capped = async () => {
    logCall({ chatId, userJid, source, status: 'capped' })
    logger.info({ chatId, source }, 'daily cap reached, trigger skipped')
    await notice(`cap:${chatId}:${day}`, 'Daily AI limit reached for this chat. Back tomorrow!')
    return { status: 'capped', error: 'Daily cap reached' }
  }

  // 1. chat check
  if (!playground && !chat?.enabled) return { status: 'disabled', error: 'Chat is not enabled' }

  // 1b. kill switch: "@server_room spin down agent" silences every source until "spin up"
  if (isAgentDown()) {
    logger.info({ chatId, source }, 'agent is spun down, trigger skipped')
    return { status: 'paused', error: 'The agent is spun down. Send "@server_room spin up agent" (or use the dashboard) to bring it back.' }
  }

  // 2. caps (checked again inside the slot, where it is race-free)
  if (capReached(chat, playground)) return capped()

  // 3. cooldown (WhatsApp only); a missing sender falls back to the chat so it never fails open
  // (skipCooldown: a text follow-up to the voice note being answered right now; it queues behind it)
  if (source === 'whatsapp' && !skipCooldown) {
    const who = userJid || chatId
    const sec = settings.get('USER_COOLDOWN_SEC')
    let wait = gate.cooldownLeft(who, sec)
    // only a few seconds early (e.g. right after asking in another chat): wait it out instead of
    // dropping the message; one waiting message per person, so spamming still gets skipped
    if (wait && wait <= COOLDOWN_GRACE_SEC && !gate.waitingUsers.has(who)) {
      gate.waitingUsers.add(who)
      try {
        await new Promise((r) => setTimeout(r, wait * 1000 + 200))
      } finally {
        gate.waitingUsers.delete(who)
      }
      logger.info({ chatId, userJid: who, waited: wait }, 'cooldown: waited, then answering')
      wait = gate.cooldownLeft(who, sec)
    }
    if (wait) {
      logger.info({ chatId, userJid: who, wait }, 'cooldown: trigger skipped')
      const key = `cd:${who}:${hour}`
      if (!gate.notices.has(key)) await notice(key, `Too fast, wait ${wait} s and ask again.`)
      else if (deliver && triggerMsg && gate.budget(`react:${chatId}:${day}`, NOTICES_PER_CHAT_PER_DAY)) {
        await react(chatId, triggerMsg.key) // already told this hour: a ⏳ shows it was seen, not lost
      }
      return { status: 'cooldown' }
    }
  }

  // 4. queue: one AI call at a time
  if (!(await gate.acquire())) {
    logger.info({ chatId, userJid }, 'busy: queue full, trigger skipped')
    if (triggerMsg && gate.budget(`react:${chatId}:${day}`, NOTICES_PER_CHAT_PER_DAY)) await react(chatId, triggerMsg.key)
    return { status: 'busy', error: 'Queue full' }
  }

  let result
  let summaryWanted = false
  try {
    // 5. caps again: runs queued behind each other must not overshoot
    if (capReached(chat, playground)) return await capped()

    // 6-8. LangGraph agent (context, image, Gemini), traced to LangSmith when enabled
    const out = await agentGraph.invoke(
      { source, chatId, prompt, senderName, quotedText, imagePath, imageNote, excludeId, audioPath, forceVoice, systemPrompt: systemPromptFor(chat) },
      {
        callbacks: tracingCallbacks(),
        runName: `awic:${source}`,
        tags: [source],
        metadata: { chatId, source, chatName: chat?.name || null },
      },
    )
    // one ai_calls row per image attempt (or one for the text / memory answer); tokens go on the first
    const calls = out.calls?.length ? out.calls : [{ kind: 'text', model: settings.get('GEMINI_MODEL'), status: 'ok' }]
    calls.forEach((c, i) => logCall({
      chatId, userJid, source, kind: c.kind, model: c.model, status: c.status, error: c.error, detail: c.detail,
      inputTokens: i === 0 ? out.usage?.input : null, outputTokens: i === 0 ? out.usage?.output : null,
    }))
    summaryWanted = !!out.summaryDue
    const outputs = await renderVoices(out.outputs || [], { chatId, userJid, source, forceVoice, saveFile: source === 'web' })
    const images = outputs.filter((o) => o.type === 'image')
    logger.info({ chatId, source, outputs: outputs.map((o) => o.type).join(','), err: out.error?.status, in: out.usage?.input, out: out.usage?.output }, 'ai done')
    if (!outputs.length) {
      const e = out.error || toAgentError(new Error('no answer'))
      result = { status: e.status, error: e.message }
      await notice(`err:${chatId}:${e.status}:${e.status === 'image_capped' ? day : hour}`, e.publicText || 'Something went wrong, try again.')
      return result
    }
    result = {
      status: 'ok',
      outputs,
      text: outputs.find((o) => o.type === 'text' || o.type === 'voice')?.text ?? images[0]?.caption ?? '',
      voiceFiles: outputs.filter((o) => o.type === 'voice' && o.file).map((o) => o.file),
      stickerIds: outputs.filter((o) => o.type === 'sticker').map((o) => o.id),
      imageFile: images[0]?.file || null,
      imageFiles: images.map((o) => o.file),
      partialError: out.error ? out.error.publicText || out.error.message : null,
      model: calls[0]?.model || null,
    }
  } catch (err) {
    const e = toAgentError(err)
    // failed runs count too ('capped' rows are the only free ones)
    logCall({ chatId, userJid, source, kind: 'text', model: settings.get('GEMINI_MODEL'), status: e.status, error: e.message })
    logger.warn({ chatId, source, status: e.status, err: e.message.slice(0, 300) }, 'ai failed')
    result = { status: e.status, error: e.message }
    const window = e.status === 'image_capped' ? day : hour
    await notice(`err:${chatId}:${e.status}:${window}`, e.publicText || 'Something went wrong, try again.')
    return result
  } finally {
    gate.release()
    // self-learning: fold old chat into the summary after the answer, in the background
    if (summaryWanted && chatId) queueSummary(chatId, { source, excludeId }).catch(() => {})
  }

  // 9. deliver: each output in order (the first one quotes the trigger), then any partial failure
  if (deliver) {
    try {
      for (const [i, o] of result.outputs.entries()) {
        const q = i === 0 ? quoted : null
        if (o.type === 'image') await sendImage(chatId, fs.readFileSync(path.join(config.dataDir, o.file)), o.caption, q, o.file)
        else if (o.type === 'voice') await sendVoice(chatId, o.audio, q)
        else if (o.type === 'sticker') {
          const s = getSticker(o.id)
          if (!s?.path) continue
          await sendSticker(chatId, fs.readFileSync(absMedia(s.path)), s.meaning, q, !!s.animated)
          markSent(s.id)
        }
        else if (o.type === 'text') await sendText(chatId, o.text, q)
      }
    } catch (err) {
      logger.warn({ chatId, err: err.message }, 'reply not sent')
      return { ...result, sendError: err.message }
    }
    if (result.partialError) await notice(`partial:${chatId}:${hour}`, result.partialError)
  }
  return result
}
