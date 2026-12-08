// Context builder: recent chat rows -> "[HH:mm] Name: text", trimmed from the oldest end.
import { hhmm } from '../util/time.js'
import { userPart } from '../whatsapp/extract.js'

export function formatRow(r, replyPrefix = '') {
  const name = r.is_bot ? 'AWIC' : r.sender_name || (r.from_me ? 'Owner' : userPart(r.sender_jid) || 'Someone')
  let text = r.text || ''
  if (r.is_bot && replyPrefix && text.startsWith(replyPrefix.trim())) text = text.slice(replyPrefix.trim().length)
  if (r.media_type === 'image') text = `[photo]${text ? ' ' + text : ''}`
  return `[${hhmm(r.ts)}] ${name}: ${text}`.replace(/\s+/g, ' ').trim()
}

export function buildContext(rows, maxChars, replyPrefix = '') {
  const lines = rows.map((r) => formatRow(r, replyPrefix))
  let total = lines.reduce((n, l) => n + l.length + 1, 0)
  while (lines.length > 1 && total > maxChars) total -= lines.shift().length + 1
  if (lines.length === 1 && lines[0].length > maxChars) lines[0] = lines[0].slice(-maxChars)
  return lines.join('\n')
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
