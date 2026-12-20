// Learned: what the bot picked up across chats (summaries, stickers) and the starter sticker pack.
import { $, esc, enc, api, store, toast, busy, header, group, linkRow, empty, avatar, loadChats, chatLabel, confirmSheet, plural } from '../lib.js'
import { stickerGrid, wireStickerGrid } from './chats.js'

export async function render(el) {
  const [, starter] = await Promise.all([loadChats(), api('/api/stickers/starter')])
  const f = store.status?.features || {}
  const withSummary = store.chats.filter((c) => c.has_summary)
  const withStickers = store.chats.filter((c) => c.stickers).sort((a, b) => b.stickers - a.stickers)
  const withNotes = store.chats.filter((c) => c.notes).sort((a, b) => b.notes - a.notes)
  const totalStickers = withStickers.reduce((a, c) => a + c.stickers, 0)
  const row = (c, value, page) => `<a class="row chat-row" href="#/chats/${enc(c.chat_id)}/${page}">${avatar(chatLabel(c))}<span class="row-main"><span class="row-title">${esc(chatLabel(c))}</span></span><span class="row-value">${value}</span><span class="chev">›</span></a>`

  el.innerHTML = `${header('Learned', { sub: 'What the bot has picked up on its own' })}
    <div class="tiles">
      <div class="tile"><span class="e">🧠</span><div class="n">${withSummary.length}</div><div class="l">chat summaries</div></div>
      <div class="tile"><span class="e">😹</span><div class="n">${totalStickers}</div><div class="l">stickers learned</div></div>
    </div>
    ${f.MEMORY_SUMMARY_ON && f.STICKER_LEARNING_ON ? '' : group('', linkRow({ href: '#/settings/learning', icon: '💡', color: 'yellow', title: 'Learning is partly off', sub: [!f.MEMORY_SUMMARY_ON && 'Summaries', !f.STICKER_LEARNING_ON && 'Sticker learning'].filter(Boolean).join(' and ') + ' can be turned on in Settings' }))}
    ${group('Summaries', withSummary.map((c) => row(c, '🧠', 'memory')).join('') || empty('🧠', 'No summaries yet.'))}
    ${withNotes.length ? group('Notes', withNotes.map((c) => row(c, `📝 ${c.notes}`, 'memory')).join('')) : ''}
    ${group('Stickers by chat', withStickers.map((c) => row(c, `😹 ${c.stickers}`, 'stickers')).join('') || empty('😹', 'No stickers learned yet.'))}
    <div class="group"><div class="group-title">Starter pack · ${starter.items.length} / ${starter.total}</div>
      ${starter.items.length ? stickerGrid(starter.items) : `<div class="group-card">${empty('🎨', 'Original reaction stickers the bot can use in every chat.')}</div>`}
      ${starter.items.length < starter.total ? `<button class="btn primary wide big" id="make" style="margin-top:12px">✨ Make ${starter.items.length ? 'the missing' : plural(starter.total, 'starter sticker')}</button><div class="group-foot">One image call each (counts toward the daily image cap). Takes about a minute.</div>` : ''}
    </div>`
  wireStickerGrid(el, starter.items, () => render(el))
  const make = $('#make', el)
  if (make) make.onclick = async () => {
    if (!(await confirmSheet('Make starter stickers?', `Generates ${starter.total - starter.items.length} stickers with your image provider. Each one counts toward today's image cap.`, { ok: 'Make them' }))) return
    busy(make, async () => {
      const r = await api('/api/stickers/starter', { method: 'POST', body: {} })
      const failed = r.failed || []
      toast(failed.length ? `Made ${r.made.length}, ${failed.length} failed: ${failed[0].error}` : `Made ${plural(r.made.length, 'sticker')}`, !!failed.length)
      render(el)
    })
  }
}
