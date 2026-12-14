// Resume: Bot work that DeepSeek Harness dropped when it closed or restarted. DSH closes
// a turn it never finished as interrupted when the Session next opens, and a clean
// shutdown also cancels the messages still waiting in a Session's inbox; nothing would
// ever run either again, and whoever waited for them was not told. Tak Bot notes each
// running Bot turn and each message it delivers until a turn takes it up, in
// inflight.json; what is still noted at the next start is picked up once.
//
// A turn that ends while Tak Bot is not watching it (the plugin reloaded, DSH went on)
// is settled from the Session's durable log: an answer that was produced goes to the Bot
// that waits for it, and an outcome that cannot be read is said to be unknown. The
// request itself is never sent again there.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { HISTORY_TIMEOUT_MS, MESSAGE_INLINE_MAX, STEER_CUT } from './constants.js'
import { answerSender, cutOffText, failureLine, turnFailure } from './turns.js'
import { textOf } from './text.js'
import { isTeamMessageSource } from '../shared/taskflow-message.js'

// Long enough for DSH to finish opening its workspaces after a start.
export const RESUME_DELAY_MS = 3000
const RECOVERY_DRAIN_MS = 1000

export const resumeText = record => [
  'DeepSeek Harness restarted while you were working on this, so your last turn stopped before it finished.',
  record.approval ? `You were waiting for the user's approval to run ${record.approval.tool || 'a tool'}${record.approval.reason ? ` (${record.approval.reason})` : ''}; that request is gone, so ask again if you still need it.` : '',
  'Check what is already done (files, commands, messages) before you repeat anything, then finish the task and give your reply.',
].filter(Boolean).join(' ')

// The turns of a Session's durable log, each with the exchanges it took up, what it
// said and how it ended.
export function turnsOf(events) {
  const turns = []
  let current
  for (const event of events) {
    if (event.type === 'turn/start') {
      current = { turn: event.data?.turn, took: [], texts: [], reason: undefined }
      turns.push(current)
      continue
    }
    if (current === undefined) continue
    if (event.type === 'step/start') {
      current.stepFrom = current.texts.length
      continue
    }
    if (event.type === 'user/message') {
      const source = event.data?.source
      if (source?.exchangeId !== undefined) current.took.push(source)
      continue
    }
    if (event.type === 'assistant/message') {
      const text = textOf(event.data?.message?.content)
      if (text !== '') current.texts.push(text)
      continue
    }
    if (event.type === 'turn/end') current.reason = event.data?.reason
  }
  return turns
}

// The last turn that took up an exchange: what it said and how it ended. A turn cut
// by a user steer keeps going in the turn that starts right after it, so the reason
// that counts is the continuation's.
export function turnOf(events, exchangeId) {
  const turns = turnsOf(events)
  const steerCut = turn => turn?.reason?.kind === 'aborted'
    && turn.reason.reason?.kind === 'hook'
    && turn.reason.reason?.reason === STEER_CUT
  for (let at = turns.length - 1; at >= 0; at -= 1) {
    if (!turns[at].took.some(source => source.exchangeId === exchangeId)) continue
    let found = turns[at]
    let next = at + 1
    // A steer cut lands inside a step's model call, so the cut turn's last step left
    // an interrupted draft: texts before the last step/start stay, the rest is a
    // fragment the continuation replaces.
    const finished = turn => turn.texts.slice(0, turn.stepFrom ?? turn.texts.length)
    while (steerCut(found) && next < turns.length) {
      const follow = turns[next]
      const kept = finished(found)
      found = { ...follow, took: [...found.took, ...follow.took], texts: [...kept, ...follow.texts], stepFrom: kept.length + (follow.stepFrom ?? follow.texts.length) }
      next += 1
    }
    return steerCut(found) ? { ...found, texts: finished(found), reason: undefined } : found
  }
  return undefined
}

// Whether a Session already holds the answer to an exchange.
export function answeredIn(events, exchangeId) {
  return events.some(event => event.type === 'user/message' && event.data?.source?.replyTo === exchangeId)
}

// The trigger fields a resumed turn needs to answer the same sender.
const triggerOf = info => ({
  role: info.role,
  ...(info.kind === 'taskflow' ? { kind: 'taskflow', taskflowEvent: info.taskflowEvent } : {}),
  ...(info.workspaceTask ? { workspaceTask: info.workspaceTask } : {}),
  ...(info.exchangeId ? { exchangeId: info.exchangeId } : {}),
  ...(info.senderSessionId ? { senderSessionId: info.senderSessionId } : {}),
  ...(info.roomId ? { roomId: info.roomId } : {}),
  ...(info.work ? { work: info.work } : {}),
  ...(info.audience ? { audience: info.audience } : {}),
  ...(info.askedBy ? { askedBy: info.askedBy } : {}),
  ...(info.senderRoomId ? { senderRoomId: info.senderRoomId } : {}),
})

const readNotes = (file) => {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const object = value => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})
    const finishedTurns = Array.isArray(parsed?.finishedTurns) ? parsed.finishedTurns.filter(entry =>
      typeof entry?.sessionId === 'string' && typeof entry.record?.botId === 'string') : []
    return { turns: object(parsed?.turns), queued: object(parsed?.queued), finishedTurns }
  } catch {
    return { turns: {}, queued: {}, finishedTurns: [] }
  }
}

export function install(rt) {
  const { ctx, home } = rt
  const file = join(home, 'inflight.json')

  // What the last run left; read before this run notes anything.
  const interrupted = readNotes(file)
  // Persist each interrupted turn until it is reconciled or replaced by a queued delivery.
  const pendingTurns = { ...interrupted.turns }
  const { finishedTurns } = interrupted
  const recovery = new AbortController()

  /** @type {Record<string, {botId:string, roomId?:string, since:number, trigger?:any, approval?:{tool:string, reason:string}, resumed?:boolean}>} */
  let turns = {}
  // A new delivery can persist before recovery runs; it must keep the old queue.
  /** @type {Record<string, {at:number, args:any}[]>} deliveries no turn has taken up, by Session */
  let queued = interrupted.queued
  let writing = Promise.resolve()
  let stopped = false
  let running
  let scanComplete = false
  let latest
  let due = false
  const persist = () => {
    // Only the host that saves the team runs its work again.
    if (stopped || rt.readOnly() !== undefined) return
    latest = JSON.stringify({ turns: { ...pendingTurns, ...turns }, queued, finishedTurns })
    // One write waits at a time and takes the latest notes, so a busy round does not
    // write the file once per change.
    if (due) return
    due = true
    // Written in place: a rename over the file fails on Windows while anything reads
    // it, and a torn write only loses what one restart would pick up.
    writing = writing.then(async () => {
      due = false
      const snapshot = latest
      await mkdir(home, { recursive: true })
      await writeFile(file, snapshot, 'utf8')
    }).catch(error => rt.warn('ds-bot: noting running turns failed: %s', error))
  }
  const update = (id, change) => {
    const next = change(turns[id])
    if (next === turns[id]) return
    turns = { ...turns }
    if (next === undefined) delete turns[id]
    else turns[id] = next
    persist()
  }
  const forgetQueued = (exchangeId) => {
    for (const [sessionId, list] of Object.entries(queued)) {
      const at = list.findIndex(item => item.args.exchangeId === exchangeId)
      if (at === -1) continue
      const rest = list.toSpliced(at, 1)
      queued = { ...queued }
      if (rest.length === 0) delete queued[sessionId]
      else queued[sessionId] = rest
      persist()
      return
    }
  }

  const deliver = rt.deliver
  rt.deliver = async ({ signal, ...args }) => {
    const noted = { ...args, exchangeId: args.exchangeId ?? randomUUID() }
    const sessionId = noted.sessionId ?? rt.chatOf(noted.toId)
    // Noted before it is sent: a turn may take it up before the send returns. Notes
    // are kept whole; nothing waits out a delivery silently.
    queued = { ...queued, [sessionId]: [...(queued[sessionId] ?? []), { at: Date.now(), args: noted }] }
    persist()
    try {
      return await deliver({ ...noted, signal })
    } catch (error) {
      // A delivery that never reached the inbox stays noted: the next start sends
      // it again. One whose Bot is gone is dropped, since it can never be sent.
      if (rt.botOf(noted.toId) === undefined) forgetQueued(noted.exchangeId)
      throw error
    }
  }

  // What a Session was sent and no turn has read yet.
  rt.unreadOf = sessionId => (queued[sessionId] ?? []).map(item => item.args)
  rt.forgetDelivery = forgetQueued

  // A message is done with once a turn takes it up, or once it leaves the inbox untaken
  // while Tak Bot runs: the user stopped the Bot, or Tak Bot moved or withdrew it.
  ctx.on('agent/inbox/discarded', ({ message } = {}) => {
    if (isTeamMessageSource(message?.source) && message.source.exchangeId) forgetQueued(message.source.exchangeId)
  })
  // Exchanges a turn took up since this start, until the resends are done, so a resend
  // never repeats one.
  let taken = Object.keys(interrupted.queued).length > 0
    ? new Set(finishedTurns.map(({ record }) => record.trigger?.exchangeId).filter(Boolean)) : undefined
  // A turn that ends, or still runs, before a new one starts here outlived the plugin.
  const firstTurn = new Map()
  ctx.on('session/event', (session, event) => {
    const id = session?.id
    if (id === undefined || stopped) return
    const record = Object.hasOwn(pendingTurns, id) ? pendingTurns[id] : undefined
    if (record && (event.type === 'turn/start' || event.type === 'turn/end') && !firstTurn.has(id)) {
      firstTurn.set(id, { type: event.type, turn: event.data?.turn, reason: event.data?.reason })
      const reason = event.data?.reason
      if (event.type === 'turn/end' && !(reason?.kind === 'aborted' && reason.reason?.kind === 'disposed')) {
        // A later turn on the same Session can have its own notes before this answer is recovered.
        const steerCut = reason?.kind === 'aborted' && reason.reason?.kind === 'hook' && reason.reason?.reason === STEER_CUT
        finishedTurns.push({ sessionId: id, record, endKind: steerCut ? 'interrupted' : reason?.kind, ...(steerCut ? { steerCut } : {}) })
        delete pendingTurns[id]
        const exchangeId = record.trigger?.exchangeId
        if (exchangeId) {
          taken?.add(exchangeId)
          forgetQueued(exchangeId)
        }
        persist()
        settleWhenReady()
      }
    }
    if (event.type === 'user/message' && isTeamMessageSource(event.data?.source) && event.data.source.exchangeId) {
      taken?.add(event.data.source.exchangeId)
      forgetQueued(event.data.source.exchangeId)
    }
    if (!rt.isBotSession(id)) return
    switch (event.type) {
      case 'turn/start': {
        const owner = rt.groupOwners.get(id)
        const botId = owner?.botId ?? rt.chatOwners.get(id)
        // turns.js runs first and has already claimed or restored the trigger.
        const info = rt.live.get(id)?.info
        update(id, () => ({ botId, ...(owner ? { roomId: owner.roomId } : {}), since: event.time ?? Date.now(), ...(info !== undefined ? { trigger: triggerOf(info) } : {}) }))
        break
      }
      case 'user/message': {
        if (!isTeamMessageSource(event.data?.source)) break
        // turns.js, installed earlier, has already claimed the turn's trigger.
        const info = rt.live.get(id)?.info
        update(id, record => (record === undefined || record.trigger !== undefined || info === undefined ? record
          : { ...record, trigger: triggerOf(info), ...(info.resumed ? { resumed: true } : {}) }))
        break
      }
      case 'turn/end': {
        // DSH stops every turn as it shuts down; that one is picked up at the next start.
        const reason = event.data?.reason
        if (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed') break
        update(id, () => undefined)
        break
      }
    }
  })

  // An approval the restart drops is named when the turn is picked up.
  rt.noteApproval = (sessionId, approval) => update(sessionId, record => (record === undefined ? record
    : approval === undefined ? (({ approval: _, ...rest }) => rest)(record) : { ...record, approval }))

  async function resumeTurn(sessionId, record, { stillPending = () => true, consume = () => {} } = {}) {
    if (stopped) return
    if (rt.restRoomHeld?.(record.botId)) return
    // Global openings are never replayed on uncertain restart evidence. Their
    // durable bulletin assignment remains blocked for verified manual recovery.
    if (record.trigger?.workspaceTask) return
    const bot = rt.botOf(record.botId)
    if (bot === undefined) return
    const text = resumeText(record)
    const handOff = args => {
      if (pendingTurns[sessionId] === record) delete pendingTurns[sessionId]
      consume()
      // The delivery wrapper preserves the new exchange before sending it.
      return rt.deliver({ ...args, signal: recovery.signal })
    }
    if (record.roomId !== undefined) {
      const room = rt.roomOf(record.roomId)
      if (room === undefined || !room.members.includes(bot.id)) return
      if (await rt.taskflowResumeWorker?.(record, 'interrupted', stillPending) || !stillPending()) return
      await rt.postToRoom(room, bot, '', { resumed: true, quiet: true, signal: recovery.signal, ...(record.resumed ? { again: true } : {}) })
      // A turn already picked up once and cut off again stays stopped: a restart loop
      // must not run it forever.
      if (stopped || record.resumed || !stillPending()) return
      await handOff({ toId: bot.id, sessionId: room.sessions?.[bot.id] ?? sessionId, role: 'room', roomId: room.id, note: 'picking up after a restart', resumed: true, text,
        ...(record.trigger?.kind === 'taskflow' ? { taskflowEvent: record.trigger.taskflowEvent } : {}),
        ...(record.trigger?.askedBy ? { askedBy: record.trigger.askedBy } : {}) })
      return
    }
    if (record.resumed) return
    const trigger = record.trigger
    if ((trigger?.role === 'request' || trigger?.role === 'stopped') && trigger.senderSessionId && trigger.audience !== 'user' && rt.botOf(trigger.senderSessionId)) {
      // The sender still waits for this turn's answer, so it goes on under the same exchange.
      await handOff({ fromId: trigger.senderSessionId, toId: bot.id, role: trigger.role, ...(trigger.exchangeId ? { exchangeId: trigger.exchangeId } : {}), ...(trigger.senderRoomId ? { fromRoomId: trigger.senderRoomId } : {}), resumed: true, text })
      return
    }
    // A turn that went on with work another Bot asked for still owes that Bot its answer.
    await handOff({ toId: bot.id, role: 'resume', resumed: true, text, ...(trigger?.work ? { work: trigger.work } : {}) })
  }

  // Where a queued note goes now: its Session if it still is one, else the
  // current Session of its Bot, or of its group when the message went to one.
  const sessionFor = (sessionId, args) => (rt.isBotSession(sessionId) ? sessionId
    : args?.roomId === undefined ? rt.chatOf(args?.toId) : rt.roomOf(args.roomId)?.sessions?.[args.toId])

  // A hard stop keeps the inbox, which the Session runs once it wakes; only what DSH
  // cancelled is sent again. The notes stay queued until a turn takes the messages
  // up, so a send that fails here, or a Session that cannot be opened, leaves them
  // for the next start instead of losing them.
  async function resendQueued(sessionId, list) {
    if (list.some(item => rt.restRoomHeld?.(item.args?.toId))) return
    const fresh = list.filter(item => rt.botOf(item.args?.toId) !== undefined
      && sessionFor(sessionId, item.args) !== undefined && taken?.has(item.args.exchangeId) !== true)
    if (fresh.length === 0) return
    const target = sessionFor(sessionId, fresh[0].args)
    const agent = await rt.resolveAgent(target, recovery.signal)
    if (stopped) return
    const waiting = new Set([...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])].map(message => message.source?.exchangeId))
    for (const { args } of fresh) {
      if (stopped) return
      if (waiting.has(args.exchangeId)) continue
      if (taken?.has(args.exchangeId) === true) {
        forgetQueued(args.exchangeId)
        continue
      }
      // A request that waited through a restart reaches its target late: the work
      // it is for is marked, so the answer that comes back says so.
      if (args.role === 'request' || args.role === 'stopped') rt.lateWork?.(args.exchangeId)
      await deliver({ ...args, sessionId: sessionFor(sessionId, args), steer: false, resent: true, signal: recovery.signal })
        .catch(error => rt.warn('ds-bot: sending again what %s was sent failed: %s', sessionId, error))
    }
  }

  // A Session's durable log, as DSH keeps it: what happened there, and what it said.
  // Undefined when this DSH cannot read it, or when the Session is gone.
  async function logOf(sessionId) {
    const inspect = ctx.sessionController?.inspect
    if (typeof inspect !== 'function') return undefined
    const seen = await inspect(sessionId, AbortSignal.any([recovery.signal, AbortSignal.timeout(HISTORY_TIMEOUT_MS)])).catch(() => undefined)
    return Array.isArray(seen?.events) ? seen.events : undefined
  }

  // A turn that ended while Tak Bot was not watching it: its answer may exist and never
  // have gone to the Bot that waits for it. The Session's durable log says what it did;
  // the work it was for is settled once, the way a finished turn settles it.
  async function reconcileEnded(sessionId, record, endKind, consume, steerCut) {
    const trigger = record.trigger
    if (rt.restRoomHeld?.(record.botId)) return
    if (trigger === undefined) return
    if (!steerCut && await rt.taskflowResumeWorker?.(record, endKind)) return
    const workId = rt.workOf(trigger)
    if (!rt.ownsWork(record.botId, workId)) return
    const exchangeId = trigger.exchangeId
    const asker = rt.workAsker(workId)
    const sender = asker?.senderSessionId
    if (exchangeId === undefined || sender === undefined || rt.botOf(sender) === undefined) return
    const name = rt.botOf(rt.selfOf(sessionId))?.name ?? 'The other Bot'
    const reply = (text, long) => {
      consume()
      answerSender(rt, sessionId, asker, text, long, recovery.signal)
    }

    const events = await logOf(sessionId)
    if (stopped) return
    if (events === undefined) {
      // The record of that work cannot be read: whether it answered cannot be
      // established. The sender is told that, and the work is not run again.
      const why = 'the record of that work could not be read'
      const text = `${name} could not answer your message: ${why}, so what it did is unknown (its session is ${sessionId}). It may have done part of the work. Tell the user if it matters; do not run the work again without asking.`
      const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId)
      rt.noteFailure?.({
        level: 'warn',
        source: 'turn',
        text: `the result of the work ${name} was given is unknown`,
        bot: name,
        where: room === undefined ? 'own chat' : `group "${room.name}"`,
        sessionId,
      })
      reply(text)
      return
    }
    const turn = turnOf(events, exchangeId)
    // The request was never taken up: it is still waiting, and the delivery that is
    // waiting for it keeps what it had.
    if (turn === undefined) return
    const said = turn.texts.join('\n\n')
    // The answer went up in another run: the work closes with what it said, and
    // nothing is sent twice.
    const back = rt.roomOf(asker.senderRoomId)?.sessions?.[sender]
    const sent = await logOf(back ?? rt.chatOf(sender))
    if (stopped) return
    if (sent !== undefined && answeredIn(sent, workId)) {
      rt.closeWork?.(workId, name, rt.answerText(workId, said, name))
      return
    }
    const reason = turn.reason ?? { kind: endKind }
    // A turn that went on to a fresh part goes on there; it is not settled here.
    if (reason?.kind === 'blocked') return
    // The turn was cut off before it finished: the work is picked up again, as after
    // a restart that cut it off.
    if (reason.kind === 'interrupted') {
      await resumeTurn(sessionId, record, { consume })
      return
    }
    if (reason.kind === 'error') {
      const failure = turnFailure(reason.error)
      reply(`${name} could not answer your message: its model call failed (${failureLine(failure)}). Tell the user if it matters; do not retry right away.`)
      return
    }
    if (reason.kind === 'aborted') {
      // The turn was stopped before it could answer: the sender is told, as it is told
      // when Tak Bot watches the turn end.
      reply(`${name} was stopped before it could answer your message.`)
      return
    }
    // A turn cut off at the output limit is not a finish: the answer says so, and the
    // diagnostics record it, with the route the Session's log holds for it.
    const cutOff = reason?.kind === 'max-tokens'
    const withoutText = cutOff && turn.texts.length === 0
    if (cutOff) {
      rt.noteCutOffTurn?.(sessionId, { withoutText })
      const context = events.findLast(event => event?.type === 'request/context')?.data
      const ref = context?.provider && context?.model ? `${context.provider}/${context.model}` : undefined
      const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId)
      rt.noteFailure?.({
        level: 'warn',
        source: 'turn',
        code: 'MAX_TOKENS',
        text: `${withoutText
          ? 'the turn was cut off at the output limit before it wrote anything'
          : 'the turn was cut off at the output limit, so its answer is not complete'}${ref ? ` (${ref})` : ''}`,
        bot: name,
        where: room === undefined ? 'own chat' : `group "${room.name}"`,
        sessionId,
      })
    }
    const answer = cutOff ? cutOffText(said) : said
    // The turn ended with what it said: the answer goes up the way a finished turn's
    // does, with the results that came back for it and the text it held. A work that
    // still waits for what it handed on keeps its part until that comes back.
    if (rt.waitsWork(workId)) {
      rt.holdWork(workId, answer)
      return
    }
    const text = rt.answerText(workId, answer, name)
    const long = text.length > MESSAGE_INLINE_MAX ? await rt.attachLong(text, `Answer from ${name}.txt`) : undefined
    if (stopped) return
    reply(text, long)
  }

  async function resumeAll() {
    await rt.load()
    if (stopped || rt.readOnly() !== undefined) return
    const { queued: dropped } = interrupted

    // What the last run still had on the way is noted again first, under the
    // Session it would go to now: nothing is cleared before it is handed over.
    // A Bot that is gone takes its notes with it; what a turn already read here
    // is done with.
    const pending = queued
    queued = {}
    for (const [oldId, list] of Object.entries(pending)) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        if (item?.args?.exchangeId === undefined || taken?.has(item.args.exchangeId) === true || rt.botOf(item.args.toId) === undefined) continue
        const key = sessionFor(oldId, item.args) ?? oldId
        queued = { ...queued, [key]: [...(queued[key] ?? []), item] }
      }
    }
    persist()
    // Agents and inboxes are read before anything wakes their Sessions.
    const cut = []
    for (const [sessionId, record] of Object.entries(pendingTurns)) {
      const first = firstTurn.get(sessionId)
      // An end event caused by host disposal leaves the turn for the next start.
      if (first?.type === 'turn/end') continue
      const agent = first === undefined ? await rt.resolveAgent(sessionId, recovery.signal).catch(() => undefined) : undefined
      if (stopped) return
      if (pendingTurns[sessionId] !== record || firstTurn.get(sessionId)?.type === 'turn/end') continue
      // The live turn still owes its original reply. Keep its checkpoint until it ends.
      if (agent?.status !== 'running' || firstTurn.has(sessionId)) cut.push([sessionId, record])
    }

    for (const [sessionId, list] of Object.entries(dropped)) {
      if (stopped) return
      if (!Array.isArray(list)) continue
      await resendQueued(sessionId, list).catch(error => rt.warn('ds-bot: sending again what %s was sent failed: %s', sessionId, error))
    }
    taken = undefined
    for (const [sessionId, record] of cut) {
      if (stopped) return
      const stillPending = () => pendingTurns[sessionId] === record && firstTurn.get(sessionId)?.type !== 'turn/end'
      if (!stillPending()) continue
      await resumeTurn(sessionId, record, { stillPending }).catch(error => rt.warn('ds-bot: picking up the turn of %s failed: %s', sessionId, error))
      if (stopped) return
      if (stillPending()) delete pendingTurns[sessionId]
      persist()
    }
    scanComplete = true
    await settleFinished()
    if (!stopped) await rt.settleRoomBatches?.(recovery.signal)
  }

  async function settleFinished() {
    while (finishedTurns.length > 0 && !stopped) {
      const entry = finishedTurns[0]
      const { sessionId, record, endKind, steerCut } = entry
      const consume = () => { if (finishedTurns[0] === entry) finishedTurns.shift() }
      await reconcileEnded(sessionId, record, endKind, consume, steerCut).catch(error => rt.warn('ds-bot: settling the work of %s failed: %s', sessionId, error))
      if (stopped) return
      consume()
      persist()
    }
  }

  function runRecovery(task) {
    running = Promise.resolve().then(task).catch(error => rt.warn('ds-bot: picking up interrupted work failed: %s', error)).finally(() => {
      running = undefined
      settleWhenReady()
    })
  }

  function settleWhenReady() {
    if (scanComplete && !running && !stopped && finishedTurns.length > 0) runRecovery(settleFinished)
  }

  ctx.effect(() => {
    const pending = finishedTurns.length > 0 || Object.keys(interrupted.turns).length > 0 || Object.keys(interrupted.queued).length > 0
    const timer = setTimeout(() => runRecovery(pending ? resumeAll : async () => {
      await rt.load()
      if (!stopped) await rt.settleRoomBatches?.(recovery.signal)
    }), pending ? RESUME_DELAY_MS : 0)
    timer.unref?.()
    // What the turns stopped by this shutdown left stays as last noted.
    return async () => {
      stopped = true
      clearTimeout(timer)
      recovery.abort()
      if (running) {
        let deadline
        try {
          await Promise.race([running, new Promise(resolve => {
            deadline = setTimeout(() => {
              rt.warn('ds-bot: recovery did not settle before unload; delivery outcome may be unknown')
              resolve()
            }, RECOVERY_DRAIN_MS)
          })])
        } finally { clearTimeout(deadline) }
      }
      await writing
    }
  }, 'ds-bot: resume interrupted turns')
}
