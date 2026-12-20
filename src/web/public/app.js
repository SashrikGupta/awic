// AWIC dashboard: vanilla JS, no build step.
const $ = (s, el = document) => el.querySelector(s)
const $$ = (s, el = document) => [...el.querySelectorAll(s)]
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const enc = encodeURIComponent
const MB = 1024 * 1024
const fmtMB = (b) => (b >= 1024 * MB ? `${(b / 1024 / MB).toFixed(2)} GB` : `${(b / MB).toFixed(0)} MB`)
const fmtTime = (sec) => (sec ? new Date(sec * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) : '—')
const fmtIso = (iso) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

let state = { tab: 'dashboard', chats: [], status: null, settings: null, schedKind: 'prompt' }
let pollTimer = null

// ---------- api ----------
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  if (res.status === 401 && path !== '/login') {
    showLogin()
    throw new Error('Please log in')
  }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}

function toast(msg, err = false) {
  const t = document.createElement('div')
  t.className = `toast${err ? ' err' : ''}`
  t.textContent = msg
  $('#toasts').append(t)
  setTimeout(() => t.remove(), err ? 6000 : 3000)
}

async function busy(btn, fn) {
  const label = btn?.innerHTML
  if (btn) { btn.disabled = true; btn.innerHTML = '…' }
  try { return await fn() } catch (e) { toast(e.message, true) } finally { if (btn) { btn.disabled = false; btn.innerHTML = label } }
}

function modal(title, html) {
  $('#modal-title').textContent = title
  $('#modal-body').innerHTML = html
  $('#modal').classList.remove('hidden')
}
$('#modal-close').onclick = () => $('#modal').classList.add('hidden')
$('#modal').onclick = (e) => { if (e.target.id === 'modal') $('#modal').classList.add('hidden') }

// ---------- auth ----------
function showLogin() {
  clearInterval(pollTimer)
  $('#app').classList.add('hidden')
  $('#login').classList.remove('hidden')
  $('#password').focus()
}
async function showApp() {
  $('#login').classList.add('hidden')
  $('#app').classList.remove('hidden')
  await loadChats().catch(() => {})
  switchTab(location.hash.slice(1) || 'dashboard')
  clearInterval(pollTimer)
  pollTimer = setInterval(refreshStatus, 4000)
}
$('#login-form').onsubmit = async (e) => {
  e.preventDefault()
  $('#login-error').textContent = ''
  try {
    await api('/login', { method: 'POST', body: { password: $('#password').value } })
    $('#password').value = ''
    setPasswordVisible(false)
    showApp()
  } catch (err) {
    $('#login-error').textContent = err.message
  }
}
function setPasswordVisible(show) {
  const btn = $('#pw-toggle')
  $('#password').type = show ? 'text' : 'password'
  btn.classList.toggle('on', show)
  btn.setAttribute('aria-pressed', String(show))
  btn.title = show ? 'Hide password' : 'Show password'
  btn.setAttribute('aria-label', btn.title)
}
$('#pw-toggle').onclick = () => {
  setPasswordVisible($('#password').type === 'password')
  $('#password').focus()
}
$('#logout').onclick =async () => { await api('/logout', { method: 'POST', body: {} }).catch(() => {}); showLogin() }

// ---------- tabs ----------
function switchTab(tab) {
  if (!$(`#tab-${tab}`)) tab = 'dashboard'
  state.tab = tab
  location.hash = tab
  $$('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab))
  $$('.tab').forEach((s) => s.classList.toggle('hidden', s.id !== `tab-${tab}`))
  ;({ dashboard: renderDashboard, chats: renderChats, schedules: renderSchedules, playground: renderPlayground, settings: renderSettings })[tab]()
}
$$('#tabs button').forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)))

// ---------- status / dashboard ----------
const WA_LABEL = {
  connected: ['ok', 'WhatsApp connected'], qr: ['warn', 'Waiting for QR scan'], starting: ['warn', 'Starting'],
  connecting: ['warn', 'Connecting'], reconnecting: ['warn', 'Reconnecting'], logged_out: ['bad', 'Logged out'],
  replaced: ['bad', 'Replaced by another instance'], stopped: ['bad', 'Stopped'],
}

async function refreshStatus() {
  try {
    state.status = await api('/api/status')
  } catch { return }
  const [cls, label] = WA_LABEL[state.status.whatsapp] || ['', state.status.whatsapp]
  const pill = $('#wa-pill')
  pill.className = `pill ${cls}`
  pill.textContent = label
  if (state.tab === 'dashboard') paintDashboard()
}

function bar(used, total, label) {
  const pct = total ? Math.min(100, (used / total) * 100) : 0
  const cls = pct > 85 ? 'bad' : pct > 65 ? 'warn' : ''
  return `<div class="bar-label"><span>${label}</span><span>${fmtMB(used)} / ${fmtMB(total)} · ${pct.toFixed(0)}%</span></div><div class="bar ${cls}"><div style="width:${pct}%"></div></div>`
}

function paintDashboard() {
  const s = state.status
  if (!s) return
  const [cls, label] = WA_LABEL[s.whatsapp] || ['', s.whatsapp]
  $('#wa-card').innerHTML = `
    <h3>WhatsApp</h3>
    <span class="pill ${cls}">${esc(label)}</span>
    ${s.qr ? `<div class="qr"><img src="${s.qr}" alt="QR" /><div class="muted small">WhatsApp → Settings → Linked devices → Link a device</div></div>` : ''}
    ${s.me ? `<div class="kv"><span>Number</span><span class="mono">${esc(s.me.id || '—')}</span><span>LID</span><span class="mono">${esc(s.me.lid || '—')}</span><span>Name</span><span>${esc(s.me.name || '—')}</span></div>` : ''}
    ${s.lastError && s.whatsapp !== 'connected' ? `<p class="muted small">Last error: ${esc(s.lastError)}</p>` : ''}
    <div class="row" style="margin-top:14px">
      <button class="btn small" id="wa-reconnect">↻ Reconnect</button>
      <button class="btn small danger" id="wa-relink">Unlink & re-pair</button>
    </div>`
  $('#wa-reconnect').onclick = (e) => busy(e.target, async () => { await api('/api/whatsapp/reconnect', { method: 'POST', body: {} }); toast('Reconnecting…') })
  $('#wa-relink').onclick = (e) => {
    if (!confirm('Log this bot out of WhatsApp and delete its login? You will need to scan a new QR.')) return
    busy(e.target, async () => { await api('/api/whatsapp/relink', { method: 'POST', body: {} }); toast('Unlinked. A new QR will appear here.') })
  }

  const cap = s.today.globalCap
  const by = Object.fromEntries(s.today.byStatus.map((r) => [r.status, r.n]))
  const down = s.agent?.down
  $('#ai-card').innerHTML = `
    <h3>AI today</h3>
    <div class="agent-switch ${down ? 'down' : ''}">
      <span class="pill ${down ? 'bad' : 'ok'}">${down ? `Agent DOWN${s.agent.since ? ` since ${fmtTime(s.agent.since)}` : ''}` : 'Agent up'}</span>
      <button class="btn small ${down ? 'primary' : 'danger'}" id="agent-toggle">${down ? 'Spin up' : 'Spin down'}</button>
    </div>
    <div class="kpi">${s.today.ok} <small>/ ${cap} calls</small></div>
    <div class="bar ${s.today.ok / cap > 0.85 ? 'bad' : ''}"><div style="width:${Math.min(100, (s.today.ok / cap) * 100)}%"></div></div>
    <div class="kv">
      <span>Model</span><span class="mono">${esc(s.model)}</span>
      <span>API key</span><span>${s.aiReady ? '<span class="badge green">set</span>' : '<span class="badge red">missing: add it in Settings</span>'}</span>
      <span>LangSmith</span><span>${s.tracing ? '<span class="badge green">tracing on</span>' : '<span class="badge">off</span>'}</span>
      <span>Images</span><span><span class="badge ${s.imageProvider === 'off' ? '' : 'blue'}">${esc(s.imageProvider)}</span></span>
      <span>Other</span><span class="small muted">${Object.entries(by).filter(([k]) => k !== 'ok').map(([k, n]) => `${k}: ${n}`).join(' · ') || 'no errors'}</span>
    </div>`

  $('#agent-toggle').onclick = (e) => {
    if (!down && !confirm('Spin the agent down? It stops answering everywhere (triggers, replies, AI schedules) until you spin it up. Messages are still saved.')) return
    busy(e.target, async () => {
      await api('/api/agent', { method: 'POST', body: { down: !down } })
      toast(down ? 'Agent is back up' : 'Agent spun down')
      await refreshStatus()
    })
  }

  const r = s.resources
  $('#res-card').innerHTML = `
    <h3>Resources <span class="muted small">(guarded)</span></h3>
    ${bar(r.dataBytes, r.dataBudgetBytes, 'data/ storage')}
    ${bar(r.rssBytes, r.memLimitBytes, 'Memory (RSS)')}
    ${r.disk ? bar(r.disk.used, r.disk.total * 0.5, 'VM disk (vs 50% limit)') : '<p class="muted small">Whole-disk guard runs on the VM only.</p>'}
    <p class="muted small">Up ${Math.floor(s.uptimeSec / 3600)}h ${Math.floor((s.uptimeSec % 3600) / 60)}m</p>`

  $('#events').innerHTML = s.events.length
    ? s.events.map((e) => `<div class="item"><span class="badge ${e.kind === 'cleanup' ? 'amber' : 'red'}">${esc(e.kind)}</span> ${esc(e.text)}<div class="meta">${fmtTime(e.ts)}</div></div>`).join('')
    : '<div class="empty">Nothing yet. Cleanups and memory events show up here and in your self-chat.</div>'
}

const KIND_ICON = { image: ' · 🖼', edit: ' · 🖼 edit', memory: ' · 📝', detect: ' · ✂ tiles' }

async function renderDashboard() {
  await refreshStatus()
  try {
    const u = await api('/api/usage')
    $('#recent-calls').innerHTML = u.recent.length
      ? u.recent.slice(0, 8).map((c) => `<div class="item"><span class="badge ${c.status === 'ok' ? 'green' : 'red'}">${esc(c.status)}</span> <b>${esc(c.chat_name)}</b> · ${esc(c.source)}${KIND_ICON[c.kind] || ''}<div class="meta">${fmtTime(c.ts)}${c.input_tokens != null ? ` · ${c.input_tokens}→${c.output_tokens} tokens` : ''}${c.error ? ` · ${esc(c.error.slice(0, 120))}` : ''}</div>${c.detail ? `<details class="call-detail"><summary>what was sent</summary>${esc(c.detail)}</details>` : ''}</div>`).join('')
      : '<div class="empty">No AI calls yet.</div>'
    $('#usage-table').innerHTML = u.days.length
      ? `<table><tr><th>Day</th><th>Chat</th><th>Calls</th><th>OK</th><th>Tokens in / out</th></tr>${u.days.map((d) => `<tr><td>${d.day}</td><td>${esc(d.chat_name)}</td><td>${d.calls}</td><td>${d.ok}</td><td>${d.input_tokens} / ${d.output_tokens}</td></tr>`).join('')}</table>`
      : '<div class="empty">No usage in the last 7 days.</div>'
  } catch { /* shown via toast elsewhere */ }
}

// ---------- chats ----------
async function loadChats() {
  state.chats = await api('/api/chats')
  return state.chats
}
const chatLabel = (c) => c.name || c.chat_id
function chatOptions(sel, { includeNone = false, onlyEnabled = false, selected = '' } = {}) {
  const list = state.chats.filter((c) => !onlyEnabled || c.enabled)
  sel.innerHTML = (includeNone ? '<option value="">— No chat (just test the AI) —</option>' : '') +
    list.map((c) => `<option value="${esc(c.chat_id)}" ${c.chat_id === selected ? 'selected' : ''}>${c.enabled ? '🟢' : '⚪'} ${esc(chatLabel(c))}</option>`).join('')
}

async function renderChats() {
  await loadChats().catch((e) => toast(e.message, true))
  paintChats()
}
function paintChats() {
  const q = $('#chat-search').value.toLowerCase()
  const only = $('#only-enabled').checked
  const list = state.chats.filter((c) => (!only || c.enabled) && (!q || `${c.name} ${c.chat_id}`.toLowerCase().includes(q)))
  $('#chat-list').innerHTML = list.length
    ? list.map((c) => `
      <div class="chat ${c.enabled ? 'on' : ''}" data-id="${esc(c.chat_id)}">
        <label class="toggle" title="Enable / disable"><input type="checkbox" class="en" ${c.enabled ? 'checked' : ''} /><span></span></label>
        <div class="chat-main" style="min-width:0" title="Open this chat's settings">
          <div class="name">${c.is_self ? '⭐ ' : ''}${esc(chatLabel(c))} ${c.is_group ? '<span class="badge blue">group</span>' : '<span class="badge">direct</span>'}${c.trigger_words ? ` <span class="badge green" title="Own trigger words">⚡ ${esc(c.trigger_words.split(', ')[0])}${c.trigger_words.includes(',') ? ' +' : ''}</span>` : ''}${c.system_prompt ? ' <span class="badge green" title="Own system prompt">🧠 own prompt</span>' : ''}${c.refs ? ` <span class="badge blue" title="Reference images">📚 ${c.refs}</span>` : ''}${c.notes ? ` <span class="badge blue" title="Memory notes">📝 ${c.notes}</span>` : ''}</div>
          <div class="id">${esc(c.chat_id)} · ${c.messages} stored</div>
        </div>
        <div class="controls">
          <select class="mode" title="Who can trigger the bot">
            <option value="owner" ${c.mode === 'owner' ? 'selected' : ''}>Owner only</option>
            <option value="all" ${c.mode === 'all' ? 'selected' : ''}>Everyone</option>
          </select>
          <input class="cap" type="number" min="0" value="${c.daily_cap}" title="Daily AI cap" />
          <button class="btn small primary setup">⚙ Settings</button>
          <button class="btn small lib">📚 Library & memory</button>
          <button class="btn small view">Messages</button>
          <button class="btn small send">Send</button>
          <button class="btn small danger purge">Purge</button>
        </div>
      </div>`).join('')
    : `<div class="empty">${state.chats.length ? 'No chats match.' : 'No chats yet. Connect WhatsApp, then press "Sync groups" or send any message.'}</div>`

  for (const row of $$('.chat')) {
    const id = row.dataset.id
    const patch = async (body) => {
      try {
        const updated = await api(`/api/chats/${enc(id)}`, { method: 'PATCH', body })
        Object.assign(state.chats.find((c) => c.chat_id === id), updated)
        row.classList.toggle('on', !!updated.enabled)
        toast('Saved')
      } catch (e) { toast(e.message, true) }
    }
    $('.en', row).onchange = (e) => patch({ enabled: e.target.checked })
    $('.mode', row).onchange = (e) => patch({ mode: e.target.value })
    $('.cap', row).onchange = (e) => patch({ daily_cap: Number(e.target.value) })
    $('.purge', row).onclick = async () => {
      if (!confirm(`Delete all stored messages and photos for "${chatLabel(state.chats.find((c) => c.chat_id === id))}"?`)) return
      try {
        const r = await api(`/api/chats/${enc(id)}/purge`, { method: 'POST', body: {} })
        toast(`Purged ${r.deleted} messages, ${r.files} files`)
        renderChats()
      } catch (e) { toast(e.message, true) }
    }
    $('.view', row).onclick = () => viewMessages(id)
    $('.lib', row).onclick = () => libraryAndMemory(id)
    $('.send', row).onclick = () => sendPlain(id)
    $('.setup', row).onclick = () => chatSettings(id)
    $('.chat-main', row).onclick = () => chatSettings(id)
  }
}

// Per-chat settings: trigger words + system prompt (empty = global), who can trigger, daily cap.
async function chatSettings(id) {
  const c = state.chats.find((x) => x.chat_id === id)
  if (!c) return
  modal(`⚙ ${chatLabel(c)}`, '<div class="typing"><span></span><span></span><span></span></div>')
  let globalWords = ''
  let globalPrompt = ''
  try {
    state.settings = await api('/api/settings')
    const known = Object.fromEntries(state.settings.known.map((k) => [k.key, k.value]))
    globalWords = known.TRIGGER_WORDS || ''
    globalPrompt = known.SYSTEM_PROMPT || ''
  } catch (e) { toast(e.message, true) }

  $('#modal-body').innerHTML = `
    <form id="chat-settings" class="form chat-settings">
      ${c.enabled ? '' : '<p class="notice">This chat is <b>off</b>. Turn it on in the list for these settings to take effect.</p>'}
      <label>Trigger words
        <input id="cs-words" value="${esc(c.trigger_words || '')}" placeholder="${esc(globalWords)}" autocomplete="off" />
      </label>
      <div class="help">Comma-separated, e.g. <code>@jarvis, hey jarvis</code>. Matched anywhere in a message, any case. Empty = the global ones: <code>${esc(globalWords)}</code></div>

      <label>System prompt
        <textarea id="cs-prompt" rows="9" placeholder="${esc(globalPrompt)}">${esc(c.system_prompt || '')}</textarea>
      </label>
      <div class="help row-help">
        <span>How the bot behaves in this chat: personality, language, length, rules. Empty = the global prompt (shown faded).</span>
        <button type="button" id="cs-copy" class="btn small ghost">Start from the global prompt</button>
      </div>

      <div class="cs-row">
        <label>Who can trigger it
          <select id="cs-mode">
            <option value="owner" ${c.mode === 'owner' ? 'selected' : ''}>Owner only</option>
            <option value="all" ${c.mode === 'all' ? 'selected' : ''}>Everyone</option>
          </select>
        </label>
        <label>AI calls per day
          <input id="cs-cap" type="number" min="0" value="${c.daily_cap}" />
        </label>
      </div>

      <div class="cs-foot">
        <button type="button" id="cs-reset" class="btn ghost">Use global trigger + prompt</button>
        <button class="btn primary">Save</button>
      </div>
    </form>`

  $('#cs-copy').onclick = () => { $('#cs-prompt').value = globalPrompt; $('#cs-prompt').focus() }
  const save = (body, btn, msg) => busy(btn, async () => {
    const updated = await api(`/api/chats/${enc(id)}`, { method: 'PATCH', body })
    Object.assign(c, updated)
    toast(msg)
    $('#modal').classList.add('hidden')
    paintChats()
  })
  $('#cs-reset').onclick = (e) => save({ trigger_words: '', system_prompt: '' }, e.target, 'Back to global trigger + prompt')
  $('#chat-settings').onsubmit = (e) => {
    e.preventDefault()
    save({
      trigger_words: $('#cs-words').value,
      system_prompt: $('#cs-prompt').value,
      mode: $('#cs-mode').value,
      daily_cap: Number($('#cs-cap').value),
    }, $('.cs-foot .primary'), `${chatLabel(c)} saved`)
  }
  $('#cs-words').focus()
}
// ---------- reference library + long-term memory (per chat) ----------

/** Shrink a picked file in the browser (longest side <= max px) and return a JPEG data URL. */
async function shrinkImage(file, max = 1024) {
  if (!file.type.startsWith('image/')) throw new Error('Pick an image file')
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

async function libraryAndMemory(id) {
  const c = state.chats.find((x) => x.chat_id === id)
  if (!c) return
  modal(`📚 ${chatLabel(c)}`, '<div class="typing"><span></span><span></span><span></span></div>')
  let lib, mem
  try {
    ;[lib, mem] = await Promise.all([api(`/api/chats/${enc(id)}/library`), api(`/api/chats/${enc(id)}/memory`)])
  } catch (e) { return toast(e.message, true) }
  c.refs = lib.items.length
  c.notes = mem.notes.length
  const full = lib.items.length >= lib.max
  const pct = Math.min(100, (mem.used / mem.cap) * 100)

  $('#modal-body').innerHTML = `
    <div class="form lib">
      <h4>Reference library <span class="muted small">${lib.items.length} / ${lib.max}</span></h4>
      <div class="help">Images the bot can put into pictures (image-to-image). It never sees them while choosing, only the <b>name</b> and <b>description</b>, so describe exactly what is in each one. For a collage, list every label: <code>A = Rahul (glasses), B = Priya, …</code>. Max ${lib.max}: the photo in a message can be the 4th input.</div>
      ${lib.items.map((r) => `
        <div class="ref-item" data-rid="${r.id}">
          <a href="${r.url}" target="_blank" rel="noopener"><img src="${r.url}" alt="${esc(r.name)}" /></a>
          <div class="ref-fields">
            <input class="ref-name" value="${esc(r.name)}" maxlength="40" />
            <textarea class="ref-desc" rows="3" maxlength="${lib.maxDescription}">${esc(r.description)}</textarea>
            <div class="tiles">${r.tiles.length
              ? `<span class="muted small">Split into ${r.tiles.length} tiles (the bot sends only the ones a picture needs):</span><div class="tile-row">${r.tiles.map((t) => `<a href="${t.url}" target="_blank" rel="noopener" title="${esc(t.label)}"><img src="${t.url}" alt="" /><span>${esc(t.label)}</span></a>`).join('')}</div>`
              : `<span class="muted small">${r.tileError ? `Tile split failed: ${esc(r.tileError)}` : 'Single image (no labelled tiles found): sent whole.'}</span>`}</div>
            <div class="row">
              <label class="btn small ghost file-btn">Replace image<input type="file" accept="image/*" class="ref-file" hidden /></label>
              <button class="btn small ghost ref-tiles" title="Find the labelled people / things again (one AI call)">↻ Split tiles</button>
              <span class="ref-file-name muted small"></span>
              <span style="flex:1"></span>
              <button class="btn small danger ref-del">Delete</button>
              <button class="btn small primary ref-save">Save</button>
            </div>
          </div>
        </div>`).join('') || '<div class="empty">No reference images yet.</div>'}
      ${full ? '' : `
        <form id="ref-add" class="ref-item new">
          <div class="ref-preview"><img alt="" class="hidden" /><span class="muted small">No image</span></div>
          <div class="ref-fields">
            <input id="ref-new-name" placeholder="Name, e.g. people, places, logos" maxlength="40" />
            <textarea id="ref-new-desc" rows="3" maxlength="${lib.maxDescription}" placeholder="What it shows. Collage: each label and who / what it is."></textarea>
            <div class="row">
              <label class="btn small ghost file-btn">Choose image<input type="file" accept="image/*" id="ref-new-file" hidden /></label>
              <span style="flex:1"></span>
              <button class="btn small primary">Add to library</button>
            </div>
          </div>
        </form>`}

      <h4 style="margin-top:18px">Long-term memory <span class="muted small">${mem.used} / ${mem.cap} tokens</span></h4>
      <div class="bar ${pct > 85 ? 'bad' : pct > 65 ? 'warn' : ''}"><div style="width:${pct}%"></div></div>
      <div class="help">Saved only when someone in the chat explicitly asks the bot to remember something ("remember…", "don't forget…", "yaad rakhna…"), and removed when asked to forget. The bot sees all notes in every answer.</div>
      <div class="notes">${mem.notes.map((n) => `
        <div class="note"><span class="badge">${n.id}</span> <span class="note-text">${esc(n.text)}</span>
          <span class="muted small">${esc(n.added_by || '')} · ${fmtTime(n.created_at)}</span>
          <button class="btn small ghost note-del" data-nid="${n.id}" title="Delete">✕</button></div>`).join('') || '<div class="empty">Nothing remembered yet.</div>'}</div>
      <form id="note-add" class="row"><input id="note-new" maxlength="500" placeholder="Add a note yourself" /><button class="btn small">Add</button></form>
    </div>`

  const reload = () => { libraryAndMemory(id); paintChats() }
  for (const item of $$('.ref-item[data-rid]')) {
    const rid = item.dataset.rid
    let image = null
    $('.ref-file', item).onchange = async (e) => {
      try {
        image = await shrinkImage(e.target.files[0])
        $('img', item).src = image
        $('.ref-file-name', item).textContent = 'new image: press Save'
      } catch (err) { toast(err.message, true) }
    }
    $('.ref-save', item).onclick = (e) => busy(e.target, async () => {
      const r = await api(`/api/library/${rid}`, { method: 'PATCH', body: { name: $('.ref-name', item).value, description: $('.ref-desc', item).value, ...(image ? { image } : {}) } })
      toast(r.tileError ? `Saved, but ${r.tileError}` : image ? `Saved${r.tiles.length ? `, ${r.tiles.length} tiles found` : ''}` : 'Saved', !!r.tileError)
      reload()
    })
    $('.ref-tiles', item).onclick = (e) => busy(e.target, async () => {
      const r = await api(`/api/library/${rid}/tiles`, { method: 'POST', body: {} })
      toast(r.tiles.length ? `Found ${r.tiles.length} tiles` : 'No labelled tiles found: the image is sent whole')
      reload()
    })
    $('.ref-del', item).onclick = (e) => {
      if (!confirm(`Delete "${$('.ref-name', item).value}" from the library?`)) return
      busy(e.target, async () => { await api(`/api/library/${rid}`, { method: 'DELETE' }); toast('Deleted'); reload() })
    }
  }
  const add = $('#ref-add')
  if (add) {
    let image = null
    $('#ref-new-file').onchange = async (e) => {
      try {
        image = await shrinkImage(e.target.files[0])
        const img = $('.ref-preview img', add)
        img.src = image
        img.classList.remove('hidden')
        $('.ref-preview span', add).classList.add('hidden')
        if (!$('#ref-new-name').value) $('#ref-new-name').value = e.target.files[0].name.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} _-]/gu, ' ').trim().slice(0, 40)
      } catch (err) { toast(err.message, true) }
    }
    add.onsubmit = (e) => {
      e.preventDefault()
      if (!image) return toast('Choose an image first', true)
      busy($('button.primary', add), async () => {
        const r = await api(`/api/chats/${enc(id)}/library`, { method: 'POST', body: { name: $('#ref-new-name').value, description: $('#ref-new-desc').value, image } })
        toast(r.tileError ? `Added, but ${r.tileError}` : `Added${r.tiles.length ? `: split into ${r.tiles.length} tiles` : ''}`, !!r.tileError)
        reload()
      })
    }
  }
  for (const b of $$('.note-del')) {
    b.onclick = () => busy(b, async () => { await api(`/api/memory/${b.dataset.nid}`, { method: 'DELETE' }); reload() })
  }
  $('#note-add').onsubmit = (e) => {
    e.preventDefault()
    busy($('button', e.target), async () => {
      await api(`/api/chats/${enc(id)}/memory`, { method: 'POST', body: { text: $('#note-new').value } })
      reload()
    })
  }
}

$('#chat-search').oninput = paintChats
$('#only-enabled').onchange = paintChats
$('#sync-groups').onclick = (e) => busy(e.target, async () => { const r = await api('/api/chats/sync', { method: 'POST', body: {} }); toast(`Synced ${r.groups} groups`); await renderChats() })
$('#join-form').onsubmit = (e) => {
  e.preventDefault()
  busy($('button', e.target), async () => {
    const c = await api('/api/groups/join', { method: 'POST', body: { link: $('#join-link').value } })
    toast(`Joined ${c.name || c.chat_id}. It's disabled until you turn it on.`)
    $('#join-link').value = ''
    await renderChats()
  })
}

async function viewMessages(id) {
  const c = state.chats.find((x) => x.chat_id === id)
  modal(chatLabel(c), '<div class="typing"><span></span><span></span><span></span></div>')
  try {
    const msgs = await api(`/api/chats/${enc(id)}/messages?limit=100`)
    $('#modal-body').innerHTML = msgs.length
      ? `<div class="msgs">${msgs.map((m) => `<div class="msg ${m.is_bot ? 'bot' : m.from_me ? 'me' : ''}"><div class="who">${esc(m.is_bot ? 'AWIC' : m.sender_name || (m.from_me ? 'You' : m.sender_jid || ''))} · ${fmtTime(m.ts)}</div>${m.media_type === 'image' ? `📷 ${m.media_path ? '' : '(not stored) '}` : ''}${esc(m.text || '')}</div>`).join('')}</div>`
      : '<div class="empty">No stored messages. Only enabled chats are stored.</div>'
  } catch (e) { $('#modal-body').innerHTML = `<p class="error-text">${esc(e.message)}</p>` }
}

function sendPlain(id) {
  const c = state.chats.find((x) => x.chat_id === id)
  modal(`Send to ${chatLabel(c)}`, `<form id="send-form" class="form"><textarea id="send-text" rows="4" placeholder="Message (the reply prefix is added)"></textarea><button class="btn primary">Send</button></form>`)
  $('#send-text').focus()
  $('#send-form').onsubmit = (e) => {
    e.preventDefault()
    busy($('button', e.target), async () => {
      await api('/api/send', { method: 'POST', body: { chatId: id, text: $('#send-text').value } })
      toast('Sent')
      $('#modal').classList.add('hidden')
    })
  }
}

// ---------- schedules ----------
const PRESETS = [
  ['Every day 9:00', '0 9 * * *'], ['Every day 21:30', '30 21 * * *'], ['Weekdays 10:00', '0 10 * * 1-5'],
  ['Mondays 9:00', '0 9 * * 1'], ['Every 6 hours', '0 */6 * * *'], ['Hourly', '0 * * * *'], ['1st of month', '0 10 1 * *'],
]
$('#cron-presets').innerHTML = PRESETS.map(([l, c]) => `<button type="button" data-c="${c}">${l}</button>`).join('')
$$('#cron-presets button').forEach((b) => (b.onclick = () => { $('#sched-cron').value = b.dataset.c; previewCron() }))
$$('#sched-kind button').forEach((b) => (b.onclick = () => setKind(b.dataset.kind)))
function setKind(kind) {
  state.schedKind = kind
  $$('#sched-kind button').forEach((b) => b.classList.toggle('active', b.dataset.kind === kind))
  $('#sched-text-label').textContent = kind === 'prompt' ? 'Prompt (the AI writes the message)' : 'Message (sent exactly as written)'
  $('#sched-text').placeholder = kind === 'prompt' ? "Share a fun fact about today's date" : 'Good morning everyone ☀️'
}
let previewT
function previewCron() {
  clearTimeout(previewT)
  previewT = setTimeout(async () => {
    const cron = $('#sched-cron').value.trim()
    if (!cron) return ($('#cron-preview').textContent = '')
    try {
      const r = await api('/api/schedules/preview', { method: 'POST', body: { cron } })
      $('#cron-preview').innerHTML = r.error ? `<span class="error-text">${esc(r.error)}</span>` : `Next: ${r.next.map(fmtIso).join(' · ')}`
    } catch { /* ignore */ }
  }, 250)
}
$('#sched-cron').oninput = previewCron

function resetSchedForm() {
  $('#sched-id').value = ''
  $('#sched-name').value = ''
  $('#sched-text').value = ''
  $('#sched-cron').value = ''
  $('#cron-preview').textContent = ''
  $('#sched-form-title').textContent = 'New schedule'
  $('#sched-cancel').classList.add('hidden')
  setKind('prompt')
}
$('#sched-cancel').onclick = resetSchedForm

$('#sched-form').onsubmit = (e) => {
  e.preventDefault()
  const id = $('#sched-id').value
  const body = { chat_id: $('#sched-chat').value, name: $('#sched-name').value, kind: state.schedKind, prompt: $('#sched-text').value, cron: $('#sched-cron').value }
  busy($('button[type=submit]', e.target), async () => {
    await api(id ? `/api/schedules/${id}` : '/api/schedules', { method: id ? 'PATCH' : 'POST', body })
    toast(id ? 'Schedule updated' : 'Schedule created')
    resetSchedForm()
    paintSchedules()
  })
}

async function renderSchedules() {
  await loadChats().catch(() => {})
  const keep = $('#sched-chat').value
  chatOptions($('#sched-chat'), { selected: keep || state.chats.find((c) => c.enabled)?.chat_id })
  paintSchedules()
}
async function paintSchedules() {
  let list
  try { list = await api('/api/schedules') } catch (e) { return toast(e.message, true) }
  $('#sched-list').innerHTML = list.length
    ? list.map((s) => `
      <div class="sched" data-id="${s.id}">
        <div class="sched-head">
          <label class="toggle"><input type="checkbox" class="en" ${s.enabled ? 'checked' : ''} /><span></span></label>
          <div class="title">${esc(s.name || (s.kind === 'prompt' ? 'AI prompt' : 'Message'))}</div>
          <span class="badge ${s.kind === 'prompt' ? 'blue' : ''}">${s.kind === 'prompt' ? '🧠 AI' : '💬 fixed'}</span>
          <code>${esc(s.cron)}</code>
        </div>
        <div class="muted small">→ ${esc(s.chat_name || s.chat_id)} ${s.chat_enabled ? '' : '<span class="badge red">chat disabled: will skip</span>'}</div>
        <div class="text">${esc(s.prompt)}</div>
        <div class="muted small">${s.next.length ? `Next: ${s.next.map(fmtIso).join(' · ')}` : 'Paused'}${s.last_run_at ? ` · Last: ${fmtTime(s.last_run_at)} (${esc(s.last_status)})` : ''}</div>
        <div class="row">
          <button class="btn small run">Run now</button>
          <button class="btn small edit">Edit</button>
          <button class="btn small danger del">Delete</button>
        </div>
      </div>`).join('')
    : '<div class="empty">No schedules yet. Create one on the left.</div>'
  for (const el of $$('.sched')) {
    const s = list.find((x) => x.id === Number(el.dataset.id))
    $('.en', el).onchange = async (e) => {
      try { await api(`/api/schedules/${s.id}`, { method: 'PATCH', body: { enabled: e.target.checked } }); toast(e.target.checked ? 'Resumed' : 'Paused'); paintSchedules() } catch (err) { toast(err.message, true); e.target.checked = !e.target.checked }
    }
    $('.run', el).onclick = (e) => busy(e.target, async () => { const r = await api(`/api/schedules/${s.id}/run`, { method: 'POST', body: {} }); toast(`Ran: ${r.status}`, r.status !== 'ok'); paintSchedules() })
    $('.del', el).onclick = async () => { if (!confirm('Delete this schedule?')) return; await api(`/api/schedules/${s.id}`, { method: 'DELETE' }); toast('Deleted'); paintSchedules() }
    $('.edit', el).onclick = () => {
      $('#sched-id').value = s.id
      chatOptions($('#sched-chat'), { selected: s.chat_id })
      $('#sched-name').value = s.name || ''
      $('#sched-text').value = s.prompt
      $('#sched-cron').value = s.cron
      setKind(s.kind)
      previewCron()
      $('#sched-form-title').textContent = `Edit schedule #${s.id}`
      $('#sched-cancel').classList.remove('hidden')
      window.scrollTo({ top: 0, behavior: 'smooth' })
    }
  }
}

// ---------- playground ----------
async function renderPlayground() {
  await loadChats().catch(() => {})
  const keep = $('#pg-chat').value
  chatOptions($('#pg-chat'), { includeNone: true, onlyEnabled: true, selected: keep })
}
$('#pg-form').onsubmit = (e) => {
  e.preventDefault()
  const out = $('#pg-result')
  out.classList.remove('muted')
  out.innerHTML = '<div class="typing"><span></span><span></span><span></span></div>'
  busy($('#pg-run'), async () => {
    try {
      const r = await api('/api/trigger', { method: 'POST', body: { chatId: $('#pg-chat').value || null, prompt: $('#pg-prompt').value, sendToChat: $('#pg-send').checked } })
      const badge = `<span class="badge ${r.status === 'ok' ? 'green' : 'red'}">${esc(r.status)}</span>`
      out.innerHTML = r.status === 'ok'
        ? `${badge}${r.sendError ? ` <span class="badge red">not sent: ${esc(r.sendError)}</span>` : ''}<div style="margin-top:10px"><div class="bubble">${esc(r.text)}</div>${(r.imageUrls?.length ? r.imageUrls : r.imageUrl ? [r.imageUrl] : []).map((u) => `<img src="${u}" alt="generated" />`).join('')}${r.partialError ? `<div class="muted small">${esc(r.partialError)}</div>` : ''}</div>`
        : `${badge}<p class="error-text">${esc(r.error || '')}</p>`
    } catch (err) {
      out.innerHTML = `<p class="error-text">${esc(err.message)}</p>`
    }
  })
}
$('#pg-plain').onclick = (e) => {
  const chatId = $('#pg-chat').value
  if (!chatId) return toast('Pick a chat first', true)
  busy(e.target, async () => { await api('/api/send', { method: 'POST', body: { chatId, text: $('#pg-prompt').value } }); toast('Sent') })
}

// ---------- settings ----------
async function renderSettings() {
  try { state.settings = await api('/api/settings') } catch (e) { return toast(e.message, true) }
  paintSettings()
}

function fieldInput(f) {
  const id = `s-${f.key}`
  if (f.type === 'textarea') return `<textarea id="${id}" rows="7">${esc(f.value)}</textarea>`
  if (f.type === 'bool') return `<label class="toggle"><input id="${id}" type="checkbox" ${f.value ? 'checked' : ''} /><span></span></label>`
  if (f.type === 'select') return `<select id="${id}">${f.options.map((o) => `<option ${o === f.value ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`
  if (f.type === 'secret') {
    return `<div class="inline"><input id="${id}" type="password" placeholder="${f.isSet ? esc(f.value) + ' (set: type to replace)' : 'not set'}" autocomplete="off" />
      ${f.isSet ? `<button type="button" class="btn small reveal" data-key="${f.key}" title="Show">👁</button><button type="button" class="btn small danger clear" data-key="${f.key}" title="Delete">🗑</button>` : ''}</div>`
  }
  return `<input id="${id}" type="${f.type === 'number' ? 'number' : 'text'}" value="${esc(f.value)}" ${f.type === 'number' ? 'step="any"' : ''} ${f.min !== undefined ? `min="${f.min}"` : ''} ${f.max !== undefined ? `max="${f.max}"` : ''} />`
}

function paintSettings() {
  const { known, custom } = state.settings
  const groups = {}
  for (const f of known) (groups[f.group] ||= []).push(f)
  const ICON = { 'AI model': '🧠', 'LangSmith tracing': '🛰', 'Image generation': '🖼', 'Bot behaviour': '💬', Limits: '⏱', Storage: '💾', 'Resource guard': '🛡' }
  $('#settings-groups').innerHTML = Object.entries(groups).map(([g, fields]) => `
    <form class="card sgroup" data-group="${esc(g)}">
      <h3>${ICON[g] || '⚙'} ${esc(g)}</h3>
      ${fields.map((f) => `
        <div class="field" data-key="${f.key}" data-type="${f.type}">
          <div class="label">${esc(f.label)} <code class="muted">${f.key}</code>${f.type !== 'secret' && f.isSet ? ` <button type="button" class="btn small ghost reset" data-key="${f.key}" title="Reset to default">↺</button>` : ''}</div>
          ${fieldInput(f)}
          ${f.help ? `<div class="help">${esc(f.help)}</div>` : ''}
        </div>`).join('')}
      <div class="group-foot"><button class="btn primary">Save ${esc(g)}</button></div>
    </form>`).join('') + `
    <div class="card">
      <h3>🔑 Custom keys & secrets</h3>
      <p class="muted small">Store any extra API key here for later. It's saved in the database and never written to logs.</p>
      <div class="list">${custom.length ? custom.map((c) => `<div class="item row"><code style="flex:1">${esc(c.key)}</code><span class="muted mono">${esc(c.value)}</span><button class="btn small reveal" data-key="${esc(c.key)}">👁</button><button class="btn small danger clear" data-key="${esc(c.key)}">🗑</button></div>`).join('') : '<div class="empty">No custom keys.</div>'}</div>
      <form id="custom-form" class="row" style="margin-top:12px">
        <input id="custom-key" placeholder="KEY_NAME" style="max-width:200px" />
        <input id="custom-val" type="password" placeholder="value" />
        <button class="btn primary">Add</button>
      </form>
    </div>`

  // dirty tracking
  for (const inp of $$('#settings-groups .field input, #settings-groups .field textarea, #settings-groups .field select')) {
    inp.addEventListener('input', () => inp.classList.add('dirty'))
    inp.addEventListener('change', () => inp.classList.add('dirty'))
  }
  for (const form of $$('.sgroup')) {
    form.onsubmit = (e) => {
      e.preventDefault()
      const body = {}
      for (const fld of $$('.field', form)) {
        const inp = $('input, textarea, select', fld)
        if (!inp.classList.contains('dirty')) continue
        if (fld.dataset.type === 'secret' && !inp.value) continue
        body[fld.dataset.key] = fld.dataset.type === 'bool' ? inp.checked : inp.value
      }
      if (!Object.keys(body).length) return toast('Nothing changed')
      busy($('.group-foot button', form), async () => {
        state.settings = await api('/api/settings', { method: 'PUT', body })
        toast(`${form.dataset.group} saved`)
        paintSettings()
      })
    }
  }
  for (const b of $$('#settings-groups .reveal')) {
    b.onclick = async () => {
      try {
        const { value } = await api(`/api/settings/${enc(b.dataset.key)}/reveal`)
        modal(b.dataset.key, `<input class="mono" value="${esc(value)}" readonly onclick="this.select()" />`)
      } catch (e) { toast(e.message, true) }
    }
  }
  for (const b of $$('#settings-groups .clear, #settings-groups .reset')) {
    b.onclick = async () => {
      if (b.classList.contains('clear') && !confirm(`Delete ${b.dataset.key}?`)) return
      try { state.settings = await api(`/api/settings/${enc(b.dataset.key)}`, { method: 'DELETE' }); toast('Done'); paintSettings() } catch (e) { toast(e.message, true) }
    }
  }
  $('#custom-form').onsubmit = (e) => {
    e.preventDefault()
    const key = $('#custom-key').value.trim()
    busy($('button', e.target), async () => {
      state.settings = await api('/api/settings', { method: 'PUT', body: { [key]: $('#custom-val').value } })
      toast(`${key} saved`)
      paintSettings()
    })
  }
}

// ---------- boot ----------
api('/api/status').then(showApp).catch(() => showLogin())
