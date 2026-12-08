// Password login -> HMAC-signed session cookie (7 days). No session store needed.
import crypto from 'node:crypto'
import rateLimit from 'express-rate-limit'
import { config } from '../config.js'
import * as settings from '../settings.js'

const COOKIE = 'awic_session'
const MAX_AGE_SEC = 7 * 86400

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest()
const hmac = (s) => crypto.createHmac('sha256', settings.getInternal('_session_secret')).update(s).digest('base64url')

export function checkPassword(given, expected = config.webPassword) {
  return crypto.timingSafeEqual(sha(given), sha(expected))
}

export function makeToken(nowSec = Math.floor(Date.now() / 1000)) {
  const exp = String(nowSec + MAX_AGE_SEC)
  return `${exp}.${hmac(exp)}`
}

export function verifyToken(token, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token || typeof token !== 'string') return false
  const [exp, sig] = token.split('.')
  if (!exp || !sig || Number(exp) < nowSec) return false
  const want = Buffer.from(hmac(exp))
  const got = Buffer.from(sig)
  return want.length === got.length && crypto.timingSafeEqual(want, got)
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim())
  }
  return null
}

const cookieAttrs = (maxAge) =>
  `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${config.cookieSecure ? '; Secure' : ''}`

export const loginLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  skipSuccessfulRequests: true, // only failed attempts count
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Too many wrong passwords. Try again in an hour.' },
})

export function login(req, res) {
  if (!checkPassword(req.body?.password ?? '')) return res.status(401).json({ error: 'Wrong password' })
  res.setHeader('Set-Cookie', `${COOKIE}=${makeToken()}; ${cookieAttrs(MAX_AGE_SEC)}`)
  res.json({ ok: true })
}

export function logout(_req, res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; ${cookieAttrs(0)}`)
  res.json({ ok: true })
}

export function requireAuth(req, res, next) {
  if (verifyToken(readCookie(req, COOKIE))) return next()
  res.status(401).json({ error: 'Not logged in' })
}

/** State-changing requests must be JSON (blocks simple cross-site form posts). */
export function requireJson(req, res, next) {
  if (['POST', 'PUT', 'PATCH'].includes(req.method) && !req.is('application/json')) {
    return res.status(415).json({ error: 'Send application/json' })
  }
  next()
}
