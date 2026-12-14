import { createElement as h, useEffect, useRef, useState } from 'react'
import { BotAvatar } from './mark.js'
import { GroupTaskBulletin, watchGroupBulletin } from './group-bulletin.js'
import { TimelineButton } from './task-timeline.js'
import { ModelMenu } from './model-menu.js'
import { ProfilesPage } from './profile-settings.js'
import { SchedulesPage } from './schedules.js'
import { RestRoom, REST_ROOM_CSS } from './rest-room.js'
import { t } from './i18n.js'
import { MEETING_POSITIONS, floorRooms, roomActivity, reviewCards } from './workspace-model.js'
import { createWorkspacePublisher, mergeWorkspaceTasks, watchWorkspaceTasks, workspaceSubmitKey, WORKSPACE_TASK_LABELS } from './workspace-tasks.js'
import { WorkspaceKnowledge, WorkspaceBrainstorm, WORKSPACE_SPACES_CSS } from './workspace-spaces.js'

export const WORKSPACE_PANEL = 'tak-bot-workspace'
const SPACE_NAMES = ['Rotation room', 'Skills room', 'Skill promotion room', 'Error replay room', 'Brainstorm room', 'Rest room']
const STATE_LABELS = { working: 'Working', waiting: 'Waiting for your answer', idle: 'Idle' }
const PATHS = [
  'M4 11a8 8 0 0 1 14-4l2 2m0-5v5h-5M20 13a8 8 0 0 1-14 4l-2-2m0 5v-5h5',
  'M5 4h12a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2zm0 13h14M9 8h6m-6 4h4',
  'M4 18h16M6 14l5-5 3 3 5-6m-5 0h5v5',
  'M4 12h4l2-5 4 10 2-5h4M4 5h16M4 19h16',
  'M9 18h6m-5 3h4M8 11a4 4 0 1 1 8 0c0 2-1.5 2.5-2 4h-4c-.5-1.5-2-2-2-4zM12 2v2M4 5l1.5 1.5M20 5l-1.5 1.5',
  'M4 18h16M5 18V8h14v10M8 8V5h8v3M8 12h8',
]
export function WorkspaceIcon({ path = 'M4 20V7h16v13M8 7V4h8v3M8 12h2m4 0h2M8 16h2m4 0h2M2 20h20' }) {
  return h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: path }))
}
const position = box => ({ left: `${box.x / 14.4}%`, top: `${box.y / 9}%`, width: `${box.width / 14.4}%`, height: `${box.height / 9}%` })
const RoomState = ({ state, working }) => h('span', { className: 'bt-floor-state' },
  h('i', { 'data-state': state, 'aria-hidden': true }), t(STATE_LABELS[state]), working > 0 && state === 'working' ? ` ${working}` : '')

function SpaceDetail({ index, roster, rooms, actions, close }) {
  const knowledge = kind => h(WorkspaceKnowledge, { kind, rooms, roster, actions })
  return h('section', { className: 'bt-floor-detail', 'aria-labelledby': 'bt-space-title' },
    h('div', { className: 'bt-floor-detail-head' }, h('h2', { id: 'bt-space-title', tabIndex: -1 }, t(SPACE_NAMES[index])),
      h('button', { type: 'button', className: 'bt-floor-link', onClick: close }, t('Back to floor'))),
    index === 0 ? h('div', { className: 'bt-floor-detail-list' },
      h('p', null, t('Existing scheduled tasks and group handovers. No duty roster is inferred.')),
      h(SchedulesPage, { roster, actions })) : null,
    index === 1 ? h('div', { className: 'bt-floor-detail-list' },
      h('button', { type: 'button', className: 'bt-floor-link', onClick: () => actions.openSettings('capabilities') }, t('Manage skills and tools')),
      knowledge('skills'), h(ProfilesPage, { actions })) : null,
    index === 2 ? h('div', { className: 'bt-floor-detail-list' }, knowledge('candidates'), knowledge('insights')) : null,
    index === 3 ? knowledge('errors') : null,
    index === 4 ? h(WorkspaceBrainstorm, { rooms, roster, actions }) : null,
    index === 5 ? h(RestRoom, { roster, rooms, actions }) : null)
}

function ReviewDetail({ review, useRoster, actions, close }) {
  const { roomId, planId, card } = review
  return h('section', { className: 'bt-floor-detail bt-floor-review-detail', 'aria-label': card.goal ?? card.id },
    h('div', { className: 'bt-floor-detail-head' }, h('h2', { tabIndex: -1 }, card.goal ?? card.id),
      h('button', { type: 'button', className: 'bt-floor-link', onClick: close }, t('Back to floor'))),
    h('p', null, `${planId} / ${card.id}`),
    h(GroupTaskBulletin, { sessionId: roomId, useRoster, planId: { roomId, planId } }),
    h('div', { className: 'bt-floor-detail-actions' },
      h('button', { type: 'button', className: 'bt-floor-link', onClick: () => actions.openWorkspaceRoom(roomId) }, t('Open group chat')),
      h('button', { type: 'button', className: 'bt-floor-link', onClick: () => actions.openWorkspaceRoom(roomId, true) }, t('Open task flow'))))
}

export function WorkspaceInput({ readOnly, enterToSend = true, onPublished }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [failed, setFailed] = useState(false)
  const publisher = useRef(null)
  const mounted = useRef(true)
  const sending = useRef(false)
  if (!publisher.current) publisher.current = createWorkspacePublisher()
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const submit = async () => {
    if (sending.current || readOnly || !text.trim()) return
    sending.current = true
    setBusy(true); setFeedback(''); setFailed(false)
    try {
      const task = await publisher.current(text)
      if (!mounted.current) return
      setText(''); setFeedback(t('Published to task bulletin'))
      onPublished(task)
    } catch (error) {
      if (mounted.current) { setFeedback(error.message); setFailed(true) }
    } finally {
      sending.current = false
      if (mounted.current) setBusy(false)
    }
  }
  const note = busy ? t('Publishing task…') : feedback || t(enterToSend ? 'Enter to publish · Shift+Enter for a new line' : 'Ctrl/⌘+Enter to publish')
  return h('div', { className: 'bt-floor-input', role: 'group', 'aria-label': t('Workspace message'), 'aria-busy': busy },
    h('textarea', { rows: 1, value: text, maxLength: 12000, disabled: !!readOnly || busy,
      onChange: event => { setText(event.target.value); setFeedback(''); setFailed(false) },
      onKeyDown: event => { if (workspaceSubmitKey(event, enterToSend)) { event.preventDefault(); event.stopPropagation(); void submit() } },
      'aria-label': t('Workspace message'), 'aria-describedby': 'bt-floor-input-note', placeholder: t('Describe a task…') }),
    h('span', { id: 'bt-floor-input-note', role: failed ? 'alert' : 'status', title: typeof readOnly === 'string' ? readOnly : note }, typeof readOnly === 'string' ? readOnly : note),
    h('button', { type: 'button', disabled: !!readOnly || busy || !text.trim(), onClick: () => void submit(),
      'aria-label': t('Publish task'), title: t('Publish task') }, h(WorkspaceIcon, { path: 'M12 19V5m-6 6 6-6 6 6' })))
}

function WorkspaceTaskDetail({ task, useRoster, actions, close }) {
  return h('section', { className: 'bt-floor-detail bt-floor-review-detail', 'aria-label': task.text, 'data-workspace-task': task.id },
    h('div', { className: 'bt-floor-detail-head' }, h('h2', { tabIndex: -1 }, t('Task details')),
      h('button', { type: 'button', className: 'bt-floor-link', onClick: close }, t('Back to floor'))),
    h('p', { className: 'bt-floor-task-text' }, task.text),
    h('p', { role: 'status' }, t(WORKSPACE_TASK_LABELS[task.status] ?? 'Task status unavailable'), task.owner ? ` · ${task.owner.name}` : ''),
    task.reason ? h('p', null, task.reason) : null,
    task.progress ? h('div', null, h('h3', null, t('Task progress')), h('p', { className: 'bt-floor-task-text' }, task.progress)) : null,
    task.collaborators?.length ? h('div', null, h('h3', null, t('Collaborators')), task.collaborators.map(bot => h('p', { key: bot.id }, bot.name, bot.state ? ` · ${bot.state}` : ''))) : null,
    task.result ? h('div', null, h('h3', null, t('Task result')), h('p', { className: 'bt-floor-task-text' }, task.result)) : null,
    task.activity?.length ? h('ol', { className: 'bt-floor-task-activity', 'aria-label': t('Task activity') }, task.activity.map((entry, index) => h('li', { key: entry.id ?? index },
      Number.isFinite(entry.at) ? h('time', { dateTime: new Date(entry.at).toISOString() }, new Date(entry.at).toLocaleString()) : null, h('p', null, entry.text)))) : null,
    task.plan ? h(GroupTaskBulletin, { sessionId: task.plan.roomId, useRoster, planId: task.plan }) : null,
    task.owner ? h('div', { className: 'bt-floor-detail-actions' },
      h('button', { type: 'button', className: 'bt-floor-link', onClick: () => task.owner.kind === 'room' ? actions.openWorkspaceRoom(task.owner.id) : actions.openWorkspaceBot(task.owner.id) }, t('Open principal conversation')),
      task.plan ? h('button', { type: 'button', className: 'bt-floor-link', onClick: () => actions.openWorkspaceRoom(task.plan.roomId, true) }, t('Open task flow')) : null) : null)
}

export function BotWorkspace({ useRoster, useWork, useFloorStatus, useFloorSessions, actions }) {
  const roster = useRoster(value => value)
  const work = useWork(value => value)
  const statuses = useFloorStatus(value => value)
  const sessions = useFloorSessions(value => value)
  const rooms = floorRooms(roster)
  const roomKey = rooms.filter(room => room.taskflowEnabled).map(room => room.id).join('\n')
  const [snapshots, setSnapshots] = useState({})
  const [taskBoard, setTaskBoard] = useState({ tasks: [], error: '', loading: true })
  const [selected, setSelected] = useState(null)
  const [space, setSpace] = useState(null)
  const [review, setReview] = useState(null)
  const stage = useRef(null)
  const [{ width, height }, setSize] = useState({ width: 1440, height: 900 })
  const lastButton = useRef(null)
  useEffect(() => {
    const element = stage.current
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useEffect(() => watchWorkspaceTasks(snapshot => setTaskBoard(current => ({ ...snapshot, tasks: mergeWorkspaceTasks(current.tasks, snapshot.tasks), loading: false }))), [])
  useEffect(() => {
    const ids = roomKey ? roomKey.split('\n') : []
    setSnapshots({})
    const off = ids.map(id => watchGroupBulletin(id, snapshot => setSnapshots(current => ({ ...current, [id]: snapshot })), { interval: 5000 }))
    return () => off.forEach(stop => stop())
  }, [roomKey])
  useEffect(() => {
    if (selected || space !== null || review) stage.current?.querySelector('.bt-floor-detail h2')?.focus()
    else lastButton.current?.focus()
  }, [selected, space, review])
  const close = () => { setSelected(null); setSpace(null); setReview(null) }
  const room = rooms.find(room => room.id === selected)
  const task = typeof space === 'string' && space.startsWith('task:') ? taskBoard.tasks.find(item => item.id === space.slice(5)) : null
  const reviews = reviewCards(snapshots)
  const bots = roster.bots.filter(bot => !bot.hidden)
  const scale = Math.min(1, width / 1440)
  const compact = width < 760
  const floorHeight = Math.max(900, height / scale)
  const open = (event, id) => { lastButton.current = event.currentTarget; setSpace(null); setSelected(selected === id ? null : id) }
  return h('main', { className: 'bt-floor-page', ref: stage, 'data-bt-workspace': true,
    onClick: event => { if (event.target === event.currentTarget) close() }, onKeyDown: event => {
    if (event.key === 'Escape' && (selected || space !== null || review)) { event.stopPropagation(); close() }
  } },
  // Older host React drops the boolean inert prop; the DOM property works in both runtimes.
  h('div', { className: 'bt-floor-stage', ref: element => { if (element) element.inert = !!selected || space !== null || !!review }, style: compact ? undefined : { height: floorHeight * scale } },
    h('div', { className: 'bt-floor', style: compact ? undefined : { width: width / scale, height: floorHeight, transform: `scale(${scale})` } },
      h('header', { className: 'bt-floor-header' },
        h('div', { className: 'bt-floor-brand' }, h(WorkspaceIcon), h('div', null, h('h1', null, t('Bot workspace')), h('p', null, t('6 meeting rooms and 6 shared spaces')))),
        h('div', { className: 'bt-floor-legend', 'aria-label': t('Status') }, ['working', 'waiting', 'idle'].map(state => h(RoomState, { key: state, state })))),
      !roster.ready ? h('p', { className: 'bt-floor-loading', role: 'status' }, t('Loading…')) : null,
      roster.readOnly ? h('p', { className: 'bt-floor-readonly', role: 'status' }, roster.readOnly) : null,
      h('nav', { className: 'bt-floor-sessions', 'aria-label': t('Workspace conversations') }, h('h2', null, t('Workspace conversations')),
        rooms.length ? rooms.map(room => h('button', { key: room.id, type: 'button', onClick: () => actions.openWorkspaceRoom(room.id) },
          h('strong', null, room.name), h('small', null, sessions.byId?.[room.sessionId ?? room.id]?.displayTitle ?? room.goal?.title ?? room.notice ?? t('Group chat'))))
          : h('p', null, t('No group chats yet.')),
        h('button', { type: 'button', className: 'bt-floor-link', disabled: !!roster.readOnly, onClick: () => actions.openNewChat('group') }, t('Create group chat'))),
      h('section', { className: 'bt-floor-meetings', 'aria-label': t('Meeting rooms') }, MEETING_POSITIONS.map((box, index) => {
        const room = rooms[index]
        const activity = room ? roomActivity(room, roster, work, statuses) : { state: 'idle', working: 0 }
        const members = (room?.members ?? []).map(id => roster.byId[id]).filter(Boolean)
        return h('div', { key: index, className: 'bt-floor-room-wrap', style: compact ? undefined : position(box) },
          h('button', { type: 'button', className: 'bt-floor-room',
            'data-meeting': index, 'aria-expanded': room ? selected === room.id : undefined, 'aria-controls': room ? 'bt-floor-room-detail' : undefined,
            disabled: !room && !!roster.readOnly, onClick: event => room ? open(event, room.id) : actions.openNewChat('group') },
          h('span', null, h('span', { className: 'bt-floor-room-top' }, h('strong', null, room?.name ?? t('Available room')), h('small', null, String(301 + index))),
            h('span', { className: 'bt-floor-topic' }, room?.goal?.title ?? room?.notice ?? t(room ? 'Group chat' : 'Create group chat'))),
          h('span', { className: 'bt-floor-members' }, h('span', { className: 'bt-floor-avatars' }, members.slice(0, 3).map(bot => h(BotAvatar, { key: bot.id, bot, size: 28 }))),
            room ? h('span', null, t('{count} Bots', { count: members.length })) : h(WorkspaceIcon, { path: 'M12 5v14M5 12h14' })),
          h('span', { className: 'bt-floor-room-foot' }, h(RoomState, activity), room ? h('span', { className: 'bt-floor-mode' }, t(room.mode === 'everyone' ? 'Everyone replies' : 'Admin replies')) : null)),
          room && room.taskflowEnabled !== false ? h(TimelineButton, { roomId: room.id, className: 'bt-floor-room-timeline' }) : null)
      })),
      h('button', { type: 'button', className: 'bt-floor-workspace', onClick: event => { lastButton.current = event.currentTarget; setSelected(null); setSpace('bots') } },
        h('strong', null, t('Team workspace')), h('span', { className: 'bt-floor-topic' }, roster.workspace ?? roster.teamWorkspace ?? t('Bot private chats')),
        h('span', { className: 'bt-floor-counts' }, h('span', null, t('Group chats'), h('b', null, rooms.length)), h('span', null, t('Bots'), h('b', null, bots.length))),
        h('span', { className: 'bt-floor-room-foot' }, t('Open Bot private chats'), h('span', { 'aria-hidden': true }, '→'))),
      h('aside', { className: 'bt-floor-reviews', 'aria-label': t('Task bulletin') }, h('h2', null, t('Task bulletin')),
        taskBoard.error ? h('p', { role: 'alert' }, t('Could not refresh task bulletin.'), ' ', taskBoard.error) : null,
        taskBoard.tasks.map(item => h('button', { key: item.id, type: 'button', 'data-workspace-task-row': item.id,
          onClick: event => { lastButton.current = event.currentTarget; setSelected(null); setReview(null); setSpace(`task:${item.id}`) } },
          h('strong', null, item.text), h('small', null, t(WORKSPACE_TASK_LABELS[item.status] ?? 'Task status unavailable'), item.owner ? ` · ${item.owner.name}` : ''))),
        !taskBoard.tasks.length && !taskBoard.error ? h('p', { role: 'status' }, t(taskBoard.loading ? 'Loading…' : 'No published tasks yet.')) : null,
        h('h3', null, t('Bulletin reviews')),
        reviews.length ? reviews.map(target => h('button', { key: `${target.roomId}/${target.planId}/${target.card.id}`, type: 'button', onClick: event => { lastButton.current = event.currentTarget; setReview(target) } },
          h('strong', null, target.card.goal ?? target.card.id), h('small', null, t(target.card.review?.decision === 'hold' ? 'On hold' : 'Awaiting review'), ' · ', roster.roomsById[target.roomId]?.name ?? '')))
          : h('p', { role: 'status' }, Object.values(snapshots).some(snapshot => snapshot.error) ? t('Could not load bulletin reviews. Open the group to retry.')
            : roomKey && Object.keys(snapshots).length < roomKey.split('\n').length ? t('Loading…') : t('No cards awaiting review.'))),
      h('section', { className: 'bt-floor-support', 'aria-label': t('Shared spaces') }, h('h2', null, t('Shared spaces')),
        SPACE_NAMES.map((name, index) => h('button', { key: name, type: 'button', className: 'bt-floor-support-room', 'data-space': index,
          style: index === 5 && !compact ? position({ x: 658, y: 685, width: 350, height: 136 }) : undefined,
          onClick: event => { lastButton.current = event.currentTarget; setSelected(null); setSpace(index) } },
        h('strong', null, t(name)), h(WorkspaceIcon, { path: PATHS[index] }), h('small', null, t(['Group admins and handovers', 'Assigned skills and profiles', 'Insights and proposal reviews', 'Error evidence and replay results', 'Ideas and group discussions', 'Isolate loops, analyze, and report back'][index]))))),
      h(WorkspaceInput, { readOnly: roster.readOnly || !roster.ready, enterToSend: roster.prefs?.enterToSend !== false,
        onPublished: task => setTaskBoard(current => ({ ...current, loading: false, tasks: [task, ...current.tasks.filter(item => item.id !== task.id)] })) }),
      h('p', { className: 'bt-floor-hint' }, t('Live group and Bot data. Select a room to inspect its members.')))),
  review ? h(ReviewDetail, { review, useRoster, actions, close }) : null,
  task ? h(WorkspaceTaskDetail, { task, useRoster, actions, close }) : null,
  room ? h('section', { id: 'bt-floor-room-detail', className: 'bt-floor-detail', 'aria-label': room.name },
    h('div', { className: 'bt-floor-detail-head' }, h('h2', { tabIndex: -1 }, room.name), h('button', { type: 'button', className: 'bt-floor-link', onClick: close }, t('Back to floor'))),
    h('p', null, room.goal?.objective ?? room.notice ?? t('Group chat')),
    h('div', { className: 'bt-floor-detail-list' }, (room.members ?? []).map(id => roster.byId[id]).filter(Boolean).map(bot => h('button', {
      key: bot.id, type: 'button', className: 'bt-floor-detail-row bt-floor-bot-row', onClick: () => actions.openWorkspaceBot(bot.id),
    }, h(BotAvatar, { bot, size: 32 }), h('span', null, h('strong', null, bot.name), h('small', null, bot.id === room.admin ? t('Group admin') : bot.role ?? t('Bot')))))),
    h('div', { className: 'bt-floor-detail-actions' }, h('button', { type: 'button', className: 'bt-floor-primary', onClick: () => actions.openWorkspaceRoom(room.id) }, t('Open group chat')),
      room.taskflowEnabled !== false ? h(TimelineButton, { key: room.id, roomId: room.id, className: 'bt-floor-link' }) : null,
      h('button', { type: 'button', className: 'bt-floor-link', onClick: () => actions.openWorkspaceRoom(room.id, true) }, t('Open task flow')),
      h('button', { type: 'button', className: 'bt-floor-link', onClick: () => actions.openSettings('groups', room.id) }, t('Group settings')))) : null,
  space === 'bots' ? h('section', { className: 'bt-floor-detail', 'aria-label': t('Bot private chats') },
    h('div', { className: 'bt-floor-detail-head' }, h('h2', { tabIndex: -1 }, t('Bot private chats')), h('button', { type: 'button', className: 'bt-floor-link', onClick: close }, t('Back to floor'))),
    h('div', { className: 'bt-floor-detail-list' }, bots.map(bot => h('div', { key: bot.id, className: 'bt-floor-detail-row' },
      h('button', { type: 'button', className: 'bt-floor-bot-open', onClick: () => actions.openWorkspaceBot(bot.id) },
        h(BotAvatar, { bot, size: 32 }), h('span', null, h('strong', null, bot.name), h('small', null, bot.role ?? t('Bot')))),
      h('button', { type: 'button', className: 'bt-floor-link', 'aria-label': `${t('Manage')} · ${bot.name}`, onClick: () => actions.openSettings('bots', bot.id) }, t('Manage'))))),
    !bots.length ? h('p', null, t('No Bots yet.')) : null) : typeof space === 'number' ? h(SpaceDetail, { index: space, roster, rooms, actions, close }) : null)
}

export function WorkspaceLauncher({ actions }) {
  return h('button', { type: 'button', className: 'bt-floor-launcher', 'aria-label': t('Bot workspace'), title: t('Bot workspace'), onClick: actions.openBotWorkspace }, h(WorkspaceIcon), h('span', null, t('Bot workspace')))
}

export function BotComposerModel({ sessionId, useRoster, actions }) {
  const roster = useRoster(value => value)
  const bot = roster.byId[sessionId]
  const [error, setError] = useState('')
  if (!bot) return null
  const run = promise => Promise.resolve(promise).then(() => setError('')).catch(failure => setError(failure.message))
  return h('span', { className: 'bt-floor-composer-model' }, h(ModelMenu, { bot, roster, actions, run, withEfforts: false }),
    error ? h('span', { role: 'alert' }, error) : null)
}

export const BOT_WORKSPACE_CSS = `
.bt-floor-launcher{display:flex;align-items:center;gap:9px;min-height:40px;margin:6px 10px;padding:8px 10px;border:1px solid var(--bt-line);border-radius:9px;background:var(--bt-card);color:var(--bt-ink);font:inherit;cursor:pointer;text-align:left}
.bt-floor-launcher:hover{background:var(--bt-hover)}
.bt-rail .bt-floor-launcher{margin:4px;padding:9px}.bt-rail .bt-floor-launcher span{display:none}
.bt-floor-page{position:relative;height:100%;min-width:0;overflow:auto;background:var(--bt-main);color:var(--bt-ink);font:14px/1.5 var(--bt-font)}
.bt-floor-page *{box-sizing:border-box}.bt-floor-page button{font:inherit;color:inherit;cursor:pointer}.bt-floor-page button:disabled{opacity:.55;cursor:not-allowed}
.bt-floor-page button:focus-visible,.bt-floor-launcher:focus-visible{outline:2px solid var(--bt-accent);outline-offset:3px}
.bt-floor-stage{width:100%;overflow:hidden}.bt-floor{position:relative;width:1440px;height:900px;transform-origin:top left;background:var(--bt-main)}
.bt-floor:before{content:'';position:absolute;inset:0;background-image:linear-gradient(var(--bt-line) 1px,transparent 1px),linear-gradient(90deg,var(--bt-line) 1px,transparent 1px);background-size:40px 40px;opacity:.5;pointer-events:none}
.bt-floor-header{position:absolute;inset:0 0 auto;height:88px;display:flex;align-items:center;justify-content:space-between;padding:0 40px;border-bottom:1px solid var(--bt-line);background:var(--bt-main)}
.bt-floor-brand{display:flex;align-items:center;gap:12px}.bt-floor-brand>svg{width:34px;height:34px;padding:6px;border-radius:9px;color:var(--bt-accent);background:var(--bt-hover)}
.bt-floor h1{margin:0;font-size:16px;font-weight:650}.bt-floor-brand p{margin:2px 0 0;font-size:12px;color:var(--bt-ink-2)}
.bt-floor-legend{display:flex;gap:18px;font-size:12px;color:var(--bt-ink-2)}.bt-floor-state{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}
.bt-floor-room-wrap{position:absolute;min-width:0}.bt-floor-room-wrap>.bt-floor-room{position:relative;width:100%;height:100%}.bt-floor-room-wrap .bt-floor-room-top strong{max-width:calc(100% - 76px)}
.bt-floor-room-timeline{position:absolute;top:8px;right:8px;z-index:1;min-height:36px;padding:6px 8px;border:1px solid var(--bt-line);border-radius:7px;background:var(--bt-card);color:var(--bt-accent)!important;font-size:11px!important;white-space:nowrap}
.bt-floor-room-timeline:hover{background:var(--bt-hover)}
.bt-floor-state i{width:7px;height:7px;border-radius:50%;background:var(--bt-ink-3)}.bt-floor-state i[data-state=working]{background:var(--bt-green,#16814b)}.bt-floor-state i[data-state=waiting]{background:var(--bt-star,#b77708)}
.bt-floor-room,.bt-floor-workspace,.bt-floor-support-room{position:absolute;padding:12px 13px;display:flex;flex-direction:column;justify-content:space-between;text-align:left;background:var(--bt-card);border:1px solid var(--bt-line);border-radius:13px;box-shadow:0 1px 2px rgb(0 0 0 / 4%);transition:background .18s,border-color .18s,box-shadow .18s}
.bt-floor-room:hover,.bt-floor-support-room:hover,.bt-floor-workspace:hover{border-color:var(--bt-line-2);box-shadow:0 6px 18px rgb(0 0 0 / 8%)}
.bt-floor-room[aria-expanded=true]{border-color:var(--bt-accent);background:var(--bt-hover)}
.bt-floor-room-top,.bt-floor-room-foot{display:flex;justify-content:space-between;gap:8px;align-items:center}.bt-floor-room-top strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:650;max-width:145px}
.bt-floor-room-top small{font-size:11px;color:var(--bt-ink-2)}.bt-floor-topic{display:block;margin-top:3px;font-size:12px;color:var(--bt-ink-2);overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.bt-floor-members{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--bt-ink-2)}.bt-floor-avatars{display:flex}.bt-floor-avatars>*+*{margin-left:-6px}.bt-floor-room-foot{font-size:11px;color:var(--bt-ink-2)}
.bt-floor-mode{padding:1px 5px;border:1px solid var(--bt-line);border-radius:5px;font-size:10px;white-space:nowrap}
.bt-floor-sessions,.bt-floor-reviews{position:absolute;left:2.78%;top:15.56%;width:15.28%;max-height:72%;overflow:auto;border:1px solid var(--bt-line);border-radius:13px;background:var(--bt-card);padding:12px 6px}
.bt-floor-sessions h2,.bt-floor-reviews h2{margin:0 7px 8px;font-size:15px;font-weight:650}.bt-floor-sessions>button,.bt-floor-reviews>button{display:block;width:100%;text-align:left;padding:9px 8px;min-height:44px;border:0;border-radius:7px;background:none}
.bt-floor-sessions>button:hover,.bt-floor-reviews>button:hover{background:var(--bt-hover)}.bt-floor-sessions strong,.bt-floor-reviews strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:600}.bt-floor-sessions small,.bt-floor-reviews small{display:block;color:var(--bt-ink-2);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-floor-sessions p,.bt-floor-reviews p{margin:8px;font-size:12px;color:var(--bt-ink-2)}
.bt-floor-workspace{left:75%;top:15.56%;width:19.44%;height:22%;padding:14px;background:var(--bt-sidebar)}.bt-floor-workspace>strong{font-size:15px}.bt-floor-counts{display:grid;gap:8px;padding:10px 0;margin:10px 0;border-block:1px solid var(--bt-line);font-size:12px;color:var(--bt-ink-2)}.bt-floor-counts>span{display:flex;justify-content:space-between}.bt-floor-counts b{color:var(--bt-ink);font-variant-numeric:tabular-nums}
.bt-floor-reviews{left:75%;top:40%;width:19.44%;max-height:52%}
.bt-floor-support{position:absolute;inset:0;pointer-events:none}.bt-floor-support h2{position:absolute;left:20.35%;top:54.5%;margin:0;font-size:13px;font-weight:600;color:var(--bt-ink-2)}
.bt-floor-support-room{pointer-events:auto;top:58.33%;width:11.6%;height:15.11%;gap:7px}.bt-floor-support-room strong{font-size:13px;font-weight:650;line-height:1.4}.bt-floor-support-room small{font-size:11px;color:var(--bt-ink-2)}.bt-floor-support-room svg{color:var(--bt-ink-2);flex:none}
.bt-floor-support-room[data-space='0']{left:20.35%}.bt-floor-support-room[data-space='1']{left:33.04%}.bt-floor-support-room[data-space='2']{left:45.73%}.bt-floor-support-room[data-space='3']{left:58.42%}.bt-floor-support-room[data-space='4']{left:20.35%;top:76.11%;width:24.29%}
.bt-floor-hint{position:absolute;left:40px;bottom:24px;margin:0;font-size:11px;color:var(--bt-ink-2)}.bt-floor-loading,.bt-floor-readonly{position:absolute;left:293px;top:95px;font-size:12px;color:var(--bt-ink-2)}
.bt-floor-input{position:absolute;left:20.347222%;bottom:12px;width:49.652778%;min-height:48px;display:flex;align-items:center;gap:8px;padding:1px 4px 1px 14px;background:var(--bt-card);border:1px solid var(--bt-line);border-radius:12px;box-shadow:0 1px 2px rgb(0 0 0 / 4%)}
.bt-floor-input:focus-within{border-color:var(--bt-accent);outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-floor-input textarea{flex:1;min-width:0;height:44px;padding:12px 0;margin:0;resize:none;border:0;outline:none;background:transparent;color:var(--bt-ink);caret-color:var(--bt-accent);font:13px/20px var(--bt-font)}
.bt-floor-input textarea::placeholder{color:var(--bt-ink-2);opacity:1}.bt-floor-input textarea::selection{background:var(--bt-hover);color:var(--bt-ink)}
.bt-floor-input>span{flex:none;font-size:11px;color:var(--bt-ink-2)}.bt-floor-input>button{flex:none;display:grid;place-items:center;width:44px;height:44px;padding:0;border:0;border-radius:9px;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-floor-input>span{max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bt-floor-input>button:not(:disabled){background:var(--bt-accent);color:#fff}.bt-floor-input textarea:disabled{opacity:.7}
.bt-floor-reviews h3{margin:12px 7px 4px;font-size:12px;color:var(--bt-ink-2)}.bt-floor-task-text{white-space:pre-wrap;overflow-wrap:anywhere}.bt-floor-task-activity{padding-left:20px;font-size:12px}.bt-floor-task-activity time{color:var(--bt-ink-2)}.bt-floor-task-activity p{white-space:pre-wrap;overflow-wrap:anywhere}
.bt-floor-detail{position:absolute;inset:88px 0 0 auto;width:min(420px,100%);padding:22px;background:var(--bt-main);border-left:1px solid var(--bt-line);box-shadow:-8px 0 30px rgb(0 0 0 / 8%);overflow:auto;z-index:2;animation:bt-floor-reveal .18s ease-out}
.bt-floor-review-detail{width:min(760px,100%)}.bt-floor-review-detail .bt-group-bulletin{position:relative;width:100%;max-width:100%;margin:16px 0}.bt-floor-review-detail .bt-group-bulletin-content{max-height:65vh}
.bt-floor-detail-head{display:flex;align-items:center;justify-content:space-between;gap:12px}.bt-floor-detail h2{font-size:17px;margin:0}.bt-floor-detail p{font-size:13px;color:var(--bt-ink-2)}.bt-floor-detail-list{margin:18px 0;display:grid;gap:0}.bt-floor-detail-row{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;padding:13px 0;border:0;border-bottom:1px solid var(--bt-line);background:none;text-align:left;min-height:52px}.bt-floor-detail-row strong{font-size:13px}.bt-floor-detail-row p{margin:3px 0 0}.bt-floor-detail-row small{display:block;font-size:12px;color:var(--bt-ink-2)}.bt-floor-bot-row{justify-content:flex-start}.bt-floor-bot-row:hover{background:var(--bt-hover)}
.bt-floor-detail-row>div{min-width:0}.bt-floor-detail-row strong,.bt-floor-detail-row small{overflow-wrap:anywhere}.bt-floor-detail .bt-floor-detail-actions{flex-shrink:0;max-width:50%}.bt-floor-detail-row .bt-floor-link{white-space:normal}.bt-floor-detail .bt-set-section{min-width:0}.bt-floor-detail code{overflow-wrap:anywhere}.bt-floor-detail .bt-set-card{max-width:100%}.bt-floor-detail .bt-set-row{flex-wrap:wrap}
.bt-floor-bot-open{display:flex;align-items:center;gap:12px;flex:1;min-width:0;min-height:44px;padding:0;border:0;background:none;text-align:left}.bt-floor-bot-open>span{min-width:0}
.bt-floor-link{padding:8px;border:0;border-radius:6px;background:none;color:var(--bt-accent)!important;font-size:12px!important;min-height:36px}.bt-floor-link:hover{background:var(--bt-hover)}.bt-floor-detail-actions{display:flex;gap:8px;flex-wrap:wrap}.bt-floor-primary{padding:9px 13px;min-height:40px;border:1px solid var(--bt-accent);border-radius:8px;background:var(--bt-accent);color:#fff!important}
.bt-floor-composer-model{display:inline-flex;align-items:center;min-width:0;max-width:210px}.bt-floor-composer-model .bt-model-trigger{min-height:30px;padding:4px 7px;max-width:190px}.bt-floor-composer-model .bt-model-provider{display:none}.bt-floor-composer-model .bt-model-name{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@keyframes bt-floor-reveal{from{opacity:.7;transform:translateX(10px)}to{opacity:1;transform:none}}
@media(max-width:1000px){.bt-floor-detail{inset:0 0 0 auto}}
@container bot-floor (max-width:759px){.bt-floor{width:100%;height:auto;min-height:100%;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;padding:18px}.bt-floor-header{position:relative;grid-column:1/-1;height:auto;padding:4px 0 14px;gap:12px;flex-wrap:wrap}.bt-floor-legend{gap:12px;font-size:11px}.bt-floor-meetings{grid-column:1/-1;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.bt-floor-room{position:relative;width:auto;min-height:154px;gap:16px}.bt-floor-room-top strong{max-width:110px}.bt-floor-sessions,.bt-floor-workspace,.bt-floor-reviews{position:relative;inset:auto;width:auto;max-height:320px;grid-column:1/-1}.bt-floor-sessions{order:3}.bt-floor-workspace{min-height:160px}.bt-floor-reviews{order:4}.bt-floor-support{position:relative;inset:auto;grid-column:1/-1;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.bt-floor-support h2{position:static;grid-column:1/-1}.bt-floor-support-room{position:static!important;inset:auto!important;width:auto!important;height:auto;min-height:150px}.bt-floor-support-room[data-space='4'],.bt-floor-support-room[data-space='5']{grid-column:1/-1;min-height:130px}.bt-floor-hint{position:static;grid-column:1/-1;order:5}.bt-floor-detail{position:fixed;inset:0 0 0 auto;z-index:55}.bt-floor-loading,.bt-floor-readonly{position:static;grid-column:1/-1}.bt-floor-room-foot{flex-wrap:wrap}}
@container bot-floor (max-width:759px){.bt-floor-room-wrap{position:relative!important;min-width:0}.bt-floor-room-wrap>.bt-floor-room{width:100%;height:auto}.bt-floor-room-wrap .bt-floor-room-top strong{max-width:calc(100% - 76px)}}
@container bot-floor (max-width:759px){.bt-floor-input{position:relative;inset:auto;width:auto;grid-column:1/-1;order:5}.bt-floor-hint{order:6}}
@container bot-floor (max-width:759px){.bt-floor-input{flex-wrap:wrap;padding:3px 4px 3px 12px}.bt-floor-input textarea{flex-basis:calc(100% - 52px)}.bt-floor-input>span{order:3;max-width:100%;flex-basis:100%;padding:0 4px 4px;white-space:normal;overflow-wrap:anywhere}}
.bt-floor-page{container:bot-floor / inline-size}
@media(prefers-reduced-motion:reduce){.bt-floor-detail{animation:none}.bt-floor-page button{transition:none}}
${REST_ROOM_CSS}
${WORKSPACE_SPACES_CSS}
`
