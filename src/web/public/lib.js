// AWIC app: shared helpers and UI components (vanilla JS, no build step).
export const $ = (s, el = document) => el.querySelector(s)
export const $$ = (s, el = document) => [...el.querySelectorAll(s)]
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
export const enc = encodeURIComponent
const MB = 1024 * 1024
export const fmtMB = (b) => (b >= 1024 * MB ? `${(b / 1024 / MB).toFixed(2)} GB` : `${Math.round(b / MB)} MB`)
export const fmtTime = (sec) => (sec ? new Date(sec * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—')
export const fmtIso = (iso) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
export function ago(sec) {
  if (!sec) return 'never'
  const d = Math.floor(Date.now() / 1000) - sec
  if (d < 60) return 'just now'
  if (d < 3600) return `${Math.floor(d / 60)} min ago`
  if (d < 86400) return `${Math.floor(d / 3600)} h ago`
  return `${Math.floor(d / 86400)} d ago`
}
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export const store = { chats: [], status: null, settings: null }
export const hooks = { refresh: async () => {} }

export const WA_LABEL = {
  connected: ['ok', 'Connected'], qr: ['warn', 'Scan the QR code'], starting: ['warn', 'Starting'],
  connecting: ['warn', 'Connecting'], reconnecting: ['warn', 'Reconnecting'], logged_out: ['bad', 'Logged out'],
  replaced: ['bad', 'Opened somewhere else'], stopped: ['bad', 'Stopped'],
}

// ---------- api ----------
let onUnauthorized = () => {}
export const setUnauthorizedHandler = (fn) => (onUnauthorized = fn)

export async function api(path, { method = 'GET', body, raw = false } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (res.status === 401 && path !== '/login') {
    onUnauthorized()
    throw new Error('Please log in')
  }
  if (raw && res.ok) return res
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

// ---------- feedback ----------
export const haptic = (ms = 8) => {
  try {
    if (window.AWICNative?.haptic) window.AWICNative.haptic(ms)
    else navigator.vibrate?.(ms)
  } catch { /* no vibration */ }
}

export function toast(msg, err = false) {
  const t = document.createElement('div')
  t.className = `toast${err ? ' err' : ''}`
  t.innerHTML = `<span>${err ? '⚠️' : '✓'}</span>${esc(msg)}`
  $('#toasts').append(t)
  requestAnimationFrame(() => t.classList.add('in'))
  if (err) haptic(30)
  setTimeout(() => {
    t.classList.remove('in')
    setTimeout(() => t.remove(), 300)
  }, err ? 5000 : 2400)
}

/** Disable a button while `fn` runs; errors become a red toast. */
export async function busy(btn, fn) {
  const label = btn?.innerHTML
  if (btn) {
    btn.disabled = true
    btn.innerHTML = '<span class="spin"></span>'
  }
  try {
    return await fn()
  } catch (e) {
    toast(e.message, true)
  } finally {
    if (btn && btn.isConnected) {
      btn.disabled = false
      btn.innerHTML = label
    }
  }
}

// ---------- bottom sheet ----------
let sheetClose = null
/** Opens a bottom sheet; `mount(el, close)` wires it. Returns a promise resolved with close(value). */
export function sheet(title, html, mount = () => {}) {
  closeSheet()
  return new Promise((resolve) => {
    const root = $('#sheet')
    root.innerHTML = `<div class="sheet-backdrop"></div><div class="sheet-card"><div class="sheet-grip"></div>${title ? `<div class="sheet-title">${title}</div>` : ''}<div class="sheet-body">${html}</div></div>`
    root.classList.remove('hidden')
    requestAnimationFrame(() => root.classList.add('open'))
    const card = $('.sheet-card', root)
    const close = (value) => {
      if (sheetClose !== close) return
      sheetClose = null
      root.classList.remove('open')
      setTimeout(() => {
        if (!sheetClose) {
          root.classList.add('hidden')
          root.innerHTML = ''
        }
      }, 260)
      resolve(value)
    }
    sheetClose = close
    $('.sheet-backdrop', root).onclick = () => close(null)
    // drag the grip down to close
    let startY = null
    const grip = $('.sheet-grip', root)
    grip.addEventListener('touchstart', (e) => (startY = e.touches[0].clientY), { passive: true })
    grip.addEventListener('touchmove', (e) => {
      if (startY === null) return
      const dy = Math.max(0, e.touches[0].clientY - startY)
      card.style.transform = `translateY(${dy}px)`
    }, { passive: true })
    grip.addEventListener('touchend', (e) => {
      const dy = e.changedTouches[0].clientY - (startY ?? 0)
      card.style.transform = ''
      startY = null
      if (dy > 80) close(null)
    })
    haptic(6)
    mount(card, close)
  })
}
export const closeSheet = () => sheetClose?.(null)

/** Yes / no question as a sheet. */
export function confirmSheet(title, text, { ok = 'OK', danger = false } = {}) {
  return sheet(title, `<p class="sheet-text">${text}</p><div class="sheet-actions"><button class="btn ghost" data-v="0">Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" data-v="1">${ok}</button></div>`, (el, close) => {
    $$('[data-v]', el).forEach((b) => (b.onclick = () => close(b.dataset.v === '1')))
  })
}

// ---------- components ----------
export const loading = '<div class="skeleton-list"><div></div><div></div><div></div></div>'

/** Screen header: back link, large title, optional right-hand action button(s). */
export const header = (title, { back = null, actions = '', sub = '' } = {}) => `
  <div class="screen-head">
    <div class="bar">${back ? `<a class="back" href="${back}" aria-label="Back">‹</a>` : '<span></span>'}<span class="bar-title">${esc(title)}</span><span class="bar-actions">${actions}</span></div>
    <h1 class="large-title">${esc(title)}</h1>${sub ? `<p class="screen-sub">${sub}</p>` : ''}
  </div>`

export const group = (title, rows, foot = '') =>
  `<div class="group">${title ? `<div class="group-title">${title}</div>` : ''}<div class="group-card">${rows}</div>${foot ? `<div class="group-foot">${foot}</div>` : ''}</div>`

const iconBox = (icon, color) => (icon ? `<span class="ico ${color || ''}">${icon}</span>` : '')

/** A row that opens another screen. */
export const linkRow = ({ href, icon, color, title, sub = '', value = '' }) =>
  `<a class="row" href="${href}">${iconBox(icon, color)}<span class="row-main"><span class="row-title">${title}</span>${sub ? `<span class="row-sub">${sub}</span>` : ''}</span>${value ? `<span class="row-value">${value}</span>` : ''}<span class="chev">›</span></a>`

/** A row with a switch. data-key identifies it. */
export const switchRow = ({ key, icon, color, title, sub = '', on, disabled = false }) =>
  `<label class="row" data-key="${esc(key)}">${iconBox(icon, color)}<span class="row-main"><span class="row-title">${title}</span>${sub ? `<span class="row-sub">${sub}</span>` : ''}</span><span class="switch"><input type="checkbox" ${on ? 'checked' : ''} ${disabled ? 'disabled' : ''} /><span></span></span></label>`

/** A tappable row with an action (data-action). */
export const actionRow = ({ action, icon, color, title, sub = '', value = '', danger = false, chevron = true, data = '' }) =>
  `<button type="button" class="row ${danger ? 'danger' : ''}" data-action="${esc(action)}" ${data}>${iconBox(icon, color)}<span class="row-main"><span class="row-title">${title}</span>${sub ? `<span class="row-sub">${sub}</span>` : ''}</span>${value ? `<span class="row-value">${value}</span>` : ''}${chevron ? '<span class="chev">›</span>' : ''}</button>`

export const empty = (icon, text) => `<div class="empty"><div class="empty-icon">${icon}</div><p>${text}</p></div>`

export const avatar = (name, cls = '') => {
  const t = String(name || '?').replace(/[^\p{L}\p{N} ]/gu, '').trim()
  const initials = (t.split(/\s+/).slice(0, 2).map((w) => w[0]).join('') || '?').toUpperCase()
  let h = 0
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) % 360
  return `<span class="avatar ${cls}" style="--h:${h}">${esc(initials)}</span>`
}

// ---------- data ----------
export async function loadChats() {
  store.chats = await api('/api/chats')
  return store.chats
}
export const chatLabel = (c) => c?.name || c?.chat_id || 'Unknown chat'

export async function loadSettings() {
  const s = await api('/api/settings')
  store.settings = { ...s, map: Object.fromEntries(s.known.map((k) => [k.key, k])) }
  return store.settings
}
export const saveSettings = async (body) => {
  const s = await api('/api/settings', { method: 'PUT', body })
  store.settings = { ...s, map: Object.fromEntries(s.known.map((k) => [k.key, k])) }
  return store.settings
}

/** Shrink a picked image in the browser (longest side <= max px), as a JPEG data URL. */
export async function shrinkImage(file, max = 1024) {
  if (!file?.type?.startsWith('image/')) throw new Error('Pick an image file')
  const bmp = await createImageBitmap(file)
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bmp.width * scale)
  canvas.height = Math.round(bmp.height * scale)
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.9)
}

/** Wire every switch row inside `el`: onChange(key, checked) -> Promise; reverts on error. */
export function wireSwitches(el, onChange) {
  for (const r of $$('label.row[data-key]', el)) {
    const input = $('input', r)
    input.onchange = async () => {
      haptic()
      try {
        await onChange(r.dataset.key, input.checked)
      } catch (e) {
        input.checked = !input.checked
        toast(e.message, true)
      }
    }
  }
}
