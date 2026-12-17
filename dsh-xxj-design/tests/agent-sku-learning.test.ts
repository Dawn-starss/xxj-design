import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import sharp from 'sharp'
import {
  createAgentTaskState,
  transitionAgentTask,
  type AgentSourceImage,
  type AgentTaskState,
  type ProductGroup,
} from '../src/agent/interaction.ts'
import {
  applyAgentLearningProjection,
  deriveAgentLearningEvents,
  recoverAgentLearningProjection,
} from '../src/agent/learningProjection.ts'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import type { AgentLearningEventInput } from '../src/learning/agentLearning.ts'
import { openLearningStore, type LearningStore } from '../src/learning/store.ts'
import { confirmSkuPlan, proposeSkuPlan, type SkuPlan } from '../src/publish/skuContract.ts'

const now = '2026-12-05T00:00:00.000Z'
const storageKey = 'agent-sku-learning-storage-key-at-least-32-chars'

function withStore(run: (store: LearningStore) => void): void {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-agent-sku-learning-'))
  const store = openLearningStore({ dataDir })
  try { run(store) } finally {
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
}

function skuInput(overrides: Partial<AgentLearningEventInput> = {}): AgentLearningEventInput {
  return {
    id: 'sku-event-1',
    taskId: 'task-1',
    eventType: 'sku-confirmed',
    sourceRevision: 3,
    sourceStateHash: 'state-hash',
    payload: {
      schemaVersion: 1,
      productIds: ['p1'],
      skuCategoryId: 'general/accessory',
      skuSpecKeys: ['材质', '颜色'],
      skuIds: ['sku-1'],
      skuCorrection: false,
      evidence: { proposedHash: 'proposal-hash', confirmationRevision: '1', matrixHash: 'matrix-hash' },
    },
    createdAt: now,
    ...overrides,
  }
}

function expectedSkuEventId(
  taskId: string,
  eventType: 'sku-confirmed' | 'sku-corrected',
  productId: string,
  proposedHash: string,
  confirmationRevision: number,
): string {
  return sha256(stableJson([taskId, eventType, productId, proposedHash, confirmationRevision]))
}

async function confirmedFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sku-learning-state-'))
  const sourcePath = join(root, 'source.png')
  const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#eeeeee' } }).png().toBuffer()
  writeFileSync(sourcePath, bytes)
  const source: AgentSourceImage = { id: 'source-1', path: sourcePath, hash: sha256(bytes), width: 16, height: 16 }
  const group: ProductGroup = { id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  const categoryProfile = getCategoryProfile('general/accessory')
  const analyzed = transitionAgentTask(grouped, {
    type: 'analysis-completed',
    categoryProfile,
    productAnalyses: [{
      productId: 'product-1', sourceImages: [source],
      facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }],
      observedVisuals: ['一对发夹'], uncertainties: [], forbiddenClaims: [], skuMetadata: [],
    }],
  }, now, { storageKey })
  const sourceImages = [source]
  const proposed = proposeSkuPlan({ productId: 'product-1', categoryProfile, sourceImages })
  const plan = confirmSkuPlan({
    plan: proposed,
    categoryProfile,
    sourceImages,
    decisions: proposed.candidates.map((candidate) => ({
      candidateKey: candidate.candidateKey,
      action: 'confirm',
      sourceImageId: candidate.proposedSourceImageIds[0]!,
      categoryId: 'standard',
      specs: { color: '黑色', size: '均码' },
      attributeValues: { color: '黑色', size: '均码' },
    })),
    confirmationRevision: 1,
  })
  const confirmed = transitionAgentTask(analyzed, { type: 'skus-confirmed', productId: 'product-1', plan }, now, { storageKey })
  return { root, sourceImages, categoryProfile, analyzed, proposed, plan, confirmed }
}

function correctedPlan(plan: SkuPlan, sourceImages: AgentSourceImage[], categoryProfile: ReturnType<typeof getCategoryProfile>): SkuPlan {
  return confirmSkuPlan({
    plan,
    categoryProfile,
    sourceImages,
    decisions: plan.records.map((record) => ({
      candidateKey: record.candidateKey,
      action: 'confirm',
      sourceImageId: record.sourceImageId,
      categoryId: 'standard',
      specs: record.specs,
      attributeValues: record.attributeValues,
    })),
    confirmationRevision: 2,
  })
}

test('projection derives stable SKU IDs, is idempotent, and never creates direction preferences', async (t) => {
  const fixture = await confirmedFixture()
  const store = openLearningStore({ dataDir: join(fixture.root, 'learning') })
  t.after(() => {
    store.close()
    rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const derived = deriveAgentLearningEvents(fixture.confirmed)
  assert.equal(derived.length, 1)
  const event = derived[0]!
  assert.equal(event.eventType, 'sku-confirmed')
  assert.equal(event.id, expectedSkuEventId(fixture.confirmed.taskId, 'sku-confirmed', fixture.plan.productId, fixture.plan.proposedHash, 1))
  assert.equal(event.sourceRevision, fixture.confirmed.revision)
  assert.equal(event.sourceStateHash, sha256(stableJson(fixture.plan)))
  assert.deepEqual(event.payload, {
    schemaVersion: 1,
    categoryId: 'general/accessory',
    productIds: ['product-1'],
    skuCategoryId: 'standard',
    skuSpecKeys: [...fixture.plan.matrix.dimensions].sort(),
    skuIds: fixture.plan.records.map((record) => record.skuId).sort(),
    skuCorrection: false,
    evidence: {
      proposedHash: fixture.plan.proposedHash,
      confirmationRevision: '1',
      matrixHash: sha256(stableJson(fixture.plan.matrix)),
    },
  })

  const first = applyAgentLearningProjection(store, fixture.confirmed, now, storageKey)
  const second = applyAgentLearningProjection(store, fixture.confirmed, now, storageKey)
  assert.deepEqual(second, first)
  assert.deepEqual([...first.eventIds].sort(), [event.id])
  assert.equal(store.listAgentLearningEvents(fixture.confirmed.taskId).length, 1)
  assert.equal(store.getAgentLearningEvent(event.id)?.status, 'applied')
  assert.equal(store.getLearningSummary().directionChoices, 0)
  assert.equal(store.getLearningSummary().preferences, 0)
  assert.deepEqual(store.getAgentLearningContext('general/accessory', ['product-1']).sourceEventIds, [])
  assert.deepEqual(store.getAgentSkuLearningContext('standard', ['product-1']).sourceEventIds, [event.id])

  const explicitlyPrepared = store.prepareAgentLearningEvent(event)
  assert.equal(explicitlyPrepared.id, event.id)
  assert.equal(explicitlyPrepared.status, 'applied')
  assert.equal(store.listAgentLearningEvents(fixture.confirmed.taskId).length, 1)
})

test('confirmationRevision greater than one derives a stable sku-corrected event', async (t) => {
  const fixture = await confirmedFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))
  const plan = correctedPlan(fixture.plan, fixture.sourceImages, fixture.categoryProfile)
  const corrected = {
    ...fixture.confirmed,
    revision: fixture.confirmed.revision + 1,
    skuPlans: { 'product-1': plan },
  } as AgentTaskState
  const event = deriveAgentLearningEvents(corrected).find((candidate) => candidate.eventType === 'sku-corrected')!
  assert.equal(event.id, expectedSkuEventId(corrected.taskId, 'sku-corrected', plan.productId, plan.proposedHash, 2))
  assert.equal(event.payload.skuCorrection, true)
  assert.equal(event.payload.evidence.confirmationRevision, '2')
  assert.notEqual(event.id, expectedSkuEventId(corrected.taskId, 'sku-confirmed', plan.productId, plan.proposedHash, 2))
})

test('a confirmed plan without confirmationRevision fails closed', async (t) => {
  const fixture = await confirmedFixture()
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))
  const invalid = {
    ...fixture.confirmed,
    skuPlans: { 'product-1': { ...fixture.plan, confirmationRevision: undefined } },
  } as AgentTaskState
  assert.throws(() => deriveAgentLearningEvents(invalid), /Confirmed SKU plan is missing confirmationRevision: product-1/)
})

test('SKU context isolates category and product, exposes applied evidence only, and uses latest category', () => withStore(store => {
  const first = skuInput({
    id: 'a-first', taskId: 'task-a', createdAt: '2026-12-05T00:00:01.000Z',
    payload: {
      schemaVersion: 1, productIds: ['p1', 'p2'], skuCategoryId: 'cat-a',
      skuSpecKeys: ['材质', '颜色'], skuIds: ['sku-a'], skuCorrection: false,
      evidence: { proposal: 'proposal-a', revision: '1' },
    },
  })
  const second = skuInput({
    id: 'b-second', taskId: 'task-b', eventType: 'sku-corrected', createdAt: '2026-12-05T00:00:02.000Z',
    payload: {
      schemaVersion: 1, productIds: ['p2'], skuCategoryId: 'cat-a',
      skuSpecKeys: ['尺寸', '颜色'], skuIds: ['sku-b'], skuCorrection: true,
      evidence: { proposal: 'proposal-b', revision: '2' },
    },
  })
  const pending = skuInput({
    id: 'c-pending', taskId: 'task-c', createdAt: '2026-12-05T00:00:03.000Z',
    payload: {
      schemaVersion: 1, productIds: ['p2'], skuCategoryId: 'cat-b',
      skuSpecKeys: ['形状'], skuIds: ['sku-c'], skuCorrection: false,
      evidence: { proposal: 'proposal-c', revision: '1' },
    },
  })
  store.prepareAgentLearningEvent(first)
  store.prepareAgentLearningEvent(second)
  store.prepareAgentLearningEvent(pending)
  store.applyAgentLearningEvent(first.id)
  store.applyAgentLearningEvent(second.id)

  assert.deepEqual(store.getAgentSkuLearningContext('cat-a', ['p2']), {
    suggestedCategoryId: 'cat-a',
    suggestedSpecKeys: ['尺寸', '材质', '颜色'],
    sourceEventIds: [first.id, second.id],
    evidenceRefs: ['1', '2', 'proposal-a', 'proposal-b'],
  })
  assert.deepEqual(store.getAgentSkuLearningContext('cat-a', ['p1']), {
    suggestedCategoryId: 'cat-a', suggestedSpecKeys: ['材质', '颜色'],
    sourceEventIds: [first.id], evidenceRefs: ['1', 'proposal-a'],
  })
  assert.deepEqual(store.getAgentSkuLearningContext('cat-b', ['p2']), { sourceEventIds: [], evidenceRefs: [] })
  assert.deepEqual(store.getAgentSkuLearningContext(undefined, []), { sourceEventIds: [], evidenceRefs: [] })
  assert.deepEqual(store.getAgentSkuLearningContext(undefined, ['missing']), { sourceEventIds: [], evidenceRefs: [] })

  store.applyAgentLearningEvent(pending.id)
  assert.equal(store.getAgentSkuLearningContext(undefined, ['p2']).suggestedCategoryId, 'cat-b')
  assert.deepEqual(store.getAgentSkuLearningContext('cat-a', ['p2']).suggestedCategoryId, 'cat-a')
}))

test('SKU context fails closed on payload hash tampering and on schema-invalid payloads', () => withStore(store => {
  const input = skuInput()
  store.prepareAgentLearningEvent(input)
  store.applyAgentLearningEvent(input.id)
  const tampered = { ...input.payload, skuSpecKeys: ['tampered'] }
  withDatabase(store, (database) => {
    database.prepare('UPDATE agent_learning_outbox SET payload_json = ? WHERE event_id = ?')
      .run(JSON.stringify(tampered), input.id)
  })
  assert.throws(() => store.getAgentSkuLearningContext('general/accessory', ['p1']), /Agent learning event payload integrity check failed/)
}))

test('SKU context rejects schema-invalid stored payloads even when the hash is recomputed', () => withStore(store => {
  const input = skuInput()
  store.prepareAgentLearningEvent(input)
  store.applyAgentLearningEvent(input.id)
  const invalidPayload = { ...input.payload, skuSpecKeys: [''] }
  const invalidJson = stableJson(invalidPayload)
  withDatabase(store, (database) => {
    database.prepare('UPDATE agent_learning_outbox SET payload_json = ?, payload_hash = ? WHERE event_id = ?')
      .run(invalidJson, sha256(invalidJson), input.id)
  })
  assert.throws(() => store.getAgentSkuLearningContext('general/accessory', ['p1']))
}))

test('applying SKU events writes only generic learning events and remains idempotent', () => withStore(store => {
  const input = skuInput()
  store.prepareAgentLearningEvent(input)
  const applied = store.applyAgentLearningEvent(input.id)
  assert.equal(applied.status, 'applied')
  assert.equal(store.applyAgentLearningEvent(input.id).status, 'applied')
  assert.equal(store.getLearningSummary().directionChoices, 0)
  assert.equal(store.getLearningSummary().preferences, 0)
  withDatabase(store, (database) => {
    const rows = database.prepare('SELECT event_type, payload_json FROM learning_events ORDER BY id').all() as { event_type: string; payload_json: string }[]
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.event_type, 'sku-confirmed')
    assert.deepEqual(JSON.parse(rows[0]!.payload_json), input.payload)
  })
}))

test('v7 to v8 migration preserves outbox and generic learning rows and enables SKU events', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-learning-v7-sku-'))
  const databasePath = join(dataDir, 'product-designer.sqlite')
  const payload = { schemaVersion: 1, productIds: ['p1'], evidence: { sampleSetId: 'sample-1' } }
  const payloadJson = stableJson(payload)
  const database = new DatabaseSync(databasePath)
  let databaseClosed = false
  let store: LearningStore | undefined
  try {
    database.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      CREATE TABLE agent_learning_outbox (
        event_id TEXT PRIMARY KEY, task_id TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('direction-samples-reviewed', 'direction-selected', 'production-completed', 'review-completed', 'package-created')),
        source_revision INTEGER NOT NULL, source_state_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'failed')),
        attempt_count INTEGER NOT NULL DEFAULT 0, last_error_code TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, applied_at TEXT
      );
      CREATE INDEX agent_learning_outbox_task_status_idx ON agent_learning_outbox(task_id, status);
      CREATE TABLE learning_events (
        id TEXT PRIMARY KEY, product_id TEXT NOT NULL, asset_id TEXT,
        event_type TEXT NOT NULL CHECK (event_type IN ('direction-choice', 'generation', 'review', 'feedback', 'edit')),
        payload_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
    `)
    for (let version = 1; version <= 7; version += 1) {
      database.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(version, `v${version}`, now)
    }
    database.prepare(`INSERT INTO agent_learning_outbox
      (event_id, task_id, event_type, source_revision, source_state_hash, payload_json, payload_hash, status, attempt_count, created_at, updated_at, applied_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('legacy-event', 'legacy-task', 'direction-samples-reviewed', 3, 'legacy-state', payloadJson, sha256(payloadJson), 'applied', 1, now, now, now)
    database.prepare(`INSERT INTO learning_events (id, product_id, asset_id, event_type, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('legacy-learning', 'p1', null, 'generation', JSON.stringify({ legacy: true }), now, now)
    database.close()
    databaseClosed = true

    store = openLearningStore({ dataDir })
    assert.equal(store.getAgentLearningEvent('legacy-event')?.payloadHash, sha256(payloadJson))
    const sku = skuInput()
    store.prepareAgentLearningEvent(sku)
    store.applyAgentLearningEvent(sku.id)
    const check = new DatabaseSync(databasePath)
    try {
      const migrations = check.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as { version: number }[]
      assert.equal(migrations.at(-1)?.version, 10)
      assert.equal((check.prepare('SELECT COUNT(*) AS count FROM agent_learning_outbox').get() as { count: number }).count, 2)
      assert.equal((check.prepare('SELECT COUNT(*) AS count FROM learning_events').get() as { count: number }).count, 2)
      assert.equal((check.prepare('SELECT event_type FROM learning_events WHERE id = ?').get('legacy-learning') as { event_type: string }).event_type, 'generation')
      assert.equal((check.prepare('SELECT event_type FROM learning_events WHERE id <> ?').get('legacy-learning') as { event_type: string }).event_type, 'sku-confirmed')
    } finally { check.close() }
  } finally {
    if (!databaseClosed) database.close()
    store?.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('SKU projection failures recover from missing outbox rows and failed generic writes', async (t) => {
  const fixture = await confirmedFixture()
  const store = openLearningStore({ dataDir: join(fixture.root, 'learning') })
  t.after(() => {
    store.close()
    rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const originalPrepare = store.prepareAgentLearningEvent
  store.prepareAgentLearningEvent = () => { throw new Error('injected-sku-prepare-failure') }
  try {
    assert.throws(() => applyAgentLearningProjection(store, fixture.confirmed, now, storageKey), /injected-sku-prepare-failure/)
  } finally {
    store.prepareAgentLearningEvent = originalPrepare
  }
  assert.deepEqual(store.listAgentLearningEvents(fixture.confirmed.taskId), [])

  const event = deriveAgentLearningEvents(fixture.confirmed)[0]!
  const pending = store.prepareAgentLearningEvent(event)
  const database = new DatabaseSync(store.databasePath)
  try {
    database.exec(`CREATE TRIGGER fail_sku_learning BEFORE INSERT ON learning_events
      BEGIN SELECT RAISE(ABORT, 'forced SKU projection failure'); END`)
    assert.throws(() => store.applyAgentLearningEvent(pending.id), /forced SKU projection failure/)
    const failed = store.getAgentLearningEvent(pending.id)
    assert.equal(failed?.status, 'failed')
    assert.equal(failed?.attemptCount, 1)
    assert.equal(failed?.lastErrorCode, 'projection-failed')
    assert.equal(store.getAgentSkuLearningContext('standard', ['product-1']).sourceEventIds.length, 0)
    database.exec('DROP TRIGGER fail_sku_learning')
  } finally { database.close() }

  assert.equal(recoverAgentLearningProjection(store, fixture.confirmed, now, storageKey), 1)
  const recovered = store.getAgentLearningEvent(pending.id)
  assert.equal(recovered?.status, 'applied')
  assert.equal(recovered?.attemptCount, 2)
  assert.deepEqual(store.getAgentSkuLearningContext('standard', ['product-1']).sourceEventIds, [pending.id])
  assert.equal(recoverAgentLearningProjection(store, fixture.confirmed, now, storageKey), 0)
  assert.equal(store.getLearningSummary().directionChoices, 0)
  assert.equal(store.getLearningSummary().preferences, 0)
})

function withDatabase(store: LearningStore, run: (database: DatabaseSync) => void): void {
  const database = new DatabaseSync(store.databasePath)
  try { run(database) } finally { database.close() }
}
