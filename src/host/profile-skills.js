// Mount the active DSH profile's skills with DSH's own filesystem provider.
// The app launcher identifies its profile; another host without that signal
// cannot safely guess which profile should become process-wide.
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dshHomeOf } from './folders.js'

const PROFILE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

export function sharedSkillDirectories(rt) {
  const entries = rt.ctx.get?.('loader', false)?.entries?.() ?? []
  const directories = new Set()
  for (const entry of entries) {
    if (!entry.fiber || entry.disabled || entry.options.name !== '@deepseek-ai/dsh-skill-filesystem') continue
    const config = entry.fiber.config ?? {}
    for (const directory of config.customSkillDirs ?? []) directories.add(resolve(directory))
    if (config.includeDefaultRoots !== false) directories.add(join(dshHomeOf(config.dshHome ?? rt.dshHome), 'skills'))
  }
  return [...directories]
}

export function install(rt) {
  const name = process.env.DS_BOT_DSH_PROFILE
  if (!PROFILE.test(name ?? '') || !existsSync(join(rt.dshHome, 'profiles', name, 'package.json'))) return
  const dir = join(rt.dshHome, 'profiles', name, 'skills')
  rt.ctx.inject?.({ skills: null }, async ctx => {
    try {
      const { FileSystemSkillProvider } = await import('@deepseek-ai/dsh-skill-filesystem')
      let provider
      ctx.skills.registerProvider(control => {
        provider = new FileSystemSkillProvider(ctx, control, {
          providerName: 'ds-bot-dsh-profile', includeDefaultRoots: false,
          customSkillDirs: [dir], watch: true, watchFollowSymlinks: false,
        })
        rt.invalidateProfileSkills = control.invalidate
        return provider
      })
      ctx.effect(function* () { yield async () => { rt.invalidateProfileSkills = undefined; await provider.dispose() } }, 'ds-bot profile skill watcher')
    } catch (error) {
      rt.warn('ds-bot: DSH profile skills unavailable: %s', error)
    }
  })
}
