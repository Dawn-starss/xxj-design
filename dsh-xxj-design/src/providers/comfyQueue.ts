export interface ComfyQueueState {
  running: number
  pending: number
}

function queueArray(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value)) throw new Error('ComfyUI queue response is missing ' + name)
  return value
}

export async function readComfyQueueState(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 30_000,
): Promise<ComfyQueueState> {
  const url = new URL(baseUrl)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('ComfyUI queue URL must use HTTP or HTTPS')
  }
  const response = await fetchImpl(url.toString().replace(/\/+$/, '') + '/queue', {
    method: 'GET',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error('ComfyUI queue preflight failed with HTTP ' + response.status)
  const body = await response.json() as { queue_running?: unknown; queue_pending?: unknown }
  return {
    running: queueArray(body.queue_running, 'queue_running').length,
    pending: queueArray(body.queue_pending, 'queue_pending').length,
  }
}

export async function assertComfyuiQueueIdle(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 30_000,
): Promise<void> {
  const state = await readComfyQueueState(baseUrl, fetchImpl, timeoutMs)
  if (state.running > 0 || state.pending > 0) {
    throw new Error('ComfyUI queue is not idle (running=' + state.running + ', pending=' + state.pending + '). Wait for current jobs to finish or restart the local service before running scene variants.')
  }
}
