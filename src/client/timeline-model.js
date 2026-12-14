// Events are ordered by the ledger sequence, including several changes in the same second.
const stages = {
  card_claimed: 'dispatching', receipt_bound: 'running', dispatch_unknown: 'unknown', dispatch_recovered: 'unknown',
  unknown_resolved: 'failed', card_failed: 'failed', result_accepted: 'done', card_retried: 'returned',
  board_cancel_requested: 'stopping', card_cancelled: 'cancelled', board_cancelled: 'cancelled',
  board_interruption_returned: 'returned', plan_cancelled: 'cancelled',
}
const settled = new Set(['done', 'failed', 'cancelled', 'returned', 'submitted'])

export function currentTimeline(plan) {
  const cards = new Map(plan.cards.map(card => [card.id, { ...card }]))
  // Recover the original assignee before applying any transfers in event order.
  for (let i = plan.events.length - 1; i >= 0; i--) {
    const event = plan.events[i]
    if (event.type === 'board_reassigned' && cards.has(event.card)) cards.get(event.card).member = event.from
  }
  const runs = []
  function update(run, event, state) {
    if (!run || !state) return
    if (run.state === 'failed' && state === 'returned') return
    run.state = state
    if (event.note) run.note = event.note
    if (settled.has(state)) run.end ??= event.at
  }
  for (const event of plan.events) {
    if (event.type === 'plan_cancelled') {
      for (const run of runs) if (run.end == null) update(run, event, 'cancelled')
      continue
    }
    const card = cards.get(event.card)
    if (!card) continue
    if (event.type === 'board_reassigned') { card.member = event.to; continue }
    if (event.type === 'dispatch_released' || event.type === 'scheduled_delivery_reclaimed') {
      if (card.run) card.run.unsent = true
      card.run = null
      continue
    }
    if (event.type === 'card_claimed') {
      card.run = { key: event.seq, card: card.id, member: card.member, goal: card.goal,
        attempt: event.attempt, start: event.at }
      runs.push(card.run)
    }
    const stage = event.type === 'result_observed' ? (event.status === 'settled' ? 'submitted' : event.status) : stages[event.type]
    update(card.run, event, stage)
  }
  const branches = runs.filter(run => !run.unsent && run.member !== plan.admin && run.member !== plan.principal)
  return { branches, time: plan.end ?? plan.now }
}

// Space the junctions by event order. Very short jobs still have room for a readable label.
export function layoutTimeline(branches, width) {
  const lanes = []
  const points = []
  const spans = branches.map(run => {
    let lane = lanes.findIndex(end => end != null && end < run.start)
    if (lane < 0) lane = lanes.length
    lanes[lane] = run.end
    const span = { run, lane }
    points.push({ span, at: run.start })
    if (run.end != null) points.push({ span, at: run.end, join: true })
    return span
  })
  // Stack labels down each side. Extra simultaneous runs continue in separate tracks
  // between the cards and the main line, even when the viewport is narrow.
  const stacked = lanes.length > 2
  const base = width / 2
  const origin = 42
  const compact = width < 560
  const size = compact ? 166 : 148
  const step = 36
  const trackCount = Math.ceil(lanes.length / 2)
  const gutter = stacked ? Math.min(base * .29, 22 + trackCount * 14) : 16
  const cardWidth = Math.min(compact ? 170 : 226, base - gutter - 12)
  const offset = Math.min(cardWidth / 2 + gutter + 42, (base + gutter - 6) / 2)
  let pos = origin
  const free = [0, 0]
  for (const { span, join } of points.sort((a, b) => a.at - b.at)) {
    pos += step
    const side = span.lane % 2
    if (join) {
      span.end = pos = Math.max(pos, span.start + size)
    } else {
      span.start = pos = Math.max(pos, free[side])
      free[side] = pos + size
      const sign = side ? 1 : -1
      span.offset = sign * offset
      span.track = stacked ? sign * (16 + Math.floor(span.lane / 2) * (gutter - 20) / (trackCount - 1)) : span.offset
    }
  }
  const last = Math.max(pos + step, ...free, 342) + (stacked ? step : 0)
  for (const span of spans) {
    span.end ??= last
    span.label = stacked ? span.start + size / 2 : (span.start + span.end) / 2
  }
  return { spans, origin, base, last, width, height: last + 44, cardWidth, compact, size }
}
