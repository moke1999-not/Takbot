import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { call } from './api.js'
import { t, dateLocale } from './i18n.js'
import { BotAvatar } from './mark.js'
import { layoutTimeline, currentTimeline } from './timeline-model.js'
import { TIMELINE_CSS } from './timeline-style.js'

export { TIMELINE_CSS }
const labels = { dispatching: 'Dispatching', running: 'Running', done: 'Completed', submitted: 'Awaiting acceptance',
  failed: 'Failed', cancelled: 'Cancelled', stopping: 'Stopping task', unknown: 'Status uncertain', returned: 'Returned to admin' }
const signs = { failed: '×', done: '✓', submitted: '◷', cancelled: '−', returned: '↩', unknown: '?' }
const button = (label, onClick, props) => h('button', { type: 'button', onClick, ...props }, label)
const clock = at => new Date(at * 1000).toLocaleTimeString(dateLocale(), { hour12: false })
const portrait = (bot, size) => h(BotAvatar, { bot, size, badge: false, live: false })
const mark = state => (signs[state] ?? '●') + ' ' + t(labels[state])

export function TimelineButton({ roomId, className = 'bt-soft bt-soft-sm' }) {
  const [open, setOpen] = useState(false)
  if (!roomId) return null
  return h(Fragment, null, button(t('Task timeline'), () => setOpen(true), { className, 'aria-haspopup': 'dialog' }),
    open ? createPortal(h(TimelineDialog, { key: roomId, roomId, close: () => setOpen(false) }), document.body) : null)
}

function TimelineDialog({ roomId, close }) {
  const ref = useRef(null)
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer
    async function load() {
      try {
        const next = await call('task-timeline', { roomId }, signal)
        if (signal.aborted) return
        if (next.roomId !== roomId) throw new Error(t('No taskflow plans yet.'))
        setError('')
        setData(next)
      } catch (failure) {
        if (signal.aborted) return
        setData(null)
        setError(failure.message)
      }
      timer = setTimeout(load, 2000)
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [roomId])
  return h('dialog', { ref, className: 'bt-tl', 'aria-label': t('Task timeline'),
    onKeyDown: event => event.stopPropagation(), onCancel: event => { event.preventDefault(); close() },
    onClick: event => { event.stopPropagation(); if (event.target === ref.current) close() } },
  h('div', { className: 'bt-tl-shell' },
    h('div', { className: 'bt-tl-head' }, h('strong', null, t('Task timeline')),
      !error ? h('small', null, t('Live · refreshes every 2 seconds')) : null,
      button('×', close, { 'aria-label': t('Close'), className: 'bt-tl-close' })),
    error ? h('div', { role: 'alert', className: 'bt-tl-message' }, error) : null,
    data?.plan ? h(TimelineView, { key: data.plan.id, data })
      : !error ? h('div', { className: 'bt-tl-message', role: 'status' }, t(data ? 'No taskflow plans yet.' : 'Loading…')) : null))
}

function TimelineView({ data }) {
  const [detail, setDetail] = useState(null)
  const { plan, members, name } = data
  const { branches, time } = currentTimeline(plan)
  const member = id => members[id] ?? { id, name: id }
  const run = branches.find(item => item.key === detail)
  const count = branches.filter(item => item.end == null).length
  return h(Fragment, null,
    h('div', { className: 'bt-tl-summary' }, h('b', { title: plan.goal }, name, ' / ', plan.goal || plan.id),
      h('span', null, t('Admin main line')), h('span', null, t('Bot branches'), ' · ', t('{count} active', { count }))),
    h(Chart, { branches, member, admin: member(plan.admin), time, live: plan.end == null, inspect: setDetail }),
    run ? h(RunDetails, { run, bot: member(run.member), close: () => setDetail(null) }) : null)
}

function RunDetails({ run, bot, close }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const node = ref.current
    node.showModal()
    return () => node.close()
  }, [])
  return h('dialog', { ref, className: 'bt-tl-info', 'aria-label': t('Task details'), 'data-state': run.state,
    onCancel: event => { event.preventDefault(); event.stopPropagation(); close() },
    onClick: event => { event.stopPropagation(); if (event.target === ref.current) close() } },
  h('div', null, h('div', { className: 'bt-tl-head' }, portrait(bot, 36), h('strong', null, bot.name),
    h('small', null, t('Attempt {count}', { count: run.attempt })), button('×', close, { 'aria-label': t('Close'), className: 'bt-tl-close' })),
  h('div', { className: 'bt-tl-message' }, h('b', null, run.goal),
    h('p', null, clock(run.start), ' · ', mark(run.state)),
    run.note ? h('p', null, run.note) : null,
    run.end != null ? h('strong', null, clock(run.end), ' · ', t('Returned to admin')) : null)))
}

function Chart({ branches, member, admin, time, live, inspect }) {
  const ref = useRef(null)
  const [width, setWidth] = useState(900)
  useLayoutEffect(() => {
    const box = ref.current
    const observer = new ResizeObserver(() => setWidth(box.clientWidth))
    observer.observe(box)
    return () => observer.disconnect()
  }, [])
  const graph = layoutTimeline(branches, width)
  const { spans, base, last, origin, compact, cardWidth, size } = graph
  const point = (pos, offset = 0) => [base + offset, pos]
  const place = (pos, offset) => { const [left, top] = point(pos, offset); return { left, top } }
  const circle = (pos, offset, r, fill, stroke) => {
    const [cx, cy] = point(pos, offset)
    return h('circle', { cx, cy, r, fill, stroke, strokeWidth: 2 })
  }
  const face = 'var(--bt-card)', main = 'var(--tl-main)'
  useLayoutEffect(() => {
    const box = ref.current
    const overflow = box.scrollHeight - box.clientHeight
    box.scrollTop = overflow > origin ? overflow : 0
  }, [spans.length, last, origin, width])
  function path({ start, end, offset, track, run }) {
    const bend = 28
    const curve = (y, a, b) => 'C' + point(y + bend / 2, a) + ' ' + point(y + bend / 2, b) + ' ' + point(y + bend, b)
    let d = 'M' + point(start) + curve(start, 0, offset)
    const lane = end < start + size + bend ? offset : track
    if (lane !== offset) {
      const y = start + size - bend
      d += 'L' + point(y, offset) + curve(y, offset, lane)
    }
    if (run.end == null) return d + 'L' + point(end, lane)
    return d + 'L' + point(end - bend, lane) + curve(end - bend, lane, 0)
  }
  return h('div', { ref, className: 'bt-tl-scroll', tabIndex: 0, role: 'region', 'aria-label': t('Task timeline') },
    h('div', { className: 'bt-tl-plot', 'data-compact': compact ? '' : undefined, style: { width, height: graph.height } },
      h('svg', { width: graph.width, height: graph.height, 'aria-hidden': true },
        h('path', { d: 'M' + point(origin) + 'L' + point(last), stroke: main, strokeWidth: 5 }),
        ...spans.map(span => h('g', { key: span.run.key, 'data-state': span.run.state, onClick: () => inspect(span.run.key) },
          h('path', { d: path(span), fill: 'none', stroke: face, strokeWidth: 7 }),
          h('path', { d: path(span), fill: 'none', stroke: 'var(--tone)', strokeWidth: 3 }),
          circle(span.start, 0, 5, face, main),
          span.run.end == null ? circle(span.end, span.track, 9, face, 'var(--tone)') : null,
          circle(span.end, span.run.end == null ? span.track : 0, span.run.end == null ? 5 : 12, 'var(--tone)', face),
          span.run.end != null ? h('text', { x: point(span.end)[0], y: point(span.end)[1], textAnchor: 'middle', dominantBaseline: 'central', fill: face, fontSize: 16, fontWeight: 700 }, signs[span.run.state]) : null)),
        circle(last, 0, 8, main, face)),
      h('div', { className: 'bt-tl-admin', style: place(origin, 0) }, portrait(admin, 46), h('b', { title: admin.name }, admin.name)),
      h('small', { className: 'bt-tl-now', style: place(last + 22, 0) }, live ? t('Now') : clock(time)),
      !spans.length ? h('div', { className: 'bt-tl-empty' }, t('No Bot assignments yet.')) : null,
      ...spans.map(({ run, label, offset }) => {
        const bot = member(run.member)
        return button(h(Fragment, null, portrait(bot, compact ? 26 : 34), h('span', null,
          h('b', null, bot.name), h('small', null, mark(run.state)), h('span', null, run.goal),
          h('time', null, clock(run.start), run.end == null ? ' ↓' : ' ↩ ' + clock(run.end)))), () => inspect(run.key), {
          key: run.key, title: bot.name + ' · ' + run.goal, className: 'bt-tl-task', 'data-state': run.state,
          'aria-haspopup': 'dialog', style: { ...place(label, offset), width: cardWidth },
        })
      })))
}
