import { taskMessageOf } from '../shared/taskflow-message.js'

export const TASK_BULLETIN_NODE_KIND = 'ds-bot-task-bulletin'

export function installTaskBulletinProjection(ctx) {
  if (typeof ctx.uiConversation?.events?.register !== 'function') return () => {}
  return ctx.uiConversation.events.register({
    kind: TASK_BULLETIN_NODE_KIND, target: 'chat',
    match: { 'user/message': event => {
      const source = event.data?.source
      const task = taskMessageOf(event.data)
      if (source?.kind !== 'taskflow' || source.role !== 'post' || !task || typeof task.planId !== 'string' || typeof source.roomId !== 'string') return null
      // A retained window can begin after assignment; the first visible event anchors this plan.
      return { id: JSON.stringify([source.roomId, task.planId]), role: 'start' }
    } },
    start: (_context, matched) => ({
      roomId: matched.event.data.source.roomId,
      planId: taskMessageOf(matched.event.data).planId,
    }),
    update: context => context.state,
    publication: () => 'immediate',
    buildViewNode: context => !context.start || !context.state ? null : ({
      key: context.key, id: context.id, kind: TASK_BULLETIN_NODE_KIND, target: 'chat',
      anchorSeq: context.start.event.seq, location: context.start.location,
      visibility: 'visible', groupTree: 'exchange',
      data: { ...context.state, anchorSeq: context.start.event.seq },
    }),
  })
}
