// Per-chat reference library: up to MAX_REFS images (each with a name and a description)
// that the owner uploads on the dashboard. The agent sees only names + descriptions and can
// pass the images to the image-to-image model. Files live in data/library/<chat>/ and are
// never touched by the storage cleanup.
// A labelled collage is split into tiles on upload (Gemini finds each labelled subject once),
// so the agent can send just "org_people:Devam" instead of the whole grid.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { getDb } from '../db.js'
import { nowSec } from '../util/time.js'
import { absMedia, chatSlug, removeFile } from '../media/photos.js'
import { toJpeg, MAX_UPLOAD_BYTES } from '../media/images.js'
import { reserve, release } from '../guard.js'
import { detectTiles, cropTiles } from '../agent/detect.js'
import { logCall } from './aiCalls.js'
import * as settings from '../settings.js'
import { log } from '../log.js'

const logger = log.child({ mod: 'library' })

export const MAX_REFS = 3 // + the photo in the message = 4, the image model's maximum
export const MAX_REF_DESCRIPTION = 1500
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,39}$/u

export const listRefs = (chatId) => getDb().prepare('SELECT * FROM ref_images WHERE chat_id = ? ORDER BY id').all(chatId)

/** { chat_id: number of library images } */
export const refCounts = () => Object.fromEntries(getDb().prepare('SELECT chat_id, COUNT(*) n FROM ref_images GROUP BY chat_id').all().map((r) => [r.chat_id, r.n]))

/** Stored tiles of an entry: [{ label, path, bytes, box }]. */
export function tilesOf(row) {
  try {
    const t = JSON.parse(row?.tiles || '[]')
    return Array.isArray(t) ? t : []
  } catch {
    return []
  }
}

const words = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').split(/\s+/).filter(Boolean)

/** Tile whose label matches `query`: exact, then all query words found in the label ("Devam" -> "Devam Patel"). */
export function findTile(row, query) {
  const q = words(query)
  if (!q.length) return null
  const tiles = tilesOf(row)
  return tiles.find((t) => words(t.label).join(' ') === q.join(' ')) ||
    tiles.find((t) => { const w = words(t.label); return q.every((x) => w.includes(x)) }) ||
    null
}

function removeTileFiles(row) {
  for (const t of tilesOf(row)) {
    removeFile(t.path)
    release(t.bytes || 0)
  }
}

/**
 * (Re)detect the labelled subjects of an entry with Gemini and store one crop per subject.
 * A single-subject image gets no tiles. Returns the row, or an error string (old tiles kept).
 */
export async function refreshTiles(id) {
  const row = getRef(id)
  if (!row) return 'Unknown reference image'
  let found
  let jpeg
  try {
    jpeg = fs.readFileSync(absMedia(row.path))
    // one retry: Gemini sometimes answers 503 "high demand", or an empty list for a real collage
    let r
    try {
      r = await detectTiles(jpeg)
    } catch (err) {
      if (!(err.status >= 500 || /timeout|aborted/i.test(err.message))) throw err
    }
    if (!r || r.tiles.length < 2) {
      await new Promise((ok) => setTimeout(ok, 2500))
      r = await detectTiles(jpeg)
    }
    found = r.tiles
    logCall({ chatId: row.chat_id, source: 'web', kind: 'detect', model: settings.get('GEMINI_MODEL'), inputTokens: r.usage.input, outputTokens: r.usage.output, status: 'ok', detail: `${row.name}: ${found.map((t) => t.label).join(', ') || 'no tiles'}` })
  } catch (err) {
    logger.warn({ ref: row.name, err: err.message }, 'tile detection failed')
    logCall({ chatId: row.chat_id, source: 'web', kind: 'detect', model: settings.get('GEMINI_MODEL'), status: 'error', error: err.message })
    return `Could not find the labelled tiles (${err.message.slice(0, 150)})`
  }
  const keep = found.length >= 2 ? found : [] // one subject: the whole image is the tile
  const buffers = keep.length ? await cropTiles(jpeg, keep) : []
  const total = buffers.reduce((n, b) => n + b.length, 0)
  if (total && !(await reserve(total))) return 'Storage is full, free some space first'
  const base = row.path.replace(/\.jpg$/, '')
  const stamp = Date.now().toString(36)
  const tiles = keep.map((t, i) => {
    const rel = `${base}-t${stamp}-${i}.jpg`
    fs.writeFileSync(absMedia(rel), buffers[i])
    return { label: t.label, path: rel, bytes: buffers[i].length, box: t.box }
  })
  removeTileFiles(row)
  getDb().prepare('UPDATE ref_images SET tiles = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(tiles), nowSec(), id)
  return getRef(id)
}

/** Detect tiles without ever failing the caller (upload / replace). */
async function tryTiles(id) {
  const out = await refreshTiles(id).catch((err) => err.message)
  return typeof out === 'string' ? { row: getRef(id), tileError: out } : { row: out, tileError: null }
}

export const getRef = (id) => getDb().prepare('SELECT * FROM ref_images WHERE id = ?').get(id)

/** Library entries of a chat matching `names` (case-insensitive), in the order asked, no duplicates. */
export function findRefs(chatId, names) {
  const byName = new Map(listRefs(chatId).map((r) => [r.name.toLowerCase(), r]))
  const out = []
  for (const n of names || []) {
    const r = byName.get(String(n).trim().replace(/^\{|\}$/g, '').toLowerCase())
    if (r && !out.includes(r)) out.push(r)
  }
  return out
}

function checkText({ name, description }, { partial = false } = {}) {
  if (name !== undefined || !partial) {
    const n = String(name ?? '').trim()
    if (!NAME_RE.test(n)) return 'Name: 1-40 letters, digits, spaces, - or _ (start with a letter or digit)'
    if (n.toLowerCase() === 'photo') return '"photo" is reserved for the photo in the message'
  }
  if (description !== undefined || !partial) {
    const d = String(description ?? '').trim()
    if (!d) return 'Describe what the image shows (the bot only sees this text)'
    if (d.length > MAX_REF_DESCRIPTION) return `Description is too long (max ${MAX_REF_DESCRIPTION} characters)`
  }
  return null
}

/** Base64 (or a data: URL) -> Buffer, or an error string. */
export function decodeUpload(b64) {
  const s = String(b64 || '').replace(/^data:[^,]*,/, '')
  if (!s) return 'Pick an image'
  if (s.length > (MAX_UPLOAD_BYTES * 4) / 3 + 4) return `Image is too large (max ${MAX_UPLOAD_BYTES / 1024 / 1024} MB)`
  return Buffer.from(s, 'base64')
}

async function storeFile(chatId, buf) {
  let jpeg
  try {
    jpeg = (await toJpeg(buf)).buffer
  } catch (err) {
    return `That file is not a usable image (${err.message})`
  }
  if (!(await reserve(jpeg.length))) return 'Storage is full, free some space first'
  const rel = path.posix.join('library', chatSlug(chatId), `${Date.now()}-${crypto.randomBytes(3).toString('hex')}.jpg`)
  try {
    fs.mkdirSync(path.dirname(absMedia(rel)), { recursive: true })
    fs.writeFileSync(absMedia(rel), jpeg)
  } catch (err) {
    release(jpeg.length)
    throw err
  }
  return { rel, bytes: jpeg.length }
}

const nameTaken = (chatId, name, exceptId = 0) =>
  !!getDb().prepare('SELECT 1 FROM ref_images WHERE chat_id = ? AND name = ? COLLATE NOCASE AND id != ?').get(chatId, name, exceptId)

/** Add an entry. Returns the row or an error string. */
export async function createRef(chatId, { name, description, image }) {
  const err = checkText({ name, description })
  if (err) return err
  name = String(name).trim()
  if (listRefs(chatId).length >= MAX_REFS) return `This chat already has ${MAX_REFS} reference images. Delete or replace one.`
  if (nameTaken(chatId, name)) return `"${name}" is already in this chat's library`
  const buf = decodeUpload(image)
  if (typeof buf === 'string') return buf
  const file = await storeFile(chatId, buf)
  if (typeof file === 'string') return file
  // checked again after the async resize: two uploads at once must not make a 4th entry
  if (listRefs(chatId).length >= MAX_REFS || nameTaken(chatId, name)) {
    removeFile(file.rel)
    return `This chat already has ${MAX_REFS} reference images, or "${name}" exists`
  }
  const now = nowSec()
  const { lastInsertRowid } = getDb()
    .prepare('INSERT INTO ref_images (chat_id, name, description, path, bytes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(chatId, name, String(description).trim(), file.rel, file.bytes, now, now)
  const { row, tileError } = await tryTiles(lastInsertRowid)
  return Object.assign(row, { tileError })
}

/** Change name / description and optionally replace the image. Returns the row or an error string. */
export async function updateRef(id, { name, description, image }) {
  const row = getRef(id)
  if (!row) return 'Unknown reference image'
  const err = checkText({ name, description }, { partial: true })
  if (err) return err
  const next = { ...row }
  if (name !== undefined) next.name = String(name).trim()
  if (description !== undefined) next.description = String(description).trim()
  if (nameTaken(row.chat_id, next.name, id)) return `"${next.name}" is already in this chat's library`
  if (image) {
    const buf = decodeUpload(image)
    if (typeof buf === 'string') return buf
    const file = await storeFile(row.chat_id, buf)
    if (typeof file === 'string') return file
    next.path = file.rel
    next.bytes = file.bytes
  }
  getDb()
    .prepare('UPDATE ref_images SET name = ?, description = ?, path = ?, bytes = ?, updated_at = ? WHERE id = ?')
    .run(next.name, next.description, next.path, next.bytes, nowSec(), id)
  if (next.path !== row.path) {
    removeFile(row.path)
    release(row.bytes)
    removeTileFiles(row)
    getDb().prepare('UPDATE ref_images SET tiles = NULL WHERE id = ?').run(id)
    const { row: fresh, tileError } = await tryTiles(id)
    return Object.assign(fresh, { tileError })
  }
  return getRef(id)
}

export function deleteRef(id) {
  const row = getRef(id)
  if (!row) return false
  getDb().prepare('DELETE FROM ref_images WHERE id = ?').run(id)
  removeFile(row.path)
  release(row.bytes)
  removeTileFiles(row)
  return true
}
