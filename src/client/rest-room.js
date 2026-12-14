import { createElement as h } from 'react'
import { restRoomStatus } from './workspace-copy.js'
import { t } from './i18n.js'

export function RestRoom({ roster, actions }) {
  const records = roster.bots.filter(bot => bot.restRoom).map(bot => ({ bot, record: bot.restRoom }))
  return h('div', { className: 'bt-rest-room', 'data-rest-room': true },
    h('p', null, t('Group administrators or the chief dispatcher detect looping or stalled work and move the Bot here. The Host captures the source context automatically.')),
    h('p', null, t('This page observes live cases. Diagnosis never approves or restarts the original task. Case actions belong to the administrator or chief dispatcher.')),
    h('h3', null, t('Live rest room records')),
    !roster.ready ? h('p', { role: 'status' }, t('Loading…'))
      : !records.length ? h('p', { role: 'status' }, t('No rest room records yet.')) : null,
    records.map(({ bot, record }) => h('article', { key: record.id, className: 'bt-rest-record', 'data-rest-case': record.id, 'data-rest-status': record.status },
      h('div', { className: 'bt-rest-record-head' }, h('strong', null, bot.name), h('span', { role: 'status' }, t(restRoomStatus(record.status)))),
      h('dl', { className: 'bt-rest-meta' },
        h('div', null, h('dt', null, t('Source meeting room')), h('dd', null, roster.roomsById[record.roomId]?.name ?? record.roomId)),
        record.detectedBy ? h('div', null, h('dt', null, t('Detected by')), h('dd', null, roster.byId[record.detectedBy]?.name ?? record.detectedBy)) : null,
        record.source ? h('div', null, h('dt', null, t('Original task')), h('dd', { className: 'bt-rest-text' }, [record.source.planId, record.source.cardId, record.source.attemptId].filter(Boolean).join(' / ') || record.source.sessionId || '—')) : null),
      record.reason ? h('p', { className: 'bt-rest-text' }, record.reason) : null,
      h('h4', null, t('Automatically captured problem')),
      h('p', { className: 'bt-rest-text' }, record.problem),
      h('p', null, t(record.status === 'returned' ? 'Isolation released. Nothing is restarted automatically.'
        : 'The Bot remains isolated. Only the group administrator or chief dispatcher can manage this case.')),
      record.error ? h('p', { role: 'alert', className: 'bt-rest-error' }, record.error) : null,
      record.report ? h('dl', { className: 'bt-rest-report' },
        [['cause', 'Loop cause'], ['nextStep', 'Next step'], ['stopCondition', 'Stop condition']].map(([key, label]) =>
          h('div', { key }, h('dt', null, t(label)), h('dd', { className: 'bt-rest-text' }, record.report[key])))) : null,
      h('div', { className: 'bt-rest-actions' },
        h('button', { type: 'button', className: 'bt-floor-link', disabled: !roster.roomsById[record.roomId],
          onClick: () => actions.openWorkspaceRoom(record.roomId) }, t('Open group chat'))))))
}

export const REST_ROOM_CSS = `
.bt-rest-room{min-width:0}.bt-rest-room h3{font-size:16px;margin:24px 0 10px}.bt-rest-room h4{font-size:14px;margin:20px 0 8px}.bt-rest-record{padding:20px 0;border-top:1px solid var(--bt-line)}.bt-rest-record-head{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px}.bt-rest-record-head span{font-size:13px;color:var(--bt-ink-2)}.bt-rest-text{white-space:pre-wrap;overflow-wrap:anywhere;max-width:75ch}.bt-rest-meta,.bt-rest-report{margin:14px 0;font-size:14px}.bt-rest-meta>div,.bt-rest-report>div{margin:10px 0}.bt-rest-meta dt,.bt-rest-report dt{font-weight:600}.bt-rest-meta dd,.bt-rest-report dd{margin:4px 0;color:var(--bt-ink-2)}.bt-rest-actions{display:flex;flex-wrap:wrap;gap:8px}.bt-rest-room .bt-rest-error{color:var(--bt-red,var(--bt-ink))}
`
