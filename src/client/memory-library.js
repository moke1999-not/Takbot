import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import { hostText, t } from './i18n.js'

// Reads only the selected place; neither browsing nor searching starts a Bot or a model.
export function MemoryLibraryPage({ roster, actions }) {
  const [key, setKey] = useState('team')
  const [query, setQuery] = useState('')
  const [asked, setAsked] = useState('')
  const [pinnedOnly, setPinnedOnly] = useState(true)
  const [view, setView] = useState(null)
  const [places, setPlaces] = useState([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const ticket = useRef(0)
  const writing = useRef(false)
  const alive = useRef(true)
  const load = useCallback(async (offset = 0) => {
    const current = ++ticket.current
    setLoading(true)
    setError('')
    try {
      const next = await actions.memoryLibrary({ key, query: asked, pinnedOnly, offset })
      if (!alive.current || current !== ticket.current) return
      setView(previous => offset && previous?.key === key ? { ...next, entries: [...previous.entries, ...next.entries] } : next)
      setPlaces(next.places)
    } catch (failure) {
      if (alive.current && current === ticket.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      if (alive.current && current === ticket.current) setLoading(false)
    }
  }, [actions, key, asked, pinnedOnly])
  useEffect(() => {
    alive.current = true
    setView(null)
    setNotice('')
    void load()
    return () => { alive.current = false; ++ticket.current }
  }, [load])
  const shown = view?.key === key ? view : null
  const writable = roster.ready && !roster.readOnly && !shown?.readOnly && shown?.enabled === true && !busy && !loading
  const save = async (entry) => {
    if (!writable || writing.current || (!entry && !text.trim())) return
    writing.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      if (entry) await actions.memoryLibraryPin(key, entry)
      else await actions.memoryLibrarySave(key, text.trim())
      if (!alive.current) return
      if (!entry) setText('')
      setNotice(t('Important memory saved. The original stays in this place.'))
      await load()
    } catch (failure) {
      if (alive.current) setError(hostText(failure?.message ?? String(failure)))
    } finally {
      writing.current = false
      if (alive.current) setBusy(false)
    }
  }
  const ownerId = key === 'team' ? roster.mainBotId : key.slice(key.indexOf(':') + 1)
  return h('div', { className: 'bt-memory-library' },
    h('p', { className: 'bt-set-hint' }, t('Keep important decisions, corrections, and constraints here. Relevant memories return at the next authorized task step; originals remain saved.')),
    h('form', { className: 'bt-library-controls', onSubmit: event => { event.preventDefault(); if (!busy) { setAsked(query.trim()); if (asked === query.trim()) void load() } } },
      h('label', null, h('span', null, t('Memory place')),
        h('select', { className: 'bt-select', value: key, disabled: busy || !places.length, onChange: event => { setKey(event.target.value); setText('') } },
          places.length ? places.map(place => h('option', { key: place.key, value: place.key }, `${place.name}${place.private ? ` · ${t('Private')}` : ''}`)) : h('option', { value: key }, t('Team memory')))),
      h('label', { className: 'bt-library-query' }, h('span', null, t('Search memories')),
        h('input', { className: 'bt-input', type: 'search', value: query, maxLength: 120, disabled: busy, onChange: event => setQuery(event.target.value), placeholder: t('Decision, correction, project…') })),
      h('button', { type: 'submit', className: 'bt-soft', disabled: busy || loading }, t('Search'))),
    h('div', { className: 'bt-library-tools' },
      h('label', null, h('input', { type: 'checkbox', checked: pinnedOnly, disabled: busy, onChange: event => setPinnedOnly(event.target.checked) }), t('Important only')),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || loading, onClick: () => void load() }, t('Refresh')),
      ownerId ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openMemory(ownerId) }, t('Memory and change history')) : null),
    shown ? h('p', { className: 'bt-set-hint' },
      t(shown.autoCapture ? 'Automatic capture: on' : 'Automatic capture: off'), ' · ',
      t(shown.autoRecall ? 'Relevant recall: on' : 'Relevant recall: off')) : null,
    error ? h('p', { role: 'alert', className: 'bt-danger' }, error) : null,
    notice ? h('p', { role: 'status' }, notice) : null,
    loading ? h('p', { role: 'status' }, t('Loading…')) : null,
    shown?.enabled === false ? h('p', { role: 'status' }, t('Memory is disabled on this host.')) : null,
    shown?.readOnly || roster.readOnly ? h('p', { role: 'status', className: 'bt-set-hint' }, hostText(shown?.readOnly ?? roster.readOnly)) : null,
    shown?.enabled ? h('section', { className: 'bt-library-results', 'aria-label': t('Saved memories'), 'aria-busy': loading },
      h('p', { className: 'bt-set-hint' }, t('{count} memories found', { count: shown.total })),
      shown.entries.length ? h('ul', { className: 'bt-library-list' }, shown.entries.map(entry => h('li', { key: `${entry.topic ?? ''}:${entry.id}`, 'data-memory-id': entry.id },
        h('div', { className: 'bt-library-entry-head' },
          h('strong', null, t(entry.pinned ? 'Important memory' : 'Saved memory')),
          entry.expired ? h('span', { className: 'bt-tag' }, t('Expired · not recalled')) : null),
        h('p', { className: 'bt-library-text' }, entry.text),
        h('p', { className: 'bt-set-hint' }, [entry.added, entry.by, entry.source, entry.topic].filter(Boolean).join(' · ') || t('Source not recorded')),
        !entry.pinned ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: !writable, onClick: () => void save(entry) }, t('Keep as important')) : null)))
        : h('p', { role: 'status' }, t('No matching memories. Try another place or keyword, or show all memories.')),
      shown.more !== null ? h('button', { type: 'button', className: 'bt-soft', disabled: busy || loading, onClick: () => void load(shown.more) }, t('Load more')) : null) : null,
    h('form', { className: 'bt-library-save', onSubmit: event => { event.preventDefault(); void save() } },
      h('label', null, h('span', null, t('Save an important memory')),
        h('textarea', { className: 'bt-input', value: text, maxLength: 300, rows: 3, disabled: busy || shown?.enabled === false || !!roster.readOnly, onChange: event => setText(event.target.value), placeholder: t('One clear fact, up to 300 characters. No passwords or tokens.') })),
      h('div', { className: 'bt-library-save-foot' }, h('span', { className: 'bt-set-hint' }, t('Saved only in the selected place. Automatic cleanup cannot remove important entries.')),
        h('button', { type: 'submit', className: 'bt-soft', disabled: !writable || !text.trim() }, t(busy ? 'Saving…' : 'Save important memory')))))
}

export const MEMORY_LIBRARY_CSS = `
.bt-memory-library{display:flex;flex-direction:column;gap:16px;min-width:0}.bt-memory-library>p{margin:0}.bt-library-controls{display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap}.bt-memory-library label{display:flex;flex-direction:column;gap:6px;font-size:13px;min-width:0}.bt-library-controls select{max-width:100%;width:100%}.bt-library-controls>label:first-child{flex:1 1 180px;max-width:100%}.bt-library-query{flex:2 1 220px}.bt-library-controls .bt-input{width:100%;min-width:0}.bt-library-tools{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.bt-library-tools>label{flex-direction:row;align-items:center;min-height:44px}.bt-library-tools input{accent-color:var(--bt-accent)}.bt-library-list{list-style:none;margin:0;padding:0}.bt-library-list>li{padding:18px 0;border-block-end:1px solid var(--bt-line)}.bt-library-entry-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:13px}.bt-library-text{white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px;line-height:1.65;margin:8px 0}.bt-library-list .bt-set-hint{overflow-wrap:anywhere}.bt-library-save{display:flex;flex-direction:column;gap:10px;margin-top:8px}.bt-library-save textarea{width:100%;min-height:90px;resize:vertical;font:inherit;line-height:1.5}.bt-library-save-foot{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.bt-library-save-foot .bt-set-hint{flex:1 1 230px}.bt-memory-library button{min-height:40px}.bt-memory-library :is(input,select,textarea):focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}.bt-memory-library textarea::selection,.bt-library-text::selection{background:var(--bt-hover);color:var(--bt-ink)}
`
