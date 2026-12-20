// Chats: list (#/chats), chat page (#/chats/<id>) and its pages: memory, stickers, library, messages.
import { $, $$, esc, enc, api, store, toast, busy, header, group, linkRow, actionRow, empty, avatar, loadChats, chatLabel, loadSettings, fmtTime, ago, haptic, confirmSheet, sheet, shrinkImage, plural, loading } from '../lib.js'
import { promptSheet, optionSheet } from './common.js'

let filter = 'all'
let query = ''

export async function render(el, params) {
  const [id, page] = params
  if (!id) return renderList(el)
  await loadChats()
  const c = store.chats.find((x) => x.chat_id === id)
  if (!c) {
    el.innerHTML = `${header('Chat', { back: '#/chats' })}${empty('🤷', 'This chat is gone.')}`
    return
  }
  if (!page) return renderChat(el, c)
  const pages = { memory: renderMemory, stickers: renderStickers, library: renderLibrary, messages: renderMessages }
  return (pages[page] || renderChat)(el, c)
}

// ---------- list ----------
async function renderList(el) {
  await loadChats()
  el.innerHTML = `${header('Chats', { actions: '<button class="icon-btn" id="sync" aria-label="Sync groups">⟳</button><button class="icon-btn" id="join" aria-label="Join a group">＋</button>' })}
    <div class="search"><input id="q" placeholder="Search" value="${esc(query)}" autocomplete="off" /></div>
    <div class="seg" id="filter">${[['all', 'All'], ['on', 'Active'], ['groups', 'Groups'], ['direct', 'Direct']].map(([v, l]) => `<button type="button" data-f="${v}" class="${filter === v ? 'on' : ''}">${l}</button>`).join('')}</div>
    <div id="list"></div>`
  const paint = () => {
    const q = query.toLowerCase()
    const list = store.chats
      .filter((c) => (filter === 'on' ? c.enabled : filter === 'groups' ? c.is_group : filter === 'direct' ? !c.is_group : true))
      .filter((c) => !q || `${c.name} ${c.chat_id}`.toLowerCase().includes(q))
      .sort((a, b) => b.is_self - a.is_self || b.enabled - a.enabled || b.messages - a.messages)
    $('#list', el).innerHTML = list.length
      ? `<div class="group"><div class="group-card">${list.map((c) => `<a class="row chat-row" href="#/chats/${enc(c.chat_id)}">${avatar(chatLabel(c))}<span class="row-main"><span class="row-title">${c.is_self ? '⭐ ' : ''}${esc(chatLabel(c))}</span><span class="row-sub">${c.is_group ? 'Group' : 'Direct'} · ${plural(c.messages, 'message')}${c.notes ? ` · 📝 ${c.notes}` : ''}${c.stickers ? ` · 😹 ${c.stickers}` : ''}${c.has_summary ? ' · 🧠' : ''}</span></span><span class="chip ${c.enabled ? 'ok' : ''}">${c.enabled ? 'On' : 'Off'}</span><span class="chev">›</span></a>`).join('')}</div></div>`
      : empty('💬', store.chats.length ? 'No chats match.' : 'No chats yet. Connect WhatsApp, then tap ⟳ to sync your groups.')
  }
  paint()
  $('#q', el).oninput = (e) => {
    query = e.target.value
    paint()
  }
  $$('#filter button', el).forEach((b) => (b.onclick = () => {
    filter = b.dataset.f
    haptic(5)
    $$('#filter button', el).forEach((x) => x.classList.toggle('on', x === b))
    paint()
  }))
  $('#sync', el).onclick = (e) => busy(e.currentTarget, async () => {
    const r = await api('/api/chats/sync', { method: 'POST', body: {} })
    toast(`Synced ${plural(r.groups, 'group')}`)
    await loadChats()
    paint()
  })
  $('#join', el).onclick = async () => {
    const link = await promptSheet('Join a group', '', { placeholder: 'https://chat.whatsapp.com/…', help: 'Paste an invite link. The group starts switched off.', ok: 'Join', max: 300 })
    if (!link) return
    try {
      const c = await api('/api/groups/join', { method: 'POST', body: { link } })
      toast(`Joined ${c.name || c.chat_id}`)
      await loadChats()
      paint()
    } catch (e) {
      toast(e.message, true)
    }
  }
}

// ---------- chat page ----------
async function renderChat(el, c) {
  if (!store.settings) await loadSettings()
  const g = store.settings.map
  const id = c.chat_id
  const base = `#/chats/${enc(id)}`
  el.innerHTML = `${header(chatLabel(c), { back: '#/chats' })}
    <div class="chat-hero">${avatar(chatLabel(c), 'big')}<div class="badges"><span class="chip">${c.is_group ? 'Group' : 'Direct'}</span>${c.is_self ? '<span class="chip accent">Your self-chat</span>' : ''}<span class="chip ${c.enabled ? 'ok' : ''}" id="state-chip">${c.enabled ? 'Bot active' : 'Bot off'}</span></div></div>
    ${group('', `<label class="row" data-key="enabled"><span class="ico green">⚡</span><span class="row-main"><span class="row-title">Bot active here</span><span class="row-sub">Off: messages are not stored and nobody can trigger it</span></span><span class="switch"><input type="checkbox" ${c.enabled ? 'checked' : ''} /><span></span></span></label>`)}
    ${group('How it behaves here', [
      actionRow({ action: 'mode', icon: '👥', color: 'blue', title: 'Who can trigger it', value: c.mode === 'all' ? 'Everyone' : 'Only you' }),
      actionRow({ action: 'words', icon: '🗣️', color: 'orange', title: 'Trigger words', sub: c.trigger_words ? '' : `Default: ${esc(g.TRIGGER_WORDS.value)}`, value: c.trigger_words ? esc(c.trigger_words) : '' }),
      actionRow({ action: 'prompt', icon: '🎭', color: 'violet', title: 'Personality', sub: c.system_prompt ? esc(c.system_prompt.slice(0, 90)) : 'Uses the global system prompt', value: c.system_prompt ? 'Custom' : 'Default' }),
      actionRow({ action: 'cap', icon: '⏱️', color: 'red', title: 'Answers per day', value: String(c.daily_cap) }),
    ].join(''))}
    ${group('What it knows', [
      linkRow({ href: `${base}/memory`, icon: '🧠', color: 'violet', title: 'Memory', sub: 'Running summary and saved notes', value: `${c.has_summary ? '🧠 ' : ''}${c.notes || ''}` }),
      linkRow({ href: `${base}/stickers`, icon: '😹', color: 'pink', title: 'Stickers', sub: 'Learned from this chat', value: String(c.stickers || 0) }),
      linkRow({ href: `${base}/library`, icon: '📚', color: 'cyan', title: 'Reference images', sub: 'Faces and things for image edits', value: String(c.refs || 0) }),
    ].join(''))}
    ${group('', [
      linkRow({ href: `${base}/messages`, icon: '💬', color: 'green', title: 'Messages', sub: `${plural(c.messages, 'message')} stored`, value: '' }),
      actionRow({ action: 'purge', icon: '🗑', color: 'red', title: 'Delete stored messages', sub: 'Messages, photos and learned stickers of this chat', danger: true, chevron: false }),
    ].join(''))}`

  const patch = async (body) => {
    const updated = await api(`/api/chats/${enc(id)}`, { method: 'PATCH', body })
    Object.assign(c, updated)
    haptic(10)
    toast('Saved')
    return updated
  }
  const repaint = () => renderChat(el, c)
  const sw = $('label.row[data-key="enabled"] input', el)
  sw.onchange = async () => {
    haptic()
    try {
      await patch({ enabled: sw.checked })
      $('#state-chip', el).className = `chip ${sw.checked ? 'ok' : ''}`
      $('#state-chip', el).textContent = sw.checked ? 'Bot active' : 'Bot off'
    } catch (e) {
      sw.checked = !sw.checked
      toast(e.message, true)
    }
  }
  const on = (a, fn) => ($(`[data-action="${a}"]`, el).onclick = fn)
  const guard = (fn) => async () => {
    try {
      await fn()
    } catch (e) {
      toast(e.message, true)
    }
  }
  on('mode', guard(async () => {
    const v = await optionSheet('Who can trigger it', [{ value: 'owner', label: 'Only you', sub: 'Your own messages (and the owner IDs)' }, { value: 'all', label: 'Everyone', sub: 'Anyone in the chat who uses a trigger word' }], c.mode)
    if (v) await patch({ mode: v }).then(repaint)
  }))
  on('words', guard(async () => {
    const v = await promptSheet('Trigger words', c.trigger_words || '', { placeholder: g.TRIGGER_WORDS.value, help: `Comma-separated, e.g. <b>@jarvis, hey jarvis</b>. Empty = the global ones.`, max: 500 })
    if (v != null) await patch({ trigger_words: v }).then(repaint)
  }))
  on('prompt', guard(async () => {
    const v = await promptSheet('Personality', c.system_prompt || '', { multiline: true, max: 8000, placeholder: g.SYSTEM_PROMPT.value, help: 'The system prompt for this chat only. Empty = the global one.' })
    if (v != null) await patch({ system_prompt: v }).then(repaint)
  }))
  on('cap', guard(async () => {
    const v = await promptSheet('Answers per day', String(c.daily_cap), { type: 'number', help: 'AI answers this chat may use per day (0 to 500).', max: 3 })
    if (v != null) await patch({ daily_cap: Number(v) }).then(repaint)
  }))
  on('purge', guard(async () => {
    if (!(await confirmSheet('Delete stored messages?', `Every stored message, photo and learned sticker of <b>${esc(chatLabel(c))}</b> is deleted. Settings, notes and the summary stay.`, { ok: 'Delete', danger: true }))) return
    const r = await api(`/api/chats/${enc(id)}/purge`, { method: 'POST', body: {} })
    toast(`Deleted ${plural(r.deleted, 'message')} and ${plural(r.files, 'file')}`)
    await loadChats()
    renderChat(el, store.chats.find((x) => x.chat_id === id) || c)
  }))
}

// ---------- memory: summary + notes ----------
async function renderMemory(el, c) {
  const id = c.chat_id
  const [sum, mem] = await Promise.all([api(`/api/chats/${enc(id)}/summary`), api(`/api/chats/${enc(id)}/memory`)])
  const pct = Math.min(100, (mem.used / mem.cap) * 100)
  el.innerHTML = `${header('Memory', { back: `#/chats/${enc(id)}`, sub: esc(chatLabel(c)) })}
    <div class="group"><div class="group-title">Running summary ${sum.on ? '' : '<span class="chip warn">learning off</span>'}</div>
      ${sum.summary ? `<div class="summary-card">${esc(sum.summary)}</div><div class="group-foot">Updated ${ago(sum.updated_at)}. The bot reads this before every answer.</div>` : `<div class="group-card">${empty('🧠', sum.on ? 'Nothing yet. It is written once older chat piles up past the recent window.' : 'Turn on “Self-learning summary” in Settings → Features to let the bot keep one.')}</div>`}
      <div class="row-actions">
        <button class="btn small" id="s-edit">✏️ ${sum.summary ? 'Edit' : 'Write one'}</button>
        <button class="btn small" id="s-regen">↻ Rebuild</button>
        ${sum.summary ? `<a class="btn small" href="/api/chats/${enc(id)}/summary.md" download>⬇ Download</a><button class="btn small danger" id="s-clear">Clear</button>` : ''}
      </div>
    </div>
    <div class="group"><div class="group-title">Notes · ${mem.used} / ${mem.cap} tokens</div>
      <div class="meter ${pct > 85 ? 'bad' : pct > 65 ? 'warn' : ''}" style="margin:0 4px 12px"><i style="width:${pct}%"></i></div>
      <div class="group-card">${mem.notes.map((n) => `<div class="row"><span class="row-main"><span class="row-title" style="white-space:normal">${esc(n.text)}</span><span class="row-sub">${esc(n.added_by || '')} · ${fmtTime(n.created_at)}</span></span><button class="icon-btn" data-del="${n.id}" aria-label="Delete">✕</button></div>`).join('') || empty('📝', 'Nothing remembered yet. Say “@awic remember …” in the chat.')}
        ${actionRow({ action: 'add-note', icon: '＋', color: 'green', title: 'Add a note', chevron: false })}</div>
      <div class="group-foot">Saved when someone asks the bot to remember (“yaad rakhna…”). The bot sees every note in every answer.</div>
    </div>`
  const reload = () => renderMemory(el, c)
  $('#s-edit', el).onclick = async () => {
    const v = await promptSheet('Summary', sum.summary, { multiline: true, max: sum.max, help: 'What the bot remembers about older chat. Keep it short and factual.' })
    if (v == null) return
    await api(`/api/chats/${enc(id)}/summary`, { method: 'PUT', body: { summary: v } }).then(() => toast('Saved')).catch((e) => toast(e.message, true))
    reload()
  }
  $('#s-regen', el).onclick = (e) => busy(e.currentTarget, async () => {
    if (!(await confirmSheet('Rebuild the summary?', 'Writes it again from the stored messages older than the recent window. One AI call.', { ok: 'Rebuild' }))) return
    await api(`/api/chats/${enc(id)}/summary/regenerate`, { method: 'POST', body: {} })
    toast('Summary rebuilt')
    reload()
  })
  const clear = $('#s-clear', el)
  if (clear) clear.onclick = async () => {
    if (!(await confirmSheet('Clear the summary?', 'The bot forgets the older chat. It can be rebuilt from stored messages.', { ok: 'Clear', danger: true }))) return
    await api(`/api/chats/${enc(id)}/summary`, { method: 'DELETE' }).catch((e) => toast(e.message, true))
    reload()
  }
  $$('[data-del]', el).forEach((b) => (b.onclick = () => busy(b, async () => {
    await api(`/api/memory/${b.dataset.del}`, { method: 'DELETE' })
    haptic()
    reload()
  })))
  $('[data-action="add-note"]', el).onclick = async () => {
    const v = await promptSheet('Add a note', '', { max: 500, placeholder: 'e.g. Rahul is vegetarian', ok: 'Add' })
    if (!v) return
    await api(`/api/chats/${enc(id)}/memory`, { method: 'POST', body: { text: v } }).then(() => toast('Saved')).catch((e) => toast(e.message, true))
    reload()
  }
}

// ---------- stickers ----------
export function stickerGrid(items) {
  return `<div class="grid">${items.map((s) => `<button type="button" class="stk" data-sid="${s.id}"><img src="${s.url}" alt="" loading="lazy" /><div class="m">${esc(s.meaning || 'learning…')}</div></button>`).join('')}</div>`
}

export function wireStickerGrid(el, items, reload) {
  $$('[data-sid]', el).forEach((b) => (b.onclick = () => {
    const s = items.find((x) => x.id === Number(b.dataset.sid))
    sheet('', `<div style="text-align:center"><img src="${s.url}" alt="" style="width:180px;height:180px;object-fit:contain" /></div>
      <h3 style="margin:8px 0 4px">${esc(s.meaning || 'Not learned yet')}</h3>
      <div class="kv" style="margin:10px 0 16px"><span>Feeling</span><span>${esc(s.emotion || '—')}</span><span>Use when</span><span>${esc(s.use_when || '—')}</span><span>Seen</span><span>${plural(s.seen_count || 0, 'time')}</span><span>Sent by bot</span><span>${plural(s.sent_count || 0, 'time')}${s.last_sent ? ` · ${ago(s.last_sent)}` : ''}</span><span>Kind</span><span>${s.source === 'starter' ? 'Starter pack' : 'Learned'}${s.animated ? ' · animated' : ''}</span></div>
      ${s.contexts?.length ? `<div class="group-title">Last used after</div><div class="group-card" style="margin-bottom:14px">${s.contexts.map((t) => `<div class="log-item">${esc(t)}</div>`).join('')}</div>` : ''}
      <div class="sheet-actions one"><button class="btn danger" id="stk-del">Delete sticker</button></div>`, (sh, close) => {
      $('#stk-del', sh).onclick = () => busy($('#stk-del', sh), async () => {
        await api(`/api/stickers/${s.id}`, { method: 'DELETE' })
        toast('Sticker deleted')
        close(true)
        reload()
      })
    })
  }))
}

async function renderStickers(el, c) {
  const id = c.chat_id
  const r = await api(`/api/chats/${enc(id)}/stickers`)
  el.innerHTML = `${header('Stickers', { back: `#/chats/${enc(id)}`, sub: `${esc(chatLabel(c))} · ${r.items.length} / ${r.max}` })}
    ${r.items.length ? stickerGrid(r.items) : empty('😹', store.status?.features?.STICKER_LEARNING_ON ? 'No stickers learned here yet. They appear when people send some.' : 'Turn on “Learn stickers” in Settings → Features.')}`
  wireStickerGrid(el, r.items, () => renderStickers(el, c))
}

// ---------- reference library ----------
async function renderLibrary(el, c) {
  const id = c.chat_id
  const lib = await api(`/api/chats/${enc(id)}/library`)
  el.innerHTML = `${header('Reference images', { back: `#/chats/${enc(id)}`, sub: `${esc(chatLabel(c))} · ${lib.items.length} / ${lib.max}` })}
    <p class="help" style="margin:0 4px 14px">The bot puts these into pictures (image-to-image). It only reads the name and description while choosing, so describe exactly who or what is in each. For a collage list every label: <b>A = Rahul (glasses), B = Priya</b>.</p>
    ${lib.items.map((r) => `<div class="lib-card" data-rid="${r.id}">
      <img class="main" src="${r.url}" alt="" />
      <h3 style="margin:10px 2px 2px">${esc(r.name)}</h3>
      <p class="muted small" style="margin:0 2px;white-space:pre-wrap">${esc(r.description)}</p>
      ${r.tiles.length ? `<div class="tile-row">${r.tiles.map((t) => `<figure><img src="${t.url}" alt="" /><figcaption>${esc(t.label)}</figcaption></figure>`).join('')}</div>` : `<p class="help">${r.tileError ? `Tile split failed: ${esc(r.tileError)}` : 'Single image: sent whole.'}</p>`}
      <div class="row-actions"><button class="btn small" data-a="edit">✏️ Edit</button><label class="btn small">🖼 Replace<input type="file" accept="image/*" hidden data-a="file" /></label><button class="btn small" data-a="tiles">✂ Split tiles</button><button class="btn small danger" data-a="del">Delete</button></div>
    </div>`).join('') || empty('📚', 'No reference images yet.')}
    ${lib.items.length < lib.max ? `<label class="btn primary wide big" style="margin-top:8px">＋ Add an image<input type="file" accept="image/*" hidden id="add-file" /></label>` : ''}`
  const reload = () => renderLibrary(el, c)
  const details = (name = '', description = '') => sheet('Image details', `<label class="field"><span>Name</span><input id="r-name" maxlength="40" value="${esc(name)}" placeholder="e.g. Friends" /></label>
    <label class="field"><span>What it shows</span><textarea id="r-desc" rows="5" maxlength="${lib.maxDescription}" placeholder="Who or what is in it. Collage: each label and who it is.">${esc(description)}</textarea></label>
    <div class="sheet-actions"><button class="btn ghost" data-c>Cancel</button><button class="btn primary" data-ok>Save</button></div>`, (sh, close) => {
    $('[data-c]', sh).onclick = () => close(null)
    $('[data-ok]', sh).onclick = () => close({ name: $('#r-name', sh).value, description: $('#r-desc', sh).value })
  })
  for (const card of $$('.lib-card', el)) {
    const r = lib.items.find((x) => x.id === Number(card.dataset.rid))
    $('[data-a="edit"]', card).onclick = async () => {
      const v = await details(r.name, r.description)
      if (!v) return
      await api(`/api/library/${r.id}`, { method: 'PATCH', body: v }).then(() => toast('Saved')).catch((e) => toast(e.message, true))
      reload()
    }
    $('[data-a="file"]', card).onchange = (e) => busy(null, async () => {
      const image = await shrinkImage(e.target.files[0])
      toast('Uploading…')
      const out = await api(`/api/library/${r.id}`, { method: 'PATCH', body: { image } })
      toast(out.tileError ? `Saved, but ${out.tileError}` : 'Image replaced', !!out.tileError)
      reload()
    })
    $('[data-a="tiles"]', card).onclick = (e) => busy(e.currentTarget, async () => {
      const out = await api(`/api/library/${r.id}/tiles`, { method: 'POST', body: {} })
      toast(out.tiles.length ? `Found ${out.tiles.length} tiles` : 'No labelled tiles: sent whole')
      reload()
    })
    $('[data-a="del"]', card).onclick = async () => {
      if (!(await confirmSheet('Delete this image?', `“${esc(r.name)}” is removed from the library.`, { ok: 'Delete', danger: true }))) return
      await api(`/api/library/${r.id}`, { method: 'DELETE' }).catch((e) => toast(e.message, true))
      reload()
    }
  }
  const add = $('#add-file', el)
  if (add) add.onchange = async (e) => {
    const file = e.target.files[0]
    let image
    try {
      image = await shrinkImage(file)
    } catch (err) {
      return toast(err.message, true)
    }
    const v = await details(file.name.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N} _-]/gu, ' ').trim().slice(0, 40), '')
    if (!v) return
    toast('Uploading…')
    try {
      const out = await api(`/api/chats/${enc(c.chat_id)}/library`, { method: 'POST', body: { ...v, image } })
      toast(out.tileError ? `Added, but ${out.tileError}` : `Added${out.tiles.length ? `: ${out.tiles.length} tiles` : ''}`, !!out.tileError)
    } catch (err) {
      toast(err.message, true)
    }
    reload()
  }
}

// ---------- messages + send ----------
async function renderMessages(el, c) {
  const id = c.chat_id
  el.innerHTML = `${header('Messages', { back: `#/chats/${enc(id)}`, sub: esc(chatLabel(c)) })}<div class="try-wrap"><div id="msgs" class="try-msgs">${loading}</div>
    <form class="composer" id="send"><textarea id="t" rows="1" placeholder="Send as the bot…"></textarea><button class="send" aria-label="Send">↑</button></form></div>`
  const paint = async () => {
    const msgs = (await api(`/api/chats/${enc(id)}/messages?limit=100`)).slice().sort((a, b) => a.ts - b.ts)
    $('#msgs', el).innerHTML = msgs.length
      ? `<div class="msgs">${msgs.map((m) => `<div class="bubble ${m.is_bot ? 'bot' : m.from_me ? 'me' : ''}">${m.is_bot || m.from_me ? '' : `<div class="who">${esc(m.sender_name || m.sender_jid || '')}</div>`}${m.media_type === 'image' ? '📷 ' : ''}${esc(m.text || '')}<div class="t">${fmtTime(m.ts)}</div></div>`).join('')}</div>`
      : empty('💬', 'No stored messages. Only active chats are stored.')
    window.scrollTo({ top: document.body.scrollHeight })
  }
  await paint()
  const t = $('#t', el)
  t.oninput = () => {
    t.style.height = 'auto'
    t.style.height = `${Math.min(140, t.scrollHeight)}px`
  }
  $('#send', el).onsubmit = (e) => {
    e.preventDefault()
    if (!t.value.trim()) return
    busy($('.send', el), async () => {
      await api('/api/send', { method: 'POST', body: { chatId: id, text: t.value } })
      haptic(10)
      t.value = ''
      t.style.height = ''
      toast('Sent')
      await paint()
    })
  }
}
