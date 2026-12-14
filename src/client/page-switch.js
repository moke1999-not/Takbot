import { createElement as h } from 'react'
import { t } from './i18n.js'

function ModeIcon({ mode }) {
  return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    mode === 'agent'
      ? [h('rect', { key: 'box', x: 2.5, y: 3.5, width: 19, height: 17, rx: 4 }), h('path', { key: 'line', d: 'm5 8 5 4-5 4M13 16h6' })]
      : [h('rect', { key: 'box', x: 4, y: 6, width: 16, height: 14, rx: 5 }), h('path', { key: 'line', d: 'M12 3v3M9 3h6M4 11H2M22 11h-2M7 20v1M17 20v1M8 11v2M16 11v2M9 16h6' })])
}

export function PageSwitch({ wide = true, useSurface, actions }) {
  const mode = useSurface(value => value.mode)
  const select = next => {
    actions.setSurface(next)
    // The two modes mount different sidebars; restore keyboard focus on the new one.
    globalThis.requestAnimationFrame?.(() => {
      const target = [...document.querySelectorAll(`.bt-page-switch button[data-page-mode="${next}"]`)].find(node => node.getClientRects().length)
      target?.focus({ preventScroll: true })
    })
  }
  return h('div', { className: 'bt-page-switch', role: 'group', 'aria-label': `${t('Agent')} / ${t('Bot workspace')}`, 'data-mode': mode, 'data-wide': String(wide), onKeyDown: event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
    select(event.key === 'Home' ? 'agent' : event.key === 'End' ? 'bot' : mode === 'agent' ? 'bot' : 'agent')
  } },
  h('span', { className: 'bt-page-switch-indicator', 'aria-hidden': true }),
  ['agent', 'bot'].map(next => h('button', { key: next, type: 'button', className: 'bt-page-switch-button', 'data-page-mode': next, 'aria-pressed': mode === next,
    'aria-label': t(next === 'agent' ? 'Classic Agent mode' : 'Bot workspace'), title: t(next === 'agent' ? 'Classic Agent mode' : 'Bot workspace'), onClick: () => select(next) },
  h(ModeIcon, { mode: next }), wide ? h('span', { className: 'bt-page-switch-label' }, t(next === 'agent' ? 'Agent' : 'Bot')) : null)))
}

export const PAGE_SWITCH_CSS = `
.bt-page-switch-seat{margin:6px 10px;flex:none;min-width:0}
.bt-agent-session-actions{display:flex;flex-direction:column;gap:6px;width:100%;min-width:0}
.bt-agent-session-actions>.bt-page-switch-seat{margin:0;width:100%}
.bt-agent-session-actions .bt-page-switch{max-width:none}
html[data-windows-titlebar] .bt-agent-session-actions[data-wide=false]>.bt-page-switch-seat{display:none}
.bt-page-switch{position:relative;isolation:isolate;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4px;padding:4px;border:1px solid var(--dsw-alias-border-l3,#dce4f1);border-radius:13px;background:var(--dsw-alias-interactive-bg-hover,#e9eef8);font:13px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;box-sizing:border-box;min-width:0;max-width:320px;width:100%}
.bt-page-switch-indicator{position:absolute;left:4px;top:4px;bottom:4px;width:calc((100% - 12px)/2);background:var(--dsw-alias-button-elevated-fill,#fff);border:1px solid var(--dsw-alias-border-l3,#dbe3f2);border-radius:9px;box-shadow:0 2px 5px rgb(22 44 84 / 7%);transition:transform 260ms cubic-bezier(.16,1,.3,1),background 180ms,border-color 180ms;pointer-events:none;z-index:-1}
.bt-page-switch[data-mode=bot] .bt-page-switch-indicator{transform:translateX(calc(100% + 4px));background:#315ee8;border-color:#315ee8}
.bt-page-switch>.bt-page-switch-button{appearance:none;position:relative;display:flex;align-items:center;justify-content:center;gap:7px;width:100%;height:auto;max-width:none;min-width:0;min-height:44px;margin:0;padding:8px 5px;box-sizing:border-box;background:transparent;border:0;border-radius:9px;color:var(--dsw-alias-label-secondary,#596b87);font:inherit;font-weight:560;white-space:nowrap;text-indent:0;letter-spacing:normal;overflow:visible;cursor:pointer}
.bt-page-switch>button:hover{background:rgb(49 94 232 / 7%)}
.bt-page-switch>button[aria-pressed=true]{color:var(--dsw-alias-label-primary,#17253f)}
.bt-page-switch[data-mode=bot]>button[aria-pressed=true]{color:#fff}
.bt-page-switch>button:focus-visible{outline:2px solid #315ee8;outline-offset:1px}
.bt-page-switch>button:active{transform:translateY(1px)}
.bt-page-switch>.bt-page-switch-button>svg{display:block;position:static;height:17px;width:17px;min-width:17px;max-width:none;flex:0 0 17px;margin:0;padding:0;transform:none}
.bt-page-switch>.bt-page-switch-button>.bt-page-switch-label{display:block;position:static;width:auto;max-width:none;min-width:0;height:auto;flex:0 0 auto;margin:0;padding:0;font:inherit;line-height:inherit;white-space:nowrap;overflow:visible;text-overflow:clip;text-indent:0;transform:none}
.bt-page-switch[data-wide=false]{grid-template-columns:minmax(0,1fr);grid-template-rows:repeat(2,minmax(0,1fr));max-width:56px}
.bt-page-switch[data-wide=false] .bt-page-switch-indicator{width:auto;right:4px;height:calc((100% - 12px)/2);bottom:auto}
.bt-page-switch[data-wide=false][data-mode=bot] .bt-page-switch-indicator{transform:translateY(calc(100% + 4px))}
.bt-rail .bt-page-switch-seat{margin:4px}
@media(prefers-reduced-motion:reduce){.bt-page-switch-indicator{transition:none}}
`
