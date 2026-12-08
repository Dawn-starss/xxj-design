import type { CollectionQueueStatus } from './types.ts'

export type CollectionOutcome = 'succeeded' | 'failed' | 'blocked' | 'cooling'

export interface RetryPolicy {
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
}

export interface TransitionDecision {
  status: CollectionQueueStatus
  nextRunAt?: string | undefined
  cooldownUntil?: string | undefined
  retry: boolean
  terminal: boolean
}

const allowed: Record<CollectionQueueStatus, CollectionQueueStatus[]> = {
  queued: ['running'],
  running: ['succeeded', 'failed', 'blocked', 'cooling'],
  succeeded: [],
  failed: ['queued'],
  blocked: [],
  cooling: ['queued'],
}

export function canTransition(from: CollectionQueueStatus, to: CollectionQueueStatus): boolean {
  return allowed[from].includes(to)
}

export function retryDelayMs(attempt: number, policy: RetryPolicy): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new Error('attempt must be a positive integer')
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1) throw new Error('maxAttempts must be a positive integer')
  if (attempt > policy.maxAttempts) throw new Error('attempt exceeds maxAttempts retry bound')
  if (policy.baseDelayMs < 0 || policy.maxDelayMs < policy.baseDelayMs) throw new Error('invalid retry delay policy')
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1))
}

export function decideRunningOutcome(input: {
  outcome: CollectionOutcome
  attempts: number
  now: string
  policy: RetryPolicy
  cooldownUntil?: string | undefined
  error?: string | undefined
}): TransitionDecision {
  const nowMs = Date.parse(input.now)
  if (!Number.isFinite(nowMs)) throw new Error('now must be an ISO timestamp')
  if (input.outcome === 'succeeded') return { status: 'succeeded', retry: false, terminal: true }
  if (input.outcome === 'blocked') return { status: 'blocked', retry: false, terminal: true }
  if (input.outcome === 'cooling') {
    if (!input.cooldownUntil || Date.parse(input.cooldownUntil) <= nowMs) {
      throw new Error('cooling requires a future cooldownUntil')
    }
    return { status: 'cooling', cooldownUntil: input.cooldownUntil, retry: false, terminal: false }
  }
  if (input.attempts >= input.policy.maxAttempts) return { status: 'failed', retry: false, terminal: true }
  const next = new Date(nowMs + retryDelayMs(input.attempts, input.policy)).toISOString()
  return { status: 'queued', nextRunAt: next, retry: true, terminal: false }
}

export function releaseCooling(status: CollectionQueueStatus, now: string, cooldownUntil?: string): CollectionQueueStatus {
  if (status !== 'cooling') return status
  if (!cooldownUntil) return 'blocked'
  return Date.parse(now) >= Date.parse(cooldownUntil) ? 'queued' : 'cooling'
}
