// Health: resources, guard events, recent AI calls (with what was sent), 7-day usage.
import { $, esc, api, store, header, group, empty, fmtMB, fmtTime } from '../lib.js'

const KIND = { text: '💬', image: '🖼️', edit: '🎨', memory: '📝', detect: '✂️', summary: '🧠', voice: '🎙️', sticker: '😹', learn: '🏷️' }

function meter(used, total, label) {
  const pct = total ? Math.min(100, (used / total) * 100) : 0
  return `<div class="meter-label"><span>${label}</span><span>${fmtMB(used)} / ${fmtMB(total)}</span></div><div class="meter ${pct > 85 ? 'bad' : pct > 65 ? 'warn' : ''}"><i style="width:${pct}%"></i></div>`
}

function resourcesHtml(s) {
  const r = s.resources
  const up = `${Math.floor(s.uptimeSec / 86400) ? `${Math.floor(s.uptimeSec / 86400)} d ` : ''}${Math.floor((s.uptimeSec % 86400) / 3600)} h ${Math.floor((s.uptimeSec % 3600) / 60)} min`
  return `${meter(r.dataBytes, r.dataBudgetBytes, '💾 data/ storage')}${meter(r.rssBytes, r.memLimitBytes, '🧮 Memory')}${r.disk ? meter(r.disk.used, r.disk.total * 0.5, '🗄 VM disk (vs the 50% limit)') : ''}<p class="help">Up ${up}${s.tracing ? ' · LangSmith tracing on' : ''}</p>`
}

export async function render(el) {
  const s = store.status
  const u = await api('/api/usage').catch(() => ({ recent: [], days: [] }))
  el.innerHTML = `${header('Health', { back: '#/home' })}
    <div class="group"><div class="group-title">Resources</div><div class="tile" id="res">${s ? resourcesHtml(s) : ''}</div></div>
    ${group('Events', (s?.events || []).map((e) => `<div class="log-item"><span class="chip ${e.kind === 'cleanup' ? 'warn' : 'bad'}">${esc(e.kind)}</span> ${esc(e.text)}<div class="meta">${fmtTime(e.ts)}</div></div>`).join('') || empty('🌿', 'All quiet. Cleanups and memory events show up here and in your self-chat.'))}
    ${group('Recent AI calls', u.recent.map((c) => `<div class="log-item"><span class="dot ${c.status === 'ok' ? 'ok' : 'bad'}" style="display:inline-block;margin-right:6px"></span><b>${esc(c.chat_name)}</b> · ${KIND[c.kind] || ''} ${esc(c.kind || 'text')} · ${esc(c.source)}
        <div class="meta">${fmtTime(c.ts)} · ${esc(c.model || '')}${c.input_tokens != null ? ` · ${c.input_tokens}→${c.output_tokens} tokens` : ''}${c.status !== 'ok' ? ` · <span class="error-text">${esc(c.status)}${c.error ? `: ${esc(c.error.slice(0, 140))}` : ''}</span>` : ''}</div>
        ${c.detail ? `<details class="detail"><summary>details</summary>${esc(c.detail)}</details>` : ''}</div>`).join('') || empty('📭', 'No AI calls yet.'))}
    ${u.days.length ? group('Last 7 days', `<div style="overflow-x:auto"><table><tr><th>Day</th><th>Chat</th><th>Calls</th><th>OK</th><th>Tokens</th></tr>${u.days.map((d) => `<tr><td>${esc(d.day.slice(5))}</td><td>${esc(d.chat_name)}</td><td>${d.calls}</td><td>${d.ok}</td><td>${d.input_tokens ?? 0}/${d.output_tokens ?? 0}</td></tr>`).join('')}</table></div>`) : ''}`
}

export function onStatus(s, el) {
  const r = $('#res', el)
  if (r) r.innerHTML = resourcesHtml(s)
}
