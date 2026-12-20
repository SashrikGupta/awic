// Error types shared by every provider call (no imports, so any module can use it).

export class AgentError extends Error {
  /** status: rate_limited | blocked | error | image_capped ; publicText: what the chat may see */
  constructor(status, message, { publicText, cause } = {}) {
    super(message)
    this.status = status
    this.publicText = publicText
    if (cause) this.cause = cause
  }
}

/** Map any provider error to rate_limited | auth | timeout | server | blocked | thinking | other. */
export function classifyError(err) {
  if (err instanceof AgentError) {
    if (err.status === 'rate_limited') return 'rate_limited'
    if (err.status === 'blocked') return 'blocked'
  }
  const msg = String(err?.message || err || '')
  const status = Number(err?.status ?? err?.response?.status ?? /\[(\d{3})[ \]]/.exec(msg)?.[1] ?? /\b(\d{3}) status code/.exec(msg)?.[1] ?? NaN)
  if (status === 429 || status === 402 || /RESOURCE_EXHAUSTED|quota|rate.?limit|daily free allocation|neurons|insufficient credits|credits? (?:exhausted|used up)/i.test(msg)) return 'rate_limited'
  if (status === 401 || status === 403 || /API.?key not valid|API_KEY_INVALID|invalid.{0,10}api.?key|PERMISSION_DENIED|unauthori[sz]ed|authentication/i.test(msg)) return 'auth'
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
