// Try it: a messenger-style playground. Runs the real agent; optionally posts the answer to a chat.
import { $, esc, api, store, toast, header, haptic, loadChats, chatLabel, empty } from '../lib.js'
import { pickChat } from './common.js'

// the conversation survives tab switches (not reloads)
const session = { chatId: '', sendToChat: false, items: [] }

const STATUS_TEXT = { capped: 'Daily cap reached', cooldown: 'Cooling down, try again in a few seconds', busy: 'The bot is busy', disabled: 'That chat is off', paused: 'The bot is paused (kill switch)' }

function bubble(it) {
  if (it.me) return `<div class="bubble me">${esc(it.text)}</div>`
  if (it.typing) return '<div class="bubble bot"><span class="typing"><span></span><span></span><span></span></span></div>'
  const r = it.r
  if (r.status !== 'ok') {
    const full = String(r.error || STATUS_TEXT[r.status] || r.status)
    // provider errors carry raw JSON: show the readable part, keep the rest behind "details"
    const brief = full.replace(/\s*\[\{.*$/s, '').replace(/^\[[\w ]+Error\]:\s*/, '').replace(/Error fetching from \S+:\s*/, '')
    const cut = brief.length > 160 ? `${brief.slice(0, 160)}…` : brief
    return `<div class="bubble err-bubble">⚠️ ${esc(cut)}${cut !== full ? `<details class="detail"><summary>details</summary>${esc(full)}</details>` : ''}</div>`
  }
  const backup = r.model && /^(groq|openrouter)\//.test(r.model)
  const media = [
    ...(r.imageUrls?.length ? r.imageUrls : r.imageUrl ? [r.imageUrl] : []).map((u) => `<img src="${u}" alt="" />`),
    ...(r.voiceUrls || []).map((u) => `<audio controls src="${u}"></audio>`),
  ].join('')
  return `<div class="bubble bot">${r.voiceUrls?.length ? '<div class="who">🎙 voice note</div>' : ''}${esc(r.text || '')}${media}
      ${r.partialError ? `<div class="muted small">${esc(r.partialError)}</div>` : ''}
      <div class="t">${backup ? `🛟 ${esc(r.model)} · ` : ''}${r.sendError ? `not sent: ${esc(r.sendError)}` : it.sent ? 'sent to chat ✓' : ''}</div></div>
    ${(r.stickerUrls || []).map((u) => `<img class="sticker-out" src="${u}" alt="sticker" />`).join('')}`
}

export async function render(el) {
  if (!store.chats.length) await loadChats().catch(() => {})
  const chat = store.chats.find((c) => c.chat_id === session.chatId)
  el.innerHTML = `${header('Try it', { actions: '<button class="icon-btn" id="clear" aria-label="Clear">🧹</button>' })}
    <div class="group" style="margin-top:4px"><div class="group-card">
      <button type="button" class="row" id="pick"><span class="ico blue">💬</span><span class="row-main"><span class="row-title">Context</span><span class="row-sub">The chat whose history, memory and stickers it uses</span></span><span class="row-value">${chat ? esc(chatLabel(chat)) : 'No chat'}</span><span class="chev">›</span></button>
      <label class="row ${chat ? '' : 'hidden'}" id="send-row"><span class="ico green">📤</span><span class="row-main"><span class="row-title">Also post to the chat</span><span class="row-sub">Off: only shown here</span></span><span class="switch"><input type="checkbox" id="send-to" ${session.sendToChat ? 'checked' : ''} /><span></span></span></label>
    </div></div>
    <div class="try-wrap"><div class="try-msgs msgs" id="msgs"></div>
    <form class="composer" id="form"><textarea id="t" rows="1" placeholder="Message AWIC…"></textarea><button class="send" aria-label="Send">↑</button></form></div>`
  const paint = () => {
    $('#msgs', el).innerHTML = session.items.length ? session.items.map(bubble).join('') : empty('✨', 'Runs the real bot, with every switch and key as set. It counts toward the daily caps.')
  }
  paint()
  $('#pick', el).onclick = async () => {
    const v = await pickChat(session.chatId, { includeNone: true, onlyEnabled: true, title: 'Context' })
    if (v == null) return
    session.chatId = v
    render(el)
  }
  $('#send-to', el).onchange = (e) => {
    session.sendToChat = e.target.checked
    haptic()
  }
  $('#clear', el).onclick = () => {
    session.items = []
    paint()
  }
  const t = $('#t', el)
  t.oninput = () => {
    t.style.height = 'auto'
    t.style.height = `${Math.min(140, t.scrollHeight)}px`
  }
  t.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer: fine)').matches) {
      e.preventDefault()
      $('#form', el).requestSubmit()
    }
  }
  $('#form', el).onsubmit = async (e) => {
    e.preventDefault()
    const prompt = t.value.trim()
    if (!prompt) return
    haptic(8)
    t.value = ''
    t.style.height = ''
    const pending = { typing: true }
    session.items.push({ me: true, text: prompt }, pending)
    paint()
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' })
    const sent = !!(session.chatId && session.sendToChat)
    try {
      const r = await api('/api/trigger', { method: 'POST', body: { chatId: session.chatId || null, prompt, sendToChat: sent } })
      Object.assign(pending, { typing: false, r, sent })
      haptic(r.status === 'ok' ? 12 : 40)
    } catch (err) {
      Object.assign(pending, { typing: false, r: { status: 'error', error: err.message } })
      toast(err.message, true)
    }
    if (el.isConnected) {
      paint()
      window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' })
    }
  }
}
