// "Test" button for one key: the cheapest call each provider offers (lists models / key info,
// never a generation), and the result is saved on the key like a real call.
import * as settings from '../settings.js'
import { getKey, markOk, markError, updateKey } from '../repos/keys.js'

const TEST_TIMEOUT_MS = 15_000

function request(provider, key) {
  const trim = (u) => String(u || '').replace(/\/+$/, '')
  switch (provider) {
    case 'gemini':
      return [`${trim(settings.get('GEMINI_BASE_URL') || 'https://generativelanguage.googleapis.com')}/v1beta/models?pageSize=1`, { 'x-goog-api-key': key.secret }]
    case 'groq':
      return [`${trim(settings.get('GROQ_BASE_URL') || 'https://api.groq.com')}/openai/v1/models`, { Authorization: `Bearer ${key.secret}` }]
    case 'openrouter':
      return [`${trim(settings.get('OPENROUTER_BASE_URL'))}/key`, { Authorization: `Bearer ${key.secret}` }]
    case 'elevenlabs':
      return [`${trim(settings.get('ELEVENLABS_BASE_URL'))}/v1/models`, { 'xi-api-key': key.secret }]
    case 'cloudflare':
    case 'cloudflare_edit':
      return [`${trim(settings.get('CLOUDFLARE_BASE_URL'))}/accounts/${encodeURIComponent(key.account_id || '')}/ai/models/search?per_page=1`, { Authorization: `Bearer ${key.secret}` }]
    default:
      return null
  }
}

/**
 * ElevenLabs is the one exception to "never a generation": an account can be blocked from speaking
 * ("unusual activity", quota used up) while its key still reads models, so the test speaks two
 * characters (about 2 of the monthly credits) and reports this month's usage.
 */
async function testElevenLabs(key) {
  const base = String(settings.get('ELEVENLABS_BASE_URL')).replace(/\/+$/, '')
  const voice = String(settings.get('ELEVENLABS_VOICE_ID') || '').trim() || 'JBFqnCBsd6RMkjVDRZzb'
  const headers = { 'xi-api-key': key.secret, 'content-type': 'application/json' }
  try {
    // whose account this is (works even when the account may not speak), saved on the key for the list
    const user = await fetch(`${base}/v1/user`, { headers, signal: AbortSignal.timeout(TEST_TIMEOUT_MS) })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null)
    const who = String(user?.email || user?.first_name || '').trim()
    if (who) updateKey(key.id, { account_id: who })
    const sub = user?.subscription
    const res = await fetch(`${base}/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_22050_32`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'Hi', model_id: 'eleven_flash_v2_5' }), signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    })
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      const d = body?.detail
      const msg = (typeof d === 'string' ? d : d?.message || d?.status) || body?.message || res.statusText
      const message = `${res.status}: ${String(msg).slice(0, 200)}`
      markError(key.id, message)
      return { ok: false, message: who ? `${who}: ${message}` : message }
    }
    await res.arrayBuffer()
    markOk(key.id)
    const usage = sub?.character_limit ? ` (${sub.character_count ?? 0} of ${sub.character_limit} characters used this month)` : ''
    return { ok: true, message: `Speaks${who ? ` · ${who}` : ''}${usage}` }
  } catch (err) {
    markError(key.id, err.message)
    return { ok: false, message: err.message }
  }
}

/** Returns { ok: true|false|null, message }. null = this provider has no free test call. */
export async function testKey(id) {
  const key = getKey(id)
  if (!key) return { ok: false, message: 'Unknown key' }
  if (key.provider === 'elevenlabs') return testElevenLabs(key)
  const req = request(key.provider, key)
  if (!req) return { ok: null, message: 'No free test call for this provider; it will be checked on first use.' }
  try {
    const res = await fetch(req[0], { headers: req[1], signal: AbortSignal.timeout(TEST_TIMEOUT_MS) })
    const body = await res.json().catch(() => ({}))
    if (res.ok) {
      markOk(key.id)
      const extra = key.provider === 'openrouter' && body?.data
        ? ` (credits used ${body.data.usage ?? '?'}${body.data.limit != null ? ` of ${body.data.limit}` : ''}${body.data.is_free_tier ? ', free tier' : ''})`
        : ''
      return { ok: true, message: `Works${extra}` }
    }
    const msg = body?.error?.message || body?.detail?.message || body?.errors?.[0]?.message || body?.message || (typeof body?.error === 'string' ? body.error : '') || res.statusText
    const message = `${res.status}: ${String(msg).slice(0, 200)}`
    markError(key.id, message)
    return { ok: false, message }
  } catch (err) {
    markError(key.id, err.message)
    return { ok: false, message: err.message }
  }
}
