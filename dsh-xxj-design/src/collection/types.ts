export type FreshnessStatus = 'fresh' | 'stale' | 'missing' | 'blocked'

export type CollectionTaskType = 'product_refresh' | 'category_search' | 'seed_refresh'
export type CollectionQueueStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'blocked' | 'cooling'
export type CollectionRunStatus = 'running' | 'succeeded' | 'failed' | 'blocked' | 'cooling'
export type ProductChangeType = 'title' | 'price' | 'sales' | 'main_images' | 'detail_images' | 'skus' | 'content'

export interface ProductRecord {
  id: string
  platform: string
  platformProductId: string
  title: string
  categoryId?: string | undefined
  shopId?: string | undefined
  sourceUrl?: string | undefined
  currentSnapshotId?: string | undefined
  firstSeenAt: string
  lastSeenAt: string
  createdAt: string
  updatedAt: string
}

export interface ProductSnapshot {
  id: string
  productId: string
  contentHash: string
  title: string
  price?: number | undefined
  sales?: number | undefined
  rawJson: string
  capturedAt: string
  sourceUrl?: string | undefined
  collectedAt: string
  licenseNote?: string | undefined
  createdAt: string
}

export interface MainImageRecord {
  id: string
  productId: string
  snapshotId: string
  position: number
  url: string
  localPath?: string | undefined
  hash: string
  role?: string | undefined
  sourceUrl?: string | undefined
  collectedAt: string
  licenseNote?: string | undefined
  createdAt: string
}

export interface DetailImageRecord {
  id: string
  productId: string
  snapshotId: string
  position: number
  url: string
  localPath?: string | undefined
  hash: string
  narrativeRole?: string | undefined
  sourceUrl?: string | undefined
  collectedAt: string
  licenseNote?: string | undefined
  createdAt: string
}

export interface SkuRecord {
  id: string
  productId: string
  snapshotId: string
  platformSkuId: string
  name: string
  specsJson: string
  price?: number | undefined
  imageUrl?: string | undefined
  createdAt: string
}

export interface TitleFeatureRecord {
  id: string
  snapshotId: string
  featureType: string
  value: string
  weight: number
  createdAt: string
}

export interface PageFeatureRecord {
  id: string
  snapshotId: string
  featureType: string
  value: string
  weight: number
  createdAt: string
}

export interface CategoryRecord {
  id: string
  parentId?: string | undefined
  name: string
  profileJson: string
  version: string
  refreshIntervalSeconds: number
  status: 'active' | 'paused' | 'retired'
  createdAt: string
  updatedAt: string
}

export interface CategorySeedRecord {
  id: string
  categoryId: string
  keyword: string
  priceBand?: string | undefined
  shopTier?: string | undefined
  priority: number
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface CollectionQueueRecord {
  id: string
  taskType: CollectionTaskType
  dedupeKey: string
  status: CollectionQueueStatus
  attempts: number
  maxAttempts: number
  nextRunAt?: string | undefined
  cooldownUntil?: string | undefined
  priority: number
  categoryId?: string | undefined
  productId?: string | undefined
  payloadJson: string
  lastError?: string | undefined
  createdAt: string
  updatedAt: string
}

export interface CollectionRunRecord {
  id: string
  queueId: string
  attempt: number
  startedAt: string
  finishedAt?: string | undefined
  status: CollectionRunStatus
  itemsCollected: number
  error?: string | undefined
  triggerReason: string
  source: string
  createdAt: string
  updatedAt: string
}

export interface ChangeEventRecord {
  id: string
  productId: string
  snapshotId: string
  changeType: ProductChangeType
  diffJson: string
  detectedAt: string
  createdAt: string
}

export interface ResearchNoteRecord {
  id: string
  categoryId?: string | undefined
  productId?: string | undefined
  note: string
  sourceRefsJson: string
  sourceType: 'human' | 'model' | 'import'
  createdAt: string
  updatedAt: string
}

export interface ImageInput {
  url: string
  hash: string
  localPath?: string | undefined
  role?: string | undefined
  narrativeRole?: string | undefined
  sourceUrl?: string | undefined
  licenseNote?: string | undefined
}

export interface SkuInput {
  platformSkuId: string
  name: string
  specs: Record<string, string>
  price?: number | undefined
  imageUrl?: string | undefined
}

export interface ProductSnapshotInput {
  platform: string
  platformProductId: string
  title: string
  price?: number | undefined
  sales?: number | undefined
  categoryId?: string | undefined
  shopId?: string | undefined
  sourceUrl?: string | undefined
  licenseNote?: string | undefined
  capturedAt?: string | undefined
  collectedAt?: string | undefined
  raw?: Record<string, unknown> | undefined
  mainImages: ImageInput[]
  detailImages: ImageInput[]
  skus: SkuInput[]
  titleFeatures?: Array<{ featureType: string; value: string; weight?: number | undefined }> | undefined
  pageFeatures?: Array<{ featureType: string; value: string; weight?: number | undefined }> | undefined
}

export interface IngestSnapshotResult {
  product: ProductRecord
  snapshot: ProductSnapshot
  created: boolean
  changeEvents: ChangeEventRecord[]
}

export interface CachedProduct {
  product: ProductRecord
  snapshot?: ProductSnapshot | undefined
  mainImages: MainImageRecord[]
  detailImages: DetailImageRecord[]
  skus: SkuRecord[]
  titleFeatures: TitleFeatureRecord[]
  pageFeatures: PageFeatureRecord[]
}

export interface FreshnessResult {
  status: FreshnessStatus
  ageSeconds?: number | undefined
  refreshAfter?: string | undefined
  reason?: string | undefined
}
