import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sha256 } from '../core/hash.ts'
import { deterministicId, stableJson } from '../core/ids.ts'
import { getFreshnessStatus } from './freshness.ts'
import { applyCollectionSchema } from './schema.ts'
import { decideRunningOutcome, type RetryPolicy } from './stateMachine.ts'
import type {
  CachedProduct, CategoryRecord, CategorySeedRecord, ChangeEventRecord, CollectionQueueRecord,
  CollectionRunRecord, CollectionTaskType, FreshnessResult, ImageInput, IngestSnapshotResult,
  MainImageRecord, DetailImageRecord, PageFeatureRecord, ProductRecord, ProductSnapshot,
  ProductSnapshotInput, ResearchNoteRecord, SkuRecord, SkuInput, TitleFeatureRecord,
} from './types.ts'

export interface CollectionStore {
  readonly databasePath: string
  close(): void
  upsertCategory(input: UpsertCategoryInput): CategoryRecord
  upsertCategorySeed(input: UpsertCategorySeedInput): CategorySeedRecord
  enqueueCollection(input: EnqueueCollectionInput): CollectionQueueRecord
  claimNextCollection(input?: { now?: string; triggerReason?: string; source?: string }): { queue: CollectionQueueRecord; run: CollectionRunRecord } | undefined
  finishCollection(input: FinishCollectionInput): { queue: CollectionQueueRecord; run: CollectionRunRecord }
  getCollectionQueue(id: string): CollectionQueueRecord | undefined
  listCollectionQueue(input?: { status?: CollectionQueueRecord['status']; productId?: string; limit?: number }): CollectionQueueRecord[]
  ingestProductSnapshot(input: ProductSnapshotInput): IngestSnapshotResult
  getCachedProduct(input: { platform: string; platformProductId: string }): CachedProduct | undefined
  getFreshness(input: { platform: string; platformProductId: string; now?: string; ttlSeconds: number }): FreshnessResult
  getChangeEvents(productId?: string): ChangeEventRecord[]
  recordResearchNote(input: RecordResearchNoteInput): ResearchNoteRecord
  counts(): Record<string, number>
}

export interface UpsertCategoryInput {
  id: string
  parentId?: string | undefined
  name: string
  profile?: Record<string, unknown> | undefined
  version: string
  refreshIntervalSeconds?: number | undefined
  status?: CategoryRecord['status'] | undefined
}

export interface UpsertCategorySeedInput {
  id?: string | undefined
  categoryId: string
  keyword: string
  priceBand?: string | undefined
  shopTier?: string | undefined
  priority?: number | undefined
  enabled?: boolean | undefined
}

export interface EnqueueCollectionInput {
  id?: string | undefined
  taskType: CollectionTaskType
  categoryId?: string | undefined
  productId?: string | undefined
  platform?: string | undefined
  platformProductId?: string | undefined
  keyword?: string | undefined
  priceBand?: string | undefined
  dateWindow: string
  priority?: number | undefined
  maxAttempts?: number | undefined
  payload?: Record<string, unknown> | undefined
  now?: string | undefined
}

export interface FinishCollectionInput {
  runId: string
  outcome: 'succeeded' | 'failed' | 'blocked' | 'cooling'
  itemsCollected?: number | undefined
  error?: string | undefined
  cooldownUntil?: string | undefined
  now?: string | undefined
  retryPolicy?: Partial<RetryPolicy> | undefined
}

export interface RecordResearchNoteInput {
  id?: string | undefined
  categoryId?: string | undefined
  productId?: string | undefined
  note: string
  sourceRefs: string[]
  sourceType?: ResearchNoteRecord['sourceType'] | undefined
  createdAt?: string | undefined
}

type Row = Record<string, unknown>

function text(row: Row, key: string): string { return String(row[key]) }
function optionalText(row: Row, key: string): string | undefined { return row[key] == null ? undefined : String(row[key]) }
function optionalNumber(row: Row, key: string): number | undefined { return row[key] == null ? undefined : Number(row[key]) }
function json(value: unknown): string { return JSON.stringify(value) }

function productFromRow(row: Row): ProductRecord {
  return {
    id: text(row, 'id'), platform: text(row, 'platform'), platformProductId: text(row, 'platform_product_id'),
    title: text(row, 'title'), categoryId: optionalText(row, 'category_id'), shopId: optionalText(row, 'shop_id'),
    sourceUrl: optionalText(row, 'source_url'), currentSnapshotId: optionalText(row, 'current_snapshot_id'),
    firstSeenAt: text(row, 'first_seen_at'), lastSeenAt: text(row, 'last_seen_at'),
    createdAt: text(row, 'created_at'), updatedAt: text(row, 'updated_at'),
  }
}

function snapshotFromRow(row: Row): ProductSnapshot {
  return {
    id: text(row, 'id'), productId: text(row, 'product_id'), contentHash: text(row, 'content_hash'),
    title: text(row, 'title'), price: optionalNumber(row, 'price'), sales: optionalNumber(row, 'sales'),
    rawJson: text(row, 'raw_json'), capturedAt: text(row, 'captured_at'), sourceUrl: optionalText(row, 'source_url'),
    collectedAt: text(row, 'collected_at'), licenseNote: optionalText(row, 'license_note'), createdAt: text(row, 'created_at'),
  }
}

function mainImageFromRow(row: Row): MainImageRecord {
  return {
    id: text(row, 'id'), productId: text(row, 'product_id'), snapshotId: text(row, 'snapshot_id'), position: Number(row.position),
    url: text(row, 'url'), localPath: optionalText(row, 'local_path'), hash: text(row, 'hash'), role: optionalText(row, 'role'),
    sourceUrl: optionalText(row, 'source_url'), collectedAt: text(row, 'collected_at'), licenseNote: optionalText(row, 'license_note'), createdAt: text(row, 'created_at'),
  }
}

function detailImageFromRow(row: Row): DetailImageRecord {
  return {
    id: text(row, 'id'), productId: text(row, 'product_id'), snapshotId: text(row, 'snapshot_id'), position: Number(row.position),
    url: text(row, 'url'), localPath: optionalText(row, 'local_path'), hash: text(row, 'hash'), narrativeRole: optionalText(row, 'narrative_role'),
    sourceUrl: optionalText(row, 'source_url'), collectedAt: text(row, 'collected_at'), licenseNote: optionalText(row, 'license_note'), createdAt: text(row, 'created_at'),
  }
}

function skuFromRow(row: Row): SkuRecord {
  return {
    id: text(row, 'id'), productId: text(row, 'product_id'), snapshotId: text(row, 'snapshot_id'), platformSkuId: text(row, 'platform_sku_id'),
    name: text(row, 'name'), specsJson: text(row, 'specs_json'), price: optionalNumber(row, 'price'), imageUrl: optionalText(row, 'image_url'), createdAt: text(row, 'created_at'),
  }
}

function titleFeatureFromRow(row: Row): TitleFeatureRecord {
  return { id: text(row, 'id'), snapshotId: text(row, 'snapshot_id'), featureType: text(row, 'feature_type'), value: text(row, 'value'), weight: Number(row.weight), createdAt: text(row, 'created_at') }
}

function pageFeatureFromRow(row: Row): PageFeatureRecord {
  return { id: text(row, 'id'), snapshotId: text(row, 'snapshot_id'), featureType: text(row, 'feature_type'), value: text(row, 'value'), weight: Number(row.weight), createdAt: text(row, 'created_at') }
}

function queueFromRow(row: Row): CollectionQueueRecord {
  return {
    id: text(row, 'id'), taskType: text(row, 'task_type') as CollectionTaskType, dedupeKey: text(row, 'dedupe_key'),
    status: text(row, 'status') as CollectionQueueRecord['status'], attempts: Number(row.attempts), maxAttempts: Number(row.max_attempts),
    nextRunAt: optionalText(row, 'next_run_at'), cooldownUntil: optionalText(row, 'cooldown_until'), priority: Number(row.priority),
    categoryId: optionalText(row, 'category_id'), productId: optionalText(row, 'product_id'), payloadJson: text(row, 'payload_json'),
    lastError: optionalText(row, 'last_error'), createdAt: text(row, 'created_at'), updatedAt: text(row, 'updated_at'),
  }
}

function runFromRow(row: Row): CollectionRunRecord {
  return {
    id: text(row, 'id'), queueId: text(row, 'queue_id'), attempt: Number(row.attempt), startedAt: text(row, 'started_at'),
    finishedAt: optionalText(row, 'finished_at'), status: text(row, 'status') as CollectionRunRecord['status'],
    itemsCollected: Number(row.items_collected), error: optionalText(row, 'error'), triggerReason: text(row, 'trigger_reason'),
    source: text(row, 'source'), createdAt: text(row, 'created_at'), updatedAt: text(row, 'updated_at'),
  }
}

function categoryFromRow(row: Row): CategoryRecord {
  return {
    id: text(row, 'id'), parentId: optionalText(row, 'parent_id'), name: text(row, 'name'), profileJson: text(row, 'profile_json'),
    version: text(row, 'version'), refreshIntervalSeconds: Number(row.refresh_interval_seconds), status: text(row, 'status') as CategoryRecord['status'],
    createdAt: text(row, 'created_at'), updatedAt: text(row, 'updated_at'),
  }
}

function seedFromRow(row: Row): CategorySeedRecord {
  return {
    id: text(row, 'id'), categoryId: text(row, 'category_id'), keyword: text(row, 'keyword'), priceBand: optionalText(row, 'price_band'),
    shopTier: optionalText(row, 'shop_tier'), priority: Number(row.priority), enabled: Number(row.enabled) === 1,
    createdAt: text(row, 'created_at'), updatedAt: text(row, 'updated_at'),
  }
}

function eventFromRow(row: Row): ChangeEventRecord {
  return {
    id: text(row, 'id'), productId: text(row, 'product_id'), snapshotId: text(row, 'snapshot_id'), changeType: text(row, 'change_type') as ChangeEventRecord['changeType'],
    diffJson: text(row, 'diff_json'), detectedAt: text(row, 'detected_at'), createdAt: text(row, 'created_at'),
  }
}

function noteFromRow(row: Row): ResearchNoteRecord {
  return {
    id: text(row, 'id'), categoryId: optionalText(row, 'category_id'), productId: optionalText(row, 'product_id'), note: text(row, 'note'),
    sourceRefsJson: text(row, 'source_refs_json'), sourceType: text(row, 'source_type') as ResearchNoteRecord['sourceType'],
    createdAt: text(row, 'created_at'), updatedAt: text(row, 'updated_at'),
  }
}

function normalizedImages(images: ImageInput[]): ImageInput[] {
  return images.map((image, position) => ({ ...image, position })).sort((a, b) => a.position - b.position)
}

function normalizedSkus(skus: SkuInput[]): SkuInput[] {
  return [...skus].sort((a, b) => a.platformSkuId.localeCompare(b.platformSkuId))
}

function imageIdentity(images: ImageInput[]): unknown {
  return normalizedImages(images).map((image) => ({ url: image.url, hash: image.hash, role: image.role, narrativeRole: image.narrativeRole, localPath: image.localPath }))
}

function skuIdentity(skus: SkuInput[]): unknown {
  return normalizedSkus(skus).map((sku) => ({ platformSkuId: sku.platformSkuId, name: sku.name, specs: sku.specs, price: sku.price, imageUrl: sku.imageUrl }))
}

function thisSnapshotIsNewer(candidate: Row, current: Row | undefined): boolean {
  if (!current) return true
  const candidateCapturedAt = text(candidate, 'captured_at')
  const currentCapturedAt = text(current, 'captured_at')
  return candidateCapturedAt > currentCapturedAt
    || (candidateCapturedAt === currentCapturedAt && text(candidate, 'id') > text(current, 'id'))
}

export function openCollectionStore(options?: { dataDir?: string; databasePath?: string }): CollectionStore {
  const databasePath = options?.databasePath ?? resolve(options?.dataDir ?? process.env.DATA_DIR ?? resolve(process.cwd(), 'data'), 'collection-cache.sqlite')
  mkdirSync(dirname(databasePath), { recursive: true })
  const database = new DatabaseSync(databasePath)
  database.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL')
  applyCollectionSchema(database)

  function transaction<T>(work: () => T): T {
    database.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      database.exec('COMMIT')
      return result
    } catch (error) {
      database.exec('ROLLBACK')
      throw error
    }
  }

  function requireQueue(id: string): CollectionQueueRecord {
    const row = database.prepare('SELECT * FROM collection_queue WHERE id = ?').get(id) as Row | undefined
    if (!row) throw new Error('Collection queue not found: ' + id)
    return queueFromRow(row)
  }

  return {
    databasePath,
    close() { database.close() },

    upsertCategory(input) {
      if (!input.id.trim() || !input.name.trim()) throw new Error('category id and name are required')
      const now = new Date().toISOString()
      return transaction(() => {
        database.prepare(`INSERT INTO categories (id, parent_id, name, profile_json, version, refresh_interval_seconds, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET parent_id = excluded.parent_id, name = excluded.name, profile_json = excluded.profile_json,
            version = excluded.version, refresh_interval_seconds = excluded.refresh_interval_seconds, status = excluded.status, updated_at = excluded.updated_at`)
          .run(input.id, input.parentId ?? null, input.name, json(input.profile ?? {}), input.version, input.refreshIntervalSeconds ?? 86400, input.status ?? 'active', now, now)
        return categoryFromRow(database.prepare('SELECT * FROM categories WHERE id = ?').get(input.id) as Row)
      })
    },

    upsertCategorySeed(input) {
      if (!input.categoryId.trim() || !input.keyword.trim()) throw new Error('categoryId and keyword are required')
      const now = new Date().toISOString()
      return transaction(() => {
        const existing = database.prepare(`SELECT * FROM category_seeds WHERE category_id = ? AND keyword = ?
          AND COALESCE(price_band, '') = ? AND COALESCE(shop_tier, '') = ?`)
          .get(input.categoryId, input.keyword, input.priceBand ?? '', input.shopTier ?? '') as Row | undefined
        if (existing) {
          database.prepare('UPDATE category_seeds SET priority = ?, enabled = ?, updated_at = ? WHERE id = ?')
            .run(input.priority ?? Number(existing.priority), input.enabled === false ? 0 : 1, now, text(existing, 'id'))
          return seedFromRow(database.prepare('SELECT * FROM category_seeds WHERE id = ?').get(text(existing, 'id')) as Row)
        }
        const id = input.id ?? deterministicId('seed', { categoryId: input.categoryId, keyword: input.keyword, priceBand: input.priceBand ?? null, shopTier: input.shopTier ?? null })
        database.prepare(`INSERT INTO category_seeds (id, category_id, keyword, price_band, shop_tier, priority, enabled, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(id, input.categoryId, input.keyword, input.priceBand ?? null, input.shopTier ?? null, input.priority ?? 0, input.enabled === false ? 0 : 1, now, now)
        return seedFromRow(database.prepare('SELECT * FROM category_seeds WHERE id = ?').get(id) as Row)
      })
    },

    enqueueCollection(input) {
      if (!input.dateWindow.trim()) throw new Error('dateWindow is required for collection dedupe')
      if (input.taskType === 'product_refresh' && (!input.platform?.trim() || !input.platformProductId?.trim())) {
        throw new Error('platform and platformProductId are required for product_refresh collection tasks')
      }
      const maxAttempts = input.maxAttempts ?? 3
      if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error('maxAttempts must be a positive integer')
      const now = input.now ?? new Date().toISOString()
      const identity = input.taskType === 'product_refresh'
        ? { taskType: input.taskType, productIdentity: { platform: input.platform!, platformProductId: input.platformProductId! }, dateWindow: input.dateWindow }
        : { taskType: input.taskType, categoryId: input.categoryId ?? null, keyword: input.keyword ?? null, priceBand: input.priceBand ?? null, dateWindow: input.dateWindow }
      const dedupeKey = sha256(stableJson(identity))
      return transaction(() => {
        const existing = database.prepare('SELECT * FROM collection_queue WHERE dedupe_key = ?').get(dedupeKey) as Row | undefined
        if (existing) return queueFromRow(existing)
        const id = input.id ?? deterministicId('collection', dedupeKey)
        database.prepare(`INSERT INTO collection_queue (id, task_type, dedupe_key, status, attempts, max_attempts, next_run_at, cooldown_until,
          priority, category_id, product_id, payload_json, last_error, created_at, updated_at)
          VALUES (?, ?, ?, 'queued', 0, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?)`)
          .run(id, input.taskType, dedupeKey, maxAttempts, now, input.priority ?? 0, input.categoryId ?? null, input.productId ?? null,
            json({ ...identity, ...(input.payload ?? {}) }), now, now)
        return requireQueue(id)
      })
    },

    claimNextCollection(input = {}) {
      const now = input.now ?? new Date().toISOString()
      return transaction(() => {
        database.prepare("UPDATE collection_queue SET status = 'queued', next_run_at = ?, updated_at = ? WHERE status = 'cooling' AND cooldown_until IS NOT NULL AND cooldown_until <= ?")
          .run(now, now, now)
        const row = database.prepare(`SELECT * FROM collection_queue WHERE status = 'queued' AND (next_run_at IS NULL OR next_run_at <= ?)
          ORDER BY priority DESC, next_run_at ASC, created_at ASC LIMIT 1`).get(now) as Row | undefined
        if (!row) return undefined
        const queue = queueFromRow(row)
        const attempts = queue.attempts + 1
        const runId = deterministicId('collection_run', { queueId: queue.id, attempt: attempts })
        database.prepare("UPDATE collection_queue SET status = 'running', attempts = ?, next_run_at = NULL, last_error = NULL, updated_at = ? WHERE id = ?")
          .run(attempts, now, queue.id)
        database.prepare(`INSERT INTO collection_runs (id, queue_id, attempt, started_at, finished_at, status, items_collected, error, trigger_reason, source, created_at, updated_at)
          VALUES (?, ?, ?, ?, NULL, 'running', 0, NULL, ?, ?, ?, ?)`)
          .run(runId, queue.id, attempts, now, input.triggerReason ?? 'manual', input.source ?? 'offline-api', now, now)
        return { queue: requireQueue(queue.id), run: runFromRow(database.prepare('SELECT * FROM collection_runs WHERE id = ?').get(runId) as Row) }
      })
    },

    finishCollection(input) {
      const now = input.now ?? new Date().toISOString()
      return transaction(() => {
        const runRow = database.prepare('SELECT * FROM collection_runs WHERE id = ?').get(input.runId) as Row | undefined
        if (!runRow) throw new Error('Collection run not found: ' + input.runId)
        const run = runFromRow(runRow)
        if (run.status !== 'running') throw new Error('Collection run is not running: ' + input.runId)
        const queue = requireQueue(run.queueId)
        if (queue.status !== 'running') throw new Error('Collection queue is not running: ' + queue.id)
        const policy: RetryPolicy = { maxAttempts: queue.maxAttempts, baseDelayMs: 1000, maxDelayMs: 3600000, ...input.retryPolicy }
        const decision = decideRunningOutcome({ outcome: input.outcome, attempts: queue.attempts, now, policy, cooldownUntil: input.cooldownUntil, error: input.error })
        database.prepare(`UPDATE collection_queue SET status = ?, next_run_at = ?, cooldown_until = ?, last_error = ?, updated_at = ? WHERE id = ?`)
          .run(decision.status, decision.nextRunAt ?? null, decision.cooldownUntil ?? null, input.error ?? null, now, queue.id)
        const runStatus = input.outcome === 'failed' && decision.retry ? 'failed' : decision.status
        database.prepare(`UPDATE collection_runs SET finished_at = ?, status = ?, items_collected = ?, error = ?, updated_at = ? WHERE id = ?`)
          .run(now, runStatus, input.itemsCollected ?? 0, input.error ?? null, now, input.runId)
        return { queue: requireQueue(queue.id), run: runFromRow(database.prepare('SELECT * FROM collection_runs WHERE id = ?').get(input.runId) as Row) }
      })
    },

    getCollectionQueue(id) {
      const row = database.prepare('SELECT * FROM collection_queue WHERE id = ?').get(id) as Row | undefined
      return row ? queueFromRow(row) : undefined
    },

    listCollectionQueue(input = {}) {
      const clauses: string[] = []
      const values: Array<string | number> = []
      if (input.status) { clauses.push('status = ?'); values.push(input.status) }
      if (input.productId) { clauses.push('product_id = ?'); values.push(input.productId) }
      const where = clauses.length > 0 ? ' WHERE ' + clauses.join(' AND ') : ''
      values.push(input.limit ?? 100)
      return (database.prepare('SELECT * FROM collection_queue' + where + ' ORDER BY priority DESC, created_at ASC LIMIT ?').all(...values) as Row[]).map(queueFromRow)
    },

    ingestProductSnapshot(input) {
      if (!input.platform.trim() || !input.platformProductId.trim() || !input.title.trim()) throw new Error('platform, platformProductId and title are required')
      if (input.mainImages.some((image) => !image.url || !image.hash)) throw new Error('each main image requires url and hash')
      if (input.detailImages.some((image) => !image.url || !image.hash)) throw new Error('each detail image requires url and hash')
      const now = input.collectedAt ?? new Date().toISOString()
      const capturedAt = input.capturedAt ?? now
      const content = { title: input.title, price: input.price ?? null, sales: input.sales ?? null, mainImages: imageIdentity(input.mainImages), detailImages: imageIdentity(input.detailImages), skus: skuIdentity(input.skus) }
      const contentHash = sha256(stableJson(content))
      const productId = deterministicId('product', { platform: input.platform, platformProductId: input.platformProductId })
      const snapshotId = deterministicId('snapshot', { productId, contentHash })
      return transaction(() => {
        const existingProduct = database.prepare('SELECT * FROM products WHERE platform = ? AND platform_product_id = ?').get(input.platform, input.platformProductId) as Row | undefined
        if (!existingProduct) {
          database.prepare(`INSERT INTO products (id, platform, platform_product_id, title, category_id, shop_id, source_url, current_snapshot_id, first_seen_at, last_seen_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`)
            .run(productId, input.platform, input.platformProductId, input.title, input.categoryId ?? null, input.shopId ?? null, input.sourceUrl ?? null, capturedAt, now, now, now)
        } else {
          database.prepare('UPDATE products SET last_seen_at = ?, updated_at = ? WHERE id = ?').run(now, now, text(existingProduct, 'id'))
        }
        const latestSnapshot = database.prepare('SELECT * FROM product_snapshots WHERE product_id = ? ORDER BY captured_at DESC, id DESC LIMIT 1').get(productId) as Row | undefined
        const existingSnapshot = database.prepare('SELECT * FROM product_snapshots WHERE product_id = ? AND content_hash = ?').get(productId, contentHash) as Row | undefined
        if (existingSnapshot) {
          const candidateIsCurrent = thisSnapshotIsNewer(existingSnapshot, latestSnapshot)
          const current = candidateIsCurrent ? existingSnapshot : latestSnapshot
          if (current && (candidateIsCurrent || text(existingProduct!, 'current_snapshot_id') !== text(current, 'id'))) {
            database.prepare(`UPDATE products SET current_snapshot_id = ?, title = ?, source_url = COALESCE(?, source_url),
              category_id = COALESCE(?, category_id), shop_id = COALESCE(?, shop_id), updated_at = ? WHERE id = ?`)
              .run(text(current, 'id'), text(current, 'title'), optionalText(current, 'source_url') ?? null,
                candidateIsCurrent ? input.categoryId ?? null : null, candidateIsCurrent ? input.shopId ?? null : null, now, productId)
          }
          return { product: productFromRow(database.prepare('SELECT * FROM products WHERE id = ?').get(productId) as Row), snapshot: snapshotFromRow(existingSnapshot), created: false, changeEvents: [] }
        }
        const previous = latestSnapshot
        database.prepare(`INSERT INTO product_snapshots (id, product_id, content_hash, title, price, sales, raw_json, captured_at, source_url, collected_at, license_note, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(snapshotId, productId, contentHash, input.title, input.price ?? null, input.sales ?? null,
            json(input.raw ?? { ...content, source: { platform: input.platform, platformProductId: input.platformProductId } }), capturedAt, input.sourceUrl ?? null, now, input.licenseNote ?? null, now)
        for (const [position, image] of normalizedImages(input.mainImages).entries()) {
          const id = deterministicId('main_image', { snapshotId, position })
          database.prepare(`INSERT INTO main_images (id, product_id, snapshot_id, position, url, local_path, hash, role, source_url, collected_at, license_note, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, productId, snapshotId, position, image.url, image.localPath ?? null, image.hash, image.role ?? null, image.sourceUrl ?? input.sourceUrl ?? null, now, image.licenseNote ?? input.licenseNote ?? null, now)
        }
        for (const [position, image] of normalizedImages(input.detailImages).entries()) {
          const id = deterministicId('detail_image', { snapshotId, position })
          database.prepare(`INSERT INTO detail_images (id, product_id, snapshot_id, position, url, local_path, hash, narrative_role, source_url, collected_at, license_note, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, productId, snapshotId, position, image.url, image.localPath ?? null, image.hash, image.narrativeRole ?? null, image.sourceUrl ?? input.sourceUrl ?? null, now, image.licenseNote ?? input.licenseNote ?? null, now)
        }
        for (const sku of normalizedSkus(input.skus)) {
          if (!sku.platformSkuId || !sku.name) throw new Error('each SKU requires platformSkuId and name')
          const id = deterministicId('sku', { snapshotId, platformSkuId: sku.platformSkuId })
          database.prepare(`INSERT INTO skus (id, product_id, snapshot_id, platform_sku_id, name, specs_json, price, image_url, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(id, productId, snapshotId, sku.platformSkuId, sku.name, json(sku.specs), sku.price ?? null, sku.imageUrl ?? null, now)
        }
        for (const feature of input.titleFeatures ?? []) {
          const id = deterministicId('title_feature', { snapshotId, featureType: feature.featureType, value: feature.value })
          database.prepare('INSERT INTO title_features (id, snapshot_id, feature_type, value, weight, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(id, snapshotId, feature.featureType, feature.value, feature.weight ?? 1, now)
        }
        for (const feature of input.pageFeatures ?? []) {
          const id = deterministicId('page_feature', { snapshotId, featureType: feature.featureType, value: feature.value })
          database.prepare('INSERT INTO page_features (id, snapshot_id, feature_type, value, weight, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(id, snapshotId, feature.featureType, feature.value, feature.weight ?? 1, now)
        }
        const candidateSnapshot = { id: snapshotId, captured_at: capturedAt, title: input.title, source_url: input.sourceUrl ?? null }
        const promotesCurrent = thisSnapshotIsNewer(candidateSnapshot, previous)
        const currentSnapshot = promotesCurrent ? candidateSnapshot : previous
        const currentSnapshotId = currentSnapshot ? text(currentSnapshot, 'id') : undefined
        if (currentSnapshot && currentSnapshotId && (promotesCurrent || existingProduct?.current_snapshot_id !== currentSnapshotId)) {
          database.prepare(`UPDATE products SET current_snapshot_id = ?, title = ?, category_id = COALESCE(?, category_id),
            shop_id = COALESCE(?, shop_id), source_url = COALESCE(?, source_url), updated_at = ? WHERE id = ?`)
            .run(currentSnapshotId, text(currentSnapshot, 'title'), promotesCurrent ? input.categoryId ?? null : null,
              promotesCurrent ? input.shopId ?? null : null, optionalText(currentSnapshot, 'source_url') ?? null, now, productId)
        }
        const changeEvents: ChangeEventRecord[] = []
        if (previous && promotesCurrent) {
          const oldSnapshot = snapshotFromRow(previous)
          const oldMain = database.prepare('SELECT * FROM main_images WHERE snapshot_id = ? ORDER BY position').all(oldSnapshot.id) as Row[]
          const oldDetail = database.prepare('SELECT * FROM detail_images WHERE snapshot_id = ? ORDER BY position').all(oldSnapshot.id) as Row[]
          const oldSkus = database.prepare('SELECT * FROM skus WHERE snapshot_id = ? ORDER BY platform_sku_id').all(oldSnapshot.id) as Row[]
          const comparisons: Array<{ type: ChangeEventRecord['changeType']; before: unknown; after: unknown }> = [
            { type: 'title', before: oldSnapshot.title, after: input.title },
            { type: 'price', before: oldSnapshot.price ?? null, after: input.price ?? null },
            { type: 'sales', before: oldSnapshot.sales ?? null, after: input.sales ?? null },
            { type: 'main_images', before: oldMain.map((row) => ({ url: text(row, 'url'), hash: text(row, 'hash'), role: optionalText(row, 'role'), narrativeRole: optionalText(row, 'narrative_role'), localPath: optionalText(row, 'local_path') })), after: imageIdentity(input.mainImages) },
            { type: 'detail_images', before: oldDetail.map((row) => ({ url: text(row, 'url'), hash: text(row, 'hash'), role: optionalText(row, 'role'), narrativeRole: optionalText(row, 'narrative_role'), localPath: optionalText(row, 'local_path') })), after: imageIdentity(input.detailImages) },
            { type: 'skus', before: oldSkus.map((row) => ({ platformSkuId: text(row, 'platform_sku_id'), name: text(row, 'name'), specs: JSON.parse(text(row, 'specs_json')) as unknown, price: optionalNumber(row, 'price'), imageUrl: optionalText(row, 'image_url') })), after: skuIdentity(input.skus) },
          ]
          for (const comparison of comparisons) {
            if (stableJson(comparison.before) === stableJson(comparison.after)) continue
            const id = deterministicId('change_event', { snapshotId, changeType: comparison.type })
            const diffJson = json({ before: comparison.before, after: comparison.after })
            database.prepare('INSERT INTO change_events (id, product_id, snapshot_id, change_type, diff_json, detected_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
              .run(id, productId, snapshotId, comparison.type, diffJson, now, now)
            changeEvents.push(eventFromRow(database.prepare('SELECT * FROM change_events WHERE id = ?').get(id) as Row))
          }
        }
        return { product: productFromRow(database.prepare('SELECT * FROM products WHERE id = ?').get(productId) as Row), snapshot: snapshotFromRow(database.prepare('SELECT * FROM product_snapshots WHERE id = ?').get(snapshotId) as Row), created: true, changeEvents }
      })
    },

    getCachedProduct(input) {
      const row = database.prepare('SELECT * FROM products WHERE platform = ? AND platform_product_id = ?').get(input.platform, input.platformProductId) as Row | undefined
      if (!row) return undefined
      const product = productFromRow(row)
      const snapshotRow = product.currentSnapshotId
        ? database.prepare('SELECT * FROM product_snapshots WHERE id = ?').get(product.currentSnapshotId) as Row | undefined
        : database.prepare('SELECT * FROM product_snapshots WHERE product_id = ? ORDER BY captured_at DESC, id DESC LIMIT 1').get(product.id) as Row | undefined
      const snapshot = snapshotRow ? snapshotFromRow(snapshotRow) : undefined
      return {
        product, snapshot,
        mainImages: snapshot ? (database.prepare('SELECT * FROM main_images WHERE snapshot_id = ? ORDER BY position').all(snapshot.id) as Row[]).map(mainImageFromRow) : [],
        detailImages: snapshot ? (database.prepare('SELECT * FROM detail_images WHERE snapshot_id = ? ORDER BY position').all(snapshot.id) as Row[]).map(detailImageFromRow) : [],
        skus: snapshot ? (database.prepare('SELECT * FROM skus WHERE snapshot_id = ? ORDER BY platform_sku_id').all(snapshot.id) as Row[]).map(skuFromRow) : [],
        titleFeatures: snapshot ? (database.prepare('SELECT * FROM title_features WHERE snapshot_id = ? ORDER BY feature_type, value').all(snapshot.id) as Row[]).map(titleFeatureFromRow) : [],
        pageFeatures: snapshot ? (database.prepare('SELECT * FROM page_features WHERE snapshot_id = ? ORDER BY feature_type, value').all(snapshot.id) as Row[]).map(pageFeatureFromRow) : [],
      }
    },

    getFreshness(input) {
      const cached = this.getCachedProduct(input)
      const blocked = cached ? this.listCollectionQueue({ productId: cached.product.id, limit: 100 }).some((item) => item.status === 'blocked' || item.status === 'cooling') : false
      return getFreshnessStatus({ snapshot: cached?.snapshot, now: input.now ?? new Date().toISOString(), ttlSeconds: input.ttlSeconds, blocked })
    },

    getChangeEvents(productId) {
      const rows = productId
        ? database.prepare('SELECT * FROM change_events WHERE product_id = ? ORDER BY detected_at DESC, rowid DESC').all(productId) as Row[]
        : database.prepare('SELECT * FROM change_events ORDER BY detected_at DESC, rowid DESC').all() as Row[]
      return rows.map(eventFromRow)
    },

    recordResearchNote(input) {
      if (!input.note.trim()) throw new Error('research note cannot be empty')
      const now = input.createdAt ?? new Date().toISOString()
      const id = input.id ?? deterministicId('research_note', { categoryId: input.categoryId ?? null, productId: input.productId ?? null, note: input.note, sourceRefs: input.sourceRefs })
      database.prepare(`INSERT OR IGNORE INTO research_notes (id, category_id, product_id, note, source_refs_json, source_type, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, input.categoryId ?? null, input.productId ?? null, input.note, json(input.sourceRefs), input.sourceType ?? 'human', now, now)
      return noteFromRow(database.prepare('SELECT * FROM research_notes WHERE id = ?').get(id) as Row)
    },

    counts() {
      const tables = ['products', 'product_snapshots', 'main_images', 'detail_images', 'skus', 'title_features', 'page_features', 'categories', 'category_seeds', 'collection_queue', 'collection_runs', 'change_events', 'research_notes']
      return Object.fromEntries(tables.map((table) => [table, Number((database.prepare('SELECT COUNT(*) AS count FROM ' + table).get() as Row).count)]))
    },
  }
}
