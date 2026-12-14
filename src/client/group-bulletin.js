import { createElement as h, useEffect, useRef, useState } from 'react'
import { call } from './api.js'
import { t } from './i18n.js'
import { ChevronDownIcon } from './icons.js'
import { INKS, isHex, luminance } from './inks.js'
import { TaskBulletin } from './taskflow-dashboard.js'
import { TimelineButton } from './task-timeline.js'
import { bulletinItems, bulletinProject, PLANNER_FOLD_THRESHOLD, bulletinSettled } from './bulletin-model.js'

import { BULLETIN_SIZE_LIMITS, DEFAULT_BULLETIN_SIZE, normalizeBulletinSize, readBulletinSize, saveBulletinSize, readBulletinCollapsed, saveBulletinCollapsed, readBulletinBackground, saveBulletinBackground } from './bulletin-size.js'
// One serialized, abortable read loop belongs to the mounted group Chat view.
export function watchGroupBulletin(roomId, publish, {
  request = call, schedule = setTimeout, unschedule = clearTimeout, interval = 2000, planId = null,
} = {}) {
  let alive = true
  let timer
  const controller = new AbortController()
  const load = async () => {
    try {
      const data = await request('taskflow-state', { room: roomId, ...(planId ? { planId } : {}), currentOnly: true, bulletin: true }, controller.signal)
      if (!alive) return
      const plan = data?.plan
      if ((data?.room?.id && data.room.id !== roomId) || (plan?.room && plan.room !== roomId)
        || (planId && plan?.plan_id !== planId)) {
        publish({ roomId, planId, plan: null, plans: [], error: '' })
      } else {
        const plans = planId ? (plan?.bulletin?.enabled ? [plan] : [])
          : data?.bulletinPlans?.filter(item => item.room === roomId && item.bulletin?.enabled)
        publish({ roomId, planId, plan: plan?.bulletin?.enabled ? plan : null, plans, error: '' })
        const entries = plan?.bulletin?.entries ?? []
        if (planId && (!plan?.bulletin?.enabled || entries.length > 0 && entries.every(bulletinSettled)
          || entries.length === 0 && ['completed', 'cancelled'].includes(plan.status))) {
          alive = false
          unschedule(timer)
          controller.abort()
        }
      }
    } catch (error) {
      if (alive && error?.name !== 'AbortError') publish({ roomId, planId, plan: null, plans: [], error: error?.message ?? String(error) })
    } finally {
      if (alive) timer = schedule(load, interval)
    }
  }
  void load()
  return () => { alive = false; unschedule(timer); controller.abort() }
}


function bulletinAvailableWidth(board, win) {
  for (let parent = board.parentElement; parent; parent = parent.parentElement) {
    const style = win.getComputedStyle(parent)
    if (style.display === 'contents' || parent.clientWidth === 0) continue
    const width = parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    if (width > 0) return width
  }
  return 0
}

function BulletinResizeHandle({ size, onSizeChange, axis = 'both' }) {
  const drag = useRef(null)
  useEffect(() => () => drag.current?.(), [])

  function start(event) {
    if (event.button !== 0 || drag.current) return
    const handle = event.currentTarget
    const board = handle.closest('.bt-group-bulletin')
    const win = handle.ownerDocument.defaultView
    const bounds = board.getBoundingClientRect()
    const available = bulletinAvailableWidth(board, win)
    const adjustWidth = axis !== 'height' && available > 0
    const adjustHeight = axis !== 'width'
    if (!adjustWidth && !adjustHeight) return
    const { pointerId, clientX: x, clientY: y } = event
    let last = size
    const session = new win.AbortController()
    const options = { capture: true, signal: session.signal }
    const stop = () => {
      session.abort()
      drag.current = null
    }
    const move = current => {
      if (current.pointerId !== pointerId) return
      const dx = current.clientX - x
      const dy = y - current.clientY
      // The board is centered horizontally and sits above the composer.
      const next = normalizeBulletinSize({
        width: adjustWidth && dx !== 0 ? (bounds.width + 2 * dx) * 100 / available : size.width,
        height: adjustHeight && dy !== 0 ? bounds.height + dy : size.height,
      })
      if (next.width === last.width && next.height === last.height) return
      last = next
      onSizeChange(next)
    }
    const finish = current => {
      if (current.pointerId !== pointerId) return
      if (current.type === 'pointerup') move(current)
      stop()
    }
    drag.current = stop
    win.addEventListener('pointermove', move, options)
    win.addEventListener('pointerup', finish, options)
    win.addEventListener('pointercancel', finish, options)
    win.addEventListener('blur', stop, { signal: session.signal })
    event.preventDefault()
    event.stopPropagation()
    try { handle.setPointerCapture?.(pointerId) } catch { /* window listeners still track the drag */ }
  }

  const label = axis === 'both' ? 'Drag to resize the bulletin' : axis === 'width' ? 'Drag to resize bulletin width' : 'Drag to resize bulletin height'
  return h('span', { className: 'bt-bulletin-resize-handle', 'data-resize': axis, title: t(label), 'aria-hidden': true,
    onPointerDown: start }, axis === 'both' ? t('Drag to resize') : null)
}

function BulletinBackgroundControl({ color, onChange }) {
  const [draft, setDraft] = useState(null)
  const value = draft ?? color ?? ''
  return h('div', { className: 'bt-bulletin-background-controls' },
    h('label', null, t('Background color'),
      h('input', { type: 'color', value: color ?? INKS.deepseek[0], onChange: event => {
        setDraft(null)
        onChange(event.target.value)
      } })),
    h('input', { type: 'text', 'aria-label': t('Background color code'), placeholder: '#RRGGBB', value,
      spellCheck: false, autoComplete: 'off', maxLength: 7, 'aria-invalid': Boolean(value && !isHex(value)),
      onChange: event => {
        const next = event.target.value.trim()
        setDraft(next)
        if (isHex(next)) onChange(next)
      },
      onBlur: () => setDraft(null),
      onKeyDown: event => {
        if (event.key !== 'Enter') return
        event.preventDefault()
        event.stopPropagation()
        event.currentTarget.blur()
      } }),
    h('button', { type: 'button', className: 'bt-bulletin-size-button', disabled: !color && !draft, onClick: () => {
      setDraft(null)
      onChange(null)
    } }, t('Follow theme')))
}

export function GroupBulletinView({ roomId, room, snapshot, size, background, settingsOpen = false, collapsed = false, keepCompleted = false,
  onToggleSize = () => {}, onSizeChange = () => {}, onToggleCollapse = () => {}, onBackgroundChange = () => {},
}) {
  if (!roomId || snapshot?.roomId !== roomId) return null
  const plans = (snapshot.plans ?? (snapshot.plan ? [snapshot.plan] : [])).map(plan => ({ plan,
    project: plan.bulletin?.project ?? bulletinProject(plan, room) }))
    .filter(({ plan, project }) => !bulletinItems(plan, project, false, keepCompleted).hidden)
  if (!plans.length && !snapshot.error) return null
  const totals = plans.map(({ plan, project }) => bulletinItems(plan, project, false, keepCompleted))
  const foldPlanner = totals.reduce((count, items) => count + items.planner.length, 0) > PLANNER_FOLD_THRESHOLD
  const count = totals.reduce((count, items) => count + items.total, 0)
  const dimensions = normalizeBulletinSize(size)
  const color = isHex(background) ? background : null
  const instanceId = [roomId, plans.map(({ plan }) => plan.plan_id).join(',') || snapshot.planId || 'current']
    .map(value => encodeURIComponent(value)).join('-')
  const settingsId = `bt-bulletin-size-${instanceId}`
  const bodyId = `bt-bulletin-tasks-${instanceId}`
  const toggleLabel = t(collapsed ? 'Expand bulletin' : 'Collapse bulletin')
  return h('aside', { key: instanceId, className: 'bt-group-bulletin', 'data-bulletin-room': roomId,
    'data-bulletin-plan': snapshot.planId || undefined, 'data-bulletin-timeline': snapshot.planId ? '' : undefined,
    'data-collapsed': collapsed ? '' : undefined, 'data-custom-background': color ? '' : undefined,
    'aria-label': t('Task bulletin board'),
    style: { '--bt-bulletin-width': `${dimensions.width}%`, '--bt-bulletin-height': `${dimensions.height}px`,
      '--bt-bulletin-background': color ?? undefined,
      '--bt-bulletin-on-background': color ? INKS.black[luminance(color) >= 0.179 ? 0 : 1] : undefined } },
    h('header', { className: 'bt-group-bulletin-toolbar' },
      h('h3', null, t('Task bulletin board')),
      h('span', { className: 'bt-bulletin-total' }, count === 1 ? t('1 task') : t('{count} tasks', { count })),
      plans.length ? h(TimelineButton, { key: roomId, roomId, className: 'bt-bulletin-size-button' }) : null,
      !collapsed ? h('button', { type: 'button', className: 'bt-bulletin-size-button', 'aria-label': t('Bulletin appearance'),
        'aria-expanded': settingsOpen, 'aria-controls': settingsId, onClick: onToggleSize }, t('Appearance')) : null,
      !collapsed ? h(BulletinResizeHandle, { size: dimensions, onSizeChange }) : null,
      h('button', { type: 'button', className: 'bt-bulletin-size-button bt-bulletin-toggle', 'aria-label': toggleLabel,
        'aria-expanded': !collapsed, 'aria-controls': bodyId, onClick: onToggleCollapse },
        t(collapsed ? 'Expand' : 'Collapse'), h(ChevronDownIcon))),
    !collapsed && settingsOpen ? h('div', { id: settingsId, className: 'bt-bulletin-size-settings', role: 'group', 'aria-label': t('Bulletin appearance') },
      control('width', 'Width', 'Bulletin width', '%'),
      control('height', 'Height', 'Bulletin height', 'px'),
      h(BulletinBackgroundControl, { color, onChange: onBackgroundChange }),
      h('button', { type: 'button', className: 'bt-bulletin-size-button', onClick: () => onSizeChange({ ...DEFAULT_BULLETIN_SIZE }) }, t('Reset size'))) : null,
    h('div', { id: bodyId, hidden: collapsed, className: 'bt-group-bulletin-body', 'data-single-plan': plans.length === 1 ? '' : undefined,
      tabIndex: 0, role: 'region', 'aria-label': t('Bulletin tasks') },
      ...(snapshot.error ? [h('p', { className: 'bt-error', role: 'alert' }, snapshot.error)] : []),
      ...plans.map(({ plan, project }) => h(TaskBulletin, { key: plan.plan_id, plan, project, foldPlanner, keepCompleted, showPlan: plans.length > 1 }))),
    collapsed ? null : h(BulletinResizeHandle, { axis: 'height', size: dimensions, onSizeChange }),
    collapsed ? null : h(BulletinResizeHandle, { axis: 'width', size: dimensions, onSizeChange }))

  function control(dimension, label, accessibleLabel, unit) {
    return h('label', null,
      h('span', null, t(label), h('output', null, `${dimensions[dimension]}${unit}`)),
      h('input', { type: 'range', 'aria-label': t(accessibleLabel), ...BULLETIN_SIZE_LIMITS[dimension], value: dimensions[dimension],
        onChange: event => onSizeChange({ ...dimensions, [dimension]: Number(event.target.value) }) }))
  }
}

export function GroupTaskBulletin({ sessionId, useRoster, planId = null }) {
  const room = useRoster(roster => roster.roomsById?.[sessionId])
  const roomId = room && room.taskflowEnabled !== false && (!planId || room.id === planId.roomId) ? room.id : null
  const [snapshot, setSnapshot] = useState(null)
  const [sizeState, setSizeState] = useState(() => ({ roomId, size: readBulletinSize(roomId) }))
  const [sizingRoom, setSizingRoom] = useState(null)
  const [collapseState, setCollapseState] = useState(null)
  const [backgroundState, setBackgroundState] = useState(null)
  useEffect(() => roomId ? watchGroupBulletin(roomId, setSnapshot, { planId: planId?.planId ?? null }) : undefined, [roomId, planId?.planId])
  useEffect(() => { setSizeState({ roomId, size: readBulletinSize(roomId) }) }, [roomId])
  const size = sizeState?.roomId === roomId ? sizeState.size : readBulletinSize(roomId)
  const collapsed = collapseState?.roomId === roomId ? collapseState.collapsed : readBulletinCollapsed(roomId)
  const background = backgroundState?.roomId === roomId ? backgroundState.color : readBulletinBackground(roomId)
  if (snapshot?.planId !== (planId?.planId ?? null)) return null
  return h(GroupBulletinView, { roomId, room, snapshot, size, collapsed, background, keepCompleted: Boolean(planId),
    settingsOpen: Boolean(roomId && sizingRoom === roomId),
    onToggleCollapse: () => {
      setCollapseState({ roomId, collapsed: saveBulletinCollapsed(roomId, !collapsed) })
      setSizingRoom(null)
    },
    onToggleSize: () => setSizingRoom(current => current === roomId ? null : roomId),
    onSizeChange: next => setSizeState({ roomId, size: saveBulletinSize(roomId, next) }),
    onBackgroundChange: next => setBackgroundState({ roomId, color: saveBulletinBackground(roomId, next) }) })
}

export function TaskBulletinCell({ node, sessionId, useRoster }) {
  const data = node?.data
  if (!data?.roomId || !data.planId) return null
  return h(GroupTaskBulletin, { sessionId, useRoster, planId: data })
}

export function installGroupBulletin(slots, roster, priority = 0) {
  const name = 'conversation.chat.node'
  return slots.inject(name, () => slots.register({
    name, key: 'ds-bot-task-bulletin', priority, locale: 'chat',
    inject: () => ({ hooks: { roster } }),
  }, TaskBulletinCell))
}


export const GROUP_BULLETIN_CSS = `
.bt-group-bulletin{position:relative;display:flex;flex-direction:column;flex:none;box-sizing:border-box;width:var(--bt-bulletin-width,100%);max-width:100%;min-width:min(100%,320px);height:min(var(--bt-bulletin-height,360px),55vh);height:min(var(--bt-bulletin-height,360px),55dvh);min-height:0;margin:0 auto 12px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-bulletin-background,var(--bt-card));color:var(--bt-ink);font:13px/18px var(--bt-font)}
.bt-group-bulletin[data-bulletin-timeline]{margin:12px 0;align-self:stretch;scroll-margin-block:16px}
.bt-group-bulletin[data-collapsed]{height:auto}
.bt-group-bulletin[data-collapsed]>.bt-group-bulletin-toolbar{border-bottom:0}
.bt-group-bulletin-toolbar{display:flex;align-items:center;flex-wrap:wrap;flex:none;gap:8px;min-width:0;padding:10px 12px;border-bottom:1px solid var(--bt-line)}
.bt-group-bulletin-toolbar h3{flex:1 1 100px;min-width:0;margin:0;font-size:14px;line-height:20px;font-weight:600;overflow-wrap:anywhere}
.bt-bulletin-size-button{flex:none;box-sizing:border-box;border:1px solid var(--bt-line);border-radius:6px;background:var(--bt-card);color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:18px;padding:3px 8px;cursor:pointer}
.bt-bulletin-resize-handle{box-sizing:border-box;display:block;min-width:0;color:var(--bt-ink-2);touch-action:none;user-select:none;pointer-events:auto}
.bt-bulletin-resize-handle,.bt-bulletin-size-button,.bt-bulletin-size-settings input{-webkit-app-region:no-drag}
.bt-bulletin-resize-handle[data-resize=both]{flex:none;padding:3px 7px;border:1px solid color-mix(in srgb,var(--bt-accent) 45%,var(--bt-line-2));border-radius:6px;background:color-mix(in srgb,var(--bt-accent) 8%,var(--bt-card));font-size:12px;line-height:18px;white-space:nowrap;cursor:nesw-resize}
.bt-bulletin-resize-handle[data-resize=both]:hover,.bt-bulletin-resize-handle[data-resize=both]:active{background:var(--bt-hover);color:var(--bt-ink)}
.bt-bulletin-resize-handle:is([data-resize=height],[data-resize=width]){position:absolute;display:grid;place-items:center;z-index:1}
.bt-bulletin-resize-handle[data-resize=height]{top:0;left:50%;transform:translateX(-50%);width:min(38%,132px);height:9px;cursor:ns-resize}
.bt-bulletin-resize-handle[data-resize=width]{top:50%;right:0;transform:translateY(-50%);width:9px;height:72px;cursor:ew-resize}
.bt-bulletin-resize-handle::after{content:"";pointer-events:none}
.bt-bulletin-resize-handle[data-resize=height]::after,.bt-bulletin-resize-handle[data-resize=width]::after{border-radius:999px;background:var(--bt-line-2)}
.bt-bulletin-resize-handle[data-resize=height]::after{width:34px;height:3px}
.bt-bulletin-resize-handle[data-resize=width]::after{width:3px;height:26px}
.bt-bulletin-resize-handle:hover::after,.bt-bulletin-resize-handle:active::after{background:var(--bt-accent)}
.bt-bulletin-toggle{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
.bt-bulletin-toggle[aria-expanded=true] svg{transform:rotate(180deg)}
.bt-bulletin-size-button:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-bulletin-size-button:focus-visible,.bt-bulletin-size-settings input:focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-group-bulletin[data-custom-background] :is(.bt-group-bulletin-toolbar,.bt-bulletin-header,.bt-bulletin-total){color:var(--bt-bulletin-on-background)}
.bt-group-bulletin[data-custom-background]>.bt-group-bulletin-body>.bt-task-bulletin{background:transparent}
.bt-group-bulletin[data-custom-background] .bt-group-bulletin-toolbar .bt-bulletin-size-button:hover,
.bt-group-bulletin[data-custom-background] .bt-bulletin-resize-handle[data-resize=both]:hover{background:color-mix(in srgb,var(--bt-card) 90%,var(--bt-ink))}
.bt-group-bulletin[data-custom-background] .bt-bulletin-resize-handle:is([data-resize=height],[data-resize=width])::after{background:color-mix(in srgb,var(--bt-bulletin-on-background) 52%,var(--bt-bulletin-background))}
.bt-bulletin-size-settings{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 12px;flex:0 1 auto;min-width:0;min-height:0;overflow:auto;overscroll-behavior:contain;padding:8px 12px;border-bottom:1px solid var(--bt-line);background:var(--bt-card);font-size:12px}
.bt-bulletin-size-settings label{display:grid;gap:4px;min-width:0}
.bt-bulletin-size-settings label>span{display:flex;justify-content:space-between;gap:4px}
.bt-bulletin-size-settings output{color:var(--bt-ink-2);font-variant-numeric:tabular-nums}
.bt-bulletin-size-settings input{display:block;box-sizing:border-box;width:100%;min-width:0;margin:0;accent-color:var(--bt-accent)}
.bt-bulletin-size-settings>.bt-bulletin-size-button{grid-column:1/-1;justify-self:end}
.bt-bulletin-background-controls{display:flex;align-items:center;flex-wrap:wrap;gap:6px;grid-column:1/-1;min-width:0}
.bt-bulletin-background-controls label{display:inline-flex;align-items:center;gap:6px}
.bt-bulletin-background-controls input[type=color]{width:30px;height:26px;padding:2px;border:1px solid var(--bt-line-2);border-radius:4px;background:var(--bt-card);cursor:pointer}
.bt-bulletin-background-controls input[type=text]{width:86px;max-width:100%;height:26px;padding:0 5px;border:1px solid var(--bt-line-2);border-radius:4px;background:var(--bt-card);color:var(--bt-ink);font:inherit}
.bt-bulletin-background-controls input[aria-invalid=true]{border-color:var(--bt-danger)}
.bt-bulletin-background-controls button:disabled{opacity:.5;cursor:default}
.bt-group-bulletin-body{flex:1 1 auto;min-height:0;min-width:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;border-radius:0 0 12px 12px}
.bt-group-bulletin-body[hidden]{display:none}
.bt-group-bulletin-body:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-group-bulletin-body>.bt-task-bulletin{margin:0;border:0;border-radius:0}
.bt-group-bulletin-body>.bt-task-bulletin+.bt-task-bulletin{border-top:1px solid var(--bt-line)}
.bt-group-bulletin-body[data-single-plan]>.bt-task-bulletin>.bt-bulletin-header{display:none}
.bt-group-bulletin-body>.bt-error{margin:0;padding:12px;overflow-wrap:anywhere}
`
