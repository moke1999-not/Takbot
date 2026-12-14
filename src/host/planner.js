import { readFileSync } from 'node:fs'

export const PLANNER_NAME = 'Planner'
export const PLANNER_AVATAR = {
  shape: 'whale',
  image: `data:image/webp;base64,${readFileSync(new URL('./assets/planner.webp', import.meta.url)).toString('base64')}`,
}

// Upgrade old defaults once; later edits and other Main Bots keep their own identity.
export function migratePlanner(state, config = {}) {
  if (state.plannerStored === true) return false
  const bot = state.bots[state.mainBotIds[0]]
  if (bot) {
    if (config.mainName == null && /^(chief|cheif)$/i.test(bot.name)
      && !Object.values(state.bots).some(other => other.id !== bot.id && other.name?.toLowerCase() === 'planner')) {
      bot.name = PLANNER_NAME
    }
    if (!bot.avatar?.image && (!bot.avatar?.shape || bot.avatar.shape === 'whale')) {
      bot.avatar = { ...PLANNER_AVATAR }
    }
  }
  state.plannerStored = true
  return true
}
