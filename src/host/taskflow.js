// Native taskflow: one Tak Bot-owned ledger, tool catalog, and authenticated state view.
import { existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { BotState } from './taskflow/state.js'
import { Scheduler, digest } from './taskflow/scheduler.js'
import { readTaskTimeline } from './task-timeline.js'
import { Knowledge } from './taskflow/knowledge.js'
import { bindUpgradePolicy } from './taskflow/upgrade-bridge.js'
import { createSkillWakeController } from './taskflow/skill-wake.js'
import { Retention } from './taskflow/retention.js'
import { buildToolDefinitions, TaskflowService } from './taskflow/tools.js'
import { install as installTaskflowSkill } from './taskflow-skills.js'
import { installKnowledgeRuntime } from './taskflow/knowledge-runtime.js'
import { install as installSkillIndex } from './skill-index.js'
import { groupAssignments } from './taskflow/group-activity.js'
import { projectPrompt } from './taskflow/project-scope.js'
import { taskflowReference } from '../shared/taskflow-message.js'
import { createTaskflowContinuation } from './taskflow/continuation.js'
import { interruptedWorkerCards, recordWorkerTurn, recoverInterruptedWorkers, recoveringWorker } from './taskflow/interruption.js'
import { createTaskflowRecovery, hasExecutingWorker } from './taskflow/recovery.js'
import { installTaskflowMonitor, taskflowRoomEnabled } from './taskflow/monitor.js'
import { createBoardReviewAssist } from './taskflow/review-assist.js'
import { createProjectScopeWatch } from './taskflow/project-scope-watch.js'
import { createErrorWakeController } from './taskflow/error-wake.js'

const READS = new Set(['taskflow_members', 'taskflow_status', 'taskflow_results', 'taskflow_sleep_pending', 'taskflow_skill_insights', 'taskflow_error_cases', 'taskflow_board',
  'taskflow_memory_search', 'taskflow_memory_open', 'taskflow_skill_candidates', 'taskflow_skill_level',
  'taskflow_skill_search', 'taskflow_skill_open',
  'skill_index_search', 'skill_index_status', 'skill_index_classify'])

const ledgerPaths = rt => ({
  legacy: join(rt.home, 'taskflow.sqlite'),
  current: join(rt.taskflowHome ?? join(rt.home, 'plugin-data', 'hermes-bot-taskflow'), 'coordination.sqlite'),
})

const require = createRequire(import.meta.url)
const migrationIncomplete = 'Taskflow migration is incomplete; keep both databases and repair the copy before starting'
const ledgerMigrations = new Set()

function existingLedger({ legacy, current }) {
  if (!existsSync(legacy)) return existsSync(current) ? current : null
  if (ledgerMigrations.has(current) || !existsSync(current)) return legacy
  const { DatabaseSync } = require('node:sqlite')
  const copied = new DatabaseSync(current, { readOnly: true })
  try {
    const marker = copied.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_meta'").get()
    return marker && copied.prepare('SELECT 1 FROM migration_meta WHERE source=?').get('taskflow.sqlite') ? current : legacy
  } finally { copied.close() }
}

// Read-only intake evidence. Never open the writable service, recover a dispatch or
// run the board merely because the global bulletin is being inspected.
export function readWorkspaceTaskflow(db, { roomId, planId, excludePlanId } = {}) {
  const active = db.db.prepare("SELECT plan_id,room,principal FROM plans WHERE status IN ('open','cancelling')").all()
  planId ??= roomId ? db.currentPlanId(roomId) : null
  const occupied = new Set(db.board.occupiedMembers())
  for (const row of active) {
    if (row.plan_id === excludePlanId) continue
    occupied.add(row.principal)
    for (const card of db.planState(row.plan_id).cards) if (!['verified', 'cancelled'].includes(card.state)) occupied.add(card.member)
  }
  let plan = null
  if (planId && db.db.prepare('SELECT 1 FROM plans WHERE plan_id=?').get(planId)) {
    const saved = db.planState(planId)
    const cards = saved.cards
    plan = { planId: saved.plan_id, roomId: saved.room, principal: saved.principal, status: saved.status,
      createdAt: saved.created_at * 1000, updatedAt: (saved.ended_at ?? saved.created_at) * 1000,
      groupGoalId: saved.group_goal_id, goal: String(saved.goal ?? '').slice(0, 12000),
      total: cards.length, verified: cards.filter(card => card.state === 'verified').length,
      allVerified: cards.length > 0 && cards.every(card => card.state === 'verified'),
      cancelled: cards.some(card => ['cancelled', 'cancel_requested'].includes(card.state)),
      pendingApproval: db.pendingPreflight(planId).length > 0 || db.pendingConfirmations(planId).length > 0,
      outstandingChildren: cards.some(card => db.board.hasUnconfirmedChildren(planId, card.id)),
      cards: cards.slice(0, 80).map(card => ({ id: card.id, member: card.member, state: card.state })),
      result: cards.filter(card => card.state === 'verified').slice(0, 12)
        .map(card => String(db.resultPayload(planId, card.id)?.text ?? '').slice(0, 500)).join('\n').slice(0, 6000) }
  }
  return { occupied: [...occupied], roomBusy: active.some(row => row.room === roomId && row.plan_id !== excludePlanId), plan }
}
async function writableLedger(rt, assertWritable) {
  const paths = ledgerPaths(rt)
  const { current, legacy } = paths
  mkdirSync(rt.taskflowHome ?? join(rt.home, 'plugin-data', 'hermes-bot-taskflow'), { recursive: true })
  if (!existsSync(legacy)) return current
  if (ledgerMigrations.has(current)) throw new Error('Taskflow migration is in progress; retry after it completes')
  if (existsSync(current)) {
    if (existingLedger(paths) !== current) throw new Error(migrationIncomplete)
    return current
  }
  const { DatabaseSync, backup } = require('node:sqlite')
  const old = new DatabaseSync(legacy, { readOnly: true })
  ledgerMigrations.add(current)
  try {
    const events = old.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()
    const beforeBackup = events ? old.prepare('SELECT MAX(seq) AS seq FROM events').get().seq ?? 0 : 0
    await backup(old, current)
    assertWritable()
    const copied = new DatabaseSync(current)
    try {
      if (copied.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('The copied taskflow ledger failed integrity check')
      // Lifecycle callbacks still write to the authoritative source while backup is running.
      const hasEvents = old.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='events'").get()
      const lateEvents = hasEvents
        ? old.prepare("SELECT seq,plan_id,card_id,type,payload,at FROM events WHERE seq>? AND type='board_external_child' ORDER BY seq").all(beforeBackup)
        : []
      copied.exec('BEGIN IMMEDIATE')
      try {
        if (lateEvents.length > 0) {
          const insert = copied.prepare('INSERT INTO events(seq,plan_id,card_id,type,payload,at) VALUES(?,?,?,?,?,?) ON CONFLICT(seq) DO NOTHING')
          const matches = copied.prepare('SELECT 1 FROM events WHERE seq=? AND plan_id=? AND card_id IS ? AND type=? AND payload=? AND at=?')
          for (const { seq, plan_id, card_id, type, payload, at } of lateEvents) {
            const fields = [seq, plan_id, card_id, type, payload, at]
            if (insert.run(...fields).changes === 0 && !matches.get(...fields)) throw new Error('Taskflow migration event does not match the source ledger')
          }
        }
        copied.exec('CREATE TABLE IF NOT EXISTS migration_meta (source TEXT PRIMARY KEY, at REAL NOT NULL)')
        copied.prepare('INSERT INTO migration_meta(source,at) VALUES(?,?)').run('taskflow.sqlite', Date.now() / 1000)
        copied.exec('COMMIT')
      } catch (error) {
        copied.exec('ROLLBACK')
        throw error
      }
    } finally { copied.close() }
  } finally {
    ledgerMigrations.delete(current)
    old.close()
  }
  return current
}

async function requireUserApproval(rt, exec, toolName, reason, zh) {
  const approval = rt.ctx.get?.('approval')
  const agent = exec?.agent ?? exec
  if (!approval?.request || !agent?.session) {
    throw new Error('This action needs the user\'s approval, and approval is unavailable here')
  }
  const outcome = await approval.request({ agent, toolName,
    ...(exec?.callId ? { callId: exec.callId } : {}),
    reason, displayReason: { en: reason, zh },
    ...(exec?.signal ? { signal: exec.signal } : {}),
  })
  if (outcome !== 'allowed-once') throw new Error('The user did not approve this action; nothing was done')
}

export function install(rt) {
  const state = new BotState(rt)
  let scheduler
  let knowledge
  let wakeKnowledge
  let service
  let schedulerReadOnly = false
  let sweeping = false
  let progressOpening
  let ledgerOpening
  const skillWake = createSkillWakeController(rt, state, () => knowledge ?? wakeKnowledge, roomId => {
    const room = state.room(roomId)
    if (!room || !service || ['drafting', 'active', 'paused'].includes(room.goal?.status)) return []
    return scheduler.eligibleReflectionPlanIds(roomId).filter(planId => {
      const goal = service.reflectionGoal(room, scheduler.planState(planId))
      return goal === null || goal.status === 'complete'
    })
  })
  rt.taskflowCanClaimSkillWake = skillWake.canClaim
  rt.taskflowClaimSkillWake = skillWake.claim
  const errorWake = createErrorWakeController(rt, state, () => !boardStopped && !schedulerReadOnly
    && rt.readOnly() === undefined ? service : undefined)
  rt.taskflowCanClaimErrorWake = errorWake.canClaim
  let boardChecking = false
  let boardUsingLedger = false
  let boardFlight
  let boardAgain = false
  if (rt.ctx.systemPrompt?.context) rt.ctx.effect(() => rt.ctx.systemPrompt.context({
    name: 'ds-bot-project-scope', order: 620, required: true, interpolate: false,
    text: ({ agent }) => projectPrompt(rt, agent, service),
  }), 'ds-bot-project-scope')
  let boardStopped = false
  let boardScheduled = false
  const memberBusy = (botId, roomId) => {
    const sessions = (roomId ? [state.room(roomId)?.sessions?.[botId]]
      : [rt.chatOf?.(botId), ...state.rooms().map(room => room.sessions?.[botId])]).filter(Boolean)
    return rt.restRoomHeld?.(botId) === true || scheduler?.board.occupiedMembers().has(botId) === true || sessions.some(id => rt.live?.get(id)?.turn !== undefined || rt.hasSubagents?.(id) === true || rt.waitsForApproval?.(id) === true)
  }
  const scheduleBoard = () => {
    if (boardScheduled || boardStopped) return
    boardScheduled = true
    queueMicrotask(() => { boardScheduled = false; void rt.taskflowBoardTick?.().catch(error => rt.warn('ds-bot: task board: %s', String(error?.message ?? error))) })
  }
  const assertWritableLedger = () => {
    if (boardStopped) throw new Error('Taskflow is stopped')
    const locked = rt.readOnly()
    if (locked !== undefined) throw new Error(locked)
  }
  const openWritableLedger = () => {
    ledgerOpening ??= writableLedger(rt, assertWritableLedger).finally(() => { ledgerOpening = undefined })
    return ledgerOpening
  }
  const existingTaskflowLedger = () => existingLedger(ledgerPaths(rt))
  rt.taskTimeline = query => readTaskTimeline(rt, query, existingTaskflowLedger)
  rt.workspaceTaskflowRead = (query = {}) => {
    let db = scheduler
    if (!db) {
      const file = existingTaskflowLedger()
      if (!file) return { occupied: [], roomBusy: false, plan: null }
      db = new Scheduler(file, { readOnly: true, recoverOnOpen: false })
    }
    try { return readWorkspaceTaskflow(db, query) }
    finally { if (db !== scheduler) db.close() }
  }
  // Read the original task identity without opening the writable service, recovering
  // dispatches, changing cards, or triggering scheduling as a side effect of inspection.
  rt.restRoomTaskContext = (roomId, botId, source = {}) => {
    let db = scheduler
    if (!db) {
      const file = existingTaskflowLedger()
      if (!file) return []
      db = new Scheduler(file, { readOnly: true, recoverOnOpen: false })
    }
    try {
      const ids = [...new Set([source.planId, ...db.listPlans(roomId).slice(0, 3).map(plan => plan.plan_id)].filter(Boolean))]
      return ids.slice(0, 4).flatMap(planId => {
        const plan = db.planState(planId)
        if (plan.room !== roomId) return []
        const cards = plan.cards.filter(card => card.member === botId || card.id === source.cardId).slice(0, 8)
        if (!cards.length) return []
        return [{ planId, goal: String(plan.goal ?? plan.title ?? '').slice(0, 600), principal: plan.principal, status: plan.status,
          cards: cards.map(card => ({ cardId: card.id, member: card.member, state: card.state, attempt: card.attempts,
            goal: String(card.goal ?? '').slice(0, 600), dependsOn: (card.dependencies ?? []).slice(0, 12),
            confirm: card.confirm ? { question: String(card.confirm.question ?? '').slice(0, 300), decision: card.confirm.decision,
              stage: card.confirm.stage } : undefined })) }]
      })
    } finally { if (db !== scheduler) db.close() }
  }
  rt.taskflowBoardChanged = scheduleBoard
  rt.noteTaskflowChild = (source, runId, outcome, rootId) => {
    if (boardStopped || rt.readOnly() !== undefined) return
    let active = schedulerReadOnly ? undefined : scheduler
    if (!active) {
      const file = existingTaskflowLedger()
      if (!file) return
      // Lifecycle evidence must survive reload before a tool opens the service.
      // A short connection must not recover dispatches or start scheduling work.
      active = new Scheduler(file, { recoverOnOpen: false })
    }
    try {
      if (outcome !== 'started') return active.board.settleExternalChild(runId, outcome)
      const task = source?.taskflowEvent
      if (task && active.board.enabled(task.planId)) {
        active.board.noteExternalChild(source.roomId, task, runId, outcome)
      } else {
        const owner = rt.groupOwners.get(rootId)
        if (owner) active.board.noteExternalOccupancy(owner.roomId, owner.botId, runId)
      }
    } finally {
      if (active !== scheduler) active.close()
    }
  }
  rt.taskflowContinuation = createTaskflowContinuation(rt, state, () => scheduler)
  const reviewAssist = createBoardReviewAssist(rt.ctx, { maxConcurrent: 2, timeoutMs: 45_000 })
  const scopeWatch = createProjectScopeWatch(rt, () => !boardStopped && !schedulerReadOnly
    && rt.readOnly() === undefined ? service : undefined)
  rt.taskflowScopeObserve = scopeWatch.observe
  rt.taskflowScopeEnd = scopeWatch.end
  const recovery = createTaskflowRecovery(rt, state, () => scheduler)
  rt.taskflowClaimRecovery = recovery.claim
  rt.taskflowCanDeliverReminder = (room, event) => scheduler && taskflowRoomEnabled(room)
    && room.admin === event.to?.id && scheduler.planState(event.planId).status === 'open'
    && !hasExecutingWorker(rt, scheduler, room)
  rt.taskflowCheckWorkerReminder = (room, event, claim) => rt.readOnly() === undefined
    && service?.checkWorkerReminder(state.room(room.id), event, claim) === true
  rt.taskflowAdmitBoardAssignment = (room, event, retried) => {
    // A queued board delivery can arrive before the ledger is opened after restart.
    // Legacy events have no board claim. A board delivery must prove its claim in the ledger.
    if (boardStopped || !scheduler?.board.enabled(event.planId)) return event.assignment === undefined
    const board = scheduler.board
    const current = room && state.room(room.id), plan = scheduler.planState(event.planId)
    const { attempt, claim } = event.assignment ?? {}
    const card = plan.cards.find(item => item.id === event.cardId)
    if (!card || plan.room !== current?.id || event.from.id !== plan.principal
      || card.member !== event.to.id || card.member === plan.principal) return false
    const canWrite = rt.readOnly() === undefined && plan.status === 'open'
    const currentAttempt = canWrite && taskflowRoomEnabled(current) && current.admin === plan.principal
      && current.members.includes(card.member) && ['dispatching', 'running'].includes(card.state)
      && card.attempts === attempt && board.claimId(plan.plan_id, card.id) === claim
      && !card.terminal_event_id && !memberBusy(card.member)
    // A bounded continuation resumes an already admitted attempt after its turn ends.
    // Initial dispatch still consumes admission once and requires fresh review evidence.
    if (retried) return currentAttempt && card.state === 'running' && board.canContinue(plan.plan_id, card.id)
      && board.deliveryAdmitted(plan.plan_id, card.id, claim)
    if (currentAttempt && board.canClaim(plan.plan_id, card.id)) return board.admit(plan.plan_id, card.id, attempt, claim)
    if (canWrite && board.releaseDelivery(plan.plan_id, card.id, attempt, claim)) scheduleBoard()
    return false
  }
  const start = async (name) => {
    await rt.load()
    if (boardStopped) return null
    const locked = rt.readOnly() !== undefined
    if (locked && !READS.has(name)) throw new Error(rt.readOnly())
    if (!scheduler || (schedulerReadOnly && !locked)) {
      const file = locked ? existingTaskflowLedger() : await openWritableLedger()
      if (!file || boardStopped) return null
      if (!locked) assertWritableLedger()
      if (scheduler && (!schedulerReadOnly || locked)) return service
      if (scheduler) {
        scheduler.close()
        knowledge?.close()
        scheduler = undefined
        knowledge = undefined
        service = undefined
      }
      const home = rt.taskflowHome ?? join(rt.home, 'plugin-data', 'hermes-bot-taskflow')
      const knowledgePath = join(home, 'knowledge.sqlite')
      scheduler = new Scheduler(file, { recoverOnOpen: !locked, readOnly: locked })
      try {
        if (locked && wakeKnowledge) { wakeKnowledge.close(); wakeKnowledge = undefined }
        knowledge = wakeKnowledge ?? (locked && !existsSync(knowledgePath) ? null : new Knowledge(knowledgePath, { readOnly: locked }))
        wakeKnowledge = undefined
      }
      catch (error) {
        scheduler.close()
        scheduler = undefined
        throw error
      }
      if (knowledge) bindUpgradePolicy(knowledge, rt.ctx, () => state.rooms())
      schedulerReadOnly = locked
      service = new TaskflowService({
        botState: state, scheduler, knowledge,
        stopMemberWork: (roomId, memberId) => rt.stopMemberWork(roomId, memberId),
        stopAttemptWork: (target, stillPending) => rt.stopTaskflowAttempt?.(target, stillPending),
        memberBusy, boardChanged: scheduleBoard,
        reviewAssist: ({ parent, packet }) => reviewAssist({ parent, packet }),
        notifyStart: async ({ scope, member, card }) => {
          if (boardStopped) return
          await rt.taskflowNotice?.(scope.room, `[任务流] ${member.name} 开始执行 ${card.goal}，模型 ${member.model || '未指定'}`)
        },
        approveTest: async ({ exec, planId, cardId, spec }) => {
          const reason = `Run the taskflow test for ${planId}/${cardId}?\n\n${spec.command}\n\nWorking directory: ${spec.workdir}`
          await requireUserApproval(rt, exec, 'taskflow_verify', reason,
            `运行任务流测试 ${planId}/${cardId}？\n\n${spec.command}\n\n工作目录：${spec.workdir}`)
        },
        approveConfirmation: async ({ exec, planId, cardId, decision, result }) => {
          const reason = `Confirm taskflow ${planId}/${cardId} as ${decision}?\n\n${result.text}`
          await requireUserApproval(rt, exec, 'taskflow_confirm', reason,
            `将任务流 ${planId}/${cardId} 确认为 ${decision}？\n\n${result.text}`)
        },
        approveSkill: async ({ exec, draft, text, sources, tags }) => {
          const evidence = sources.map(source => `• ${source.id} ${source.title}\n完整正文：${source.text}\n方法步骤：${source.method?.step ?? '缺失'}\n验证证据：${source.method?.validation ?? '缺失'}\n验收：${source.acceptance || '未记录'}\n来源摘要：${source.digest}`).join('\n\n')
          const details = `Group: ${draft.room}\nTier: ${draft.tier}\nTitle: ${draft.title}\nTags: ${(tags ?? []).join('、')}\nSources:\n${evidence}\n\nReviewed text:\n${text}`
          await requireUserApproval(rt, exec, 'taskflow_skill_consolidate',
            `Approve this Bot-reviewed skill? Check its target capability, applicability, steps, and acceptance method against the source evidence. Compare it with existing skills.\n\n${details}`,
            `人工审核这份 Bot 已审核的技能？请对照来源，确认要提升什么能力、在哪些任务中有效、应如何执行以及怎样验收。也请核对与已有技能的区别。\n\n${details}`)
        },
        approveShare: async ({ exec, skill, sources, sourcesHash }) => {
          const evidence = sources.map(source => `• ${source.id} ${source.title}\n正文摘录：${source.text}\n验收摘录：${source.acceptance || '未保留验收摘要'}${source.review ? `\n上级 Bot 审核人：${source.review.bot}\n上级人工审核人：${source.review.owner}\n批准正文摘要：${source.review.textDigest}` : ''}\n完整来源摘要：${source.digest}`).join('\n\n')
          const details = `Group: ${skill.room}\nTier: ${skill.tier}\nTitle: ${skill.title}\nTags: ${(skill.tags ?? []).join('、')}\nSources:\n${evidence}\n\nEvidence digest: ${sourcesHash}\n\nReviewed text:\n${skill.text}`
          await requireUserApproval(rt, exec, 'taskflow_skill_publish',
            `Publish this skill to the cross-group shared library?\n\n${details}`,
            `将这份技能发布到跨群共享库？\n\n${details}`)
        },
        post: async ({ scope, text, taskflow, taskflowEvent }) => {
          await rt.load()
          if (boardStopped) {
            const error = new Error('Taskflow is stopped')
            error.code = 'taskflow_delivery_cancelled'
            throw error
          }
          if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
          const room = state.room(scope.room.id)
          const sender = state.bot(scope.botId)
          if (!room || !room.members.includes(scope.botId) || !sender) throw new Error('The taskflow sender is no longer in this group')
          if (taskflowEvent?.reflectionRequested && (!taskflowRoomEnabled(room) || room.admin !== scope.botId
            || !room.members.includes(taskflowEvent.to.id)
            || service.reflectionDeferred(room, scheduler.planState(taskflowEvent.planId))
            || !scheduler.pendingNotes(taskflowEvent.planId).includes(taskflowEvent.cardId))) return false
          if (taskflowEvent?.recovery?.kind === 'reminder'
            && !rt.taskflowCanDeliverReminder(room, taskflowEvent)) return false
          if (taskflow && !room.members.includes(taskflow.member)) throw new Error('The taskflow worker is no longer in this group')
          if (taskflowEvent && (taskflowEvent.from?.id !== scope.botId || !room.members.includes(taskflowEvent.to?.id))) {
            throw new Error('The task card sender or recipient is no longer in this group')
          }
          if (taskflow && (!scheduler.matchesDispatch(taskflow.planId, taskflow.cardId, taskflow.claim)
            || (scheduler.board.enabled(taskflow.planId) && (!taskflowRoomEnabled(room) || memberBusy(taskflow.member))))) {
            const error = new Error('Board executor is busy, disabled or no longer assigned')
            error.code = 'taskflow_delivery_cancelled'
            throw error
          }
          if (taskflow) rt.taskflowQuietWorker?.(room.id, taskflow.member, true)
          try {
            const reference = taskflowEvent ?? taskflowReference(text)
            const event = reference?.planId ? {
              ...reference, event: reference.event ?? 'notice',
              from: reference.from ?? { id: sender.id, name: sender.name },
              to: reference.to ?? { id: room.admin, name: state.admin(room)?.name },
            } : null
            const deliver = event ? rt.postTaskToRoom : rt.postToRoom
            if (typeof deliver !== 'function') throw new Error('Native task delivery is unavailable; ordinary Bot fallback is forbidden')
            return await deliver(room, sender, text, { progress: true,
              ...(event ? { taskflowEvent: event, mentions: { ids: [event.to.id], all: false } } : {}),
              ...(taskflow ? { taskflow } : {}) })
          } catch (error) {
            if (taskflow) rt.taskflowQuietWorker?.(room.id, taskflow.member, false)
            throw error
          }
        },
        log: (_level, message) => rt.warn('ds-bot: %s', message),
      })
      service.onInsightSaved = room => {
        void skillWake.scan(room).catch(error => rt.warn('ds-bot: skill insight wake: %s', String(error?.message ?? error)))
      }
      if (!locked) new Retention(scheduler, knowledge).run({ rooms: state.rooms().map(room => room.id) })
    }
    return service
  }

  const recordInterruption = (roomId, member, source, kind, code) => {
    if (boardStopped || !scheduler || schedulerReadOnly || rt.readOnly() !== undefined) return false
    const recorded = recordWorkerTurn(scheduler, state.room(roomId), member, source, kind, code)
    if (recorded) scheduleBoard()
    return recorded
  }
  rt.taskflowWorkerTurnEnded = (sessionId, source, kind, code) => {
    const owner = rt.groupOwners.get(sessionId)
    if (rt.restRoomHeld?.(owner?.botId)) return false
    if (!owner) return false
    try { return recordInterruption(owner.roomId, owner.botId, source, kind, code) }
    catch (error) {
      rt.warn('ds-bot: task interruption: %s', String(error?.message ?? error))
      return false
    }
  }
  rt.taskflowResumeWorker = async (record, kind, stillPending = () => true) => {
    if (rt.restRoomHeld?.(record.botId)) return false
    if (record.trigger?.kind !== 'taskflow' || record.approval !== undefined || !stillPending()) return false
    const active = await start('taskflow_results')
    return Boolean(active && stillPending() && recordInterruption(record.roomId, record.botId, record.trigger, kind))
  }

  rt.taskflowRequestGoalReflections = async (roomId, goalId) => {
    const active = await start('taskflow_sleep_note')
    const room = state.room(roomId)
    return active && room ? active.requestGoalReflections(room, goalId) : []
  }

  rt.taskflowEscalate = async ({ roomId, planId, cardId }) => {
    const active = await start('taskflow_results')
    const room = state.room(roomId)
    if (!active || !room) return false
    return recovery.post(active, room, scheduler.planState(planId), cardId, 'exhausted')
  }

  rt.taskflowDispatchScheduled = async spec => {
    const active = await start('taskflow_dispatch')
    if (!active) throw new Error('Taskflow is unavailable')
    const room = state.room(spec.roomId)
    rt.assertGroupScheduleDelivery?.(spec.roomId, { event: 'assigned', schedule: { id: spec.scheduleId },
      from: { id: room?.admin }, to: { id: spec.memberId } })
    return active.dispatchScheduled(spec)
  }

  rt.taskflowTransferPrincipal = (roomId, from, to) => {
    if (!from || from === to) return
    if (rt.readOnly() !== undefined) throw new Error(rt.readOnly())
    if (scheduler && !schedulerReadOnly) return scheduler.transferPrincipal(roomId, from, to)
    const paths = ledgerPaths(rt)
    const file = existingLedger(paths)
    if (!file) return
    // A principal transfer updates existing rows, which cannot be replayed as lifecycle events.
    if (ledgerMigrations.has(paths.current)) throw new Error('Taskflow migration is in progress; retry after it completes')
    if (file !== paths.current && existsSync(paths.current)) throw new Error(migrationIncomplete)
    const db = new Scheduler(file, { recoverOnOpen: false })
    try { return db.transferPrincipal(roomId, from, to) } finally { db.close() }
  }
  rt.taskflowIsQuietWorker = (roomId, botId) => {
    if (scheduler && (!schedulerReadOnly || scheduler.path !== ledgerPaths(rt).legacy)) return scheduler.isAssignedWorker(roomId, botId)
    const file = existingTaskflowLedger()
    if (!file) return false
    const db = new Scheduler(file, { readOnly: true, recoverOnOpen: false })
    try { return db.isAssignedWorker(roomId, botId) } finally { db.close() }
  }
  rt.taskflowPreflight = async ({ room: roomId, planId, cardId, decision, note = '' }) => {
    const active = await start('taskflow_confirm')
    if (!active) throw new Error('No taskflow plan exists')
    const room = state.room(roomId)
    if (!room || !room.admin || !room.members.includes(room.admin)) throw new Error('Group leader unavailable')
    const plan = scheduler.planState(planId)
    if (plan.room !== room.id) throw new Error('Plan belongs to another group')
    const card = plan.cards.find(item => item.id === cardId)
    if (!card || !room.members.includes(card.member)) throw new Error('Card worker is no longer in the group')
    const decided = scheduler.decidePreflight(planId, cardId, { decision, note, decidedBy: 'user' })
    const scope = { room, botId: room.admin }
    if (decision === 'approve') return { decided, dispatch: await active.dispatchScope(scope, planId) }
    await active.postToRoom(scope, `@${state.admin(room).name} [Taskflow ${planId}/${cardId}] 群主拒绝执行：${note || '请重新安排。'}`)
      .catch(error => rt.warn('ds-bot: taskflow rejection notice failed: %s', String(error?.message ?? error)))
    return { decided }
  }
  rt.taskflowResultConfirmation = async ({ room: roomId, planId, cardId, decision, note = '', terminal }) => {
    const active = await start('taskflow_confirm')
    if (!active) throw new Error('No taskflow plan exists')
    const room = state.room(roomId)
    if (!room?.admin || !room.members.includes(room.admin)) throw new Error('Group leader unavailable')
    const plan = scheduler.planState(planId)
    if (plan.room !== room.id) throw new Error('Plan belongs to another group')
    if (!room.members.includes(plan.principal) || !state.bot(plan.principal)) throw new Error('Group leader unavailable')
    const pending = scheduler.pendingConfirmations(planId).find(item => item.card_id === cardId)
    if (!pending || pending.terminal !== terminal) throw new Error('Submitted result changed; refresh before deciding')
    const decided = scheduler.decideConfirmation(planId, cardId, {
      principal: plan.principal, decision, note, expectedTerminal: terminal,
    })
    await active.postToRoom({ room, botId: plan.principal },
      `@${state.bot(plan.principal).name} [Taskflow ${planId}/${cardId}] 群主已${decision === 'approve' ? '同意' : '拒绝'}已提交结果；请继续处理。`)
      .catch(error => rt.warn('ds-bot: taskflow result confirmation notice failed: %s', String(error?.message ?? error)))
    return { decided }
  }
  rt.taskflowMemberLeft = async (roomId, botId) => {
    const { current, legacy } = ledgerPaths(rt)
    if (!existsSync(current) && !existsSync(legacy)) return []
    const active = await start('taskflow_submit')
    return active ? scheduler.failMemberCards(roomId, botId) : []
  }
  rt.taskflowMemberLeftNotice = async (roomId, botId, cards) => {
    if (!cards.length) return
    const room = state.room(roomId)
    if (!room?.admin) return
    const active = await start('taskflow_status')
    if (!active) return
    const summary = cards.map(card => `${card.planId}/${card.id}`).join(', ')
    await active.postToRoom({ room, botId: room.admin },
      `@${state.admin(room).name} [Taskflow] Bot ${botId} 已退群，卡片 ${summary} 已停止；请判断是否重新派工。`)
  }
  rt.teamTools.push(...buildToolDefinitions(defineTool, start))
  installTaskflowSkill(rt)
  installKnowledgeRuntime(rt, start, state)
  installSkillIndex(rt, start, state)
  const skillUses = new Map()
  const skillKey = (roomId, botId) => JSON.stringify([roomId, botId])
  rt.noteTaskflowSkill = (roomId, botId, name, at = Date.now()) => {
    if (!roomId || !botId || typeof name !== 'string' || !name || name.length > 256) return
    const key = skillKey(roomId, botId)
    const recent = skillUses.get(key) ?? []
    skillUses.set(key, [{ name, at: at / 1000 }, ...recent])
  }
  const skillNames = (roomId, botId, within = () => true) => [...new Set(
    (skillUses.get(skillKey(roomId, botId)) ?? []).filter(within).map(use => use.name))]
  const usedSkillsFor = (roomId, card) => Number.isFinite(card.started_at)
    ? skillNames(roomId, card.member, use => use.at >= card.started_at && (card.ended_at == null || use.at <= card.ended_at)) : []
  const observedFor = (room, plans = []) => {
    const tasks = groupAssignments(room, rt.state.bots, plans)
    return tasks.map(card => {
      const from = card.source.at
      const next = tasks.filter(other => other.member === card.member && other.source.seq > card.source.seq
        && Number.isFinite(other.source.at) && other.source.at >= from)
        .reduce((end, other) => Math.min(end, other.source.at), Infinity)
      return { ...card, usedSkills: Number.isFinite(from)
        ? skillNames(room.id, card.member, use => use.at >= from && use.at < next) : [] }
    })
  }
  const membersOf = room => {
    if (!room) return {}
    const library = rt.state.capabilities?.items ?? {}
    const work = rt.workView?.() ?? {}
    const hasLevels = scheduler?.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bot_rewards'").get()
    return Object.fromEntries(state.members(room).map(member => {
      const bot = state.bot(member.id)
      const attached = (bot?.capabilities ?? []).flatMap(name => {
        const item = library[name]
        return item?.kind === 'pack' ? item.items ?? [] : [name]
      })
      const skills = [...new Set(attached.filter(name => library[name]?.kind === 'skill'))]
      const active = work[member.id]
      return [member.id, { id: member.id, name: member.name, avatar: bot?.avatar,
        color: bot?.color, model: member.model, skills, usedSkills: skillNames(room.id, member.id),
        level: hasLevels ? scheduler.botLevel(room.id, member.id) : null,
        tool: active?.roomId === room.id ? active.tool ?? null : null }]
    }))
  }
  rt.taskConfirmationNotices = () => {
    if (!service || !scheduler) return []
    return state.rooms().flatMap(room => {
      const plan = scheduler.currentPlanId(room.id)
      if (!plan || scheduler.plan(plan).status !== 'open') return []
      const pending = [
        ...scheduler.pendingPreflight(plan).filter(item => item.decision !== 'reject'),
        ...scheduler.pendingConfirmations(plan),
      ]
      return pending.map(item => ({
        id: JSON.stringify([room.id, plan, item.card_id, item.stage ?? 'after_result', item.terminal ?? null]),
        kind: 'task', roomId: room.id, planId: plan,
        card_id: item.card_id, stage: item.stage ?? 'after_result', terminal: item.terminal,
        question: item.question, subject: scheduler.card(plan, item.card_id).goal,
        member_name: state.member(room, item.member)?.name ?? item.member,
        ...(item.terminal ? { result: scheduler.resultPayload(plan, item.card_id).text } : {}),
      }))
    })
  }
  rt.loadTaskConfirmationNotices = async () => {
    if (!scheduler) {
      const { current, legacy } = ledgerPaths(rt)
      if (!existsSync(current) && !existsSync(legacy)) return []
      await start('taskflow_status')
    }
    return rt.taskConfirmationNotices()
  }
  rt.taskflowView = async ({ room: ref, planId: requestedPlanId = null, all = false, timelineBefore = null, currentOnly = false, bulletin = false } = {}) => {
    const active = await start('taskflow_status')
    const rooms = state.rooms()
    const scopeAll = all === true
    const selected = scopeAll ? null : ref ? state.room(ref) : null
    if (ref && !scopeAll && !selected) throw new Error('Unknown group chat')
    if (!active) {
      const room = selected ?? rooms[0] ?? null
      return { generatedAt: Date.now(), rooms: rooms.map(item => ({ id: item.id, name: item.name, admin: state.member(item, item.admin)?.id ?? null, planId: null, planStatus: null })),
        room: room ? { id: room.id, name: room.name, admin: state.member(room, room.admin)?.id ?? null, adminName: state.admin(room)?.name ?? null } : null,
        membersByRoom: Object.fromEntries((scopeAll ? rooms : [room]).filter(Boolean).map(item => [item.id, membersOf(item)])),
        members: scopeAll ? Object.assign({}, ...rooms.map(membersOf)) : membersOf(room), plan: null, plans: [], timeline: [],
        observedTasks: (scopeAll ? rooms : [room]).filter(Boolean).flatMap(item => observedFor(item)) }
    }
    if (requestedPlanId !== null) {
      if (scopeAll || !selected || typeof requestedPlanId !== 'string' || !requestedPlanId.trim() || requestedPlanId.length > 256) {
        throw new Error('A group and valid planId are required for a plan-specific read')
      }
      const owner = scheduler.db.prepare('SELECT room FROM plans WHERE plan_id=?').get(requestedPlanId)
      if (owner?.room !== selected.id) throw new Error('Plan not found in requested group')
    }
    const listed = (scopeAll ? rooms : [selected ?? rooms.find(item => scheduler.currentPlanId(item.id)) ?? rooms[0]].filter(Boolean))
      .flatMap(item => scheduler.listPlans(item.id).map(plan => ({ ...plan, roomName: item.name })))
      .sort((a, b) => b.created_at - a.created_at).slice(0, 20)
    const planId = requestedPlanId ?? (!scopeAll && selected ? scheduler.currentPlanId(selected.id) ?? listed[0]?.plan_id : listed[0]?.plan_id)
    const room = planId ? state.room(requestedPlanId ? selected.id : listed.find(item => item.plan_id === planId)?.room ?? selected?.id) : selected ?? rooms[0] ?? null
    const plans = scopeAll ? listed : room ? scheduler.listPlans(room.id) : []
    const decoratePlan = (id, origin) => {
      const plan = active.decorate(scheduler.planState(id), origin)
      const accepted = new Set(scheduler.events(id)
        .filter(event => event.type === 'result_accepted').map(event => event.card_id))
      plan.cards = plan.cards.map(card => {
        card.usedSkills = usedSkillsFor(origin.id, card)
        card.comments = scheduler.cardComments(id, card.id)
        try {
          const payload = scheduler.resultPayload(id, card.id)
          card.result = payload.text.slice(0, 4000)
          card.result_status = payload.status
          if (accepted.has(card.id)) card.evidence = `principal-result:${digest(payload)}`
        } catch { /* not submitted */ }
        try {
          const test = scheduler.testStatus(id, card.id)
          if (test.required || test.run) card.test = test
        } catch { /* no test */ }
        return card
      })
      plan.pending_confirmations = [...scheduler.pendingPreflight(id), ...scheduler.pendingConfirmations(id)].map(item => ({
        ...item, stage: item.stage ?? 'after_result',
        ...(item.terminal ? { result: scheduler.resultPayload(id, item.card_id).text } : {}),
        member_name: state.member(origin, item.member)?.name ?? item.member,
      }))
      plan.insight = scheduler.planInsight(id)
      if (scheduler.board.enabled(id)) {
        plan.bulletin = active.boardView(plan, origin)
        plan.bulletin.entries = plan.bulletin.entries.map(card => ({ ...card, busy: memberBusy(card.member),
          member_name: state.member(origin, card.member)?.name ?? card.member,
          awaitingApproval: plan.pending_confirmations.some(item => item.card_id === card.id),
        }))
      }
      return plan
    }
    const plan = planId ? decoratePlan(planId, room) : null
    const bulletinPlans = bulletin === true && !scopeAll && room ? (requestedPlanId ? [{ plan_id: requestedPlanId }] : scheduler.db.prepare('SELECT plan_id FROM plans WHERE room=? ORDER BY created_at DESC, rowid DESC').all(room.id)).filter(saved => {
      if (saved.plan_id === planId) return true
      if (!scheduler.board.enabled(saved.plan_id)) return false
      const savedPlan = scheduler.planState(saved.plan_id)
      const project = active.reflectionGoal(room, savedPlan)
      return project && (project.status !== 'complete' || savedPlan.cards.some(card => !['verified', 'cancelled'].includes(card.state)))
    }).map(saved => {
      const entry = saved.plan_id === planId ? plan : decoratePlan(saved.plan_id, room)
      const project = active.reflectionGoal(room, entry)
      if (entry.bulletin) entry.bulletin.project = project ? { id: project.id, status: project.status } : null
      return entry
    }) : undefined
    const currentPlans = scopeAll ? rooms.flatMap(origin => {
      const current = scheduler.currentPlanId(origin.id)
      return current ? [{ origin, id: current }] : []
    }) : []
    const fullPlans = scopeAll ? [
      ...listed.map(item => item.plan_id === planId ? plan : decoratePlan(item.plan_id, state.room(item.room))),
      ...currentPlans.filter(item => !listed.some(plan => plan.plan_id === item.id && plan.room === item.origin.id))
        .map(item => decoratePlan(item.id, item.origin)),
    ] : undefined
    const timelineRooms = scopeAll ? rooms.map(item => item.id) : room ? [room.id] : []
    const planIds = currentOnly === true ? (scopeAll ? currentPlans.map(item => item.id) : planId ? [planId] : []) : null
    const page = scheduler.timelinePage(timelineRooms, { before: timelineBefore, planIds })
    return {
      generatedAt: Date.now(),
      rooms: rooms.map(item => {
        const current = scheduler.currentPlanId(item.id)
        return { id: item.id, name: item.name, admin: state.member(item, item.admin)?.id ?? null, planId: current,
          planStatus: current ? scheduler.planState(current).status : null }
      }),
      room: room ? { id: room.id, name: room.name, admin: state.member(room, room.admin)?.id ?? null, adminName: state.admin(room)?.name ?? null } : null,
      plan, fullPlans, ...(bulletinPlans ? { bulletinPlans } : {}),
      observedTasks: (scopeAll ? rooms : [room]).filter(Boolean).flatMap(item => observedFor(item,
        scheduler.listPlans(item.id).map(saved => scheduler.planState(saved.plan_id)))),
      membersByRoom: Object.fromEntries((scopeAll ? rooms : [room]).filter(Boolean).map(item => [item.id, membersOf(item)])),
      members: scopeAll ? Object.assign({}, ...rooms.filter(item => item.id !== room?.id).map(membersOf), membersOf(room)) : membersOf(room),
      plans: plans.map(item => ({ plan_id: item.plan_id, status: item.status, card_count: item.card_count,
        verified_count: item.verified_count, created_at: item.created_at, room: item.room, roomName: item.roomName })),
      timelineNext: page.next,
      timelinePlanIds: scheduler.timelinePlanIds(timelineRooms),
      timeline: page.events.map(event => {
        const origin = state.room(event.room)
        return { ...event, room_name: origin?.name ?? event.room,
          member_name: event.member ? state.member(origin, event.member)?.name ?? event.member : null,
          principal_name: state.bot(event.principal)?.name ?? event.principal }
      }),
    }
  }
  rt.taskflowRecordProgress = (roomId, botId) => {
    if (rt.readOnly() !== undefined) return
    try {
      if (scheduler && !schedulerReadOnly) {
        scheduler.touchMemberProgress(roomId, botId)
        return
      }
      const { current, legacy } = ledgerPaths(rt)
      if (!existsSync(current) && !existsSync(legacy)) return
      progressOpening ??= start('taskflow_submit').finally(() => { progressOpening = undefined })
      void progressOpening.then(active => {
        if (active) scheduler.touchMemberProgress(roomId, botId)
      }).catch(error => rt.warn('ds-bot: taskflow progress: %s', String(error?.message ?? error)))
    } catch (error) { rt.warn('ds-bot: taskflow progress: %s', String(error?.message ?? error)) }
  }
  const checkBoard = async () => {
    if (boardChecking || boardStopped || rt.readOnly() !== undefined) return []
    const { current, legacy } = ledgerPaths(rt)
    if (!existsSync(current) && !existsSync(legacy)) return []
    boardChecking = true
    try {
      const active = await start('taskflow_status'), handled = []
      if (!active) return handled
      for (const room of state.rooms()) {
        if (boardStopped) break
        if (!taskflowRoomEnabled(room) || !state.member(room, room.admin)) continue
        const interrupted = interruptedWorkerCards(scheduler, room.id)
        if (interrupted.length) {
          boardUsingLedger = true
          await recoverInterruptedWorkers(active, room, interrupted, member => memberBusy(member, room.id),
            () => boardStopped || rt.readOnly() !== undefined || state.room(room.id)?.admin !== room.admin)
          if (boardStopped || rt.readOnly() !== undefined) break
        }
        const id = scheduler.currentPlanId(room.id)
        if (!id || !scheduler.board.enabled(id)) continue
        const plan = scheduler.planState(id)
        if (plan.status !== 'open' || plan.principal !== room.admin) continue
        const scope = {room, botId:room.admin}
        boardUsingLedger = true
        await active.resumeBoardCancellations(scope, id)
        if (boardStopped || rt.readOnly() !== undefined || !taskflowRoomEnabled(room)) break
        const fresh = state.room(room.id)
        if (!taskflowRoomEnabled(fresh) || fresh.admin !== plan.principal || scheduler.plan(id).status !== 'open') continue
        const dispatched = await active.dispatchScope({room:fresh, botId:fresh.admin}, id)
        handled.push({planId:id, sent:dispatched.sent.map(card=>card.id)})
        if (boardStopped) break
        const awaiting = !scheduler.board.projectScope(dispatched.plan)?.blocked
          && dispatched.plan.cards.find(card => card.state === 'pending' && scheduler.board.needsReview(id, card.id))
        if (awaiting && !memberBusy(fresh.admin, fresh.id)) await recovery.post(active, fresh, plan, awaiting.id, 'board')
      }
      return handled
    } finally {
      boardUsingLedger = false
      boardChecking = false
    }
  }
  rt.taskflowBoardTick = () => {
    if (boardStopped) return Promise.resolve([])
    boardAgain = true
    boardFlight ??= (async () => {
      const handled = []
      do { boardAgain = false; handled.push(...await checkBoard()) } while (boardAgain && !boardStopped)
      return handled
    })().finally(() => { boardFlight = undefined })
    return boardFlight
  }
  rt.taskflowSweep = async () => {
    if (sweeping || rt.readOnly() !== undefined) return []
    const { current, legacy } = ledgerPaths(rt)
    if (!existsSync(current) && !existsSync(legacy)) return []
    sweeping = true
    try {
      const active = await start('taskflow_submit')
      if (!active) return []
      const handled = []
      handled.push(...(knowledge.sharedSkillLibrary?.sync() ?? []))
      for (const room of state.rooms()) {
        if (!taskflowRoomEnabled(room) || !room.admin || !state.member(room, room.admin)) continue
        try { await active.deliverReflectionNotices(room.id) }
        catch (error) { rt.warn('ds-bot: taskflow reflection retry: %s', String(error?.message ?? error)) }
        try { if (await skillWake.scan(room)) handled.push({ roomId: room.id, state: 'skill_insight_review' }) }
        catch (error) { rt.warn('ds-bot: skill insight wake: %s', String(error?.message ?? error)) }
        try { handled.push(...await errorWake.scan(room)) }
        catch (error) { rt.warn('ds-bot: error wake scan: %s', String(error?.message ?? error)) }
        for (const saved of scheduler.listPlans(room.id).filter(plan => plan.status === 'open')) {
          const plan = scheduler.planState(saved.plan_id)
          if (plan.principal !== room.admin) continue
          for (const card of plan.cards.filter(card => card.state === 'running' && !card.terminal_event_id)) {
            if (recoveringWorker(scheduler, plan.plan_id, card)) continue
            if (await recovery.post(active, room, plan, card.id, 'exhausted')) {
              handled.push({ planId: plan.plan_id, cardId: card.id, state: 'running', attention: true })
            }
          }
          for (const card of plan.cards.filter(card => card.state === 'unknown')) {
            if (recoveringWorker(scheduler, plan.plan_id, card)) continue
            if (await recovery.post(active, room, plan, card.id, 'unknown')) {
              handled.push({ planId: plan.plan_id, cardId: card.id, state: 'unknown', attention: true })
            }
          }
          if (scheduler.inFlight(plan.plan_id) === 0) {
            const cardId = scheduler.readyCards(plan.plan_id)[0]
            if (cardId && await recovery.post(active, room, plan, cardId, 'pending')) {
              handled.push({ planId: plan.plan_id, state: 'pending', attention: true })
            }
          }
        }
      }
      for (const cycle of knowledge.lifecycle.due()) {
        const room = state.room(cycle.room)
        if (!room?.admin || !room.members.includes(room.admin)) continue
        if (cycle.notified_at && knowledge.clock() - cycle.notified_at < 3600) continue
        try {
          await active.postToRoom({ room, botId: room.admin },
            `@${state.admin(room).name} [技能五天评分] ${cycle.title} 评分窗口 ${cycle.id} 已到期。请用 taskflow_skill_score 查看并按六项质量依据提交；调用频次由宿主核算，待遗忘技能本轮仍可调用，精品技能免评分和自动遗忘淘汰。`)
          knowledge.lifecycle.markNotified(cycle.id)
          handled.push({ skillId: cycle.skill_id, cycleId: cycle.id, state: 'awaiting_skill_score' })
        } catch (error) { rt.warn('ds-bot: skill scoring notice: %s', String(error?.message ?? error)) }
      }
      for (const plan of scheduler.cancellingPlans()) {
        const room = state.room(plan.room)
        if (!taskflowRoomEnabled(room) || room.admin !== plan.principal || !room.members.includes(plan.principal)) continue
        try {
          const pending = scheduler.requestCancel(plan.plan_id, { principal: plan.principal, reason: plan.cancel_reason })
          if (scheduler.board.enabled(plan.plan_id)) {
            if (!await active.resumeBoardCancellations({ room, botId: plan.principal }, plan.plan_id)) {
              handled.push({ planId: plan.plan_id, state: 'cancelling' })
              continue
            }
          } else {
            for (const member of pending.stop_members) await rt.stopMemberWork(plan.room, member)
          }
          scheduler.finishCancel(plan.plan_id, { principal: plan.principal })
          handled.push({ planId: plan.plan_id, state: 'cancelled' })
          await active.postToRoom({ room, botId: plan.principal },
            `@${state.admin(room).name} [Taskflow ${plan.plan_id}] 取消已恢复并完成：${plan.cancel_reason}`)
            .catch(error => rt.warn('ds-bot: taskflow cancellation notice failed: %s', String(error?.message ?? error)))
        } catch (error) {
          rt.warn('ds-bot: taskflow cancellation recovery: %s', String(error?.message ?? error))
        }
      }
      for (const card of scheduler.stalledCards()) {
        const room = state.room(card.room)
        if (!taskflowRoomEnabled(room) || !room?.admin) continue
        const scope = { room, botId: room.admin }
        if (card.state === 'dispatching') {
          scheduler.markDispatchUnknown(card.planId, card.cardId, { reason: 'dispatch not acknowledged within five minutes; delivery uncertain' })
          handled.push({ ...card, state: 'unknown' })
          await active.postToRoom(scope, `@${state.admin(room).name} [Taskflow ${card.planId}/${card.cardId}] 派工回执超时，送达状态不明；请核实后再决定是否重派。`)
            .catch(error => rt.warn('ds-bot: taskflow sweep notice failed: %s', String(error?.message ?? error)))
          continue
        }
        if (recoveringWorker(scheduler, card.planId, { id: card.cardId, attempts: card.attempts })) continue
        await rt.stopMemberWork(card.room, card.member)
        if (!scheduler.stalledCards().some(item => item.planId === card.planId && item.cardId === card.cardId && item.state === 'running')) continue
        scheduler.failCard(card.planId, card.cardId, { reason: 'no result or progress for one hour' })
        const failure = scheduler.settleFailure(card.planId, card.cardId)
        handled.push({ ...card, state: failure.state })
        const reasons = scheduler.failureReasons(card.planId, card.cardId).map((reason, index) => `${index + 1}. ${reason}`).join('；')
        await active.postToRoom(scope, `@${state.admin(room).name} [Taskflow ${card.planId}/${card.cardId}] 一小时无进展，已停止当前执行；${failure.state === 'pending' ? `第 ${failure.attempts}/${failure.limit} 次失败，正在自动重试` : `重试耗尽：${reasons}；依赖卡已停止，请决定重派或取消`}。`)
          .catch(error => rt.warn('ds-bot: taskflow sweep notice failed: %s', String(error?.message ?? error)))
        if (failure.state === 'pending') await active.dispatchScope(scope, card.planId)
      }
      return handled
    } finally { sweeping = false }
  }
  installTaskflowMonitor(rt, {
    rooms: () => state.rooms(),
    openPlans: async roomId => {
      const { current, legacy } = ledgerPaths(rt)
      if (!existsSync(current) && !existsSync(legacy)) return []
      const active = await start('taskflow_results')
      if (!active || rt.readOnly() !== undefined) return []
      return scheduler.listPlans(roomId).filter(plan => plan.status === 'open')
    },
    remind: async (room, saved) => {
      const active = await start('taskflow_results')
      if (!active || !taskflowRoomEnabled(room)) return false
      const plan = scheduler.planState(saved.plan_id)
      const card = plan.cards.find(card => card.state !== 'verified') ?? plan.cards[0]
      return card ? recovery.post(active, room, plan, card.id, 'reminder') : false
    },
  })
  if (typeof rt.ctx.inject === 'function') rt.ctx.inject(['skillUpgradePolicy'], scoped => {
    scoped.effect(() => {
      let live = true
      void (async () => {
        await rt.load()
        if (!live || rt.readOnly() !== undefined) return
        if (!scheduler && existingTaskflowLedger()) await start('taskflow_results')
        if (!live || rt.readOnly() !== undefined) return
        const home = rt.taskflowHome ?? join(rt.home, 'plugin-data', 'hermes-bot-taskflow')
        const path = join(home, 'knowledge.sqlite')
        if (!knowledge && !wakeKnowledge && existsSync(path)) {
          wakeKnowledge = new Knowledge(path)
          bindUpgradePolicy(wakeKnowledge, rt.ctx, () => state.rooms())
        }
        for (const room of state.rooms()) {
          if (!live || rt.readOnly() !== undefined) return
          try { await skillWake.scan(room) }
          catch (error) { rt.warn('ds-bot: historical skill wake: %s', String(error?.message ?? error)) }
        }
      })().catch(error => rt.warn('ds-bot: historical skill scan: %s', String(error?.message ?? error)))
      return () => { live = false }
    }, 'ds-bot: historical skill scan')
  })
  rt.ctx.effect(() => {
    const boardTimer = setInterval(scheduleBoard, 15000)
    scheduleBoard()
    const timer = setInterval(() => {
      void rt.taskflowSweep().catch(error => rt.warn('ds-bot: taskflow sweep: %s', String(error?.message ?? error)))
      try { if (scheduler && !schedulerReadOnly && rt.readOnly() === undefined) {
        new Retention(scheduler, knowledge).run({ rooms: state.rooms().map(room => room.id) })
      } }
      catch (error) { rt.warn('ds-bot: taskflow retention: %s', String(error?.message ?? error)) }
    }, 5 * 60 * 1000)
    return () => {
      clearInterval(timer)
      boardStopped = true
      scopeWatch.dispose()
      clearInterval(boardTimer)
      skillWake.dispose()
      errorWake.dispose()
      const close = () => {
        const ledger = scheduler
        const library = knowledge
        const wakeLibrary = wakeKnowledge
        scheduler = undefined
        knowledge = undefined
        wakeKnowledge = undefined
        service = undefined
        ledger?.close()
        library?.close()
        wakeLibrary?.close()
      }
      // Both tool dispatch and the board scan can retain the ledger while awaiting the host.
      const dispatches = service?.stopDispatches()
      const scan = boardUsingLedger ? boardFlight : undefined
      if (dispatches || scan) return Promise.allSettled([dispatches, scan]).then(close)
      close()
    }
  }, 'ds-bot: taskflow ledgers')
}
