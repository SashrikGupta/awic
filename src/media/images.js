// Decode any common image (JPEG, PNG, WebP, GIF, BMP), shrink it to fit `maxSide`
// (never enlarge) and re-encode as JPEG. Used for library uploads and for image-to-image
// inputs: Cloudflare bills input images per 512x512 tile, so 1024 px keeps each at <= 4 tiles.
import { Jimp } from 'jimp'

export const MAX_INPUT_SIDE = 1024
export const MAX_UPLOAD_BYTES = 8 * 1024 * 1024
const MAX_PIXELS = 40_000_000 // ~160 MB of RGBA once decoded: refuse anything bigger on a 512 MB box

/** Pixel size from the header without decoding (JPEG / PNG / WebP / GIF), or null. */
export function peekSize(buf) {
  if (buf.length > 24 && buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) }
  if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16)
    if (chunk === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff }
    if (chunk === 'VP8L') {
      const b = buf.readUInt32LE(21)
      return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 }
    }
    if (chunk === 'VP8X') return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) }
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null
      const marker = buf[i + 1]
      const len = buf.readUInt16BE(i + 2)
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) }
      i += 2 + len
    }
  }
  return null
}

/** Returns { buffer (JPEG), width, height }. Throws Error('not an image') on anything else. */
export async function toJpeg(buf, maxSide = MAX_INPUT_SIDE, quality = 85) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) throw new Error('not an image')
  const size = peekSize(buf)
  if (size && size.w * size.h > MAX_PIXELS) throw new Error(`image too large (${size.w}x${size.h})`)
  // already a small JPEG (the dashboard shrinks uploads; many WhatsApp photos fit): no work.
  // jimp is pure JS and slow on a 1/8-OCPU VM, so skipping the decode matters there.
  if (size && buf[0] === 0xff && buf[1] === 0xd8 && size.w <= maxSide && size.h <= maxSide && size.w > 0 && size.h > 0) {
    return { buffer: buf, width: size.w, height: size.h }
  }
  let img
  try {
    img = await Jimp.read(buf)
  } catch {
    throw new Error('not an image')
  }
  if (img.width > maxSide || img.height > maxSide) img.scaleToFit({ w: maxSide, h: maxSide })
  const buffer = await img.getBuffer('image/jpeg', { quality })
  return { buffer, width: img.width, height: img.height }
}
