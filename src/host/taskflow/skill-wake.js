import { taskflowRoomEnabled } from './monitor.js'

// Bridge from plugin reservations to native task delivery. It never constructs
// or changes a plan; the wake id identifies the durable skill reminder itself.
export function createSkillWakeController(rt, state, getKnowledge, eligiblePlanIds) {
  let disposed = false
  const getWake = () => {
    if (disposed) return null
    const knowledge = getKnowledge()
    const provider = typeof rt.ctx.get === 'function' ? rt.ctx.get('skillUpgradePolicy') : null
    return knowledge && provider?.forKnowledge(knowledge)?.wake || null
  }
  const current = room => taskflowRoomEnabled(room) && room.admin && state.member(room, room.admin)
  const authorized = (roomId, sender, event) => {
    if (rt.readOnly() !== undefined || event?.event !== 'skill_insight_review') return false
    const room = state.room(roomId)
    return Boolean(current(room) && room.admin === sender && event.from?.id === sender && event.to?.id === sender)
  }
  return {
    async scan(room) {
      if (rt.readOnly() !== undefined || !current(room)) return false
      const wake = getWake()
      if (!wake) return false
      const planIds = eligiblePlanIds(room.id)
      if (planIds.length < 10) return false
      const reserved = wake.reserve(room.id, room.admin, planIds)
      if (!reserved) return false
      const latest = state.room(room.id)
      const sender = latest && state.bot(reserved.principal)
      if (!current(latest) || latest.admin !== reserved.principal || !sender) {
        wake.markUnknown(reserved.id)
        return false
      }
      const event = { event:'skill_insight_review', wakeId:reserved.id,
        from:{id:reserved.principal,name:sender.name}, to:{id:reserved.principal,name:sender.name} }
      const text = `本群已有 ${reserved.sourceCount} 条不同计划的未占用心得。请调用 taskflow_skill_insights，先明确在哪类任务中要提升什么能力，以及怎样验收。若十条来源支持同一可复用方法和该场景的提升目标，调用 taskflow_skill_propose_method 预览方法步骤和验证证据，再确认创建草稿并安排双审。代码可看效率、简洁度、成功率；UI 按任务选择简洁、丰富或突出视觉表现。证据不足时先保留来源。`
      try {
        if (typeof rt.postTaskToRoom !== 'function') throw new Error('native_task_delivery_unavailable')
        await rt.postTaskToRoom(latest,sender,text,{progress:true,taskflowEvent:event,mentions:{ids:[reserved.principal],all:false}})
        return true
      } catch (error) { if (!disposed) wake.markUnknown(reserved.id); throw error }
    },
    dispose() { disposed = true },
    canClaim(roomId, sender, event) {
      return authorized(roomId, sender, event)
        && getWake()?.canClaim(event.wakeId, roomId, sender, () => eligiblePlanIds(roomId)) === true
    },
    claim(roomId, sender, event, sessionId) {
      return Boolean(sessionId) && authorized(roomId, sender, event) && state.room(roomId).sessions?.[sender] === sessionId
        && getWake()?.claim(event.wakeId, roomId, sender, () => eligiblePlanIds(roomId)) === true
    },
  }
}
