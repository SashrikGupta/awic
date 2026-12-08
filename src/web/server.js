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
import { listChats, getChat, updateChat } from '../repos/chats.js'
import { purgeChat, countByChat, recentMessages } from '../repos/messages.js'
import { todayByStatus, countOkToday, usage as usageStats, recentCalls } from '../repos/aiCalls.js'
import { listSchedules, getSchedule, createSchedule, updateSchedule, deleteSchedule } from '../repos/schedules.js'
import { validateCron, refreshSchedule, runSchedule, nextRuns, minIntervalMin } from '../cron/scheduler.js'
import { runAgent } from '../agent/runAgent.js'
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
  app.use(express.json({ limit: '1mb' }))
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
      today: { ok: countOkToday(), byStatus: todayByStatus(), globalCap: settings.get('GLOBAL_DAILY_CAP') },
      model: settings.get('GEMINI_MODEL'),
      aiReady: !!settings.get('GEMINI_API_KEY'),
      tracing: tracingEnabled(),
      imageProvider: settings.get('IMAGE_PROVIDER'),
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
    const selfIds = new Set(wa.selfIds)
    res.json(listChats().map((c) => ({ ...c, messages: counts[c.chat_id] || 0, is_self: selfIds.has(c.chat_id) })))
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
    res.json({ ...r, imageUrl: r.imageFile ? `/api/files/${encodeURIComponent(path.basename(r.imageFile))}` : null })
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

  app.use('/api', api)

  // errors: log without secrets, answer JSON
  app.use((err, _req, res, _next) => {
    log.error({ err: err.message }, 'web error')
    if (err.type === 'entity.parse.failed') return bad(res, 'Invalid JSON')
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
