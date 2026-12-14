import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { escapeText, isModelInvocable } from '@deepseek-ai/dsh-skill'
import { taskMessageOf } from '../shared/taskflow-message.js'
import { REPLY_KIND, SOURCE_KIND } from './constants.js'
import { BotState } from './taskflow/state.js'

const CONTEXT = 'ds-bot-skill-recommendations'
const MAX_CANDIDATES = 4
const segmenter = new Intl.Segmenter('und', { granularity: 'word' })
const ignoredTerms = new Set([
  'about', 'also', 'and', 'for', 'from', 'have', 'into', 'task', 'that', 'the', 'this', 'tool', 'use', 'using', 'when', 'with',
  'skill', 'workflow', 'what', 'does', '相关', '使用', '功能', '任务', '技能', '流程', '需要',
])

function terms(text) {
  const words = Array.from(segmenter.segment(String(text ?? '').normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')), part => part.segment)
  return words.map(word => /^[a-z]{3,}[^siu]s$/.test(word) ? word.slice(0, -1) : word)
    .filter(word => word.length >= 2 && /\p{L}/u.test(word) && !ignoredTerms.has(word))
}

function recommend(skills, task, bot) {
  const work = new Set(terms(task.slice(0, 4000)))
  if (!work.size) return []
  const role = new Set(terms(`${bot.role ?? ''} ${bot.instructions ?? ''}`.slice(0, 1200)))
  return skills.filter(skill => skill.name !== 'taskflow' && isModelInvocable(skill)).flatMap(skill => {
    const name = terms(skill.name)
    const descriptions = new Set(terms(`${skill.description} ${skill.whenToUse ?? ''}`.slice(0, 1000)))
    const nameMatches = name.length > 0 && name.every(word => work.has(word))
    const matches = [...descriptions].filter(word => work.has(word))
    const roleMatches = [...descriptions].filter(word => role.has(word)).length
    if (!nameMatches && matches.length < 2 && !(matches.length === 1 && roleMatches >= 2)) return []
    const score = (nameMatches ? 5 : 0) + 2 * matches.length + Math.min(roleMatches, 3)
    return [{ skill, score }]
  }).sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))
    .slice(0, MAX_CANDIDATES).map(row => row.skill)
}

function taskFrom(message, caller) {
  const source = message.source
  if (source?.kind === 'taskflow') {
    const assignment = taskMessageOf(message)
    if (source.roomId !== caller.roomId || assignment?.to?.id !== caller.botId
      || !['assigned', 'reminded'].includes(assignment.event)) return null
    return typeof assignment.goal === 'string' ? assignment.goal : ''
  }
  if (source?.kind !== 'user' && source?.kind !== REPLY_KIND
    && !(source?.kind === SOURCE_KIND && source.roomId === caller.roomId
      && !source.handoff && (['relay', 'post'].includes(source.form) || source.role === 'room'))) return null
  const content = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
  if (source.role !== 'room') return content
  const marker = /(?:^|\n)This round so far[^\n]*:\n/.exec(content)
  if (!marker) return ''
  const transcript = content.slice(marker.index + marker[0].length).split('\n\n', 1)[0].trim()
  if (!transcript || transcript === 'Nothing new in this round since your last message.') return ''
  return transcript.replace(/^(?:User|[^:\n]{1,80}):\s*/gm, '').trim()
}

function recommendationText(skills) {
  if (!skills.length) return ''
  return [
    'Before starting the current task, check these matching skills. Load each one that directly applies with the `skill` tool, then follow its instructions while doing the work. Do not load unrelated skills; continue normally if none fit.',
    ...skills.map(skill => `- \`${skill.name}\`: ${escapeText(skill.description.replace(/\s+/g, ' ').slice(0, 220))}`),
  ].join('\n')
}

export function install(rt) {
  const { ctx } = rt
  const state = new BotState(rt)
  const requests = new WeakMap()
  let registry
  const callerOf = agent => state.callerOf(agent?.session?.id)
  const matchesCaller = (entry, caller) => entry?.botId === caller.botId && entry.roomId === caller.roomId

  ctx.inject({ skills: null }, scope => {
    registry = scope.skills
    scope.effect(() => () => { registry = undefined })
  })
  ctx.effect(() => ctx.systemPrompt.context({
    name: CONTEXT, order: 640, required: true, interpolate: false,
    text: ({ agent }) => {
      const entry = requests.get(agent)
      const caller = registry && callerOf(agent)
      return caller && matchesCaller(entry, caller) ? entry.text : ''
    },
  }), CONTEXT)
  ctx.on('agent/pre-step', async function recommendTaskSkills({ agent, turn, step, messages = [], signal }, next) {
    const decision = await next()
    if (decision.kind === 'reject' || signal?.aborted || !registry) return decision
    await rt.load()
    const caller = callerOf(agent)
    if (!caller || signal?.aborted) return decision
    const previous = requests.get(agent)
    const incoming = messages.map(message => taskFrom(message, caller)).filter(text => text !== null).at(-1)
    const task = incoming ?? (matchesCaller(previous, caller) && previous.turn === turn ? previous.task : '')
    const request = { botId: caller.botId, roomId: caller.roomId, turn, task, text: '',
      injected: previous?.injected === true && incoming === null && previous.turn === turn }
    requests.set(agent, request)
    if (!task || step !== 1 || request.injected || !ctx.tools?.get?.('skill', agent)) return decision

    try {
      const cwd = await ctx.get?.('workingDirectory')?.ensure(agent, signal)
      const skills = await registry.list({ scope: agent, cwd, signal })
      if (signal?.aborted || requests.get(agent) !== request) return decision
      const text = recommendationText(recommend(skills, task, caller.bot))
      if (!text) return decision
      request.text = text
      request.injected = true
      return { ...decision, messages: [...decision.messages, createUserMessage({
        content: [{ type: 'text', text: '' }], source: { kind: 'runtime-context', name: CONTEXT },
      })] }
    } catch (error) {
      if (!signal?.aborted) rt.warn('ds-bot: could not recommend skills: %s', error)
    }
    return decision
  })
}
