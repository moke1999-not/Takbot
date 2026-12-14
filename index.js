// Tak Bot: a team of long-lived Bots on top of ordinary dsh root Sessions.
// Every Bot is one root Session; the roster, rooms, and the bot-to-bot exchange log live
// in one JSON file under DSH_HOME so they survive restarts without new Session event types.
import { isAbsolute, join } from 'node:path'
import { PLANNER_NAME } from './src/host/planner.js'
import * as diagnostics from './src/host/diagnostics.js'
import * as store from './src/host/store.js'
import * as models from './src/host/models.js'
import * as providers from './src/host/providers.js'
import * as permissions from './src/host/permissions.js'
import * as turns from './src/host/turns.js'
import * as steer from './src/host/steer.js'
import * as handoffs from './src/host/handoffs.js'
import * as requests from './src/host/requests.js'
import * as delivery from './src/host/delivery.js'
import * as roster from './src/host/roster.js'
import * as folders from './src/host/folders.js'
import * as privacy from './src/host/privacy.js'
import * as agents from './src/host/agents.js'
import * as prompt from './src/host/prompt.js'
import * as timeContext from './src/host/time-context.js'
import * as tools from './src/host/tools.js'
import * as chatIndex from './src/host/chat-index.js'
import * as groups from './src/host/groups.js'
import * as ledger from './src/host/ledger.js'
import * as goals from './src/host/goals.js'
import * as taskflow from './src/host/taskflow.js'
import * as approvals from './src/host/approvals.js'
import * as resume from './src/host/resume.js'
import * as memory from './src/host/memory.js'
import * as parts from './src/host/parts.js'
import * as images from './src/host/images.js'
import * as avatarLibrary from './src/host/avatar-library.js'
import * as browser from './src/host/browser.js'
import * as browserPlugins from './src/host/browser-plugins.js'
import * as computer from './src/host/computer/index.js'
import * as secrets from './src/host/secrets.js'
import * as connectors from './src/host/connectors/index.js'
import * as capabilities from './src/host/capabilities.js'
import * as assignedSkills from './src/host/assigned-skills.js'
import * as botProfileDirectories from './src/host/bot-profile-directories.js'
import * as profiles from './src/host/profiles.js'
import * as profileSkills from './src/host/profile-skills.js'
import * as learning from './src/host/learning.js'
import * as schedules from './src/host/schedules.js'
import * as groupSchedules from './src/host/group-schedules.js'
import * as usage from './src/host/usage.js'
import * as update from './src/host/update.js'
import * as dshUpdate from './src/host/dsh-update.js'
import * as thinking from './src/host/thinking.js'
import * as phone from './src/host/phone.js'
import * as restRoom from './src/host/rest-room.js'
import * as workspaceTasks from './src/host/workspace-tasks.js'
import * as workspaceKnowledge from './src/host/workspace-knowledge.js'
import * as channel from './src/host/channel.js'
import * as mobile from './src/host/mobile.js'
import * as feed from './src/host/feed.js'
import * as im from './src/host/im/index.js'
import * as officeSkills from './src/host/office-skills.js'
import * as goalSkills from './src/host/goal-skills.js'
import * as localAgents from './src/host/local-agents/index.js'

export { COLORS } from './src/host/constants.js'

export const name = 'tak-bot-code'
export const inject = ['llm', 'tools', 'systemPrompt', 'sessionController', 'sessions', 'sessionTitle', 'workspaceRegistry', 'connection', 'agents']

// Each module's install(rt) registers its listeners, tools, and effects, and puts on `rt`
// the functions other modules call; they call them through `rt` at run time, never during
// install. Listeners run and tools are listed in registration order, so this order holds:
// usage meters model requests after every listener that rewrites them. privacy checks a
// call before the hooks of tools do, so a closed call never reaches a card they show.
const MODULES = [diagnostics, store, botProfileDirectories, profiles, ledger, models, providers, permissions, turns, steer, handoffs, requests, delivery, roster, folders, privacy, agents, prompt, timeContext, tools, chatIndex, groups, goals, taskflow, approvals, resume, memory, parts, images, avatarLibrary, secrets, connectors, capabilities, assignedSkills, profileSkills, learning, schedules, groupSchedules, browser, browserPlugins, computer, usage, update, dshUpdate, thinking, mobile, feed, phone, im, restRoom, workspaceTasks, workspaceKnowledge, channel, officeSkills, goalSkills, localAgents]

export function apply(ctx, config = {}) {
  createRuntime(ctx, config)
}

export function createRuntime(ctx, config = {}) {
  if (config.taskflowHome != null && (typeof config.taskflowHome !== 'string' || !config.taskflowHome.trim() || !isAbsolute(config.taskflowHome))) {
    throw new TypeError('taskflowHome must be a non-empty absolute directory path')
  }
  const dshHome = folders.dshHomeOf(process.env.DSH_HOME)
  const home = config.home ?? join(dshHome, 'bot')
  const taskflowHome = config.taskflowHome ?? join(config.home ?? dshHome, 'plugin-data', 'hermes-bot-taskflow')
  const rt = {
    ctx,
    config,
    dshHome,
    home,
    taskflowHome,
    statePath: join(home, 'state.json'),
    // The Bot-only tools each module defines; tools.js registers them in each
    // Bot Session's own scope, never globally (see shareBotTools).
    teamTools: [],
    defaults: {
      mainName: config.mainName ?? PLANNER_NAME,
      mainRole: config.mainRole ?? 'Chief of Staff',
    },
  }
  for (const module of MODULES) module.install(rt)
  // A live Agent can be scoped before the last module has added its tools (the memory
  // module starts a load during install): complete the scope now that every tool is in.
  rt.syncScopedTools?.()
  // dsh can load this plugin again in place, its files replaced while it runs: dsh
  // keeps the turns and child agents it had, while this runtime starts with empty
  // maps. Adopt them now, so Stop, the group view and a late child settle still see
  // the work. A fresh start has nothing to adopt.
  void rt.adoptLiveWork?.().catch(error => rt.warn?.('ds-bot: adopting the work still running failed: %s', error))
  return rt
}
