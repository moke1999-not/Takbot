// The floor is a view of existing groups; opening it never creates or renames one.
export const MEETING_POSITIONS = [
  { x: 293, y: 143, width: 211, height: 136 },
  { x: 536, y: 143, width: 211, height: 136 },
  { x: 779, y: 143, width: 211, height: 136 },
  { x: 293, y: 311, width: 211, height: 136 },
  { x: 536, y: 311, width: 211, height: 136 },
  { x: 779, y: 311, width: 211, height: 136 },
]

export function floorRooms(roster) {
  return (roster.rooms ?? []).filter(room => !room.hidden)
    .slice().sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id))
}

export function roomActivity(room, roster, work = {}, statuses = new Map()) {
  const parts = new Set([room.id, room.sessionId, ...(room.parts ?? [])].filter(Boolean))
  const entries = Object.entries(work.rooms ?? {}).filter(([id]) => parts.has(id)).flatMap(([, entries]) => entries)
  const working = new Set(entries.map(entry => entry.botId))
  const waiting = (work.approvals ?? []).some(entry => entry.roomId === room.id)
    || (work.taskConfirmations ?? []).some(entry => entry.roomId === room.id)
    || [...parts].some(id => roster.questions?.[id] || statuses.get(id)?.pendingInteraction)
  return { working: working.size, state: waiting ? 'waiting' : working.size ? 'working' : 'idle' }
}
export function reviewCards(snapshots) {
  return Object.values(snapshots).flatMap(snapshot => (snapshot.plans ?? []).flatMap(plan =>
    (plan.bulletin?.principalTasks ?? []).filter(task => task.kind === 'review').flatMap(task => {
      const card = plan.bulletin.entries?.find(card => card.id === task.cardId)
      return card ? [{ roomId: snapshot.roomId, planId: plan.plan_id, card }] : []
    })))
}
