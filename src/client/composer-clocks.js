import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DEFAULT_TURN_CLOCK_STYLE, turnClockStyleOf } from '../shared/turn-clock-style.js'
import { useTurnFacts } from './btw.js'
import { clockDuration, composerTurnClock } from './composer-clock-model.js'
import { t } from './i18n.js'

export function TurnClockView({ running, value, style, image, preview = false }) {
  const timer = preview ? {} : { 'data-clock': 'turn', role: 'timer', 'aria-live': 'off', 'aria-label': t('Turn duration') }
  const orbit = style === DEFAULT_TURN_CLOCK_STYLE || style === 'custom'
  return h('span', { className: 'bt-composer-clock-part', title: preview ? undefined : t(running ? 'Current turn running' : 'Last turn duration') },
    style === 'text' ? null : h('span', { className: 'bt-composer-clock-ring', 'data-orbit': orbit || undefined,
      'data-spin': style === 'ring' || undefined, 'aria-hidden': true,
      style: style === 'custom' && image ? { '--bt-turn-orbit-image': `url("${image}")` } : undefined }),
    h('span', null, t('Turn')),
    h('span', { className: 'bt-composer-clock-value', ...timer }, value))
}

export function ComposerClockView({ clock, entered, now, style = DEFAULT_TURN_CLOCK_STYLE, image }) {
  return h('span', { className: 'bt-composer-clocks', role: 'group', 'aria-label': t('Conversation timers'), 'data-running': clock.running || undefined },
    h(TurnClockView, { running: clock.running, value: clockDuration(clock.start, clock.running ? now : clock.end), style, image }),
    h('span', { className: 'bt-composer-clock-dot', 'aria-hidden': true }, '·'),
    h('span', { className: 'bt-composer-clock-part', title: t('Time since entering this conversation') },
      h('span', null, t('Focus')),
      h('span', { className: 'bt-composer-clock-value', 'data-clock': 'focus', role: 'timer', 'aria-live': 'off', 'aria-label': t('Conversation focus duration') }, clockDuration(entered, now))))
}

function SessionClocks({ sessionId, actions, useUi, useSessionStatus, useWork, useRoster }) {
  const facts = useTurnFacts(sessionId, actions)
  const running = useSessionStatus(map => map.get(sessionId)?.running === true)
  const hostStart = useWork(work => work.turns?.[sessionId])
  const entered = useUi(state => state.visits?.[sessionId]?.entered)
  const style = useRoster(state => turnClockStyleOf(state.prefs))
  const image = useRoster(state => state.prefs?.turnClockImage)
  const [now, setNow] = useState(Date.now)
  const [host, setHost] = useState(null)
  const anchor = useRef(null)
  useLayoutEffect(() => {
    // DSH hides input.right's standard-controls parent while activity expands.
    // Keep this read-only status in the same native trailing row, outside it.
    setHost(anchor.current?.closest('[data-composer-card]')?.querySelector('[class*="_trailing"]') ?? null)
  }, [])
  useEffect(() => {
    let timer
    const tick = () => {
      const time = Date.now()
      setNow(time)
      timer = setTimeout(tick, 1000 - time % 1000)
    }
    tick()
    return () => clearTimeout(timer)
  }, [])
  const clock = composerTurnClock(facts, running, hostStart)
  return h(Fragment, null,
    h('span', { ref: anchor, hidden: true, 'data-bt-clock-anchor': true }),
    host ? createPortal(h(ComposerClockView, { clock, entered, now, style, image }), host) : null)
}

export function ComposerClocks(props) {
  return props.sessionId === undefined ? null : h(SessionClocks, { ...props, key: props.sessionId })
}
