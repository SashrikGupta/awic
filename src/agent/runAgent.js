// Single entry point for every trigger (WhatsApp, cron, web). Order:
// chat check -> caps -> cooldown -> queue -> caps again (inside the slot) -> LangGraph agent -> send.
// Every run that gets past the gate is logged and counts toward the caps, failed or not.
// Every notice the bot posts (too fast, limit, error) is rate-limited and has a daily budget per chat.
import fs from 'node:fs'
import path from 'node:path'
import * as settings from '../settings.js'
import { log } from '../log.js'
import { config } from '../config.js'
import { getChat, systemPromptFor } from '../repos/chats.js'
import { logCall, countUsedToday } from '../repos/aiCalls.js'
import { sendText, sendImage, react } from '../whatsapp/send.js'
import { dayKey } from '../util/time.js'
import { gate } from './gating.js'
import { agentGraph } from './graph.js'
import { toAgentError } from './llm.js'
import { tracingCallbacks } from './tracing.js'

const logger = log.child({ mod: 'agent' })

export const MAX_PROMPT_CHARS = 2000
export const NOTICES_PER_CHAT_PER_DAY = 20

/** True when the chat (or, for the playground, the whole bot) has used up its calls today. */
function capReached(chat, playground) {
  if (countUsedToday() >= settings.get('GLOBAL_DAILY_CAP')) return true
  return !playground && countUsedToday(chat.chat_id) >= chat.daily_cap
}

/**
 * @returns {Promise<{ status: 'ok'|'capped'|'cooldown'|'busy'|'rate_limited'|'blocked'|'error'|'disabled', text?: string, imageFile?: string, error?: string }>}
 */
export async function runAgent({
  source, chatId = null, prompt = '', triggerMsg = null, userJid = null, senderName = null,
  quotedText = null, imagePath = null, imageNote = null, excludeId = null, sendToChat = true,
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

  // 2. caps (checked again inside the slot, where it is race-free)
  if (capReached(chat, playground)) return capped()

  // 3. cooldown (WhatsApp only); a missing sender falls back to the chat so it never fails open
  if (source === 'whatsapp') {
    const who = userJid || chatId
    const wait = gate.cooldownLeft(who, settings.get('USER_COOLDOWN_SEC'))
    if (wait) {
      logger.info({ chatId, userJid: who, wait }, 'cooldown: trigger skipped')
      await notice(`cd:${who}:${hour}`, `Too fast, wait ${wait} s and ask again.`)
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
  try {
    // 5. caps again: runs queued behind each other must not overshoot
    if (capReached(chat, playground)) return await capped()

    // 6-8. LangGraph agent (context, image, Gemini), traced to LangSmith when enabled
    const out = await agentGraph.invoke(
      { source, chatId, prompt, senderName, quotedText, imagePath, imageNote, excludeId, systemPrompt: systemPromptFor(chat) },
      {
        callbacks: tracingCallbacks(),
        runName: `awic:${source}`,
        tags: [source],
        metadata: { chatId, source, chatName: chat?.name || null },
      },
    )
    const kind = out.imageFile ? 'image' : 'text'
    logCall({ chatId, userJid, source, kind, model: out.model, inputTokens: out.usage?.input, outputTokens: out.usage?.output, status: 'ok' })
    logger.info({ chatId, source, kind, in: out.usage?.input, out: out.usage?.output }, 'ai ok')
    result = { status: 'ok', text: out.reply, imageFile: out.imageFile || null }
  } catch (err) {
    const e = toAgentError(err)
    // failed runs count too ('capped' rows are the only free ones); image failures keep kind 'image'
    logCall({ chatId, userJid, source, kind: err?.kind || 'text', model: err?.model || settings.get('GEMINI_MODEL'), status: e.status, error: e.message })
    logger.warn({ chatId, source, status: e.status, err: e.message.slice(0, 300) }, 'ai failed')
    result = { status: e.status, error: e.message }
    const window = e.status === 'image_capped' ? day : hour
    await notice(`err:${chatId}:${e.status}:${window}`, e.publicText || 'Something went wrong, try again.')
    return result
  } finally {
    gate.release()
  }

  // 9. deliver
  if (deliver) {
    try {
      if (result.imageFile) {
        const buf = fs.readFileSync(path.join(config.dataDir, result.imageFile))
        await sendImage(chatId, buf, result.text, quoted, result.imageFile)
      } else {
        await sendText(chatId, result.text, quoted)
      }
    } catch (err) {
      logger.warn({ chatId, err: err.message }, 'reply not sent')
      return { ...result, sendError: err.message }
    }
  }
  return result
}
