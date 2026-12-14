// Global intake lives in the team's single-writer state.json, not a second scheduler.
export const WORKSPACE_TASK_STATUSES = new Set(['pending', 'claimed', 'running', 'blocked', 'completed', 'failed', 'cancelled'])
export const taskId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)
export const requestId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
export const bounded = (value, max) => typeof value === 'string' ? value.slice(0, max) : ''
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function normalizeWorkspaceTasks(value) {
  const tasks = Object.create(null)
  for (const [key, row] of Object.entries(object(value?.tasks) ? value.tasks : {})) {
    if (!object(row) || !taskId(key) || row.id !== key || !requestId(row.requestId)
      || typeof row.text !== 'string' || !row.text.trim() || row.text.length > 12000
      || !Number.isFinite(row.createdAt) || !Number.isFinite(row.updatedAt)) continue
    const owner = row.owner
    const validOwner = object(owner) && ['room', 'bot'].includes(owner.kind) && taskId(owner.id) && taskId(owner.botId)
    const status = WORKSPACE_TASK_STATUSES.has(row.status) ? row.status : 'blocked'
    const dispatch = row.dispatch
    const validDispatch = object(dispatch) && taskId(dispatch.token) && taskId(dispatch.hostId)
      && taskId(dispatch.exchangeId) && typeof dispatch.sessionId === 'string' && dispatch.sessionId.length <= 256
      && Number.isSafeInteger(dispatch.attempt) && dispatch.attempt > 0
      && ['sending', 'sent', 'uncertain'].includes(dispatch.phase)
    tasks[key] = {
      id: key, requestId: row.requestId.toLowerCase(), text: row.text.trim(), status,
      owner: validOwner ? { kind: owner.kind, id: owner.id, name: bounded(owner.name, 160), botId: owner.botId } : null,
      createdAt: row.createdAt, updatedAt: row.updatedAt,
      reason: bounded(row.reason, 600) || (status === 'pending' ? 'Waiting for a clear responsibility match.' : ''),
      ...(row.progress ? { progress: bounded(row.progress, 2000) } : {}),
      ...(row.result ? { result: bounded(row.result, 6000) } : {}),
      ...(validDispatch ? { dispatch: { token: dispatch.token, hostId: dispatch.hostId, exchangeId: dispatch.exchangeId,
        sessionId: dispatch.sessionId, attempt: dispatch.attempt, phase: dispatch.phase } } : {}),
      ...(object(row.plan) && taskId(row.plan.roomId) && taskId(row.plan.planId)
        ? { plan: { roomId: row.plan.roomId, planId: row.plan.planId } } : {}),
      activity: (Array.isArray(row.activity) ? row.activity : []).filter(item => taskId(item?.id) && Number.isFinite(item.at))
        .slice(-20).map(item => ({ id: item.id, at: item.at, text: bounded(item.text, 600) })),
    }
    if (validOwner && !validDispatch && !['completed', 'failed', 'cancelled'].includes(status)) {
      tasks[key].status = 'blocked'
      tasks[key].reason = 'Saved assignment has no verifiable delivery attempt; manual recovery is required.'
    }
  }
  return { version: 1, tasks }
}
