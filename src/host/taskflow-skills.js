import { readFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), 'skills', 'taskflow')
const LOCATOR = join(DIRECTORY, 'SKILL.md')
const PROVIDER = 'ds-bot-taskflow'
const description = 'Use before taskflow work when coordinating a Tak Bot group with dependency plans, task submissions, verification and acceptance. For each task, load every skill whose description directly matches the assigned objective before acting; apply only relevant instructions within the card scope.'

export function taskflowProvider() {
  const item = {
    name: 'taskflow', description,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: PROVIDER, source: 'bundled', rank: 550,
    resourceBase: { kind: 'directory', path: DIRECTORY.split(sep).join('/') },
    locator: LOCATOR,
  }
  return {
    name: PROVIDER,
    list: async () => [item],
    get: async () => ({ ...item, content: readFileSync(LOCATOR, 'utf8').replace(/^---[\s\S]*?---\s*/, '').trim() }),
  }
}

export function install(rt) {
  rt.ctx.inject?.({ skills: null }, ctx => ctx.skills.registerProvider(() => taskflowProvider()))
}
