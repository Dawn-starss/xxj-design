import { collect_taobao, type CollectTaobaoInput, type CollectTaobaoResult } from '../tools/index.ts'
import type { CollectionStore, ProductSnapshotInput } from './index.ts'

export type OfflineSnapshotInput = Omit<ProductSnapshotInput, 'platform' | 'platformProductId'>

export interface OfflineCollectionPipelineInput extends Omit<CollectTaobaoInput, 'offlineSnapshot'> {
  offlineSnapshot?: OfflineSnapshotInput | undefined
}

export type OfflineCollectionPipelineResult = CollectTaobaoResult

/**
 * Run the cache-first, offline-only product collection contract.
 *
 * This is deliberately a thin reusable entrypoint over collect_taobao: fresh cache
 * entries are returned without mutation, stale/missing entries ingest only an explicit
 * offline snapshot, and stale/missing entries without a snapshot are queued and blocked.
 * No network, browser, login or provider code is reachable from this module.
 */
export function runOfflineCollectionPipeline(input: OfflineCollectionPipelineInput): OfflineCollectionPipelineResult {
  return collect_taobao(input)
}

export type OfflineCollectionBatchItem =
  | {
      platformProductId: string
      platform?: string | undefined
      offlineSnapshot?: OfflineSnapshotInput | undefined
      /** Convenience alias for JSON-facing callers. */
      snapshot?: OfflineSnapshotInput | undefined
    }
  | ProductSnapshotInput

export interface OfflineCollectionBatchInput {
  store: CollectionStore
  items: readonly OfflineCollectionBatchItem[]
  platform?: string | undefined
  now?: string | undefined
  ttlSeconds?: number | undefined
}

export type OfflineCollectionBatchItemResult =
  | {
      index: number
      platform: string
      platformProductId: string
      status: 'cache-hit' | 'ingested'
      result: Extract<OfflineCollectionPipelineResult, { status: 'cache-hit' | 'ingested' }>
    }
  | {
      index: number
      platform: string
      platformProductId: string
      status: 'blocked'
      result: Extract<OfflineCollectionPipelineResult, { status: 'blocked' }>
    }
  | {
      index: number
      platform: string
      platformProductId: string
      status: 'failed'
      error: string
    }

export interface OfflineCollectionBatchResult {
  total: number
  succeeded: number
  cacheHits: number
  ingested: number
  blocked: number
  failed: number
  results: OfflineCollectionBatchItemResult[]
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function identifyBatchItem(item: unknown, fallbackPlatform: string): { platform: string; platformProductId: string } {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    return { platform: fallbackPlatform, platformProductId: '<invalid>' }
  }
  const record = item as Record<string, unknown>
  return {
    platform: typeof record.platform === 'string' && record.platform.trim() ? record.platform : fallbackPlatform,
    platformProductId: typeof record.platformProductId === 'string' && record.platformProductId.trim()
      ? record.platformProductId
      : '<invalid>',
  }
}

function normalizeBatchItem(item: OfflineCollectionBatchItem): {
  platform: string
  platformProductId: string
  offlineSnapshot?: OfflineSnapshotInput | undefined
} {
  if ('title' in item) {
    const { platform, platformProductId, ...offlineSnapshot } = item
    return { platform, platformProductId, offlineSnapshot }
  }
  if (item.offlineSnapshot !== undefined && item.snapshot !== undefined) {
    throw new Error('provide either offlineSnapshot or snapshot, not both')
  }
  const offlineSnapshot = item.offlineSnapshot ?? item.snapshot
  return {
    platform: item.platform ?? 'taobao',
    platformProductId: item.platformProductId,
    ...(offlineSnapshot !== undefined ? { offlineSnapshot } : {}),
  }
}

/**
 * Process an explicit batch one item at a time. Item failures are retained in the
 * result and do not abort later items, so partial imports remain observable.
 */
export function importOfflineSnapshotsBatch(input: OfflineCollectionBatchInput): OfflineCollectionBatchResult {
  const now = input.now ?? new Date().toISOString()
  const ttlSeconds = input.ttlSeconds ?? 86400
  const fallbackPlatform = input.platform ?? 'taobao'
  const results: OfflineCollectionBatchItemResult[] = []

  for (const [index, item] of input.items.entries()) {
    const identity = identifyBatchItem(item, fallbackPlatform)
    try {
      const normalized = normalizeBatchItem(item)
      const result = runOfflineCollectionPipeline({
        store: input.store,
        platform: normalized.platform,
        platformProductId: normalized.platformProductId,
        now,
        ttlSeconds,
        ...(normalized.offlineSnapshot !== undefined ? { offlineSnapshot: normalized.offlineSnapshot } : {}),
      })
      if (result.status === 'blocked') {
        results.push({ index, ...identity, status: 'blocked', result })
      } else {
        results.push({ index, ...identity, status: result.status, result })
      }
    } catch (error) {
      results.push({ index, ...identity, status: 'failed', error: errorMessage(error) })
    }
  }

  const cacheHits = results.filter((item) => item.status === 'cache-hit').length
  const ingested = results.filter((item) => item.status === 'ingested').length
  const blocked = results.filter((item) => item.status === 'blocked').length
  const failed = results.filter((item) => item.status === 'failed').length
  return {
    total: results.length,
    succeeded: cacheHits + ingested,
    cacheHits,
    ingested,
    blocked,
    failed,
    results,
  }
}

export function runOfflineCollectionBatch(input: OfflineCollectionBatchInput): OfflineCollectionBatchResult {
  return importOfflineSnapshotsBatch(input)
}
