// Image generation providers, chosen on the Settings tab. Results are written to
// data/generated/ so traces carry a file path, not megabytes of base64.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { config } from '../config.js'
import * as settings from '../settings.js'
import { AgentError } from './errors.js'
import { withKeyPool } from './keyPool.js'
import { hasKey } from '../repos/keys.js'
import { reserve, release } from '../guard.js'

const IMAGE_TIMEOUT_MS = 90_000
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024 // largest provider answer we accept (base64 JSON is ~1.4x the image)
export const MAX_INPUT_IMAGES = 4 // FLUX.2 klein: "provided too many input images. max=4"

/** Reads a fetch body, refusing more than MAX_IMAGE_BYTES * 1.5 (declared or real). */
async function readCapped(res, provider) {
  const limit = MAX_IMAGE_BYTES * 1.5
  const declared = Number(res.headers.get('content-length') || 0)
  if (declared > limit) throw httpError(provider, res.status, `answer too large (${declared} bytes)`)
  const chunks = []
  let total = 0
  for await (const chunk of res.body) {
    total += chunk.length
    if (total > limit) throw httpError(provider, res.status, 'answer too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
const readJson = async (res, provider) => {
  try {
    return JSON.parse((await readCapped(res, provider)).toString('utf8'))
  } catch (err) {
    if (/too large/.test(err.message)) throw err
    return {}
  }
}

function httpError(provider, status, body) {
  const err = new Error(`${provider} ${status}: ${String(body).slice(0, 300)}`)
  err.status = status
  return err
}

async function pollinations(prompt, key = null) {
  const base = settings.get('POLLINATIONS_BASE_URL').replace(/\/+$/, '')
  const model = settings.get('POLLINATIONS_MODEL')
  const url = `${base}/image/${encodeURIComponent(prompt)}?model=${encodeURIComponent(model)}&width=1024&height=1024&nologo=true`
  const res = await fetch(url, {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
  })
  if (!res.ok) throw httpError('Pollinations', res.status, (await readCapped(res, 'Pollinations').catch(() => Buffer.alloc(0))).toString('utf8'))
  const mimeType = (res.headers.get('content-type') || '').split(';')[0]
  if (!mimeType.startsWith('image/')) throw httpError('Pollinations', res.status, `unexpected content-type ${mimeType}`)
  return { buffer: await readCapped(res, 'Pollinations'), mimeType, model: `pollinations/${model}` }
}

/**
 * Cloudflare Workers AI. flux-1-schnell (and most models) take JSON; FLUX.2 models take
 * multipart form fields, plus input_image_0..3 for image-to-image. The answer is JSON
 * ({ result: { image: base64 } }) or, for some models, raw image bytes.
 */
async function cloudflare(prompt, { model, account, token, inputs = [] }) {
  if (!account || !token) {
    throw new AgentError('error', 'Cloudflare account ID or API token missing', { publicText: 'Image generation is not set up yet.' })
  }
  const base = settings.get('CLOUDFLARE_BASE_URL').replace(/\/+$/, '')
  const text = prompt.slice(0, 2048) // flux-1-schnell maxLength

  let body
  if (/flux-2/i.test(model)) {
    body = new FormData()
    body.append('prompt', text)
    body.append('width', '1024')
    body.append('height', '1024')
    inputs.slice(0, MAX_INPUT_IMAGES).forEach((buf, i) => body.append(`input_image_${i}`, new Blob([buf], { type: 'image/jpeg' }), `input-${i}.jpg`))
  } else if (inputs.length) {
    throw new AgentError('error', `${model} does not take input images`, { publicText: 'Image editing is not set up (needs a FLUX.2 model).' })
  } else {
    body = JSON.stringify({ prompt: text })
  }
  const res = await fetch(`${base}/accounts/${encodeURIComponent(account)}/ai/run/${model}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, ...(typeof body === 'string' ? { 'content-type': 'application/json' } : {}) },
    body,
    signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
  })
  const type = (res.headers.get('content-type') || '').split(';')[0]
  if (res.ok && type.startsWith('image/')) {
    return { buffer: await readCapped(res, 'Cloudflare'), mimeType: type, model: `cloudflare/${model}` }
  }
  const json = await readJson(res, 'Cloudflare')
  if (!res.ok || json.success === false) {
    const msg = (json.errors || []).map((e) => `${e.code ?? ''} ${e.message ?? ''}`.trim()).join('; ') || JSON.stringify(json)
    // 3030 "Your output has been flagged" (or the input): the safety filter, not a fault
    if (/\b3030\b|flagged/i.test(msg)) {
      throw new AgentError('blocked', `Cloudflare: ${msg.slice(0, 300)}`, { publicText: 'The image model flagged that one. Try rewording it.' })
    }
    // 429 or "daily free allocation" errors are mapped to rate_limited by toAgentError
    throw httpError('Cloudflare', res.status, msg)
  }
  const b64 = json.result?.image ?? json.image
  if (!b64) throw new AgentError('blocked', 'Cloudflare: no image returned', { publicText: "Couldn't make that image." })
  const buffer = Buffer.from(b64, 'base64')
  const mimeType = buffer[0] === 0x89 ? 'image/png' : buffer[0] === 0x52 ? 'image/webp' : 'image/jpeg'
  return { buffer, mimeType, model: `cloudflare/${model}` }
}

const trimSetting = (key) => String(settings.get(key) || '').trim()

/**
 * Text-to-image model and key pool, or the image-to-image ones: the "Cloudflare (image editing)"
 * keys when there are any (separate free accounts), else the normal Cloudflare keys.
 */
export function cloudflareTarget(edit) {
  if (!edit) return { model: trimSetting('CLOUDFLARE_IMAGE_MODEL').replace(/^\/+/, ''), pool: 'cloudflare' }
  return { model: trimSetting('CLOUDFLARE_EDIT_MODEL').replace(/^\/+/, ''), pool: hasKey('cloudflare_edit') ? 'cloudflare_edit' : 'cloudflare' }
}

const NOT_SET_UP = 'Image generation is not set up yet.'

async function cloudflarePool(prompt, edit, inputs) {
  const { model, pool } = cloudflareTarget(edit)
  return withKeyPool(pool, (key) => cloudflare(prompt, { model, account: key.account_id, token: key.secret, inputs }), { publicText: NOT_SET_UP })
}

/** True when image-to-image can run: the Cloudflare provider and a FLUX.2 edit model. */
export function editAvailable() {
  return settings.get('IMAGE_PROVIDER') === 'cloudflare' && /flux-2/i.test(trimSetting('CLOUDFLARE_EDIT_MODEL'))
}

async function gemini(prompt, key) {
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
  const body = await readJson(res, 'Gemini')
  if (!res.ok) throw httpError('Gemini', res.status, body?.error?.message || JSON.stringify(body))
  const parts = body?.candidates?.[0]?.content?.parts || []
  const img = parts.map((p) => p.inlineData || p.inline_data).find(Boolean)
  if (!img?.data) {
    const reason = body?.candidates?.[0]?.finishReason || body?.promptFeedback?.blockReason || 'no image returned'
    throw new AgentError('blocked', `Gemini image: ${reason}`, { publicText: "Couldn't make that image." })
  }
  return { buffer: Buffer.from(img.data, 'base64'), mimeType: img.mimeType || img.mime_type || 'image/png', model }
}

/**
 * Generates and stores an image. Returns { file (relative to DATA_DIR), mimeType, model, bytes }.
 * `inputs` (JPEG buffers, max 4) makes it image-to-image on the Cloudflare edit model.
 * Room in data/ is reserved BEFORE the (possibly paid) provider call, so a full disk never
 * wastes one; the reservation is trimmed to the real size afterwards.
 */
export async function generateImage(prompt, { inputs = [] } = {}) {
  const provider = settings.get('IMAGE_PROVIDER')
  if (!['cloudflare', 'pollinations', 'gemini'].includes(provider)) {
    throw new AgentError('error', 'Image generation is off', { publicText: 'Image generation is off. Turn it on in Settings.' })
  }
  if (inputs.length && !editAvailable()) {
    throw new AgentError('error', 'Image-to-image needs the Cloudflare provider and a FLUX.2 edit model', { publicText: 'Image editing is not set up yet.' })
  }
  if (!(await reserve(MAX_IMAGE_BYTES))) {
    throw new AgentError('error', 'data/ storage budget is full', { publicText: 'Storage is full right now, try again later.' })
  }
  let written = 0
  try {
    let out
    if (provider === 'cloudflare') out = await cloudflarePool(prompt, inputs.length > 0, inputs)
    else if (provider === 'pollinations') out = hasKey('pollinations') ? await withKeyPool('pollinations', (k) => pollinations(prompt, k.secret)) : await pollinations(prompt)
    else out = await withKeyPool('gemini', (k) => gemini(prompt, k.secret), { publicText: NOT_SET_UP })
    if (out.buffer.length > MAX_IMAGE_BYTES) throw new AgentError('error', `image too large (${out.buffer.length} bytes)`, { publicText: "Couldn't make that image." })

    const ext = out.mimeType.includes('png') ? 'png' : out.mimeType.includes('webp') ? 'webp' : 'jpg'
    const rel = path.posix.join('generated', `${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`)
    const abs = path.join(config.dataDir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, out.buffer)
    written = out.buffer.length
    return { file: rel, mimeType: out.mimeType, model: out.model, bytes: out.buffer.length }
  } finally {
    release(MAX_IMAGE_BYTES - written)
  }
}
