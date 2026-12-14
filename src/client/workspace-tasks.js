import { call } from './api.js'

export const WORKSPACE_TASK_LABELS = {
  pending: 'Awaiting pickup', claimed: 'Principal assigned', running: 'Task in progress',
  blocked: 'Task blocked', completed: 'Task completed', failed: 'Task failed', cancelled: 'Task cancelled',
}

export function mergeWorkspaceTasks(previous, incoming) {
  const tasks = new Map(previous.map(task => [task.id, task]))
  for (const task of incoming) {
    const old = tasks.get(task.id)
    if (!old || (task.updatedAt ?? 0) >= (old.updatedAt ?? 0)) tasks.set(task.id, task)
  }
  return [...tasks.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 100)
}

// Keep the identity after an uncertain response; retrying unchanged text is not a new task.
export function createWorkspacePublisher(request = call, newId = () => crypto.randomUUID()) {
  let pending
  let flight
  return text => {
    if (flight) return flight
    const value = text.trim()
    if (!value || value.length > 12_000) return Promise.reject(new Error('Task text must contain 1–12000 characters'))
    if (pending?.text !== value) pending = { requestId: newId(), text: value }
    const payload = pending
    flight = Promise.resolve().then(() => request('workspace-task-publish', payload)).then(answer => {
      if (!answer?.task?.id || answer.task.requestId !== payload.requestId || answer.task.text !== payload.text) {
        throw new Error('Task publication was not confirmed')
      }
      pending = undefined
      return answer.task
    }).finally(() => { flight = undefined })
    return flight
  }
}

export function workspaceSubmitKey(event, enterToSend = true) {
  if (event.key !== 'Enter' || event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229 || event.nativeEvent?.keyCode === 229 || event.shiftKey) return false
  return enterToSend ? !event.ctrlKey && !event.metaKey && !event.altKey : !!(event.ctrlKey || event.metaKey) && !event.altKey
}

// One read at a time; unmount aborts both the read and all later polling.
export function watchWorkspaceTasks(publish, { request = call, interval = 5000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const controller = new AbortController()
  let timer
  let stopped = false
  let tasks = []
  const poll = async () => {
    try {
      const answer = await request('workspace-task-state', {}, controller.signal)
      if (stopped) return
      if (!Array.isArray(answer?.tasks)) throw new Error('Invalid task bulletin response')
      tasks = answer.tasks
      publish({ tasks, error: '' })
    } catch (error) {
      if (!stopped) publish({ tasks, error: error.message })
    } finally {
      if (!stopped) timer = setTimer(poll, interval)
    }
  }
  void poll()
  return () => { stopped = true; clearTimer(timer); controller.abort() }
}
