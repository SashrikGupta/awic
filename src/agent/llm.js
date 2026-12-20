// Chat models through LangChain, in layers:
//   1. Gemini (every Gemini key in turn, see keyPool.js)
//   2. Groq      (GROQ_FALLBACK_ON, every Groq key in turn)
//   3. OpenRouter (OPENROUTER_FALLBACK_ON, every OpenRouter key in turn)
// A layer is tried only when the one before it failed for a reason the next could fix (limits,
// outages, bad keys, no key); a safety block never falls through. The backup layers read text
// only: photos and voice notes are replaced by a short note before they are called.
import { ChatGoogleGenerativeAI } from '@langchain/google-genai'
import { ChatGroq } from '@langchain/groq'
import { ChatOpenAI } from '@langchain/openai'
import { HumanMessage, SystemMessage } from '@langchain/core/messages'
import * as settings from '../settings.js'
import { sleep } from '../util/time.js'
import { AgentError, classifyError, toAgentError } from './errors.js'
import { withKeyPool } from './keyPool.js'
import { hasKey } from '../repos/keys.js'

export { AgentError, classifyError, toAgentError }

export const AI_TIMEOUT_MS = 30_000
const FALLBACK_MIN_TOKENS = 1024 // the backup models think before they answer; that counts toward max tokens

/** Lowest thinking setting the model allows (thinking eats the small output budget). */
export function thinkingFor(model) {
  if (/gemini-3/i.test(model)) return { thinkingLevel: 'LOW' }
  if (/gemini-2\.5-flash(?!-lite)/i.test(model)) return { thinkingBudget: 0 }
  return undefined
}

export function chatModel({ withThinking = true, apiKey, maxOutputTokens } = {}) {
  if (!apiKey) throw new AgentError('error', 'No Gemini API key given', { publicText: 'AI is not set up yet.' })
  const model = settings.get('GEMINI_MODEL')
  const opts = {
    model,
    apiKey,
    maxOutputTokens: maxOutputTokens ?? settings.get('MAX_OUTPUT_TOKENS'),
    temperature: settings.get('TEMPERATURE'),
    maxRetries: 0, // we retry ourselves; LangChain's default would burn free quota on 429s
  }
  const baseUrl = settings.get('GEMINI_BASE_URL')
  if (baseUrl) opts.baseUrl = baseUrl
  const thinking = withThinking ? thinkingFor(model) : undefined
  if (thinking) opts.thinkingConfig = thinking
  return new ChatGoogleGenerativeAI(opts)
}

export function groqModel({ apiKey, maxOutputTokens } = {}) {
  const opts = {
    model: settings.get('GROQ_MODEL'),
    apiKey,
    temperature: settings.get('TEMPERATURE'),
    maxTokens: Math.max(FALLBACK_MIN_TOKENS, maxOutputTokens ?? settings.get('MAX_OUTPUT_TOKENS')),
    timeout: AI_TIMEOUT_MS,
  }
  if (/gpt-oss|qwen3|reason/i.test(opts.model)) opts.reasoningEffort = 'low'
  const baseUrl = settings.get('GROQ_BASE_URL')
  if (baseUrl) opts.baseUrl = baseUrl
  return new ChatGroq(opts)
}

export function openRouterModel({ apiKey, maxOutputTokens } = {}) {
  return new ChatOpenAI({
    model: settings.get('OPENROUTER_MODEL'),
    apiKey,
    temperature: settings.get('TEMPERATURE'),
    maxTokens: Math.max(FALLBACK_MIN_TOKENS, maxOutputTokens ?? settings.get('MAX_OUTPUT_TOKENS')),
    maxRetries: 0,
    timeout: AI_TIMEOUT_MS,
    configuration: { baseURL: settings.get('OPENROUTER_BASE_URL'), defaultHeaders: { 'X-Title': 'AWIC bot' } },
  })
}

/** The backup layers, in order. */
export const FALLBACKS = [
  { provider: 'groq', switchKey: 'GROQ_FALLBACK_ON', modelKey: 'GROQ_MODEL', make: groqModel },
  { provider: 'openrouter', switchKey: 'OPENROUTER_FALLBACK_ON', modelKey: 'OPENROUTER_MODEL', make: openRouterModel },
]

/** Run `fn` once more after 2 s on 5xx or timeout; once without thinking config if the model rejects it. */
export async function withRetry(fn, { sleepFn = sleep } = {}) {
  try {
    return await fn({ withThinking: true })
  } catch (err) {
    const kind = classifyError(err)
    if (kind === 'thinking') return fn({ withThinking: false })
    if (kind !== 'timeout' && kind !== 'server') throw err
    await sleepFn(2000)
    return fn({ withThinking: true })
  }
}

/** True when a later layer might succeed where this one failed. */
export const canFallBack = (err) => !!err?.noKey || ['rate_limited', 'auth', 'timeout', 'server', 'other'].includes(classifyError(err))

const MEDIA_NOTE = {
  image_url: '[a photo was attached here; the backup model cannot see it, so say you can\'t see photos right now if it matters]',
  media: '[a voice note or file was attached here; the backup model cannot hear it, so say you can\'t listen right now if it matters]',
}

/** Copy of `messages` with every non-text part replaced by a note (the backup models read text only). */
export function textOnly(messages) {
  return messages.map((m) => {
    if (!Array.isArray(m.content)) return m
    const text = m.content
      .map((p) => (typeof p === 'string' ? p : p?.type === 'text' ? p.text : MEDIA_NOTE[p?.type] || MEDIA_NOTE.media))
      .join('\n\n')
    const type = m._getType?.() ?? m.getType?.()
    return type === 'system' ? new SystemMessage(text) : new HumanMessage(text)
  })
}

const bind = (model, tools, force) => (tools?.length ? model.bindTools(tools, force ? { tool_choice: 'any' } : {}) : model)

/**
 * One chat call through the layers. Returns { msg, model, provider, fallback } where `model`
 * names what answered ("gemini-2.5-flash-lite", "groq/openai/gpt-oss-120b") and `fallback` is the
 * Gemini error that sent it to a backup layer (null when Gemini answered).
 */
export async function invokeWithFallback(messages, { tools = [], force = false, config = {}, maxOutputTokens, sleepFn } = {}) {
  const call = (model) => model.invoke(messages, { ...config, signal: AbortSignal.timeout(AI_TIMEOUT_MS) })
  let firstErr
  try {
    const msg = await withKeyPool('gemini', (key) =>
      withRetry(({ withThinking }) => call(bind(chatModel({ apiKey: key.secret, withThinking, maxOutputTokens }), tools, force)), { sleepFn }),
    )
    return { msg, model: settings.get('GEMINI_MODEL'), provider: 'gemini', fallback: null }
  } catch (err) {
    if (!canFallBack(err)) throw err
    firstErr = err
  }
  const plain = textOnly(messages)
  for (const layer of FALLBACKS) {
    if (!settings.get(layer.switchKey) || !hasKey(layer.provider)) continue
    try {
      const msg = await withKeyPool(layer.provider, (key) =>
        withRetry(() => bind(layer.make({ apiKey: key.secret, maxOutputTokens }), tools, force).invoke(plain, { ...config, signal: AbortSignal.timeout(AI_TIMEOUT_MS) }), { sleepFn }),
      )
      return {
        msg,
        model: `${layer.provider}/${settings.get(layer.modelKey)}`,
        provider: layer.provider,
        fallback: String(firstErr?.message || firstErr).slice(0, 200),
      }
    } catch (err) {
      if (!canFallBack(err)) throw err
    }
  }
  throw firstErr
}

/** True when some chat layer has a key (for the status page). */
export const aiReady = () => hasKey('gemini') || FALLBACKS.some((l) => settings.get(l.switchKey) && hasKey(l.provider))

/** Plain text of an AIMessage. */
export function messageText(msg) {
  if (!msg) return ''
  if (typeof msg.content === 'string') return msg.content
  if (Array.isArray(msg.content)) return msg.content.filter((p) => p?.type === 'text').map((p) => p.text).join('')
  return ''
}
