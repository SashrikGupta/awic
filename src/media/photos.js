// Incoming photos from enabled chats: streamed straight to disk on arrival
// (WhatsApp media links expire). Failures never block the pipeline.
import fs from 'node:fs'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { downloadMediaMessage } from 'baileys'
import { config } from '../config.js'
import { log } from '../log.js'
import * as settings from '../settings.js'
import { setMediaPath } from '../repos/messages.js'
import { reserve, release } from '../guard.js'

const logger = log.child({ mod: 'photos' })

export const chatSlug = (chatId) => chatId.replace(/[^A-Za-z0-9]/g, '_')

export const absMedia = (rel) => path.join(config.dataDir, rel)

export const PHOTO_TIMEOUT_MS = 60_000
const MAX_ACTIVE = 2
const MAX_WAITING = 20
let active = 0
const waiting = []

/** At most MAX_ACTIVE downloads at once; a flood beyond MAX_WAITING is dropped, not queued. */
async function slot() {
  if (active < MAX_ACTIVE) {
    active++
    return true
  }
  if (waiting.length >= MAX_WAITING) return false
  await new Promise((resolve) => waiting.push(resolve))
  return true // slot handed over by done()
}
function done() {
  const next = waiting.shift()
  if (next) next()
  else active--
}

/** Passes bytes through and fails the stream once more than `max` bytes have gone by. */
export function byteLimit(max) {
  let seen = 0
  return new Transform({
    transform(chunk, _enc, cb) {
      seen += chunk.length
      if (seen > max) cb(Object.assign(new Error(`photo larger than ${Math.round(max / 1024 / 1024)} MB, not stored`), { code: 'TOO_LARGE' }))
      else cb(null, chunk)
    },
  })
}

/**
 * Downloads the photo of message `m`; returns the path relative to DATA_DIR, or null.
 * The sender's declared size is not trusted: the stream is cut off at MAX_PHOTO_MB of real bytes.
 */
export async function downloadPhoto(m, info, sock) {
  const maxBytes = settings.get('MAX_PHOTO_MB') * 1024 * 1024
  if (info.fileLength && info.fileLength > maxBytes) {
    logger.info({ chatId: info.chatId, size: info.fileLength }, 'photo too large, not stored')
    return null
  }
  if (!(await slot())) {
    logger.warn({ chatId: info.chatId }, 'too many photo downloads at once, photo not stored')
    return null
  }
  const reserved = maxBytes // worst case until the real size is known
  if (!(await reserve(reserved))) {
    done()
    logger.warn({ chatId: info.chatId }, 'data/ budget full, photo not stored')
    return null
  }
  const rel = path.posix.join('media', chatSlug(info.chatId), `${info.id.replace(/[^A-Za-z0-9_-]/g, '_')}.jpg`)
  const abs = absMedia(rel)
  let written = 0
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    const stream = await downloadMediaMessage(m, 'stream', {}, { logger: log.child({ mod: 'baileys-media' }, { level: 'warn' }), reuploadRequest: sock.updateMediaMessage })
    await pipeline(stream, byteLimit(maxBytes), fs.createWriteStream(abs), { signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS) })
    written = fs.statSync(abs).size
    setMediaPath(info.chatId, info.id, rel)
    return rel
  } catch (err) {
    logger.warn({ chatId: info.chatId, err: err.message }, 'photo download failed')
    fs.rmSync(abs, { force: true })
    return null
  } finally {
    release(reserved - written) // keep the data/ estimate equal to what is really on disk
    done()
  }
}

/** Read an image for Gemini. MIME type from magic bytes. */
export function readImage(rel) {
  const abs = absMedia(rel)
  const size = fs.statSync(abs, { throwIfNoEntry: false })?.size
  if (!size) return null
  if (size > settings.get('MAX_PHOTO_MB') * 1024 * 1024) {
    logger.warn({ rel, size }, 'photo over MAX_PHOTO_MB, not sent to the AI')
    return null
  }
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
