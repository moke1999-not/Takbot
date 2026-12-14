import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const types = new Set(['card_claimed', 'receipt_bound', 'result_observed', 'result_accepted', 'card_failed', 'card_retried',
  'dispatch_unknown', 'dispatch_recovered', 'unknown_resolved', 'dispatch_released', 'scheduled_delivery_reclaimed',
  'board_reassigned', 'board_cancel_requested', 'board_cancelled', 'card_cancelled', 'board_interruption_returned',
  'plan_cancelled', 'plan_finished'])

// Never call taskflow.start here: opening a writable scheduler can recover in-flight work.
export function readTaskTimeline(rt, { roomId, planId = null }, ledger) {
  const room = typeof roomId === 'string' && rt.roomOf(roomId)
  if (!room || room.id !== roomId || room.hidden) throw new Error('Unknown group chat')
  if (planId !== null && (typeof planId !== 'string' || !planId.trim() || planId.length > 256)) throw new Error('Invalid plan ID')
  const result = { roomId, name: room.name, plan: null }
  const file = ledger()
  if (!file) return result
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('BEGIN')
    const id = db.prepare('SELECT plan_id FROM room_plans WHERE room=?').get(roomId)?.plan_id
    if (planId !== null && planId !== id) throw new Error('Plan not found in requested group')
    if (!id) return result
    const plan = db.prepare(`SELECT plan_id AS id, goal, principal, status, created_at AS start, ended_at AS end
      FROM plans WHERE room=? AND plan_id=?`).get(roomId, id)
    if (!plan) throw new Error('Plan not found in requested group')
    plan.cards = db.prepare('SELECT card_id AS id, member, goal FROM cards WHERE plan_id=? ORDER BY position').all(id)
    plan.events = []
    // Only expose lifecycle fields. Receipts, approval snapshots and tool payloads stay on the host.
    for (const row of db.prepare('SELECT seq,card_id AS card,type,at,payload FROM events WHERE plan_id=? ORDER BY seq').iterate(id)) {
      if (!types.has(row.type)) continue
      const { payload, ...event } = row
      const data = JSON.parse(payload)
      if (event.type === 'board_reassigned') {
        event.from = data.from
        event.to = data.recipientId
      }
      if (event.type === 'card_claimed') event.attempt = data.attempts
      if (event.type === 'result_observed') event.status = data.status
      const note = event.type === 'result_observed' ? data.text : data.reason
      if (typeof note === 'string') event.note = note.slice(0, 500)
      plan.events.push(event)
    }
    const ids = new Set([plan.principal, room.admin, ...plan.cards.map(card => card.member), ...plan.events.map(event => event.from)])
    result.members = Object.fromEntries(room.members.filter(id => ids.has(id)).map(id => {
      const bot = rt.botOf(id)
      return [id, { id, name: bot?.name ?? id, avatar: bot?.avatar, color: bot?.color }]
    }))
    result.plan = { ...plan, admin: room.admin || plan.principal, now: Date.now() / 1000 }
    return result
  } finally { db.close() }
}
