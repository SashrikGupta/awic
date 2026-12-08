// Cooldown, one-at-a-time queue and "say it once" notices. Caps are counted from
// ai_calls in runAgent so they survive restarts.

export class Gate {
  constructor({ now = () => Date.now(), maxWaiting = 10 } = {}) {
    this.now = now
    this.maxWaiting = maxWaiting
    this.lastByUser = new Map()
    this.active = false
    this.waiters = []
    this.notices = new Set()
  }

  /** One request per user per `sec`. Records the request when allowed. */
  cooldownOk(userJid, sec) {
    if (!sec || !userJid) return true
    const t = this.now()
    const last = this.lastByUser.get(userJid)
    if (last !== undefined && t - last < sec * 1000) return false
    this.lastByUser.set(userJid, t)
    if (this.lastByUser.size > 5000) this.lastByUser.clear()
    return true
  }

  /** Waits for the single AI slot. Returns false (busy) when the queue is full. */
  async acquire() {
    if (!this.active) {
      this.active = true
      return true
    }
    if (this.waiters.length >= this.maxWaiting) return false
    await new Promise((resolve) => this.waiters.push(resolve))
    return true // slot handed over by release()
  }

  release() {
    const next = this.waiters.shift()
    if (next) next()
    else this.active = false
  }

  /** True the first time a key is seen in its window (e.g. `${chatId}:${day}`). */
  once(key) {
    if (this.notices.has(key)) return false
    if (this.notices.size > 2000) this.notices.clear()
    this.notices.add(key)
    return true
  }
}

export const gate = new Gate()
