// Voice notes with ElevenLabs. The reply text is cleaned for speech (no prefix, emojis, links or
// markdown; only known emotion tags, and none on eleven_multilingual_v2), capped in length and by a
// daily character budget, then spoken as Ogg/Opus, which WhatsApp plays as a voice note.
// Duration and waveform are worked out here: Baileys' own helpers need extra packages.
import * as settings from '../settings.js'
import { AgentError } from './errors.js'
import { withKeyPool } from './keyPool.js'
import { voiceCharsToday } from '../repos/aiCalls.js'
import { hasKey, usableKeys } from '../repos/keys.js'

const VOICE_TIMEOUT_MS = 60_000
const MAX_AUDIO_BYTES = 5 * 1024 * 1024

/** Audio tags the agent may use (eleven_v3 / eleven_v4). Anything else in [brackets] is removed. */
export const VOICE_TAGS = [
  'excited', 'happy', 'laughs', 'chuckles', 'giggles', 'whispers', 'sighs', 'curious', 'sarcastic',
  'surprised', 'sad', 'thoughtful', 'playfully', 'mischievously', 'short pause', 'long pause',
]

export const supportsTags = (model) => /eleven_v[3-9]/.test(String(model))

/** Text ready to speak, or '' when nothing is left. */
export function speechText(text, { model = settings.get('ELEVENLABS_MODEL'), maxChars = settings.get('VOICE_MAX_CHARS') } = {}) {
  const prefix = settings.get('REPLY_PREFIX').trim()
  let t = String(text || '')
  if (prefix && t.startsWith(prefix)) t = t.slice(prefix.length)
  t = t
    .replace(/https?:\/\/\S+/g, 'link')
    .replace(/[*_~`#>|]/g, '')
    .replace(/\p{Extended_Pictographic}(️|‍\p{Extended_Pictographic})*/gu, '')
    .replace(/\[([^\]]{1,30})\]/g, (all, tag) => {
      const t2 = tag.trim().toLowerCase()
      return supportsTags(model) && VOICE_TAGS.includes(t2) ? `[${t2}]` : ''
    })
    .replace(/\s+/g, ' ')
    .trim()
  if (t.length > maxChars) {
    const cut = t.slice(0, maxChars)
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf('। '))
    t = (end > maxChars * 0.3 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '')).trim()
  }
  return /[\p{L}\p{N}]/u.test(t.replace(/\[[^\]]*\]/g, '')) ? t : ''
}

export const isOgg = (buf) => buf?.length > 32 && buf.toString('ascii', 0, 4) === 'OggS'

/** Length of an Ogg/Opus file in seconds, from the last page's granule position (48 kHz). */
export function oggSeconds(buf) {
  if (!isOgg(buf)) return 0
  const at = buf.lastIndexOf(Buffer.from('OggS'))
  if (at < 0 || at + 14 > buf.length) return 0
  const granule = Number(buf.readBigUInt64LE(at + 6))
  const preSkip = buf.length > 38 && buf.toString('ascii', 28, 36) === 'OpusHead' ? buf.readUInt16LE(38) : 0
  return Math.max(1, Math.round((granule - preSkip) / 48000))
}

/** 64 bars (0-100) for the voice-note bubble, from how much data each slice of the file holds. */
export function waveformOf(buf, bars = 64) {
  const out = new Uint8Array(bars)
  if (!buf?.length) return out
  const size = Math.max(1, Math.floor(buf.length / bars))
  const levels = []
  for (let i = 0; i < bars; i++) {
    let sum = 0
    const end = Math.min(buf.length, (i + 1) * size)
    for (let j = i * size; j < end; j += 7) sum += Math.abs(buf[j] - 128)
    levels.push(sum / Math.max(1, (end - i * size) / 7))
  }
  const max = Math.max(...levels, 1)
  levels.forEach((l, i) => (out[i] = Math.round(20 + (l / max) * 80)))
  return out
}

function httpError(status, body) {
  const detail = body?.detail
  const msg = (typeof detail === 'string' ? detail : detail?.message || detail?.status) || body?.message || 'error'
  const err = new Error(`ElevenLabs ${status}: ${String(msg).slice(0, 300)}`)
  err.status = status
  return err
}

/** Why voice can't run now ('off' | 'no_key' | 'no_voice' | 'capped'), or null when it can. */
export function voiceBlocker() {
  if (!settings.get('VOICE_REPLIES_ON')) return 'off'
  if (!hasKey('elevenlabs')) return 'no_key'
  if (!settings.get('ELEVENLABS_VOICE_ID').trim()) return 'no_voice'
  if (voiceCharsToday() >= settings.get('VOICE_DAILY_CHAR_CAP')) return 'capped'
  return null
}

export const voiceReady = () => voiceBlocker() === null

/**
 * Speak `text`. Returns { buffer, ptt, mimetype, seconds, waveform, chars, model, text }.
 * ptt is false when the answer is not Ogg (then it goes out as a plain audio file).
 */
export async function tts(text, { voiceId, model, skipCap = false } = {}) {
  const m = model || settings.get('ELEVENLABS_MODEL')
  const spoken = speechText(text, { model: m })
  if (!spoken) throw new AgentError('error', 'Nothing to say in a voice note', { publicText: "Couldn't turn that into a voice note." })
  const cap = settings.get('VOICE_DAILY_CHAR_CAP')
  if (!skipCap && voiceCharsToday() + spoken.length > cap) {
    throw new AgentError('voice_capped', `Daily voice budget reached (${cap} characters)`, { publicText: 'Voice notes are used up for today, here it is in text.' })
  }
  const voice = String(voiceId || settings.get('ELEVENLABS_VOICE_ID')).trim()
  if (!voice) throw new AgentError('error', 'No ElevenLabs voice picked', { publicText: 'Voice notes are not set up yet.' })
  const base = settings.get('ELEVENLABS_BASE_URL').replace(/\/+$/, '')
  const buffer = await withKeyPool('elevenlabs', async (key) => {
    const res = await fetch(`${base}/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=opus_48000_64`, {
      method: 'POST',
      headers: { 'xi-api-key': key.secret, 'content-type': 'application/json', accept: 'audio/ogg, audio/*' },
      body: JSON.stringify({ text: spoken, model_id: m }),
      signal: AbortSignal.timeout(VOICE_TIMEOUT_MS),
    })
    if (!res.ok) throw httpError(res.status, await res.json().catch(() => ({})))
    const declared = Number(res.headers.get('content-length') || 0)
    if (declared > MAX_AUDIO_BYTES) throw httpError(res.status, 'audio too large')
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_AUDIO_BYTES) throw httpError(res.status, 'audio too large')
    return buf
  }, { publicText: 'Voice notes are not set up yet.' })
  const ogg = isOgg(buffer)
  return {
    buffer,
    ptt: ogg,
    mimetype: ogg ? 'audio/ogg; codecs=opus' : 'audio/mpeg',
    seconds: ogg ? oggSeconds(buffer) : Math.max(1, Math.round(spoken.length / 14)),
    waveform: waveformOf(buffer),
    chars: spoken.length,
    model: `elevenlabs/${m}`,
    text: spoken,
  }
}

/** The account's voices for the website picker: [{ voice_id, name, labels, preview_url }]. */
/**
 * Voices to pick from. Only ElevenLabs' default ("premade") voices are listed: they exist in every account,
 * so they work with every key in the pool, and free plans can use them through the API (library and
 * "professional" voices need a paid plan). Keys without the Voices → Read permission are skipped
 * without marking them as failing: they can still speak.
 */
export async function listVoices() {
  const base = settings.get('ELEVENLABS_BASE_URL').replace(/\/+$/, '')
  const keys = usableKeys('elevenlabs')
  if (!keys.length) throw new AgentError('auth', 'No ElevenLabs key', { publicText: 'Add an ElevenLabs key first.' })
  let last = null
  for (const key of keys) {
    const res = await fetch(`${base}/v1/voices`, { headers: { 'xi-api-key': key.secret }, signal: AbortSignal.timeout(20_000) }).catch((e) => e)
    if (res instanceof Error) { last = res; continue }
    const body = await res.json().catch(() => ({}))
    if (!res.ok) { last = httpError(res.status, body); continue }
    return (body.voices || [])
      .filter((v) => v.category === 'premade')
      .map((v) => ({ voice_id: v.voice_id, name: v.name, labels: v.labels || {}, preview_url: v.preview_url || null, category: v.category }))
  }
  const perm = /voices_read|permission/i.test(String(last?.message))
  throw new AgentError('auth', String(last?.message || 'error'), {
    publicText: perm ? 'None of your ElevenLabs keys may list voices. Turn on Voices → Read for one key on elevenlabs.io, or paste a voice ID.' : "Couldn't load the voices.",
  })
}
