import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openCollectionStore,
  type CollectionStore,
  type ProductSnapshotInput,
} from '../src/collection/index.ts'
import {
  importOfflineSnapshotsBatch,
  runOfflineCollectionPipeline,
  type OfflineSnapshotInput,
} from '../src/collection/pipeline.ts'

function setup(t: TestContext): { store: CollectionStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-collection-pipeline-'))
  const store = openCollectionStore({ dataDir: dir })
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  return { store, dir }
}

function snapshot(overrides: Partial<ProductSnapshotInput> = {}): ProductSnapshotInput {
  return {
    platform: 'taobao',
    platformProductId: 'item-1',
    title: '珍珠项链',
    price: 129,
    sales: 20,
    sourceUrl: 'https://example.invalid/item/1',
    licenseNote: 'offline-fixture',
    capturedAt: '2026-12-01T00:00:00.000Z',
    collectedAt: '2026-12-01T00:00:00.000Z',
    mainImages: [{ url: 'https://example.invalid/main-1.jpg', hash: 'a'.repeat(64), localPath: '/fixture/main-1.jpg', role: 'hero' }],
    detailImages: [{ url: 'https://example.invalid/detail-1.jpg', hash: 'b'.repeat(64), narrativeRole: 'material' }],
    skus: [{ platformSkuId: 'sku-1', name: '米白', specs: { 颜色: '米白' }, price: 129 }],
    titleFeatures: [{ featureType: 'material', value: '珍珠', weight: 0.9 }],
    pageFeatures: [{ featureType: 'layout', value: 'three-up' }],
    ...overrides,
  }
}

function offlineSnapshot(overrides: Partial<OfflineSnapshotInput> = {}): OfflineSnapshotInput {
  const { platform: _platform, platformProductId: _platformProductId, ...offline } = snapshot()
  return { ...offline, ...overrides }
}

test('fresh cache hit ignores a supplied offline snapshot', (t) => {
  const { store } = setup(t)
  store.ingestProductSnapshot(snapshot())

  const result = runOfflineCollectionPipeline({
    store,
    platformProductId: 'item-1',
    now: '2026-12-01T00:00:30.000Z',
    ttlSeconds: 60,
    offlineSnapshot: offlineSnapshot({ title: '不应写入的标题', capturedAt: '2026-12-01T00:00:30.000Z' }),
  })

  assert.equal(result.status, 'cache-hit')
  if (result.status === 'cache-hit') {
    assert.equal(result.cache.snapshot?.title, '珍珠项链')
    assert.equal(result.freshness.status, 'fresh')
  }
  assert.equal(store.counts().product_snapshots, 1)
})

test('stale cache ingests the supplied offline snapshot', (t) => {
  const { store } = setup(t)
  store.ingestProductSnapshot(snapshot())

  const result = runOfflineCollectionPipeline({
    store,
    platformProductId: 'item-1',
    now: '2026-12-01T00:02:00.000Z',
    ttlSeconds: 60,
    offlineSnapshot: offlineSnapshot({
      title: '淡水珍珠项链',
      price: 149,
      capturedAt: '2026-12-01T00:02:00.000Z',
      collectedAt: '2026-12-01T00:02:00.000Z',
    }),
  })

  assert.equal(result.status, 'ingested')
  if (result.status === 'ingested') {
    assert.equal(result.result.created, true)
    assert.equal(result.result.snapshot.title, '淡水珍珠项链')
    assert.equal(result.freshness.status, 'fresh')
  }
  assert.equal(store.counts().product_snapshots, 2)
})

test('missing cache without a snapshot is queued and returned blocked', (t) => {
  const { store } = setup(t)

  const result = runOfflineCollectionPipeline({
    store,
    platformProductId: 'missing-item',
    now: '2026-12-01T00:00:00.000Z',
    ttlSeconds: 60,
  })

  assert.equal(result.status, 'blocked')
  if (result.status === 'blocked') {
    assert.equal(result.queue.status, 'queued')
    assert.equal(result.queue.taskType, 'product_refresh')
    assert.equal(result.freshness.status, 'missing')
  }
  assert.equal(store.counts().products, 0)
  assert.equal(store.listCollectionQueue({ status: 'queued' }).length, 1)
})

test('repeated snapshot import is idempotent even when the cache is stale', (t) => {
  const { store } = setup(t)
  const offline = offlineSnapshot()

  const first = runOfflineCollectionPipeline({
    store,
    platformProductId: 'item-1',
    now: '2026-12-01T00:00:00.000Z',
    ttlSeconds: 60,
    offlineSnapshot: offline,
  })
  const second = runOfflineCollectionPipeline({
    store,
    platformProductId: 'item-1',
    now: '2026-12-01T00:02:00.000Z',
    ttlSeconds: 60,
    offlineSnapshot: offline,
  })

  assert.equal(first.status, 'ingested')
  assert.equal(second.status, 'ingested')
  if (first.status === 'ingested' && second.status === 'ingested') {
    assert.equal(first.result.created, true)
    assert.equal(second.result.created, false)
    assert.equal(second.result.snapshot.id, first.result.snapshot.id)
  }
  assert.equal(store.counts().products, 1)
  assert.equal(store.counts().product_snapshots, 1)
  assert.equal(store.counts().change_events, 0)
})

test('batch import continues after an item failure and keeps the error visible', (t) => {
  const { store } = setup(t)

  const result = importOfflineSnapshotsBatch({
    store,
    now: '2026-12-01T00:00:00.000Z',
    ttlSeconds: 60,
    items: [
      { platformProductId: 'item-1', offlineSnapshot: offlineSnapshot() },
      { platformProductId: 'bad-item', offlineSnapshot: offlineSnapshot({ title: '' }) },
      snapshot({ platformProductId: 'item-3', title: '第三件商品' }),
    ],
  })

  assert.equal(result.total, 3)
  assert.equal(result.succeeded, 2)
  assert.equal(result.ingested, 2)
  assert.equal(result.cacheHits, 0)
  assert.equal(result.blocked, 0)
  assert.equal(result.failed, 1)
  assert.deepEqual(result.results.map((item) => item.status), ['ingested', 'failed', 'ingested'])
  const failure = result.results[1]
  assert.ok(failure?.status === 'failed')
  if (failure?.status === 'failed') assert.match(failure.error, /title.*required/)
  assert.equal(store.counts().products, 2)
})
