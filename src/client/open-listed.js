// DSH's main view opens only a Session that its client list already holds; any other id
// throws `sessions.retain: unknown session`. A part the Host made a moment ago, or any part
// before the first list arrives, waits for the list; a newer navigation — through here or
// elsewhere — drops the wait.
export async function applyPreparedSession(sessions, target, result) {
  if (result?.sessionId !== target || (result.summary !== undefined && result.summary?.sessionId !== target)) {
    throw Object.assign(new Error('The prepared conversation changed'), { code: 'bot/stale' })
  }
  if (result.summary === undefined) return
  // SDK ingress updates its manager before publishing the public list in a
  // microtask. Let any already accepted broadcast publish before checking the
  // public list, otherwise this older acknowledgment could overwrite it.
  await Promise.resolve()
  if (sessions.list.getSnapshot().byId?.[target] === undefined) {
    sessions.handleSessionAdded(result.summary)
  }
}

export function listedOpener({ list, workspaceList, isCurrentTeamSession, beginNavigation, restorationNavigation, open, refresh, current, isStartupHome, prepare, checkWorkspace, onError }) {
  let drop = () => {}
  let version = 0
  let pendingExplicit = false
  const show = (target, automaticVersion) => {
    if (automaticVersion !== undefined && (pendingExplicit || automaticVersion !== version)) return
    if (automaticVersion === undefined) version += 1
    drop()
    drop = () => {}
    const listed = () => list.getSnapshot().byId?.[target] !== undefined
    const alreadyListed = listed()
    const workspaces = isCurrentTeamSession?.(target) ? workspaceList : undefined
    // A late Workspace archive baseline can clear a current team chat even
    // after the Session catalog has made its row available to retain.
    const workspaceState = () => {
      if (!workspaces) return 'ready'
      const snapshot = workspaces.getSnapshot()
      if (snapshot.archivedSessionIds.includes(target)) return 'waiting'
      if (snapshot.state === 'error') return 'failed'
      return snapshot.phase === 'ready' && snapshot.state !== 'loading'
        ? 'ready' : 'waiting'
    }
    if (alreadyListed && workspaceState() === 'ready') { open(target); return }
    // The native main view changes only when a Workspace open commits. An
    // explicit pending click must yield as soon as a newer navigation starts.
    const clickNavigation = workspaces && automaticVersion === undefined ? beginNavigation?.() : undefined
    let navigation = clickNavigation
    let from = current?.()
    let checkingRestoration = false
    let active = true
    let prepared = alreadyListed || !prepare
    let off = () => {}
    let offWorkspace = () => {}
    let workspaceTimeout
    let workspaceCheck
    let archiveConfirmed = false
    const cancelWorkspaceCheck = () => {
      workspaceCheck?.abort()
      workspaceCheck = undefined
      archiveConfirmed = false
    }
    const finish = () => {
      if (!active) return
      if (pendingExplicit) version += 1
      active = false
      pendingExplicit = false
      off()
      offWorkspace()
      clearTimeout(workspaceTimeout)
      cancelWorkspaceCheck()
      navigation?.removeEventListener('abort', onNavigationAbort)
    }
    const onNavigationAbort = () => {
      if (!restorationNavigation || navigation !== clickNavigation || from !== undefined
        || list.getSnapshot().phase !== 'ready' || workspaces.getSnapshot().phase !== 'ready'
        || restorationNavigation() !== undefined) {
        finish()
        return
      }
      // DSH publishes its restoration signal synchronously after aborting the
      // previous layout signal. Wait for that signal before accepting this abort
      // as startup restoration. A later action also aborts the restoration signal.
      checkingRestoration = true
      queueMicrotask(() => {
        if (!active) return
        const restoring = restorationNavigation()
        if (restoring === undefined || restoring.aborted) { finish(); return }
        navigation = restoring
        navigation.addEventListener('abort', onNavigationAbort, { once: true })
        checkingRestoration = false
        check()
      })
    }
    const check = () => {
      if (!active || checkingRestoration) return
      const selected = current?.()
      // Native opens and clears abort the tracked signal. Startup can also
      // restore a saved Session synchronously without beginning a navigation.
      if (from === undefined && selected !== undefined
        && (isStartupHome?.(selected) || (restorationNavigation && navigation?.aborted === false))) from = selected
      if (selected !== from) { finish(); return }
      if (workspaces && !isCurrentTeamSession(target)) {
        fail(Object.assign(new Error('The conversation changed; select it again'), { code: 'bot/stale' }))
        return
      }
      const workspace = workspaceState()
      if (workspace !== 'failed') cancelWorkspaceCheck()
      if (workspace === 'failed' && !checkWorkspace) { fail(workspaceUnavailable()); return }
      if (workspace !== 'ready' && !archiveConfirmed) {
        workspaceTimeout ??= setTimeout(() => fail(Object.assign(
          new Error('The Workspace is not ready for this conversation. Select it again to retry.'),
          { code: 'bot/not-ready' },
        )), 15000)
        if (workspace === 'failed' && prepared && listed() && !workspaceCheck) {
          const controller = workspaceCheck = new AbortController()
          void recoverWorkspace(controller.signal)
        }
        return
      }
      if (workspaceTimeout !== undefined) {
        clearTimeout(workspaceTimeout)
        workspaceTimeout = undefined
      }
      if (!prepared || !listed()) return
      finish()
      open(target)
    }
    const workspaceUnavailable = () => Object.assign(new Error('Workspace information is unavailable'), { code: 'bot/not-ready' })
    // The native Workspace stream stops on a terminal error. Verify only the
    // selected Session against the Host registry before falling back to open.
    const recoverWorkspace = async signal => {
      try {
        const receipt = await checkWorkspace(target, signal)
        if (signal.aborted) return
        if (workspaceState() !== 'failed') { check(); return }
        if (receipt?.sessionId !== target) {
          fail(Object.assign(new Error('The conversation changed; select it again'), { code: 'bot/stale' }))
        } else if (receipt.archived === false) {
          archiveConfirmed = true
          check()
        } else if (receipt.archived === true) {
          fail(Object.assign(new Error('This conversation is archived'), { code: 'bot/refused' }))
        } else fail(workspaceUnavailable())
      } catch (error) {
        if (!signal.aborted) {
          if (workspaceState() === 'failed') fail(error)
          else check()
        }
      }
    }
    const fail = error => {
      if (!active) return
      // A second Host cannot restore the team. Keep its existing read-only
      // navigation working when the native catalog eventually lists the target.
      if (error?.code === 'bot/read-only') { prepared = true; check(); return }
      finish()
      onError?.(error)
    }
    off = list.subscribe(check)
    if (workspaces) offWorkspace = workspaces.subscribe(check)
    drop = finish
    pendingExplicit = automaticVersion === undefined
    if (navigation?.aborted) { finish(); return }
    navigation?.addEventListener('abort', onNavigationAbort, { once: true })
    try {
      check()
      if (!active || alreadyListed) return
      // A full cold catalog can be slow. Resolve only the selected, known team
      // Session so the SDK's normal added event can make it navigable first.
      // Superseded requests may finish restoring history, but never navigate.
      if (prepare) Promise.resolve(prepare(target)).then(() => { prepared = true; check() }, fail)
      Promise.resolve(refresh?.()).catch(error => { if (!prepare) fail(error) })
    } catch (error) { fail(error) }
  }
  show.version = () => version
  show.canLand = (expectedVersion = version) => !pendingExplicit && expectedVersion === version
  show.automatic = (target, expectedVersion = version) => show(target, expectedVersion)
  show.dispose = () => { version += 1; drop() }
  return show
}

// Keep native histories resident across navigation. Bot and group caches have
// separate ownership, three-entry limits and lifetimes; neither evicts the other.
export function retainRecentGroupHistory(options) {
  return retainRecentHistory(options, 'rooms', 'dsBotGroupHistory')
}

export function retainRecentBotHistory(options) {
  return retainRecentHistory(options, 'bots', 'dsBotHistory')
}

function retainRecentHistory({ roster, sessions, onError }, kind, source) {
  const held = new Map()
  let scheduled = false
  let stopped = false
  const sync = () => {
    if (scheduled || stopped) return
    scheduled = true
    queueMicrotask(() => {
      if (stopped) return
      try {
        const team = roster.getSnapshot()
        const currentParts = new Set((team[kind] ?? []).map(chat => chat.sessionId ?? chat.id))
        for (const [id, reference] of held) {
          if (currentParts.has(id)) continue
          held.delete(id)
          reference.release()
        }
        const main = Object.values(sessions.list.getSnapshot().byId ?? {}).find(row => (row.retainedBy?.mainView ?? 0) > 0)?.id
        if (!currentParts.has(main)) return
        const previous = held.get(main)
        const reference = previous ?? sessions.retain(main, { source })
        held.delete(main)
        held.set(main, reference)
        if (!previous) void reference.ready.catch((error) => {
          if (held.get(main) !== reference) return
          held.delete(main)
          reference.release()
          onError(error)
        })
        if (held.size > 3) {
          const oldest = held.keys().next().value
          const retired = held.get(oldest)
          held.delete(oldest)
          retired.release()
        }
      } catch (error) {
        onError(error)
      } finally {
        scheduled = false
      }
    })
  }
  const offList = sessions.list.subscribe(sync)
  const offRoster = roster.subscribe(sync)
  sync()
  return () => {
    stopped = true
    offList()
    offRoster()
    for (const reference of held.values()) reference.release()
    held.clear()
  }
}
