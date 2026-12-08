// Gemini through LangChain. Only the agent graph imports this file.
import { ChatGoogleGenerativeAI } from '@langchain/google-genai'
import * as settings from '../settings.js'
import { sleep } from '../util/time.js'

export const AI_TIMEOUT_MS = 30_000

export class AgentError extends Error {
  /** status: rate_limited | blocked | error ; publicText: what the chat may see */
  constructor(status, message, { publicText, cause } = {}) {
    super(message)
    this.status = status
    this.publicText = publicText
    if (cause) this.cause = cause
  }
}

/** Lowest thinking setting the model allows (thinking eats the small output budget). */
export function thinkingFor(model) {
  if (/gemini-3/i.test(model)) return { thinkingLevel: 'LOW' }
  if (/gemini-2\.5-flash(?!-lite)/i.test(model)) return { thinkingBudget: 0 }
  return undefined
}

export function chatModel({ withThinking = true } = {}) {
  const apiKey = settings.get('GEMINI_API_KEY')
  if (!apiKey) throw new AgentError('error', 'No Gemini API key set. Add GEMINI_API_KEY on the Settings tab.', { publicText: 'AI is not set up yet.' })
  const model = settings.get('GEMINI_MODEL')
  const opts = {
    model,
    apiKey,
    maxOutputTokens: settings.get('MAX_OUTPUT_TOKENS'),
    temperature: settings.get('TEMPERATURE'),
    maxRetries: 0, // we retry once ourselves; LangChain's default would burn free quota on 429s
  }
  const baseUrl = settings.get('GEMINI_BASE_URL')
  if (baseUrl) opts.baseUrl = baseUrl
  const thinking = withThinking ? thinkingFor(model) : undefined
  if (thinking) opts.thinkingConfig = thinking
  return new ChatGoogleGenerativeAI(opts)
}

/** Map any provider error to rate_limited | timeout | server | blocked | thinking | other. */
export function classifyError(err) {
  const msg = String(err?.message || err || '')
  const status = Number(err?.status ?? err?.response?.status ?? /\[(\d{3})[ \]]/.exec(msg)?.[1] ?? NaN)
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate.?limit|daily free allocation|neurons/i.test(msg)) return 'rate_limited'
  if (err?.name === 'AbortError' || err?.name === 'TimeoutError' || /aborted|timed? ?out|timeout/i.test(msg)) return 'timeout'
  if (status >= 500 && status < 600) return 'server'
  if (/thinking/i.test(msg) && status === 400) return 'thinking'
  if (/SAFETY|blocked|PROHIBITED_CONTENT|RECITATION|BLOCKLIST|SPII/i.test(msg)) return 'blocked'
  return 'other'
}

/** Turn a classified error into an AgentError with the chat-facing text. */
export function toAgentError(err) {
  if (err instanceof AgentError) return err
  const kind = classifyError(err)
  if (kind === 'rate_limited') return new AgentError('rate_limited', err.message, { publicText: "I've hit the free limit, try again later.", cause: err })
  if (kind === 'blocked') return new AgentError('blocked', err.message, { publicText: "Can't help with that one.", cause: err })
  return new AgentError('error', err?.message || String(err), { publicText: 'Something went wrong, try again.', cause: err })
}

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

/** Plain text of an AIMessage. */
export function messageText(msg) {
  if (!msg) return ''
  if (typeof msg.content === 'string') return msg.content
  if (Array.isArray(msg.content)) return msg.content.filter((p) => p?.type === 'text').map((p) => p.text).join('')
  return ''
}
