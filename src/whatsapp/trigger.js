// Pure trigger / owner / staleness logic (unit-tested).
import { userPart } from './extract.js'

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Find a trigger word anywhere in `text` (case-insensitive, must stand alone as a word).
 * Longest words win, so "@awic bot" beats "@awic". Returns { word, prompt } or null,
 * where prompt is the text with the trigger removed.
 */
export function findTrigger(text, words) {
  if (!text) return null
  const sorted = [...words].filter(Boolean).sort((a, b) => b.length - a.length)
  for (const word of sorted) {
    const re = new RegExp(`(^|\\s)${escapeRe(word)}(?=$|[\\s,.:;!?])[,.:;!?]?`, 'i')
    const m = re.exec(text)
    if (m) {
      const prompt = (text.slice(0, m.index) + m[1] + text.slice(m.index + m[0].length)).replace(/\s+/g, ' ').trim()
      return { word, prompt }
    }
  }
  return null
}

/** Leading image word ("imagine a cat" -> "a cat"), or null. */
export function findImageRequest(prompt, words) {
  if (!prompt) return null
  for (const word of [...words].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`^${escapeRe(word)}(?=$|[\\s,.:;!?])[\\s,.:;!?]*`, 'i')
    const m = re.exec(prompt)
    if (m) return prompt.slice(m[0].length).trim()
  }
  return null
}

// "Clear request for a NEW image": a making verb, an optional me/us, an optional article,
// at most two more words, then an image noun ("make an image of …", "give the flow diagram
// image …", "create a logo …"); or Hindi "photo banao". send/show/get are left out on purpose
// ("send me the photo from yesterday" is not a request to generate one). Anything else is up
// to Gemini, which can still call the tool on its own.
const MAKE = String.raw`(?:make|draw|create|generate|give|paint|sketch|design|render|produce|imagine)`
const NOUN = String.raw`(?:image|picture|pic|photo|drawing|illustration|diagram|flow ?chart|poster|logo|wallpaper|artwork|cartoon|meme|infographic|sticker)s?`
const MAKE_IMAGE_RE = new RegExp(
  String.raw`\b${MAKE}\s+(?:(?:me|us)\s+)?(?:(?:a|an|the|one|ek|some|my|this|that)\s+)?(?:[\w'-]+\s+){0,2}${NOUN}\b` +
    String.raw`|\b${NOUN}\s+(?:[\w'-]+\s+)?(?:bana|banao|bnao|bana\s+do|banado)\b`,
  'i',
)
const ABOUT_IMAGE_RE = /\b(describe|explain|summar\w*|analy[sz]\w*|read|caption|translate|what('?s| is| are)|who|identify|ocr|sense|tips?|edit|crop|resize|compress|sent|forward(ed)?|smaller|bigger|larger|brighter|darker|clearer|sharper)\b/i

/** True when free text clearly asks for a new image ("can you give the flow diagram image of this"). */
export function looksLikeImageRequest(text) {
  if (!text) return false
  return MAKE_IMAGE_RE.test(text) && !ABOUT_IMAGE_RE.test(text)
}

export const isStale =(tsSec, nowSec, maxAgeSec) => nowSec - tsSec > maxAgeSec

/**
 * Owner control messages: "@server_room spin down agent", "@server_room spin up agent",
 * "@server_room status". Returns { command: 'down' | 'up' | 'status' | 'help' } or null
 * when the message does not start with @server_room.
 */
export function parseServerRoom(text) {
  const m = /^\s*@server[_ ]?room\b[\s,:;.!-]*(.*)$/is.exec(String(text || ''))
  if (!m) return null
  const rest = m[1].toLowerCase()
  if (/\b(spin\s*down|shut\s*down|down|stop|pause|off|sleep|disable)\b/.test(rest)) return { command: 'down' }
  if (/\b(spin\s*up|up|start|resume|on|wake|enable)\b/.test(rest)) return { command: 'up' }
  if (/\b(status|state|check)\b/.test(rest)) return { command: 'status' }
  return { command: 'help' }
}

/**
 * Owner check for both phases:
 *  - shared number: our own (fromMe) messages that the bot did not send
 *  - dedicated number: sender phone JID or LID listed in OWNER_JIDS
 */
export function isOwner({ fromMe, id, senderJid, senderAlt }, sentIds, ownerJids) {
  if (fromMe && !sentIds.has(id)) return true
  const owners = new Set(ownerJids.map(userPart).filter(Boolean))
  return [senderJid, senderAlt].some((j) => j && owners.has(userPart(j)))
}

/** True when any mentioned JID is one of the bot's own IDs (phone JID or LID). */
export function mentionsBot(mentioned, selfIds) {
  const mine = new Set(selfIds.filter(Boolean).map(userPart))
  return mentioned.some((j) => mine.has(userPart(j)))
}

/** Remove raw "@12345" mention tokens of the bot from text. */
export function stripMentions(text, selfIds) {
  let out = text
  for (const id of selfIds.filter(Boolean)) out = out.replaceAll(`@${userPart(id)}`, '')
  return out.replace(/\s+/g, ' ').trim()
}
