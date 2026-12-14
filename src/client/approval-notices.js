import { t } from './i18n.js'

export async function requestApprovalNotifications() {
  if (typeof Notification !== 'function') throw new Error(t('Desktop notifications are unavailable in this window.'))
  const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission
  if (permission !== 'granted') throw new Error(t('Allow notifications for this app to enable approval reminders.'))
}

export async function testApprovalNotification() {
  await requestApprovalNotifications()
  await new Promise((resolve, reject) => {
    const note = new Notification(t('Approval notification test'), {
      body: t('Desktop approval reminders use this notification and the system sound.'), silent: false,
    })
    const failed = () => {
      clearTimeout(timer)
      note.close()
      reject(new Error(t('No desktop notification was reported. Check Windows notification settings for this app.')))
    }
    const timer = setTimeout(failed, 6000)
    note.onerror = failed
    note.onshow = () => { clearTimeout(timer); resolve() }
  })
}

// Use the same authoritative pending sources as the cards, not rendered text.
// uiSession owns native SDK approvals; Bot work owns group/task approvals;
// learning proposals live on the roster and never appear in work.approvals.
export function noticeApprovals({ work, roster, sessionStatus, openSession }) {
  const told = new Set()
  const visible = new Map()
  const destinations = new Map()
  const close = id => {
    const note = visible.get(id)
    visible.delete(id)
    note?.close()
  }
  const notify = () => {
    const { prefs, byId = {}, roomsById = {}, learning = {} } = roster.getSnapshot()
    const { approvals = [], taskConfirmations = [] } = work.getSnapshot()
    const entries = [...approvals, ...taskConfirmations].map(entry => ({ ...entry }))
    for (const [botId, proposals] of Object.entries(learning)) {
      for (const proposal of proposals ?? []) {
        if (!proposal?.id || proposal.outcome) continue
        entries.push({ id: `learning:${proposal.id}`, botId, sessionId: proposal.sessionId,
          subject: proposal.kind === 'agents' ? t('AGENTS.md update') : proposal.name ?? t('Skill update') })
      }
    }
    for (const [sessionId, status] of sessionStatus?.getSnapshot() ?? []) {
      const request = status.pendingInteraction
      if (request?.kind !== 'approval' || !request.key) continue
      // Own-chat approvals may also be mirrored by the Host. Prefer that richer
      // routing record and avoid two notifications for one exact tool call.
      if (approvals.some(entry => entry.sessionId === sessionId && request.callId !== undefined && entry.callId === request.callId)) continue
      entries.push({ id: `native:${sessionId}:${request.key}`, sessionId, callId: request.callId,
        botId: byId[sessionId]?.id, roomId: roomsById[sessionId]?.id, tool: request.toolName })
    }
    for (const entry of entries) {
      if (entry.callId !== undefined && entry.sessionId !== undefined) entry.id = `call:${JSON.stringify([entry.sessionId, entry.callId])}`
    }
    destinations.clear()
    for (const entry of entries) destinations.set(entry.id, entry.roomId ?? entry.botId ?? entry.sessionId)
    const pending = new Set(entries.map(entry => entry.id))
    for (const id of told) if (!pending.has(id)) { told.delete(id); close(id) }
    if (prefs?.approvalNotifications !== true) {
      for (const id of visible.keys()) close(id)
      return
    }
    if (typeof Notification !== 'function' || Notification.permission !== 'granted') return
    for (const entry of entries) {
      if (told.has(entry.id)) continue
      const task = entry.kind === 'task'
      const room = roomsById[entry.roomId]

      const title = task ? t('A task needs your confirmation') : t('{name} is waiting for your approval', { name: byId[entry.botId]?.name ?? t('A Bot') })
      const subject = (entry.subject ?? entry.tool ?? '').replace(/\s+/g, ' ').trim().slice(0, 100)
      const body = [room?.name, subject].filter(Boolean).join(' · ')
      try {
        // Electron on Windows can drop tagged notifications. `told` deduplicates these requests.
        const note = new Notification(title, { body, silent: false })
        told.add(entry.id)
        visible.set(entry.id, note)
        note.onclick = () => {
          if (!visible.has(entry.id)) return
          close(entry.id)
          window.focus()
          openSession(destinations.get(entry.id))
        }
        note.onclose = () => visible.delete(entry.id)
        note.onerror = () => {
          visible.delete(entry.id)
          console.warn('[ds-bot] Desktop approval notification failed to display')
        }
      } catch { /* A failed OS notification must not interrupt the state subscriber. */ }
    }
  }
  const stopWork = work.subscribe(notify)
  const stopRoster = roster.subscribe(notify)
  const stopStatus = sessionStatus?.subscribe(notify)
  notify()
  return () => {
    stopWork()
    stopRoster()
    stopStatus?.()
    for (const id of visible.keys()) close(id)
  }
}
