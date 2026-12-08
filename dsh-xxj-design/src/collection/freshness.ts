import type { FreshnessResult, FreshnessStatus, ProductSnapshot } from './types.ts'

export function getFreshnessStatus(input: {
  snapshot?: ProductSnapshot | undefined
  now: string
  ttlSeconds: number
  blocked?: boolean | undefined
}): FreshnessResult {
  if (input.blocked) return { status: 'blocked', reason: 'collection is blocked or cooling' }
  if (!input.snapshot) return { status: 'missing', reason: 'no cached snapshot' }
  if (!Number.isFinite(input.ttlSeconds) || input.ttlSeconds < 0) throw new Error('ttlSeconds must be non-negative')
  const capturedMs = Date.parse(input.snapshot.capturedAt)
  const nowMs = Date.parse(input.now)
  if (!Number.isFinite(capturedMs) || !Number.isFinite(nowMs)) throw new Error('invalid freshness timestamp')
  const ageSeconds = Math.max(0, Math.floor((nowMs - capturedMs) / 1000))
  const refreshAfter = new Date(capturedMs + input.ttlSeconds * 1000).toISOString()
  const status: FreshnessStatus = ageSeconds <= input.ttlSeconds ? 'fresh' : 'stale'
  return { status, ageSeconds, refreshAfter }
}

export function cacheFirstAction(status: FreshnessStatus): 'use-cache' | 'use-stale-and-refresh' | 'collect' | 'stop-for-user' {
  if (status === 'fresh') return 'use-cache'
  if (status === 'stale') return 'use-stale-and-refresh'
  if (status === 'missing') return 'collect'
  return 'stop-for-user'
}
