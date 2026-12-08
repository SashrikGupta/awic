// Incoming photos from enabled chats: streamed straight to disk on arrival
// (WhatsApp media links expire). Failures never block the pipeline.
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { downloadMediaMessage } from 'baileys'
import { config } from '../config.js'
import { log } from '../log.js'
import * as settings from '../settings.js'
import { setMediaPath } from '../repos/messages.js'
import { reserve } from '../guard.js'

const logger = log.child({ mod: 'photos' })

export const chatSlug = (chatId) => chatId.replace(/[^A-Za-z0-9]/g, '_')

export const absMedia = (rel) => path.join(config.dataDir, rel)

/** Downloads the photo of message `m`; returns the path relative to DATA_DIR, or null. */
export async function downloadPhoto(m, info, sock) {
  const maxBytes = settings.get('MAX_PHOTO_MB') * 1024 * 1024
  if (info.fileLength && info.fileLength > maxBytes) {
    logger.info({ chatId: info.chatId, size: info.fileLength }, 'photo too large, not stored')
    return null
  }
  if (!(await reserve(info.fileLength || maxBytes))) {
    logger.warn({ chatId: info.chatId }, 'data/ budget full, photo not stored')
    return null
  }
  const rel = path.posix.join('media', chatSlug(info.chatId), `${info.id.replace(/[^A-Za-z0-9_-]/g, '_')}.jpg`)
  const abs = absMedia(rel)
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    const stream = await downloadMediaMessage(m, 'stream', {}, { logger: log.child({ mod: 'baileys-media' }, { level: 'warn' }), reuploadRequest: sock.updateMediaMessage })
    await pipeline(stream, fs.createWriteStream(abs))
    setMediaPath(info.chatId, info.id, rel)
    return rel
  } catch (err) {
    logger.warn({ chatId: info.chatId, err: err.message }, 'photo download failed')
    fs.rmSync(abs, { force: true })
    return null
  }
}

/** Read an image for Gemini. MIME type from magic bytes. */
export function readImage(rel) {
  const abs = absMedia(rel)
  if (!fs.existsSync(abs)) return null
  const data = fs.readFileSync(abs)
  let mimeType = 'image/jpeg'
  if (data[0] === 0x89 && data[1] === 0x50) mimeType = 'image/png'
  else if (data.slice(0, 4).toString() === 'RIFF' && data.slice(8, 12).toString() === 'WEBP') mimeType = 'image/webp'
  return { data, mimeType }
}

export function removeFile(rel) {
  if (!rel) return
  try {
    fs.rmSync(absMedia(rel), { force: true })
  } catch { /* a missing file is not an error */ }
}
