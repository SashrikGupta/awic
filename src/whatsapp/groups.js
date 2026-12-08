// Keeps `chats` in step with the groups the account is in. Never changes `enabled`,
// except disabling a group the bot was removed from.
import { upsertChat, updateChat, getChat } from '../repos/chats.js'
import { wa } from './socket.js'
import { userPart } from './extract.js'
import { log } from '../log.js'

const logger = log.child({ mod: 'groups' })

export async function syncGroups(sock = wa.sock) {
  const all = await sock.groupFetchAllParticipating()
  const groups = Object.values(all || {})
  for (const g of groups) upsertChat(g.id, { name: g.subject, isGroup: true, forceName: true })
  logger.info({ count: groups.length }, 'groups synced')
  return groups.length
}

/** Self-chat rows so the owner can enable "message yourself" from the page. */
export function upsertSelfChats() {
  if (wa.me?.id) upsertChat(wa.me.id, { name: 'You (self-chat)' })
}

export async function onGroupEvent(name, ev) {
  if (name === 'groups.upsert') {
    for (const g of ev) upsertChat(g.id, { name: g.subject, isGroup: true, forceName: true })
  } else if (name === 'groups.update') {
    for (const g of ev) if (g.id && g.subject) upsertChat(g.id, { name: g.subject, isGroup: true, forceName: true })
  } else if (name === 'group-participants.update') {
    if (ev.action !== 'remove') return
    const mine = new Set(wa.selfIds.map(userPart))
    const removedMe = (ev.participants || []).some((p) => {
      const ids = typeof p === 'string' ? [p] : [p.id, p.phoneNumber, p.lid]
      return ids.some((j) => j && mine.has(userPart(j)))
    })
    if (removedMe && getChat(ev.id)?.enabled) {
      updateChat(ev.id, { enabled: false })
      logger.warn({ chatId: ev.id }, 'removed from group: chat disabled')
    }
  }
}

/** Join from "https://chat.whatsapp.com/<code>" (or the bare code). New group starts disabled. */
export async function joinByInvite(link) {
  if (!wa.sock || wa.status !== 'connected') throw new Error('WhatsApp is not connected')
  const code = String(link || '').trim().replace(/^https?:\/\/chat\.whatsapp\.com\/(invite\/)?/i, '').split(/[?#/\s]/)[0]
  if (!/^[A-Za-z0-9]{10,40}$/.test(code)) throw new Error('That does not look like a WhatsApp group invite link')
  const groupId = await wa.sock.groupAcceptInvite(code)
  if (!groupId) throw new Error('WhatsApp did not return a group id')
  let name = null
  try {
    name = (await wa.sock.groupMetadata(groupId))?.subject
  } catch { /* name arrives later via groups.upsert */ }
  return upsertChat(groupId, { name, isGroup: true, forceName: !!name })
}
