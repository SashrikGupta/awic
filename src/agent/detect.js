// Finds the labelled subjects in a library collage (one Gemini call per upload) and cuts each
// into its own tile. Image-to-image models mix people up when given a whole collage, but keep
// them well from single-subject crops, so the agent sends only the tiles a picture needs.
import { Jimp } from 'jimp'
import * as settings from '../settings.js'
import { AgentError } from './llm.js'

const DETECT_TIMEOUT_MS = 60_000
export const MAX_TILES = 12

const PROMPT = `This image may be a labelled collage: several separate pictures (people, characters, places, logos or things), each with a name or label written next to, above or below it.
Return JSON only: an array with one object per labelled picture:
{"label": the name exactly as written, without roles or descriptions (e.g. "Devam Patel", "Person A", "Location 1"),
 "box_2d": [ymin, xmin, ymax, xmax] = the bounding box of that subject's picture only (the whole character, place or logo, NOT its label text or speech bubble), normalized to 0-1000}.
If the image shows a single subject or has no labels, return [].`

/** Validated [{ label, box: [ymin, xmin, ymax, xmax] (0-1000) }] from Gemini's answer. */
export function parseDetections(text) {
  let arr
  try {
    arr = JSON.parse(String(text || '').replace(/^```(?:json)?\s*|\s*```$/g, ''))
  } catch {
    return []
  }
  if (!Array.isArray(arr)) arr = Array.isArray(arr?.tiles) ? arr.tiles : []
  const seen = new Set()
  const out = []
  for (const t of arr) {
    const label = String(t?.label || '').replace(/\s+/g, ' ').trim().slice(0, 60)
    const b = Array.isArray(t?.box_2d) ? t.box_2d.map(Number) : null
    if (!label || !b || b.length !== 4 || b.some((n) => !Number.isFinite(n))) continue
    const box = b.map((n) => Math.min(1000, Math.max(0, n)))
    if (box[2] - box[0] < 20 || box[3] - box[1] < 20) continue // degenerate
    if (seen.has(label.toLowerCase())) continue
    seen.add(label.toLowerCase())
    out.push({ label, box })
    if (out.length >= MAX_TILES) break
  }
  return out
}

/** Ask Gemini for the labelled subjects in a JPEG. Returns { tiles, usage }. */
export async function detectTiles(jpeg) {
  const key = settings.get('GEMINI_API_KEY')
  if (!key) throw new AgentError('error', 'No Gemini API key set', { publicText: 'AI is not set up yet.' })
  const base = (settings.get('GEMINI_BASE_URL') || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '')
  const model = settings.get('GEMINI_MODEL')
  const res = await fetch(`${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'image/jpeg', data: jpeg.toString('base64') } }, { text: PROMPT }] }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0, maxOutputTokens: 4096 },
    }),
    signal: AbortSignal.timeout(DETECT_TIMEOUT_MS),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(`Gemini ${res.status}: ${String(body?.error?.message || '').slice(0, 300)}`)
    err.status = res.status
    throw err
  }
  const text = (body?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('')
  return {
    tiles: parseDetections(text),
    usage: { input: body?.usageMetadata?.promptTokenCount ?? null, output: body?.usageMetadata?.candidatesTokenCount ?? null },
  }
}

/** Cut each detected box (plus a small margin) out of the image. Returns JPEG buffers in order. */
export async function cropTiles(jpeg, tiles) {
  const img = await Jimp.read(jpeg)
  const W = img.width
  const H = img.height
  const out = []
  for (const { box } of tiles) {
    const [y0, x0, y1, x1] = box
    let x = (x0 / 1000) * W
    let y = (y0 / 1000) * H
    let w = ((x1 - x0) / 1000) * W
    let h = ((y1 - y0) / 1000) * H
    const padX = w * 0.03 // a little room, but as little of the tile's frame and label as possible
    const padY = h * 0.03
    x = Math.max(0, Math.floor(x - padX))
    y = Math.max(0, Math.floor(y - padY))
    w = Math.min(W - x, Math.ceil(w + 2 * padX))
    h = Math.min(H - y, Math.ceil(h + 2 * padY))
    const tile = img.clone().crop({ x, y, w: Math.max(16, w), h: Math.max(16, h) })
    out.push(await tile.getBuffer('image/jpeg', { quality: 90 }))
  }
  return out
}
