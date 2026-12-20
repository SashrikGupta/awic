// A voice note sent to the bot (in reply to it) already triggers a voice answer. People often also send
// "@chaatbot" right after, about the same voice note. That second message is:
//   - only the tag (no words): dropped quietly, the voice note is already being answered;
//   - the tag with words: answered in text after the voice reply, without the cooldown and without
//     hearing the voice note again.
import { nowSec } from '../util/time.js'

export const VOICE_FOLLOWUP_SEC = 90

export function createVoiceFollowups({ now = nowSec, windowSec = VOICE_FOLLOWUP_SEC } = {}) {
  const recent = new Map() // `${chatId}|${user}` -> { at, id } of their last voice-note trigger

  return {
    /** A voice-note trigger from this person (id = the voice note being answered). */
    noteVoice(key, id) {
      if (recent.size > 500) for (const [k, v] of recent) if (now() - v.at > windowSec) recent.delete(k)
      recent.set(key, { at: now(), id: id || null })
    },

    /**
     * For a later trigger from the same person: 'dismiss', 'followup', or null (handle as usual).
     * Only text triggers about the same voice note (quoting it, or quoting nothing) count.
     */
    classify(key, { isVoice = false, quotedVoiceId = null, prompt = '' } = {}) {
      const r = recent.get(key)
      if (!r || isVoice || now() - r.at > windowSec) return null
      if (quotedVoiceId && r.id && quotedVoiceId !== r.id) return null // a different voice note: a new request
      if (!/[\p{L}\p{N}]/u.test(String(prompt || ''))) return 'dismiss'
      recent.delete(key) // one text follow-up per voice note
      return 'followup'
    },
  }
}

export const voiceFollowups = createVoiceFollowups()
