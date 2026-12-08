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

const MAKE_VERB = String.raw`(make|draw|create|generate|give|send|show|paint|sketch|design|render|produce|bana|banao|bnao)`
const IMAGE_NOUN = String.raw`(image|picture|pic|photo|drawing|illustration|diagram|flow ?chart|poster|logo|wallpaper|artwork|cartoon|meme|infographic|sticker)s?`
const MAKE_IMAGE_RE = new RegExp(String.raw`\b${MAKE_VERB}\b.{0,60}\b${IMAGE_NOUN}\b|\b${IMAGE_NOUN}\b.{0,30}\b${MAKE_VERB}\b`, 'i')
const ABOUT_IMAGE_RE = /\b(describe|explain|summar\w*|analy[sz]\w*|read|caption|translate|what('?s| is| are)|who|identify|ocr)\b/i

/** True when free text clearly asks for a new image ("can you give a diagram image of this"). */
export function looksLikeImageRequest(text) {
  if (!text) return false
  return MAKE_IMAGE_RE.test(text) && !ABOUT_IMAGE_RE.test(text)
}

export const isStale =(tsSec, nowSec, maxAgeSec) => nowSec - tsSec > maxAgeSec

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
