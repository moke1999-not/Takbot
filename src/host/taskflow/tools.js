/**
 * Model-facing tools for Tak Bot's native taskflow.
 *
 * The tools join Tak Bot's own scoped teamTools catalog. Identity comes from
 * the live roster's Session ownership; tool arguments never carry caller identity.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { SchedulerError, digest } from './scheduler.js'
import { contentDigest, readPublishedSkill } from './publication.js'
import { skillTags, tagsDigest, QUALITY_KEYS } from './skill-lifecycle.js'
import { taskflowRoomEnabled } from './monitor.js'
import { projectScope } from './project-scope.js'
import { recoveringWorker, returnInterruptedFailure, validInterruptionReminder } from './interruption.js'
import { ErrorCases } from './error-cases.js'
import { defineTool } from '@deepseek-ai/dsh-tools'

const OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: String(value) }],
}

const GROUP = { type: 'string', description: 'Exact group chat name; optional inside that group' }
const PLAN = { type: 'string', description: 'Plan id; defaults to the current plan of this group' }
const CARD = { type: 'string', required: true, description: 'Card id from the plan' }
const STATUS = { type: 'string', enum: ['settled', 'failed', 'scope_mismatch'], description: 'settled (default), failed, or scope_mismatch to hold the card for the administrator' }
const PROJECT_FIT = { type: 'string', description: 'For a project card, name the current deliverable or acceptance check and explain how this work or result satisfies it' }
const SKILL_TAGS = { type: 'array', items: { type: 'string' }, description: '分类标签，例如设计-UI、设计-网页、设计-图像、设计-电商图像、代码-前端；自动补齐父类，可按任务扩展。' }
const REFLECTION_HEADINGS = ['做了什么', '为什么这么做', '要在下次任务中做的更好我需要什么']
const ERROR_HEADINGS = ['发生了什么', '为什么发生', '下次怎么避免']
const LEGACY_ERROR_HEADING = '里面的错误怎么避免'
const SKILL_HEADINGS = ['适用场景', '能力提升目标', '执行步骤', '验收方法']
const CAPABILITY_GUIDANCE = '按任务确定能力目标和验收方法。代码可看交付效率、实现简洁度和验证成功率；UI 按场景选择简洁、信息丰富或强调视觉表现，并用该场景的需求验收。其他任务按实际用途设定目标，有对照证据时写明改进，避免承诺未验证的提升。'
const REFLECTION_TEXT = { type: 'string', required: true,
  description: '依次写三个非空 Markdown 二级标题：做了什么、为什么这么做、要在下次任务中做的更好我需要什么。围绕具体判断、证据和核验方法写。错误另填 errorText。' }
const ERROR_TEXT = { type: 'string',
  description: '真实错误或弯路的独立复盘。依次写三个非空 Markdown 二级标题：发生了什么、为什么发生、下次怎么避免。无实际错误时省略此字段。' }

function markdownSections(value) {
  const headings = [...value.matchAll(/^##[ \t]+(.+?)[ \t]*\r?$/gm)]
  return headings.map((heading, index) => ({ title: heading[1], start: heading.index,
    body: value.slice(heading.index + heading[0].length, headings[index + 1]?.index ?? value.length).trim() }))
}

function reflectionText(body, expected = REFLECTION_HEADINGS) {
  const value = typeof body === 'string' ? body.trim() : ''
  const sections = markdownSections(value)
  if (sections.length !== expected.length || sections[0]?.start !== 0
    || sections.some((section, index) => section.title !== expected[index] || !section.body)) {
    throw new SchedulerError('invalid_reflection_format', '请依次填写非空 Markdown 二级标题：' + expected.join('、'))
  }
  return value
}

function reflectionFingerprint(body) {
  const sections = markdownSections(body).filter(section => section.title !== LEGACY_ERROR_HEADING)
    .map(({ body }) => body.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''))
  return sections.map(section => {
    const grams = new Set()
    for (let i = 0; i + 3 <= section.length; i++) grams.add(section.slice(i, i + 3))
    return { section, grams }
  })
}

function duplicateReflection(left, right) {
  if (left.length !== right.length) return false
  let common = 0
  let total = 0
  let exact = true
  for (const [index, a] of left.entries()) {
    const b = right[index]
    if (a.section === b.section) {
      common += a.grams.size
      total += 2 * a.grams.size
      continue
    }
    exact = false
    const size = a.grams.size + b.grams.size
    let shared = 0
    for (const gram of a.grams) if (b.grams.has(gram)) shared++
    if (!size || 2 * shared < 0.55 * size) return false
    common += shared
    total += size
  }
  return exact || (total >= 60 && 2 * common >= 0.85 * total)
}

const TOOLS = [
  {
    name: 'taskflow_board', audience: 'leader',
    description: '主理公告栏：list 查看主理区的审查、验收和异常处理，以及原执行卡的唯一领取人 recipient。approve 放行前必须确认原卡领取人，在 recipientId 填该卡的 recipient.id。放行后只有指定执行 Bot 可以自动领取。publish 将原计划待办置为待审；enqueue 追加原卡。比较目标、产物、冲突和失败/返工循环后再 review 放行或挂起；用 cancel 逐卡取消并保留依据。reason 写真实依据，snapshot 填目标卡最新 decisionSnapshot。',
    parameters: { group: GROUP, planId: PLAN,
      action: { type: 'string', required: true, enum: ['publish','list','enqueue','review_assist','review','cancel'] },
      cardId: { type: 'string' }, snapshot: { type: 'string' }, reason: { type: 'string' },
      decision: { type: 'string', enum: ['approve','hold'] }, projectFit: PROJECT_FIT,
      recipientId: { type: 'string', description: 'Required when approving. Use the original recipient.id unless reassignable is true, then select a current group executor from taskflow_members.' },
      children: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        id: { type: 'string', required: true }, member: { type: 'string', required: true }, goal: { type: 'string', required: true },
        dependencies: { type: 'array', required: true, items: { type: 'string' } },
        confirm: { type: 'string', description: 'Optional owner confirmation question before dispatch (<=500 chars)' },
      } } },
      testRequiredCards: { type: 'array', items: { type: 'string' }, description: 'New cards requiring a trusted test before acceptance' },
      testChecks: { type: 'object', additionalProperties: true, description: 'Map each test-required card id to {command, workdir}' },
    },
    handler: (service, args, exec) => service.boardAction(args, exec),
  },
  {
    name: 'taskflow_members',
    audience: 'leader',
    description: '主理用：查看本群成员、角色、模型和群管理员。拆分任务前先看它，按分工派活；能力标签不等于 Bot 真有对应工具或权限。',
    parameters: { group: GROUP },
    handler: (service, args, exec) => service.members(args, exec),
  },
  {
    name: 'taskflow_plan',
    audience: 'leader',
    description: '主理用：把群主这次的需求拆成有序依赖图（1–32 张卡），写入公告板待审。只有必须等前一步完成才能开始的子任务才写 dependencies，互不依赖的留空。member 填群成员名字或 id，不能派给自己。可选 confirm 写清该卡开始前群主必须确认什么，可选 testRequiredCards + testChecks 为该卡配置独立验收测试。',
    parameters: {
      group: GROUP,
      planId: { type: 'string', description: 'Optional plan id; a UUID is generated when omitted' },
      goal: { type: 'string', required: true, description: 'The overall goal of this plan' },
      children: {
        type: 'array', required: true,
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            id: { type: 'string' },
            member: { type: 'string' },
            goal: { type: 'string' },
            dependencies: { type: 'array', items: { type: 'string' } },
            confirm: { type: 'string', description: 'Optional owner confirmation question for this card (<=500 chars)' },
          },
        },
      },
      concurrency: { type: 'integer', description: '1–6 cards in flight, default 3' },
      retryLimit: { type: 'integer', description: '0–5 retries per card, default 1' },
      confirmRequired: { type: 'boolean', description: 'Require the principal to confirm every card before acceptance' },
      testRequiredCards: { type: 'array', items: { type: 'string' }, description: 'Cards that require a trusted test before acceptance' },
      testChecks: { type: 'object', additionalProperties: true, description: 'Map card id to {command, workdir}; workdir must be an existing absolute directory' },
      workdir: { type: 'string', description: 'Optional absolute working directory shown to executors' },
    },
    handler: (service, args, exec) => service.plan(args, exec, { onBoard: true }),
  },
  {
    name: 'taskflow_dispatch',
    audience: 'leader',
    description: '主理用：按依赖和并发派出所有就绪卡。派工实际在群里 @ 执行 Bot；无依赖的卡同时执行，有依赖的等前置验收后自动释放。同一成员同时最多一张卡。',
    parameters: { group: GROUP, planId: PLAN },
    handler: (service, args, exec) => service.dispatch(args, exec),
  },
  {
    name: 'taskflow_remind',
    audience: 'leader',
    description: '主理用：在本群 @ 原卡执行者，从当前尝试继续未提交的卡。仅用于已派工、无提报的卡；先查 taskflow_results。每卡每次尝试五分钟内最多提醒一次。',
    parameters: { planId: PLAN, cardId: CARD, note: { type: 'string', description: '可选的继续要求（最多 500 字）' } },
    handler: (service, args, exec) => service.remind(args, exec),
  },
  {
    name: 'taskflow_plans',
    audience: 'leader',
    description: '主理用：列出本群最近最多20个正式计划及其目标和状态，核对近期后续任务；不包含更早历史。',
    parameters: { group: GROUP },
    handler: (service, args, exec) => service.plans(args, exec),
  },
  {
    name: 'taskflow_status',
    audience: 'any',
    description: '读取本群当前任务流计划：卡片状态、依赖、就绪卡、并发和等待确认项。',
    parameters: { group: GROUP, planId: PLAN },
    handler: (service, args, exec) => service.status(args, exec),
  },
  {
    name: 'taskflow_results',
    audience: 'any',
    description: '读取每张卡的真实提报、验收证据、测试与确认状态，以及全卡验收后的完成快照。主理人据此逐卡验收。',
    parameters: { group: GROUP, planId: PLAN },
    handler: (service, args, exec) => service.results(args, exec),
  },
  {
    name: 'taskflow_accept',
    audience: 'leader',
    description: '主理用：验收一张已提报的卡。证据由宿主按提报内容计算 sha256，无需手填；验收后自动释放后继卡。测试未通过或确认门未批准时会被拒绝。',
    parameters: { group: GROUP, planId: PLAN, cardId: CARD, projectFit: PROJECT_FIT },
    handler: (service, args, exec) => service.accept(args, exec),
  },
  {
    name: 'taskflow_reject',
    audience: 'leader',
    description: '主理用：打回一张已提报的卡，写清原因；卡回到待派工，重新派给同一执行者。',
    parameters: { group: GROUP, planId: PLAN, cardId: CARD, reason: { type: 'string', required: true } },
    handler: (service, args, exec) => service.reject(args, exec),
  },
  {
    name: 'taskflow_retry',
    audience: 'leader',
    description: '主理用：重试失败卡，或决定崩溃后状态 unknown 的卡的处置（retry 重新派工 / fail 记为失败）。重试受 retryLimit 约束。',
    parameters: { group: GROUP, planId: PLAN, cardId: CARD, decision: { type: 'string', enum: ['retry', 'fail'] } },
    handler: (service, args, exec) => service.retry(args, exec),
  },
  {
    name: 'taskflow_verify',
    audience: 'leader',
    description: '主理用：对已提报且配置了测试的卡运行独立测试命令。必须先由用户逐次批准准确命令和工作目录；拒绝则不准入、不执行。仅 exit_code=0 且无 error 记为 passed。',
    parameters: { group: GROUP, planId: PLAN, cardId: CARD },
    handler: (service, args, exec) => service.verify(args, exec),
  },
  {
    name: 'taskflow_confirm',
    audience: 'leader',
    description: '主理用：对等待确认门的卡请求用户批准 approve 或 reject 决定。审批绑定当前提报；用户拒绝则不写入决定，重试后需重新确认。',
    parameters: {
      group: GROUP, planId: PLAN, cardId: CARD,
      decision: { type: 'string', required: true, enum: ['approve', 'reject'] },
      note: { type: 'string' },
    },
    handler: (service, args, exec) => service.confirm(args, exec),
  },
  {
    name: 'taskflow_submit',
    audience: 'member',
    description: '执行 Bot 用：提交自己卡的结果。planId、cardId、attempt 使用本次派工消息中的值。旧首次派工未注明 attempt 时可省略。settled 表示完成，failed 表示失败。任务偏离项目或范围不明时，先停止工作，用 scope_mismatch 和具体冲突挂起原卡，交群管理员确认。',
    parameters: {
      group: GROUP, planId: PLAN, cardId: CARD, attempt: { type: 'integer' }, status: STATUS,
      result: { type: 'string', required: true, description: '完整结果和核验证据，供主理逐卡验收。' },
      summary: { type: 'string', description: '完成时用一两句第一人称写清你实际做了什么和交付了什么，显示在原群结果卡开头。只写适合群内公开的事实，最多 600 字。失败或挂起时省略。' },
    },
    handler: (service, args, exec) => service.submit(args, exec),
  },
  {
    name: 'taskflow_finish',
    audience: 'leader',
    description: '主理用：完成当前计划。全部保留卡必须验收；公告板有已取消卡时必须写 cancellationSummary 说明取消范围及剩余成果如何满足目标，取消不算验收，不给取消卡奖励。全卡取消时应取消计划。快照与证据由宿主计算并 CAS 校验。',
    parameters: { group: GROUP, planId: PLAN, cancellationSummary: { type: 'string' } },
    handler: (service, args, exec) => service.finish(args, exec),
  },
  {
    name: 'taskflow_cancel',
    audience: 'leader',
    description: '主理用：计划确定做不下去时取消。未验收卡取消，已验收保留；reason 写清原因并随后在群里告诉群主。',
    parameters: { group: GROUP, planId: PLAN, reason: { type: 'string', required: true } },
    handler: (service, args, exec) => service.cancel(args, exec),
  },
  {
    name: 'taskflow_sleep_note',
    audience: 'member',
    description: '执行 Bot 用：整份计划验收收尾后为自己的卡写心得。项目阶段还须等总验收。有真实错误或弯路时另填 errorText。收到 note_duplicate 后按本卡实际判断、证据和核验方法重写。真实心得可替换自动占位。',
    parameters: { group: GROUP, planId: PLAN, cardId: CARD, text: REFLECTION_TEXT, errorText: ERROR_TEXT },
    handler: async (service, args, exec) => {
      const result = service.sleepNote(args, exec)
      return { ...result, notification: await service.notifySavedNote(args, exec, result.note) }
    },
  },
  {
    name: 'taskflow_sleep_pending',
    audience: 'leader',
    description: '主理用：验收收尾后查看待写心得的卡、心得草稿和独立错误复盘。项目阶段还须等总验收。',
    parameters: { group: GROUP, planId: PLAN },
    handler: (service, args, exec) => service.sleepPending(args, exec),
  },
  {
    name: 'taskflow_sleep_consolidate',
    audience: 'leader',
    description: '主理用：按做法、原因、需要汇总去重，保留事实和来源。若卡片有 errorText 或旧心得有错误段，另用 errorText 汇总真实错误和预防办法，标明来源卡片。两种正文各最多 12000 字节。全卡验收、心得齐备后才消费草稿，重复同样内容幂等。',
    parameters: { group: GROUP, planId: PLAN, title: { type: 'string', required: true }, text: REFLECTION_TEXT, errorText: ERROR_TEXT },
    handler: (service, args, exec) => service.sleepConsolidate(args, exec),
  },
  {
    name: 'taskflow_memory_search',
    audience: 'member',
    description: '在当前群的隐藏索引里搜索重要节点；返回关键词和摘要，不显示其他群内容。先搜索，再按精确关键词打开。',
    parameters: { query: { type: 'string', required: true } },
    handler: (service, args, exec) => service.memorySearch(args, exec),
  },
  {
    name: 'taskflow_memory_open',
    audience: 'member',
    description: '按当前群隐藏索引中搜索出的精确关键词打开原始节点内容；归档明细清理后只显示标记过的摘要。',
    parameters: { keyword: { type: 'string', required: true } },
    handler: (service, args, exec) => service.memoryOpen(args, exec),
  },
  {
    name: 'taskflow_skill_insights', audience: 'leader',
    description: '主理分页查看当前群可用于指定等级技能提案的来源和占用状态。',
    parameters: { tier: { type: 'string', enum: ['normal', 'excellent', 'premium'], required: true }, offset: { type: 'integer' } },
    handler: (service, args, exec) => service.skillInsights(args, exec),
  },
  {
    name: 'taskflow_skill_propose_method', audience: 'leader',
    description: '主理预览十个同群来源，先界定采用方法后要提升的具体能力。对照适用条件、步骤和验证结果，选出支持同一可复用方法及其目标的来源，并比较已有技能。证据充分且确有可复用价值时才确认草稿，仍需双审。' + CAPABILITY_GUIDANCE,
    parameters: { tier: { type: 'string', enum: ['normal', 'excellent', 'premium'], required: true },
      title: { type: 'string', required: true }, previewDigest: { type: 'string' }, candidateId: { type: 'string' },
      sources: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
        id: { type: 'string', required: true }, step: { type: 'string', required: true }, validation: { type: 'string', required: true },
      } } } }, handler: (service, args, exec) => service.skillProposeMethod(args, exec),
  },
  {
    name: 'taskflow_skill_candidates', audience: 'leader',
    description: '查看当前群待审核技能草稿、等级和独立来源。仅当前主理可见，不会自动装备。',
    parameters: {}, handler: (service, args, exec) => service.skillCandidates(args, exec),
  },
  {
    name: 'taskflow_skill_review', audience: 'leader',
    description: '当前主理 Bot 对照十个来源审核草稿。确认方法能在指定场景提升具体能力，且有相应验收依据后再批准。随后提交正式正文并请求人工审核。' + CAPABILITY_GUIDANCE,
    parameters: { id: { type: 'string', required: true }, approved: { type: 'boolean', required: true } },
    handler: (service, args, exec) => service.skillReview(args, exec),
  },
  {
    name: 'taskflow_skill_consolidate', audience: 'leader',
    description: 'Bot 审核通过后提交去重正文及真实用途标签，向群主展示正文、来源与标签请求人工审核；同意后才晋升。' + CAPABILITY_GUIDANCE,
    parameters: { id: { type: 'string', required: true }, text: { type: 'string', required: true,
      description: '至少包含四个非空 Markdown 二级标题：适用场景、能力提升目标、执行步骤、验收方法。可另写前提、错误预防与适用边界。' }, tags: { ...SKILL_TAGS, required: true } },
    handler: (service, args, exec) => service.skillConsolidate(args, exec),
  },
  {
    name: 'taskflow_skill_publish', audience: 'leader',
    description: '将本群已双审技能发布到跨群共享库；宿主展示准确正文并请求人工批准后才发布。',
    parameters: { id: { type: 'string', required: true } },
    handler: (service, args, exec) => service.skillPublish(args, exec),
  },
  {
    name: 'taskflow_skill_unpublish', audience: 'leader',
    description: '撤回本群技能的跨群共享；之后的检索、精确打开和模型请求均重新检查权限。',
    parameters: { id: { type: 'string', required: true } },
    handler: (service, args, exec) => service.skillUnpublish(args, exec),
  },
  {
    name: 'taskflow_skill_level', audience: 'member',
    description: '查看当前群自身的已计分计划数与 Bot 等级；整个计划成功完成才给执行 Bot 计分，同一计划每个执行 Bot 最多一次，普通阶段加 0.1 级，优良及精品阶段加 0.01 级。',
    parameters: {}, handler: (service, args, exec) => service.skillLevel(args, exec),
  },
  {
    name: 'taskflow_skill_search', audience: 'member',
    description: '按分类标签及关键词搜索符合本群/等级权限的已审核技能；大类涵盖细类，返回标签、评分和待遗忘状态。待遗忘仍可用，淘汰不可用。先搜索再打开。',
    parameters: { query: { type: 'string' }, tags: SKILL_TAGS },
    handler: (service, args, exec) => service.skillSearch(args, exec),
  },
  {
    name: 'taskflow_skill_open', audience: 'member',
    description: '在当前群按 ID 打开已审核且符合自身等级的技能正文。',
    parameters: { id: { type: 'string', required: true } },
    handler: (service, args, exec) => service.skillOpen(args, exec),
  },
  {
    name: 'taskflow_skill_score', audience: 'leader',
    description: '当前主理查看本群普通、优良技能到期的五天评分窗口；精品技能免评分且不会自动遗忘或淘汰。无参数返回待评分正文/调用频次。提交cycleId及六项ratings，每项score只能0或0.5并附正文依据/缺失说明：scope适用场景、inputs输入前提、steps执行步骤、validation验收、prevention错误预防、boundaries边界。宿主统计频次2分+质量3分。低于3首次待遗忘仍可用，下一独立五天周期仍低于3则淘汰删除自有文件；不许编造调用或质量依据。',
    parameters: { cycleId: { type: 'string' }, ratings: { type: 'object', additionalProperties: false,
      properties: Object.fromEntries(QUALITY_KEYS.map(key => [key, { type: 'object', required: true, additionalProperties: false,
        properties: { score: { type: 'number', enum: [0, 0.5], required: true }, evidence: { type: 'string', required: true } } }])) } },
    handler: (service, args, exec) => service.skillScore(args, exec),
  },
  {
    name: 'taskflow_error_cases', audience: 'leader',
    description: '管理员查看本群重点错误错题集。相似错误只按同一 Bot 的心得 errorText 归并；2 次标重点，3 次生成题集。',
    parameters: { group: GROUP }, handler: (service, args, exec) => service.errorCasesList(args, exec),
  },
  {
    name: 'taskflow_error_assign_test', audience: 'leader',
    description: '管理员把已达三次的错题集交给本群另一 Bot 做最小复现/验证测试，不能分配给原犯错 Bot；如需换人，须先取消上一个测试计划。',
    parameters: { group: GROUP, id: { type: 'string', required: true }, member: { type: 'string', required: true } },
    handler: (service, args, exec) => service.errorAssignTest(args, exec),
  },
  {
    name: 'taskflow_error_answer', audience: 'leader',
    description: '管理员在最小测试计划已完成、测试卡已验收后，将该卡实际方法固化为真题集并交给原 Bot。',
    parameters: { group: GROUP, id: { type: 'string', required: true } },
    handler: (service, args, exec) => service.errorAnswer(args, exec),
  },
  {
    name: 'taskflow_error_lookup', audience: 'member',
    description: '遇到错误时用实际错误文本查当前群分配给自己的真题集；匹配成功会记录调用并延长 15 天保留期。',
    parameters: { group: GROUP, errorText: { type: 'string', required: true, description: '实际错误或复现表现，最多 12000 字符。' } },
    handler: (service, args, exec) => service.errorLookup(args, exec),
  },
]

export const TOOL_COUNT = TOOLS.length

export function buildToolDefinitions(define = defineTool, service = null) {
  return TOOLS.map(tool => define({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    output: OUTPUT,
    async execute(args, exec) {
      try {
        const active = typeof service === 'function' ? await service(tool.name) : service
        if (!active) throw new SchedulerError('no_current_plan', 'This read-only host has no taskflow ledger yet')
        const value = await tool.handler(active, args ?? {}, exec)
        return JSON.stringify({ success: true, ...value }, null, 2)
      } catch (error) {
        if (error instanceof SchedulerError) {
          return JSON.stringify({ success: false, error: error.code, message: error.message }, null, 2)
        }
        return JSON.stringify({ success: false, error: 'taskflow_error', message: String(error?.message ?? error) }, null, 2)
      }
    },
  }))
}

export class TaskflowService {
  constructor({ botState, scheduler, knowledge, post, stopMemberWork, notifyStart = async () => {}, approveTest = async () => {
    throw new SchedulerError('approval_required', 'The user must approve this test command before it runs')
  }, approveConfirmation = async () => {
    throw new SchedulerError('approval_required', 'The user must approve this confirmation')
  }, approveSkill = async () => {
    throw new SchedulerError('approval_required', 'The human owner must approve the skill text')
  }, approveShare = async () => {
    throw new SchedulerError('approval_required', 'The human owner must approve sharing this skill')
  }, memberBusy = () => false, stopAttemptWork, boardChanged = () => {}, reviewAssist, log = () => {} }) {
    this.botState = botState
    this.scheduler = scheduler
    scheduler.board.projectScope = plan => {
      const room = this.botState.room(plan.room)
      if (!room || scheduler.scheduledOrigin(plan.plan_id)) return null
      const groupGoalId = plan.group_goal_id === null ? this.reflectionGoal(room, plan)?.id : plan.group_goal_id
      return projectScope(room, { group_goal_id: groupGoalId })
    }
    this.knowledge = knowledge
    this.errorCases = knowledge ? new ErrorCases(knowledge) : null
    this.post = post
    this.stopMemberWork = stopMemberWork
    this.notifyStart = notifyStart
    this.approveTest = approveTest
    this.approveConfirmation = approveConfirmation
    this.approveSkill = approveSkill
    this.approveShare = approveShare
    this.log = log
    this.memberBusy = memberBusy
    this.boardChanged = boardChanged
    this.stopAttemptWork = stopAttemptWork
    this.boardStops = new Map()
    this.dispatches = new Set()
    this.dispatchStopped = false
    this.reviewAssist = reviewAssist
    this.reviewingCards = new Set()
  }

  async reviewAssistPacket({ scope, parent, plan, card, snapshot }) {
    if (typeof this.reviewAssist !== 'function') throw new SchedulerError('review_assist_unavailable', 'Temporary review agents are unavailable')
    if (plan.status !== 'open' || card.state !== 'pending' || !this.scheduler.board.needsReview(plan.plan_id, card.id)) throw new SchedulerError('board_review_not_pending', 'Only a pending board review can be assisted')
    const key = JSON.stringify([scope.room.id, plan.plan_id, card.id])
    if (this.reviewingCards.has(key)) throw new SchedulerError('review_assist_busy', 'This card already has an active review assist')
    this.reviewingCards.add(key)
    try {
      const related = new Set([card.id, ...card.dependencies])
      const events = this.scheduler.events(plan.plan_id).filter(event => event.card_id === card.id && ['board_reviewed', 'result_observed', 'result_accepted', 'dispatch_unknown', 'card_failed', 'board_cancelled'].includes(event.type)).slice(-6).map(event => ({ type: event.type, at: event.at, evidence: String(event.payload?.evidence ?? event.payload?.reason ?? '').slice(0, 1200), status: event.payload?.status, attempt: event.payload?.attempt, accepted: event.payload?.accepted === true }))
      const body = { planId: plan.plan_id, planGoal: plan.goal, cardId: card.id, objective: card.goal, recipient: { id: card.member, name: card.member_name ?? this.botState.names(scope.room)[card.member] ?? card.member, role: this.botState.bot(card.member)?.role ?? '' }, dependencies: plan.cards.filter(item => related.has(item.id)).map(item => ({ id: item.id, goal: item.goal, state: item.state })), acceptance: String(card.acceptance ?? '').slice(0, 2000), snapshot, projectGoal: String(this.scheduler.board.projectScope(plan)?.project?.goal ?? '').slice(0, 2000), events }
      const packet = JSON.parse(JSON.stringify(body))
      if (Buffer.byteLength(JSON.stringify(packet), 'utf8') > 12_000) throw new SchedulerError('review_packet_too_large', 'Review packet exceeds the safe limit')
      const result = await this.reviewAssist({ parent, packet })
      const current = this.scheduler.board.view(plan.plan_id).entries.find(item => item.id === card.id)
      if (current?.decisionSnapshot !== snapshot) throw new SchedulerError('board_changed', 'Board changed during assisted review; read the latest snapshot before deciding')
      return result
    } finally { this.reviewingCards.delete(key) }
  }

  sessionOf(agent) {
    return agent?.session?.id ?? agent?.id ?? null
  }

  callerOf(agent) {
    return this.botState.callerOf(this.sessionOf(agent))
  }

  visible(audience, agent) {
    try {
      const caller = this.callerOf(agent)
      if (!caller) return false
      if (caller.kind !== 'group') return false
      if (audience === 'any') return true
      if (!caller.room) return false
      if (audience === 'member') return caller.room.members?.includes(caller.botId) === true
      return caller.room.admin === caller.botId
    } catch {
      return false
    }
  }

  scope(exec, group, { leader = false } = {}) {
    const agent = exec?.agent ?? exec
    const caller = this.callerOf(agent)
    if (!caller) throw new SchedulerError('not_a_bot_session', 'Only a Tak Bot session can use taskflow')
    if (caller.kind !== 'group') throw new SchedulerError('group_session_required', 'Use your group session for taskflow')
    const room = this.botState.roomFor(caller, group)
    if (!room) {
      throw new SchedulerError('group_required', 'Name the exact group chat when calling outside it')
    }
    if (!room.members?.includes(caller.botId)) {
      throw new SchedulerError('member_not_in_room', `You are not a member of "${room.name}"`)
    }
    if (leader && room.admin !== caller.botId) {
      const admin = this.botState.admin(room)
      throw new SchedulerError('leader_only', `Only the group admin${admin ? ` (${admin.name})` : ''} can run this operation`)
    }
    return { ...caller, room }
  }

  planFor(scope, planId) {
    const explicit = typeof planId === 'string' && planId.trim() !== '' ? planId.trim() : null
    const id = explicit ?? this.scheduler.currentPlanId(scope.room.id)
      ?? (typeof scope.room.taskflowPlanId === 'string' ? scope.room.taskflowPlanId : null)
    if (!id) throw new SchedulerError('no_current_plan', 'This group has no taskflow plan; create one with taskflow_plan')
    const state = this.scheduler.planState(id)
    if (state.room !== scope.room.id) throw new SchedulerError('plan_other_room', 'This plan belongs to another group')
    return state
  }

  projectAssignment(room, task, botId) {
    let plan, card
    try {
      plan = this.scheduler.plan(task.planId)
      if (plan.room !== room.id || plan.principal !== task.from?.id) return null
      card = this.scheduler.cardView(task.planId, task.cardId)
    } catch { return null }
    const attempt = task.assignment?.attempt ?? task.reminder?.attempt
    if (card.member !== botId || (attempt !== undefined && card.attempts !== attempt)) return null
    if (task.assignment && this.scheduler.board.claimId(task.planId, card.id) !== task.assignment.claim) return null
    const scope = this.scheduler.board.projectScope(plan)
    let warning
    if (plan.status !== 'open' || !['dispatching', 'running', 'unknown'].includes(card.state) || card.terminal_event_id) {
      warning = 'This assignment is no longer open for execution. End the turn without further work.'
    } else if (!this.scheduler.board.canContinue(task.planId, card.id)) {
      warning = 'The project scope changed after approval. Stop work and report scope_mismatch on this original card for administrator review.'
    }
    return { scope, card, planGoal: plan.goal, workdir: this.scheduler.workdir(task.planId) ?? room.workDir, warning }
  }

  reflectionGoal(room, plan) {
    const goals = [room.goal, ...(room.pastGoals ?? [])].filter(Boolean)
    if (plan.group_goal_id !== null) {
      return plan.group_goal_id ? goals.find(goal => goal.id === plan.group_goal_id) ?? { id: plan.group_goal_id } : null
    }
    if (this.scheduler.scheduledOrigin(plan.plan_id)) return null
    // Legacy plans have no explicit binding. Match the goal's recorded lifetime.
    const createdAt = plan.created_at * 1000
    return goals.find(goal => createdAt >= goal.createdAt && (goal.endedAt == null || createdAt <= goal.endedAt)) ?? null
  }

  reflectionDeferred(room, plan) {
    if (plan.status !== 'completed') return true
    if (plan.reflection_released) return false
    const goal = this.reflectionGoal(room, plan)
    return goal !== null && goal.status !== 'complete'
  }

  requireReflectionReady(room, plan) {
    if (this.reflectionDeferred(room, plan)) {
      throw new SchedulerError('reflection_deferred', '请等整份计划验收收尾后再收集、撰写或汇总心得。若为项目阶段，还须等项目总验收。')
    }
  }

  decorate(state, room) {
    if (!state) return null
    const names = this.botState.names(room)
    const admin = this.botState.admin(room)
    const scheduled = this.scheduler.scheduledOrigin(state.plan_id)
    return {
      ...state,
      ...(scheduled ? { schedule: { id: scheduled.schedule_id, occurrenceAt: scheduled.occurrence_at } } : {}),
      principal_name: names[state.principal] ?? admin?.name ?? state.principal,
      room_name: room.name,
      cards: state.cards.map(card => ({
        ...card,
        member_name: names[card.member] ?? card.member,
        confirm: card.confirm ?? this.scheduler.cardGate(state.plan_id, card.id),
      })),
      ready: state.ready ?? [],
    }
  }

  card(scope, state, cardId) {
    const card = state.cards.find(item => item.id === cardId)
    if (!card) throw new SchedulerError('card_not_found', `No card ${cardId} in plan ${state.plan_id}`)
    return card
  }

  async postToRoom(scope, text, taskflow, taskflowEvent) {
    const sessionId = this.botState.groupSessionId(scope.room)
    if (!sessionId) {
      throw new SchedulerError('group_session_missing', `Group "${scope.room.name}" has no chat session yet; open it once in Tak Bot, then retry`)
    }
    if (taskflowEvent?.schedule) {
      const prefix = `@${taskflowEvent.to.name} `
      if (text.startsWith(prefix)) text = text.slice(prefix.length)
    }
    return this.post({ scope, text, taskflow, taskflowEvent, requestId: randomUUID() })
  }

  taskEvent(scope, state, card, event, recipient) {
    const from = this.botState.member(scope.room, scope.botId)
    const to = this.botState.member(scope.room, recipient)
    if (!from || !to) throw new SchedulerError('member_not_in_room', 'The task sender and recipient must still be group members')
    const scheduled = this.scheduler.scheduledOrigin(state.plan_id)
    return { planId: state.plan_id, cardId: card.id, event, goal: card.goal,
      ...(event === 'assigned' && this.scheduler.board.enabled(state.plan_id)
        ? { assignment: { attempt: card.attempts, claim: card.claim } } : {}),
      ...(scheduled ? { schedule: { id: scheduled.schedule_id, occurrenceAt: scheduled.occurrence_at } } : {}),
      from: { id: from.id, name: from.name }, to: { id: to.id, name: to.name } }
  }

  taskText(scope, state, card) {
    const name = card.member_name ?? this.botState.names(scope.room)[card.member] ?? card.member
    const lines = [
      `@${name} [Taskflow ${state.plan_id}/${card.id}]`,
      ...(this.scheduler.board.enabled(state.plan_id) ? [`仅限 ${name}（${card.member}）领取。其他 Bot 不得领取此卡。`] : []),
      card.goal,
    ]
    const workdir = this.scheduler.workdir(state.plan_id)
    if (workdir) lines.push(`工作目录: ${workdir}`)
    if (Array.isArray(card.dependencies) && card.dependencies.length > 0) {
      lines.push(`前置卡（已验收）: ${card.dependencies.join(', ')}`)
    }
    lines.push(`完成后调用 taskflow_submit，参数 planId="${state.plan_id}"、cardId="${card.id}"、attempt=${card.attempts}。summary 简述你完成的工作和产物，显示在原群；result 写完整结果和证据。失败则 status="failed"。`)
    lines.push('遇到错误或重复阻塞时，先用 taskflow_error_lookup 提交实际错误文本；若返回真题集，按其中方法和验收证据处理，再提交结果。')
    return lines.join('\n')
  }

  async remind(args, exec) {
    const scope = this.scope(exec, undefined, { leader: true })
    const note = String(args.note ?? '').trim()
    if (note.length > 500) throw new SchedulerError('invalid_text', 'Reminder note must be at most 500 characters')
    const event = this.scheduler.write(() => {
      const plan = this.planFor(scope, args.planId)
      const card = this.card(scope, plan, args.cardId)
      if (!this.canRemindWorker(scope.room, plan, card, scope.botId, card.member)) return
      if (recoveringWorker(this.scheduler, plan.plan_id, card)) return
      const now = this.scheduler.clock()
      if (this.scheduler.events(plan.plan_id).some(row => row.type === 'worker_reminder_reserved'
        && row.card_id === card.id && row.payload?.attempt === card.attempts && now - row.at < 300)) return
      const reminder = { id: randomUUID(), attempt: card.attempts }
      const task = this.taskEvent(scope, plan, card, 'reminded', card.member)
      this.scheduler.event(plan.plan_id, card.id, 'worker_reminder_reserved', reminder)
      return { ...task, reminder }
    })
    if (!event) return { reminded: false, reason: 'card_not_eligible_or_recently_reminded' }
    const sent = await this.postWorkerReminder(scope, event, note)
    return { reminded: sent !== false, planId: event.planId, cardId: event.cardId, attempt: event.reminder.attempt, recipient: event.to.id }
  }

  postWorkerReminder(scope, event, note) {
    const text = [`@${event.to.name} [Taskflow ${event.planId}/${event.cardId}] 请先核对已有产物，继续原任务（attempt=${event.reminder.attempt}）。`,
      event.goal, '完成后用 taskflow_submit 提交原卡和本次 attempt。遇到阻塞请如实提交失败；避免重复已有操作。',
      note ? `主理补充：${note}` : ''].filter(Boolean).join('\n')
    return this.postToRoom(scope, text, undefined, event)
  }

  canRemindWorker(room, plan, card, sender, recipient) {
    return taskflowRoomEnabled(room) && plan.room === room.id && plan.status === 'open'
      && room.admin === sender && plan.principal === sender && room.members.includes(sender) && this.botState.bot(sender)
      && recipient !== sender && room.members.includes(recipient) && this.botState.bot(recipient)
      && card?.member === recipient && card.state === 'running' && card.receipt && !card.terminal_event_id
      && this.scheduler.board.canContinue(plan.plan_id, card.id)
  }

  checkWorkerReminder(room, event, claim = false) {
    const check = () => {
      let plan
      try { plan = this.scheduler.planState(event.planId) } catch { return false }
      const card = plan.cards.find(item => item.id === event.cardId)
      if (!this.canRemindWorker(room, plan, card, event.from.id, event.to.id) || card.attempts !== event.reminder?.attempt) return false
      const events = this.scheduler.events(plan.plan_id).filter(row => row.card_id === card.id && row.payload?.attempt === card.attempts)
      const reservation = events.find(row => row.type === 'worker_reminder_reserved' && row.payload.id === event.reminder.id)
      if (!reservation || !validInterruptionReminder(this.scheduler, reservation, events)
        || events.some(row => row.type === 'worker_reminder_claimed' && row.payload.id === event.reminder.id)) return false
      if (claim) this.scheduler.event(plan.plan_id, card.id, 'worker_reminder_claimed', reservation.payload)
      return true
    }
    return claim ? this.scheduler.write(check) : check()
  }

  stopDispatches() {
    this.dispatchStopped = true
    if (this.dispatches.size > 0) return Promise.allSettled(this.dispatches)
  }

  async dispatchScope(scope, planId) {
    if (this.dispatchStopped) throw new SchedulerError('taskflow_stopped', 'Taskflow is stopped')
    const { promise, resolve } = Promise.withResolvers()
    this.dispatches.add(promise)
    try {
      return await this.dispatchCards(scope, planId)
    } finally {
      this.dispatches.delete(promise)
      resolve()
    }
  }

  async dispatchCards(scope, planId) {
    const state = this.planFor(scope, planId)
    if (state.status !== 'open') throw new SchedulerError('plan_not_open', `Plan ${state.plan_id} is ${state.status}`)
    if (scope.botId !== scope.room.admin || scope.botId !== state.principal || !this.botState.admin(scope.room)) {
      throw new SchedulerError('leader_only', 'Only the current group principal can dispatch this plan')
    }
    const scopeCheck = this.scheduler.board.projectScope(state)
    if (scopeCheck?.blocked || (scopeCheck?.project && !this.scheduler.board.enabled(state.plan_id))) {
      const reason = scopeCheck.blocked || 'Publish the existing plan to the board and review its cards against the current project before dispatch.'
      return { sent: [], held: state.cards.filter(card => card.state === 'pending').map(card => ({ id: card.id, reason })),
        plan: this.decorate(state, scope.room) }
    }
    const blockedMembers = this.scheduler.board.enabled(state.plan_id)
      ? state.cards.filter(card => this.memberBusy(card.member)).map(card => card.member) : []
    const claimed = this.scheduler.claimNext(state.plan_id, { principal: scope.botId, blockedMembers, includeClaim: true })
    const sent = []
    const held = []
    const active = new Set(state.cards.filter(card => ['running', 'dispatching', 'unknown'].includes(card.state)).map(card => card.member))
    for (const card of claimed) {
      const { claim } = card
      if (!this.scheduler.matchesDispatch(state.plan_id, card.id, claim)) continue
      const member = this.botState.member(scope.room, card.member)
      if (!member) {
        if (this.scheduler.scheduledOrigin(state.plan_id)) {
          const error = new SchedulerError('taskflow_delivery_cancelled', 'Scheduled executor left the group before delivery')
          if (!this.scheduler.reclaimScheduledUnsent(state.plan_id, card.id, error.message, claim)) continue
          throw error
        }
        try { this.scheduler.releaseUnsent(state.plan_id, card.id, claim) } catch { /* keep state */ }
        held.push({ id: card.id, reason: 'member left the group' })
        continue
      }
      if (active.has(card.member)) {
        try { this.scheduler.releaseUnsent(state.plan_id, card.id, claim) } catch { /* keep state */ }
        held.push({ id: card.id, reason: 'member already has a card in flight' })
        continue
      }
      const decoratedCard = { ...card, member_name: member.name }
      if (this.scheduler.board.enabled(state.plan_id) && this.memberBusy(card.member)) {
        this.scheduler.releaseUnsent(state.plan_id, card.id, claim)
        held.push({ id: card.id, reason: 'executor is busy or waiting for approval' })
        continue
      }
      try {
        if (this.dispatchStopped) throw new SchedulerError('taskflow_delivery_cancelled', 'Taskflow is stopped')
        await this.postToRoom(scope, this.taskText(scope, state, decoratedCard), { planId: state.plan_id, cardId: card.id, member: card.member, claim },
          this.taskEvent(scope, state, decoratedCard, 'assigned', card.member))
      } catch (error) {
        if (error?.code === 'taskflow_delivery_cancelled') {
          if (this.scheduler.scheduledOrigin(state.plan_id)) {
            if (!this.scheduler.reclaimScheduledUnsent(state.plan_id, card.id, error.message, claim)) continue
            throw error
          }
          try { this.scheduler.releaseUnsent(state.plan_id, card.id, claim) } catch { /* keep state */ }
          held.push({ id: card.id, reason: String(error.message) })
          continue
        }
        const reason = `delivery uncertain: ${error?.message ?? error}`
        if (!this.scheduler.markDispatchUnknown(state.plan_id, card.id, { reason, claim })) continue
        held.push({ id: card.id, reason })
        continue
      }
      const receipt = `dsh:${randomUUID()}`
      try {
        if (!this.scheduler.bindReceipt(state.plan_id, card.id, { receipt, claim })) {
          held.push({ id: card.id, reason: 'delivery receipt belongs to a superseded claim' })
          continue
        }
      } catch (error) {
        // The message is out; leave the card for the principal to resolve.
        this.log('warn', `taskflow: posted ${card.id} but could not bind receipt: ${error?.message ?? error}`)
        held.push({ id: card.id, reason: `receipt bind failed after posting: ${error?.message ?? error}` })
        continue
      }
      active.add(card.member)
      sent.push({ id: card.id, member: member.name, receipt })
      await this.notifyStart({ scope, member, card }).catch(error => {
        this.log('warn', `taskflow: start notice failed for ${card.id}: ${error?.message ?? error}`)
      })
    }
    return { sent, held, plan: this.decorate(this.scheduler.planState(state.plan_id), scope.room) }
  }

  // ---- tools ---------------------------------------------------------------

  assignedMember(scope, ref) {
    const members = this.botState.members(scope.room)
    let member = members.find(item => item.id === ref)
    if (!member && typeof ref === 'string') {
      const matched = members.filter(item => item.name.toLowerCase() === ref.toLowerCase())
      if (matched.length > 1) throw new SchedulerError('board_recipient_ambiguous', 'More than one Bot has that name. Use the stable Bot ID from taskflow_members.')
      member = matched[0]
    }
    if (!member) throw new SchedulerError('member_not_in_room', `"${ref}" is not a member of "${scope.room.name}"`)
    if (member.id === scope.botId) throw new SchedulerError('leader_cannot_assign_self', 'The principal cannot assign an execution card to itself')
    return member.id
  }

  boardView(plan, room) {
    const board = this.scheduler.board.view(plan.plan_id)
    const names = this.botState.names(room)
    const rosterNames = Object.values(names).map(name => name.toLowerCase())
    const recipient = id => {
      const name = Object.hasOwn(names, id) ? names[id] : id
      const sharedName = rosterNames.filter(other => other === name.toLowerCase()).length > 1
      return { id, name, ...(sharedName ? { label: `${name} (${id})` } : {}) }
    }
    const entries = board.entries.map(card => ({ ...card, recipient: recipient(card.member) }))
    const principalTasks = plan.status === 'open' && plan.principal === room.admin && room.members.includes(room.admin)
      ? entries.flatMap(card => {
        const cannotExecute = card.state === 'pending' && (card.member === room.admin || !Object.hasOwn(names, card.member))
        const kind = cannotExecute || ['failed', 'unknown', 'cancel_requested'].includes(card.state) ? 'resolve'
          : card.state === 'running' && card.terminal_event_id ? 'accept'
            : card.state === 'pending' && card.review?.decision !== 'approve' ? 'review' : null
        return kind === null ? [] : [{ kind, cardId: card.id, recipient: recipient(plan.principal) }]
      }) : []
    const scope = this.scheduler.board.projectScope(plan)
    return { ...board, entries, principalTasks, ...(scope ? { projectScope: scope, planGoal: plan.goal } : {}) }
  }

  async boardAction(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    const plan = this.planFor(scope, args.planId)
    if (plan.principal !== scope.botId) throw new SchedulerError('leader_only', 'Only the recorded current principal may manage this board')
    const board = this.scheduler.board
    if (args.action === 'review_assist') {
      const parent = exec?.agent ?? exec
      if ((parent?.id ?? parent?.session?.id) !== this.sessionOf(parent)) throw new SchedulerError('review_agent_mismatch', 'Review assist requires the exact live administrator Agent')
      const card = this.card(scope, plan, args.cardId)
      const entry = board.view(plan.plan_id).entries.find(item => item.id === card.id)
      const packet = await this.reviewAssistPacket({ scope, parent, plan, card, snapshot: entry.decisionSnapshot })
      return { board: this.boardView(this.planFor(scope, plan.plan_id), scope.room), reviewAssist: packet,
        next: 'Review these temporary read-only findings yourself. Re-read the current card and snapshot, verify recipient.id and evidence, then make your own review/approve, hold or cancel decision. No approval was recorded by review_assist.' }
    }
    const options = { principal: scope.botId, reason: args.reason, snapshot: args.snapshot }
    if (args.action === 'publish') board.publish(plan.plan_id, options)
    else if (args.action === 'enqueue') {
      const children = (args.children ?? []).map(card => ({ ...card, member: this.assignedMember(scope, card.member) }))
      board.enqueue(plan.plan_id, children, { ...options, testRequiredCards: args.testRequiredCards, testChecks: args.testChecks })
    } else if (args.action === 'review') {
      if (args.decision === 'approve' && args.recipientId && (!scope.room.members.includes(args.recipientId) || !this.botState.bot(args.recipientId))) {
        throw new SchedulerError('board_recipient_mismatch', 'The recipient must be the original executor and a current group member')
      }
      board.review(plan.plan_id, args.cardId, { ...options, decision: args.decision, recipientId: args.recipientId, projectFit: args.projectFit })
    } else if (args.action === 'cancel') {
      board.cancel(plan.plan_id, args.cardId, options)
      await this.resumeBoardCancellations(scope, plan.plan_id)
    } else if (args.action !== 'list') throw new SchedulerError('invalid_board_action','Unknown board action')
    const dispatch = args.action === 'review' && args.decision === 'approve' ? await this.dispatchScope(scope, plan.plan_id) : null
    const currentPlan = this.planFor(scope, plan.plan_id)
    const view = this.boardView(currentPlan, scope.room)
    const history = this.scheduler.listPlans(scope.room.id).slice(0, 12).map(saved => ({
      plan: this.decorate(this.scheduler.planState(saved.plan_id), scope.room), events: this.scheduler.events(saved.plan_id),
    }))
    if (args.action !== 'list') this.boardChanged(scope.room.id)
    return { board: view, history, ...(dispatch ? { dispatch } : {}) }
  }

  async resumeBoardCancellations(scope, planId) {
    const plan = this.planFor(scope, planId)
    for (const card of plan.cards.filter(card => card.state === 'cancel_requested')) {
      await this.stopBoardCard(scope, planId, card)
    }
    return !this.scheduler.planState(planId).cards.some(card => card.state === 'cancel_requested')
  }

  stopBoardCard(scope, planId, card) {
    const claim = this.scheduler.board.claimId(planId, card.id)
    const key = JSON.stringify([planId, card.id, card.attempts, claim])
    const pending = this.boardStops.get(key)
    if (pending) return pending
    const stillPending = () => {
      const plan = this.scheduler.planState(planId)
      const current = plan.cards.find(item => item.id === card.id)
      const room = this.botState.room(scope.room.id)
      return ['open', 'cancelling'].includes(plan.status) && current?.state === 'cancel_requested' && current.attempts === card.attempts
        && current.member === card.member && this.scheduler.board.claimId(planId, card.id) === claim
        && plan.room === scope.room.id && plan.principal === scope.botId && room?.admin === scope.botId && taskflowRoomEnabled(room)
    }
    const stop = Promise.resolve().then(async () => {
      if (!stillPending()) return
      if (typeof this.stopAttemptWork !== 'function') throw new SchedulerError('stop_unavailable', 'Wait for a confirmed executor stop')
      const ended = await this.stopAttemptWork({ roomId: scope.room.id, memberId: card.member,
        planId, cardId: card.id, attempt: card.attempts, claim }, stillPending)
      if (ended !== true || !stillPending() || this.scheduler.board.hasUnconfirmedChildren(planId, card.id)) return
      this.scheduler.board.finishCancellation(planId, card.id, { principal: scope.botId })
    }).finally(() => this.boardStops.delete(key))
    this.boardStops.set(key, stop)
    return stop
  }

  members(args, exec) {
    const scope = this.scope(exec, args.group, { leader: false })
    const members = this.botState.members(scope.room)
    const admin = members.find(member => member.admin)
    return {
      room: { id: scope.room.id, name: scope.room.name, admin: admin?.name ?? null, admin_id: admin?.id ?? null },
      members: members.map(member => ({
        id: member.id, name: member.name, role: member.role, model: member.model,
        admin: member.admin, private: member.private,
        instructions: String(member.instructions ?? '').split('\n')[0].slice(0, 200),
      })),
    }
  }

  plan(args, exec, { onBoard = false } = {}) {
    const scope = this.scope(exec, args.group, { leader: true })
    return this.planScope(args, scope, { onBoard })
  }

  async dispatchScheduled({ scheduleId, occurrenceAt, roomId, memberId, title, prompt }) {
    const room = this.botState.room(roomId)
    if (!room || !room.members.includes(room.admin) || !this.botState.bot(room.admin)) {
      throw new SchedulerError('leader_only', 'A scheduled group task needs a current group principal')
    }
    if (!taskflowRoomEnabled(room)) throw new SchedulerError('group_task_disabled', 'Group taskflow is disabled or paused')
    if (!this.botState.member(room, memberId)) throw new SchedulerError('member_not_in_room', 'The scheduled executor is no longer a group member')
    if (typeof scheduleId !== 'string' || !scheduleId.trim() || scheduleId !== scheduleId.trim()
      || typeof occurrenceAt !== 'string' || !Number.isFinite(Date.parse(occurrenceAt))
      || new Date(occurrenceAt).toISOString() !== occurrenceAt) {
      throw new SchedulerError('invalid_occurrence', 'A scheduled task needs its actual schedule id and canonical occurrence time')
    }
    const previous = this.scheduler.scheduledOccurrence(scheduleId, occurrenceAt)
    if (previous && previous.room !== room.id) throw new SchedulerError('plan_other_room', 'This scheduled occurrence belongs to another group')
    if (previous && !this.scheduler.scheduledRetryable(previous.plan_id)) {
      return { duplicate: true, planId: previous.plan_id }
    }
    const scope = { kind: 'group', room, botId: room.admin, bot: this.botState.bot(room.admin) }
    const planId = previous ? `scheduled-${digest([scheduleId, occurrenceAt, randomUUID()])}` : `scheduled-${digest([scheduleId, occurrenceAt])}`
    this.planScope({ planId, goal: title, children: [{ id: 'scheduled-task', member: memberId, goal: prompt, dependencies: [] }] },
      scope, { scheduled: { scheduleId, occurrenceAt, ...(previous ? { retryOf: previous.plan_id } : {}) } })
    return this.dispatchScope(scope, planId)
  }

  planScope(args, scope, { scheduled = null, onBoard = false } = {}) {
    const children = Array.isArray(args.children) ? args.children : []
    const normalized = []
    const gates = {}
    for (const child of children) {
      normalized.push({
        id: String(child?.id ?? ''),
        member: this.assignedMember(scope, child?.member),
        goal: String(child?.goal ?? ''),
        dependencies: Array.isArray(child?.dependencies) ? child.dependencies.map(String) : [],
      })
      if (typeof child?.confirm === 'string' && child.confirm.trim() !== '') gates[String(child.id ?? '')] = child.confirm.trim()
    }
    let workdir = null
    if (typeof args.workdir === 'string' && args.workdir.trim() !== '') {
      workdir = args.workdir.trim()
      if (!isAbsolute(workdir) || !existsSync(workdir) || !statSync(workdir).isDirectory()) {
        throw new SchedulerError('invalid_workdir', 'workdir must be an existing absolute directory')
      }
    }
    const planId = typeof args.planId === 'string' && args.planId.trim() !== '' ? args.planId.trim() : randomUUID()
    const openId = this.scheduler.currentPlanId(scope.room.id)
    if (openId && openId !== planId) {
      try {
        if (this.scheduler.planState(openId).status === 'open') {
          throw new SchedulerError('plan_already_open', `This group already has an open plan ${openId}; finish or cancel it first`)
        }
      } catch (error) {
        if (error instanceof SchedulerError && error.code === 'plan_already_open') throw error
      }
    }
    const goal = scope.room.goal
    const groupGoalId = !scheduled && ['drafting', 'active', 'paused'].includes(goal?.status) ? goal.id : ''
    const state = this.scheduler.createPlan({
      planId, room: scope.room.id, principal: scope.botId, goal: args.goal, groupGoalId,
      cards: normalized,
      concurrency: args.concurrency ?? 3,
      retryLimit: args.retryLimit ?? 1,
      testRequiredCards: args.testRequiredCards ?? [],
      testChecks: args.testChecks ?? {},
      confirmRequired: args.confirmRequired === true,
      gates,
      workdir,
      scheduled,
      onBoard,
    })
    return {
      plan: this.decorate(state, scope.room),
      needs_owner_confirm: Object.keys(gates),
      next: onBoard
        ? 'Read the new plan with taskflow_board (action=list), then review the individual cards before dispatch.'
        : 'Call taskflow_dispatch to send the ready cards; dependent cards follow verified results.',
    }
  }

  async dispatch(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    const state = this.planFor(scope, args.planId)
    const result = await this.dispatchScope(scope, state.plan_id)
    return result
  }

  plans(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    return { plans: this.scheduler.listPlans(scope.room.id), limit: 20, autoFollowUpEnabled: taskflowRoomEnabled(scope.room) }
  }

  status(args, exec) {
    const scope = this.scope(exec, args.group, { leader: false })
    const state = this.planFor(scope, args.planId)
    return { plan: this.decorate(state, scope.room) }
  }

  results(args, exec) {
    const scope = this.scope(exec, args.group, { leader: false })
    const state = this.planFor(scope, args.planId)
    const rows = []
    for (const card of state.cards) {
      const row = {
        card_id: card.id, member: card.member,
        member_name: this.botState.member(scope.room, card.member)?.name ?? card.member,
        state: card.state, attempts: card.attempts, dependencies: card.dependencies,
        goal: card.goal, fail_reason: card.fail_reason,
      }
      try {
        const payload = this.scheduler.resultPayload(state.plan_id, card.id)
        row.result = { status: payload.status, text: payload.text.slice(0, 8000), terminal_event_id: payload.terminal_event_id }
        row.evidence = `principal-result:${digest(payload)}`
      } catch { /* no result yet */ }
      try {
        const test = this.scheduler.testStatus(state.plan_id, card.id)
        if (test.required || test.run) row.test = test
      } catch { /* no test */ }
      if (card.confirm) row.confirm = card.confirm
      rows.push(row)
    }
    const allVerified = state.cards.every(card => card.state === 'verified')
    return {
      plan: this.decorate(state, scope.room),
      results: rows,
      pending_confirmations: this.scheduler.pendingConfirmations(state.plan_id).map(item => ({
        ...item, member_name: this.botState.member(scope.room, item.member)?.name ?? item.member,
      })),
      finish: allVerified && state.status === 'open' ? {
        snapshot: this.scheduler.completionSnapshot(state.plan_id),
        evidence: `principal-plan:${digest(this.scheduler.completionSnapshot(state.plan_id))}`,
      } : null,
    }
  }

  async accept(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    const state = this.planFor(scope, args.planId)
    const card = this.card(scope, state, args.cardId)
    const payload = this.scheduler.resultPayload(state.plan_id, card.id)
    const project = this.scheduler.board.projectScope(state)
    if (project?.obsolete) throw new SchedulerError('project_scope_blocked', project.blocked)
    const projectEvidence = project?.project && this.scheduler.board.projectEvidence(project, args.projectFit)
    const evidence = `principal-result:${digest(payload)}`
    const accepted = this.scheduler.acceptResult(state.plan_id, card.id, { principal: scope.botId, evidence, projectEvidence })
    const dispatch = await this.dispatchScope(scope, state.plan_id)
    return { accepted, dispatch }
  }

  async reject(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    const state = this.planFor(scope, args.planId)
    const card = this.card(scope, state, args.cardId)
    const reason = String(args.reason ?? '').trim()
    if (reason === '') throw new SchedulerError('invalid_text', 'reason is required')
    const changed = this.scheduler.reworkCard(state.plan_id, card.id, { principal: scope.botId, reason })
    if (this.scheduler.board.enabled(state.plan_id)) {
      this.boardChanged(scope.room.id)
      return { reworked: changed, dispatch: null }
    }
    const member = this.botState.member(scope.room, card.member)
    if (member) {
      await this.postToRoom(scope, `@${member.name} [Taskflow ${state.plan_id}/${card.id}] 被打回重做：${reason}`).catch(error => {
        this.log('warn', `taskflow: rework notice failed: ${error?.message ?? error}`)
      })
    }
    const dispatch = await this.dispatchScope(scope, state.plan_id)
    return { reworked: changed, dispatch }
  }

  async retry(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    const state = this.planFor(scope, args.planId)
    const card = this.card(scope, state, args.cardId)
    let changed
    if (card.state === 'unknown') {
      changed = this.scheduler.resolveUnknown(state.plan_id, card.id, { principal: scope.botId, decision: args.decision === 'fail' ? 'fail' : 'retry' })
    } else {
      changed = this.scheduler.retryCard(state.plan_id, card.id, { principal: scope.botId })
    }
    const dispatch = changed.state === 'pending' ? await this.dispatchScope(scope, state.plan_id) : null
    return { changed, dispatch }
  }

  async verify(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    const state = this.planFor(scope, args.planId)
    const card = this.card(scope, state, args.cardId)
    const spec = this.scheduler.childTestSpec(state.plan_id, card.id)
    const payload = this.scheduler.resultPayload(state.plan_id, card.id)
    const terminal = payload.terminal_event_id
    await this.approveTest({ exec, planId: state.plan_id, cardId: card.id, spec })
    this.scheduler.admitTests(state.plan_id, card.id, { terminal })
    const outcome = await runTest(spec.command, spec.workdir, 60_000)
    return {
      test: this.scheduler.finishTests(state.plan_id, card.id, { terminal, result: outcome }),
      outcome,
    }
  }

  async confirm(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    const state = this.planFor(scope, args.planId)
    const card = this.card(scope, state, args.cardId)
    const result = this.scheduler.resultPayload(state.plan_id, card.id)
    await this.approveConfirmation({ exec, planId: state.plan_id, cardId: card.id, decision: args.decision, result })
    return { decision: this.scheduler.decideConfirmation(state.plan_id, args.cardId, {
      principal: scope.botId, decision: args.decision, note: args.note ?? '', expectedTerminal: result.terminal_event_id,
    }) }
  }

  async submit(args, exec) {
    const scope = this.scope(exec, args.group, { leader: false })
    let state = this.planFor(scope, args.planId)
    let card = this.card(scope, state, args.cardId)
    if (card.member !== scope.botId) throw new SchedulerError('not_card_executor', `Card ${card.id} belongs to ${card.member}`)
    const expectedAttempt = args.attempt ?? 1
    // Wait for the receipt of this assignment only.
    for (let poll = 0; card.state === 'dispatching' && card.attempts === expectedAttempt && poll < 50; poll++) {
      await new Promise(resolve => setTimeout(resolve, 100))
      state = this.planFor(scope, args.planId)
      card = this.card(scope, state, args.cardId)
    }
    if (card.attempts > 0 && card.attempts !== expectedAttempt) {
      throw new SchedulerError('result_attempt_mismatch', 'Use the attempt from the assignment that produced this result')
    }
    if (!card.receipt || (card.state !== 'running' && card.state !== 'unknown')) {
      throw new SchedulerError('card_not_running', `Card ${card.id} is ${card.state} without a submittable attempt; the principal must reconcile unacknowledged delivery`)
    }
    if (args.status === 'scope_mismatch') {
      const held = this.scheduler.write(() => this.scheduler.board.holdScopeInWrite(state.plan_id, card.id, {
        principal: scope.room.admin, member: scope.botId, attempt: expectedAttempt, reason: args.result,
      }))
      this.boardChanged(state.room)
      const event = this.taskEvent(scope, state, card, 'notice', scope.room.admin)
      await this.postToRoom(scope, 'Task card held for project scope review. Inspect its board reason before releasing it.', undefined, event)
        .catch(error => this.log('warn', 'taskflow: scope review notice failed: ' + (error?.code ?? 'UNKNOWN')))
      return { held, scopeMismatch: true }
    }
    const status = args.status === 'failed' ? 'failed' : 'settled'
    const observed = this.scheduler.observeResult(state.plan_id, card.id, {
      status,
      terminalEventId: `dsh:${randomUUID()}`,
      member: scope.botId,
      receipt: card.receipt,
      text: String(args.result ?? ''),
    })
    const result = this.scheduler.resultPayload(state.plan_id, card.id)
    const failure = status === 'failed' ? returnInterruptedFailure(this.scheduler, state.plan_id, card, scope.room.admin, result.terminal_event_id)
      ?? this.scheduler.settleFailure(state.plan_id, card.id) : null
    const admin = this.botState.admin(scope.room)
    if (admin) {
      const reasons = failure?.state === 'failed'
        ? this.scheduler.failureReasons(state.plan_id, card.id).map((reason, index) => `${index + 1}. ${reason}`).join('；')
        : ''
      const message = status === 'settled' ? '已提报，等待逐卡验收' : failure.reassignable
        ? '已提报失败，原卡退回公告栏等待管理员重新分配' : failure.state === 'pending'
        ? `第 ${failure.attempts}/${failure.limit} 次执行失败：${String(args.result ?? '').slice(0, 250)}；正在自动重试`
        : `重试耗尽（${failure.attempts}/${failure.limit}）：${reasons}；依赖卡已停止，请决定重派或取消`
      const summary = status === 'settled' && typeof args.summary === 'string' ? args.summary.trim().slice(0, 600).trimEnd() : ''
      const body = status === 'settled'
        ? [summary, summary === result.text.trim() ? '' : result.text, `${message}。`].filter(Boolean).join('\n\n')
        : `${message}。\n\n${result.text}`
      await this.postToRoom(scope, `@${admin.name} [Taskflow ${state.plan_id}/${card.id}] ${body}`, undefined,
        this.taskEvent(scope, state, card, status === 'settled' ? 'submitted' : 'failed', scope.room.admin))
        .catch(error => this.log('warn', `taskflow: result notice failed: ${error?.message ?? error}`))
    }
    let dispatch = null
    if (failure?.reassignable) this.boardChanged(state.room)
    else if (failure?.state === 'pending') {
      const room = this.botState.room(state.room)
      const current = this.scheduler.planState(state.plan_id)
      if (room && current.status === 'open' && this.botState.admin(room)?.id === current.principal) {
        dispatch = await this.dispatchScope({ room, botId: current.principal }, state.plan_id)
      }
    }
    return {
      observed, dispatch,
      evidence: status === 'settled' ? `principal-result:${digest(this.scheduler.resultPayload(state.plan_id, card.id))}` : null,
    }
  }

  async finish(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    const state = this.planFor(scope, args.planId)
    const snapshot = this.scheduler.completionSnapshot(state.plan_id)
    const evidence = `principal-plan:${digest(snapshot)}`
    const finished = this.scheduler.finishPlan(state.plan_id, {
      principal: scope.botId, expectedSnapshot: snapshot, evidence, cancellationSummary: args.cancellationSummary,
    })
    const deferred = this.reflectionDeferred(scope.room, finished)
    if (!deferred) {
      await this.deliverReflectionNotices(scope.room.id, finished.plan_id)
        .catch(error => this.log('warn', `taskflow: plan reflection request failed: ${error?.message ?? error}`))
    }
    return { finished, plan: this.decorate(finished, scope.room),
      next: deferred ? 'group_goal' : 'taskflow_sleep_consolidate',
      followUp: `${deferred ? '本阶段已验收。项目总验收前不要安排、撰写或汇总心得。' : `旧计划 ${state.plan_id} 已完成；后续调用 taskflow_sleep_pending 和 taskflow_sleep_consolidate 时必须显式传入该 planId，即使期间创建了新计划。`} 结合已验收结果和用户整体目标，主动判断是否需要其他合适成员继续；调用 taskflow_plans 核对本群最近20个计划和 autoFollowUpEnabled。若 autoFollowUpEnabled 为 false 则不自动新建或派发后续计划；结果不含更早历史，不能据此断言绝无重复。遵守用户限定、审批及未知送达约束，确需继续时创建并派发后续计划；无后续或受阻时说明原因。` }
  }

  async cancel(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    const state = this.planFor(scope, args.planId)
    const reason = String(args.reason ?? '').trim()
    if (reason === '') throw new SchedulerError('invalid_text', 'reason is required')
    const pending = this.scheduler.requestCancel(state.plan_id, { principal: scope.botId, reason })
    if (this.scheduler.board.enabled(state.plan_id)) {
      if (!await this.resumeBoardCancellations(scope, state.plan_id)) {
        return { canceled: pending, next: 'Cancellation is pending confirmation of the original execution stop' }
      }
    } else {
      if (pending.stop_members.length && typeof this.stopMemberWork !== 'function') {
        throw new SchedulerError('stop_unavailable', 'Cannot stop running group work; cancellation remains pending')
      }
      const failures = []
      for (const memberId of pending.stop_members) {
        try {
          await this.stopMemberWork(scope.room.id, memberId)
        } catch (error) {
          failures.push(error)
          this.log('warn', `taskflow: stop for ${memberId} failed: ${error?.message ?? error}`)
        }
      }
      if (failures.length) throw failures[0]
    }
    const canceled = this.scheduler.finishCancel(state.plan_id, { principal: scope.botId })
    const admin = this.botState.admin(scope.room)
    if (admin) {
      await this.postToRoom(scope, `@${admin.name} [Taskflow ${state.plan_id}] 已取消：${reason}`)
        .catch(error => this.log('warn', `taskflow: cancel notice failed: ${error?.message ?? error}`))
    }
    return { canceled, next: 'Tell the owner in the group why the plan was cancelled' }
  }

  async requestGoalReflections(room, goalId) {
    const goal = room.goal
    if (goal?.id !== goalId || goal.status !== 'complete') return []
    const plans = this.scheduler.plansAwaitingReflection(room.id)
      .filter(plan => this.reflectionGoal(room, plan)?.id === goalId)
    this.scheduler.write(() => {
      for (const plan of plans) this.scheduler.queueReflectionNotices(plan.plan_id)
    })
    for (const plan of plans) await this.deliverReflectionNotices(room.id, plan.plan_id)
    return plans.map(plan => plan.plan_id)
  }

  async deliverReflectionNotices(roomId, onlyPlanId) {
    for (const { plan_id: planId, card_id: cardId } of this.scheduler.pendingReflectionNotices(roomId, onlyPlanId)) {
      const room = this.botState.room(roomId)
      if (!taskflowRoomEnabled(room) || !this.botState.member(room, room.admin)) return
      const plan = this.scheduler.planState(planId)
      if (this.reflectionDeferred(room, plan)) continue
      const card = this.scheduler.cardView(planId, cardId)
      if (!this.botState.member(room, card.member) || !this.scheduler.reserveReflectionNotice(planId, cardId)) continue
      const scope = { room, botId: room.admin }
      let status = 'pending'
      try {
        const event = { ...this.taskEvent(scope, plan, card, 'notice', card.member), reflectionRequested: true }
        const accepted = this.reflectionGoal(room, plan) ? '项目已通过总验收。' : '计划已通过验收。'
        const text = `@${event.to.name} [Taskflow ${planId}/${cardId}] ${accepted}请用 taskflow_sleep_note 为这张卡提交心得。若有实际错误或弯路，另填 errorText。`
        const result = await this.postToRoom(scope, text, undefined, event)
        if (result !== false) status = 'sent'
      } catch (error) {
        // A transport failure after enqueue may already have reached the group.
        if (!['group_session_missing', 'member_not_in_room', 'taskflow_delivery_cancelled'].includes(error?.code)) status = 'unknown'
        this.log('warn', `taskflow: reflection request failed (${status}): ${error?.message ?? error}`)
      }
      this.scheduler.finishReflectionNotice(planId, cardId, status)
    }
  }

  sleepNote(args, exec) {
    const scope = this.scope(exec, args.group, { leader: false })
    const state = this.planFor(scope, args.planId)
    this.requireReflectionReady(scope.room, state)
    const text = reflectionText(args.text)
    const errorText = args.errorText === undefined ? undefined : reflectionText(args.errorText, ERROR_HEADINGS)
    const fingerprint = reflectionFingerprint(text)
    return { note: this.scheduler.note(state.plan_id, args.cardId, {
      member: scope.botId, text, errorText,
      isDuplicate: peer => duplicateReflection(fingerprint, reflectionFingerprint(peer)),
    }) }
  }

  async notifySavedNote(args, exec, note) {
    try {
      const scope = this.scope(exec, args.group, { leader: false })
      const state = this.planFor(scope, args.planId)
      const card = this.card(scope, state, args.cardId)
      const admin = this.botState.member(scope.room, scope.room.admin)
      if (!admin) throw new SchedulerError('member_not_in_room', 'The principal left the group')
      const errorNotice = note.errorText ? ' 本卡另有错误复盘。' : ''
      await this.postToRoom(scope, `@${admin.name} [Taskflow ${state.plan_id}/${card.id}] 心得已保存。${errorNotice} 请用 taskflow_sleep_pending 检查此计划，心得齐备后用 taskflow_sleep_consolidate 汇总。\n\n${note.text}`, undefined,
        this.taskEvent(scope, state, card, 'reflection', scope.room.admin))
      return { sent: true }
    } catch (error) {
      this.log('warn', `taskflow: note saved but notification failed: ${error?.message ?? error}`)
      return { sent: false, reason: String(error?.message ?? error) }
    }
  }

  sleepPending(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    const state = this.planFor(scope, args.planId)
    if (this.reflectionDeferred(scope.room, state)) {
      return { plan_id: state.plan_id, deferred: true, pending_cards: [], notes: [], insight: null }
    }
    return {
      plan_id: state.plan_id,
      pending_cards: this.scheduler.pendingNotes(state.plan_id),
      notes: this.scheduler.listNotes(state.plan_id),
      insight: this.scheduler.planInsight(state.plan_id),
    }
  }

  sleepConsolidate(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    const state = this.planFor(scope, args.planId)
    this.requireReflectionReady(scope.room, state)
    if (!this.knowledge) throw new SchedulerError('knowledge_unavailable', 'The long-term knowledge database is unavailable')
    const existing = this.scheduler.planInsight(state.plan_id)
    const notes = this.scheduler.listNotes(state.plan_id)
    const text = args.text?.trim() === existing?.text && existing ? existing.text : reflectionText(args.text)
    const errorText = args.errorText === undefined ? undefined : reflectionText(args.errorText, ERROR_HEADINGS)
    if (!existing && this.scheduler.pendingNotes(state.plan_id).length === 0) {
      const hasErrors = notes.some(note => note.errorText || markdownSections(note.text).some(section => section.title === LEGACY_ERROR_HEADING))
      if (hasErrors && !errorText) throw new SchedulerError('error_reflection_required', '卡片中有错误复盘，请另填 errorText')
      if (!hasErrors && errorText) throw new SchedulerError('error_reflection_without_source', '卡片中没有错误复盘来源，请省略 errorText')
    }
    const insight = this.scheduler.consolidate(state.plan_id, {
      principal: scope.botId, title: String(args.title ?? ''), text, errorText,
    })
    const sources = existing ? this.scheduler.noteSources(state.plan_id) : notes
    this.knowledge.stageSources(scope.room.id, state.plan_id, sources)
    const errorSources = sources.map(note => ({ ...note, errorText: note.errorText
      ?? markdownSections(note.text).find(section => section.title === LEGACY_ERROR_HEADING)?.body }))
    const recordedErrors = this.errorCases?.record(scope.room.id, state.plan_id, errorSources) ?? []
    const accepted = state.cards.filter(card => card.state === 'verified').map(card => card.goal).join('；')
    this.knowledge.addInsight({ ...insight, room: scope.room.id, planId: state.plan_id, acceptance: accepted })
    this.onInsightSaved?.(scope.room)
    return { insight, publication: this.knowledge.insightPublication(scope.room.id, state.plan_id), errorCases: recordedErrors }
  }

  errorCasesList(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    if (!this.errorCases) throw new SchedulerError('knowledge_unavailable', 'The error-case database is unavailable')
    this.errorCases.expire()
    return { importantErrors: this.errorCases.important(scope.room.id), questionSets: this.errorCases.list(scope.room.id) }
  }

  async errorAssignTest(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    if (!this.errorCases) throw new SchedulerError('knowledge_unavailable', 'The error-case database is unavailable')
    let questionSet = this.errorCases.get(scope.room.id, args.id)
    if (!questionSet) throw new SchedulerError('error_question_set_not_ready', 'This wrong-question set is not ready for assignment')
    if (questionSet.status === 'assigned') {
      let previous
      try { previous = this.scheduler.planState(questionSet.test_plan_id) }
      catch (error) { if (!(error instanceof SchedulerError) || error.code !== 'plan_not_found') throw error }
      if (previous && previous.status !== 'cancelled') throw new SchedulerError('error_test_already_assigned', 'Cancel the previous test plan before assigning another Bot')
      this.errorCases.release(scope.room.id, questionSet.id, questionSet.test_plan_id)
      questionSet = this.errorCases.get(scope.room.id, args.id)
    }
    if (questionSet.status !== 'unassigned' || questionSet.occurrences < 3) {
      throw new SchedulerError('error_question_set_not_ready', 'This wrong-question set is not ready for assignment')
    }
    const tester = this.assignedMember(scope, args.member)
    if (tester === questionSet.source_bot) throw new SchedulerError('error_test_must_use_another_bot', 'Assign the test to a Bot other than the original Bot')
    const planId = randomUUID()
    const cardId = 'minimal-error-test'
    this.errorCases.assign(scope.room.id, questionSet.id, tester, planId, cardId)
    const examples = questionSet.errorOccurrences.slice(0, 3).map((row, index) => `${index + 1}. ${row.error_text.slice(0, 1600)}`).join('\n\n')
    let plan
    try {
      plan = this.planScope({ planId, goal: `重点错误最小测试：${questionSet.id}`, children: [{ id: cardId, member: tester,
        goal: `独立复现并验证此类错误；不要向原 Bot 索要答案，也不要改动生产数据。用最小输入说明复现步骤、正确处理方法和验证结果。\n\n错题样例：\n${examples}`,
        dependencies: [] }], concurrency: 1, retryLimit: 0 }, scope)
    } catch (error) {
      this.errorCases.release(scope.room.id, questionSet.id, planId)
      throw error
    }
    const dispatch = await this.dispatchScope(scope, planId)
    return { questionSet: this.errorCases.get(scope.room.id, questionSet.id), plan, dispatch }
  }

  async errorAnswer(args, exec) {
    const scope = this.scope(exec, args.group, { leader: true })
    if (!this.errorCases) throw new SchedulerError('knowledge_unavailable', 'The error-case database is unavailable')
    const questionSet = this.errorCases.get(scope.room.id, args.id)
    if (!questionSet?.test_plan_id || questionSet.status !== 'assigned') {
      if (questionSet?.status === 'completed') return { realSet: this.errorCases.realSet(scope.room.id, questionSet.id) }
      throw new SchedulerError('error_test_not_assigned', 'Assign and complete the independent test first')
    }
    const plan = this.scheduler.planState(questionSet.test_plan_id)
    const card = plan.cards.find(item => item.id === questionSet.test_card_id)
    if (plan.room !== scope.room.id || plan.principal !== scope.botId || plan.status !== 'completed'
      || card?.state !== 'verified' || card.member !== questionSet.tester_bot) {
      throw new SchedulerError('error_test_not_accepted', 'The test plan must be completed and its assigned test card accepted by the current administrator')
    }
    const result = this.scheduler.resultPayload(plan.plan_id, card.id)
    if (result.status !== 'settled') throw new SchedulerError('error_test_not_accepted', 'The test result is not settled')
    const realSet = this.errorCases.complete(scope.room.id, questionSet.id, {
      planId: plan.plan_id, cardId: card.id, testerBot: card.member, method: result.text,
    })
    const target = this.botState.member(scope.room, questionSet.source_bot)
    if (target) {
      const event = this.taskEvent(scope, plan, card, 'notice', target.id)
      await this.postToRoom(scope, `@${target.name} 已有新的真题集与你的重点错误相关。遇到相似错误时调用 taskflow_error_lookup，并按其方法验证。`, undefined, event)
        .catch(error => this.log('warn', `taskflow: error-set notice failed: ${error?.message ?? error}`))
    }
    return { realSet }
  }

  errorLookup(args, exec) {
    const scope = this.scope(exec, args.group, { leader: false })
    if (!this.errorCases) throw new SchedulerError('knowledge_unavailable', 'The error-case database is unavailable')
    return this.errorCases.lookup(scope.room.id, scope.botId, args.errorText)
  }
  skillInsights(args, exec) {
    const scope = this.scope(exec, undefined, { leader: true })
    const policy = this.knowledge?.skillUpgradePolicy
    if (!policy) throw new SchedulerError('skill_upgrade_unavailable', 'The skill upgrade plugin is unavailable')
    return policy.list(scope.room.id, args.tier, args.offset ?? 0)
  }

  skillProposeMethod(args, exec) {
    const scope = this.scope(exec, undefined, { leader: true })
    if (!this.knowledge) throw new SchedulerError('knowledge_unavailable', 'The long-term knowledge database is unavailable')
    const policy = this.knowledge.skillUpgradePolicy
    if (!policy) throw new SchedulerError('skill_upgrade_unavailable', 'The skill upgrade plugin is unavailable')
    const options = args.candidateId === undefined ? {} : { candidateId: args.candidateId }
    if (args.previewDigest === undefined) return { preview: policy.preview(scope.room.id, args.tier, args.title, args.sources, options) }
    return { draft: policy.confirm(scope.room.id, args.tier, args.title, args.sources, args.previewDigest, options) }
  }

  skillCandidates(args, exec) {
    const scope = this.scope(exec, undefined, { leader: true })
    if (scope.kind !== 'group') throw new SchedulerError('group_session_required', 'Use your group session')
    return { drafts: this.knowledge?.candidates(scope.room.id).filter(row => row.status === 'draft') ?? [] }
  }

  skillReview(args, exec) {
    const scope = this.scope(exec, undefined, { leader: true })
    if (scope.kind !== 'group') throw new SchedulerError('group_session_required', 'Use your group session')
    const draft = this.knowledge?.candidates(scope.room.id).find(row => row.id === args.id)
    if (!draft) throw new SchedulerError('skill_not_found', 'No draft in this group')
    return { draft: this.knowledge.review(draft.id, { kind: 'bot', reviewer: scope.botId, approved: args.approved }) }
  }

  async skillConsolidate(args, exec) {
    const scope = this.scope(exec, undefined, { leader: true })
    if (scope.kind !== 'group') throw new SchedulerError('group_session_required', 'Use your group session')
    const draft = this.knowledge?.candidates(scope.room.id).find(row => row.id === args.id)
    const body = String(args.text ?? '').trim()
    const tags = skillTags(args.tags, { required: true })
    if (draft?.status === 'approved' && draft.text === body) {
      if (tagsDigest(draft.tags) !== tagsDigest(tags)) throw new SchedulerError('skill_tags_conflict', 'The approved classification differs')
      return { skill: draft, publication: this.knowledge.skillPublication(scope.room.id, draft.tier, draft.id) }
    }
    if (!draft || draft.status !== 'draft' || !draft.bot_review) {
      throw new SchedulerError('bot_review_required', 'The current group leader must approve this draft first')
    }
    if (!body || body.length > 12000) throw new SchedulerError('invalid_text', 'Provide reviewed skill text')
    if (!draft.owner_review) {
      const sections = markdownSections(body)
      if (SKILL_HEADINGS.some(title => sections.filter(section => section.title === title && section.body).length !== 1)) {
        throw new SchedulerError('invalid_skill_format', '须填写非空 Markdown 二级标题：' + SKILL_HEADINGS.join('、'))
      }
      const policy = this.knowledge.skillUpgradePolicy
      if (!policy) throw new SchedulerError('skill_upgrade_unavailable', 'The skill upgrade plugin is unavailable')
      const sources = policy.evidence(scope.room.id, draft.id)
      await this.approveSkill({ exec, draft, text: body, tags: [...tags], sources })
      const current = this.knowledge.candidates(scope.room.id).find(row => row.id === draft.id)
      const caller = this.scope(exec, undefined, { leader: true })
      if (caller.room.id !== scope.room.id || caller.botId !== scope.botId || this.botState.room(scope.room.id)?.admin !== scope.botId || current?.status !== 'draft'
        || current.bot_review !== draft.bot_review || current.owner_review !== null
        || this.knowledge.skillUpgradePolicy !== policy
        || JSON.stringify(policy.evidence(scope.room.id, draft.id)) !== JSON.stringify(sources)) {
        throw new SchedulerError('draft_changed_during_approval', 'Review changed while awaiting human approval')
      }
      this.knowledge.review(draft.id, { kind: 'owner', reviewer: 'human-owner', approved: true, text: body, tags })
    }
    const skill = this.knowledge.consolidate(draft.id, body, tags)
    return { skill, publication: this.knowledge.skillPublication(scope.room.id, skill.tier, skill.id) }
  }

  async skillPublish(args, exec) {
    const scope = this.scope(exec, undefined, { leader: true })
    const skill = this.knowledge.openSkill(scope.room.id, 'premium', args.id)
    if (skill.room !== scope.room.id) throw new SchedulerError('skill_not_accessible', 'Only its source group may publish this skill')
    const hash = contentDigest(skill.text)
    const sources = this.knowledge.reviewEvidence(scope.room.id, skill.id)
    const sourcesHash = this.knowledge.sourcesDigest(scope.room.id, skill.id)
    await this.approveShare({ exec, skill, sources, sourcesHash })
    const current = this.scope(exec, undefined, { leader: true })
    if (current.room.id !== scope.room.id || current.botId !== scope.botId) {
      throw new SchedulerError('caller_changed_during_approval', 'The sharing caller changed while awaiting approval')
    }
    return { publication: this.knowledge.publishShared(scope.room.id, skill.id, 'human-owner', hash, sourcesHash) }
  }

  skillUnpublish(args, exec) {
    const scope = this.scope(exec, undefined, { leader: true })
    return this.knowledge.unpublishShared(scope.room.id, args.id)
  }

  skillLevel(_args, exec) {
    const scope = this.scope(exec)
    if (scope.kind !== 'group') throw new SchedulerError('group_session_required', 'Use your group session')
    return { level: this.scheduler.botLevel(scope.room.id, scope.botId) }
  }

  skillSearch(args, exec) {
    const scope = this.scope(exec)
    if (scope.kind !== 'group') throw new SchedulerError('group_session_required', 'Use your group session')
    const level = this.scheduler.botLevel(scope.room.id, scope.botId)
    return { level, skills: this.knowledge?.searchSkills(scope.room.id, level.tier, args.query, args.tags) ?? [] }
  }

  skillOpen(args, exec) {
    const scope = this.scope(exec)
    if (scope.kind !== 'group') throw new SchedulerError('group_session_required', 'Use your group session')
    const level = this.scheduler.botLevel(scope.room.id, scope.botId)
    if (!this.knowledge) throw new SchedulerError('skill_not_accessible', 'No approved skill in this group')
    const skill = this.knowledge.openSkill(scope.room.id, level.tier, args.id)
    const publication = this.knowledge.skillPublication(scope.room.id, level.tier, args.id)
    const content = readPublishedSkill(publication)
    const session = exec.session?.id ?? exec.agent?.session?.id ?? exec.agent?.id ?? scope.botId
    const plan = this.scheduler.currentPlanId(scope.room.id)
    const key = plan ? ['plan',plan,scope.botId] : ['session',session,scope.botId]
    this.knowledge.recordSkillUse(scope.room.id, scope.botId, session, skill.id, JSON.stringify(key))
    return { level, skill, publication: { path: publication.path, digest: publication.digest }, content }
  }

  skillScore(args, exec) {
    const scope = this.scope(exec, undefined, { leader: true })
    if (scope.kind !== 'group') throw new SchedulerError('group_session_required', 'Score in the source group')
    if (!this.knowledge) throw new SchedulerError('knowledge_unavailable', 'The long-term knowledge database is unavailable')
    if (!args.cycleId) {
      if (args.ratings) throw new SchedulerError('cycle_required', 'Select the exact pending cycle')
      return { pending: this.knowledge.lifecycle.due(scope.room.id) }
    }
    const rating = this.knowledge.lifecycle.rate(scope.room.id, args.cycleId, scope.botId, args.ratings)
    return { rating, cleanup: this.knowledge.lifecycle.cleanup() }
  }

  memorySearch(args, exec) {
    const scope = this.scope(exec)
    if (scope.kind !== 'group') throw new SchedulerError('group_session_required', 'Search from your current group session')
    const current = this.scheduler.searchMarks(scope.room.id, args.query)
    const archived = this.knowledge?.searchArchivedMarks(scope.room.id, args.query) ?? []
    const seen = new Set(current.map(mark => mark.keyword))
    return { matches: [...current, ...archived.filter(mark => !seen.has(mark.keyword))] }
  }

  memoryOpen(args, exec) {
    const scope = this.scope(exec)
    if (scope.kind !== 'group') throw new SchedulerError('group_session_required', 'Open from your current group session')
    try { return { node: this.scheduler.openMark(scope.room.id, args.keyword) } }
    catch (error) {
      if (!(error instanceof SchedulerError) || !['mark_not_found', 'node_not_found'].includes(error.code)) throw error
      if (!this.knowledge) throw error
      return { node: this.knowledge.openArchivedMark(scope.room.id, args.keyword) }
    }
  }
}

function runTest(command, workdir, timeoutMs) {
  return new Promise(resolve => {
    let child
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try { child?.kill('SIGKILL') } catch { /* already gone */ }
      finish({ exit_code: null, error: `test timeout after ${timeoutMs} ms` })
    }, timeoutMs)
    try {
      child = spawn(command, { cwd: workdir, shell: true, windowsHide: true, stdio: 'ignore' })
      child.once('error', error => finish({ exit_code: null, error: error.message }))
      child.once('exit', (code, signal) => finish({ exit_code: code, ...(signal ? { error: `signal:${signal}` } : {}) }))
    } catch (error) {
      finish({ exit_code: null, error: error.message })
    }
  })
}
