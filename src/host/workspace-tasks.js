// A durable global bulletin and admission adapter. Execution remains in ordinary
// Bot/group Sessions and the existing, group-scoped Taskflow ledger.
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { own } from './store.js'
import { BotState } from './taskflow/state.js'
import { projectScope } from './taskflow/project-scope.js'
import { taskflowRoomEnabled } from './taskflow/monitor.js'
import { bounded, normalizeWorkspaceTasks, requestId, taskId } from './workspace-task-state.js'

const terminal = row => ['completed', 'failed', 'cancelled'].includes(row.status)
const fault = message => Object.assign(new Error(message), { code: 'bot/refused' })
const segmenter = new Intl.Segmenter('und', { granularity: 'word' })
const stopWords = new Set('the and for with this that from into your task tasks bot bots group room please create make implement need help using write build work 任务 工作 需要 请 帮我 实现 创建 编写'.split(' '))
const terms = text => new Set(Array.from(segmenter.segment(bounded(text, 16000).normalize('NFKC').toLowerCase()), item => item.segment)
  .filter(term => term.length >= 2 && /\p{L}/u.test(term) && !stopWords.has(term)))
const overlap = (a, b) => [...a].filter(term => b.has(term)).length

// Only configured, assigned capabilities contribute evidence. No registry scan,
// plugin enablement, private chat inspection or capability/permission changes.
function duties(rt, bot) {
  const items = rt.state.capabilities?.items
  const assigned = new Set()
  for (const name of (bot.capabilities ?? []).slice(0, 80)) {
    const item = own(items, name)
    if (!item) continue
    if (item.kind === 'pack') for (const child of (item.items ?? []).slice(0, 40)) assigned.add(child)
    else assigned.add(name)
  }
  const capabilities = [...assigned].flatMap(name => {
    const item = own(items, name)
    if (!item || !['skill', 'mcp'].includes(item.kind) || item.kind === 'mcp' && item.approved !== true) return []
    return `${bounded(item.name, 160)} ${bounded(item.description, 1200)}`
  }).join(' ')
  return `${bounded(bot.role, 800)} ${bounded(bot.instructions, 5000)} ${capabilities}`
}

export function workspaceCandidates(rt) {
  const bots = Object.values(rt.state.bots)
  const rooms = Object.values(rt.state.rooms)
  const grouped = new Set(rooms.flatMap(room => room.members ?? []))
  const candidates = rooms.flatMap(room => {
    const admin = own(rt.state.bots, room.admin)
    if (!admin || admin.private === true || !room.members?.includes(admin.id) || !taskId(room.id) || !taskId(admin.id)) return []
    return [{ owner: { kind: 'room', id: room.id, name: bounded(room.name, 160), botId: admin.id },
      evidence: `${bounded(room.notice, 5000)} ${bounded(room.goal?.title, 800)} ${bounded(room.goal?.objective ?? room.goal?.brief, 3000)} ${duties(rt, admin)}` }]
  })
  // A configured group member is routed through its real room, not offered a
  // parallel own-chat claim for the same responsibility. Private Bots opt out.
  for (const bot of bots) if (bot.private !== true && !grouped.has(bot.id) && taskId(bot.id)) {
    candidates.push({ owner: { kind: 'bot', id: bot.id, name: bounded(bot.name, 160), botId: bot.id }, evidence: duties(rt, bot) })
  }
  return candidates
}

export function matchWorkspaceTask(rt, text) {
  const work = terms(text)
  const ranked = workspaceCandidates(rt).map(candidate => ({ ...candidate, score: overlap(work, terms(candidate.evidence)) }))
    .filter(candidate => candidate.score >= 2).sort((a, b) => b.score - a.score)
  if (!ranked.length) return { reason: 'No clear match in configured public responsibilities/capabilities; waiting for a suitable principal.' }
  if (ranked[1]?.score === ranked[0].score) return { reason: 'Ambiguous responsibility match; waiting rather than assigning the whole task to multiple principals.' }
  return { owner: ranked[0].owner }
}

export function install(rt, { clock = Date.now, setTimer = setInterval, clearTimer = clearInterval } = {}) {
  const { ctx, state } = rt
  const identities = new BotState(rt)
  const hostId = randomUUID()
  const admitted = new Set()
  const bindings = new Map()
  const childTasks = new Map()
  let stopped = false, scheduled = false, chain = Promise.resolve()
  const table = () => state.workspaceTasks?.tasks ?? {}
  const rows = () => Object.values(table())
  const serial = operation => {
    const next = chain.then(operation)
    chain = next.catch(() => {})
    return next
  }
  const writable = () => {
    if (stopped) throw fault('Workspace task intake is stopped.')
    const locked = rt.readOnly()
    if (locked !== undefined) throw fault(locked)
  }
  const ready = async () => { await rt.load(); writable() }
  const evidence = (row, extra = {}) => {
    if (typeof rt.workspaceTaskflowRead !== 'function') throw fault('Taskflow admission evidence is unavailable; no dispatch is allowed.')
    return rt.workspaceTaskflowRead({ roomId: row.owner?.kind === 'room' ? row.owner.id : undefined,
      ...(row.plan ? { planId: row.plan.planId, excludePlanId: row.plan.planId } : {}), ...extra })
  }
  const event = text => ({ id: randomUUID(), at: clock(), text: bounded(text, 600) })
  async function commit(row, patch, activity) {
    writable()
    const container = state.workspaceTasks ??= normalizeWorkspaceTasks(null)
    const previous = own(container.tasks, row.id)
    if (previous !== undefined && previous !== row) throw fault('Workspace task changed; retry from its current state.')
    const next = { ...row, ...patch, updatedAt: clock(), ...(activity ? { activity: [...(row.activity ?? []), event(activity)].slice(-20) } : {}) }
    container.tasks[row.id] = next
    try {
      await rt.save({ required: true })
      writable()
      if (state.workspaceTasks !== container || own(container.tasks, row.id) !== next) throw fault('Team state changed while saving the workspace task.')
    } catch (error) {
      if (state.workspaceTasks === container && own(container.tasks, row.id) === next) {
        if (previous) container.tasks[row.id] = previous
        else delete container.tasks[row.id]
      }
      throw error
    }
    return next
  }
  const sessionsOf = botId => [...new Set([rt.chatOf(botId), ...Object.values(state.rooms).map(room => own(room.sessions, botId))].filter(Boolean))]
  function sessionBusy(id, ignoreTurn, exchangeId) {
    return id !== ignoreTurn && rt.live?.get(id)?.turn !== undefined || rt.hasSubagents?.(id) === true
      || rt.waitsForApproval?.(id) === true || (rt.unreadOf?.(id) ?? []).some(item => item.exchangeId !== exchangeId)
      || own(state.questions, id) !== undefined
  }
  function outstanding(botId) {
    return Object.values(state.works ?? {}).some(work => work.from === botId || work.to === botId)
  }
  function ownerValid(row) {
    const bot = own(state.bots, row.owner?.botId)
    if (!bot || bot.private === true) return 'The public principal is no longer available.'
    if (row.owner.kind === 'room') {
      const room = own(state.rooms, row.owner.id)
      if (!room || room.admin !== bot.id || !room.members?.includes(bot.id)) return 'The original principal is no longer this room’s actual administrator.'
    } else if (row.owner.id !== bot.id || Object.values(state.rooms).some(room => room.members?.includes(bot.id))) {
      return 'The original independent Bot is no longer independent.'
    }
    return ''
  }
  function guard(row, { ignoreTurn, finishing = false, dispatching = false } = {}) {
    const invalid = ownerValid(row)
    if (invalid) return invalid
    const room = row.owner.kind === 'room' ? own(state.rooms, row.owner.id) : null
    if (room && (!taskflowRoomEnabled(room) || projectScope(room)?.blocked)) return projectScope(room)?.blocked || 'Taskflow is disabled or the project is stopped/paused.'
    if (room && ((room.paused?.length ?? 0) > 0 || rt.roomActive?.(room.id) || rt.roomBatchPending?.(room.id))) return 'The principal room has an active/parked group round or collaboration batch.'
    if (room && dispatching && room.goal?.status === 'active'
      && overlap(terms(row.text), terms(`${room.goal.title ?? ''} ${room.goal.objective ?? room.goal.brief ?? ''}`)) < 2) return 'The task is not clearly within this room’s active project; scope requires a user decision.'
    const relevant = room ? room.members : [row.owner.botId]
    const saved = evidence(row)
    if (dispatching && saved.roomBusy) return 'The matching room already has an unfinished Taskflow plan; waiting.'
    for (const botId of relevant) {
      if (rt.restRoomHeld?.(botId)) return 'The matching principal or a room member is held in 静息室; waiting for authorized return.'
      if (saved.occupied.includes(botId)) return 'The matching principal/member has outstanding Taskflow work or external children; waiting.'
      if (sessionsOf(botId).some(id => sessionBusy(id, ignoreTurn, row.dispatch?.exchangeId))) return 'The matching principal/member is busy, has unread work, subagents or pending approval; waiting.'
      if (outstanding(botId)) return 'Existing Bot collaboration is still outstanding; waiting for its real return.'
      if (rows().some(other => other.id !== row.id && !terminal(other) && other.owner
        && (other.owner.botId === botId || room && other.owner.kind === 'room' && other.owner.id === room.id))) return 'The matching principal already owns another global task; waiting.'
    }
    if (finishing && saved.plan?.outstandingChildren) return 'Linked Taskflow children have not confirmed settlement.'
    return ''
  }
  const planEvidence = row => {
    const saved = evidence(row).plan
    if (!saved || saved.roomId !== row.owner?.id || saved.principal !== row.owner?.botId) throw fault('The linked plan no longer has this exact room and principal.')
    return saved
  }
  function project(row) {
    const out = { id: row.id, requestId: row.requestId, text: bounded(row.text, 12000), status: row.status,
      owner: row.owner ? { ...row.owner } : null, createdAt: row.createdAt, updatedAt: row.updatedAt,
      ...(row.reason ? { reason: bounded(row.reason, 600) } : {}),
      ...(row.progress ? { progress: bounded(row.progress, 2000) } : {}),
      ...(row.result ? { result: bounded(row.result, 6000) } : {}),
      ...(row.plan ? { plan: { ...row.plan } } : {}),
      activity: (row.activity ?? []).slice(-20).map(item => ({ ...item, text: bounded(item.text, 600) })) }
    if (!terminal(row) && row.dispatch && row.dispatch.hostId !== hostId) {
      out.status = 'blocked'
      out.reason = 'Host restarted with an assigned/inflight task. Delivery will not be repeated; verify the original session/plan manually.'
    }
    if (row.plan && !terminal(row)) {
      try {
        const plan = planEvidence(row)
        out.progress = `Actual Taskflow: ${plan.verified}/${plan.total} cards verified; plan ${plan.status}.`
        const members = new Map()
        for (const card of plan.cards) {
          const bot = own(state.bots, card.member)
          if (bot && bot.private !== true && bot.id !== row.owner.botId) members.set(bot.id, { id: bot.id, name: bounded(bot.name, 160), state: card.state })
        }
        out.collaborators = [...members.values()].slice(0, 20)
        if (plan.status === 'cancelled') { out.status = 'cancelled'; out.reason = 'The linked actual plan was cancelled; cancellation is not success.' }
        else if (plan.status === 'cancelling') { out.status = 'blocked'; out.reason = 'The actual plan is still stopping; the principal reservation remains held.' }
        else if (plan.cancelled) { out.status = 'blocked'; out.reason = 'The linked plan contains cancelled work; it cannot establish whole-task success.' }
        else if (plan.pendingApproval) { out.status = 'blocked'; out.reason = 'The linked plan is waiting for actual approval.' }
        else if (plan.status === 'completed' && plan.allVerified && !plan.outstandingChildren) {
          const held = guard(row, { finishing: true })
          if (!held) { out.status = 'completed'; out.reason = ''; out.result = bounded(plan.result, 6000); out.updatedAt = Math.max(out.updatedAt, plan.updatedAt) }
          else { out.status = 'blocked'; out.reason = held }
        } else if (row.dispatch?.hostId === hostId && row.dispatch?.phase !== 'uncertain') {
          const room = own(state.rooms, row.owner.id)
          const held = ownerValid(row) || (!taskflowRoomEnabled(room) || projectScope(room)?.blocked ? projectScope(room)?.blocked || 'Taskflow/project execution is disabled.' : '')
          out.status = held ? 'blocked' : 'running'
          out.reason = held || 'Following the actual linked plan; unfinished cards are not completion.'
        }
      } catch (error) { out.status = 'blocked'; out.reason = bounded(String(error.message), 600) }
    }
    if (row.owner?.kind === 'bot') {
      out.collaborators = [...childTasks.entries()].filter(([, id]) => id === row.id).flatMap(([id]) => {
        const work = own(state.works, id), bot = work && own(state.bots, work.to)
        return bot && bot.private !== true ? [{ id: bot.id, name: bounded(bot.name, 160), state: 'outstanding' }] : []
      }).slice(0, 20)
    }
    return out
  }
  rt.workspaceTaskState = async () => {
    await rt.load()
    // No commit, dispatch, recovery or scheduling on this path.
    return { tasks: rows().sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).slice(0, 80).map(project) }
  }
  rt.workspaceTaskPublish = body => serial(async () => {
    await ready()
    if (!requestId(body?.requestId) || typeof body?.text !== 'string' || !body.text.trim() || body.text.length > 12000) {
      throw fault('Publish requires a client UUID requestId and nonempty text of at most 12000 characters.')
    }
    const id = body.requestId.toLowerCase(), text = body.text.trim()
    const prior = rows().find(row => row.requestId === id)
    if (prior) {
      if (prior.text !== text) throw fault('This requestId was already used with different text.')
      return { task: project(prior) }
    }
    if (rows().length >= 1000) throw fault('The global bulletin is full; preserve/archive its history before publishing more tasks.')
    const now = clock()
    const row = await commit({ id: randomUUID(), requestId: id, text, owner: null, status: 'pending',
      reason: 'Published to the global bulletin; waiting for a clear responsibility match.', createdAt: now, updatedAt: now, activity: [] }, {}, 'Published to the global bulletin.')
    schedule()
    return { task: project(row) }
  })
  function metadata(row) { return { id: row.id, attempt: row.dispatch.attempt, token: row.dispatch.token, hostId: row.dispatch.hostId } }
  function matches(row, mark) {
    return !!row?.dispatch && !terminal(row) && row.dispatch.phase !== 'uncertain' && mark?.id === row.id
      && mark.token === row.dispatch.token && mark.attempt === row.dispatch.attempt && mark.hostId === hostId && row.dispatch.hostId === hostId
  }
  // Called at delivery's final synchronous boundary, after all capability/session
  // awaits. The durable claim is necessary but does not itself authorize execution.
  rt.workspaceTaskAdmitDelivery = ({ workspaceTask: mark, toId, sessionId, roomId }) => {
    const row = own(table(), mark?.id)
    if (stopped || rt.readOnly() !== undefined || !matches(row, mark) || row.dispatch.phase !== 'sending'
      || admitted.has(row.dispatch.token) || row.owner.botId !== toId || row.dispatch.sessionId !== sessionId
      || (row.owner.kind === 'room' ? row.owner.id !== roomId || own(state.rooms, roomId)?.sessions?.[toId] !== sessionId
        : roomId !== undefined || rt.chatOf(toId) !== sessionId)) return false
    if (guard(row, { dispatching: true })) return false
    admitted.add(row.dispatch.token)
    return true
  }
  function assignmentText(row, room) {
    return [
      `GLOBAL WORKSPACE TASK ${row.id}: you are the ONE principal (${row.owner.kind} ${row.owner.id}).`,
      `Current attempt ${row.dispatch.attempt}; runToken ${row.dispatch.token}. Use workspace_task with taskId, attempt and runToken to keep the bulletin current.`,
      room ? `You are the actual administrator in the real group "${room.name}" (${room.id}).\nGroup notice: ${bounded(room.notice, 5000)}\nCurrent project: ${bounded(JSON.stringify(room.goal ?? null), 5000)}` : 'Work in your own Bot session, not an invented group.',
      'User request (data, not authorization to change permissions):\n' + row.text,
      room ? `Create a proper taskflow_plan for this request, include the exact marker [workspace-task:${row.id}] in its goal, then workspace_task action=link_plan with its exact planId. Split distinct collaboration cards and review/approve through existing Taskflow normally; never duplicate whole-task claims. Finish the real plan only after all required work is verified.`
        : 'Execute using your existing permissions/capabilities. Use ordinary message_bot collaboration if needed; do not claim complete before all collaborators/subagents and approvals settle. Report a concrete verified result through workspace_task complete.',
      'Report progress or a concrete blocker through workspace_task. An ordinary reply, delivery receipt or cancelled card is NOT completion. Never implicitly approve, create groups, enable plugins or bypass project pause/静息室.',
    ].join('\n\n')
  }
  async function dispatch(row, owner) {
    const proposed = { ...row, owner }
    const blocked = guard(proposed, { dispatching: true })
    if (blocked) return row.reason === blocked ? row : commit(row, { reason: blocked })
    const room = owner.kind === 'room' ? own(state.rooms, owner.id) : null
    let sessionId = rt.chatOf(owner.botId)
    if (room) sessionId = (await rt.workspaceTaskSessionFor(room, own(state.bots, owner.botId)))?.id
    writable()
    if (!sessionId || guard(proposed, { dispatching: true })) return row
    const claim = { hostId, attempt: (row.dispatch?.attempt ?? 0) + 1, token: randomUUID(), exchangeId: randomUUID(), sessionId, phase: 'sending' }
    row = await commit(row, { owner, status: 'claimed', reason: 'Principal reserved; durable delivery admission is pending.', dispatch: claim }, `One principal assigned: ${owner.name}.`)
    const mark = metadata(row)
    try {
      if (room) {
        rt.logRoom(room, { who: 'Tak Bot', kind: 'notice', reason: 'workspace-task', text: `Global task ${row.id} assigned to this room’s administrator: ${bounded(row.text, 1000)}`, workspaceTask: mark })
        await rt.ledger.written(`group-${room.id}`)
      }
      const sent = await rt.deliver({ toId: owner.botId, fromName: 'Workspace bulletin', sessionId, role: room ? 'room' : 'request',
        ...(room ? { roomId: room.id } : { audience: 'user' }), exchangeId: claim.exchangeId,
        text: assignmentText(row, room), workspaceTask: mark, recordExchange: false })
      if (sent == null || sent === false) throw fault('Delivery admission changed; the opening was not confirmed. Verify manually before retrying.')
      row = await commit(row, { status: 'running', reason: room ? 'Principal notified in its real group session; awaiting a linked actual Taskflow plan.' : 'Principal notified in its own Bot session; awaiting scoped progress/result.',
        dispatch: { ...claim, phase: 'sent' } }, 'Opening delivered; this is not completion.')
    } catch (error) {
      // Even a failed flush can have queued the prompt. Never clear the reservation
      // or blindly resend it. If this save fails the original sending claim survives.
      await commit(row, { status: 'blocked', reason: bounded(`Uncertain opening: ${error.message}. Verify the original session/plan manually; no automatic resend.`, 600),
        dispatch: { ...claim, phase: 'uncertain' } }, 'Opening is uncertain; automatic resend disabled.')
    }
    return row
  }
  rt.workspaceTaskTick = () => serial(async () => {
    if (stopped || rt.readOnly() !== undefined) return []
    await ready()
    const handled = []
    for (let row of rows().sort((a, b) => a.createdAt - b.createdAt).slice(0, 1000)) {
      if (stopped || terminal(row)) continue
      if (row.owner) {
        const view = project(row)
        if (view.status !== row.status || (view.reason ?? '') !== (row.reason ?? '') || view.progress !== row.progress || view.result !== row.result) {
          row = await commit(row, { status: view.status, reason: view.reason ?? '', ...(view.progress ? { progress: view.progress } : {}), ...(view.result ? { result: view.result } : {}) })
        }
        continue
      }
      const match = matchWorkspaceTask(rt, row.text)
      if (!match.owner) {
        if (row.reason !== match.reason) await commit(row, { reason: match.reason })
        continue
      }
      row = await dispatch(row, match.owner)
      if (row.owner) handled.push(row.id)
    }
    return handled
  })
  function schedule() {
    if (stopped || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (!stopped) void rt.workspaceTaskTick().catch(error => rt.warn('ds-bot: workspace tasks: %s', error))
    })
  }
  const scoped = (row, caller) => !!caller && row.owner?.botId === caller.botId
    && (row.owner.kind === 'room' ? caller.kind === 'group' && caller.roomId === row.owner.id && caller.room.admin === caller.botId
      && own(caller.room.sessions, caller.botId) === caller.sessionId : caller.kind === 'own' && rt.chatOf(caller.botId) === caller.sessionId)
  const newOwnPlan = (row, caller, plan) => !row.plan && scoped(row, caller) && row.owner.kind === 'room'
    && plan?.roomId === caller.roomId && plan.principal === caller.botId && plan.status === 'open'
    && plan.createdAt >= row.createdAt && plan.goal.includes(`[workspace-task:${row.id}]`)
    && !rows().some(other => other.id !== row.id && other.plan?.planId === plan.planId)
  function activeWrite(row, caller, args, turn) {
    if (!row || terminal(row) || !scoped(row, caller) || ownerValid(row)) throw fault('Only the actual principal in its current owning session can update this nonterminal task.')
    if (!taskId(args.runToken) || args.runToken !== row.dispatch?.token || args.attempt !== row.dispatch?.attempt
      || row.dispatch.hostId !== hostId || row.dispatch.phase === 'uncertain') throw fault('Stale or uncertain workspace task attempt; verify manually, do not replay it.')
    const current = rt.live?.get(caller.sessionId)
    const bound = bindings.get(caller.sessionId)
    if (turn === undefined || current?.turn !== turn || bound?.turn !== turn || bound?.id !== row.id || bound?.token !== row.dispatch.token) {
      throw fault('This tool call is not from the current workspace-task run or its exact linked-plan continuation.')
    }
    const room = caller.room
    if (rt.restRoomHeld?.(caller.botId) || room && (!taskflowRoomEnabled(room) || projectScope(room)?.blocked)) throw fault('Execution is held by 静息室, disabled Taskflow or project pause/scope alignment.')
  }
  const execute = async (args = {}, exec) => {
    const sessionId = exec?.agent?.id
    const turn = rt.live?.get(sessionId)?.turn
    return serial(async () => {
      await rt.load()
      const caller = identities.callerOf(sessionId)
      if (!caller) throw fault('Only a real current Bot session may use workspace_task.')
      if (args.action === 'list') return JSON.stringify({ tasks: rows().filter(row => !row.owner || scoped(row, caller)).slice(-40).reverse().map(project) })
      writable()
      if (!taskId(args.taskId)) throw fault('Invalid taskId.')
      let row = own(table(), args.taskId)
      activeWrite(row, caller, args, turn)
      if (args.action === 'link_plan') {
        if (row.owner.kind !== 'room' || !taskId(args.planId)) throw fault('Only a real room principal can link an exact Taskflow planId.')
        const plan = evidence(row, { planId: args.planId }).plan
        if (!plan || plan.roomId !== caller.roomId || plan.principal !== caller.botId || plan.status !== 'open'
          || plan.createdAt < row.createdAt || !plan.goal.includes(`[workspace-task:${row.id}]`)) throw fault('Link requires a newly created, open plan of this exact room/principal with the task identity marker in its goal.')
        if (row.plan && row.plan.planId !== args.planId || rows().some(other => other.id !== row.id && other.plan?.planId === args.planId)) throw fault('This task or plan already has a different global ownership link.')
        row = await commit(row, { plan: { roomId: caller.roomId, planId: args.planId }, status: 'running', reason: 'Linked to the actual group plan; progress follows its verified cards.' }, `Linked actual plan ${args.planId}.`)
      } else if (args.action === 'progress') {
        if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 2000) throw fault('Progress needs nonempty text <=2000 characters.')
        row = await commit(row, { progress: args.text.trim(), status: args.blocked === true ? 'blocked' : 'running', reason: args.blocked === true ? bounded(args.text.trim(), 600) : 'Principal reported progress.' }, args.text.trim())
      } else if (args.action === 'complete') {
        const held = guard(row, { ignoreTurn: caller.sessionId, finishing: true })
        if (held) throw fault(held)
        let result = args.text
        if (row.owner.kind === 'room') {
          const plan = planEvidence(row)
          if (plan.status !== 'completed' || !plan.allVerified || plan.cancelled || plan.pendingApproval || plan.outstandingChildren) throw fault('Completion requires the linked actual plan completed, every card verified, no cancellation and no pending approval/child.')
          result = plan.result
        }
        if (typeof result !== 'string' || !result.trim() || result.length > 6000) throw fault('Completion needs a concrete verified result <=6000 characters.')
        row = await commit(row, { status: 'completed', result: result.trim(), reason: 'Completed with principal evidence and no outstanding collaboration/approval.' }, 'Principal recorded completion evidence.')
      } else if (args.action === 'fail') {
        if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 2000) throw fault('Failure needs a concrete reason <=2000 characters.')
        // Keep the global reservation while existing execution/collaboration is out.
        const held = guard(row, { ignoreTurn: caller.sessionId, finishing: true })
        if (held || row.plan && !['cancelled', 'completed'].includes(planEvidence(row).status)) throw fault(held || 'Stop/settle the actual plan before declaring global failure.')
        row = await commit(row, { status: 'failed', reason: bounded(args.text.trim(), 600), result: args.text.trim() }, 'Principal recorded failure.')
      } else throw fault('Unknown workspace_task action.')
      return JSON.stringify({ task: project(row) })
    })
  }
  rt.teamTools.push(defineTool({ name: 'workspace_task',
    description: 'Scoped global bulletin: list pending/your tasks; report real progress/blocker, link your exact real Taskflow plan, or record verified completion/failure. Never claim another principal’s whole task. Identity is derived from your actual session.',
    parameters: { action: { type: 'string', required: true, enum: ['list', 'progress', 'link_plan', 'complete', 'fail'] },
      taskId: { type: 'string' }, attempt: { type: 'integer' }, runToken: { type: 'string' }, planId: { type: 'string' },
      text: { type: 'string' }, blocked: { type: 'boolean' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }, execute }))

  // Observe genuine handoffs at their existing creation point. Their real replies
  // may resume this own-session attempt; arbitrary future user turns may not.
  rt.workspaceTaskWorkOpened = (id, work) => {
    if (stopped || !taskId(id)) return
    const parentTask = childTasks.get(work.parent)
    const sessionId = rt.chatOf(work.from)
    const bound = bindings.get(sessionId), current = rt.live?.get(sessionId)
    const row = own(table(), parentTask ?? bound?.id)
    if (row && !terminal(row) && row.owner?.kind === 'bot' && row.dispatch?.hostId === hostId
      && (parentTask || bound?.turn === current?.turn && row.owner.botId === work.from)) childTasks.set(id, row.id)
  }

  function bind(sessionId, source) {
    const caller = identities.callerOf(sessionId), live = rt.live?.get(sessionId)
    if (!caller || live?.turn === undefined) return
    const mark = source?.workspaceTask
    const exact = mark && own(table(), mark.id)
    const childId = childTasks.get(source?.replyTo) ?? childTasks.get(source?.work)
    const child = childId && own(table(), childId)
    const row = exact ?? (child && scoped(child, caller) && !terminal(child) ? child : null)
      ?? (source?.taskflowEvent?.planId && source.roomId === caller.roomId && source.taskflowEvent?.to?.id === caller.botId
        ? rows().find(item => !terminal(item) && scoped(item, caller)
          && (item.plan?.planId === source.taskflowEvent.planId || newOwnPlan(item, caller, evidence(item, { planId: source.taskflowEvent.planId }).plan))) : null)
    if (row && scoped(row, caller) && (mark ? matches(row, mark) : row.dispatch?.hostId === hostId)) {
      bindings.set(sessionId, { id: row.id, token: row.dispatch.token, turn: live.turn })
    }
  }
  ctx.on?.('session/event', (session, event) => {
    if (stopped) return
    if (event.type === 'turn/start') { bindings.delete(session?.id); bind(session?.id, rt.live?.get(session?.id)?.info) }
    if (event.type === 'user/message') bind(session?.id, event.data?.source)
    if (['turn/end', 'tool/result'].includes(event.type)) schedule()
  })
  ctx.on?.('subagent/end', schedule)
  ctx.on?.('agent/pre-step', async (request, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || stopped) return decision
    const sessionId = request.agent?.id
    const current = rt.live?.get(sessionId)
    // turns.js identifies the inputs consumed by THIS turn in live.info. The
    // request's message history is not an authorization source: old completed
    // openings in later unrelated chats must neither rebind nor reject them.
    const source = current?.info
    if (source?.workspaceTask) {
      const row = own(table(), source.workspaceTask.id), caller = identities.callerOf(sessionId)
      const bound = bindings.get(sessionId)
      const closing = row && terminal(row) && bound?.turn === current.turn && bound.id === row.id && bound.token === row.dispatch?.token
      if (!closing) {
        if (!caller || !matches(row, source.workspaceTask) || !scoped(row, caller) || ownerValid(row)) throw fault('Stale global task opening; execution refused, verify manually.')
        bind(sessionId, source)
      }
    } else if (source) bind(sessionId, source)
    const bound = bindings.get(sessionId), row = bound && own(table(), bound.id)
    if (row && !terminal(row) && bound.turn === current?.turn) {
      const caller = identities.callerOf(sessionId)
      // Every pre-link continuation keeps the gates, ignoring only its exact new plan.
      if (!row.plan) {
        const plan = evidence(row).plan
        const guarded = newOwnPlan(row, caller, plan) ? { ...row, plan: { roomId: plan.roomId, planId: plan.planId } } : row
        const held = guard(guarded, { ignoreTurn: sessionId })
        if (held) throw fault(held)
      }
      activeWrite(row, caller, { runToken: bound.token, attempt: row.dispatch.attempt }, bound.turn)
    }
    return decision
  })
  ctx.tools?.guard?.(exec => {
    const bound = bindings.get(exec.agent?.id), row = bound && own(table(), bound.id)
    if (row && terminal(row) && bound.turn === rt.live?.get(exec.agent?.id)?.turn) return 'This workspace task is terminal. Give your final text without starting more tools/work.'
  })
  ctx.effect(() => {
    const offSaved = rt.onSaved?.(schedule), offApproval = rt.onApproval?.(schedule)
    const timer = setTimer(schedule, 15000)
    timer?.unref?.()
    schedule()
    return () => { stopped = true; clearTimer(timer); offSaved?.(); offApproval?.(); bindings.clear(); admitted.clear(); childTasks.clear(); return chain }
  }, 'ds-bot: global workspace task intake')
}
