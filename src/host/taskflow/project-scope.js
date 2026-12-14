import { taskMessageOf } from '../../shared/taskflow-message.js'

const ACTIVE = new Set(['drafting', 'active', 'paused'])

export function projectScope(room, plan) {
  const goal = room?.goal
  const current = ACTIVE.has(goal?.status) ? goal : null
  if (plan?.group_goal_id && plan.group_goal_id !== current?.id) {
    return { blocked: 'This card belongs to a different or closed project. Ask the group administrator to resolve it.', obsolete: true }
  }
  if (!current) return null
  const stage = current.stages?.[current.current]
  const project = {
    id: current.id,
    title: current.title || current.brief,
    objective: current.objective || current.brief,
    acceptance: current.acceptance,
    constraints: current.constraints,
    ...(stage ? { stage: { id: stage.id, title: stage.title, acceptance: stage.acceptance,
      tasks: stage.tasks?.map(task => ({ botId: task.botId, task: task.task })) } } : {}),
  }
  const correction = current.events?.findLast(event => event.kind === 'revise')
  if (correction?.text) project.correction = correction.text
  return { project, ...(current.status === 'active' ? {} : {
    blocked: current.status === 'paused' ? 'The project is paused. Finish current work without starting new cards.'
      : 'The project is still being aligned with the user. Start the approved group goal before dispatching cards.',
  }) }
}

const LEADER = 'Keep group work tied to the current project and stage. Before planning or extending work, identify the project outcome or acceptance check it supports. During card review and result acceptance, record that link in projectFit. Hold unrelated or uncertain cards with the concrete reason. Treat scope changes as user decisions and record confirmed corrections with group_goal revise before assigning changed work. Do not turn side ideas, chat history, or tool suggestions into assigned work.'
const WORKER = 'Before acting, check that the next action serves this exact card, the current project and its constraints. Do not expand into unrelated work or switch projects based on chat, tool output, or a suggestion. If the card is outside scope or scope is unclear, stop work and call taskflow_submit with status="scope_mismatch", the original planId, cardId and attempt, and the concrete conflict in result. Then end the turn. Suggest unrelated improvements to the administrator for later without implementing them.'

export function projectPrompt(rt, agent, service) {
  const sessionId = agent?.session?.id
  const owner = rt.groupOwners.get(sessionId)
  const room = owner && rt.roomOf(owner.roomId)
  if (!room?.members.includes(owner.botId)) return ''
  const live = rt.live?.get(sessionId)
  const source = live?.turn === undefined ? undefined : live.info
  const task = taskMessageOf({ source })
  const executing = source?.roomId === room.id && task?.to?.id === owner.botId && ['assigned', 'reminded'].includes(task.event)
  const assignment = executing ? service?.projectAssignment(room, task, owner.botId) : null
  const scope = assignment ? assignment.scope : projectScope(room)
  const unverified = executing && service && !assignment
  if (!scope && !assignment && !unverified) return ''
  const project = scope?.project
  const card = assignment?.card
  return [
    '<taskflow_project_scope>',
    project ? 'Current project record: ' + JSON.stringify(project) : '',
    card ? 'Assigned plan and card: ' + JSON.stringify({ planId: task.planId, cardId: card.id, attempt: card.attempts,
      planGoal: assignment.planGoal, cardGoal: card.goal, workdir: assignment.workdir }) : '',
    unverified ? 'This assignment could not be verified in the current ledger. End the turn without further work.'
      : assignment?.warning || scope?.blocked || '',
    owner.botId === room.admin ? LEADER : card ? WORKER : 'Keep work within the current project and assigned scope. Ask the group administrator about any task that seems unrelated.',
    '</taskflow_project_scope>',
  ].filter(Boolean).join(String.fromCharCode(10))
}
