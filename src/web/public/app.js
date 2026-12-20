// AWIC app shell: login, router with push / pop transitions (#/tab/sub/...), status polling.
// Every screen is a module exporting render(el, params) and optionally onStatus(status) / leave().
import { $, $$, api, store, hooks, setUnauthorizedHandler, closeSheet, haptic } from './lib.js'
import * as home from './screens/home.js'
import * as chats from './screens/chats.js'
import * as learned from './screens/learned.js'
import * as tryit from './screens/try.js'
import * as settings from './screens/settings.js'
import * as schedules from './screens/schedules.js'
import * as health from './screens/health.js'

const SCREENS = { home, chats, learned, try: tryit, settings, schedules, health }
// screens reached from another tab keep that tab lit
const TAB_OF = { schedules: 'home', health: 'home' }
let pollTimer = null
let current = null
let lastPath = []

async function refreshStatus() {
  try {
    store.status = await api('/api/status')
  } catch {
    return
  }
  const s = store.status
  const orb = $('#rail-orb')
  if (orb) orb.className = `orb small ${s.whatsapp !== 'connected' ? 'bad' : s.agent?.down ? 'warn' : 'ok'}`
  current?.module?.onStatus?.(s, current.el)
}
hooks.refresh = refreshStatus

async function route() {
  const parts = (location.hash || '#/home').replace(/^#\/?/, '').split('/').filter(Boolean)
  const name = SCREENS[parts[0]] ? parts[0] : 'home'
  const params = parts.slice(1).map(decodeURIComponent)
  const path = [name, ...params]
  // deeper in the same tab = push, shallower = pop, other tab = fade
  const sameTab = lastPath[0] === name
  const dir = !lastPath.length || !sameTab ? 'fade' : path.length > lastPath.length ? 'push' : path.length < lastPath.length ? 'pop' : 'fade'
  lastPath = path
  closeSheet()
  const tab = TAB_OF[name] || name
  $$('#tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab))

  const module = SCREENS[name]
  const el = document.createElement('section')
  el.className = 'screen'
  const token = Symbol(name)
  current?.module?.leave?.(current.el)
  current = { module, el, token }
  try {
    await module.render(el, params)
  } catch (err) {
    el.innerHTML = `<div class="screen-head"><h1 class="large-title">Oops</h1></div><p class="error-text">${String(err.message)}</p>`
  }
  if (current.token !== token) return // the user moved on while this screen loaded
  const host = $('#screens')
  const old = [...host.children]
  el.classList.add(`enter-${dir}`)
  host.append(el)
  old.forEach((o) => o.classList.add(`leave-${dir}`))
  window.scrollTo({ top: 0 })
  setTimeout(() => {
    old.forEach((o) => o.remove())
    el.classList.remove(`enter-${dir}`)
  }, 320)
  wireLargeTitle(el)
}

/** iOS-style: the small bar title fades in once the large title scrolls away. */
function wireLargeTitle(el) {
  const big = $('.large-title', el)
  const bar = $('.screen-head .bar', el)
  if (!big || !bar) return
  const io = new IntersectionObserver(([e]) => bar.classList.toggle('solid', !e.isIntersecting), { rootMargin: '-56px 0px 0px 0px' })
  io.observe(big)
}

$('#tabbar').addEventListener('click', (e) => {
  if (e.target.closest('a[data-tab]')) haptic(5)
})

function showLogin() {
  clearInterval(pollTimer)
  $('#app').classList.add('hidden')
  $('#login').classList.remove('hidden')
  setTimeout(() => $('#password').focus(), 50)
}
setUnauthorizedHandler(showLogin)

async function showApp() {
  $('#login').classList.add('hidden')
  $('#app').classList.remove('hidden')
  await refreshStatus()
  await route()
  clearInterval(pollTimer)
  pollTimer = setInterval(refreshStatus, 5000)
}

$('#login-form').onsubmit = async (e) => {
  e.preventDefault()
  $('#login-error').textContent = ''
  try {
    await api('/login', { method: 'POST', body: { password: $('#password').value } })
    $('#password').value = ''
    haptic(12)
    showApp()
  } catch (err) {
    haptic(40)
    $('#login-error').textContent = err.message
    $('.login-card').classList.add('shake')
    setTimeout(() => $('.login-card').classList.remove('shake'), 400)
  }
}
$('#pw-toggle').onclick = () => {
  const show = $('#password').type === 'password'
  $('#password').type = show ? 'text' : 'password'
  $('#pw-toggle').classList.toggle('on', show)
  $('#pw-toggle').setAttribute('aria-pressed', String(show))
}
window.addEventListener('hashchange', route)
// Android back button (from the app shell): go back, or tell the shell we are at the root
window.awicBack = () => {
  if ($('#sheet.open')) return closeSheet(), true
  if (lastPath.length > 1) return history.back(), true
  if (lastPath[0] !== 'home') return (location.hash = '#/home'), true
  return false
}
export const logout = async () => {
  await api('/logout', { method: 'POST', body: {} }).catch(() => {})
  showLogin()
}
hooks.logout = logout

api('/api/status').then(showApp).catch(() => showLogin())
