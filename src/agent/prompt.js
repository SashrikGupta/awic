// Context builder: recent chat rows -> "[HH:mm] Name: text", trimmed from the oldest end.
import { hhmm } from '../util/time.js'
import { userPart } from '../whatsapp/extract.js'

export function formatRow(r, replyPrefix = '') {
  const name = r.is_bot ? 'AWIC' : r.sender_name || (r.from_me ? 'Owner' : userPart(r.sender_jid) || 'Someone')
  let text = r.text || ''
  if (r.is_bot && replyPrefix && text.startsWith(replyPrefix.trim())) text = text.slice(replyPrefix.trim().length)
  // media is seen once, when it is part of a trigger; afterwards only a placeholder stays in history
  if (r.media_type === 'image') text = `[photo]${text ? ' ' + text : ''}`
  return `[${hhmm(r.ts)}] ${name}: ${text}`.replace(/\s+/g, ' ').trim()
}

/**
 * The recent rows as text, trimmed from the oldest end to fit maxChars. Returns
 * { text, firstTs }: firstTs is the time of the oldest row kept (everything before it is
 * outside the context, which is what the rolling summary covers).
 */
export function contextWindow(rows, maxChars, replyPrefix = '') {
  const lines = rows.map((r) => formatRow(r, replyPrefix))
  let first = 0
  let total = lines.reduce((n, l) => n + l.length + 1, 0)
  while (lines.length - first > 1 && total > maxChars) total -= lines[first++].length + 1
  const kept = lines.slice(first)
  if (kept.length === 1 && kept[0].length > maxChars) kept[0] = kept[0].slice(-maxChars)
  return { text: kept.join('\n'), firstTs: rows[first]?.ts ?? null }
}

export function buildContext(rows, maxChars, replyPrefix = '') {
  return contextWindow(rows, maxChars, replyPrefix).text
}

export function buildUserText({ history, prompt, senderName, quotedText, imageNote, source }) {
  const parts = []
  if (history) parts.push(`Recent chat messages (oldest first):\n${history}`)
  if (quotedText) parts.push(`The message being replied to: "${quotedText.slice(0, 1500)}"`)
  if (imageNote) parts.push(`Note: ${imageNote}`)
  const who = source === 'cron' ? 'Scheduled task' : senderName || 'User'
  parts.push(`${who}: ${prompt || '(no question, they just called you: respond to the latest messages)'}`)
  return parts.join('\n\n')
}
