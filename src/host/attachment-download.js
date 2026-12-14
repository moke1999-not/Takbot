const MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024
const validId = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value)
const json = (status, code, message) => new Response(JSON.stringify({ ok: false, error: { code, message, details: {} } }), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
})
const filenameOf = value => Array.from(value, char => {
  const code = char.charCodeAt(0)
  return char === '/' || char === '\\' || code < 32 || code === 127 ? '_' : char
}).slice(0, 180).join('') || 'attachment'

function ownedSession(rt, sessionId) {
  const botId = rt.chatOwners?.get(sessionId)
  if (botId !== undefined && rt.botOf?.(botId)) return true
  const roomId = rt.roomOwners?.get(sessionId)
  if (roomId !== undefined && rt.roomOf?.(sessionId)) return true
  const member = rt.groupOwners?.get(sessionId)
  if (member?.botId && member.roomId && rt.botOf?.(member.botId)
    && rt.roomOf?.(member.roomId)?.members?.includes(member.botId)) return true
  const past = rt.pastOwners?.get(sessionId)
  return Boolean(past?.roomId === undefined && past?.botId && rt.botOf?.(past.botId)
    || past?.roomId && past?.botId === undefined && rt.roomOf?.(past.roomId)
    || past?.roomId && past?.botId && rt.botOf?.(past.botId)
      && rt.roomOf?.(past.roomId)?.members?.includes(past.botId))
}

function headerName(name) {
  const encoded = encodeURIComponent(filenameOf(name)).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename*=UTF-8''${encoded}`
}

/** Download only a file reference present in the exact durable user message. */
export async function downloadAttachment(rt, payload, requestSignal) {
  const sessionId = payload?.sessionId
  const seq = payload?.seq
  const attachmentId = payload?.attachmentId
  if (typeof sessionId !== 'string' || !Number.isSafeInteger(seq) || seq < 0 || !validId(attachmentId)) {
    return json(200, 'bot/invalid', 'This attachment request is invalid.')
  }
  try {
    await rt.refresh()
    if (!ownedSession(rt, sessionId)) return json(200, 'bot/refused', 'This attachment is not available in that conversation.')
    const controller = rt.ctx?.sessionController
    if (typeof controller?.page !== 'function') return json(200, 'bot/not-ready', 'Conversation history is unavailable.')
    const page = await controller.page({
      address: { kind: 'session', sessionId }, throughSeq: seq, beforeSeq: seq + 1, maxMessages: 1,
    }, requestSignal)
    const event = page.records?.map(record => record.event).find(item => item?.seq === seq)
    if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user' || !Array.isArray(event.data?.content)) {
      return json(200, 'bot/refused', 'This attachment is not part of that user message.')
    }
    const block = event.data.content.find(item => item?.type === 'file' && item.attachment?.attachmentId === attachmentId)
    const name = block?.attachment?.name
    const unsafeName = typeof name === 'string' && Array.from(name).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    if (!block || !validId(block.attachment.attachmentId) || typeof name !== 'string'
      || name.length > 255 || unsafeName
      || !Number.isSafeInteger(block.attachment.bytes) || block.attachment.bytes < 0
      || block.attachment.bytes > MAX_DOWNLOAD_BYTES) {
      return json(200, 'bot/refused', 'This attachment is unavailable or exceeds the 128 MB download limit.')
    }
    if (requestSignal?.aborted) return json(200, 'bot/refused', 'The download was cancelled.')
    let attachments
    try { attachments = rt.ctx?.get?.('attachments') } catch { attachments = undefined }
    if (typeof attachments?.readFileStream !== 'function') return json(200, 'bot/unavailable', 'File downloads are not supported by this DSH installation.')

    const ref = { attachmentId: block.attachment.attachmentId, name: block.attachment.name, bytes: block.attachment.bytes }
    const abort = new AbortController()
    const cancel = () => abort.abort(requestSignal?.reason)
    requestSignal?.addEventListener('abort', cancel, { once: true })
    if (requestSignal?.aborted) cancel()
    let iterator
    try { iterator = attachments.readFileStream(ref, abort.signal)[Symbol.asyncIterator]() }
    catch {
      requestSignal?.removeEventListener('abort', cancel)
      return json(200, 'bot/unavailable', 'The attachment could not be read. Try again.')
    }
    let total = 0
    let settled = false
    const cleanup = () => {
      if (settled) return
      settled = true
      requestSignal?.removeEventListener('abort', cancel)
    }
    const stream = new ReadableStream({
      async pull(target) {
        try {
          const next = await iterator.next()
          if (next.done) {
            if (total !== ref.bytes) throw new Error('Attachment size mismatch')
            cleanup()
            target.close()
            return
          }
          const chunk = next.value instanceof Uint8Array ? next.value : new Uint8Array(next.value)
          if (total + chunk.byteLength > ref.bytes) throw new Error('Attachment size mismatch')
          total += chunk.byteLength
          target.enqueue(chunk)
        } catch {
          abort.abort()
          cleanup()
          target.error(new Error('The attachment failed integrity verification. Retry the download.'))
        }
      },
      async cancel(reason) {
        abort.abort(reason)
        cleanup()
        try { await iterator.return?.() } catch {}
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': headerName(ref.name),
        'content-length': String(ref.bytes),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    })
  } catch {
    if (requestSignal?.aborted) return json(200, 'bot/refused', 'The download was cancelled.')
    return json(200, 'bot/unavailable', 'The attachment could not be downloaded. Try again.')
  }
}
