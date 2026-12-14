import { randomUUID } from 'node:crypto'
import { taskflowRoomEnabled } from './monitor.js'

const REMINDER_LIMIT = 2
const DELIVERY_WINDOW = 300

function history(scheduler, planId, card) {
  return scheduler.events(planId).filter(event => event.card_id === card.id && event.payload?.attempt === card.attempts)
}

function lastFailure(events) {
  const last = events.findLast(event => ['worker_turn_interrupted', 'worker_interruption_stopped'].includes(event.type))
  return last?.type === 'worker_turn_interrupted' ? last : undefined
}

export function recoveringWorker(scheduler, planId, card) {
  return card.attempts > 0 && Boolean(lastFailure(history(scheduler, planId, card)))
}

export function returnInterruptedFailure(scheduler, planId, card, principal, terminal) {
  return scheduler.write(() => {
    const current = scheduler.card(planId, card.id)
    if (current.state !== 'failed' || current.terminal_event_id !== terminal) return
    const events = history(scheduler, planId, card)
    if (!lastFailure(events)) return
    const reminders = events.filter(event => event.type === 'worker_reminder_reserved' && event.payload.interruption).length
    return scheduler.board.returnInterrupted(planId, card.id, principal, reminders, current.fail_reason)
  })
}

export function validInterruptionReminder(scheduler, reservation, events) {
  const failure = lastFailure(events)
  if (!reservation.payload.interruption) return !failure
  const latest = events.findLast(event => event.type === 'worker_reminder_reserved' && event.payload.interruption)
  return failure && failure.seq < reservation.seq && latest?.seq === reservation.seq
    && scheduler.clock() - reservation.at < DELIVERY_WINDOW
    && !events.some(event => event.type === 'worker_interruption_delivery_failed' && event.payload.id === reservation.payload.id)
}

function currentCard(scheduler, room, planId, cardId) {
  if (!taskflowRoomEnabled(room) || !room.members.includes(room.admin)) return
  const plan = scheduler.db.prepare('SELECT room, principal, status FROM plans WHERE plan_id=?').get(planId)
  if (plan?.room !== room.id || plan.principal !== room.admin || plan.status !== 'open') return
  const card = scheduler.db.prepare('SELECT * FROM cards WHERE plan_id=? AND card_id=?').get(planId, cardId)
  if (!card || card.member === room.admin || !room.members.includes(card.member) || card.terminal_event_id) return
  if (card.state !== 'dispatching' && (!['running', 'unknown'].includes(card.state) || !card.receipt)) return
  return { id: cardId, member: card.member, state: card.state, attempts: card.attempts, receipt: card.receipt, goal: card.goal }
}

export function recordWorkerTurn(scheduler, room, member, source, kind, code) {
  const task = source?.taskflowEvent
  if (source?.kind !== 'taskflow' || source.roomId !== room?.id || !source.exchangeId
    || task?.from?.id !== room?.admin || task?.to?.id !== member || !['assigned', 'reminded'].includes(task.event)) return false
  return scheduler.write(() => {
    const { planId, cardId } = task
    const card = currentCard(scheduler, room, planId, cardId)
    if (!card || card.member !== member) return false
    const claim = scheduler.board.claimId(planId, cardId)
    const events = history(scheduler, planId, card)
    const reminder = task.reminder && events.find(event => event.type === 'worker_reminder_claimed' && event.payload.id === task.reminder.id)
    if (task.event === 'reminded') {
      if (!reminder || task.reminder.attempt !== card.attempts) return false
    } else if (task.assignment) {
      if (task.assignment.attempt !== card.attempts || task.assignment.claim !== claim
        || !scheduler.board.deliveryAdmitted(planId, cardId, claim)) return false
    } else if (card.attempts !== 1 || scheduler.board.enabled(planId) || !card.receipt) return false

    const automatic = reminder?.payload.interruption === true
    const stopped = kind === 'aborted'
    if (stopped ? !lastFailure(events) : !['error', 'interrupted'].includes(kind)
      && !(automatic && ['completed', 'max-tokens'].includes(kind))) return false
    if (events.some(event => event.type === 'worker_turn_interrupted' && event.payload.exchangeId === source.exchangeId)) return true
    scheduler.event(planId, cardId, stopped ? 'worker_interruption_stopped' : 'worker_turn_interrupted', {
      attempt: card.attempts, claim, member, exchangeId: source.exchangeId, kind,
      ...(reminder ? { reminderId: reminder.payload.id } : {}),
      ...(code ? { reason: String(code).slice(0, 100) } : {}),
    })
    return true
  })
}

export function interruptedWorkerCards(scheduler, roomId) {
  return scheduler.db.prepare(`SELECT DISTINCT c.plan_id, c.card_id FROM plans p
    JOIN cards c ON c.plan_id=p.plan_id JOIN events e ON e.plan_id=p.plan_id AND e.card_id=c.card_id
    WHERE p.room=? AND p.status='open' AND c.state IN ('running','unknown') AND c.receipt IS NOT NULL
      AND c.terminal_event_id IS NULL AND e.type='worker_turn_interrupted'`).all(roomId)
}

export async function recoverInterruptedWorkers(service, room, cards, memberBusy, stopped) {
  const scheduler = service.scheduler
  for (const { plan_id: planId, card_id: cardId } of cards) {
    if (stopped()) return
    const scope = { room, botId: room.admin }
    const event = scheduler.write(() => {
      const card = currentCard(scheduler, room, planId, cardId)
      if (!card?.receipt || memberBusy(card.member)) return
      const events = history(scheduler, planId, card)
      const failure = lastFailure(events)
      if (!failure) return
      if (!scheduler.board.canContinue(planId, cardId)) {
        scheduler.board.holdScopeInWrite(planId, cardId, { principal: room.admin, member: card.member, attempt: card.attempts,
          reason: 'The project scope changed before recovery. Review the original task and existing work before releasing it again.' })
        return
      }
      const reservations = events.filter(event => event.type === 'worker_reminder_reserved' && event.payload.interruption)
      const previous = reservations.at(-1)
      if (card.state === 'unknown') {
        scheduler.db.prepare("UPDATE cards SET state='running' WHERE plan_id=? AND card_id=?").run(planId, cardId)
        scheduler.event(planId, cardId, 'worker_interruption_recovered', { attempt: card.attempts, member: card.member })
      }
      if (previous && validInterruptionReminder(scheduler, previous, events)) return
      if (reservations.length >= REMINDER_LIMIT) {
        scheduler.board.returnInterrupted(planId, cardId, room.admin, reservations.length)
        return
      }
      const reminder = { id: randomUUID(), attempt: card.attempts }
      scheduler.event(planId, cardId, 'worker_reminder_reserved', { ...reminder, interruption: true })
      return { ...service.taskEvent(scope, { plan_id: planId }, card, 'reminded', card.member), reminder }
    })
    if (!event) continue
    let sent = false
    try {
      sent = await service.postWorkerReminder(scope, event, '上次执行回合中断，请先核对进展，再继续原任务。') !== false
    } catch (error) {
      service.log('warn', `taskflow: interruption reminder for ${planId}/${cardId} failed: ${error?.code ?? 'UNKNOWN'}`)
    }
    if (!sent) scheduler.write(() => {
      if (!history(scheduler, planId, { id: cardId, attempts: event.reminder.attempt })
        .some(row => row.type === 'worker_reminder_claimed' && row.payload.id === event.reminder.id)) {
        scheduler.event(planId, cardId, 'worker_interruption_delivery_failed', event.reminder)
      }
    })
  }
}
