// Self-learning memory: a rolling summary of everything older than the recent-messages window.
// When MEMORY_SUMMARY_ON is on and more than SUMMARY_TRIGGER_CHARS of chat has slid out of the
// context since the last summary, one background job folds it into the summary (Gemini, with the
// backup layers). It waits for the same one-at-a-time AI slot as replies and counts toward the
// caps as kind 'summary'. Only text reaches it: media are placeholders in history.
import * as settings from '../settings.js'
import { log } from '../log.js'
import { getChat } from '../repos/chats.js'
import { recentMessages } from '../repos/messages.js'
import { getSummary, setSummary, overflowChars, overflowRows } from '../repos/summaries.js'
import { logCall, countUsedToday } from '../repos/aiCalls.js'
import { SystemMessage, HumanMessage } from '@langchain/core/messages'
import { contextWindow, formatRow } from './prompt.js'
import { invokeWithFallback, messageText, toAgentError } from './llm.js'
import { gate } from './gating.js'

const logger = log.child({ mod: 'summary' })

export const MAX_INPUT_CHARS = 24_000 // newest part of the overflow a single job reads

/** The recent window the replies see, and where it starts. */
export function historyWindow(chatId, excludeId = null) {
  const rows = recentMessages(chatId, settings.get('HISTORY_MESSAGES'), excludeId)
  const { text, firstTs } = contextWindow(rows, settings.get('MAX_CONTEXT_CHARS'), settings.get('REPLY_PREFIX'))
  // nothing in the window yet: everything up to now could be summarized
  return { rows, text, startTs: firstTs ?? Math.floor(Date.now() / 1000) + 1 }
}

/** True when the switch is on and enough chat has left the context since the last summary. */
export function summaryDue(chatId, startTs) {
  if (!chatId || !settings.get('MEMORY_SUMMARY_ON')) return false
  const covered = getSummary(chatId)?.covered_until_ts || 0
  return overflowChars(chatId, covered, startTs) >= settings.get('SUMMARY_TRIGGER_CHARS')
}

const SYSTEM = (maxTokens) => `You keep the long-term memory of a WhatsApp chat for AWIC, the assistant bot in it.
Update the running summary with the new messages. Keep what will help AWIC answer well later:
- who is who: names, nicknames, roles, relationships, preferences, what each person cares about
- ongoing topics, plans and events (with dates), decisions, promises, open questions
- running jokes, catchphrases and the chat's tone
- what people asked AWIC and how it went
Drop greetings, small talk and anything already outdated. Merge, don't repeat. Never invent.
Write short bullet points in English under a few headings; keep Hinglish words where they carry meaning.
At most about ${Math.round(maxTokens * 0.7)} words. Output only the summary.`

/**
 * Fold the overflow into the summary. `fresh` ignores the old summary (website "Regenerate").
 * Returns { summary, coveredUntil, model, usage } or null when there was nothing to do.
 */
export async function summarizeChat(chatId, { fresh = false, excludeId = null, config = {} } = {}) {
  const { startTs } = historyWindow(chatId, excludeId)
  const old = fresh ? null : getSummary(chatId)
  const covered = old?.covered_until_ts || 0
  let rows = overflowRows(chatId, covered, startTs)
  if (!rows.length) return null
  const prefix = settings.get('REPLY_PREFIX')
  let lines = rows.map((r) => formatRow(r, prefix))
  // a long backlog: keep the newest part; older lines are dropped from the summary for good
  let total = lines.reduce((n, l) => n + l.length + 1, 0)
  let skipped = 0
  while (lines.length > 1 && total > MAX_INPUT_CHARS) {
    total -= lines.shift().length + 1
    skipped++
  }
  rows = rows.slice(skipped)
  const maxTokens = settings.get('SUMMARY_MAX_TOKENS')
  const human = [
    old?.summary ? `Current summary:\n${old.summary}` : 'Current summary: (none yet)',
    `New messages (oldest first${skipped ? `; ${skipped} older ones were too many to include` : ''}):\n${lines.join('\n')}`,
  ].join('\n\n')
  const out = await invokeWithFallback([new SystemMessage(SYSTEM(maxTokens)), new HumanMessage(human)], {
    maxOutputTokens: Math.min(2048, maxTokens + 200),
    config,
  })
  const summary = messageText(out.msg).trim()
  if (!summary) throw new Error('empty summary')
  const coveredUntil = rows[rows.length - 1].ts
  setSummary(chatId, summary.slice(0, maxTokens * 5), coveredUntil)
  return {
    summary,
    coveredUntil,
    model: out.model,
    fallback: out.fallback,
    usage: { input: out.msg.usage_metadata?.input_tokens ?? null, output: out.msg.usage_metadata?.output_tokens ?? null },
  }
}

const pending = new Set()

/**
 * Run a summary job in the background after a reply: one per chat at a time, through the AI
 * slot, within the caps. Never throws. Returns the job's promise (tests await it).
 */
export function queueSummary(chatId, { source = 'whatsapp', excludeId = null } = {}) {
  if (!chatId || pending.has(chatId)) return Promise.resolve(null)
  pending.add(chatId)
  const job = (async () => {
    if (!(await gate.acquire())) return null // busy: it is still due, the next reply tries again
    try {
      const chat = getChat(chatId)
      if (!chat || countUsedToday() >= settings.get('GLOBAL_DAILY_CAP') || countUsedToday(chatId) >= chat.daily_cap) return null
      if (!summaryDue(chatId, historyWindow(chatId, excludeId).startTs)) return null
      try {
        const r = await summarizeChat(chatId, { excludeId })
        if (!r) return null
        logCall({ chatId, source, kind: 'summary', model: r.model, status: 'ok', inputTokens: r.usage.input, outputTokens: r.usage.output, detail: r.fallback ? `fallback: ${r.fallback}` : null })
        logger.info({ chatId, chars: r.summary.length, model: r.model }, 'chat summary updated')
        return r
      } catch (err) {
        const e = toAgentError(err)
        logCall({ chatId, source, kind: 'summary', model: settings.get('GEMINI_MODEL'), status: e.status, error: e.message })
        logger.warn({ chatId, err: e.message.slice(0, 200) }, 'chat summary failed')
        return null
      }
    } finally {
      gate.release()
    }
  })().finally(() => pending.delete(chatId))
  return job
}
