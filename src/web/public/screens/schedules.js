// Schedules: list (#/schedules) and editor (#/schedules/new, #/schedules/<id>) with a friendly repeat picker.
import { $, $$, esc, api, store, toast, busy, header, group, empty, loadChats, chatLabel, fmtTime, fmtIso, haptic, confirmSheet, actionRow } from '../lib.js'
import { pickChat } from './common.js'

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const pad = (n) => String(n).padStart(2, '0')

/** cron -> { repeat, time, days, dom } or { repeat: 'custom' } */
function parseCron(cron) {
  const m = String(cron || '').trim().match(/^(\d{1,2}) (\d{1,2}) (\*|\d{1,2}) \* (\*|[\d,-]+)$/)
  if (!m) return { repeat: cron ? 'custom' : 'daily', time: '09:00', days: [1], dom: 1 }
  const [, mi, h, dom, dow] = m
  const time = `${pad(h)}:${pad(mi)}`
  if (dom !== '*' && dow === '*') return { repeat: 'monthly', time, days: [1], dom: Number(dom) }
  if (dom !== '*') return { repeat: 'custom', time, days: [1], dom: 1 }
  if (dow === '*') return { repeat: 'daily', time, days: [1], dom: 1 }
  if (dow === '1-5') return { repeat: 'weekdays', time, days: [1, 2, 3, 4, 5], dom: 1 }
  if (/^[\d,]+$/.test(dow)) return { repeat: 'weekly', time, days: dow.split(',').map(Number).map((d) => d % 7), dom: 1 }
  return { repeat: 'custom', time, days: [1], dom: 1 }
}
function buildCron(st) {
  const [h, mi] = (st.time || '09:00').split(':').map(Number)
  if (st.repeat === 'daily') return `${mi} ${h} * * *`
  if (st.repeat === 'weekdays') return `${mi} ${h} * * 1-5`
  if (st.repeat === 'weekly') return `${mi} ${h} * * ${[...new Set(st.days)].sort().join(',') || '1'}`
  if (st.repeat === 'monthly') return `${mi} ${h} ${st.dom} * *`
  return st.cron
}
export function describeCron(cron) {
  const p = parseCron(cron)
  const at = p.time
  if (p.repeat === 'daily') return `Every day at ${at}`
  if (p.repeat === 'weekdays') return `Weekdays at ${at}`
  if (p.repeat === 'weekly') return `${p.days.map((d) => DAYS[d]).join(', ')} at ${at}`
  if (p.repeat === 'monthly') return `Day ${p.dom} of every month at ${at}`
  return `Custom: ${cron}`
}

export async function render(el, params) {
  await loadChats().catch(() => {})
  if (params[0]) return renderEditor(el, params[0])
  const list = await api('/api/schedules')
  el.innerHTML = `${header('Schedules', { back: '#/home', actions: '<a class="icon-btn" href="#/schedules/new" aria-label="New schedule">＋</a>' })}
    ${list.length ? `<div class="group"><div class="group-card">${list.map((s) => `<div class="row sched-row" data-id="${s.id}">
        <span class="ico ${s.kind === 'prompt' ? 'violet' : 'blue'}">${s.as_voice ? '🎙️' : s.kind === 'prompt' ? '🧠' : '💬'}</span>
        <a class="row-main" href="#/schedules/${s.id}"><span class="row-title">${esc(s.name || s.prompt.slice(0, 40))}</span><span class="row-sub">${esc(describeCron(s.cron))} → ${esc(s.chat_name || s.chat_id)}${s.chat_enabled ? '' : ' · ⚠️ chat off'}<br>${s.next.length ? `Next ${fmtIso(s.next[0])}` : 'Paused'}${s.last_run_at ? ` · last ${fmtTime(s.last_run_at)} (${esc(s.last_status)})` : ''}</span></a>
        <span class="switch"><input type="checkbox" ${s.enabled ? 'checked' : ''} /><span></span></span></div>`).join('')}</div></div>`
      : empty('⏰', 'No schedules yet. Tap ＋ to post a good-morning message or an AI fact every day.')}
    <a class="btn primary wide big" href="#/schedules/new" style="margin-top:6px">＋ New schedule</a>`
  for (const row of $$('.sched-row', el)) {
    const input = $('input', row)
    input.onchange = async () => {
      haptic()
      try {
        await api(`/api/schedules/${row.dataset.id}`, { method: 'PATCH', body: { enabled: input.checked } })
        toast(input.checked ? 'Resumed' : 'Paused')
      } catch (e) {
        input.checked = !input.checked
        toast(e.message, true)
      }
    }
  }
}

async function renderEditor(el, idParam) {
  const isNew = idParam === 'new'
  let s = { kind: 'prompt', prompt: '', name: '', cron: '0 9 * * *', chat_id: store.chats.find((c) => c.is_self)?.chat_id || store.chats.find((c) => c.enabled)?.chat_id || '', as_voice: 0, enabled: 1 }
  if (!isNew) {
    const found = (await api('/api/schedules')).find((x) => x.id === Number(idParam))
    if (!found) {
      el.innerHTML = `${header('Schedule', { back: '#/schedules' })}${empty('🤷', 'This schedule is gone.')}`
      return
    }
    s = found
  }
  const st = { ...parseCron(s.cron), cron: s.cron, kind: s.kind, chat_id: s.chat_id, as_voice: !!s.as_voice }
  const voiceOn = store.status?.features?.VOICE_REPLIES_ON

  el.innerHTML = `${header(isNew ? 'New schedule' : 'Edit schedule', { back: '#/schedules' })}
    <div class="group"><div class="group-title">What</div>
      <div class="seg" id="kind"><button type="button" data-k="prompt">🧠 AI writes it</button><button type="button" data-k="message">💬 Fixed message</button></div>
      <textarea id="text" rows="4" style="margin-top:10px" maxlength="2000">${esc(s.prompt)}</textarea>
      <input id="name" style="margin-top:10px" maxlength="80" placeholder="Name (optional)" value="${esc(s.name || '')}" />
    </div>
    <div class="group"><div class="group-title">Where</div><div class="group-card">
      <button type="button" class="row" id="chat"><span class="ico blue">💬</span><span class="row-main"><span class="row-title">Chat</span></span><span class="row-value" id="chat-name"></span><span class="chev">›</span></button>
      <label class="row"><span class="ico green">🎙️</span><span class="row-main"><span class="row-title">Send as a voice note</span><span class="row-sub">${voiceOn ? 'Spoken with your ElevenLabs voice' : '⚠️ Voice notes are off in Settings → Features'}</span></span><span class="switch"><input type="checkbox" id="voice" ${st.as_voice ? 'checked' : ''} /><span></span></span></label>
    </div></div>
    <div class="group"><div class="group-title">When (India time)</div>
      <div class="seg" id="repeat">${[['daily', 'Daily'], ['weekdays', 'Weekdays'], ['weekly', 'Weekly'], ['monthly', 'Monthly'], ['custom', 'Custom']].map(([v, l]) => `<button type="button" data-r="${v}">${l}</button>`).join('')}</div>
      <div id="when" style="margin-top:12px"></div>
      <p class="help" id="preview"></p>
    </div>
    <button class="btn primary wide big" id="save">${isNew ? 'Create schedule' : 'Save'}</button>
    ${isNew ? '' : `<div class="group">${`<div class="group-card">${actionRow({ action: 'run', icon: '▶', color: 'green', title: 'Run now', sub: 'Posts it once, right away', chevron: false })}${actionRow({ action: 'delete', icon: '🗑', color: 'red', title: 'Delete schedule', danger: true, chevron: false })}</div>`}</div>`}`

  const paintKind = () => {
    $$('#kind button', el).forEach((b) => b.classList.toggle('on', b.dataset.k === st.kind))
    $('#text', el).placeholder = st.kind === 'prompt' ? 'e.g. Share a fun fact about today’s date, in Hinglish' : 'e.g. Good morning everyone ☀️'
  }
  const paintChat = () => {
    const c = store.chats.find((x) => x.chat_id === st.chat_id)
    $('#chat-name', el).textContent = c ? chatLabel(c) : 'Choose…'
  }
  let previewT
  const preview = () => {
    clearTimeout(previewT)
    previewT = setTimeout(async () => {
      const cron = buildCron(st)
      if (!cron) return ($('#preview', el).textContent = '')
      try {
        const r = await api('/api/schedules/preview', { method: 'POST', body: { cron } })
        $('#preview', el).innerHTML = r.error ? `<span class="error-text">${esc(r.error)}</span>` : `Next: ${r.next.map(fmtIso).join(' · ')}`
      } catch { /* offline */ }
    }, 200)
  }
  const paintWhen = () => {
    $$('#repeat button', el).forEach((b) => b.classList.toggle('on', b.dataset.r === st.repeat))
    const w = $('#when', el)
    if (st.repeat === 'custom') {
      w.innerHTML = `<input id="cron" class="mono" value="${esc(st.cron || buildCron({ ...st, repeat: 'daily' }))}" placeholder="minute hour day month weekday" /><p class="help">Cron: <b>0 9 * * 1-5</b> = 9:00 on weekdays. The shortest gap allowed is set in Settings → Limits.</p>`
      $('#cron', w).oninput = (e) => {
        st.cron = e.target.value.trim()
        preview()
      }
    } else {
      w.innerHTML = `<div class="when-row"><input type="time" id="time" value="${st.time}" />${st.repeat === 'monthly' ? `<label class="dom">on day <input type="number" id="dom" min="1" max="28" value="${st.dom}" /></label>` : ''}</div>
        ${st.repeat === 'weekly' ? `<div class="day-chips">${DAYS.map((d, i) => `<button type="button" data-d="${i}" class="${st.days.includes(i) ? 'on' : ''}">${d[0]}</button>`).join('')}</div>` : ''}`
      $('#time', w).onchange = (e) => {
        st.time = e.target.value || '09:00'
        preview()
      }
      const dom = $('#dom', w)
      if (dom) dom.oninput = () => {
        st.dom = Math.min(28, Math.max(1, Number(dom.value) || 1))
        preview()
      }
      $$('[data-d]', w).forEach((b) => (b.onclick = () => {
        const d = Number(b.dataset.d)
        st.days = st.days.includes(d) ? st.days.filter((x) => x !== d) : [...st.days, d]
        if (!st.days.length) st.days = [d]
        haptic(5)
        paintWhen()
      }))
    }
    preview()
  }
  paintKind()
  paintChat()
  paintWhen()
  $$('#kind button', el).forEach((b) => (b.onclick = () => {
    st.kind = b.dataset.k
    haptic(5)
    paintKind()
  }))
  $$('#repeat button', el).forEach((b) => (b.onclick = () => {
    if (b.dataset.r === 'custom' && st.repeat !== 'custom') st.cron = buildCron(st)
    st.repeat = b.dataset.r
    haptic(5)
    paintWhen()
  }))
  $('#chat', el).onclick = async () => {
    const v = await pickChat(st.chat_id, { title: 'Post to' })
    if (v) {
      st.chat_id = v
      paintChat()
    }
  }
  $('#voice', el).onchange = (e) => {
    st.as_voice = e.target.checked
    haptic()
  }
  $('#save', el).onclick = () => busy($('#save', el), async () => {
    const body = { chat_id: st.chat_id, kind: st.kind, prompt: $('#text', el).value, name: $('#name', el).value, cron: buildCron(st), as_voice: st.as_voice }
    await api(isNew ? '/api/schedules' : `/api/schedules/${s.id}`, { method: isNew ? 'POST' : 'PATCH', body })
    haptic(12)
    toast(isNew ? 'Schedule created' : 'Saved')
    location.hash = '#/schedules'
  })
  const run = $('[data-action="run"]', el)
  if (run) run.onclick = () => busy(run, async () => {
    const r = await api(`/api/schedules/${s.id}/run`, { method: 'POST', body: {} })
    toast(r.status === 'ok' ? 'Posted' : `Did not run: ${r.error || r.status}`, r.status !== 'ok')
  })
  const del = $('[data-action="delete"]', el)
  if (del) del.onclick = async () => {
    if (!(await confirmSheet('Delete this schedule?', 'It stops for good.', { ok: 'Delete', danger: true }))) return
    await api(`/api/schedules/${s.id}`, { method: 'DELETE' })
    toast('Deleted')
    location.hash = '#/schedules'
  }
}
