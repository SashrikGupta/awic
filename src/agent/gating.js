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
    this.waitingUsers = new Set() // people whose message is waiting out the last seconds of a cooldown
  }

  /** One request per user per `sec`. Returns 0 and records the request when allowed, else whole seconds left. */
  cooldownLeft(userJid, sec) {
    if (!sec || !userJid) return 0
    const t = this.now()
    const last = this.lastByUser.get(userJid)
    if (last !== undefined && t - last < sec * 1000) return Math.ceil((sec * 1000 - (t - last)) / 1000)
    this.lastByUser.set(userJid, t)
    if (this.lastByUser.size > 5000) this.lastByUser.clear()
    return 0
  }

  cooldownOk(userJid, sec) {
    return this.cooldownLeft(userJid, sec) === 0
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

  /** Counts uses of `key` (e.g. `${chatId}:${day}`); true while still at or under `max`. */
  budget(key, max) {
    this.counts ||= new Map()
    const n = (this.counts.get(key) || 0) + 1
    if (this.counts.size > 2000) this.counts.clear()
    this.counts.set(key, n)
    return n <= max
  }

  /** Memory pressure: drop only cooldown entries that have already expired. */
  pruneExpired(sec) {
    const t = this.now()
    for (const [user, last] of this.lastByUser) if (t - last >= sec * 1000) this.lastByUser.delete(user)
  }
}

export const gate = new Gate()
