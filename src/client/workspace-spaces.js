import { createElement as h, useEffect, useRef, useState } from 'react'
import { t } from './i18n.js'

const STATUS = { draft: 'Draft', approved: 'Approved', rejected: 'Declined', observed: 'Observed error', unassigned: 'Awaiting replay assignment', assigned: 'Replay in progress', completed: 'Replay completed' }
const KINDS = { skills: 'Group skills', candidates: 'Skill candidates', insights: 'Plan insights', errors: 'Error records' }

export function WorkspaceKnowledge({ kind, rooms, roster, actions }) {
  const [roomId, setRoom] = useState(rooms[0]?.id ?? '')
  const selectedRoom = rooms.find(room => room.id === roomId)?.id ?? rooms[0]?.id ?? ''
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [offset, setOffset] = useState(0)
  const [id, setId] = useState(null)
  const [revision, refresh] = useState(0)
  const [view, setView] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const ticket = useRef(0)
  useEffect(() => {
    const current = ++ticket.current
    setView(null); setError('')
    if (!selectedRoom) { setBusy(false); return undefined }
    setBusy(true)
    void Promise.resolve().then(() => actions.workspaceKnowledge({ roomId: selectedRoom, kind, query: search, offset, ...(id ? { id } : {}) }))
      .then(next => {
        if (current !== ticket.current) return
        if (next?.roomId !== selectedRoom || next.kind !== kind || !Array.isArray(next.entries) || (id && (next.entries.length !== 1 || next.entries[0].id !== id))) throw new Error(t('Knowledge response did not match the selected record.'))
        setView(next)
      }).catch(failure => { if (current === ticket.current) setError(failure?.message ?? String(failure)) })
      .finally(() => { if (current === ticket.current) setBusy(false) })
    return () => { ticket.current++ }
  }, [selectedRoom, kind, search, offset, id, revision])
  const reset = () => { setOffset(0); setId(null) }
  const person = value => roster.byId?.[value]?.name ?? value
  return h('section', { className: 'bt-space-knowledge', 'aria-label': t(KINDS[kind]), 'aria-busy': busy },
    h('h3', null, t(KINDS[kind])),
    rooms.length ? h('label', { className: 'bt-space-field' }, t('Group chat'),
      h('select', { className: 'bt-select', value: selectedRoom, onChange: event => { setRoom(event.target.value); reset() } }, rooms.map(room => h('option', { key: room.id, value: room.id }, room.name)))) : h('p', null, t('No group chats yet.')),
    selectedRoom ? h('form', { className: 'bt-space-search', onSubmit: event => { event.preventDefault(); setSearch(query.trim()); reset(); refresh(value => value + 1) } },
      h('label', { className: 'bt-space-field' }, t('Search records'), h('input', { className: 'bt-input', value: query, maxLength: 120, onChange: event => setQuery(event.target.value) })),
      h('button', { type: 'submit', className: 'bt-floor-link', disabled: busy }, t('Search')),
      h('button', { type: 'button', className: 'bt-floor-link', disabled: busy, onClick: () => refresh(value => value + 1) }, t('Refresh'))) : null,
    busy ? h('p', { role: 'status' }, t('Loading…')) : null,
    error ? h('div', { role: 'alert' }, h('p', null, error), h('button', { type: 'button', className: 'bt-floor-link', onClick: () => refresh(value => value + 1) }, t('Retry'))) : null,
    id ? h('button', { type: 'button', className: 'bt-floor-link', onClick: () => setId(null) }, t('Back to records')) : null,
    view?.available === false ? h('p', { role: 'status' }, t('No knowledge archive yet. Complete group tasks to collect real records.')) : null,
    view?.available && !view.entries.length ? h('p', { role: 'status' }, t('No matching records.')) : null,
    view?.entries.map(entry => h('article', { key: entry.id, className: 'bt-space-record', 'data-knowledge-record': entry.id },
      h('h4', null, id ? entry.title : h('button', { type: 'button', className: 'bt-floor-link', onClick: () => setId(entry.id) }, entry.title)),
      h('p', null, [entry.tier ? t({ normal: 'Ordinary', excellent: 'Excellent', premium: 'Premium' }[entry.tier] ?? entry.tier) : '', entry.status ? t(STATUS[entry.status] ?? entry.status) : '', ...(entry.tags ?? [])].filter(Boolean).join(' · ')),
      entry.sourceBot ? h('p', null, `${t('Source Bot')}: ${person(entry.sourceBot)}`) : null,
      Number.isFinite(entry.occurrences) ? h('p', null, `${t('Occurrences')}: ${entry.occurrences}`) : null,
      entry.testerBot ? h('p', null, `${t('Replay Bot')}: ${person(entry.testerBot)}`) : null,
      Number.isFinite(entry.at) ? h('time', null, new Date(entry.at * 1000).toLocaleString()) : null,
      h('p', { className: 'bt-floor-task-text' }, entry.text),
      entry.errorText ? h('div', null, h('h4', null, t('Error evidence')), h('p', { className: 'bt-floor-task-text' }, entry.errorText)) : null,
      entry.method ? h('div', null, h('h4', null, t('Replay result')), h('p', { className: 'bt-floor-task-text' }, entry.method)) : null,
      entry.botReview ? h('p', null, `${t('Bot review')}: ${entry.botReview}`) : null,
      entry.ownerReview ? h('p', null, `${t('Human review')}: ${entry.ownerReview}`) : null,
      entry.sourceIds?.length ? h('p', { className: 'bt-floor-task-text' }, `${t('Source records')}: ${entry.sourceIds.join(', ')}`) : null,
      entry.sources?.map(source => h('details', { key: source.id }, h('summary', null, [source.id, person(source.member)].filter(Boolean).join(' · ')),
        h('p', { className: 'bt-floor-task-text' }, source.text), source.errorText ? h('p', { className: 'bt-floor-task-text' }, source.errorText) : null)),
      entry.planId ? h('p', { className: 'bt-floor-task-text' }, `${t('Original task')}: ${entry.planId}${entry.cardId ? ` / ${entry.cardId}` : ''}`) : null)),
    view?.available && !id ? h('nav', { className: 'bt-space-paging', 'aria-label': t('Record pages') },
      h('button', { type: 'button', className: 'bt-floor-link', disabled: busy || offset === 0, onClick: () => setOffset(value => Math.max(0, value - 30)) }, t('Previous')),
      h('span', null, t('{count} records', { count: view.total })),
      h('button', { type: 'button', className: 'bt-floor-link', disabled: busy || view.more === null || view.more === undefined, onClick: () => setOffset(view.more) }, t('Next'))) : null,
    selectedRoom ? h('div', { className: 'bt-space-paging' },
      h('button', { type: 'button', className: 'bt-floor-link', onClick: () => actions.openWorkspaceRoom(selectedRoom) }, t('Open group chat')),
      h('button', { type: 'button', className: 'bt-floor-link', onClick: () => actions.openWorkspaceRoom(selectedRoom, true) }, t('Open task flow'))) : null,
    h('p', null, t('This view is read-only. Proposals, replay assignments and approvals stay in the original group workflow.')))
}

export function WorkspaceBrainstorm({ rooms, roster, actions }) {
  const [roomId, setRoom] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [sent, setSent] = useState(false)
  const flight = useRef(false)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const submit = async event => {
    event.preventDefault()
    const room = rooms.find(item => item.id === roomId)
    if (flight.current || roster.readOnly || !room || !text.trim() || text.trim().length > 12000) return
    flight.current = true; setBusy(true); setError(''); setSent(false)
    try {
      await actions.send(room.id, text.trim())
      if (alive.current) { setText(''); setSent(true) }
    } catch (failure) { if (alive.current) setError(failure?.message ?? String(failure)) }
    finally { flight.current = false; if (alive.current) setBusy(false) }
  }
  return h('div', { className: 'bt-space-brainstorm' },
    h('p', null, t('Choose an existing group to brainstorm, or create a group with the Bots you want. Nothing is sent automatically.')),
    h('form', { onSubmit: submit, 'aria-busy': busy },
      h('label', { className: 'bt-space-field' }, t('Discussion group'), h('select', { className: 'bt-select', value: rooms.some(room => room.id === roomId) ? roomId : '', disabled: busy || !!roster.readOnly, onChange: event => { setRoom(event.target.value); setSent(false) } },
        h('option', { value: '', disabled: true }, t('Choose group chat')), rooms.map(room => h('option', { key: room.id, value: room.id }, room.name)))),
      h('label', { className: 'bt-space-field' }, t('Discussion topic'), h('textarea', { className: 'bt-input', rows: 4, maxLength: 12000, value: text, disabled: busy || !!roster.readOnly, onChange: event => { setText(event.target.value); setSent(false) } })),
      h('p', null, t('Sending posts this topic to the selected group and may start its Bots. It does not broadcast or create a group.')),
      h('button', { type: 'submit', className: 'bt-floor-primary', disabled: busy || !!roster.readOnly || !rooms.some(room => room.id === roomId) || !text.trim() }, t(busy ? 'Sending…' : 'Send topic to group'))),
    error ? h('p', { role: 'alert' }, error) : null,
    sent ? h('p', { role: 'status' }, t('Topic sent to the selected group.')) : null,
    h('div', { className: 'bt-floor-detail-list' }, rooms.map(room => h('button', { key: room.id, type: 'button', className: 'bt-floor-detail-row', onClick: () => actions.openWorkspaceRoom(room.id) }, room.name))),
    h('button', { type: 'button', className: 'bt-floor-link', disabled: !!roster.readOnly, onClick: () => actions.openNewChat('group') }, t('Create group chat')))
}

export const WORKSPACE_SPACES_CSS = `
.bt-space-field{display:flex;flex-direction:column;gap:7px;font-size:13px;margin:12px 0;min-width:0}.bt-space-field input,.bt-space-field select,.bt-space-field textarea{width:100%;min-width:0;max-width:100%;box-sizing:border-box}.bt-space-search{display:flex;align-items:flex-end;gap:4px;flex-wrap:wrap}.bt-space-search label{flex:1 1 180px}.bt-space-search button{margin-bottom:12px}.bt-space-record{padding:16px 0;border-bottom:1px solid var(--bt-line);overflow-wrap:anywhere}.bt-space-record h4{margin:0 0 8px;font-size:14px}.bt-space-record h4 button{padding:0;text-align:left;font:inherit}.bt-space-record time{font-size:12px;color:var(--bt-ink-2)}.bt-space-record details{margin:12px 0}.bt-space-record summary{cursor:pointer;font-size:13px}.bt-space-paging{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin:12px 0;font-size:13px}.bt-space-knowledge{min-width:0}.bt-space-knowledge h3{font-size:15px;margin:20px 0 12px}.bt-space-brainstorm textarea{resize:vertical;min-height:90px}
`
