import { hostText, t } from './i18n.js'
import { markNoted, noteClientError } from './diagnostics.js'

const ROUTE = 'api/bot'
// Refusals carry a message meant for the user, who sees it where they acted.
const REFUSALS = new Set(['bot/refused', 'bot/invalid', 'bot/read-only', 'bot/not-found', 'bot/browser-off'])

// Only these read-only routes can be safely replayed after a transport failure.
const RECOVERABLE_READS = new Set(['group-rows', 'taskflow-state'])
const READ_RETRY_DELAYS = [250, 750]

function waitForReadRetry(ms, signal) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

async function fetchRoute(endpoint, payload, signal) {
  // Document-relative so the Web UI keeps working under a mounted base path.
  const options = {
    method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint, payload: payload ?? null }), signal,
  }
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted()
    try { return await fetch(ROUTE, options) }
    catch (error) {
      const delay = READ_RETRY_DELAYS[attempt]
      if (error?.name === 'AbortError' || !RECOVERABLE_READS.has(endpoint) || delay === undefined) throw error
      await waitForReadRetry(delay, signal)
    }
  }
}

export const call = async (endpoint, payload, signal) => {
  let response
  try {
    response = await fetchRoute(endpoint, payload, signal)
    signal?.throwIfAborted()
  } catch (error) {
    if (signal?.aborted) throw signal.reason
    if (error?.name === 'AbortError') throw error
    noteClientError(endpoint, Object.assign(new Error(`network error: ${error?.message ?? error}`), { code: 'NETWORK' }))
    // The browser's own text ("Failed to fetch", "Load failed") does not say what failed.
    throw markNoted(Object.assign(new Error(t('Could not reach DSH. Check that it is still running.')), { code: 'NETWORK', cause: error }))
  }
  if (!response.ok) {
    const error = Object.assign(new Error(hostText(`HTTP ${response.status}`)), { code: `HTTP_${response.status}` })
    noteClientError(endpoint, error)
    throw error
  }
  const result = await response.json()
  if (!result.ok) {
    const code = result.error?.code ?? 'bot/error'
    const message = hostText(result.error?.message ?? 'Request failed')
    const error = Object.assign(new Error(code === 'bot/internal' ? `${message} ${t('Settings → Feedback has the details.')}` : message), { code })
    if (!REFUSALS.has(code)) {
      noteClientError(endpoint, Object.assign(new Error(result.error?.message ?? 'Request failed'), { code }))
      markNoted(error)
    }
    throw error
  }
  return result.value
}

export async function downloadAttachment(payload, signal) {
  let response
  try {
    response = await fetchRoute('attachment-download', payload, signal)
    signal?.throwIfAborted()
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    if (error?.name === 'AbortError') throw error
    noteClientError('attachment-download', Object.assign(new Error(`network error: ${error?.message ?? error}`), { code: 'NETWORK' }))
    throw markNoted(Object.assign(new Error(t('Could not reach DSH. Check that it is still running.')), { code: 'NETWORK', cause: error }))
  }
  if (!response.ok) throw Object.assign(new Error(hostText(`HTTP ${response.status}`)), { code: `HTTP_${response.status}` })
  if ((response.headers.get('content-type') ?? '').includes('application/json')) {
    const result = await response.json()
    if (!result.ok) {
      const code = result.error?.code ?? 'bot/error'
      const error = Object.assign(new Error(hostText(result.error?.message ?? 'Request failed')), { code })
      if (!REFUSALS.has(code)) noteClientError('attachment-download', error)
      throw error
    }
    throw new Error(t('Could not download attachment. Try again.'))
  }
  const blob = await response.blob()
  signal?.throwIfAborted()
  const header = response.headers.get('content-disposition') ?? ''
  let filename = 'attachment'
  const encoded = header.match(/filename\*=UTF-8''([^;]+)/i)?.[1]
  if (encoded) { try { filename = decodeURIComponent(encoded) } catch {} }
  const url = URL.createObjectURL(blob)
  try {
    const link = Object.assign(document.createElement('a'), { href: url, download: filename })
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
}
