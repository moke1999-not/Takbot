import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const OWNER = '.tak-bot-owner'
const RETIRED = '.retired'
const PROVIDER = 'ds-bot-private-profile'

const escapeChar = char => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`
const pathKey = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)

export function profileFolderName(name) {
  let folder = name.replace(/[%<>:"/\\|?*\u0000-\u001f]/gu, escapeChar).replace(/[. ]+$/u, tail => Array.from(tail, escapeChar).join(''))
  if (/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(folder) || folder.toLowerCase() === RETIRED) {
    folder = escapeChar(folder[0]) + folder.slice(1)
  }
  return folder
}

function entryAt(path) {
  return lstatSync(path, { throwIfNoEntry: false })
}

function checkDirectory(path) {
  const stat = entryAt(path)
  if (!stat) return false
  if (!stat.isDirectory() || stat.isSymbolicLink() || pathKey(realpathSync(path)) !== pathKey(path)) {
    throw new Error(`Bot profile directory is not a local folder: ${path}`)
  }
  return true
}

function makeDirectory(path) {
  if (!checkDirectory(path)) mkdirSync(path)
  checkDirectory(path)
}

function ownerOf(folder) {
  const marker = join(folder, OWNER)
  const stat = entryAt(marker)
  if (!stat) return undefined
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024) throw new Error(`Invalid Bot profile owner: ${folder}`)
  return readFileSync(marker, 'utf8')
}

export function install(rt) {
  const configured = rt.config?.botProfilesRoot
  if (configured !== undefined && (typeof configured !== 'string' || !isAbsolute(configured))) {
    throw new TypeError('botProfilesRoot must be an absolute directory path')
  }
  const root = configured ?? (process.versions.electron ? join(dirname(realpathSync(process.execPath)), 'profile') : undefined)
  if (!root) return
  rt.botProfilesRoot = root
  const folderOf = name => join(root, profileFolderName(name))
  const errors = new Map()

  function ensureBotProfile(bot) {
    try {
      makeDirectory(root)
      const folder = folderOf(bot.name)
      if (Object.values(rt.state.bots).some(other => other.id !== bot.id && pathKey(folderOf(other.name)) === pathKey(folder))) {
        throw new Error(`Bot profile directory is already assigned: ${folder}`)
      }
      const exists = checkDirectory(folder)
      const owner = exists ? ownerOf(folder) : undefined
      if (owner !== undefined && owner !== bot.id) {
        if (rt.botOf(owner)) throw new Error(`Bot profile directory is already assigned: ${folder}`)
        const retired = join(root, RETIRED)
        makeDirectory(retired)
        const archive = join(retired, `${profileFolderName(bot.name)}-${randomUUID()}`)
        renameSync(folder, archive)
      }
      if (!checkDirectory(folder)) {
        // Recover a folder moved just before a Bot rename was saved.
        const previous = readdirSync(root, { withFileTypes: true }).find(entry => entry.name !== RETIRED && entry.isDirectory() &&
          checkDirectory(join(root, entry.name)) && ownerOf(join(root, entry.name)) === bot.id)
        if (previous) renameSync(join(root, previous.name), folder)
        else makeDirectory(folder)
      }
      const marker = join(folder, OWNER)
      if (ownerOf(folder) === undefined) writeFileSync(marker, bot.id, { flag: 'wx' })
      const skills = join(folder, 'skills')
      makeDirectory(skills)
      errors.delete(bot.id)
      return skills
    } catch (error) {
      errors.set(bot.id, error.message)
      throw error
    }
  }

  function moveBotProfile(bot, name) {
    if (name === bot.name) return
    const from = dirname(ensureBotProfile(bot))
    const to = folderOf(name)
    if (checkDirectory(to) && pathKey(from) !== pathKey(to)) throw new Error(`Bot profile directory already exists: ${to}`)
    renameSync(from, to)
  }

  function botProfileSkillDirectory(bot) {
    if (!bot) return undefined
    try {
      const folder = folderOf(bot.name)
      const skills = join(folder, 'skills')
      if (checkDirectory(root) && checkDirectory(folder) && ownerOf(folder) === bot.id && checkDirectory(skills)) return skills
    } catch (error) {
      errors.set(bot.id, error.message)
    }
    return undefined
  }

  function botProfileSkillPlugin(bot, sessionId, directory) {
    return {
      name: PROVIDER,
      inject: ['skills'],
      async apply(ctx) {
        const { FileSystemSkillProvider } = await import('@deepseek-ai/dsh-skill-filesystem')
        const active = () => rt.isBotSession(sessionId) && rt.selfOf(sessionId) === bot.id && botProfileSkillDirectory(bot) === directory
        const within = candidate => {
          const path = candidate.locator?.path
          if (typeof path !== 'string') return false
          try {
            const inside = relative(directory, realpathSync(path))
            return inside !== '' && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside) &&
              entryAt(path)?.isFile() && pathKey(path) === pathKey(realpathSync(path))
          } catch { return false }
        }
        let provider
        ctx.skills.registerProvider(control => {
          provider = new FileSystemSkillProvider(ctx, control, {
            providerName: PROVIDER, includeDefaultRoots: false, customSkillDirs: [directory], watch: true, watchFollowSymlinks: false,
            // Windows native watchers keep the Bot directory open during rename.
            watchUsePolling: process.platform === 'win32',
          })
          return {
            name: PROVIDER,
            async list(options) {
              if (!active()) return []
              const result = await provider.list(options)
              if (!active()) return []
              return Array.isArray(result) ? result.filter(within) : { ...result, candidates: result.candidates.filter(within) }
            },
            async get(candidate, options) {
              if (!active() || !within(candidate)) return undefined
              const definition = await provider.get(candidate, options)
              return active() && within(candidate) ? definition : undefined
            },
          }
        })
        ctx.effect(function* () { yield () => provider.dispose() }, 'ds-bot private profile skill watcher')
      },
    }
  }

  Object.assign(rt, {
    ensureBotProfile, moveBotProfile, botProfileSkillDirectory, botProfileSkillPlugin,
    prepareBotProfiles() {
      for (const bot of Object.values(rt.state.bots)) {
        try { ensureBotProfile(bot) } catch (error) { rt.warn('ds-bot: profile for %s could not be prepared: %s', bot.name, error.message) }
      }
    },
    botProfileDirectoryView(bot) {
      const directory = botProfileSkillDirectory(bot)
      return { directory: directory ?? null, error: errors.get(bot.id) ?? null }
    },
  })
}
