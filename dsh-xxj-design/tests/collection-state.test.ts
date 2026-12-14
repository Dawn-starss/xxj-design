import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  applyCollectionSchema, cacheFirstAction, canTransition, decideRunningOutcome,
  getFreshnessStatus, openCollectionStore, releaseCooling, retryDelayMs,
  type CollectionStore, type ProductSnapshotInput,
} from '../src/collection/index.ts'

function setup(t: TestContext): { store: CollectionStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-collection-'))
  const store = openCollectionStore({ dataDir: dir })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  return { store, dir }
}

function snapshot(overrides: Partial<ProductSnapshotInput> = {}): ProductSnapshotInput {
  return {
    platform: 'taobao', platformProductId: 'item-1', title: '珍珠项链',
    price: 129, sales: 20, sourceUrl: 'https://example.invalid/item/1', licenseNote: 'offline-fixture',
    capturedAt: '2026-12-01T00:00:00.000Z', collectedAt: '2026-12-01T00:01:00.000Z',
    mainImages: [{ url: 'https://example.invalid/main-1.jpg', hash: 'a'.repeat(64), localPath: '/fixture/main-1.jpg', role: 'hero' }],
    detailImages: [{ url: 'https://example.invalid/detail-1.jpg', hash: 'b'.repeat(64), narrativeRole: 'material' }],
    skus: [{ platformSkuId: 'sku-1', name: '米白', specs: { 颜色: '米白' }, price: 129 }],
    titleFeatures: [{ featureType: 'material', value: '珍珠', weight: 0.9 }],
    pageFeatures: [{ featureType: 'layout', value: 'three-up' }],
    ...overrides,
  }
}

const requiredTables = ['products', 'product_snapshots', 'main_images', 'detail_images', 'skus', 'title_features', 'page_features', 'categories', 'category_seeds', 'collection_queue', 'collection_runs', 'change_events', 'research_notes']

test('schema creates all required tables and can be reapplied', (t) => {
  const { store, dir } = setup(t)
  const db = new DatabaseSync(store.databasePath)
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name)
  for (const table of requiredTables) assert.ok(tables.includes(table), table)
  applyCollectionSchema(db)
  assert.equal(store.counts().products, 0)
  assert.ok(store.databasePath.startsWith(dir))
  db.close()
})

test('missing, fresh and stale freshness drive cache-first actions', (t) => {
  const { store } = setup(t)
  assert.equal(store.getFreshness({ platform: 'taobao', platformProductId: 'none', now: '2026-12-01T01:00:00.000Z', ttlSeconds: 60 }).status, 'missing')
  const ingested = store.ingestProductSnapshot(snapshot())
  assert.equal(ingested.created, true)
  const identity = { platform: 'taobao', platformProductId: 'item-1' }
  assert.equal(store.getFreshness({ ...identity, now: '2026-12-01T00:00:30.000Z', ttlSeconds: 60 }).status, 'fresh')
  assert.equal(store.getFreshness({ ...identity, now: '2026-12-01T00:02:00.000Z', ttlSeconds: 60 }).status, 'stale')
  assert.equal(cacheFirstAction('fresh'), 'use-cache')
  assert.equal(cacheFirstAction('stale'), 'use-stale-and-refresh')
  assert.equal(cacheFirstAction('missing'), 'collect')
  assert.equal(cacheFirstAction('blocked'), 'stop-for-user')
  assert.deepEqual(getFreshnessStatus({ now: '2026-12-01T00:00:00.000Z', ttlSeconds: 1, blocked: true }), { status: 'blocked', reason: 'collection is blocked or cooling' })
})

test('identical snapshots dedupe and preserve immutable historical snapshot', (t) => {
  const { store } = setup(t)
  const first = store.ingestProductSnapshot(snapshot())
  const second = store.ingestProductSnapshot(snapshot({ collectedAt: '2026-12-01T02:00:00.000Z' }))
  assert.equal(second.created, false)
  assert.equal(second.snapshot.id, first.snapshot.id)
  assert.equal(second.snapshot.collectedAt, first.snapshot.collectedAt)
  const changed = store.ingestProductSnapshot(snapshot({ title: '淡水珍珠项链', price: 149, sales: 21, capturedAt: '2026-12-01T03:00:00.000Z', collectedAt: '2026-12-01T03:00:01.000Z' }))
  assert.equal(changed.created, true)
  assert.notEqual(changed.snapshot.id, first.snapshot.id)
  const db = new DatabaseSync(store.databasePath)
  const old = db.prepare('SELECT title, price, collected_at FROM product_snapshots WHERE id = ?').get(first.snapshot.id) as { title: string; price: number; collected_at: string }
  assert.deepEqual({ ...old }, { title: '珍珠项链', price: 129, collected_at: '2026-12-01T00:01:00.000Z' })
  assert.throws(() => db.prepare('UPDATE product_snapshots SET title = ? WHERE id = ?').run('tampered', first.snapshot.id), /readonly|immutable/i)
  db.close()
})

test('out-of-order and duplicate snapshots keep the newest captured content current without rewriting change history', (t) => {
  const { store } = setup(t)
  store.ingestProductSnapshot(snapshot({ title: '基线标题', capturedAt: '2026-12-01T08:00:00.000Z' }))
  const newestInput = snapshot({ title: '新标题', capturedAt: '2026-12-01T10:00:00.000Z' })
  const newest = store.ingestProductSnapshot(newestInput)
  const initialEvents = store.getChangeEvents(newest.product.id)
  assert.ok(initialEvents.length > 0)
  const older = store.ingestProductSnapshot(snapshot({ title: '旧标题', capturedAt: '2026-12-01T09:00:00.000Z' }))
  assert.equal(older.created, true)
  assert.equal(store.getCachedProduct({ platform: 'taobao', platformProductId: 'item-1' })?.snapshot?.id, newest.snapshot.id)
  assert.deepEqual(older.changeEvents, [])

  const db = new DatabaseSync(store.databasePath)
  db.prepare('UPDATE products SET current_snapshot_id = ?, title = ? WHERE id = ?').run(older.snapshot.id, older.snapshot.title, newest.product.id)
  db.close()
  const repeatedNewest = store.ingestProductSnapshot({ ...newestInput, collectedAt: '2026-12-01T11:00:00.000Z' })
  assert.equal(repeatedNewest.created, false)
  assert.equal(repeatedNewest.snapshot.id, newest.snapshot.id)
  assert.equal(store.getCachedProduct({ platform: 'taobao', platformProductId: 'item-1' })?.snapshot?.id, newest.snapshot.id)
  assert.deepEqual(repeatedNewest.changeEvents, [])
  assert.deepEqual(store.getChangeEvents(newest.product.id), initialEvents)
  assert.equal(store.getFreshness({ platform: 'taobao', platformProductId: 'item-1', now: '2026-12-01T10:00:30.000Z', ttlSeconds: 60 }).status, 'fresh')
  assert.equal(store.getFreshness({ platform: 'taobao', platformProductId: 'item-1', now: '2026-12-01T10:02:00.000Z', ttlSeconds: 60 }).status, 'stale')
})

test('equal capture times use a stable snapshot identity tie-break independent of import order', (t) => {
  const left = setup(t)
  const right = setup(t)
  const firstInput = snapshot({ title: '同刻甲', capturedAt: '2026-12-01T10:00:00.000Z' })
  const secondInput = snapshot({ title: '同刻乙', capturedAt: '2026-12-01T10:00:00.000Z' })
  const leftFirst = left.store.ingestProductSnapshot(firstInput)
  const leftSecond = left.store.ingestProductSnapshot(secondInput)
  const rightFirst = right.store.ingestProductSnapshot(secondInput)
  const rightSecond = right.store.ingestProductSnapshot(firstInput)
  const expectedId = [leftFirst.snapshot.id, leftSecond.snapshot.id].sort().at(-1)
  assert.equal(left.store.getCachedProduct({ platform: 'taobao', platformProductId: 'item-1' })?.snapshot?.id, expectedId)
  assert.equal(right.store.getCachedProduct({ platform: 'taobao', platformProductId: 'item-1' })?.snapshot?.id, expectedId)
  const leftEvents = left.store.getChangeEvents(leftFirst.product.id)
  const rightEvents = right.store.getChangeEvents(rightFirst.product.id)
  const leftWinnerInput = leftFirst.snapshot.id === expectedId ? firstInput : secondInput
  const rightWinnerInput = rightFirst.snapshot.id === expectedId ? firstInput : secondInput
  assert.equal(left.store.ingestProductSnapshot(leftWinnerInput).created, false)
  assert.equal(right.store.ingestProductSnapshot(rightWinnerInput).created, false)
  assert.deepEqual(left.store.getChangeEvents(leftFirst.product.id), leftEvents)
  assert.deepEqual(right.store.getChangeEvents(rightFirst.product.id), rightEvents)
})

test('cache includes child rows, source provenance and title/page features', (t) => {
  const { store } = setup(t)
  store.upsertCategory({ id: 'necklace', name: '项链', version: 'v1', profile: { label: '项链' } })
  store.ingestProductSnapshot(snapshot({ categoryId: 'necklace' }))
  const cached = store.getCachedProduct({ platform: 'taobao', platformProductId: 'item-1' })
  assert.ok(cached?.snapshot)
  assert.equal(cached.product.categoryId, 'necklace')
  assert.equal(cached.product.sourceUrl, 'https://example.invalid/item/1')
  assert.equal(cached.snapshot.licenseNote, 'offline-fixture')
  assert.equal(cached.snapshot.collectedAt, '2026-12-01T00:01:00.000Z')
  assert.equal(cached.mainImages[0]?.localPath, '/fixture/main-1.jpg')
  assert.equal(cached.detailImages[0]?.narrativeRole, 'material')
  assert.equal((JSON.parse(cached.skus[0]?.specsJson ?? '{}') as Record<string, string>)['颜色'], '米白')
  assert.equal(cached.titleFeatures[0]?.value, '珍珠')
  assert.equal(cached.pageFeatures[0]?.value, 'three-up')
})

test('changed fields emit typed change events and research notes retain sources', (t) => {
  const { store } = setup(t)
  const first = store.ingestProductSnapshot(snapshot())
  const changed = store.ingestProductSnapshot(snapshot({
    title: '淡水珍珠项链', price: 149, sales: 21, capturedAt: '2026-12-01T02:00:00.000Z',
    mainImages: [{ url: 'https://example.invalid/main-2.jpg', hash: 'c'.repeat(64) }],
    skus: [{ platformSkuId: 'sku-1', name: '米白', specs: { 颜色: '米白' }, price: 149 }],
  }))
  assert.deepEqual(changed.changeEvents.map((event) => event.changeType).sort(), ['main_images', 'price', 'sales', 'skus', 'title'])
  for (const event of changed.changeEvents) {
    assert.equal(event.productId, first.product.id)
    assert.equal(event.snapshotId, changed.snapshot.id)
    assert.deepEqual(Object.keys(JSON.parse(event.diffJson)).sort(), ['after', 'before'])
  }
  assert.equal(store.getChangeEvents(first.product.id).length, 5)
  store.upsertCategory({ id: 'necklace', name: '项链', version: 'v1' })
  const note = store.recordResearchNote({ categoryId: 'necklace', note: '用户偏好', sourceRefs: ['user-message-1'], sourceType: 'human', createdAt: '2026-12-01T00:00:00.000Z' })
  assert.equal(note.note, '用户偏好')
  assert.deepEqual(JSON.parse(note.sourceRefsJson), ['user-message-1'])
})

test('category seeds dedupe on immutable identity', (t) => {
  const { store } = setup(t)
  store.upsertCategory({ id: 'necklace', name: '项链', version: 'v1' })
  const first = store.upsertCategorySeed({ categoryId: 'necklace', keyword: '珍珠项链', priceBand: '100-200', shopTier: 'C' })
  const second = store.upsertCategorySeed({ categoryId: 'necklace', keyword: '珍珠项链', priceBand: '100-200', shopTier: 'C', priority: 99 })
  assert.equal(first.id, second.id)
  assert.equal(second.priority, 99)
  assert.equal(store.counts().category_seeds, 1)
})

test('queue claim is atomic, failed retries are delayed and blocked is terminal', (t) => {
  const { store } = setup(t)
  store.upsertCategory({ id: 'necklace', name: '项链', version: 'v1' })
  const queued = store.enqueueCollection({ taskType: 'category_search', categoryId: 'necklace', keyword: '珍珠', dateWindow: '2026-12-01', now: '2026-12-01T00:00:00.000Z', maxAttempts: 2 })
  assert.equal(store.enqueueCollection({ taskType: 'category_search', categoryId: 'necklace', keyword: '珍珠', dateWindow: '2026-12-01', now: '2026-12-01T00:00:00.000Z' }).id, queued.id)
  const claim = store.claimNextCollection({ now: '2026-12-01T00:00:00.000Z', triggerReason: 'test', source: 'offline-test' })
  assert.ok(claim)
  assert.equal(claim.queue.status, 'running')
  assert.equal(claim.run.attempt, 1)
  assert.equal(store.claimNextCollection({ now: '2026-12-01T00:00:00.000Z' }), undefined)
  const retry = store.finishCollection({ runId: claim.run.id, outcome: 'failed', error: 'offline failure', now: '2026-12-01T00:00:01.000Z', retryPolicy: { baseDelayMs: 1000, maxDelayMs: 1000 } })
  assert.equal(retry.queue.status, 'queued')
  assert.equal(retry.run.status, 'failed')
  assert.equal(retry.queue.nextRunAt, '2026-12-01T00:00:02.000Z')
  assert.equal(store.claimNextCollection({ now: '2026-12-01T00:00:01.500Z' }), undefined)
  const second = store.claimNextCollection({ now: '2026-12-01T00:00:02.000Z' })
  assert.ok(second)
  const blocked = store.finishCollection({ runId: second.run.id, outcome: 'blocked', error: 'captcha', now: '2026-12-01T00:00:03.000Z' })
  assert.equal(blocked.queue.status, 'blocked')
  assert.equal(store.claimNextCollection({ now: '2026-12-02T00:00:00.000Z' }), undefined)
  assert.throws(() => store.finishCollection({ runId: second.run.id, outcome: 'succeeded', now: '2026-12-01T00:00:04.000Z' }), /not running/i)
})

test('cooling stops until deadline then releases automatically', (t) => {
  const { store } = setup(t)
  const queued = store.enqueueCollection({ taskType: 'product_refresh', platform: 'taobao', platformProductId: 'item-1', dateWindow: '2026-12-01', now: '2026-12-01T00:00:00.000Z' })
  const claim = store.claimNextCollection({ now: '2026-12-01T00:00:00.000Z' })
  assert.ok(claim)
  const finished = store.finishCollection({ runId: claim.run.id, outcome: 'cooling', cooldownUntil: '2026-12-01T01:00:00.000Z', now: '2026-12-01T00:00:01.000Z' })
  assert.equal(finished.queue.status, 'cooling')
  assert.equal(store.claimNextCollection({ now: '2026-12-01T00:59:59.000Z' }), undefined)
  const next = store.claimNextCollection({ now: '2026-12-01T01:00:00.000Z' })
  assert.ok(next)
  assert.equal(next.queue.id, queued.id)
  assert.equal(next.run.attempt, 2)
})

test('product refresh dedupe includes product identity', (t) => {
  const { store } = setup(t)
  const first = store.enqueueCollection({ taskType: 'product_refresh', platform: 'taobao', platformProductId: 'item-1', dateWindow: '2026-12-01', now: '2026-12-01T00:00:00.000Z' })
  const repeated = store.enqueueCollection({ taskType: 'product_refresh', platform: 'taobao', platformProductId: 'item-1', categoryId: 'other-category', keyword: 'other-keyword', priceBand: 'other-band', dateWindow: '2026-12-01', now: '2026-12-01T00:01:00.000Z', payload: { reason: 'different-payload' } })
  const other = store.enqueueCollection({ taskType: 'product_refresh', platform: 'taobao', platformProductId: 'item-2', dateWindow: '2026-12-01', now: '2026-12-01T00:01:00.000Z' })
  assert.equal(repeated.id, first.id)
  assert.notEqual(other.id, first.id)
  assert.throws(() => store.enqueueCollection({ taskType: 'product_refresh', dateWindow: '2026-12-01' }), /platform and platformProductId are required/)
})

test('state machine enforces allowed transitions and retry bounds', () => {
  assert.equal(canTransition('queued', 'running'), true)
  assert.equal(canTransition('blocked', 'queued'), false)
  assert.equal(canTransition('succeeded', 'running'), false)
  const policy = { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 5000 }
  assert.equal(retryDelayMs(1, policy), 1000)
  assert.equal(retryDelayMs(3, policy), 4000)
  assert.throws(() => retryDelayMs(4, policy), /maxAttempts|delay/i)
  assert.deepEqual(decideRunningOutcome({ outcome: 'blocked', attempts: 1, now: '2026-12-01T00:00:00.000Z', policy }), { status: 'blocked', retry: false, terminal: true })
  assert.deepEqual(decideRunningOutcome({ outcome: 'failed', attempts: 3, now: '2026-12-01T00:00:00.000Z', policy }), { status: 'failed', retry: false, terminal: true })
  assert.throws(() => decideRunningOutcome({ outcome: 'cooling', attempts: 1, now: '2026-12-01T00:00:00.000Z', policy, cooldownUntil: '2026-11-30T00:00:00.000Z' }), /future cooldownUntil/)
  assert.equal(releaseCooling('cooling', '2026-12-01T00:00:00.000Z', '2026-12-01T01:00:00.000Z'), 'cooling')
  assert.equal(releaseCooling('cooling', '2026-12-01T01:00:00.000Z', '2026-12-01T01:00:00.000Z'), 'queued')
})
