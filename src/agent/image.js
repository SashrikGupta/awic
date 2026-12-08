// Image generation providers, chosen on the Settings tab. Results are written to
// data/generated/ so traces carry a file path, not megabytes of base64.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { config } from '../config.js'
import * as settings from '../settings.js'
import { AgentError } from './llm.js'
import { reserve } from '../guard.js'

const IMAGE_TIMEOUT_MS = 90_000

function httpError(provider, status, body) {
  const err = new Error(`${provider} ${status}: ${String(body).slice(0, 300)}`)
  err.status = status
  return err
}

async function pollinations(prompt) {
  const base = settings.get('POLLINATIONS_BASE_URL').replace(/\/+$/, '')
  const model = settings.get('POLLINATIONS_MODEL')
  const key = settings.get('POLLINATIONS_API_KEY')
  const url = `${base}/image/${encodeURIComponent(prompt)}?model=${encodeURIComponent(model)}&width=1024&height=1024&nologo=true`
  const res = await fetch(url, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
  })
  if (!res.ok) throw httpError('Pollinations', res.status, await res.text().catch(() => ''))
  const mimeType = (res.headers.get('content-type') || '').split(';')[0]
  if (!mimeType.startsWith('image/')) throw httpError('Pollinations', res.status, `unexpected content-type ${mimeType}`)
  return { buffer: Buffer.from(await res.arrayBuffer()), mimeType, model: `pollinations/${model}` }
}

async function gemini(prompt) {
  const key = settings.get('GEMINI_API_KEY')
  if (!key) throw new AgentError('error', 'No Gemini API key set', { publicText: 'Image generation is not set up yet.' })
  const base = (settings.get('GEMINI_BASE_URL') || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '')
  const model = settings.get('GEMINI_IMAGE_MODEL')
  const res = await fetch(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
    }),
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw httpError('Gemini', res.status, body?.error?.message || JSON.stringify(body))
  const parts = body?.candidates?.[0]?.content?.parts || []
  const img = parts.map((p) => p.inlineData || p.inline_data).find(Boolean)
  if (!img?.data) {
    const reason = body?.candidates?.[0]?.finishReason || body?.promptFeedback?.blockReason || 'no image returned'
    throw new AgentError('blocked', `Gemini image: ${reason}`, { publicText: "Couldn't make that image." })
  }
  return { buffer: Buffer.from(img.data, 'base64'), mimeType: img.mimeType || img.mime_type || 'image/png', model }
}

/** Generates and stores an image. Returns { file (relative to DATA_DIR), mimeType, model, bytes }. */
export async function generateImage(prompt) {
  const provider = settings.get('IMAGE_PROVIDER')
  let out
  if (provider === 'pollinations') out = await pollinations(prompt)
  else if (provider === 'gemini') out = await gemini(prompt)
  else throw new AgentError('error', 'Image generation is off', { publicText: 'Image generation is off. Turn it on in Settings.' })

  if (!(await reserve(out.buffer.length))) {
    throw new AgentError('error', 'data/ storage budget is full', { publicText: 'Storage is full right now, try again later.' })
  }
  const ext = out.mimeType.includes('png') ? 'png' : out.mimeType.includes('webp') ? 'webp' : 'jpg'
  const rel = path.posix.join('generated', `${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`)
  const abs = path.join(config.dataDir, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, out.buffer)
  return { file: rel, mimeType: out.mimeType, model: out.model, bytes: out.buffer.length }
}
