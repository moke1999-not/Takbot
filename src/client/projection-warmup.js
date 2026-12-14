const CONCURRENCY = 2

export function projectionWarmup({ refresh, onError }) {
  const seen = new Set()
  const pending = new Set()
  let priority
  let active = 0
  let stopped = false

  const start = (id) => {
    pending.delete(id)
    active += 1
    void Promise.resolve().then(() => refresh(id)).catch(onError).finally(() => {
      active -= 1
      drain()
    })
  }
  const drain = () => {
    if (stopped) return
    // A click gets one reserved slot instead of waiting for unrelated histories.
    // Further clicks replace the queued priority; total concurrency stays bounded.
    if (pending.has(priority) && active < CONCURRENCY + 1) start(priority)
    while (active < CONCURRENCY && pending.size > 0) start(pending.values().next().value)
  }

  return {
    add(ids) {
      if (stopped) return
      for (const id of ids) {
        if (seen.has(id)) continue
        seen.add(id)
        pending.add(id)
      }
      drain()
    },
    prioritize(id) {
      if (stopped) return
      priority = id
      if (!seen.has(id)) { seen.add(id); pending.add(id) }
      drain()
    },
    stop() { stopped = true; pending.clear(); seen.clear() },
  }
}
