import { createElement as h, useRef, useState } from 'react'
import { t } from './i18n.js'

export function TaskConfirmationCard({ item, confirm }) {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const deciding = useRef(false)
  const decide = async decision => {
    if (deciding.current) return
    deciding.current = true
    setBusy(true)
    setError('')
    try {
      await confirm({ room: item.roomId, planId: item.planId, cardId: item.card_id,
        stage: item.stage, terminal: item.terminal, decision, note })
    } catch (failure) {
      deciding.current = false
      setBusy(false)
      setError(failure?.message ?? String(failure))
    }
  }
  return h('article', { className: 'bt-mw-card bt-taskflow-confirm', 'data-card-id': item.card_id },
    h('strong', null, t('Waiting for confirmation')),
    item.subject ? h('div', { className: 'bt-mw-tool' }, item.subject) : null,
    h('div', { className: 'bt-mw-reason' }, `${item.member_name}${item.question ? ` · ${item.question}` : ''}`),
    item.stage === 'after_result' ? h('div', { className: 'bt-taskflow-reviewed-result' },
      h('strong', null, t('Submitted result')), h('pre', null, item.result ?? '')) : null,
    h('div', { className: 'bt-task-confirm-actions' },
      h('input', { value: note, disabled: busy, maxLength: 500, placeholder: t('Optional note'),
        'aria-label': t('Optional note'), onChange: event => setNote(event.target.value) }),
      h('button', { type: 'button', className: 'bt-q-btn', disabled: busy, onClick: () => void decide('reject') }, t('Reject')),
      h('button', { type: 'button', className: 'bt-q-submit', disabled: busy, onClick: () => void decide('approve') }, t('Approve and continue'))),
    error ? h('div', { role: 'alert', className: 'bt-error' }, error) : null)
}
