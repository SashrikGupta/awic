// Express app in the same process as the bot. Everything under /api needs the session.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { config } from '../config.js'
import { log } from '../log.js'
import * as settings from '../settings.js'
import { login, logout, loginLimiter, requireAuth, requireJson } from './auth.js'
import { wa, relink, reconnect } from '../whatsapp/socket.js'
import { syncGroups, joinByInvite, upsertSelfChats } from '../whatsapp/groups.js'
import { sendText } from '../whatsapp/send.js'
import { listChats, getChat, updateChat, isAgentDown, setAgentDown, agentDownSince } from '../repos/chats.js'
import { listRefs, refCounts, getRef, createRef, updateRef, deleteRef, refreshTiles, tilesOf, MAX_REFS, MAX_REF_DESCRIPTION } from '../repos/library.js'
import { listNotes, noteCounts, addNote, deleteNote, memoryTokens, MEMORY_TOKEN_CAP } from '../repos/memory.js'
import { absMedia } from '../media/photos.js'
import { purgeChat, countByChat, recentMessages } from '../repos/messages.js'
import { todayByStatus, todayByKind, countOkToday, countUsedToday, voiceCharsToday, usage as usageStats, recentCalls } from '../repos/aiCalls.js'
import { listSchedules, getSchedule, createSchedule, updateSchedule, deleteSchedule } from '../repos/schedules.js'
import { validateCron, refreshSchedule, runSchedule, nextRuns, minIntervalMin } from '../cron/scheduler.js'
import { runAgent } from '../agent/runAgent.js'
import { aiReady } from '../agent/llm.js'
import { keysForUi, addKey, updateKey, deleteKey, moveKey, publicKey, getKey, isProvider, hasKey, PROVIDERS } from '../repos/keys.js'
import { testKey } from '../agent/keyTest.js'
import { getSummary, editSummary, clearSummary, listSummaries, MAX_SUMMARY_CHARS } from '../repos/summaries.js'
import { summarizeChat } from '../agent/summarize.js'
import { tts, listVoices, voiceBlocker } from '../agent/voice.js'
import { listChatStickers, listStarter, deleteSticker, getSticker, stickerCounts, contextsOf } from '../repos/stickers.js'
import { makeStarterPack, STARTER_PACK } from '../agent/stickers.js'
import { gate } from '../agent/gating.js'
import { logCall } from '../repos/aiCalls.js'
import { toAgentError } from '../agent/llm.js'
import { tracingEnabled } from '../agent/tracing.js'
import { removeFile } from '../media/photos.js'
import { usage as guardUsage, listEvents, checkDisk, measureData } from '../guard.js'

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public')
const startedAt = Date.now()

const bad = (res, msg, code = 400) => res.status(code).json({ error: msg })
const idParam = (req) => decodeURIComponent(req.params.id)

export function createApp() {
  const app = express()
  if (config.trustProxy) app.set('trust proxy', 1) // one hop: Caddy
  app.disable('x-powered-by')
  // library uploads carry a base64 image (the page shrinks it first); everything else stays at 1 MB
  const smallJson = express.json({ limit: '1mb' })
  const uploadJson = express.json({ limit: '12mb' })
  app.use((req, res, next) => (/^\/api\/(chats\/[^/]+\/library|library\/\d+)$/.test(req.path) ? uploadJson : smallJson)(req, res, next))
  app.use((_req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    next()
  })

  app.get('/healthz', (_req, res) => res.json({ ok: true, whatsapp: wa.status }))
  app.post('/login', loginLimiter, requireJson, login)
  app.post('/logout', logout)
  app.use(express.static(publicDir, { index: 'index.html' }))

  const api = express.Router()
  api.use(requireAuth, requireJson)

  // ---------- status ----------
  api.get('/status', (_req, res) => {
    res.json({
      whatsapp: wa.status,
      qr: wa.qrDataUrl,
      me: wa.me,
      lastError: wa.lastError,
      today: {
        ok: countOkToday(), used: countUsedToday(), byStatus: todayByStatus(), byKind: todayByKind(), globalCap: settings.get('GLOBAL_DAILY_CAP'),
        voiceChars: voiceCharsToday(), voiceCap: settings.get('VOICE_DAILY_CHAR_CAP'),
      },
      features: Object.fromEntries(settings.SCHEMA.filter((s) => s.group === 'Features').map((s) => [s.key, settings.get(s.key)])),
      keys: Object.fromEntries(Object.keys(PROVIDERS).map((p) => [p, hasKey(p)])),
      voice: { id: settings.get('ELEVENLABS_VOICE_ID'), model: settings.get('ELEVENLABS_MODEL'), blocker: voiceBlocker() },
      model: settings.get('GEMINI_MODEL'),
      aiReady: aiReady(),
      tracing: tracingEnabled(),
      imageProvider: settings.get('IMAGE_PROVIDER'),
      agent: { down: isAgentDown(), since: agentDownSince() },
      resources: {
        dataBytes: guardUsage.dataBytes,
        dataBudgetBytes: settings.get('DATA_BUDGET_MB') * 1024 * 1024,
        disk: guardUsage.disk,
        rssBytes: process.memoryUsage().rss,
        memLimitBytes: guardUsage.memLimitBytes || settings.get('MEMORY_LIMIT_MB') * 1024 * 1024,
      },
      events: listEvents().slice(0, 10),
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    })
  })

  // kill switch, same as "@server_room spin down agent" / "spin up agent"
  api.post('/agent', (req, res) => {
    if (typeof req.body?.down !== 'boolean') return bad(res, 'down must be true or false')
    setAgentDown(req.body.down)
    res.json({ down: isAgentDown(), since: agentDownSince() })
  })

  api.post('/whatsapp/relink', async (_req, res) => {
    await relink()
    res.json({ ok: true })
  })
  api.post('/whatsapp/reconnect', async (_req, res) => {
    await reconnect()
    res.json({ ok: true })
  })

  // ---------- chats ----------
  api.get('/chats', (_req, res) => {
    const counts = countByChat()
    const refs = refCounts()
    const notes = noteCounts()
    const stk = stickerCounts()
    const summaries = new Set(listSummaries().map((x) => x.chat_id))
    const selfIds = new Set(wa.selfIds)
    res.json(listChats().map((c) => ({
      ...c, messages: counts[c.chat_id] || 0, refs: refs[c.chat_id] || 0, notes: notes[c.chat_id] || 0, stickers: stk[c.chat_id] || 0,
      has_summary: summaries.has(c.chat_id), is_self: selfIds.has(c.chat_id),
    })))
  })
  api.post('/chats/sync', async (_req, res) => {
    if (wa.status !== 'connected') return bad(res, 'WhatsApp is not connected')
    upsertSelfChats()
    res.json({ groups: await syncGroups() })
  })
  api.patch('/chats/:id', (req, res) => {
    const out = updateChat(idParam(req), req.body || {})
    if (typeof out === 'string') return bad(res, out)
    res.json(out)
  })
  api.post('/chats/:id/purge', (req, res) => {
    const id = idParam(req)
    if (!getChat(id)) return bad(res, 'Unknown chat', 404)
    const { deleted, paths } = purgeChat(id)
    for (const p of paths) removeFile(p)
    // the chat's learned stickers go too (the starter pack stays)
    for (const s of listChatStickers(id)) {
      deleteSticker(s.id)
      removeFile(s.path)
    }
    measureData()
    res.json({ deleted, files: paths.length })
  })
  api.get('/chats/:id/messages', (req, res) => {
    const limit = Math.min(200, Number(req.query.limit) || 50)
    res.json(recentMessages(idParam(req), limit).map(({ raw_message, ...r }) => r))
  })
  api.post('/groups/join', async (req, res) => {
    try {
      res.json(await joinByInvite(req.body?.link))
    } catch (err) {
      bad(res, err.message)
    }
  })
  api.post('/send', async (req, res) => {
    const { chatId, text } = req.body || {}
    if (!chatId || !text?.trim()) return bad(res, 'chatId and text are required')
    if (text.length > 4000) return bad(res, 'Message too long (max 4000 characters)')
    try {
      await sendText(chatId, text.trim())
      res.json({ ok: true })
    } catch (err) {
      bad(res, err.message)
    }
  })

  // ---------- reference library (max 3 images per chat) ----------
  const refOut = (r) => ({
    id: r.id, chat_id: r.chat_id, name: r.name, description: r.description, bytes: r.bytes, updated_at: r.updated_at,
    url: `/api/library/${r.id}/image?v=${r.updated_at}`,
    tiles: tilesOf(r).map((t, i) => ({ label: t.label, url: `/api/library/${r.id}/tiles/${i}?v=${r.updated_at}` })),
    tileError: r.tileError || null,
  })
  api.get('/chats/:id/library', (req, res) => {
    const id = idParam(req)
    if (!getChat(id)) return bad(res, 'Unknown chat', 404)
    res.json({ max: MAX_REFS, maxDescription: MAX_REF_DESCRIPTION, items: listRefs(id).map(refOut) })
  })
  api.post('/chats/:id/library', async (req, res) => {
    const id = idParam(req)
    if (!getChat(id)) return bad(res, 'Unknown chat', 404)
    const out = await createRef(id, req.body || {})
    if (typeof out === 'string') return bad(res, out)
    measureData()
    res.json(refOut(out))
  })
  api.patch('/library/:rid', async (req, res) => {
    const out = await updateRef(Number(req.params.rid), req.body || {})
    if (typeof out === 'string') return bad(res, out, out.startsWith('Unknown') ? 404 : 400)
    measureData()
    res.json(refOut(out))
  })
  api.delete('/library/:rid', (req, res) => {
    if (!deleteRef(Number(req.params.rid))) return bad(res, 'Unknown reference image', 404)
    measureData()
    res.json({ ok: true })
  })
  // re-run the collage split (one Gemini call)
  api.post('/library/:rid/tiles', async (req, res) => {
    const out = await refreshTiles(Number(req.params.rid))
    if (typeof out === 'string') return bad(res, out, out.startsWith('Unknown') ? 404 : 400)
    measureData()
    res.json(refOut(out))
  })
  api.get('/library/:rid/tiles/:i', (req, res) => {
    const t = tilesOf(getRef(Number(req.params.rid)))[Number(req.params.i)]
    if (!t || !fs.existsSync(absMedia(t.path))) return bad(res, 'Not found', 404)
    res.sendFile(absMedia(t.path))
  })
  api.get('/library/:rid/image', (req, res) => {
    const r = getRef(Number(req.params.rid))
    if (!r || !fs.existsSync(absMedia(r.path))) return bad(res, 'Not found', 404)
    res.sendFile(absMedia(r.path))
  })

  // ---------- long-term memory (1500 tokens per chat) ----------
  const memoryOut = (id) => ({ cap: MEMORY_TOKEN_CAP, used: memoryTokens(id), notes: listNotes(id) })
  api.get('/chats/:id/memory', (req, res) => {
    const id = idParam(req)
    if (!getChat(id)) return bad(res, 'Unknown chat', 404)
    res.json(memoryOut(id))
  })
  api.post('/chats/:id/memory', (req, res) => {
    const id = idParam(req)
    if (!getChat(id)) return bad(res, 'Unknown chat', 404)
    const r = addNote(id, req.body?.text, 'Owner (web)')
    if (r.error === 'full') return bad(res, `Memory is full (${r.used} of ${r.cap} tokens). Delete a note first.`)
    if (r.error === 'too_long') return bad(res, 'Keep a note under 500 characters')
    if (r.error) return bad(res, 'Write the note first')
    res.json(memoryOut(id))
  })
  api.delete('/memory/:nid', (req, res) => {
    const row = deleteNote(Number(req.params.nid))
    if (!row) return bad(res, 'Unknown note', 404)
    res.json(memoryOut(row.chat_id))
  })

  // ---------- rolling chat summary (self-learning memory) ----------
  const summaryOut = (id) => {
    const s = getSummary(id)
    return { on: settings.get('MEMORY_SUMMARY_ON'), summary: s?.summary || '', covered_until_ts: s?.covered_until_ts || 0, updated_at: s?.updated_at || null, max: MAX_SUMMARY_CHARS }
  }
  api.get('/chats/:id/summary', (req, res) => {
    const id = idParam(req)
    if (!getChat(id)) return bad(res, 'Unknown chat', 404)
    res.json(summaryOut(id))
  })
  api.get('/chats/:id/summary.md', (req, res) => {
    const id = idParam(req)
    const chat = getChat(id)
    if (!chat) return bad(res, 'Unknown chat', 404)
    const s = getSummary(id)
    const name = String(chat.name || 'chat').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'chat'
    res.setHeader('content-type', 'text/markdown; charset=utf-8')
    res.setHeader('content-disposition', `attachment; filename="${name}-summary.md"`)
    res.send(`# ${chat.name || id}: what AWIC remembers

${s?.summary || '(no summary yet)'}
`)
  })
  api.put('/chats/:id/summary', (req, res) => {
    const id = idParam(req)
    if (!getChat(id)) return bad(res, 'Unknown chat', 404)
    const text = String(req.body?.summary ?? '')
    if (text.length > MAX_SUMMARY_CHARS) return bad(res, `Keep it under ${MAX_SUMMARY_CHARS} characters`)
    if (!text.trim()) clearSummary(id)
    else editSummary(id, text)
    res.json(summaryOut(id))
  })
  api.delete('/chats/:id/summary', (req, res) => {
    const id = idParam(req)
    if (!getChat(id)) return bad(res, 'Unknown chat', 404)
    clearSummary(id)
    res.json(summaryOut(id))
  })
  // rebuild from scratch from the messages older than the context window (one AI call)
  api.post('/chats/:id/summary/regenerate', async (req, res) => {
    const id = idParam(req)
    if (!getChat(id)) return bad(res, 'Unknown chat', 404)
    if (!(await gate.acquire())) return bad(res, 'The bot is busy, try again in a minute', 429)
    try {
      const r = await summarizeChat(id, { fresh: true })
      if (!r) return bad(res, 'Nothing to summarize yet: every message still fits in the recent context')
      logCall({ chatId: id, source: 'web', kind: 'summary', model: r.model, status: 'ok', inputTokens: r.usage.input, outputTokens: r.usage.output })
      res.json(summaryOut(id))
    } catch (err) {
      const e = toAgentError(err)
      logCall({ chatId: id, source: 'web', kind: 'summary', model: settings.get('GEMINI_MODEL'), status: e.status, error: e.message })
      bad(res, e.message, 502)
    } finally {
      gate.release()
    }
  })

  // ---------- schedules ----------
  const scheduleInput = (body, existing = {}) => {
    const s = { ...existing, ...body }
    if (!s.chat_id || !getChat(s.chat_id)) return 'Pick a chat'
    if (!['prompt', 'message'].includes(s.kind)) return 'kind must be prompt or message'
    if (!String(s.prompt || '').trim()) return s.kind === 'message' ? 'Message text is required' : 'Prompt is required'
    if (String(s.prompt).length > 2000) return 'Keep it under 2000 characters'
    s.cron = String(s.cron || '').trim()
    const err = validateCron(s.cron, minIntervalMin())
    if (err) return err
    s.enabled = s.enabled === undefined ? 1 : s.enabled ? 1 : 0
    s.as_voice = s.as_voice ? 1 : 0
    return s
  }
  api.get('/schedules', (_req, res) => {
    res.json(listSchedules().map((s) => ({ ...s, chat_name: getChat(s.chat_id)?.name || null, chat_enabled: !!getChat(s.chat_id)?.enabled, next: s.enabled ? nextRuns(s.cron, 3) : [] })))
  })
  api.post('/schedules/preview', (req, res) => {
    const err = validateCron(req.body?.cron, minIntervalMin())
    res.json({ error: err, next: err ? [] : nextRuns(req.body.cron, 3) })
  })
  api.post('/schedules', (req, res) => {
    const s = scheduleInput(req.body || {})
    if (typeof s === 'string') return bad(res, s)
    const created = createSchedule(s)
    refreshSchedule(created.id)
    res.json(created)
  })
  api.patch('/schedules/:id', (req, res) => {
    const existing = getSchedule(Number(req.params.id))
    if (!existing) return bad(res, 'Unknown schedule', 404)
    const s = scheduleInput(req.body || {}, existing)
    if (typeof s === 'string') return bad(res, s)
    const updated = updateSchedule(existing.id, s)
    refreshSchedule(existing.id)
    res.json(updated)
  })
  api.delete('/schedules/:id', (req, res) => {
    const id = Number(req.params.id)
    deleteSchedule(id)
    refreshSchedule(id)
    res.json({ ok: true })
  })
  api.post('/schedules/:id/run', async (req, res) => {
    res.json(await runSchedule(Number(req.params.id)))
  })

  // ---------- trigger / playground ----------
  api.post('/trigger', async (req, res) => {
    const { chatId, prompt, sendToChat } = req.body || {}
    if (!String(prompt || '').trim()) return bad(res, 'Prompt is required')
    const r = await runAgent({ source: 'web', chatId: chatId || null, prompt: String(prompt).trim(), sendToChat: !!sendToChat, senderName: 'Owner (web)' })
    const url = (f) => `/api/files/${encodeURIComponent(path.basename(f))}`
    const { outputs, ...rest } = r
    res.json({
      ...rest,
      imageUrl: r.imageFile ? url(r.imageFile) : null,
      imageUrls: (r.imageFiles || []).map(url),
      voiceUrls: (r.voiceFiles || []).map(url),
      stickerUrls: (r.stickerIds || []).map((id) => `/api/stickers/${id}/image`),
    })
  })
  api.get('/files/:name', (req, res) => {
    const name = path.basename(req.params.name)
    const abs = path.join(config.dataDir, 'generated', name)
    if (!fs.existsSync(abs)) return bad(res, 'Not found', 404)
    res.sendFile(abs)
  })

  // ---------- usage ----------
  api.get('/usage', (_req, res) => {
    const names = Object.fromEntries(listChats().map((c) => [c.chat_id, c.name]))
    res.json({
      days: usageStats(7).map((u) => ({ ...u, chat_name: u.chat_id ? names[u.chat_id] || u.chat_id : 'Playground' })),
      recent: recentCalls(30).map((c) => ({ ...c, chat_name: c.chat_id ? names[c.chat_id] || c.chat_id : 'Playground' })),
    })
  })

  // ---------- settings / keys ----------
  api.get('/settings', (_req, res) => res.json(settings.listForUi()))
  api.put('/settings', (req, res) => {
    const errors = {}
    for (const [k, v] of Object.entries(req.body || {})) {
      const err = settings.set(k, v)
      if (err) errors[k] = err
    }
    if (Object.keys(errors).length) return res.status(400).json({ error: Object.values(errors).join('; '), errors })
    if ('DATA_BUDGET_MB' in (req.body || {})) checkDisk().catch(() => {})
    res.json(settings.listForUi())
  })
  api.delete('/settings/:key', (req, res) => {
    settings.remove(req.params.key)
    res.json(settings.listForUi())
  })
  api.get('/settings/:key/reveal', (req, res) => {
    const v = settings.reveal(req.params.key)
    if (v === null) return bad(res, 'Not allowed', 403)
    res.json({ value: v })
  })

  // ---------- stickers ----------
  const stickerOut = (s) => ({
    id: s.id, chat_id: s.chat_id, meaning: s.meaning, emotion: s.emotion, use_when: s.use_when, source: s.source, animated: !!s.animated,
    seen_count: s.seen_count, sent_count: s.sent_count, last_seen: s.last_seen, last_sent: s.last_sent, contexts: contextsOf(s),
    url: `/api/stickers/${s.id}/image`,
  })
  api.get('/chats/:id/stickers', (req, res) => {
    const id = idParam(req)
    if (!getChat(id)) return bad(res, 'Unknown chat', 404)
    res.json({ max: settings.get('STICKERS_PER_CHAT_MAX'), items: listChatStickers(id).map(stickerOut) })
  })
  api.get('/stickers/starter', (_req, res) => res.json({ total: STARTER_PACK.length, items: listStarter().map(stickerOut) }))
  api.get('/stickers/counts', (_req, res) => res.json(stickerCounts()))
  // one image call per missing starter sticker; can take a minute
  api.post('/stickers/starter', async (_req, res) => {
    if (settings.get('IMAGE_PROVIDER') === 'off') return bad(res, 'Turn on an image provider first (Settings → Images → Provider)')
    const r = await makeStarterPack()
    measureData()
    res.json({ ...r, items: listStarter().map(stickerOut) })
  })
  api.get('/stickers/:sid/image', (req, res) => {
    const s = getSticker(Number(req.params.sid))
    if (!s?.path || !fs.existsSync(absMedia(s.path))) return bad(res, 'Not found', 404)
    res.setHeader('content-type', 'image/webp')
    res.sendFile(absMedia(s.path))
  })
  api.delete('/stickers/:sid', (req, res) => {
    const s = deleteSticker(Number(req.params.sid))
    if (!s) return bad(res, 'Unknown sticker', 404)
    removeFile(s.path)
    measureData()
    res.json({ ok: true })
  })

  // ---------- voice notes ----------
  api.get('/voice/voices', async (_req, res) => {
    try {
      res.json({ selected: settings.get('ELEVENLABS_VOICE_ID'), model: settings.get('ELEVENLABS_MODEL'), blocker: voiceBlocker(), voices: await listVoices() })
    } catch (err) {
      const e = toAgentError(err)
      bad(res, e.publicText || e.message, 502)
    }
  })
  // speak a sample (counts toward the daily voice budget); answers with the audio itself
  api.post('/voice/test', async (req, res) => {
    const text = String(req.body?.text || 'नमस्ते! मैं AWIC हूँ [excited] aaj kya plan hai?').slice(0, 300)
    const model = ['eleven_v3', 'eleven_v4', 'eleven_multilingual_v2'].includes(req.body?.model) ? req.body.model : undefined
    try {
      const v = await tts(text, { model, voiceId: req.body?.voice_id ? String(req.body.voice_id).slice(0, 64) : undefined })
      logCall({ source: 'web', kind: 'voice', model: v.model, status: 'ok', outputTokens: v.chars, detail: `test: ${v.text}` })
      res.setHeader('content-type', v.ptt ? 'audio/ogg' : 'audio/mpeg')
      res.setHeader('x-voice-seconds', String(v.seconds))
      res.send(v.buffer)
    } catch (err) {
      const e = toAgentError(err)
      bad(res, e.message, e.status === 'voice_capped' ? 429 : 502)
    }
  })

  // ---------- API key pools ----------
  api.get('/keys', (_req, res) => res.json(keysForUi()))
  api.post('/keys', (req, res) => {
    const { provider, secret, label, account_id } = req.body || {}
    if (!isProvider(provider)) return bad(res, 'Unknown provider')
    const r = addKey(provider, { secret, label, account_id })
    if (r.error) return bad(res, r.error)
    res.json(publicKey(r.key))
  })
  api.patch('/keys/:kid', (req, res) => {
    const { label, enabled, secret, account_id } = req.body || {}
    const r = updateKey(Number(req.params.kid), { label, enabled, secret, account_id })
    if (r.error) return bad(res, r.error, r.error.startsWith('Unknown') ? 404 : 400)
    res.json(publicKey(r.key))
  })
  api.post('/keys/:kid/move', (req, res) => {
    if (!moveKey(Number(req.params.kid), Number(req.body?.dir) < 0 ? -1 : 1)) return bad(res, 'Unknown key', 404)
    res.json(keysForUi())
  })
  api.post('/keys/:kid/test', async (req, res) => {
    if (!getKey(Number(req.params.kid))) return bad(res, 'Unknown key', 404)
    res.json(await testKey(Number(req.params.kid)))
  })
  api.delete('/keys/:kid', (req, res) => {
    if (!deleteKey(Number(req.params.kid))) return bad(res, 'Unknown key', 404)
    res.json({ ok: true })
  })

  app.use('/api', api)

  // errors: log without secrets, answer JSON
  app.use((err, _req, res, _next) => {
    log.error({ err: err.message }, 'web error')
    if (err.type === 'entity.parse.failed') return bad(res, 'Invalid JSON')
    if (err.type === 'entity.too.large') return bad(res, 'Upload too large', 413)
    res.status(500).json({ error: 'Server error' })
  })
  return app
}

export function startWeb() {
  const app = createApp()
  return new Promise((resolve) => {
    const server = app.listen(config.webPort, config.webHost, () => {
      log.info(`Web dashboard: http://${config.webHost === '0.0.0.0' ? 'localhost' : config.webHost}:${config.webPort}`)
      resolve(server)
    })
  })
}
