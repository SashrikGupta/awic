// Home: status hero + kill switch, today at a glance, feature switches, shortcuts.
import { $, esc, api, store, hooks, toast, header, group, linkRow, haptic, fmtMB, confirmSheet, loadSettings, WA_LABEL } from '../lib.js'
import { FEATURES, featureSub, settingRow, wireSettingRows } from './common.js'

const greeting = () => {
  const h = Number(new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }))
  return h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'
}

function heroHtml(s) {
  if (!s) return ''
  const wa = WA_LABEL[s.whatsapp] || ['warn', s.whatsapp]
  const connected = s.whatsapp === 'connected'
  const down = s.agent?.down
  const state = !connected ? wa[0] : down ? 'warn' : 'ok'
  const title = !connected ? wa[1] : down ? 'Bot is paused' : 'Bot is online'
  const sub = !connected ? (s.lastError ? esc(s.lastError) : 'WhatsApp is not connected') : down ? 'It is not answering anywhere. Messages are still saved.' : `Answering on ${esc(s.me?.name || s.me?.id?.split(':')[0] || 'WhatsApp')} · ${s.aiReady ? esc(s.model) : '⚠️ no Gemini key'}`
  return `<div class="hero-top"><span class="orb ${state}"><span>${!connected ? '📵' : down ? '💤' : '🤖'}</span></span><div><h2>${title}</h2><p>${sub}</p></div></div>
    ${s.qr ? `<div class="qr-box"><img src="${s.qr}" alt="QR code" /><p>WhatsApp → Linked devices → Link a device</p></div>` : ''}
    ${connected ? `<label class="kill"><span><b>Answering</b><small>${down ? 'Off: the kill switch is on' : 'Turn off to pause the bot everywhere'}</small></span><span class="switch"><input type="checkbox" id="kill" ${down ? '' : 'checked'} /><span></span></span></label>` : `<div class="row-actions"><a class="btn small" href="#/settings/whatsapp">Open WhatsApp settings</a></div>`}`
}

function tilesHtml(s) {
  if (!s) return ''
  const t = s.today
  const pct = t.globalCap ? Math.min(100, (t.used / t.globalCap) * 100) : 0
  const by = t.byKind || {}
  const errs = (t.byStatus || []).filter((r) => r.status !== 'ok').reduce((a, r) => a + r.n, 0)
  const vpct = t.voiceCap ? Math.min(100, (t.voiceChars / t.voiceCap) * 100) : 0
  const r = s.resources
  return `<div class="tiles">
      <div class="tile"><span class="e">💬</span><div class="n">${t.ok}</div><div class="l">answers today</div></div>
      <div class="tile"><span class="e">🖼️</span><div class="n">${(by.image || 0) + (by.edit || 0)}</div><div class="l">images today</div></div>
      <div class="tile"><span class="e">🎙️</span><div class="n">${t.voiceChars}</div><div class="l">voice characters</div><div class="meter ${vpct > 85 ? 'bad' : ''}"><i style="width:${vpct}%"></i></div></div>
      <div class="tile"><span class="e">${errs ? '⚠️' : '✅'}</span><div class="n">${errs}</div><div class="l">${errs === 1 ? 'problem' : 'problems'} today</div></div>
    </div>
    <div class="meter-label"><span>AI calls today</span><span>${t.used} / ${t.globalCap}</span></div>
    <div class="meter ${pct > 85 ? 'bad' : pct > 65 ? 'warn' : ''}"><i style="width:${pct}%"></i></div>
    <div class="meter-label"><span>Storage</span><span>${fmtMB(r.dataBytes)} / ${fmtMB(r.dataBudgetBytes)}</span></div>
    <div class="meter"><i style="width:${Math.min(100, (r.dataBytes / r.dataBudgetBytes) * 100)}%"></i></div>`
}

function featuresHtml() {
  const rows = FEATURES.map((f) => settingRow({ ...store.settings.map[f.key], value: store.status?.features?.[f.key] ?? store.settings.map[f.key]?.value })).join('')
  const on = FEATURES.filter((f) => store.status?.features?.[f.key]).length
  return group(`Features · ${on} of ${FEATURES.length} on`, rows, 'Each starts off. Turn one on, test it in your self-chat, then the next.')
}

export async function render(el) {
  if (!store.settings) await loadSettings()
  const s = store.status
  el.innerHTML = `${header(greeting(), { actions: '<a class="icon-btn" href="#/health" aria-label="Health">📈</a>' })}
    <div class="hero" id="hero">${heroHtml(s)}</div>
    <div id="tiles">${tilesHtml(s)}</div>
    <div id="features">${featuresHtml()}</div>
    ${group('Shortcuts', [
      linkRow({ href: '#/schedules', icon: '⏰', color: 'orange', title: 'Schedules', sub: 'Messages and AI posts on a timer' }),
      linkRow({ href: '#/health', icon: '📈', color: 'green', title: 'Health & activity', sub: 'Resources, events, every AI call' }),
      linkRow({ href: '#/settings/whatsapp', icon: '📱', color: 'green', title: 'WhatsApp', sub: 'Link, reconnect, join groups' }),
      linkRow({ href: '#/settings/keys', icon: '🔑', color: 'yellow', title: 'API keys', sub: keysSummary(s) }),
    ].join(''))}`
  wireHero(el)
  wireSettingRows($('#features', el), () => paintFeatures(el))
}

const keysSummary = (s) => {
  if (!s?.keys) return 'Manage keys'
  const missing = ['gemini'].filter((p) => !s.keys[p])
  return missing.length ? '⚠️ No Gemini key yet' : `${Object.values(s.keys).filter(Boolean).length} providers ready`
}

function paintFeatures(el) {
  $('#features', el).innerHTML = featuresHtml()
  wireSettingRows($('#features', el), () => paintFeatures(el))
}

function wireHero(el) {
  const kill = $('#kill', el)
  if (!kill) return
  kill.onchange = async () => {
    const down = !kill.checked
    haptic(15)
    if (down && !(await confirmSheet('Pause the bot?', 'It stops answering everywhere (triggers, replies, AI schedules) until you turn it back on. Messages are still saved.', { ok: 'Pause', danger: true }))) {
      kill.checked = true
      return
    }
    try {
      await api('/api/agent', { method: 'POST', body: { down } })
      toast(down ? 'Bot paused' : 'Bot is back')
      await hooks.refresh()
    } catch (e) {
      kill.checked = !kill.checked
      toast(e.message, true)
    }
  }
}

export function onStatus(s, el) {
  if (!el.isConnected) return
  // don't repaint while the user is using the sheet or the kill switch
  if (document.activeElement?.id !== 'kill') {
    $('#hero', el).innerHTML = heroHtml(s)
    wireHero(el)
  }
  $('#tiles', el).innerHTML = tilesHtml(s)
  for (const f of FEATURES) {
    const row = el.querySelector(`#features label[data-key="${f.key}"] .row-sub`)
    if (row) row.innerHTML = featureSub(f, s)
  }
}
