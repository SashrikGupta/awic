// Picture -> WhatsApp sticker: 512x512 WebP, the plain background around the subject made
// transparent (best effort), under 100 KB. jimp can't write WebP, so the encoder is libwebp
// compiled to wasm (@jsquash/webp), loaded from its file: its own loader would fetch() a file URL.
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { Jimp } from 'jimp'
import { simd } from 'wasm-feature-detect'
import { init as initWebp, default as encodeWebp } from '@jsquash/webp/encode.js'

export const STICKER_SIDE = 512
export const MAX_STICKER_BYTES = 100 * 1024 // WhatsApp's limit for a static sticker

let ready = null
function webp() {
  ready ||= (async () => {
    const require = createRequire(import.meta.url)
    const dir = require.resolve('@jsquash/webp/package.json').replace(/package\.json$/, '')
    const file = (await simd()) ? 'webp_enc_simd.wasm' : 'webp_enc.wasm'
    await initWebp(await WebAssembly.compile(fs.readFileSync(`${dir}codec/enc/${file}`)))
  })()
  return ready
}

/** Make the near-white area connected to the border transparent (flood fill from the edges). */
export function clearBackground(bitmap, threshold = 238) {
  const { width: w, height: h, data } = bitmap
  const seen = new Uint8Array(w * h)
  const stack = []
  const light = (i) => data[i * 4 + 3] > 0 && data[i * 4] >= threshold && data[i * 4 + 1] >= threshold && data[i * 4 + 2] >= threshold
  for (let x = 0; x < w; x++) stack.push(x, (h - 1) * w + x)
  for (let y = 0; y < h; y++) stack.push(y * w, y * w + w - 1)
  let cleared = 0
  while (stack.length) {
    const i = stack.pop()
    if (seen[i]) continue
    seen[i] = 1
    if (!light(i)) continue
    data[i * 4 + 3] = 0
    cleared++
    const x = i % w
    if (x > 0) stack.push(i - 1)
    if (x < w - 1) stack.push(i + 1)
    if (i >= w) stack.push(i - w)
    if (i < w * (h - 1)) stack.push(i + w)
  }
  return cleared / (w * h)
}

/** Any image jimp reads (PNG, JPEG, ...) -> { buffer (WebP), bytes }. */
export async function toStickerWebp(input, { transparent = true } = {}) {
  const img = await Jimp.read(input)
  img.scaleToFit({ w: STICKER_SIDE, h: STICKER_SIDE })
  const canvas = new Jimp({ width: STICKER_SIDE, height: STICKER_SIDE, color: 0x00000000 })
  canvas.composite(img, Math.floor((STICKER_SIDE - img.width) / 2), Math.floor((STICKER_SIDE - img.height) / 2))
  if (transparent) clearBackground(canvas.bitmap)
  await webp()
  const rgba = new Uint8ClampedArray(canvas.bitmap.data.buffer, canvas.bitmap.data.byteOffset, canvas.bitmap.data.length)
  let out
  for (const quality of [80, 65, 50, 35]) {
    out = Buffer.from(await encodeWebp({ data: rgba, width: STICKER_SIDE, height: STICKER_SIDE }, { quality }))
    if (out.length <= MAX_STICKER_BYTES) break
  }
  if (out.length > MAX_STICKER_BYTES) throw new Error(`sticker too large (${out.length} bytes)`)
  return { buffer: out, bytes: out.length }
}

export const isWebp = (buf) => buf?.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP'
