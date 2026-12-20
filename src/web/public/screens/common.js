// Shared pieces: feature list, settings categories, value editor sheets, API key sections, pickers.
import { $, $$, esc, enc, api, toast, busy, sheet, confirmSheet, haptic, store, ago, loadSettings, saveSettings, chatLabel, loadChats, group, actionRow, plural } from '../lib.js'

// ---------- features ----------
export const FEATURES = [
  { key: 'MEMORY_SUMMARY_ON', icon: '🧠', color: 'violet', title: 'Self-learning summary', sub: 'Folds older chat into a running summary the bot reads', needs: 'gemini' },
  { key: 'STICKER_LEARNING_ON', icon: '🏷️', color: 'pink', title: 'Learn stickers', sub: 'Saves new stickers and learns what they mean', needs: 'gemini' },
  { key: 'STICKER_REPLIES_ON', icon: '😹', color: 'orange', title: 'Reply with stickers', sub: 'One sticker, only when it fits perfectly' },
  { key: 'VOICE_REPLIES_ON', icon: '🎙️', color: 'green', title: 'Voice notes', sub: 'Answers voice notes by voice (ElevenLabs)', needs: 'elevenlabs' },
  { key: 'GROQ_FALLBACK_ON', icon: '🛟', color: 'blue', title: 'Groq backup', sub: 'Answers when every Gemini key fails', needs: 'groq' },
  { key: 'OPENROUTER_FALLBACK_ON', icon: '🪂', color: 'cyan', title: 'OpenRouter backup', sub: 'The last layer, after Groq', needs: 'openrouter' },
]
const PROVIDER_LABEL = { gemini: 'Gemini', groq: 'Groq', openrouter: 'OpenRouter', elevenlabs: 'ElevenLabs', cloudflare: 'Cloudflare', cloudflare_edit: 'Cloudflare (editing)', pollinations: 'Pollinations' }

/** Sub-line for a feature: a warning when its key is missing. */
export function featureSub(f, status) {
  if (f.needs && status && !status.keys?.[f.needs]) return `<span class="warn-text">⚠️ Needs a ${PROVIDER_LABEL[f.needs]} key</span>`
  if (f.key === 'VOICE_REPLIES_ON' && status?.voice?.blocker === 'no_voice') return '<span class="warn-text">⚠️ Pick a voice first</span>'
  return f.sub
}

export async function setFeature(key, on) {
  await saveSettings({ [key]: on })
  if (store.status?.features) store.status.features[key] = on
  toast(`${FEATURES.find((f) => f.key === key)?.title || key} ${on ? 'on' : 'off'}`)
}

// ---------- settings categories (each is its own screen: #/settings/<id>) ----------
export const CATEGORIES = [
  { id: 'features', icon: '✨', color: 'violet', title: 'Features', sub: 'Switch new abilities on and off', keys: FEATURES.map((f) => f.key) },
  { id: 'keys', icon: '🔑', color: 'yellow', title: 'API keys', sub: 'Every provider, rotating on errors', providers: ['gemini', 'groq', 'openrouter', 'elevenlabs', 'cloudflare', 'cloudflare_edit', 'pollinations'] },
  { id: 'text-model', icon: '💬', color: 'blue', title: 'Text model', sub: 'Gemini model, prompt, reply length', groups: ['AI model'], providers: ['gemini'] },
  { id: 'backup', icon: '🛟', color: 'cyan', title: 'Backup models', sub: 'Groq and OpenRouter fallbacks', keys: ['GROQ_FALLBACK_ON', 'OPENROUTER_FALLBACK_ON'], groups: ['Backup models'], providers: ['groq', 'openrouter'] },
  { id: 'voice', icon: '🎙️', color: 'green', title: 'Voice notes', sub: 'ElevenLabs voice, model and budget', keys: ['VOICE_REPLIES_ON'], groups: ['Voice notes'], providers: ['elevenlabs'] },
  { id: 'images', icon: '🖼️', color: 'pink', title: 'Images', sub: 'Providers, models, daily caps', groups: ['Image generation'], providers: ['cloudflare', 'cloudflare_edit', 'pollinations'] },
  { id: 'learning', icon: '🧠', color: 'violet', title: 'Self-learning', sub: 'Summaries and stickers', keys: ['MEMORY_SUMMARY_ON', 'STICKER_LEARNING_ON', 'STICKER_REPLIES_ON'], groups: ['Self-learning'] },
  { id: 'behaviour', icon: '🤖', color: 'orange', title: 'Bot behaviour', sub: 'Trigger words, history, owner', groups: ['Bot behaviour'] },
  { id: 'limits', icon: '⏱️', color: 'red', title: 'Limits', sub: 'Daily caps and cooldowns', groups: ['Limits'] },
  { id: 'storage', icon: '💾', color: 'gray', title: 'Storage & guard', sub: 'Retention, disk and memory limits', groups: ['Storage', 'Resource guard'] },
  { id: 'tracing', icon: '🔭', color: 'gray', title: 'Tracing', sub: 'LangSmith', groups: ['LangSmith tracing'] },
]

/** Setting definitions for a category, in order. */
export function categorySettings(cat, s = store.settings) {
  const out = []
  for (const k of cat.keys || []) if (s.map[k]) out.push(s.map[k])
  for (const g of cat.groups || []) for (const d of s.known) if (d.group === g && !out.includes(d)) out.push(d)
  return out
}

const short = (v, n = 28) => {
  const t = String(v ?? '')
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** Row for one setting: a switch for bools, otherwise a row that opens the editor. */
export function settingRow(d) {
  const f = FEATURES.find((x) => x.key === d.key)
  if (d.type === 'bool') {
    return `<label class="row" data-key="${esc(d.key)}">${f ? `<span class="ico ${f.color}">${f.icon}</span>` : ''}<span class="row-main"><span class="row-title">${esc(f?.title || d.label)}</span>${d.help || f ? `<span class="row-sub">${f ? featureSub(f, store.status) : esc(d.help)}</span>` : ''}</span><span class="switch"><input type="checkbox" ${d.value ? 'checked' : ''} /><span></span></span></label>`
  }
  let value = d.type === 'secret' ? d.value || 'Not set' : d.type === 'textarea' ? (d.isDefault ? 'Default' : 'Custom') : d.value === '' ? 'Default' : d.value
  if (d.key === 'ELEVENLABS_VOICE_ID' && d.value) value = store.voiceNames?.[d.value] || d.value
  return `<button type="button" class="row" data-edit="${esc(d.key)}"><span class="row-main"><span class="row-title">${esc(d.label)}</span>${d.help ? `<span class="row-sub">${esc(d.help)}</span>` : ''}</span><span class="row-value">${esc(short(value, 22))}</span><span class="chev">›</span></button>`
}

/** Wire setting rows inside el. onSaved() repaints. */
export function wireSettingRows(el, onSaved) {
  for (const r of $$('label.row[data-key]', el)) {
    const input = $('input', r)
    input.onchange = async () => {
      haptic()
      try {
        await saveSettings({ [r.dataset.key]: input.checked })
        if (store.status?.features && r.dataset.key in store.status.features) store.status.features[r.dataset.key] = input.checked
        toast(input.checked ? 'Turned on' : 'Turned off')
      } catch (e) {
        input.checked = !input.checked
        toast(e.message, true)
      }
    }
  }
  for (const b of $$('[data-edit]', el)) b.onclick = () => editSetting(store.settings.map[b.dataset.edit], onSaved)
}

/** Bottom-sheet editor for one setting. */
export function editSetting(d, onSaved = () => {}) {
  if (d.key === 'ELEVENLABS_VOICE_ID') return pickVoice(onSaved)
  const isNum = d.type === 'number'
  const ranged = isNum && d.min !== undefined && d.max !== undefined
  const step = isNum && d.max - d.min <= 2 ? 0.1 : 1
  let field
  if (d.type === 'select') {
    field = `<div class="options">${d.options.map((o) => `<button type="button" class="option ${o === d.value ? 'on' : ''}" data-o="${esc(o)}"><span>${esc(o)}</span><span class="check">✓</span></button>`).join('')}</div>`
  } else if (d.type === 'textarea') {
    field = `<textarea id="ed-v" rows="10">${esc(d.value)}</textarea>`
  } else if (ranged) {
    field = `<div class="range-wrap"><input id="ed-r" type="range" min="${d.min}" max="${d.max}" step="${step}" value="${d.value}" /><input id="ed-v" type="number" min="${d.min}" max="${d.max}" step="${step}" value="${d.value}" /></div><p class="help">From ${d.min} to ${d.max}. Default ${esc(d.default)}.</p>`
  } else {
    const type = d.type === 'secret' ? 'password' : d.type === 'url' ? 'url' : isNum ? 'number' : 'text'
    field = `<input id="ed-v" type="${type}" value="${d.type === 'secret' ? '' : esc(d.value)}" placeholder="${esc(d.type === 'secret' ? (d.value ? `Saved (${d.value}). Paste to replace` : 'Paste the key') : d.default ?? '')}" autocomplete="off" />`
  }
  const canReset = d.isSet
  return sheet(esc(d.label), `${d.help ? `<p class="sheet-text">${esc(d.help)}</p>` : ''}${field}
    <div class="sheet-actions ${canReset ? '' : 'one'}" style="margin-top:16px">${canReset ? `<button class="btn ghost" data-reset>${d.type === 'secret' ? 'Remove' : 'Reset to default'}</button>` : ''}${d.type === 'select' ? '' : '<button class="btn primary" data-save>Save</button>'}</div>`, (el, close) => {
    const save = async (value) => {
      try {
        await saveSettings({ [d.key]: value })
        haptic(10)
        toast('Saved')
        close(true)
        onSaved()
      } catch (e) {
        toast(e.message, true)
      }
    }
    $$('[data-o]', el).forEach((b) => (b.onclick = () => save(b.dataset.o)))
    const r = $('#ed-r', el)
    const v = $('#ed-v', el)
    if (r) {
      r.oninput = () => (v.value = r.value)
      v.oninput = () => (r.value = v.value)
    }
    const saveBtn = $('[data-save]', el)
    if (saveBtn) saveBtn.onclick = () => busy(saveBtn, () => save(v.value))
    v?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && v.tagName === 'INPUT') saveBtn?.click()
    })
    const reset = $('[data-reset]', el)
    if (reset) {
      reset.onclick = () => busy(reset, async () => {
        await api(`/api/settings/${enc(d.key)}`, { method: 'DELETE' })
        await loadSettings()
        toast(d.type === 'secret' ? 'Removed' : 'Back to default')
        close(true)
        onSaved()
      })
    }
    if (v && v.type !== 'range' && d.type !== 'textarea') setTimeout(() => v.focus(), 280)
  })
}

// ---------- voice picker / test ----------
export async function pickVoice(onSaved = () => {}) {
  return sheet('Voice', '<div class="skeleton-list" style="margin-top:0"><div></div><div></div></div>', async (el, close) => {
    const body = $('.sheet-body', el)
    let r
    try {
      r = await api('/api/voice/voices')
    } catch (e) {
      body.innerHTML = `<p class="sheet-text">${esc(e.message)}</p><p class="help">Add an ElevenLabs key first (Settings → Voice notes), or paste a voice ID below.</p>${manual('')}`
      wireManual()
      return
    }
    store.voiceNames = Object.fromEntries(r.voices.map((v) => [v.voice_id, v.name]))
    let audio = null
    body.innerHTML = `<p class="sheet-text">ElevenLabs' default voices: they work with every key, also on free plans, and speak Hindi on eleven_v3. ▶ plays the sample (free).</p>
      <div class="options">${r.voices.map((v) => `<div class="option voice ${v.voice_id === r.selected ? 'on' : ''}" data-v="${esc(v.voice_id)}">
        ${v.preview_url ? `<button type="button" class="icon-btn" data-play="${esc(v.preview_url)}">▶</button>` : ''}
        <span class="row-main"><span class="row-title">${esc(v.name)}</span><span class="row-sub">${esc(Object.values(v.labels || {}).slice(0, 3).join(' · ') || v.category || '')}</span></span><span class="check">✓</span></div>`).join('') || '<p class="muted">No voices in this account yet.</p>'}</div>${manual(r.selected)}`
    $$('[data-play]', body).forEach((b) => (b.onclick = (e) => {
      e.stopPropagation()
      audio?.pause()
      audio = new Audio(b.dataset.play)
      audio.play()
    }))
    $$('[data-v]', body).forEach((o) => (o.onclick = () => save(o.dataset.v)))
    wireManual()

    function manual(v) {
      return `<details class="detail" style="margin-top:12px"><summary>Paste a voice ID</summary><div style="display:flex;gap:8px;margin-top:8px"><input id="vid" value="${esc(v || '')}" placeholder="Voice ID" /><button class="btn primary" id="vid-save">Save</button></div></details>`
    }
    function wireManual() {
      const b = $('#vid-save', body)
      if (b) b.onclick = () => save($('#vid', body).value.trim())
    }
    async function save(id) {
      audio?.pause()
      try {
        await saveSettings({ ELEVENLABS_VOICE_ID: id })
        haptic(10)
        toast('Voice saved')
        close(true)
        onSaved()
      } catch (e) {
        toast(e.message, true)
      }
    }
  })
}

export function testVoice() {
  const model = store.settings?.map.ELEVENLABS_MODEL?.value || 'eleven_v3'
  return sheet('Test voice', `<p class="sheet-text">Speaks a sample with your voice. It counts toward today's voice budget.</p>
    <textarea id="vt-text" rows="3">नमस्ते! मैं AWIC हूँ [excited] aaj kya plan hai?</textarea>
    <div class="seg" id="vt-model" style="margin:12px 0">${['eleven_v3', 'eleven_v4', 'eleven_multilingual_v2'].map((m) => `<button type="button" data-m="${m}" class="${m === model ? 'on' : ''}">${m.replace('eleven_', '').replace('multilingual_', '')}</button>`).join('')}</div>
    <div id="vt-out"></div>
    <div class="sheet-actions one"><button class="btn primary big" id="vt-go">▶ Speak</button></div>`, (el) => {
    let m = model
    $$('#vt-model button', el).forEach((b) => (b.onclick = () => {
      m = b.dataset.m
      $$('#vt-model button', el).forEach((x) => x.classList.toggle('on', x === b))
    }))
    $('#vt-go', el).onclick = () => busy($('#vt-go', el), async () => {
      const res = await api('/api/voice/test', { method: 'POST', body: { text: $('#vt-text', el).value, model: m }, raw: true })
      const url = URL.createObjectURL(await res.blob())
      $('#vt-out', el).innerHTML = `<audio controls autoplay src="${url}" style="width:100%;margin-bottom:12px"></audio><p class="help">${res.headers.get('x-voice-seconds') || '?'} s · ${esc(m)}</p>`
      hooks2.refresh?.()
    })
  })
}
const hooks2 = {}
export const setStatusRefresh = (fn) => (hooks2.refresh = fn)

// ---------- API key sections ----------
const keyDot = (k) => (!k.enabled ? '' : k.last_error_at && (!k.last_ok_at || k.last_error_at > k.last_ok_at) ? 'bad' : k.last_ok_at ? 'ok' : 'warn')
const keySub = (k) => {
  if (!k.enabled) return 'Off: skipped by rotation'
  if (k.last_error_at && (!k.last_ok_at || k.last_error_at > k.last_ok_at)) return `Error ${ago(k.last_error_at)}: ${esc(short(k.last_error, 60))}`
  if (k.last_ok_at) return `Worked ${ago(k.last_ok_at)}`
  return 'Not used yet'
}

/** HTML for the key sections of some providers (data from /api/keys). */
export function keySections(all, providers) {
  return providers.map((pid) => {
    const p = all.find((x) => x.id === pid)
    if (!p) return ''
    const rows = p.keys.map((k, i) => `<button type="button" class="row" data-kid="${k.id}"><span class="ico ${k.enabled ? 'yellow' : 'gray'}">🔑</span><span class="row-main"><span class="row-title"><span class="dot ${keyDot(k)}" style="display:inline-block;margin-right:7px"></span>${esc(k.label)}${i === 0 && p.keys.length > 1 ? ' <span class="chip accent">first</span>' : ''}</span><span class="row-sub">${esc(k.masked)}${k.account_id ? (p.pair ? ` · acct …${esc(k.account_id.slice(-4))}` : ` · ${esc(k.account_id)}`) : ''} · ${keySub(k)}</span></span><span class="chev">›</span></button>`).join('')
    return group(`${esc(p.label)} keys`, rows + actionRow({ action: `add:${pid}`, icon: '＋', color: 'green', title: 'Add a key', chevron: false }), `${esc(p.help)}${p.keys.length > 1 ? ' Keys are tried in this order, starting from the last one that worked.' : ''}`)
  }).join('')
}

/** Wire key rows and add buttons. reload() repaints. */
export function wireKeys(el, all, reload) {
  for (const b of $$('[data-kid]', el)) {
    const k = all.flatMap((p) => p.keys).find((x) => x.id === Number(b.dataset.kid))
    b.onclick = () => keySheet(k, all.find((p) => p.id === k.provider), reload)
  }
  for (const b of $$('[data-action^="add:"]', el)) b.onclick = () => addKeySheet(all.find((p) => p.id === b.dataset.action.slice(4)), reload)
}

function addKeySheet(p, reload) {
  return sheet(`Add ${esc(p.label)} key`, `<p class="sheet-text">${esc(p.help)}</p>
    ${p.pair ? '<label class="field"><span>Account ID</span><input id="k-acc" autocomplete="off" /></label>' : ''}
    <label class="field"><span>${p.pair ? 'API token' : 'API key'}</span><input id="k-secret" type="password" autocomplete="off" placeholder="Paste it here" /></label>
    <label class="field"><span>Label (optional)</span><input id="k-label" maxlength="60" placeholder="e.g. Personal account" /></label>
    <div class="sheet-actions one"><button class="btn primary big" id="k-add">Add and test</button></div>`, (el, close) => {
    setTimeout(() => $(p.pair ? '#k-acc' : '#k-secret', el)?.focus(), 280)
    $('#k-add', el).onclick = () => busy($('#k-add', el), async () => {
      const k = await api('/api/keys', { method: 'POST', body: { provider: p.id, secret: $('#k-secret', el).value, label: $('#k-label', el).value, account_id: $('#k-acc', el)?.value } })
      const t = await api(`/api/keys/${k.id}/test`, { method: 'POST', body: {} })
      toast(t.ok === false ? `Added, but the test failed: ${t.message}` : `Added. ${t.message}`, t.ok === false)
      close(true)
      reload()
    })
  })
}

function keySheet(k, p, reload) {
  const idx = p.keys.findIndex((x) => x.id === k.id)
  return sheet(esc(k.label), `<p class="sheet-text mono">${esc(k.masked)}${k.account_id ? ` · account ${esc(k.account_id)}` : ''}<br>${keySub(k)}</p>
    <div class="group-card" style="margin-bottom:14px">
      <label class="row" data-key="enabled"><span class="row-main"><span class="row-title">Use this key</span><span class="row-sub">Off = rotation skips it</span></span><span class="switch"><input type="checkbox" ${k.enabled ? 'checked' : ''} /><span></span></span></label>
      ${actionRow({ action: 'test', icon: '🧪', color: 'green', title: 'Test now', sub: 'A free check call', chevron: false })}
      ${actionRow({ action: 'rename', icon: '✏️', color: 'blue', title: 'Rename', chevron: false })}
      ${idx > 0 ? actionRow({ action: 'up', icon: '↑', color: 'gray', title: 'Move up', chevron: false }) : ''}
      ${idx < p.keys.length - 1 ? actionRow({ action: 'down', icon: '↓', color: 'gray', title: 'Move down', chevron: false }) : ''}
      ${actionRow({ action: 'delete', icon: '🗑', color: 'red', title: 'Delete key', danger: true, chevron: false })}
    </div><div id="k-out"></div>`, (el, close) => {
    const act = (a) => $(`[data-action="${a}"]`, el)
    $('label.row input', el).onchange = async (e) => {
      haptic()
      try {
        await api(`/api/keys/${k.id}`, { method: 'PATCH', body: { enabled: e.target.checked } })
        toast(e.target.checked ? 'Key on' : 'Key off')
        reload()
      } catch (err) {
        e.target.checked = !e.target.checked
        toast(err.message, true)
      }
    }
    act('test').onclick = () => busy(act('test'), async () => {
      const t = await api(`/api/keys/${k.id}/test`, { method: 'POST', body: {} })
      haptic(t.ok === false ? 40 : 12)
      $('#k-out', el).innerHTML = `<p class="${t.ok === false ? 'error-text' : 'ok-text'}">${t.ok === false ? '⚠️' : '✓'} ${esc(t.message)}</p>`
      reload()
    })
    act('rename').onclick = async () => {
      close()
      const name = await promptSheet('Rename key', k.label, { max: 60 })
      if (name == null) return
      try {
        await api(`/api/keys/${k.id}`, { method: 'PATCH', body: { label: name } })
        reload()
      } catch (e) {
        toast(e.message, true)
      }
    }
    for (const dir of ['up', 'down']) {
      const b = act(dir)
      if (b) b.onclick = () => busy(b, async () => {
        await api(`/api/keys/${k.id}/move`, { method: 'POST', body: { dir: dir === 'up' ? -1 : 1 } })
        close(true)
        reload()
      })
    }
    act('delete').onclick = async () => {
      close()
      if (!(await confirmSheet('Delete this key?', `${esc(k.label)} (${esc(k.masked)}) is removed from the ${esc(p.label)} pool.`, { ok: 'Delete', danger: true }))) return
      try {
        await api(`/api/keys/${k.id}`, { method: 'DELETE' })
        toast('Key deleted')
        reload()
      } catch (e) {
        toast(e.message, true)
      }
    }
  })
}

// ---------- small sheets ----------
export function promptSheet(title, value = '', { max = 500, multiline = false, placeholder = '', help = '', ok = 'Save', type = 'text' } = {}) {
  return sheet(esc(title), `${help ? `<p class="sheet-text">${help}</p>` : ''}${multiline ? `<textarea id="p-v" rows="8" maxlength="${max}" placeholder="${esc(placeholder)}">${esc(value)}</textarea>` : `<input id="p-v" type="${type}" maxlength="${max}" value="${esc(value)}" placeholder="${esc(placeholder)}" />`}<div class="sheet-actions" style="margin-top:14px"><button class="btn ghost" data-c>Cancel</button><button class="btn primary" data-ok>${ok}</button></div>`, (el, close) => {
    const v = $('#p-v', el)
    setTimeout(() => v.focus(), 280)
    $('[data-c]', el).onclick = () => close(null)
    $('[data-ok]', el).onclick = () => close(v.value)
    v.onkeydown = (e) => {
      if (e.key === 'Enter' && !multiline) close(v.value)
    }
  })
}

export function optionSheet(title, options, selected) {
  return sheet(esc(title), `<div class="options">${options.map((o) => `<button type="button" class="option ${o.value === selected ? 'on' : ''}" data-o="${esc(o.value)}"><span class="row-main"><span class="row-title">${o.label}</span>${o.sub ? `<span class="row-sub">${o.sub}</span>` : ''}</span><span class="check">✓</span></button>`).join('')}</div>`, (el, close) => {
    $$('[data-o]', el).forEach((b) => (b.onclick = () => {
      haptic()
      close(b.dataset.o)
    }))
  })
}

/** Pick a chat. includeNone adds "No chat". Resolves with chat_id, '' (none) or null (cancelled). */
export async function pickChat(selected, { includeNone = false, onlyEnabled = false, title = 'Choose a chat' } = {}) {
  if (!store.chats.length) await loadChats().catch(() => {})
  const list = store.chats.filter((c) => !onlyEnabled || c.enabled)
  const opts = [...(includeNone ? [{ value: '', label: 'No chat', sub: 'Just test the AI' }] : []), ...list.map((c) => ({ value: c.chat_id, label: `${c.enabled ? '🟢' : '⚪'} ${esc(chatLabel(c))}`, sub: c.is_group ? 'Group' : 'Direct' }))]
  if (!opts.length) {
    toast('No chats yet', true)
    return null
  }
  return optionSheet(title, opts, selected)
}

export const countText = (n, word) => plural(n, word)
