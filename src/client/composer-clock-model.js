export function clockDuration(start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '—'
  const seconds = Math.floor(Math.max(0, end - start) / 1000)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  const tail = `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
  return hours > 0 ? `${hours}:${tail}` : tail
}

export function composerTurnClock(facts, running, hostStart) {
  let latest
  if (typeof facts?.turns?.values === 'function') {
    for (const entry of facts.turns.values()) {
      if (Number.isFinite(entry?.turn) && (latest === undefined || entry.turn > latest.turn)) latest = entry
    }
  }
  const start = Number.isFinite(latest?.start?.time) ? latest.start.time : undefined
  const end = Number.isFinite(latest?.end?.time) && latest.end.time >= (start ?? 0) ? latest.end.time : undefined
  const host = Number.isFinite(hostStart) ? hostStart : undefined
  // The Host publishes active turns independently of UI session status and chat history.
  if (host !== undefined && (latest === undefined || host > (end ?? start ?? -Infinity))) {
    return { running: true, start: host, end: undefined, turn: undefined }
  }
  if (end !== undefined) return { running: false, start, end, turn: latest.turn }
  const hostConfirmsStart = host !== undefined && host === start
  return { running: running || hostConfirmsStart, start: start ?? host, end: undefined, turn: latest?.turn }
}
