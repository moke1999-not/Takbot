import { taskflowRoomEnabled } from './monitor.js'

// Sidecar scheduler for error practice sets. It owns discovery and wake-up;
// the host only verifies the exact question-set snapshot when a wake is delivered.
export function createErrorWakeController(rt, state, getService) {
  let disposed = false
  const warn = (label, error) => rt.warn('ds-bot: error wake %s: %s', label, String(error?.message ?? error))

  const accepted = (service, set) => {
    let plan
    try { plan = service.scheduler.planState(set.test_plan_id) }
    catch (error) { if (error?.code === 'plan_not_found') return false; throw error }
    if (plan.room !== set.room || plan.status !== 'completed') return false
    const card = plan.cards.find(item => item.id === set.test_card_id)
    return Boolean(card) && card.state === 'verified' && card.member === set.tester_bot
      && service.scheduler.resultPayload(plan.plan_id, card.id).status === 'settled'
  }

  const authorized = (room, sender, wake, sessionId) => {
    if (disposed || rt.readOnly() !== undefined || !taskflowRoomEnabled(room)) return false
    if (!wake || wake.status !== 'pending' || room.admin !== sender || !state.member(room, sender)) return false
    if (sessionId !== undefined && room.sessions?.[sender] !== sessionId) return false
    const service = getService()
    const cases = service?.errorCases
    if (!cases) return false
    const set = cases.get(room.id, wake.question_set_id)
    if (!set) return false
    if (wake.kind === 'assign') return set.status === 'unassigned' && set.occurrences >= 3
    if (wake.kind === 'accepted') return set.status === 'assigned' && Boolean(set.test_plan_id)
      && Boolean(set.test_card_id) && accepted(service, set)
    return false
  }

  const eventFor = (room, wake) => ({ event: wake.kind === 'assign' ? 'error_set_ready' : 'error_set_accepted',
    wakeId: wake.wake_id, from: { id: room.admin, name: state.bot(room.admin)?.name ?? room.admin },
    to: { id: room.admin, name: state.bot(room.admin)?.name ?? room.admin } })

  const textFor = (wake, set) => wake.kind === 'assign'
    ? `本群已有重点错误题集达到三次：${set.error_text.slice(0, 800)}\n请用 taskflow_error_cases 核对，再用 taskflow_error_assign_test 把最小复现测试派给原犯错 Bot 以外的成员。`
    : `独立最小测试已验收，可固化真题集：${set.error_text.slice(0, 800)}\n请用 taskflow_error_answer 处理题集 ${set.id}；宿主只接受已完成计划中已验收的测试卡。`

  return {
    async scan(room) {
      if (disposed || rt.readOnly() !== undefined || !taskflowRoomEnabled(room)) return []
      const service = getService()
      const cases = service?.errorCases
      if (!cases || !state.member(room, room.admin)) return []
      const handled = []
      for (const item of cases.pending(room.id)) {
        if (item.kind === 'accepted' && !accepted(service, item.questionSet)) continue
        const wakeId = cases.wakeKey(item.kind, item.questionSet.id, item.fingerprint)
        if (!cases.reserveWake(room.id, wakeId, item.kind, item.questionSet.id, item.fingerprint)) continue
        const wake = cases.wake(wakeId)
        if (!authorized(room, room.admin, wake)) { cases.finishWake(wakeId, 'stale'); continue }
        const event = eventFor(room, wake)
        const text = textFor(wake, item.questionSet)
        try {
          if (typeof rt.postTaskToRoom !== 'function') throw new Error('native_task_delivery_unavailable')
          const latest = state.room(room.id)
          if (!latest || !authorized(latest, latest.admin, cases.wake(wakeId))) { cases.finishWake(wakeId, 'stale'); continue }
          await rt.postTaskToRoom(latest, state.bot(latest.admin), text, { progress: true, taskflowEvent: event,
            mentions: { ids: [latest.admin], all: false } })
          handled.push({ wakeId, kind: item.kind, questionSetId: item.questionSet.id })
        } catch (error) {
          cases.wakeError(wakeId, error?.message ?? error)
          warn('deliver', error)
        }
      }
      cases.expire()
      return handled
    },
    canClaim(roomId, sender, event, sessionId) {
      const room = state.room(roomId)
      return Boolean(room) && ['error_set_ready', 'error_set_accepted'].includes(event?.event)
        && authorized(room, sender, getService()?.errorCases?.wake(event.wakeId), sessionId)
    },
    dispose() { disposed = true },
  }
}
