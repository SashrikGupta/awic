// Incoming photos, voice notes and stickers from enabled chats: streamed straight to disk on
// arrival (WhatsApp media links expire). Failures never block the pipeline.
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
      if (seen > max) cb(Object.assign(new Error(`file larger than ${Math.round((max / 1024 / 1024) * 10) / 10} MB, not stored`), { code: 'TOO_LARGE' }))
      else cb(null, chunk)
    },
  })
}

/**
 * Streams the media of message `m` to data/<rel>. Returns `rel`, or null on any failure.
 * The sender's declared size is not trusted: the stream is cut off at `maxBytes` of real bytes,
 * and that much room is reserved in the data/ budget until the real size is known.
 * With `msgRow`, the message row's media_path is set (so retention deletes the file with it).
 */
export async function downloadMedia(m, { chatId, id, fileLength = 0, what = 'media' }, sock, { rel, maxBytes, msgRow = true }) {
  if (fileLength && fileLength > maxBytes) {
    logger.info({ chatId, size: fileLength, what }, `${what} too large, not stored`)
    return null
  }
  if (!(await slot())) {
    logger.warn({ chatId, what }, `too many downloads at once, ${what} not stored`)
    return null
  }
  const reserved = maxBytes // worst case until the real size is known
  if (!(await reserve(reserved))) {
    done()
    logger.warn({ chatId, what }, `data/ budget full, ${what} not stored`)
    return null
  }
  const abs = absMedia(rel)
  let written = 0
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    const stream = await downloadMediaMessage(m, 'stream', {}, { logger: log.child({ mod: 'baileys-media' }, { level: 'warn' }), reuploadRequest: sock.updateMediaMessage })
    await pipeline(stream, byteLimit(maxBytes), fs.createWriteStream(abs), { signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS) })
    written = fs.statSync(abs).size
    if (msgRow) setMediaPath(chatId, id, rel)
    return rel
  } catch (err) {
    logger.warn({ chatId, what, err: err.message }, `${what} download failed`)
    fs.rmSync(abs, { force: true })
    return null
  } finally {
    release(reserved - written) // keep the data/ estimate equal to what is really on disk
    done()
  }
}

const safeId = (id) => String(id).replace(/[^A-Za-z0-9_-]/g, '_')

/** The photo of message `m`; returns the path relative to DATA_DIR, or null. */
export function downloadPhoto(m, info, sock) {
  return downloadMedia(m, { ...info, what: 'photo' }, sock, {
    rel: path.posix.join('media', chatSlug(info.chatId), `${safeId(info.id)}.jpg`),
    maxBytes: settings.get('MAX_PHOTO_MB') * 1024 * 1024,
  })
}

export const MAX_VOICE_BYTES = 1024 * 1024 // ~8 minutes of WhatsApp voice note

/** A voice note (the trigger's own, or a quoted one: pass a WAMessage built from the quote). */
export function downloadVoice(m, info, sock, { msgRow = true } = {}) {
  return downloadMedia(m, { ...info, what: 'voice note' }, sock, {
    rel: path.posix.join('media', chatSlug(info.chatId), `${safeId(info.id)}.ogg`),
    maxBytes: MAX_VOICE_BYTES,
    msgRow,
  })
}

/** Read any stored media file (voice notes for the AI). Returns { data, mimeType } or null. */
export function readMedia(rel, maxBytes, mimeType) {
  const abs = absMedia(rel)
  const size = fs.statSync(abs, { throwIfNoEntry: false })?.size
  if (!size || size > maxBytes) return null
  return { data: fs.readFileSync(abs), mimeType }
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
