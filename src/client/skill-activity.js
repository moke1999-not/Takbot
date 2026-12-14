import { createElement as h } from 'react'
import { CellEmpty } from './cell-empty.js'
import { ChevronDownIcon, MemoryIcon } from './icons.js'
import { t } from './i18n.js'
import { contentText } from './text.js'

const states = {
  loading: 'Loading skill…',
  loaded: 'Skill loaded',
  failed: 'Skill load failed',
  stopped: 'Skill load interrupted',
}

export function SkillCall({ name, state, detail }) {
  const instructions = detail?.trim().replace(/^<skill_content\b[^>]*>\s*|\s*<\/skill_content>$/g, '')
  const expandable = Boolean(instructions)
  const head = h(expandable ? 'summary' : 'div', { className: 'bt-skill-call-head' },
    h('span', { className: 'bt-skill-call-icon' }, h(MemoryIcon)),
    h('span', { className: 'bt-skill-call-label' }, t('Skill call')),
    name ? h('strong', { className: 'bt-skill-call-name', title: name }, name) : null,
    h('span', { className: 'bt-skill-call-state' }, t(states[state])),
    expandable ? h('span', { className: 'bt-skill-call-chevron', 'aria-hidden': true }, h(ChevronDownIcon)) : null)
  return h(expandable ? 'details' : 'div', { className: 'bt-skill-call', 'data-skill-state': state }, head,
    expandable ? h('pre', { className: 'bt-skill-call-body', tabIndex: 0,
      'aria-label': t(state === 'loaded' ? 'Skill instructions' : 'Skill call details') }, instructions) : null)
}

export function SkillContextCell({ node }) {
  const source = node?.data?.source
  if (source?.kind !== 'skill-invocation' || typeof source.name !== 'string' || !source.name) return h(CellEmpty)
  return h(SkillCall, { name: source.name, state: 'loaded', detail: contentText(node.data.content) })
}

export function SkillCallSummary({ names, by }) {
  const skills = [...new Set(names ?? [])]
  if (!skills.length) return null
  const label = by ? t('Skill calls by {name}', { name: by }) : t('Skill calls')
  const namesText = skills.join(' · ')
  return h('span', { className: 'bt-skill-call-summary', title: label + ' · ' + namesText },
    h(MemoryIcon),
    h('span', { className: 'bt-skill-call-summary-label' }, label),
    h('span', { className: 'bt-skill-call-summary-names' }, namesText))
}

export const SKILL_ACTIVITY_CSS = `
.bt-skill-call{--bt-skill-state-color:var(--bt-ink-2);box-sizing:border-box;width:fit-content;max-width:min(100%,460px);min-width:0;margin:2px 0;border:1px solid var(--bt-line-2);border-inline-start:2px solid var(--bt-skill-state-color);border-radius:6px;background:var(--bt-card);color:var(--bt-ink);font:12px/16px var(--bt-font)}
.bt-skill-call[open]{width:min(100%,460px)}
.bt-skill-call[data-skill-state=loading]{--bt-skill-state-color:color-mix(in srgb,var(--bt-accent) 65%,var(--bt-ink))}
.bt-skill-call[data-skill-state=loaded]{--bt-skill-state-color:color-mix(in srgb,var(--bt-green) 54%,var(--bt-ink))}
.bt-skill-call[data-skill-state=failed]{--bt-skill-state-color:color-mix(in srgb,var(--bt-danger) 64%,var(--bt-ink))}
.bt-skill-call-head{display:flex;align-items:center;gap:5px;min-width:0;padding:3px 6px}
summary.bt-skill-call-head{cursor:pointer;list-style:none}
summary.bt-skill-call-head::-webkit-details-marker{display:none}
summary.bt-skill-call-head:hover{background:var(--bt-hover)}
.bt-skill-call-head:focus-visible,.bt-skill-call-body:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-skill-call-icon{display:flex;flex:none;color:var(--bt-skill-state-color)}
.bt-skill-call-icon svg,.bt-skill-call-chevron svg{width:13px;height:13px}
.bt-skill-call-label{flex:none;color:var(--bt-ink-2);font-size:11px;font-weight:600}
.bt-skill-call-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:650}
.bt-skill-call[open] .bt-skill-call-name{white-space:normal;overflow-wrap:anywhere}
.bt-skill-call-state{flex:none;box-sizing:border-box;max-width:48%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 4px;border-radius:4px;background:color-mix(in srgb,var(--bt-skill-state-color) 9%,var(--bt-card));color:var(--bt-skill-state-color);font-size:11px;font-weight:600;line-height:16px}
.bt-skill-call-chevron{display:flex;flex:none;color:var(--bt-ink-2)}
.bt-skill-call[open] .bt-skill-call-chevron{transform:rotate(180deg)}
.bt-skill-call-body{box-sizing:border-box;max-height:220px;margin:0;padding:8px 10px;border-top:1px solid var(--bt-line);overflow:auto;overscroll-behavior:contain;color:var(--bt-ink);font:12px/18px var(--bt-font);white-space:pre-wrap;overflow-wrap:anywhere}
.bt-skill-call-summary{position:relative;display:inline-flex;align-items:center;gap:4px;box-sizing:border-box;max-width:100%;min-width:0;padding:0 4px;border-radius:4px;background:color-mix(in srgb,var(--bt-accent) 8%,var(--bt-card));color:var(--bt-ink-2);font-size:11px;line-height:16px}
.bt-skill-call-summary svg{width:12px;height:12px;flex:none;color:var(--bt-accent)}
.bt-skill-call-summary-label{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.bt-skill-call-summary-names{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
`
