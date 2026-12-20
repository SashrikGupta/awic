// Try a provider's keys in turn. Starts on the key that worked last, moves on when a key is
// out of quota, rejected or its service is failing, and stops after one full round.
// Errors every key would hit the same way (safety blocks, bad requests) are thrown at once.
import { log } from '../log.js'
import { PROVIDERS, usableKeys, markOk, markError } from '../repos/keys.js'
import { AgentError, classifyError } from './errors.js'

const logger = log.child({ mod: 'keys' })

/** Error kinds that mean "this key (or its project) can't serve right now": try the next one. */
export const ROTATE_ON = new Set(['rate_limited', 'auth', 'timeout', 'server'])

export class NoKeyError extends AgentError {
  constructor(provider, publicText = 'AI is not set up yet.') {
    const name = PROVIDERS[provider]?.label || provider
    super('error', `No ${name} key set. Add one in Settings → API keys.`, { publicText })
    this.noKey = true
    this.provider = provider
  }
}

/** The key list in the order this call will try it: the last key that worked first, then round the circle. */
export function rotationOrder(keys) {
  if (!keys.length) return []
  let start = 0
  keys.forEach((k, i) => {
    if ((k.last_ok_at || 0) > (keys[start].last_ok_at || 0)) start = i
  })
  return [...keys.slice(start), ...keys.slice(0, start)]
}

/**
 * Runs fn(key) with each usable key of `provider` until one succeeds. `key` is the api_keys row
 * ({ id, secret, account_id, label }). Throws NoKeyError when the pool is empty, otherwise the
 * last error once every key has failed (err.keysTried says how many).
 */
export async function withKeyPool(provider, fn, { classify = classifyError, publicText } = {}) {
  const order = rotationOrder(usableKeys(provider))
  if (!order.length) throw new NoKeyError(provider, publicText)
  let lastErr
  for (const [i, key] of order.entries()) {
    try {
      const out = await fn(key)
      markOk(key.id)
      if (i > 0) logger.info({ provider, key: key.label, tried: i + 1 }, 'key pool: switched to another key')
      return out
    } catch (err) {
      const kind = classify(err)
      if (!ROTATE_ON.has(kind)) throw err
      markError(key.id, `${kind}: ${err?.message || err}`)
      logger.warn({ provider, key: key.label, kind, err: String(err?.message || err).slice(0, 200) }, 'key failed, trying the next one')
      lastErr = err
    }
  }
  if (lastErr && typeof lastErr === 'object') lastErr.keysTried = order.length
  throw lastErr
}
