import assert from 'node:assert/strict'
import test from 'node:test'
import { assertComfyuiQueueIdle, readComfyQueueState } from '../src/providers/comfyQueue.ts'

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}

test('ComfyUI queue preflight accepts an idle local queue', async () => {
  const calls: string[] = []
  const fetchImpl = (async (input) => {
    calls.push(String(input))
    return json({ queue_running: [], queue_pending: [] })
  }) as typeof fetch
  await assertComfyuiQueueIdle('http://127.0.0.1:8188/', fetchImpl)
  assert.deepEqual(calls, ['http://127.0.0.1:8188/queue'])
})

test('ComfyUI queue preflight rejects a stale running prompt', async () => {
  const fetchImpl = (async () => json({ queue_running: [[43, 'stale-prompt']], queue_pending: [] })) as typeof fetch
  await assert.rejects(() => assertComfyuiQueueIdle('http://127.0.0.1:8188', fetchImpl), /queue is not idle \(running=1, pending=0\)/)
})

test('ComfyUI queue preflight rejects pending prompts before creating output', async () => {
  const fetchImpl = (async () => json({ queue_running: [], queue_pending: [[44, 'pending-prompt']] })) as typeof fetch
  await assert.rejects(() => assertComfyuiQueueIdle('http://127.0.0.1:8188', fetchImpl), /queue is not idle \(running=0, pending=1\)/)
})

test('ComfyUI queue preflight rejects malformed queue responses', async () => {
  const fetchImpl = (async () => json({ queue_running: null, queue_pending: [] })) as typeof fetch
  await assert.rejects(() => readComfyQueueState('http://127.0.0.1:8188', fetchImpl), /missing queue_running/)
})

test('ComfyUI queue preflight surfaces HTTP failures', async () => {
  const fetchImpl = (async () => json({ error: 'offline' }, 503)) as typeof fetch
  await assert.rejects(() => readComfyQueueState('http://127.0.0.1:8188', fetchImpl), /HTTP 503/)
})
