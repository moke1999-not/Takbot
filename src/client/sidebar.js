import { WorkspaceLauncher } from './bot-workspace.js'
import { PageSwitch, PAGE_SWITCH_CSS } from './page-switch.js'
import { createElement as h, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { createNativeSlot } from './native-slots.js'
import { currentPart } from './text.js'
import { PlusIcon, SearchIcon, SidebarIcon, GaugeIcon, ClockIcon, GearIcon, MemoryIcon, ConnectorIcon, PlugIcon, SwitchIcon, CloudDownloadIcon, SignInIcon, SignOutIcon, SlidersIcon } from './icons.js'
import { MAIN_LOOK } from './characters.js'
import { BotMark } from './mark.js'
import { reducedMotion } from './activity-row.js'
import { SPRING_SHAPE, stepMenuFocus, useLinger, useViewport, viewBottom } from './motion.js'
import { hostText, t } from './i18n.js'
import { clientErrors } from './diagnostics.js'
import { showsDshRow } from './dsh-offer.js'
import { quietly } from './diagnostics.js'
import { frameLayout, dragColumn, RAIL_WIDTH, FALLBACK_SIDEBAR_WIDTH, userSidebarToggle } from './frame-layout.js'
import { chatRoom, dshCollapsed, dshSidebarPeeking } from './frame-watch.js'

const NativeSlot = createNativeSlot(h)

// Bot management stays reachable without a conversation roster in the sidebar.
export function BotManagementActions({ roster, actions }) {
  const writable = roster.ready && !roster.readOnly
  return h('div', { className: 'bt-bot-management', role: 'group', 'aria-label': t('Manage Bots') },
    h('button', { type: 'button', className: 'bt-floor-launcher', disabled: !writable,
      'aria-label': t('Create Bot'), title: roster.readOnly ? hostText(roster.readOnly) : t('Create Bot'),
      onClick: () => { if (writable) actions.openNewChat('create') } }, h(PlusIcon), h('span', null, t('Create Bot'))),
    h('button', { type: 'button', className: 'bt-floor-launcher', disabled: !roster.ready,
      'aria-label': t('Manage Bots'), title: t('Manage Bots'),
      onClick: () => { if (roster.ready) actions.openSettings('bots') } }, h(GearIcon), h('span', null, t('Manage Bots'))),
    h('button', { type: 'button', className: 'bt-floor-launcher', disabled: !roster.ready,
      'aria-label': t('Manage group chats'), title: t('Manage group chats'),
      onClick: () => { if (roster.ready) actions.openSettings('groups') } }, h(GearIcon), h('span', null, t('Manage group chats'))),
    actions.surfaceMode?.() === 'bot' ? h('button', { type: 'button', className: 'bt-floor-launcher', disabled: !roster.ready,
      'aria-label': t('Memory library'), title: t('Memory library'),
      onClick: () => { if (roster.ready) actions.openSettings('memory-library') } }, h(MemoryIcon), h('span', null, t('Memory library'))) : null)
}

// -------------------------------------------------------------------------
// Sidebar


// In the Bot view the left column is ours, drawn on <body> over the shell's
// collapsed sidebar: the open column or the avatar rail push the conversation
// over, the drawer floats above it. Its right edge drags the open width, and
// down to the rail.
function LeftColumn({ mode, width, onGrip, leaving, children }) {
  return createPortal(h('div', { className: 'bt-leftcol', 'data-left': mode, 'data-leaving': leaving || undefined, 'aria-hidden': leaving || undefined, style: { width: `${width}px` } },
    children,
    h('div', { className: 'bt-leftcol-grip', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': t('Resize sidebar'), title: t('Resize sidebar'), onPointerDown: onGrip })), document.body)
}

// The top-left switch hides the whole column and brings it back. Under a
// Windows title bar it takes the shell's own place in the title band; elsewhere
// it shows only while the column is hidden, since the column's own top row
// carries it otherwise.
function TitleToggle({ hidden, onToggle }) {
  if (typeof document === 'undefined') return null
  const titlebar = document.documentElement.hasAttribute('data-windows-titlebar')
  if (!titlebar && !hidden) return null
  const label = t(hidden ? 'Expand sidebar' : 'Collapse sidebar')
  return createPortal(h('button', {
    type: 'button', className: titlebar ? 'bt-title-toggle' : 'bt-round bt-title-toggle', 'aria-label': label, title: label, onClick: onToggle,
  }, h(SidebarIcon)), document.body)
}

// The Bot-API-down hint cannot send the user to Settings → Feedback: its
// diagnostics request needs the same API. What still works in this state is
// the last error this window recorded, and the engine's own startup output —
// its console, or the app's startup error box (#516).
const bootHint = () => {
  const last = clientErrors().at(-1)?.text
  return last === undefined
    ? t('The Bot team could not start. The engine’s startup output — its console, or the app’s startup error box — has the cause.')
    : t('The Bot team could not start. {error}. The engine’s startup output — its console, or the app’s startup error box — has the cause.', { error: last })
}

export function TeamSidebar(props) {
  const { wide, useRoster, useUi, useMainSelection, actions } = props
  const roster = useRoster(value => value)
  const leftDrawer = useUi(value => value.leftDrawer === true)
  const details = useUi(value => value.details ?? null)
  const view = useUi(value => value.view ?? 'details')
  const panelYield = useUi(value => value.panelYield === true)
  const bootFailed = useUi(value => value.bootFailed === true)
  const frameSnap = props.useFrame ? props.useFrame(value => value) : { viewport: typeof window === 'undefined' ? 0 : window.innerWidth, sidebarWidth: FALLBACK_SIDEBAR_WIDTH, collapsedWidth: 0 }
  const pref = props.useSidebarPref ? props.useSidebarPref(value => value) : 'open'
  const layout = frameLayout({
    viewport: frameSnap.viewport, sidebarWidth: frameSnap.sidebarWidth,
    pref, drawer: leftDrawer,
    panel: details ? { view, yielded: panelYield } : null,
  })
  // A drag of the column's edge shows where it would land, live.
  const [drag, setDrag] = useState(null)
  const mode = drag?.left ?? layout.left
  // A hidden column stays mounted for its slide out; `shown` is the mode it last had.
  const [held, leaving] = useLinger(mode === 'hidden' ? null : mode, SPRING_SHAPE.duration)
  const shown = held ?? mode
  const wideContent = shown !== 'rail'
  useLandOnMainBot(roster, useMainSelection, actions)
  useReportReady(roster.ready)

  // Our column pushes the conversation over by what it takes beyond the shell's
  // collapsed track; a drawer floats over the rail's place, so it pushes as much
  // as the rail and the chat stays put when it opens or closes.
  const openWidth = drag?.width ?? frameSnap.sidebarWidth
  const ourWidth = shown === 'rail' ? RAIL_WIDTH : openWidth
  const pushed = mode === 'open' ? openWidth : mode === 'hidden' ? 0 : RAIL_WIDTH
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return
    chatRoom.setLeft(Math.max(0, pushed - (frameSnap.collapsedWidth ?? 0)))
  }, [pushed, frameSnap.collapsedWidth])
  useEffect(() => () => { if (typeof document !== 'undefined') chatRoom.setLeft(null) }, [])

  // The edge drag: live while the pointer moves, the column's new state on release.
  // Per frame the drag writes the column's own inline style and each conversation
  // column's inline margin — the same path the panel's resize takes — so nothing
  // re-renders or restyles the chat while the pointer moves. A render only happens
  // when the drag crosses the rail's snap line, and the spring (`data-folding`)
  // rides that switch alone: it comes off when the switch settles, so a drag that
  // keeps going afterwards follows the cursor frame by frame again.
  const settleTimer = useRef(0)
  const springTimer = useRef(0)
  const startDrag = (event) => {
    if (event.button !== 0) return
    event.preventDefault()
    clearTimeout(settleTimer.current)
    clearTimeout(springTimer.current)
    const grip = event.currentTarget
    const column = grip.parentElement
    // A re-grab can land while a previous spring still stands: the new drag owns
    // the column from here, so its fold state starts clean.
    delete column.dataset.folding
    grip.setPointerCapture?.(event.pointerId)
    chatRoom.hold(true)
    const columns = chatRoom.columns()
    for (const col of columns) col.style.setProperty('transition', 'none', 'important')
    const panes = [...document.querySelectorAll('.bt-pane')]
    const offLeft = frameSnap.collapsedWidth ?? 0
    let last = null
    let liveLeft = mode
    let done = false
    const write = (at) => {
      const width = at.left === 'rail' ? RAIL_WIDTH : at.width
      column.style.width = `${width}px`
      column.style.setProperty('--bt-lc-w', `${width}px`)
      const occupied = at.left === 'open' ? width : RAIL_WIDTH
      const push = Math.max(0, occupied - offLeft)
      for (const col of columns) col.style.setProperty('margin-left', `${push}px`, 'important')
      for (const pane of panes) pane.style.left = `${occupied}px`
    }
    // A snap crossing arms the spring for the switch's glide; the timer takes it
    // back off once the switch has had its duration.
    let springUntil = 0
    const springOff = () => {
      springUntil = 0
      delete column.dataset.folding
      for (const col of columns) col.style.setProperty('transition', 'none', 'important')
    }
    const springOn = () => {
      column.dataset.folding = ''
      for (const col of columns) col.style.setProperty('transition', `margin-left ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing}`, 'important')
      springUntil = performance.now() + SPRING_SHAPE.duration
      clearTimeout(springTimer.current)
      springTimer.current = setTimeout(springOff, SPRING_SHAPE.duration)
    }
    const track = (x) => {
      last = dragColumn(x, window.innerWidth)
      if (last.left !== liveLeft) {
        liveLeft = last.left
        if (!reducedMotion()) springOn()
        setDrag(last)
      }
      write(last)
    }
    const onMove = (move) => track(move.clientX)
    // The rules and props take the landed geometry back over; while the fold's
    // spring still runs this waits it out so the landing does not snap. The
    // inline `width` stays: it is the landed geometry, and React writes its width
    // prop only when the value changes, so removing it would leave the edge at
    // its CSS fallback (57px on the rail).
    const finish = () => {
      clearTimeout(springTimer.current)
      if (column.isConnected && last !== null) chatRoom.setLeft(Math.max(0, (last.left === 'open' ? last.width : RAIL_WIDTH) - offLeft))
      for (const col of columns) { col.style.removeProperty('margin-left'); col.style.removeProperty('transition') }
      column.style.removeProperty('--bt-lc-w')
      delete column.dataset.folding
      chatRoom.hold(false)
    }
    const ends = ['pointerup', 'pointercancel', 'lostpointercapture']
    const onEnd = (end) => {
      if (done) return
      done = true
      if (end.type === 'pointerup') track(end.clientX)
      grip.removeEventListener('pointermove', onMove)
      for (const name of ends) grip.removeEventListener(name, onEnd)
      setDrag(null)
      if (last === null) { finish(); return }
      // The drag is the latest explicit gesture: it takes back a yielded panel's room.
      actions.setPanelYield?.(false)
      if (last.left === 'rail') { actions.setLeftDrawer?.(false); actions.setSidebarPref?.('rail') }
      else {
        actions.setSidebarWidth?.(last.width)
        actions.setSidebarPref?.('open')
        actions.setLeftDrawer?.(last.left === 'drawer')
      }
      if (springUntil === 0) finish()
      else settleTimer.current = setTimeout(finish, Math.max(0, springUntil - performance.now()) + 60)
    }
    grip.addEventListener('pointermove', onMove)
    for (const name of ends) grip.addEventListener(name, onEnd)
  }

  // In the Bot view the shell's own sidebar stays collapsed under our column. A
  // flip we did not ask for is the user's own switch gesture (the shell's button
  // or shortcut where it still reaches), unless the width just crossed the
  // shell's auto-collapse line, which re-applies the shell's own rule.
  const dsh = useRef(null)
  const requested = useRef(false)
  // The request mark always lapses on its own: a re-render before the shell's
  // flip must not leave it set, or the user's next switch would read as ours.
  // A lapse checks the shell again, since our flip and another one landing in
  // the same frame cancel out and no flip arrives to settle it.
  const requestLapse = useRef(0)
  const [lapsed, setLapsed] = useState(0)
  useEffect(() => () => clearTimeout(requestLapse.current), [])
  // The window's own resize event lands before the shell's next-frame measure,
  // so it dates a width change even while our frame source still holds the old one.
  const resizedAt = useRef(0)
  useEffect(() => {
    const onResize = () => { resizedAt.current = performance.now() }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const quiet = (on) => {
    // Our own collapse of the shell's sidebar lands at once: its slide would drag
    // the conversation across under our column.
    if (on) document.documentElement.setAttribute('data-bt-collapsing', '')
    else document.documentElement.removeAttribute('data-bt-collapsing')
  }
  useEffect(() => () => quiet(false), [])
  useLayoutEffect(() => {
    if (typeof document === 'undefined' || typeof actions.toggleSidebar !== 'function') return undefined
    if (dshSidebarPeeking()) return undefined
    const collapsed = dshCollapsed() ?? !wide
    const prev = dsh.current
    const viewport = window.innerWidth
    dsh.current = { collapsed, viewport }
    if (prev !== null && collapsed !== prev.collapsed) {
      if (requested.current) requested.current = false
      else if (!collapsed && userSidebarToggle({ before: prev, after: { collapsed, viewport }, sinceResize: performance.now() - resizedAt.current })) {
        toggleRef.current()
      }
    }
    if (collapsed) { requested.current = false; quiet(false); return undefined }
    if (requested.current) return undefined
    requested.current = true
    quiet(true)
    actions.toggleSidebar()
    clearTimeout(requestLapse.current)
    requestLapse.current = setTimeout(() => { requested.current = false; quiet(false); setLapsed(value => value + 1) }, 300)
    return undefined
  }, [wide, frameSnap.viewport, lapsed])

  // The drawer closes on a row pick, on Escape and on a press outside it.
  useEffect(() => {
    if (mode !== 'drawer') return undefined
    const onDown = (event) => {
      if (event.target instanceof Element && event.target.closest('.bt-leftcol')) return
      actions.setLeftDrawer?.(false)
    }
    const onKey = (event) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      actions.setLeftDrawer?.(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey, true) }
  }, [mode])

  // Typing while the sidebar has focus starts a search.
  const typeToSearch = (event) => {
    if (event.defaultPrevented || event.key.length !== 1 || event.key === ' ' || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return
    if (event.target instanceof Element && event.target.closest('input,textarea,[contenteditable]')) return
    event.preventDefault()
    actions.openPalette(event.key)
  }
  // The switch (top-left button, the shortcut) hides the whole column or brings
  // back the one it hid.
  const onToggle = () => actions.toggleLeftHidden?.()
  // The shell's sidebar shortcut is caught on its way down, before the shell's
  // own listener on window sees it: left to the shell, it would expand the shell's
  // sidebar first and our sync would pull it back, a visible flash.
  const toggleRef = useRef(onToggle)
  toggleRef.current = onToggle
  useEffect(() => {
    const onKey = (event) => {
      if (event.defaultPrevented || event.isComposing || !pressesShellShortcut(event, 'sidebar.left.toggle')) return
      if (event.target instanceof Element && event.target.closest('.xterm')) return
      if (document.querySelector('[aria-modal="true"]')) return
      event.preventDefault()
      event.stopPropagation()
      toggleRef.current()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [])
  const top = wideContent
    ? h('div', { className: 'bt-side-top' },
        h('span', { className: 'bt-brand' }, h(BrandName)),
        h(UpdateButton, { useUpdate: props.useUpdate, actions }),
        h('button', { type: 'button', className: 'bt-round', 'aria-label': t('Search'), title: t('Search'), onClick: () => actions.openPalette() }, h(SearchIcon)),
        h('button', { type: 'button', className: 'bt-round', 'aria-label': t('New…'), title: t('New…'), onClick: () => actions.openNewChat('new') }, h(PlusIcon)),
        h('button', { type: 'button', className: 'bt-round bt-side-collapse', 'aria-label': t('Collapse sidebar'), title: t('Collapse sidebar'), onClick: onToggle }, h(SidebarIcon)))
    : h('div', { className: 'bt-rail-top' },
        h(UpdateButton, { useUpdate: props.useUpdate, actions }),
        h('button', { type: 'button', className: 'bt-round bt-side-collapse', 'aria-label': t('Collapse sidebar'), title: t('Collapse sidebar'), onClick: onToggle }, h(SidebarIcon)))
  // The foot stands in for the shell's hidden footer: the account avatar, and on
  // the rail the new-chat button above it.
  const nativeFoot = h(NativeSlot, { name: 'ds-bot.sidebar.footer.action', renderSlot: props.renderSlot, wide: wideContent, mode: shown })
  const foot = wideContent
    ? h('div', { className: 'bt-leftcol-foot' }, h(AccountLauncher, { seat: false, actions }), h(PluginsButton, { actions }), nativeFoot)
    : h('div', { className: 'bt-leftcol-foot bt-leftcol-foot-rail' },
        h('button', { type: 'button', className: 'bt-round', 'aria-label': t('New…'), title: t('New…'), onClick: () => actions.openNewChat('new') }, h(PlusIcon)),
        h(AccountLauncher, { seat: false, actions }),
        h(PluginsButton, { actions }), nativeFoot)
  const content = h('div', { className: wideContent ? 'bt-side' : 'bt-side bt-rail', onKeyDown: typeToSearch },
    top,
    h('div', { className: 'bt-page-switch-seat' }, h(PageSwitch, { wide: wideContent, useSurface: props.useSurface, actions })),
    h(WorkspaceLauncher, { actions }),
    h(BotManagementActions, { roster, actions }),
    wideContent && roster.readOnly ? h('div', { className: 'bt-hint bt-read-only', role: 'status' }, hostText(roster.readOnly)) : null,
    !roster.ready ? h('div', { className: 'bt-hint', role: 'status' }, bootFailed ? bootHint() : t('Loading…')) : null,
    foot)
  return h(Fragment, null,
    h(TitleToggle, { hidden: mode === 'hidden', onToggle }),
    shown === 'hidden' ? null : h(LeftColumn, { mode: shown, width: ourWidth, onGrip: startDrag, leaving }, content))
}

// The update button at the sidebar's top right: a cloud while a newer Tak Bot —
// or a newer verified DSH — is available, then the install's progress and
// result. Its card has one row each for the bot and DSH, with their versions,
// the release notes link, and each row's own button.
function UpdateButton({ useUpdate, actions }) {
  const update = useUpdate(value => value)
  const [open, setOpen] = useState(false)
  const [shown, leaving] = useLinger(open, 120)
  const [box, setBox] = useState(null)
  const [error, setError] = useState('')
  const [dshError, setDshError] = useState('')
  const button = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => {
      if (event.target instanceof Element && (event.target.closest('.bt-update-pop') || button.current?.contains(event.target))) return
      setOpen(false)
    }
    const onKey = (event) => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); button.current?.focus() } }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey, true) }
  }, [open])
  const phase = update?.phase ?? 'idle'
  const dsh = update?.dsh
  const dshPhase = dsh?.phase ?? 'idle'
  const dshRow = showsDshRow(dsh, update?.app)
  // Hooks first: an update that turns visible after the sidebar mounted would
  // otherwise add hooks on a later render and crash the slot.
  const tick = useViewport()
  useLayoutEffect(() => {
    if (!open) return
    const rect = button.current?.getBoundingClientRect()
    if (rect) setBox({ left: Math.max(8, Math.min(rect.left, window.innerWidth - 288)), top: rect.bottom + 6 })
  }, [open, tick])
  if (!update?.available && !dshRow && phase === 'idle' && dshPhase === 'idle') return null
  const cloudPhase = phase === 'installing' || dshPhase === 'installing' ? 'installing' : phase !== 'idle' ? phase : dshPhase
  const toggle = () => setOpen(value => !value)
  const start = () => {
    setError('')
    void actions.installUpdate().catch(failure => setError(hostText(failure?.message ?? String(failure))))
  }
  const startDsh = () => {
    setDshError('')
    void actions.installDshUpdate().catch(failure => setDshError(hostText(failure?.message ?? String(failure))))
  }
  const label = phase === 'installing' ? t('Updating Tak Bot Code…')
    : dshPhase === 'installing' ? t('Updating DSH…')
      : phase === 'installed' ? t('Tak Bot Code {version} is installed. Restart DSH to use it.', { version: update.installed ?? update.latest })
        : phase === 'updated' ? t('Tak Bot Code {version} is installed.', { version: update.installed ?? update.latest })
        : dshPhase === 'installed' ? t('Restart DSH to start using DSH {version}.', { version: dsh.installed ?? dsh.verified })
          : update?.available ? t('Tak Bot Code {version} is available', { version: update.latest })
            : t('DSH {version} is available', { version: dsh?.verified })
  const message = error || (phase === 'failed' ? update.error : '')
  const dshMessage = dshError || (dshPhase === 'failed' ? dsh?.error : '')
  const dshText = dshPhase === 'installed'
    ? t('Restart DSH to start using DSH {version}.', { version: dsh.installed ?? dsh.verified })
    : dsh?.available === false && dsh?.blockedBy
      ? t('Update Tak Bot Code {version} first.', { version: dsh.blockedBy })
      : t('You have {version}.', { version: dsh?.current })
  return h(Fragment, null,
    h('button', {
      ref: button, type: 'button', className: 'bt-round bt-update', 'data-phase': cloudPhase, 'aria-label': label, title: label,
      'aria-haspopup': 'dialog', 'aria-expanded': open, onClick: toggle,
    }, h(CloudDownloadIcon, { done: phase === 'installed' || phase === 'updated' }), phase === 'failed' || dshPhase === 'failed' ? h('span', { className: 'bt-update-dot', 'aria-hidden': true }) : null),
    shown && box ? createPortal(h('div', { className: 'bt-update-pop', role: 'dialog', 'aria-label': update?.available || phase !== 'idle' ? t('Tak Bot Code update') : t('DSH update'), style: box, 'data-leaving': leaving || undefined },
      update?.available || phase !== 'idle' ? h(Fragment, null,
        h('div', { className: 'bt-update-title' }, phase === 'installed' || phase === 'updated' ? t('Update installed') : t('Tak Bot Code {version}', { version: update.latest })),
        h('div', { className: 'bt-update-text' }, phase === 'installed'
          ? t('Restart DSH to start using Tak Bot Code {version}.', { version: update.installed ?? update.latest })
          : phase === 'updated' ? t('Tak Bot Code {version} is installed.', { version: update.installed ?? update.latest })
            : t('You have {version}.', { version: update.current })),
        message ? h('div', { className: 'bt-update-error', role: 'alert' }, t('The update did not finish: {reason}', { reason: message })) : null,
        h('div', { className: 'bt-update-actions' },
          update.notesUrl ? h('a', { className: 'bt-update-notes', href: update.notesUrl, target: '_blank', rel: 'noopener noreferrer' }, t("What's new")) : null,
          phase === 'installed' || phase === 'updated' ? null : h('button', {
            type: 'button', className: 'bt-update-go', disabled: phase === 'installing', onClick: start,
          }, phase === 'installing' ? t('Updating…') : phase === 'failed' ? t('Try again') : t('Update')))) : null,
      dshRow ? h('div', { className: 'bt-update-dsh' },
        h('div', { className: 'bt-update-title' }, t('DSH {version}', { version: dsh.verified })),
        h('div', { className: 'bt-update-text' }, dshText),
        dshMessage ? h('div', { className: 'bt-update-error', role: 'alert' }, t('The update did not finish: {reason}', { reason: dshMessage })) : null,
        h('div', { className: 'bt-update-actions' },
          dsh.kind === 'app' ? (dsh.available
            ? h('button', { type: 'button', className: 'bt-update-go', onClick: () => void actions.openAppUpdates(dsh.verified).catch(() => {}) }, t('Open updates'))
            : null)
            : !dsh.available && dshPhase === 'idle' ? null
              : dshPhase === 'installed' ? null
                : h('button', {
                  type: 'button', className: 'bt-update-go', disabled: dshPhase === 'installing', onClick: startDsh,
                }, dshPhase === 'installing' ? t('Updating…') : dshPhase === 'failed' ? t('Try again') : t('Update')))) : null), document.body) : null)
}

// Account seat of the Settings trigger: the visible label stays for assistive tech only.
export function YouAvatar() {
  return h('span', { className: 'bt-you-wrap' },
    h('span', { className: 'bt-you', 'aria-hidden': true }, h(GearIcon)),
    h('span', { style: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' } }, t('Settings')))
}

let shellShortcuts = null

export function holdShellShortcuts(shortcuts) {
  shellShortcuts = shortcuts
  return () => { if (shellShortcuts === shortcuts) shellShortcuts = null }
}

// Whether a key press is the shell's current binding for one of its shortcuts.
function pressesShellShortcut(event, id) {
  const binding = shellShortcuts?.catalog.getSnapshot().find(row => row.id === id)?.binding
  if (!binding) return false
  const held = new Set(binding.modifiers)
  return event.code === binding.code && event.ctrlKey === held.has('control') && event.altKey === held.has('alt')
    && event.shiftKey === held.has('shift') && event.metaKey === held.has('meta')
}

const NO_SUBSCRIBE = () => () => {}
const NO_SNAPSHOT = () => null

// The footer avatar opens an account menu above itself, with Bot settings as one
// entry. Shell panels hidden from the Bot sidebar (plugins, automation) live here too.
// `seat` is the shell's settings.launcher seat: at priority -10 the whale wins it
// over a shell account plugin's own launcher (the Desktop's "··· More"), which comes
// back in Agent mode; FooterAccount stands in while no seat exists at all.
export function AccountLauncher({ seat = true, settingsOpen, actions }) {
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => {
    if (!seat) return undefined
    actions.seatAccount(true)
    return () => actions.seatAccount(false)
  }, [seat])
  const [box, setBox] = useState(null)
  const button = useRef(null)
  const menuRef = useRef(null)
  useEffect(() => { if (settingsOpen) setOpen(false) }, [settingsOpen])
  useEffect(() => {
    if (!open) return undefined
    const onDown = (event) => {
      if (event.target instanceof Element && (event.target.closest('.bt-account-menu') || button.current?.contains(event.target))) return
      setOpen(false)
    }
    const onKey = (event) => {
      if (stepMenuFocus(menuRef.current, event, button.current)) return
      if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); button.current?.focus() }
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('mousedown', onDown); window.removeEventListener('keydown', onKey, true) }
  }, [open])
  // The shell's account plugin lends its sign-out operation; the item shows only
  // when the plugin's entry is there and its account snapshot says signed in. The
  // entry can arrive after this mounts, so its operations follow the entry.
  const signIn = actions.signInEntry?.() ?? null
  const ops = useMemo(() => signIn?.inject?.() ?? {}, [signIn])
  const accountSource = ops.hooks?.account
  const account = useSyncExternalStore(accountSource?.subscribe ?? NO_SUBSCRIBE, accountSource ? () => accountSource.getSnapshot() : NO_SNAPSHOT)
  const signedIn = signIn !== null && typeof ops.signOut === 'function' && account?.view?.status === 'credential-stored'
  const signedOut = signIn !== null && typeof actions.signIn === 'function' && account?.view?.status === 'signed-out'
  const accountT = actions.accountT?.() ?? (key => key)
  const [confirm, setConfirm] = useState(null)
  const [busy, setBusy] = useState(false)
  const [signOutError, setSignOutError] = useState('')
  const askSignOut = async () => {
    setSignOutError('')
    let state = 'none'
    try {
      if (await ops.hasRunningAccountTasks?.()) state = 'running'
    } catch { state = 'unknown' }
    setConfirm(state)
  }
  const cancelSignOut = () => { setConfirm(null); setSignOutError('') }
  const runSignOut = async () => {
    setBusy(true)
    setSignOutError('')
    try {
      await ops.signOut()
      setConfirm(null)
      setOpen(false)
    } catch (error) {
      setSignOutError(String(error?.message ?? error))
    } finally {
      setBusy(false)
    }
  }
  const tick = useViewport()
  const anchor = () => {
    const rect = button.current?.getBoundingClientRect()
    if (rect) setBox({ left: rect.left, bottom: viewBottom() - rect.top + 5 })
  }
  useLayoutEffect(() => { if (open) anchor() }, [open, tick])
  const toggle = () => { if (!open) anchor(); setOpen(value => !value) }
  // Closing the menu drops a half-finished sign-out confirm with it.
  useEffect(() => {
    if (open) return
    setConfirm(null)
    setSignOutError('')
    setBusy(false)
  }, [open])
  const openModels = actions.openModels
  const groups = [
    [
      [t('Usage'), GaugeIcon, () => actions.openSettings('usage')],
      openModels ? [t('Models and API keys'), SlidersIcon, () => openModels()] : null,
      [t('Connectors'), ConnectorIcon, () => actions.openConnectors()],
      [t('Automation tasks'), ClockIcon, () => actions.selectPanel('schedules')],
      [t('Settings'), GearIcon, () => actions.openSettings('general')],
    ].filter(Boolean),
    typeof actions.setSurface === 'function' ? [[t('Classic Agent mode'), SwitchIcon, () => actions.setSurface('agent')]] : null,
  ].filter(Boolean)
  if (signedIn) groups.push([[accountT('signOut'), SignOutIcon, askSignOut, undefined, true]])
  else if (signedOut) groups.push([[t('Sign in to DeepSeek'), SignInIcon, () => actions.signIn()]])
  return h(Fragment, null,
    h('button', { ref: button, type: 'button', className: 'bt-account', 'aria-label': t('Account'), 'aria-haspopup': 'menu', 'aria-expanded': open, onClick: toggle },
      h('span', { className: 'bt-you', 'aria-hidden': true }, h(GearIcon))),
    open && box ? createPortal(h('div', { ref: menuRef, className: 'bt-menu bt-menu-up bt-account-menu', role: 'menu', 'aria-label': t('Account'), style: box },
      confirm !== null ? h('div', { className: 'bt-confirm', role: 'alertdialog', 'aria-label': accountT('signOut') },
        h('p', { className: 'bt-confirm-text' }, accountT(confirm === 'running' ? 'signOutRunningDescription' : confirm === 'unknown' ? 'signOutUnknownDescription' : 'signOutDescription')),
        signOutError !== '' ? h('p', { className: 'bt-confirm-error', role: 'alert' }, signOutError) : null,
        h('div', { className: 'bt-confirm-row' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: cancelSignOut }, t('Cancel')),
          h('button', { type: 'button', className: 'bt-confirm-go', disabled: busy, onClick: () => { void runSignOut() } }, accountT('signOut'))))
        : groups.map((group, index) => h(Fragment, { key: index },
          index > 0 ? h('div', { className: 'bt-menu-sep', role: 'separator' }) : null,
          group.map(([label, Icon, run, hint, stay]) => h('button', {
            key: label, type: 'button', role: 'menuitem',
            onClick: () => { if (stay !== true) setOpen(false); void Promise.resolve(run()).catch(error => actions.reportError(error, 'menu')) },
          }, h(Icon), h('span', { className: 'bt-menu-label' }, label), hint ? h('span', { className: 'bt-menu-hint' }, hint) : null))))), document.body) : null)
}

// Report the first ready state without a deleted Chief-card animation target.
let readyReported = false
function useReportReady(drawn) {
  useEffect(() => {
    if (!drawn || readyReported) return
    readyReported = true
    void Promise.resolve().then(() => {
      const app = globalThis.dsBotApp
      if (typeof app?.ready !== 'function') return undefined
      return app.ready()
    }).catch(quietly('app ready'))
  }, [drawn])
}


// An empty Bot home opens the workspace, not an implicit Main Bot chat.
// An explicitly selected native draft keeps its editor before its first message.
// When a Bot's chat moves on to a fresh part, the shell clears the view of the part
// it archived; the chat then goes on in the Bot's current part instead.
function useLandOnMainBot(roster, useMainSelection, actions) {
  const id = useMainSelection(selection => selection.sessionId)
  const lastBot = useRef(null)
  useEffect(() => {
    if (!roster.ready || !roster.mainBotId) return undefined
    const bot = id === undefined ? undefined : roster.byId[id]
    if (bot !== undefined) {
      lastBot.current = { botId: bot.id, sessionId: id }
      if (currentPart(bot) !== id) actions.landOn(bot.id)
      return undefined
    }
    // The group's own Session moves on like a Bot's chat does: the part it archived
    // is cleared, and the view goes on in the fresh one.
    const room = id === undefined ? undefined : roster.roomsById[id]
    if (room !== undefined) {
      lastBot.current = null
      if ((room.sessionId ?? room.id) !== id) actions.landOn(room.id)
      return undefined
    }
    if (id !== undefined) {
      lastBot.current = null
      return undefined
    }
    const last = lastBot.current
    const timer = setTimeout(() => last ? actions.landOn(roster.mainBotId, last) : actions.openBotWorkspace(), last ? 0 : 400)
    return () => clearTimeout(timer)
  }, [id, roster])
}

// The Plugins icon beside the foot's account gear: it opens the shell's plugin
// manager panel. Wherever that panel's navigation face is absent — such as a
// profile the peer may not list bundles in — nothing renders.
export function PluginsButton({ actions }) {
  if (!actions.hasPlugins?.()) return null
  return h('button', { type: 'button', className: 'bt-account', 'aria-label': t('Plugins'), title: t('Plugins'), onClick: () => actions.openPlugins() },
    h('span', { className: 'bt-you', 'aria-hidden': true }, h(PlugIcon)))
}

export function FooterAccount(props) {
  const seated = props.useUi(value => value.accountSeated === true)
  if (seated) return null
  return h('span', { className: 'bt-foot-account' }, h(AccountLauncher, { ...props, seat: false }))
}

export function AgentModeSwitch({ children, wide, useSurface, useRoster, actions }) {
  const mode = useSurface(value => value.mode)
  const ready = useRoster(value => value.ready)
  useReportReady(mode === 'agent' && ready)
  if (mode !== 'agent') return children
  // The shell's HOC owns this row: keep its button and our switch in normal flow.
  return h('div', { className: 'bt-agent-session-actions', 'data-wide': String(wide) },
    children,
    h('div', { className: 'bt-page-switch-seat' }, h(PageSwitch, { wide, useSurface, actions })))
}

export const RETURN_CSS = PAGE_SWITCH_CSS

export function BrandMark({ size = 24 }) {
  return h('span', { className: 'bt-brand-whale' }, h(BotMark, { look: MAIN_LOOK, size }))
}
export function BrandName() {
  return h('span', { style: { fontWeight: 600, fontSize: 14 } }, 'Tak Bot Code')
}

// With the whale holding the settings seat, the Bot row is just the account menu;
// FooterAccount only shows when the seat went to no one. The shell's footer classes
// are CSS-module names, so they match on their stems.
export const SIDEBAR_CSS = `
.bt-bot-management .bt-floor-launcher{min-height:44px}.bt-bot-management .bt-floor-launcher:disabled{opacity:.55;cursor:not-allowed}
.bt-confirm{width:260px;max-width:72vw;padding:10px 12px 12px;display:flex;flex-direction:column;gap:10px}
.bt-confirm-text{margin:0;font-size:13px;line-height:19px;color:var(--bt-ink-2)}
.bt-confirm-error{margin:0;font-size:12px;line-height:17px;color:var(--bt-danger);overflow-wrap:anywhere}
.bt-confirm-row{display:flex;justify-content:flex-end;gap:8px}
.bt-menu .bt-confirm button{width:auto;min-height:0}
.bt-confirm-go{height:28px;padding:0 14px;border:0;border-radius:999px;background:var(--bt-accent);color:var(--bt-accent-ink);font:inherit;font-size:13px;font-weight:500;cursor:pointer;transition:opacity .12s ease}
.bt-confirm-go:hover:not(:disabled){opacity:.9}
.bt-confirm-go:disabled{opacity:.6;cursor:default}
.bt-side-top .bt-brand{cursor:default;padding-left:6px}
.bt-side-top .bt-brand:hover{background:none}
.bt-brand .bt-mark{flex:none}
.bt-side .bt-read-only{margin:4px 8px 6px;padding:8px 10px;border-radius:10px;background:var(--bt-hover);font-size:12px;line-height:1.45;text-align:left}
[class*="_footArea"]:has(.bt-foot-account){grid-template-columns:auto minmax(0,1fr) auto;column-gap:6px}
[class*="_footArea"]>[class*="_footerActions"]>div>.bt-foot-account{grid-column:1;order:1;display:inline-flex}
[class*="_footArea"]:has(.bt-foot-account)>[class*="_settingsArea"]{grid-column:3}
[class*="_footArea"]:has(.bt-foot-account)>[class*="_settingsArea"] button[class*="_trigger"] [class*="_label"]{display:none!important}

/* The update cloud springs in when a newer Tak Bot Code shows up; its arrow drops in a
   loop while the install runs. */
.bt-round.bt-update{position:relative;color:var(--bt-accent,#4D6BFE);animation:bt-update-in ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing}}
.bt-round.bt-update svg{width:17px;height:17px}
.bt-round.bt-update[data-phase=installed]{color:var(--bt-ink-2)}
@keyframes bt-update-in{from{opacity:0;transform:scale(.6);filter:blur(4px)}}
.bt-update[data-phase=installing] .bt-cloud-arrow{animation:bt-cloud-drop 1.1s cubic-bezier(.45,0,.55,1) infinite}
@keyframes bt-cloud-drop{0%{transform:translateY(-3px);opacity:0}35%{opacity:1}70%{transform:translateY(1px);opacity:1}100%{transform:translateY(2px);opacity:0}}
.bt-update-dot{position:absolute;top:6px;right:6px;width:7px;height:7px;border-radius:50%;background:#E5484D;box-shadow:0 0 0 1.5px var(--bt-sidebar)}
.bt-update-pop{position:fixed;z-index:60;width:280px;padding:14px 14px 12px;border-radius:16px;background:var(--bt-glass-bg);-webkit-backdrop-filter:blur(24px) saturate(180%);backdrop-filter:blur(24px) saturate(180%);border:.5px solid var(--bt-glass-rim);box-shadow:var(--bt-glass-shadow);color:var(--bt-ink);box-sizing:border-box;transform-origin:top left;font-family:var(--bt-font);animation:bt-update-pop ${SPRING_SHAPE.duration}ms ${SPRING_SHAPE.easing}}
.bt-update-pop[data-leaving]{animation:bt-pop-out .12s cubic-bezier(.4,0,1,1) forwards;pointer-events:none}
@keyframes bt-update-pop{from{opacity:0;transform:scale(.96);filter:blur(4px)}}
.bt-update-title{font-size:14px;line-height:20px;font-weight:600}
.bt-update-text{margin-top:2px;font-size:12px;line-height:18px;color:var(--bt-ink-2)}
.bt-update-error{margin-top:8px;font-size:12px;line-height:17px;color:var(--bt-danger);overflow-wrap:anywhere;max-height:90px;overflow:auto}
.bt-update-actions{display:flex;align-items:center;justify-content:flex-end;gap:10px;margin-top:12px}
.bt-update-notes{margin-right:auto;font-size:12px;color:var(--bt-ink-2);text-decoration:none}
.bt-update-notes:hover{color:var(--bt-ink);text-decoration:underline}
.bt-update-go{height:30px;padding:0 14px;border:0;border-radius:999px;background:var(--bt-accent,#4D6BFE);color:var(--bt-accent-ink,#fff);font:inherit;font-size:13px;font-weight:500;cursor:pointer;transition:opacity .12s ease,transform .12s ease}
.bt-update-go:hover:not(:disabled){opacity:.9}
.bt-update-go:active:not(:disabled){transform:scale(.96)}
.bt-update-go:disabled{opacity:.6;cursor:default}
.bt-update-dsh:not(:first-child){margin-top:12px;padding-top:12px;border-top:.5px solid var(--bt-line-2)}
@media (prefers-reduced-motion:reduce){.bt-round.bt-update,.bt-update-pop,.bt-update .bt-cloud-arrow{animation:none}}

.bt-menu-sub-head{padding:4px 8px 2px;font-size:11px;line-height:16px;font-weight:600;color:var(--bt-ink-3);user-select:none}
.bt-menu-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;text-align:left}
.bt-menu-hint{margin-left:auto;font-size:11px;line-height:16px;color:var(--bt-ink-3);flex:none}
.bt-menu-check{margin-left:auto;color:var(--bt-accent);display:inline-flex;flex:none}
.bt-menu-colors{display:flex;align-items:center;gap:6px;padding:4px 8px 6px}
.bt-menu-color-dot{width:16px;height:16px;border-radius:50%;corner-shape:round;border:0;padding:0;cursor:pointer;box-shadow:inset 0 0 0 1px var(--bt-line-2)}
.bt-menu-color-dot[aria-pressed=true]{outline:2px solid var(--bt-ink);outline-offset:1.5px}
.bt-menu-color-dot:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-sec-add-menu{max-width:260px}
.bt-sec-add-list{display:flex;flex-direction:column;gap:2px;max-height:240px;overflow-y:auto}
`
