// Settings, like a phone: a list of categories, each its own page (#/settings/<id>) with its keys next to it.
import { $, $$, esc, enc, api, store, hooks, toast, busy, header, group, linkRow, actionRow, empty, loadSettings, haptic, confirmSheet, WA_LABEL } from '../lib.js'
import { CATEGORIES, categorySettings, settingRow, wireSettingRows, keySections, wireKeys, testVoice, promptSheet, setStatusRefresh } from './common.js'

setStatusRefresh(() => hooks.refresh())

export async function render(el, params) {
  await loadSettings()
  const id = params[0]
  if (!id) return renderRoot(el)
  if (id === 'whatsapp') return renderWhatsApp(el)
  if (id === 'custom') return renderCustom(el)
  const cat = CATEGORIES.find((c) => c.id === id)
  if (!cat) return renderRoot(el)
  return renderCategory(el, cat)
}

function catValue(cat, s) {
  const st = store.status
  if (cat.id === 'features') return `${Object.values(st?.features || {}).filter(Boolean).length} on`
  if (cat.id === 'text-model') return esc(s.map.GEMINI_MODEL.value)
  if (cat.id === 'voice') return st?.features?.VOICE_REPLIES_ON ? 'On' : 'Off'
  if (cat.id === 'images') return esc(s.map.IMAGE_PROVIDER.value)
  if (cat.id === 'tracing') return s.map.LANGSMITH_TRACING.value ? 'On' : 'Off'
  if (cat.id === 'backup') return [st?.features?.GROQ_FALLBACK_ON && 'Groq', st?.features?.OPENROUTER_FALLBACK_ON && 'OpenRouter'].filter(Boolean).join(' + ') || 'Off'
  return ''
}

function renderRoot(el) {
  const s = store.settings
  const st = store.status
  const wa = WA_LABEL[st?.whatsapp] || ['warn', st?.whatsapp || '…']
  const row = (id) => {
    const c = CATEGORIES.find((x) => x.id === id)
    return linkRow({ href: `#/settings/${c.id}`, icon: c.icon, color: c.color, title: c.title, sub: c.sub, value: catValue(c, s) })
  }
  el.innerHTML = `${header('Settings')}
    <a class="profile" href="#/settings/whatsapp"><span class="orb ${wa[0]}"><span>🤖</span></span><span class="row-main"><span class="row-title">AWIC</span><span class="row-sub">${esc(st?.me?.name || st?.me?.id?.split(':')[0] || 'WhatsApp')} · ${esc(wa[1])}</span></span><span class="chev">›</span></a>
    ${group('', row('features') + row('keys'))}
    ${group('AI', ['text-model', 'backup', 'voice', 'images'].map(row).join(''))}
    ${group('Bot', ['behaviour', 'learning', 'limits', 'storage'].map(row).join(''))}
    ${group('Advanced', row('tracing') + linkRow({ href: '#/settings/custom', icon: '🗝️', color: 'gray', title: 'Custom secrets', sub: 'Extra values you keep here', value: String(s.custom.length || '') }))}
    ${window.AWICNative?.openConnection ? group('This phone', actionRow({ action: 'phone', icon: '📱', color: 'cyan', title: 'Phone connection', sub: 'Server, SSH tunnel and this phone’s key' })) : ''}
    ${group('', actionRow({ action: 'logout', icon: '⎋', color: 'red', title: 'Log out', danger: true, chevron: false }))}
    <p class="help" style="text-align:center;margin-top:20px">AWIC · settings save instantly</p>`
  const phone = $('[data-action="phone"]', el)
  if (phone) phone.onclick = () => window.AWICNative.openConnection()
  $('[data-action="logout"]', el).onclick = async () => {
    if (await confirmSheet('Log out?', 'You will need the password to get back in.', { ok: 'Log out', danger: true })) hooks.logout()
  }
}

async function renderCategory(el, cat) {
  const defs = categorySettings(cat)
  const keys = cat.providers ? await api('/api/keys') : null
  const extra = cat.id === 'voice'
    ? group('Try it', actionRow({ action: 'test-voice', icon: '▶', color: 'green', title: 'Test voice', sub: 'Hear a sample (uses a little of today’s budget)', chevron: false }))
    : ''
  el.innerHTML = `${header(cat.title, { back: '#/settings', sub: cat.sub })}
    ${defs.length ? group(cat.id === 'keys' ? '' : 'Settings', defs.map(settingRow).join('')) : ''}
    ${extra}
    ${keys ? keySections(keys, cat.providers) : ''}`
  const repaint = () => renderCategory(el, cat)
  wireSettingRows(el, repaint)
  if (keys) wireKeys(el, keys, () => {
    hooks.refresh()
    repaint()
  })
  const tv = $('[data-action="test-voice"]', el)
  if (tv) tv.onclick = () => testVoice()
}

// ---------- WhatsApp ----------
function renderWhatsApp(el) {
  const s = store.status || {}
  const wa = WA_LABEL[s.whatsapp] || ['warn', s.whatsapp]
  el.innerHTML = `${header('WhatsApp', { back: '#/settings' })}
    <div class="hero" id="wa-hero"></div>
    ${group('Connection', [
      actionRow({ action: 'reconnect', icon: '↻', color: 'blue', title: 'Reconnect', sub: 'Drop and reopen the connection', chevron: false }),
      actionRow({ action: 'relink', icon: '⛓️', color: 'red', title: 'Unlink and pair again', sub: 'Logs the bot out; you scan a new QR', danger: true, chevron: false }),
    ].join(''))}
    ${group('Groups', [
      actionRow({ action: 'sync', icon: '⟳', color: 'green', title: 'Sync groups', sub: 'Fetch every group this number is in', chevron: false }),
      actionRow({ action: 'join', icon: '＋', color: 'cyan', title: 'Join with an invite link', chevron: false }),
    ].join(''), 'New groups start switched off. Turn them on in Chats.')}`
  paintHero(el, s, wa)
  const act = (a) => $(`[data-action="${a}"]`, el)
  act('reconnect').onclick = () => busy(act('reconnect'), async () => {
    await api('/api/whatsapp/reconnect', { method: 'POST', body: {} })
    toast('Reconnecting…')
  })
  act('relink').onclick = async () => {
    if (!(await confirmSheet('Unlink WhatsApp?', 'The bot logs out and deletes its login. A new QR code appears here to scan.', { ok: 'Unlink', danger: true }))) return
    await api('/api/whatsapp/relink', { method: 'POST', body: {} }).catch((e) => toast(e.message, true))
    toast('Unlinked. Scan the new QR.')
  }
  act('sync').onclick = () => busy(act('sync'), async () => {
    const r = await api('/api/chats/sync', { method: 'POST', body: {} })
    toast(`Synced ${r.groups} groups`)
  })
  act('join').onclick = async () => {
    const link = await promptSheet('Join a group', '', { placeholder: 'https://chat.whatsapp.com/…', ok: 'Join', max: 300 })
    if (!link) return
    try {
      const c = await api('/api/groups/join', { method: 'POST', body: { link } })
      toast(`Joined ${c.name || c.chat_id}`)
    } catch (e) {
      toast(e.message, true)
    }
  }
}
function paintHero(el, s, wa) {
  const h = $('#wa-hero', el)
  if (!h) return
  h.innerHTML = `<div class="hero-top"><span class="orb ${wa[0]}"><span>📱</span></span><div><h2>${esc(wa[1])}</h2><p>${s.me ? esc(s.me.name || s.me.id) : s.lastError ? esc(s.lastError) : 'Not linked yet'}</p></div></div>
    ${s.qr ? `<div class="qr-box"><img src="${s.qr}" alt="QR code" /><p>On your phone: WhatsApp → Linked devices → Link a device</p></div>` : ''}`
}
export function onStatus(s, el) {
  if ($('#wa-hero', el)) paintHero(el, s, WA_LABEL[s.whatsapp] || ['warn', s.whatsapp])
}

// ---------- custom secrets ----------
function renderCustom(el) {
  const list = store.settings.custom
  el.innerHTML = `${header('Custom secrets', { back: '#/settings', sub: 'Values you want kept on the server. Shown masked.' })}
    ${group('', list.map((c) => `<div class="row"><span class="ico gray">🗝️</span><span class="row-main"><span class="row-title mono">${esc(c.key)}</span><span class="row-sub" data-val="${esc(c.key)}">${esc(c.value)}</span></span><button class="icon-btn" data-reveal="${esc(c.key)}" aria-label="Show">👁</button><button class="icon-btn" data-del="${esc(c.key)}" aria-label="Delete">✕</button></div>`).join('') || empty('🗝️', 'None yet.'))}
    <button class="btn primary wide big" id="add">＋ Add a secret</button>`
  $$('[data-reveal]', el).forEach((b) => (b.onclick = async () => {
    try {
      const r = await api(`/api/settings/${enc(b.dataset.reveal)}/reveal`)
      $(`[data-val="${b.dataset.reveal}"]`, el).textContent = r.value
    } catch (e) {
      toast(e.message, true)
    }
  }))
  $$('[data-del]', el).forEach((b) => (b.onclick = async () => {
    if (!(await confirmSheet('Delete this secret?', esc(b.dataset.del), { ok: 'Delete', danger: true }))) return
    await api(`/api/settings/${enc(b.dataset.del)}`, { method: 'DELETE' }).catch((e) => toast(e.message, true))
    await loadSettings()
    renderCustom(el)
  }))
  $('#add', el).onclick = async () => {
    const key = await promptSheet('Name', '', { placeholder: 'MY_SECRET', max: 64, ok: 'Next' })
    if (!key) return
    const value = await promptSheet(key, '', { type: 'password', placeholder: 'Value', max: 20000 })
    if (value == null) return
    try {
      await api('/api/settings', { method: 'PUT', body: { [key.trim()]: value } })
      haptic(10)
      toast('Saved')
      await loadSettings()
      renderCustom(el)
    } catch (e) {
      toast(e.message, true)
    }
  }
}
