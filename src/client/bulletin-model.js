// Display policy only: never delete ledger rows or infer acceptance from submission.
export const PLANNER_FOLD_THRESHOLD = 5
export const bulletinSettled = card => ['verified', 'cancelled'].includes(card.state)

export function bulletinProject(plan, room) {
  if (!plan || !room || (plan.room && plan.room !== room.id)) return null
  const goals = [room.goal, ...(room.pastGoals ?? [])].filter(Boolean)
  if (plan.group_goal_id) return goals.find(goal => goal.id === plan.group_goal_id) ?? { id: plan.group_goal_id }
  if (plan.group_goal_id === '' || plan.schedule) return null
  // Match legacy bindings the same way as the existing taskflow reflection gate.
  const createdAt = plan.created_at * 1000
  if (!Number.isFinite(createdAt)) return null
  return goals.find(goal => createdAt >= goal.createdAt && (goal.endedAt == null || createdAt <= goal.endedAt)) ?? null
}

export function bulletinItems(plan, project, forceFold = false, keepSettled = false) {
  const board = plan?.bulletin
  const retained = keepSettled || Boolean(project && project.status !== 'complete')
  const entries = (board?.entries ?? []).filter(card => !bulletinSettled(card) || retained)
  const principalByCard = new Map((board?.principalTasks ?? []).map(task => [task.cardId, task]))
  const planner = entries.filter(card => principalByCard.has(card.id) || bulletinSettled(card))
  const executor = entries.filter(card => !principalByCard.has(card.id) && !bulletinSettled(card)
    && (card.state !== 'pending' || card.review?.decision === 'approve'))
  const fold = forceFold || planner.length > PLANNER_FOLD_THRESHOLD
  const finished = fold ? planner.filter(bulletinSettled) : []
  const deferred = fold ? planner.filter(card => card.state === 'pending' && card.review?.decision === 'hold' && !card.awaitingApproval
    && principalByCard.get(card.id)?.kind === 'review') : []
  const collapsed = new Set([...finished, ...deferred])
  const primary = planner.filter(card => !collapsed.has(card))
  const total = planner.length + executor.length
  const hidden = !board?.enabled || (!total && ((board.entries?.length ?? 0) > 0 || ['completed', 'cancelled'].includes(plan.status)))
  return { hidden, executor, planner, primary, deferred, finished, principalByCard, total }
}
