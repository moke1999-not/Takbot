import { CARD_KEYS, SchedulerError, digest, identifier, text } from './scheduler.js'

const validText = (value, name, max = 4000) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new SchedulerError('invalid_board_text', `${name} must contain 1..${max} characters`)
  return value.trim()
}

// The board owns review and cancellation; execution still belongs to the original DAG.
export class TaskBoard {
  constructor(scheduler) {
    this.scheduler = scheduler
    this.projectScope = () => null
  }
  enabled(planId) {
    return this.scheduler.boardAvailable && Boolean(this.scheduler.db.prepare('SELECT 1 FROM task_boards WHERE plan_id=?').get(planId))
  }
  entry(planId, cardId) {
    if (!this.enabled(planId)) return null
    const row = this.scheduler.db.prepare('SELECT * FROM task_board_entries WHERE plan_id=? AND card_id=?').get(planId, cardId)
    return row ? { ...row } : null
  }
  snapshot(planId) {
    const s = this.scheduler, p = s.plan(planId)
    const cards = s.db.prepare('SELECT card_id,member,goal FROM cards WHERE plan_id=? ORDER BY position').all(planId)
      .map(c => ({...c, dependencies:s.dependencies(planId,c.card_id)}))
    const revision = s.db.prepare(`SELECT MAX(seq) AS n FROM events WHERE plan_id=? AND type IN
      ('card_failed','card_retried','card_cancelled','result_observed','result_accepted','tests_finished',
        'preflight_decided','confirmation_decided','board_cancel_requested','board_enqueued','principal_transferred','unknown_resolved')`).get(planId).n ?? 0
    const scope = this.projectScope(p)
    return digest({planId, principal:p.principal, cards, revision,
      ...(scope?.project ? { project: scope.project } : {})})
  }
  decisionSnapshot(planId, cardId, evidence = this.snapshot(planId)) {
    // A review changes this card's decision without invalidating other releases.
    const revision = this.scheduler.db.prepare(`SELECT MAX(seq) AS n FROM events
      WHERE plan_id=? AND card_id=? AND type IN ('board_reviewed','board_cancelled','board_interruption_returned')`).get(planId, cardId).n
    return digest({evidence, cardId, revision})
  }
  require(planId, principal, allowCancelling = false) {
    const s=this.scheduler, plan=s.plan(planId, !allowCancelling)
    if (allowCancelling && !['open', 'cancelling'].includes(plan.status)) throw new SchedulerError('plan_not_open', planId)
    s.requirePrincipal(plan,principal)
    return plan
  }
  requireDecision(planId, cardId, principal, snapshot) {
    this.require(planId, principal)
    if (typeof snapshot !== 'string' || !this.enabled(planId)) {
      throw new SchedulerError('board_snapshot_required', 'Read the card from the published board before deciding')
    }
    const evidence = this.snapshot(planId)
    if (snapshot !== this.decisionSnapshot(planId, cardId, evidence)) {
      throw new SchedulerError('board_changed', 'Refresh the board and inspect the changed work before deciding')
    }
    return evidence
  }
  publish(planId,{principal}) {
    const s=this.scheduler
    return s.write(()=>{
      this.require(planId,principal)
      this.publishEntries(planId, principal)
      return this.view(planId)
    })
  }
  // Also used inside plan creation, before a different connection can claim the cards.
  publishEntries(planId, principal) {
    const s = this.scheduler
    s.db.prepare('INSERT OR IGNORE INTO task_boards(plan_id) VALUES(?)').run(planId)
    s.db.prepare(`INSERT OR IGNORE INTO task_board_entries(plan_id,card_id,decision,reason,at)
      SELECT plan_id,card_id,'awaiting','',? FROM cards WHERE plan_id=? AND state='pending'`).run(s.clock(), planId)
    s.event(planId, null, 'board_published', { principal })
  }
  enqueue(planId,children,{principal,testRequiredCards,testChecks}) {
    const s=this.scheduler
    return s.write(()=>{
      this.require(planId,principal)
      if (!this.enabled(planId)) throw new SchedulerError('board_required','Publish the current plan before enqueueing tasks')
      const current=s.db.prepare('SELECT card_id FROM cards WHERE plan_id=? ORDER BY position').all(planId)
      if (!Array.isArray(children) || !children.length || current.length+children.length>32) throw new SchedulerError('invalid_cards','Board must contain 1..32 cards')
      const ids=new Set(current.map(c=>c.card_id))
      for (const [index,c] of children.entries()) {
        if (c === null || typeof c !== 'object' || Array.isArray(c)
          || !CARD_KEYS.every(key => Object.hasOwn(c, key))
          || Object.keys(c).some(key => !CARD_KEYS.includes(key) && key !== 'confirm')) {
          throw new SchedulerError('invalid_card_keys', 'Board cards require id, member, goal and dependencies; only confirm is optional')
        }
        const id=identifier(c.id,'id'), member=identifier(c.member,'member'), goal=text(c.goal,'goal')
        if (id!==c.id || member!==c.member || ids.has(id)) throw new SchedulerError('invalid_identifier','Duplicate or untrimmed board identity')
        if (!Array.isArray(c.dependencies) || new Set(c.dependencies).size!==c.dependencies.length || c.dependencies.some(dep=>!ids.has(dep))) throw new SchedulerError('invalid_dependencies','Dependencies must refer to earlier original cards; cycles are forbidden')
        s.db.prepare("INSERT INTO cards(plan_id,card_id,member,goal,position,state) VALUES(?,?,?,?,?,'pending')").run(planId,id,member,goal,current.length+index)
        for(const dep of c.dependencies) s.db.prepare('INSERT INTO card_deps(plan_id,card_id,depends_on) VALUES(?,?,?)').run(planId,id,dep)
        s.db.prepare("INSERT INTO task_board_entries(plan_id,card_id,decision,reason,at) VALUES(?,?,'awaiting','',?)").run(planId,id,s.clock())
        ids.add(id)
      }
      const added = new Set(children.map(card => card.id))
      const gates = Object.fromEntries(children.filter(card => card.confirm !== undefined).map(card => [card.id, card.confirm]))
      s.addCardRequirements(planId, added, { testRequiredCards, testChecks, gates })
      s.db.prepare(`UPDATE task_board_entries SET decision='awaiting',snapshot=NULL WHERE plan_id=? AND card_id IN
        (SELECT card_id FROM cards WHERE plan_id=? AND state='pending') AND decision='approve'`).run(planId,planId)
      s.event(planId,null,'board_enqueued',{principal,cards:children.map(c=>c.id)})
      return this.view(planId)
    })
  }
  // Called in the same write that checks the reminder budget or the failed result.
  returnInterrupted(planId, cardId, principal, reminders, failedReason) {
    const s = this.scheduler
    this.require(planId, principal)
    const card = s.card(planId, cardId)
    const claim = this.claimId(planId, cardId)
    const reason = failedReason === undefined
      ? '原执行回合中断，管理员提醒后仍未完成。请核对已有产物并重新指定领取者。'
      : '原执行回合中断后提报失败。请核对失败记录和已有产物并重新指定领取者。'
    s.resetToPending(planId, cardId, ['running', 'unknown', 'failed'], reason, { enforceRetryLimit: false })
    if (!this.entry(planId, cardId)) this.publishEntries(planId, principal)
    s.db.prepare("UPDATE task_board_entries SET decision='awaiting', reason=?, snapshot=NULL, principal=?, at=? WHERE plan_id=? AND card_id=?")
      .run(reason, principal, s.clock(), planId, cardId)
    s.event(planId, cardId, 'board_interruption_returned', {
      principal, attempt: card.attempts, claim, member: card.member, receipt: card.receipt, reminders, reason,
      ...(failedReason === undefined ? {} : { terminal: card.terminal_event_id }),
    })
    return { state: 'pending', reassignable: true }
  }

  canReassign(planId, cardId, attempts) {
    const last = this.scheduler.events(planId).findLast(event => event.card_id === cardId
      && ['board_interruption_returned', 'board_reassigned'].includes(event.type))
    return last?.type === 'board_interruption_returned' && last.payload.attempt === attempts
  }

  holdScopeInWrite(planId, cardId, { principal, member, attempt, reason, allowAdmittedDispatch = false }) {
    const s = this.scheduler
    this.require(planId, principal)
    const card = s.card(planId, cardId)
    const claim = this.claimId(planId, cardId)
    const admitted = allowAdmittedDispatch && card.state === 'dispatching' && claim && this.deliveryAdmitted(planId, cardId, claim)
    const states = admitted ? ['dispatching'] : ['running', 'unknown']
    if (card.member !== member || card.attempts !== attempt || (!admitted && !card.receipt) || card.terminal_event_id
      || !states.includes(card.state)) {
      throw new SchedulerError('card_not_running', 'Only the current executor of an unfinished attempt can report a scope mismatch')
    }
    const note = validText(reason, 'scope mismatch')
    s.resetToPending(planId, cardId, states, note, { enforceRetryLimit: false })
    if (!this.entry(planId, cardId)) this.publishEntries(planId, principal)
    s.db.prepare("UPDATE task_board_entries SET decision='hold', reason=?, snapshot=NULL, principal=?, at=? WHERE plan_id=? AND card_id=?")
      .run(note, principal, s.clock(), planId, cardId)
    s.event(planId, cardId, 'board_scope_held', { principal, member, attempt, claim, receipt: card.receipt, reason: note })
    return s.cardView(planId, cardId)
  }

  review(planId,cardId,{principal,decision,reason,snapshot,recipientId,projectFit}) {
    const s=this.scheduler
    return s.write(()=>{
      let evidence = this.requireDecision(planId, cardId, principal, snapshot)
      if (!this.entry(planId,cardId)) throw new SchedulerError('board_snapshot_required','Read the board before review')
      if (!['approve','hold'].includes(decision)) throw new SchedulerError('invalid_board_decision','Choose approve or hold; use cancel for unsafe tasks')
      const card = s.card(planId,cardId)
      if (card.state !== 'pending') throw new SchedulerError('invalid_state','Only queued work can be released or held')
      const scope = this.projectScope(s.plan(planId))
      let scopeEvidence
      if (decision === 'approve') {
        if (scope?.blocked) throw new SchedulerError('project_scope_blocked', scope.blocked)
        if (scope?.project) scopeEvidence = this.projectEvidence(scope, projectFit)
        if (typeof recipientId !== 'string' || !recipientId) throw new SchedulerError('board_recipient_required', 'Use the original card recipient.id to approve it')
        const reassignable = this.canReassign(planId, cardId, card.attempts)
        if (recipientId === principal || (recipientId !== card.member && !reassignable)) {
          throw new SchedulerError('board_recipient_mismatch', 'Only the assigned executor can receive this card')
        }
        if (reassignable) {
          s.db.prepare('UPDATE cards SET member=? WHERE plan_id=? AND card_id=?').run(recipientId, planId, cardId)
          s.event(planId, cardId, 'board_reassigned', { principal, attempt: card.attempts, from: card.member, recipientId })
          evidence = this.snapshot(planId)
        }
      }
      const note=validText(reason,'review evidence')
      s.db.prepare('UPDATE task_board_entries SET decision=?,reason=?,snapshot=?,principal=?,at=? WHERE plan_id=? AND card_id=?')
        .run(decision,note,evidence,principal,s.clock(),planId,cardId)
      s.event(planId,cardId,'board_reviewed',{principal,decision,reason:note,snapshot:evidence,
        ...(decision === 'approve' ? { recipientId } : {}), ...scopeEvidence})
      return this.entry(planId,cardId)
    })
  }
  projectEvidence(scope, projectFit) {
    if (typeof projectFit !== 'string' || !projectFit.trim() || projectFit.length > 2000) {
      throw new SchedulerError('project_fit_required', 'Provide projectFit explaining the concrete link to a current project deliverable or acceptance check')
    }
    return { projectFit: projectFit.trim(), projectRevision: digest(scope.project) }
  }

  latestApproval(planId, cardId) {
    const row = this.scheduler.db.prepare("SELECT payload FROM events WHERE plan_id=? AND card_id=? AND type='board_reviewed' ORDER BY seq DESC LIMIT 1")
      .get(planId, cardId)
    return row && JSON.parse(row.payload)
  }

  canContinue(planId, cardId) {
    const scope = this.projectScope(this.scheduler.plan(planId))
    if (scope?.obsolete) return false
    const approval = this.latestApproval(planId, cardId)
    return !approval?.projectRevision || approval.projectRevision === digest(scope?.project ?? null)
  }

  canClaim(planId,cardId) {
    const s = this.scheduler
    const plan = s.plan(planId)
    const scope = this.projectScope(plan)
    if (scope?.blocked) return false
    if (!this.enabled(planId)) return !scope?.project
    const entry = this.entry(planId, cardId)
    const { principal } = plan
    if (entry?.decision !== 'approve' || entry.principal !== principal || entry.snapshot !== this.snapshot(planId)) return false
    const { member } = s.card(planId, cardId)
    if (member === principal) return false
    const decision = this.latestApproval(planId, cardId)
    return decision?.recipientId === member && (!scope?.project || decision.projectRevision === digest(scope.project))
  }
  needsReview(planId, cardId) {
    const entry = this.entry(planId, cardId)
    return entry !== null && entry.decision !== 'hold' && !this.canClaim(planId, cardId)
  }
  recordCancellation(planId, cardId, { state, reason, principal = null }) {
    const s = this.scheduler
    s.db.prepare(`INSERT INTO task_board_entries(plan_id,card_id,decision,reason,principal,at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(plan_id,card_id) DO UPDATE SET decision=excluded.decision,reason=excluded.reason,
        principal=excluded.principal,at=excluded.at,snapshot=NULL`)
      .run(planId, cardId, state, reason, principal, s.clock())
  }
  cancel(planId,cardId,{principal,reason,snapshot}) {
    const s=this.scheduler
    return s.write(()=>{
      this.requireDecision(planId, cardId, principal, snapshot)
      if(s.card(planId,cardId).state==='verified') throw new SchedulerError('invalid_state','Accepted work cannot be cancelled by the queue')
      const why=validText(reason,'cancellation evidence'), affected=new Set([cardId])
      const deps=s.db.prepare('SELECT card_id,depends_on FROM card_deps WHERE plan_id=?').all(planId)
      let changed=true
      while(changed) {changed=false;for(const d of deps) if(affected.has(d.depends_on)&&!affected.has(d.card_id)){affected.add(d.card_id);changed=true}}
      return this.cancelCards(planId, affected, { principal, reason: why, root: cardId })
    })
  }
  // Called only inside the caller's SQLite write transaction.
  cancelCards(planId, affected, { principal, reason: why, root = null }) {
    const s = this.scheduler
    const stopMembers=new Set(), cards=[]
    for(const id of affected) {
      const c=s.card(planId,id)
      if (c.state === 'verified') continue
      if (c.state === 'cancel_requested') { stopMembers.add(c.member); continue }
      if (c.state === 'cancelled') {
        if (this.entry(planId, id)?.decision !== 'cancelled') {
          this.recordCancellation(planId, id, { state: 'cancelled', reason: c.fail_reason ?? why, principal })
          s.event(planId, id, 'board_cancelled', { principal, reason: why, root })
          cards.push(id)
        }
        continue
      }
      // Reporting failure or returning to the queue can precede the end of the original turn.
      const active=c.attempts>0||['dispatching','running','unknown'].includes(c.state)
      const state=active?'cancel_requested':'cancelled'
      if(active)stopMembers.add(c.member)
      s.db.prepare('UPDATE cards SET state=?,fail_reason=?,ended_at=? WHERE plan_id=? AND card_id=?')
        .run(state,why,active?null:s.clock(),planId,id)
      this.recordCancellation(planId, id, { state, reason: why, principal })
      s.event(planId,id,'board_cancel_requested',{principal,reason:why,root,stopping:active,
        ...(active ? { attempt: c.attempts, claim: this.claimId(planId,id) } : {})})
      cards.push(id)
    }
    return {cards,stopMembers:[...stopMembers]}
  }
  finishCancellation(planId,cardId,{principal}) {
    const s=this.scheduler
    return s.write(()=>{
      this.require(planId,principal, true)
      const card = s.card(planId,cardId)
      if(card.state!=='cancel_requested') throw new SchedulerError('invalid_state','Card has no pending stop')
      if (this.hasUnconfirmedChildren(planId, cardId)) throw new SchedulerError('stop_unconfirmed', 'An external child has no confirmed stop')
      s.db.prepare("UPDATE cards SET state='cancelled',ended_at=? WHERE plan_id=? AND card_id=?").run(s.clock(),planId,cardId)
      s.db.prepare("UPDATE task_board_entries SET decision='cancelled',at=? WHERE plan_id=? AND card_id=?").run(s.clock(),planId,cardId)
      s.event(planId,cardId,'board_cancelled',{principal,attempt:card.attempts,claim:this.claimId(planId,cardId)})
      return s.cardView(planId,cardId)
    })
  }
  claimId(planId,cardId) {
    return this.scheduler.db.prepare("SELECT MAX(seq) AS n FROM events WHERE plan_id=? AND card_id=? AND type='card_claimed'").get(planId,cardId).n
  }
  noteExternalChild(roomId, task, runId, outcome) {
    const s = this.scheduler
    s.write(() => {
      const plan = s.planState(task.planId)
      const card = plan.cards.find(item => item.id === task.cardId)
      const claim = this.claimId(task.planId, task.cardId)
      const attempt = task.assignment?.attempt ?? task.reminder?.attempt
      if (plan.room !== roomId || !card || card.member !== task.to?.id || card.attempts !== attempt
        || (task.assignment && task.assignment.claim !== claim)) return
      const status = outcome === 'uncertain' && card.state !== 'cancel_requested' ? 'ended' : outcome
      s.event(task.planId, task.cardId, 'board_external_child', { claim, attempt, runId, outcome: status })
    })
  }
  // Occupancy is conservative; it does not grant permission to interrupt a mixed run.
  noteExternalOccupancy(roomId, memberId, runId) {
    const s = this.scheduler
    const cards = s.db.prepare(`SELECT c.plan_id,c.card_id,c.attempts FROM cards c JOIN plans p ON p.plan_id=c.plan_id
      WHERE p.room=? AND p.status IN ('open','cancelling') AND c.member=? AND c.attempts>0 AND c.state NOT IN ('verified','cancelled')`).all(roomId, memberId)
    for (const card of cards) {
      if (!this.enabled(card.plan_id)) continue
      this.noteExternalChild(roomId, { planId: card.plan_id, cardId: card.card_id, to: { id: memberId },
        assignment: { attempt: card.attempts, claim: this.claimId(card.plan_id, card.card_id) } }, runId, 'started')
    }
  }
  settleExternalChild(runId, outcome) {
    if (typeof runId !== 'string' || !['ended', 'uncertain'].includes(outcome)) return
    const s = this.scheduler
    s.write(() => {
      const runs = new Map()
      for (const event of s.db.prepare(`SELECT plan_id,card_id,payload FROM events
        WHERE type='board_external_child' AND json_extract(payload,'$.runId')=? ORDER BY seq`).all(runId)) {
        runs.set(JSON.stringify([event.plan_id, event.card_id]), event)
      }
      for (const event of runs.values()) {
        const payload = JSON.parse(event.payload)
        if (payload.claim !== this.claimId(event.plan_id, event.card_id) || payload.outcome === 'ended' || payload.outcome === outcome) continue
        s.event(event.plan_id, event.card_id, 'board_external_child', { ...payload, outcome })
      }
    })
  }
  hasUnconfirmedChildren(planId, cardId) {
    const claim = this.claimId(planId, cardId)
    const runs = new Map()
    const events = this.scheduler.db.prepare("SELECT payload FROM events WHERE plan_id=? AND card_id=? AND type='board_external_child' ORDER BY seq")
      .all(planId, cardId)
    for (const event of events) {
      const payload = JSON.parse(event.payload)
      if (payload.claim === claim) runs.set(payload.runId, payload.outcome)
    }
    return [...runs.values()].some(outcome => outcome !== 'ended')
  }
  occupiedMembers() {
    if (!this.scheduler.boardAvailable) return new Set()
    const cards = this.scheduler.db.prepare(`SELECT c.plan_id,c.card_id,c.member FROM cards c
      JOIN task_boards b ON b.plan_id=c.plan_id JOIN plans p ON p.plan_id=c.plan_id
      WHERE c.attempts>0 AND p.status IN ('open','cancelling')`).all()
    return new Set(cards.filter(card => this.hasUnconfirmedChildren(card.plan_id, card.card_id)).map(card => card.member))
  }
  deliveryAdmitted(planId, cardId, claim) {
    return this.scheduler.events(planId).some(event => event.card_id === cardId
      && event.type === 'board_delivery_admitted' && event.payload.claim === claim)
  }
  admit(planId,cardId,attempt,claim) {
    const s=this.scheduler
    return s.write(()=>{
      const c=s.card(planId,cardId)
      if(!['dispatching','running'].includes(c.state)||c.attempts!==attempt||claim!==this.claimId(planId,cardId)||c.terminal_event_id||!this.canClaim(planId,cardId))return false
      if (this.deliveryAdmitted(planId, cardId, claim) || this.occupiedMembers().has(c.member)) return false
      s.event(planId,cardId,'board_delivery_admitted',{attempt,claim})
      return true
    })
  }
  releaseDelivery(planId,cardId,attempt,claim) {
    const s=this.scheduler
    return s.write(()=>{
      const c=s.card(planId,cardId)
      if(!['dispatching','running'].includes(c.state)||c.attempts!==attempt||claim!==this.claimId(planId,cardId)||c.terminal_event_id)return false
      if (this.deliveryAdmitted(planId, cardId, claim)) return false
      s.db.prepare(`UPDATE cards SET state='pending',attempts=attempts-1,receipt=NULL,dispatched_at=NULL,started_at=NULL WHERE plan_id=? AND card_id=?`).run(planId,cardId)
      s.event(planId,cardId,'board_delivery_deferred',{attempt,claim})
      return true
    })
  }
  view(planId) {
    const s=this.scheduler,p=s.plan(planId),snapshot=this.snapshot(planId)
    const entries=s.db.prepare('SELECT card_id FROM cards WHERE plan_id=? ORDER BY position').all(planId).map(({card_id:id})=>{
      const decisionSnapshot = this.decisionSnapshot(planId, id, snapshot)
      const c=s.cardView(planId,id),review=this.entry(planId,id)
      const decision=review?.decision==='approve'&&!this.canClaim(planId,id)?'awaiting':review?.decision
      const reassignable = c.state === 'pending' && this.canReassign(planId, id, c.attempts)
      return {...c,decisionSnapshot,review:review?{...review,decision}:null, ...(reassignable ? { reassignable } : {})}
    })
    return {enabled:this.enabled(planId),snapshot,planId,room:p.room,principal:p.principal,entries}
  }
}
