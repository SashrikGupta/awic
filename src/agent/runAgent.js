// Single entry point for every trigger (WhatsApp, cron, web). Order:
// chat check -> cooldown -> chat cap -> global cap -> queue -> LangGraph agent -> send.
import fs from 'node:fs'
import path from 'node:path'
import * as settings from '../settings.js'
import { log } from '../log.js'
import { config } from '../config.js'
import { getChat, systemPromptFor } from '../repos/chats.js'
import { logCall, countOkToday } from '../repos/aiCalls.js'
import { sendText, sendImage, react } from '../whatsapp/send.js'
import { dayKey } from '../util/time.js'
import { gate } from './gating.js'
import { agentGraph } from './graph.js'
import { toAgentError } from './llm.js'
import { tracingCallbacks } from './tracing.js'

const logger = log.child({ mod: 'agent' })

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

  // say(): send a short notice to the chat, never throwing
  const say = async (text) => {
    if (!deliver) return
    try {
      await sendText(chatId, text, quoted)
    } catch (err) {
      logger.warn({ chatId, err: err.message }, 'notice not sent')
    }
  }

  // 1. chat check
  if (!playground && !chat?.enabled) return { status: 'disabled', error: 'Chat is not enabled' }

  // 2. cooldown (WhatsApp only)
  const wait = source === 'whatsapp' ? gate.cooldownLeft(userJid, settings.get('USER_COOLDOWN_SEC')) : 0
  if (wait) {
    logger.info({ chatId, userJid, wait }, 'cooldown: trigger skipped')
    // one notice per user per cooldown window, so rapid retries don't spam the chat
    const sec = settings.get('USER_COOLDOWN_SEC')
    if (gate.once(`cd:${userJid}:${Math.floor(Date.now() / (sec * 1000))}`)) await say(`Too fast, wait ${wait} s and ask again.`)
    return { status: 'cooldown' }
  }

  // 3-4. caps
  const day = dayKey()
  const capped = (!playground && countOkToday(chatId) >= chat.daily_cap) || countOkToday() >= settings.get('GLOBAL_DAILY_CAP')
  if (capped) {
    logCall({ chatId, userJid, source, status: 'capped' })
    if (gate.once(`cap:${chatId}:${day}`)) await say('Daily AI limit reached for this chat. Back tomorrow!')
    return { status: 'capped', error: 'Daily cap reached' }
  }

  // 5. queue: one AI call at a time
  if (!(await gate.acquire())) {
    logger.info({ chatId, userJid }, 'busy: queue full, trigger skipped')
    if (triggerMsg) await react(chatId, triggerMsg.key)
    return { status: 'busy', error: 'Queue full' }
  }

  let result
  try {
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
    logCall({ chatId, userJid, source, model: settings.get('GEMINI_MODEL'), status: e.status, error: e.message })
    logger.warn({ chatId, source, status: e.status, err: e.message.slice(0, 300) }, 'ai failed')
    result = { status: e.status, error: e.message }
    const hour = Math.floor(Date.now() / 3600_000)
    if (e.status !== 'rate_limited' || gate.once(`rl:${chatId}:${hour}`)) await say(e.publicText || 'Something went wrong, try again.')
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
