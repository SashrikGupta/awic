// Key pools: any number of API keys per provider, tried in order (see agent/keyPool.js).
// Secrets never leave this module unmasked except to the code that calls the provider.
import { getDb } from '../db.js'
import { nowSec } from '../util/time.js'

export const PROVIDERS = {
  gemini: { label: 'Gemini', help: 'aistudio.google.com → API keys. Free limits are per Google Cloud project, so extra keys only help when they come from different projects.' },
  groq: { label: 'Groq', help: 'console.groq.com → API keys. Used only when the Groq backup switch is on.' },
  openrouter: { label: 'OpenRouter', help: 'openrouter.ai → Keys. The last backup layer, used only when its switch is on.' },
  elevenlabs: { label: 'ElevenLabs', help: 'elevenlabs.io → Developers → API keys. Used for voice notes.' },
  cloudflare: { label: 'Cloudflare', pair: true, help: 'Account ID + a Workers AI token. Free: 10,000 Neurons a day per account.' },
  cloudflare_edit: { label: 'Cloudflare (image editing)', pair: true, help: 'Optional second account(s) for image-to-image. Empty = the Cloudflare keys above.' },
  pollinations: { label: 'Pollinations', help: 'Free key from enter.pollinations.ai' },
}

export const MAX_KEYS_PER_PROVIDER = 20

export const isProvider = (p) => Object.hasOwn(PROVIDERS, p)

export const mask = (v) => (v ? `••••${String(v).slice(-4)}` : '')

/** All keys of a provider (or every provider), in pool order. Rows include the secret. */
export function listKeys(provider) {
  if (provider) return getDb().prepare('SELECT * FROM api_keys WHERE provider = ? ORDER BY position, id').all(provider)
  return getDb().prepare('SELECT * FROM api_keys ORDER BY provider, position, id').all()
}

/** Keys the pool may use: enabled, and for account/token providers, with an account ID. */
export function usableKeys(provider) {
  return listKeys(provider).filter((k) => k.enabled && k.secret && (!PROVIDERS[provider]?.pair || k.account_id))
}

export const hasKey = (provider) => usableKeys(provider).length > 0

export const getKey = (id) => getDb().prepare('SELECT * FROM api_keys WHERE id = ?').get(Number(id))

/** Safe for the page: no secrets. */
export function publicKey(k) {
  return {
    id: k.id,
    provider: k.provider,
    label: k.label,
    masked: mask(k.secret),
    account_id: k.account_id,
    enabled: !!k.enabled,
    position: k.position,
    last_ok_at: k.last_ok_at,
    last_error: k.last_error,
    last_error_at: k.last_error_at,
    fail_count: k.fail_count,
  }
}

export function keysForUi() {
  const rows = listKeys()
  return Object.entries(PROVIDERS).map(([id, p]) => ({
    id,
    ...p,
    pair: !!p.pair,
    keys: rows.filter((k) => k.provider === id).map(publicKey),
  }))
}

const clean = (v, max) => String(v ?? '').trim().slice(0, max)

/** Returns { key } or { error }. */
export function addKey(provider, { secret, label, account_id } = {}) {
  if (!isProvider(provider)) return { error: 'Unknown provider' }
  const s = clean(secret, 500)
  if (!s) return { error: 'Paste the key first' }
  if (/\s/.test(s)) return { error: 'A key has no spaces in it' }
  const acc = clean(account_id, 100)
  if (PROVIDERS[provider].pair && !acc) return { error: 'The account ID is needed too' }
  const existing = listKeys(provider)
  if (existing.length >= MAX_KEYS_PER_PROVIDER) return { error: `At most ${MAX_KEYS_PER_PROVIDER} keys per provider` }
  if (existing.some((k) => k.secret === s && (k.account_id || '') === acc)) return { error: 'That key is already in the list' }
  const position = existing.length ? Math.max(...existing.map((k) => k.position)) + 1 : 0
  const { lastInsertRowid } = getDb()
    .prepare('INSERT INTO api_keys (provider, label, secret, account_id, position, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(provider, clean(label, 60) || `Key ${existing.length + 1}`, s, acc || null, position, nowSec())
  return { key: getKey(lastInsertRowid) }
}

/** Change label / enabled / secret / account. Returns { key } or { error }. */
export function updateKey(id, { label, enabled, secret, account_id } = {}) {
  const k = getKey(id)
  if (!k) return { error: 'Unknown key' }
  const next = { ...k }
  if (label !== undefined) next.label = clean(label, 60) || k.label
  if (enabled !== undefined) next.enabled = enabled ? 1 : 0
  if (secret !== undefined && clean(secret, 500)) {
    if (/\s/.test(clean(secret, 500))) return { error: 'A key has no spaces in it' }
    next.secret = clean(secret, 500)
    next.last_error = null
    next.fail_count = 0
  }
  if (account_id !== undefined) {
    next.account_id = clean(account_id, 100) || null
    if (PROVIDERS[k.provider]?.pair && !next.account_id) return { error: 'The account ID is needed too' }
  }
  getDb()
    .prepare('UPDATE api_keys SET label = ?, enabled = ?, secret = ?, account_id = ?, last_error = ?, fail_count = ? WHERE id = ?')
    .run(next.label, next.enabled, next.secret, next.account_id, next.last_error, next.fail_count, k.id)
  return { key: getKey(k.id) }
}

export function deleteKey(id) {
  return getDb().prepare('DELETE FROM api_keys WHERE id = ?').run(Number(id)).changes > 0
}

/** Move a key one place up (-1) or down (+1) in its provider's list. */
export function moveKey(id, dir) {
  const k = getKey(id)
  if (!k) return false
  const list = listKeys(k.provider)
  const i = list.findIndex((r) => r.id === k.id)
  const j = i + (dir < 0 ? -1 : 1)
  if (j < 0 || j >= list.length) return true
  ;[list[i], list[j]] = [list[j], list[i]]
  const upd = getDb().prepare('UPDATE api_keys SET position = ? WHERE id = ?')
  getDb().transaction(() => list.forEach((r, n) => upd.run(n, r.id)))()
  return true
}

export function markOk(id) {
  getDb().prepare('UPDATE api_keys SET last_ok_at = ?, fail_count = 0 WHERE id = ?').run(nowSec(), id)
}

export function markError(id, message) {
  getDb()
    .prepare('UPDATE api_keys SET last_error = ?, last_error_at = ?, fail_count = fail_count + 1 WHERE id = ?')
    .run(String(message || 'error').slice(0, 300), nowSec(), id)
}
