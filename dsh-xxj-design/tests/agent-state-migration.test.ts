import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import sharp from 'sharp'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AGENT_TASK_SCHEMA_VERSION,
  AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION,
  AGENT_LEARNING_RECEIPT_SCHEMA_VERSION,
  AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION,
  AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION,
  AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION,
  LEGACY_AGENT_TASK_SCHEMA_VERSION,
  PREVIOUS_AGENT_TASK_SCHEMA_VERSION,
  askUserOnce,
  createAgentTaskState,
  legacyAgentTaskIdFromSourceIdentity,
  restoreAgentTaskState,
  runAgentProduction,
  computeAgentLearningReceiptHash,
  verifyDirectionSampleReviews,
  verifySourceImages,
  submitUserAnswers,
  transitionAgentTask,
  type AgentSourceImage,
  type AgentTaskState,
  type AgentAssetReference,
  type ProductGroup,
} from '../src/agent/interaction.ts'
import { FileAgentTaskStateAnchor } from '../src/agent/fileAgentTaskStateAnchor.ts'
import {
  FileAgentTaskStateStore,
  MemoryAgentTaskStateAnchor,
  type AgentTaskStateAnchor,
  type AgentTaskStateAnchorRecord,
} from '../src/agent/taskStateStore.ts'
import { signCanonicalPayload } from '../src/agent/stateSigning.ts'
import { sha256 } from '../src/core/hash.ts'
import { getCategoryProfile } from '../src/category/profile.ts'
import { scoreAgentDirectionSample } from '../src/agent/directionSampleScorer.ts'
import { sampleCandidatesHash, verifyAgentDirectionSampleEvidence } from '../src/agent/directionSampleEvidence.ts'
import { stableJson } from '../src/core/ids.ts'
import { createLegacyAgentPublishReadiness } from '../src/agent/publishReadiness.ts'
import { createAgentPackageDirectory } from '../src/agent/packageDirectory.ts'
import { buildAgentPackageContents, verifyAgentPackagePath } from '../src/agent/packageArchive.ts'
import { evaluateReadinessForTest, passedAssetReportsForTest, planPublishReadyDeliveryForTest } from './agentSkuFixture.ts'
import { buildDirectionCandidates } from '../src/strategy/directionCandidates.ts'
import { confirmSkuPlan, proposeSkuPlan } from '../src/publish/skuContract.ts'

const now = '2026-12-02T08:00:00.000Z'
const migratedAt = '2026-12-02T09:00:00.000Z'
const storageKey = 'test-storage-key-with-at-least-32-chars'
const sourceDir = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-source-'))
const sourcePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
after(() => rmSync(sourceDir, { recursive: true, force: true }))

function image(id: string): AgentSourceImage {
  const path = join(sourceDir, id + '.png')
  writeFileSync(path, sourcePng)
  return { id, path, hash: sha256(sourcePng), width: 1, height: 1 }
}

async function legacyProductPng(background: string): Promise<Buffer> {
  const product = await sharp({ create: { width: 16, height: 18, channels: 3, background: '#202124' } }).png().toBuffer()
  return sharp({ create: { width: 32, height: 32, channels: 3, background } })
    .composite([{ input: product, left: 8, top: 7 }])
    .removeAlpha()
    .png()
    .toBuffer()
}

async function taskForSource(source: AgentSourceImage): Promise<AgentTaskState> {
  const verified = await verifySourceImages([source])
  const legacyTaskId = legacyAgentTaskIdFromSourceIdentity(verified)
  const created = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const historical = JSON.parse(JSON.stringify(created)) as Record<string, unknown>
  historical.taskId = legacyTaskId
  delete historical.stateSignature
  historical.stateSignature = signCanonicalPayload(historical, storageKey)
  return restoreAgentTaskState(historical, { storageKey, minimumRevision: 0 })
}

async function taskFor(id: string): Promise<AgentTaskState> {
  return taskForSource(image(id))
}

function grouped(state: AgentTaskState): AgentTaskState {
  const groups: ProductGroup[] = [{
    id: state.taskId + '-group',
    productId: 'product-1',
    sourceImageIds: state.sourceImages.map((source) => source.id),
    primaryImageId: state.sourceImages[0]!.id,
    status: 'grouped',
  }]
  return transitionAgentTask(state, { type: 'products-grouped', groups }, now, { storageKey })
}

function legacyCopy(state: AgentTaskState): Record<string, unknown> {
  const { productAnalyses: _productAnalyses, categoryProfile: _categoryProfile, stateSignature: _stateSignature, ...rest } = state
  const legacy = { ...rest, schemaVersion: 6 }
  return { ...legacy, stateSignature: signCanonicalPayload(legacy, storageKey) }
}

function persistLegacy(directory: string, anchor: AgentTaskStateAnchor, legacy: Record<string, unknown>, schemaVersion: 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 = 6): AgentTaskStateAnchorRecord {
  const serialized = JSON.stringify(legacy, null, 2) + '\n'
  const record: AgentTaskStateAnchorRecord = {
    schemaVersion,
    taskId: String(legacy.taskId),
    revision: Number(legacy.revision),
    stateHash: sha256(serialized),
  }
  writeFileSync(join(directory, record.taskId + '.json'), serialized)
  writeFileSync(join(directory, record.taskId + '.head.json'), JSON.stringify(record, null, 2) + '\n')
  return record
}

async function seedFileAnchorRecord(anchor: FileAgentTaskStateAnchor, record: AgentTaskStateAnchorRecord): Promise<void> {
  await anchor.advance(record.taskId, { schemaVersion: 6, taskId: record.taskId, revision: 0, stateHash: sha256('file-anchor-bootstrap') })
  for (let revision = 1; revision < record.revision; revision += 1) {
    await anchor.advance(record.taskId, { schemaVersion: 6, taskId: record.taskId, revision, stateHash: sha256('file-anchor-bootstrap-' + revision) })
  }
  await anchor.advance(record.taskId, record)
}

function crashingMigrationAnchor(memory: MemoryAgentTaskStateAnchor, version: string): AgentTaskStateAnchor {
  let failed = false
  return {
    get: (taskId) => memory.get(taskId),
    advance: (taskId, record) => memory.advance(taskId, record),
    advanceSchemaMigration: async (taskId, record, base) => {
      if (!failed) {
        failed = true
        throw new Error('simulated ' + version + ' migration anchor advance failure')
      }
      await memory.advanceSchemaMigration(taskId, record, base)
    },
  }
}

function previousCopy(state: AgentTaskState): Record<string, unknown> {
  const { directionSampleEvidence: _directionSampleEvidence, stateSignature: _stateSignature, ...rest } = state
  const legacy = { ...rest, schemaVersion: PREVIOUS_AGENT_TASK_SCHEMA_VERSION }
  return { ...legacy, stateSignature: signCanonicalPayload(legacy, storageKey) }
}

function analyzed(state: AgentTaskState): AgentTaskState {
  return transitionAgentTask(state, {
    type: 'analysis-completed',
    categoryProfile: getCategoryProfile('accessory'),
    productAnalyses: [{
      productId: 'product-1',
      sourceImages: state.sourceImages,
      facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + state.sourceImages[0]!.id], requiresUserConfirmation: false }],
      observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [],
    }],
  }, now, { storageKey })
}

function completeSkus(state: AgentTaskState): AgentTaskState {
  if (state.phase !== 'sku-confirmation' || !state.categoryProfile) throw new Error('SKU confirmation fixture requires analyzed state')
  const plan = proposeSkuPlan({ productId: 'product-1', categoryProfile: state.categoryProfile, sourceImages: state.sourceImages })
  const pending = transitionAgentTask(state, { type: 'skus-proposed', productId: 'product-1', plan }, now, { storageKey })
  const confirmed = confirmSkuPlan({
    plan,
    categoryProfile: state.categoryProfile,
    sourceImages: state.sourceImages,
    decisions: plan.candidates.map((candidate) => ({
      candidateKey: candidate.candidateKey,
      action: 'confirm',
      sourceImageId: candidate.proposedSourceImageIds[0]!,
      categoryId: 'standard',
      attributeValues: { color: '黑色', size: '均码' },
    })),
    confirmationRevision: 1,
  })
  return transitionAgentTask(pending, { type: 'skus-confirmed', productId: 'product-1', plan: confirmed }, now, { storageKey })
}

async function seededPrevious(prefix: string, phase: 'intake' | 'analysis' | 'direction-sampling' | 'awaiting-user') {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v7-' + prefix + '-'))
  const anchor = new MemoryAgentTaskStateAnchor()
  let state = await taskFor(prefix)
  if (phase !== 'intake') state = grouped(state)
  if (phase === 'direction-sampling' || phase === 'awaiting-user') state = completeSkus(analyzed(state))
  if (phase === 'awaiting-user') {
    state = askUserOnce(state, [{
      id: 'question-1',
      code: 'product-identity',
      kind: 'product-identity',
      question: '请确认商品主体',
      required: true,
    }], now, { storageKey })
  }
  const legacy = previousCopy(state)
  const record = persistLegacy(directory, anchor, legacy, PREVIOUS_AGENT_TASK_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  return { directory, anchor, store, state, legacy, record }
}

function v9Copy(state: AgentTaskState): Record<string, unknown> {
  const { skuPlans: _skuPlans, skuLegacyUnverified: _skuLegacyUnverified, stateSignature: _stateSignature, ...rest } = state
  const transitions = state.transitions
    .filter((transition) => !transition.event.startsWith('skus-'))
    .map((transition) => transition.event === 'analysis-completed'
      ? { ...transition, to: 'direction-sampling' as const }
      : transition)
  const legacy = { ...rest, schemaVersion: 9, revision: transitions.length, transitions }
  return { ...legacy, stateSignature: signCanonicalPayload(legacy, storageKey) }
}

async function seededV9(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v9-' + prefix + '-'))
  const anchor = new MemoryAgentTaskStateAnchor()
  const state = completeSkus(analyzed(grouped(await taskFor(prefix))))
  const legacy = v9Copy(state)
  const record = persistLegacy(directory, anchor, legacy, 9)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  return { directory, anchor, store, state, legacy, record }
}

function v8Copy(state: AgentTaskState): Record<string, unknown> {
  const { stateSignature: _stateSignature, ...rest } = v9Copy(state)
  const legacy = { ...rest, schemaVersion: AGENT_LEARNING_RECEIPT_SCHEMA_VERSION }
  return { ...legacy, stateSignature: signCanonicalPayload(legacy, storageKey) }
}

function v10Copy(state: AgentTaskState): Record<string, unknown> {
  const { publishReadiness: _publishReadiness, stateSignature: _stateSignature, ...rest } = state
  const legacy = { ...rest, schemaVersion: AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION }
  return { ...legacy, stateSignature: signCanonicalPayload(legacy, storageKey) }
}

function v11Copy(state: AgentTaskState): Record<string, unknown> {
  const { productionAttempt: _productionAttempt, attempts: _attempts, stateSignature: _stateSignature, ...rest } = state
  const legacy: Record<string, unknown> = { ...rest, schemaVersion: AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION }
  if (legacy.productionRun && typeof legacy.productionRun === 'object' && !Array.isArray(legacy.productionRun)) {
    const run = { ...(legacy.productionRun as Record<string, unknown>) }
    delete run.attempt
    legacy.productionRun = run
  }
  if (legacy.publishReadiness && typeof legacy.publishReadiness === 'object' && !Array.isArray(legacy.publishReadiness)) {
    const readiness = { ...(legacy.publishReadiness as Record<string, unknown>) }
    delete readiness.productionAttempt
    delete readiness.assetHashes
    legacy.publishReadiness = readiness
  }
  if (legacy.packageManifest && typeof legacy.packageManifest === 'object' && !Array.isArray(legacy.packageManifest)) {
    const manifest = { ...(legacy.packageManifest as Record<string, unknown>) }
    delete manifest.productionAttempt
    legacy.packageManifest = manifest
  }
  return { ...legacy, stateSignature: signCanonicalPayload(legacy, storageKey) }
}

async function seededV8(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v8-' + prefix + '-'))
  const anchor = new MemoryAgentTaskStateAnchor()
  const state = completeSkus(analyzed(grouped(await taskFor(prefix))))
  const legacy = v8Copy(state)
  const record = persistLegacy(directory, anchor, legacy, AGENT_LEARNING_RECEIPT_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  return { directory, anchor, store, state, legacy, record }
}

async function seededV10(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v10-' + prefix + '-'))
  const anchor = new MemoryAgentTaskStateAnchor()
  const state = completeSkus(analyzed(grouped(await taskFor(prefix))))
  const legacy = v10Copy(state)
  const record = persistLegacy(directory, anchor, legacy, AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  return { directory, anchor, store, state, legacy, record }
}

async function seededV11(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v11-' + prefix + '-'))
  const anchor = new MemoryAgentTaskStateAnchor()
  const state = completeSkus(analyzed(grouped(await taskFor(prefix))))
  const legacy = v11Copy(state)
  const record = persistLegacy(directory, anchor, legacy, AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  return { directory, anchor, store, state, legacy, record }
}

async function seededV11WithFileAnchor(
  prefix: string,
  createAnchor: (directory: string) => FileAgentTaskStateAnchor = (directory) => new FileAgentTaskStateAnchor({ directory }),
) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v11-file-' + prefix + '-'))
  const anchor = createAnchor(join(directory, 'anchor'))
  const state = completeSkus(analyzed(grouped(await taskFor(prefix))))
  const legacy = v11Copy(state)
  const record = persistLegacy(directory, anchor, legacy, AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION)
  await seedFileAnchorRecord(anchor, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  return { directory, anchor, store, state, legacy, record }
}

function v12Copy(state: AgentTaskState): Record<string, unknown> {
  const { stateSignature: _stateSignature, ...unsigned } = state
  const legacy = { ...unsigned, schemaVersion: AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION }
  return { ...legacy, stateSignature: signCanonicalPayload(legacy, storageKey) }
}

async function seededV12(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v12-' + prefix + '-'))
  const anchor = new MemoryAgentTaskStateAnchor()
  const state = completeSkus(analyzed(grouped(await taskFor(prefix))))
  const legacy = v12Copy(state)
  const record = persistLegacy(directory, anchor, legacy, AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  return { directory, anchor, store, state, legacy, record }
}

async function completedStateForLegacyPackage(directory: string): Promise<AgentTaskState> {
  const sourcePath = join(directory, 'source.png')
  const sourceBytes = await legacyProductPng('#cccccc')
  writeFileSync(sourcePath, sourceBytes)
  const source: AgentSourceImage = { id: 'legacy-source', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
  let state = await taskForSource(source)
  state = grouped(state)
  state = analyzed(state)
  state = completeSkus(state)
  const group = state.groups[0]!
  const analysis = state.productAnalyses[0]!
  const candidates = buildDirectionCandidates(analysis, state.categoryProfile!).candidates
  const reviews: Parameters<typeof verifyDirectionSampleReviews>[0][number][] = []
  for (const [index, candidate] of candidates.entries()) {
    const imagePath = join(directory, 'direction-' + index + '.png')
    const color = index === 0 ? '#d8c3a5' : index === 1 ? '#e8d9c8' : '#c7d3cc'
    const sampleBytes = await legacyProductPng(color)
    writeFileSync(imagePath, sampleBytes)
    const imageHash = sha256(sampleBytes)
    const scored = await scoreAgentDirectionSample({ candidate, sourceImage: source, imagePath, imageHash, width: 32, height: 32 })
    reviews.push({ candidateId: candidate.id, sampleSetId: 'legacy-v12', imagePath, imageHash, width: 32, height: 32, scores: scored.scores, scorer: scored.scorer, issues: scored.issues })
  }
  const verifiedReviews = await verifyDirectionSampleReviews(reviews, { sourceImage: source, candidates })
  const evidence = await verifyAgentDirectionSampleEvidence({
    schemaVersion: 1, taskId: state.taskId, productId: group.productId, sampleSetId: 'legacy-v12',
    sourceImageIds: [source.id], sourceImageHashes: { [source.id]: source.hash },
    analysisHash: sha256(stableJson(analysis)), categoryProfileHash: sha256(stableJson(state.categoryProfile)),
    candidatesHash: sampleCandidatesHash(candidates), providerId: 'comfyui', workflowId: 'test-workflow',
    workflowHash: sha256('test-workflow'), endpointOrigin: 'http://127.0.0.1:8188', localOnly: true, cloudCalls: 0,
    executions: candidates.map((candidate, index) => ({ candidateId: candidate.id, executionId: 'legacy-v12-' + index, requestHash: sha256(stableJson({ taskId: state.taskId, candidateId: candidate.id })), outputHash: reviews[index]!.imageHash })),
    createdAt: now,
  }, { taskId: state.taskId, productId: group.productId, sourceImages: [source], analysis, categoryProfile: state.categoryProfile!, candidates, reviews: verifiedReviews })
  state = transitionAgentTask(state, { type: 'direction-samples-reviewed', productId: group.productId, candidates, reviews: verifiedReviews, evidence }, now, { storageKey })
  state = planPublishReadyDeliveryForTest(state, now, { storageKey })
  state = transitionAgentTask(state, { type: 'production-started' }, now, { storageKey })
  const productionRun = await runAgentProduction(state, async () => {
    const assets: AgentAssetReference[] = []
    for (const product of state.delivery?.products ?? []) {
      for (const item of product.imagePlan.items) {
        const imagePath = join(directory, item.id + '.png')
        await sharp({ create: { width: item.width, height: item.height, channels: 3, background: '#dddddd' } }).png().toFile(imagePath)
        assets.push({ assetId: item.id, productId: product.productId, role: item.role, path: imagePath, hash: sha256(await readFile(imagePath)), width: item.width, height: item.height })
      }
    }
    return assets
  })
  state = transitionAgentTask(state, { type: 'production-completed', productionRun }, now, { storageKey })
  state = transitionAgentTask(state, { type: 'review-completed', status: 'passed', assetReports: passedAssetReportsForTest(state, now) }, now, { storageKey })
  state = evaluateReadinessForTest(state, now, { storageKey })
  return state
}

async function seededLegacy(prefix: string, phase: 'intake' | 'analysis' | 'awaiting-user') {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-' + prefix + '-'))
  const anchor = new MemoryAgentTaskStateAnchor()
  let state = await taskFor(prefix)
  if (phase !== 'intake') state = grouped(state)
  if (phase === 'awaiting-user') {
    state = askUserOnce(state, [{
      id: 'question-1',
      code: 'product-identity',
      kind: 'product-identity',
      question: '请确认商品主体',
      required: true,
    }], now, { storageKey })
  }
  const legacy = legacyCopy(state)
  const record = persistLegacy(directory, anchor, legacy)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  return { directory, anchor, store, state, legacy, record }
}

test('explicit v6 migration preserves pre-analysis phases and supports cold v8 restore', async (t) => {
  for (const phase of ['intake', 'analysis', 'awaiting-user'] as const) {
    const fixture = await seededLegacy(phase, phase)
    t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
    await assert.rejects(() => fixture.store.load(fixture.state.taskId), /explicit schema migration/)
    await assert.rejects(() => restoreAgentTaskState(fixture.legacy, { storageKey, minimumRevision: 0 }))

    const migrated = await fixture.store.migrateV6Task(fixture.state.taskId, migratedAt)
    assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
    assert.equal(migrated.phase, phase)
    assert.equal(migrated.revision, fixture.record.revision + 1)
    assert.equal(migrated.previousStateHash, fixture.record.stateHash)
    assert.deepEqual(migrated.productAnalyses, [])
    assert.equal(migrated.categoryProfile, undefined)
    assert.equal(migrated.transitions.at(-1)?.event, 'schema-migrated-v6-to-v8')
    assert.equal(migrated.transitions.at(-1)?.at, migratedAt)
    assert.equal(Object.isFrozen(migrated), true)
    assert.equal(Object.isFrozen(migrated.sourceImages), true)

    const coldStore = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor: fixture.anchor })
    assert.equal((await coldStore.load(fixture.state.taskId)).revision, migrated.revision)
    assert.equal((await coldStore.migrateV6Task(fixture.state.taskId, migratedAt)).revision, migrated.revision)
    assert.throws(() => transitionAgentTask(migrated, { type: 'schema-migrated-v6-to-v8' } as never, migratedAt, { storageKey }), /explicit legacy migration API/)

    const resumed = phase === 'awaiting-user'
      ? submitUserAnswers(migrated, { 'question-1': '已确认' }, migratedAt, { storageKey })
      : migrated
    if (resumed !== migrated) await coldStore.save(resumed)
    const failed = transitionAgentTask(resumed, { type: 'failed', code: 'test', message: 'continue v8' }, migratedAt, { storageKey })
    await coldStore.save(failed)
    assert.equal((await coldStore.load(fixture.state.taskId)).revision, failed.revision)
  }
})

test('v6 migration rejects states that already completed product analysis', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-post-analysis-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const anchor = new MemoryAgentTaskStateAnchor()
  const state = grouped(await taskFor('post-analysis'))
  const analyzed = transitionAgentTask(state, {
    type: 'analysis-completed',
    categoryProfile: getCategoryProfile('accessory'),
    productAnalyses: [{
      productId: 'product-1',
      sourceImages: state.sourceImages,
      facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + state.sourceImages[0]!.id], requiresUserConfirmation: false }],
      observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [],
    }],
  }, now, { storageKey })
  const legacy = legacyCopy(analyzed)
  const record = persistLegacy(directory, anchor, legacy)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV6Task(record.taskId, migratedAt), /Only pre-analysis/)
  assert.equal((await anchor.get(record.taskId))?.schemaVersion, 6)
})

test('v6 migration rejects invalid signatures, wrong keys, and missing trusted anchors', async (t) => {
  const tampered = await seededLegacy('tampered', 'analysis')
  const wrongKey = await seededLegacy('wrong-key', 'intake')
  t.after(() => rmSync(tampered.directory, { recursive: true, force: true }))
  t.after(() => rmSync(wrongKey.directory, { recursive: true, force: true }))
  tampered.legacy.phase = 'direction-sampling'
  const tamperedAnchor = new MemoryAgentTaskStateAnchor()
  const tamperedRecord = persistLegacy(tampered.directory, tamperedAnchor, tampered.legacy)
  await tamperedAnchor.advance(tamperedRecord.taskId, tamperedRecord)
  const tamperedStore = new FileAgentTaskStateStore({ directory: tampered.directory, storageKey, anchor: tamperedAnchor })
  await assert.rejects(() => tamperedStore.migrateV6Task(tamperedRecord.taskId, migratedAt), /signature is invalid/)

  const otherKey = 'different-storage-key-with-at-least-32-chars'
  const wrongKeyStore = new FileAgentTaskStateStore({ directory: wrongKey.directory, storageKey: otherKey, anchor: wrongKey.anchor })
  await assert.rejects(() => wrongKeyStore.migrateV6Task(wrongKey.state.taskId, migratedAt), /signature is invalid/)

  const noAnchorDir = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-no-anchor-'))
  t.after(() => rmSync(noAnchorDir, { recursive: true, force: true }))
  const noAnchorLegacy = legacyCopy(await taskFor('no-anchor'))
  persistLegacy(noAnchorDir, new MemoryAgentTaskStateAnchor(), noAnchorLegacy)
  const noAnchorStore = new FileAgentTaskStateStore({ directory: noAnchorDir, storageKey, anchor: new MemoryAgentTaskStateAnchor() })
  await assert.rejects(() => noAnchorStore.migrateV6Task(String(noAnchorLegacy.taskId), migratedAt), /No trusted high-water anchor/)
})

test('v6 pending intents fail closed without being silently migrated or discarded', async (t) => {
  const fixture = await seededLegacy('pending', 'analysis')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const serializedState = JSON.stringify(fixture.legacy, null, 2) + '\n'
  const payload = {
    schemaVersion: 6,
    taskId: fixture.state.taskId,
    revision: fixture.record.revision + 1,
    stateHash: sha256(serializedState),
    baseRevision: fixture.record.revision,
    baseStateHash: fixture.record.stateHash,
    serializedState,
  }
  const intentPath = join(fixture.directory, fixture.state.taskId + '.intent.json')
  writeFileSync(intentPath, JSON.stringify({ ...payload, signature: signCanonicalPayload(payload, storageKey) }))
  await assert.rejects(() => fixture.store.migrateV6Task(fixture.state.taskId, migratedAt), /no pending intent/)
  await assert.rejects(() => fixture.store.load(fixture.state.taskId), /Pending legacy agent task intent/)
  assert.equal(existsSync(intentPath), true)
})

test('a crashed v6 migration recovers its signed v8 intent on the next load', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-crash-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const memory = new MemoryAgentTaskStateAnchor()
  let failed = false
  const anchor: AgentTaskStateAnchor = {
    get: (taskId) => memory.get(taskId),
    advance: async (taskId, record) => {
      if (record.schemaVersion === AGENT_TASK_SCHEMA_VERSION && !failed) {
        failed = true
        throw new Error('simulated anchor advance failure')
      }
      await memory.advance(taskId, record)
    },
  }
  const state = grouped(await taskFor('crash'))
  const legacy = legacyCopy(state)
  const record = persistLegacy(directory, anchor, legacy)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV6Task(record.taskId, migratedAt), /simulated anchor advance failure/)
  assert.equal(existsSync(join(directory, record.taskId + '.intent.json')), true)
  assert.equal((await anchor.get(record.taskId))?.schemaVersion, 6)

  const recovered = await store.load(record.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, record.revision + 1)
  assert.equal(recovered.previousStateHash, record.stateHash)
  assert.equal(existsSync(join(directory, record.taskId + '.intent.json')), false)
  assert.equal(readFileSync(join(directory, record.taskId + '.json'), 'utf8'), JSON.stringify(recovered, null, 2) + '\n')
})

test('explicit v7 migration preserves pre-sample phases and cold restores as v8', async (t) => {
  for (const phase of ['intake', 'analysis', 'direction-sampling', 'awaiting-user'] as const) {
    const fixture = await seededPrevious('migrate-' + phase, phase)
    t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
    await assert.rejects(() => fixture.store.load(fixture.state.taskId), /explicit schema migration/)
    await assert.rejects(() => restoreAgentTaskState(fixture.legacy, { storageKey, minimumRevision: 0 }))

    const migrated = await fixture.store.migrateV7Task(fixture.state.taskId, migratedAt)
    assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
    assert.equal(migrated.phase, phase)
    assert.equal(migrated.revision, fixture.record.revision + 1)
    assert.equal(migrated.previousStateHash, fixture.record.stateHash)
    assert.deepEqual(migrated.directionSampleEvidence, {})
    assert.equal(migrated.transitions.at(-1)?.event, 'schema-migrated-v7-to-v8')
    assert.equal(migrated.transitions.at(-1)?.at, migratedAt)
    assert.equal(Object.isFrozen(migrated), true)

    const coldStore = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor: fixture.anchor })
    assert.equal((await coldStore.load(fixture.state.taskId)).revision, migrated.revision)
    assert.equal((await coldStore.migrateV7Task(fixture.state.taskId, migratedAt)).revision, migrated.revision)
    assert.throws(() => transitionAgentTask(migrated, { type: 'schema-migrated-v7-to-v8' } as never, migratedAt, { storageKey }), /explicit legacy migration API/)

    const resumed = phase === 'awaiting-user'
      ? submitUserAnswers(migrated, { 'question-1': '已确认' }, migratedAt, { storageKey })
      : migrated
    if (resumed !== migrated) await coldStore.save(resumed)
    const failed = transitionAgentTask(resumed, { type: 'failed', code: 'test', message: 'continue v8' }, migratedAt, { storageKey })
    await coldStore.save(failed)
    assert.equal((await coldStore.load(fixture.state.taskId)).revision, failed.revision)
  }
})

test('v7 migration rejects states with direction candidates or sample decisions', async (t) => {
  const fixture = await seededPrevious('candidates', 'direction-sampling')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const analysis = fixture.state.productAnalyses[0]!
  const candidates = buildDirectionCandidates(analysis, fixture.state.categoryProfile!).candidates
  const legacy = previousCopy({ ...fixture.state, directionCandidates: { 'product-1': candidates } })
  const anchor = new MemoryAgentTaskStateAnchor()
  const record = persistLegacy(fixture.directory, anchor, legacy, PREVIOUS_AGENT_TASK_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV7Task(record.taskId, migratedAt), /without direction sample decisions/)
  assert.equal((await anchor.get(record.taskId))?.schemaVersion, PREVIOUS_AGENT_TASK_SCHEMA_VERSION)
})

test('a crashed v7 migration recovers its signed v8 intent on the next load', async (t) => {
  const fixture = await seededPrevious('crash', 'analysis')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const memory = fixture.anchor
  let failed = false
  const anchor: AgentTaskStateAnchor = {
    get: (taskId) => memory.get(taskId),
    advance: async (taskId, record) => {
      if (record.schemaVersion === AGENT_TASK_SCHEMA_VERSION && !failed) {
        failed = true
        throw new Error('simulated v7 migration anchor advance failure')
      }
      await memory.advance(taskId, record)
    },
  }
  const store = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV7Task(fixture.state.taskId, migratedAt), /simulated v7 migration anchor advance failure/)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), true)
  assert.equal((await anchor.get(fixture.state.taskId))?.schemaVersion, PREVIOUS_AGENT_TASK_SCHEMA_VERSION)

  const recovered = await store.load(fixture.state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, fixture.record.revision + 1)
  assert.equal(recovered.previousStateHash, fixture.record.stateHash)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), false)
})

test('v6 migration fails closed when ownership is lost after writing its intent', async (t) => {
  const fixture = await seededLegacy('migration-owner', 'analysis')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const legacySerialized = JSON.stringify(fixture.legacy, null, 2) + '\n'
  class LoseMigrationOwnershipStore extends FileAgentTaskStateStore {
    protected override onCommitFileWritten(path: string): void {
      if (path.endsWith('.intent.json')) this.invalidateActiveLease()
    }
  }
  const store = new LoseMigrationOwnershipStore({ directory: fixture.directory, storageKey, anchor: fixture.anchor })
  await assert.rejects(() => store.migrateV6Task(fixture.state.taskId, migratedAt), /ownership was lost/)
  assert.equal((await fixture.anchor.get(fixture.state.taskId))?.schemaVersion, 6)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), true)
  assert.equal(readFileSync(join(fixture.directory, fixture.state.taskId + '.json'), 'utf8'), legacySerialized)
  assert.equal(readFileSync(join(fixture.directory, fixture.state.taskId + '.head.json'), 'utf8'), JSON.stringify(fixture.record, null, 2) + '\n')
})

test('intent recovery fails closed when ownership is lost after writing its head', async (t) => {
  const fixture = await seededLegacy('recovery-owner', 'analysis')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const memory = fixture.anchor
  let failed = false
  const anchor: AgentTaskStateAnchor = {
    get: (taskId) => memory.get(taskId),
    advance: async (taskId, record) => {
      if (record.schemaVersion === AGENT_TASK_SCHEMA_VERSION && !failed) {
        failed = true
        throw new Error('simulated recovery anchor advance failure')
      }
      await memory.advance(taskId, record)
    },
  }
  const migrationStore = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => migrationStore.migrateV6Task(fixture.state.taskId, migratedAt), /simulated recovery anchor advance failure/)
  const intent = join(fixture.directory, fixture.state.taskId + '.intent.json')
  assert.equal(existsSync(intent), true)

  class LoseRecoveryOwnershipStore extends FileAgentTaskStateStore {
    protected override onCommitFileWritten(path: string): void {
      if (path.endsWith('.head.json')) this.invalidateActiveLease()
    }
  }
  const recoveryStore = new LoseRecoveryOwnershipStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => recoveryStore.load(fixture.state.taskId), /ownership was lost/)
  assert.equal((await anchor.get(fixture.state.taskId))?.schemaVersion, 6)
  assert.equal(existsSync(intent), true)

  const recovered = await new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor }).load(fixture.state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, fixture.record.revision + 1)
  assert.equal(recovered.previousStateHash, fixture.record.stateHash)
  assert.equal(existsSync(intent), false)
})

test('explicit v9 migration preserves signed legacy history and marks SKU verification pending', async (t) => {
  const fixture = await seededV9('migrate')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  await assert.rejects(() => fixture.store.load(fixture.state.taskId), /explicit schema migration/)
  await assert.rejects(() => restoreAgentTaskState(fixture.legacy, { storageKey, minimumRevision: 0 }))

  const migrated = await fixture.store.migrateV9Task(fixture.state.taskId, migratedAt)
  assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(migrated.phase, 'direction-sampling')
  assert.equal(migrated.revision, fixture.record.revision)
  assert.equal(migrated.previousStateHash, fixture.legacy.previousStateHash)
  assert.deepEqual(migrated.transitions, fixture.legacy.transitions)
  assert.deepEqual(migrated.skuPlans, {})
  assert.equal(migrated.skuLegacyUnverified, true)
  assert.equal(migrated.learningReceipt, undefined)

  const cold = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor: fixture.anchor })
  assert.equal((await cold.load(fixture.state.taskId)).skuLegacyUnverified, true)
  assert.equal((await cold.migrateV9Task(fixture.state.taskId, migratedAt)).revision, migrated.revision)
  assert.equal(await cold.save(migrated), undefined)
})

test('v9 migration rejects tampered signatures and payloads that already contain SKU state', async (t) => {
  const tampered = await seededV9('tampered')
  const alreadySku = await seededV9('already-sku')
  t.after(() => rmSync(tampered.directory, { recursive: true, force: true }))
  t.after(() => rmSync(alreadySku.directory, { recursive: true, force: true }))
  tampered.legacy.phase = 'production'
  const tamperedAnchor = new MemoryAgentTaskStateAnchor()
  const tamperedRecord = persistLegacy(tampered.directory, tamperedAnchor, tampered.legacy, 9)
  await tamperedAnchor.advance(tamperedRecord.taskId, tamperedRecord)
  const tamperedStore = new FileAgentTaskStateStore({ directory: tampered.directory, storageKey, anchor: tamperedAnchor })
  await assert.rejects(() => tamperedStore.migrateV9Task(tamperedRecord.taskId, migratedAt), /signature is invalid/)

  alreadySku.legacy.skuPlans = {}
  const existingAnchor = new MemoryAgentTaskStateAnchor()
  const existingRecord = persistLegacy(alreadySku.directory, existingAnchor, alreadySku.legacy, 9)
  await existingAnchor.advance(existingRecord.taskId, existingRecord)
  const existingStore = new FileAgentTaskStateStore({ directory: alreadySku.directory, storageKey, anchor: existingAnchor })
  await assert.rejects(() => existingStore.migrateV9Task(existingRecord.taskId, migratedAt), /SKU state/i)
})

test('v9 pending intents fail closed and remain intact', async (t) => {
  const fixture = await seededV9('pending')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const payload = {
    schemaVersion: 9,
    taskId: fixture.state.taskId,
    revision: fixture.record.revision + 1,
    stateHash: sha256(JSON.stringify(fixture.legacy, null, 2) + '\n'),
    baseRevision: fixture.record.revision,
    baseStateHash: fixture.record.stateHash,
    serializedState: JSON.stringify(fixture.legacy, null, 2) + '\n',
  }
  const intentPath = join(fixture.directory, fixture.state.taskId + '.intent.json')
  writeFileSync(intentPath, JSON.stringify({ ...payload, signature: signCanonicalPayload(payload, storageKey) }))
  await assert.rejects(() => fixture.store.migrateV9Task(fixture.state.taskId, migratedAt), /no pending intent/)
  await assert.rejects(() => fixture.store.load(fixture.state.taskId), /Pending legacy agent task intent/)
  assert.equal(existsSync(intentPath), true)
})

test('a crashed v9 migration recovers its signed current-schema intent without changing revision', async (t) => {
  const fixture = await seededV9('crash')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const anchor = crashingMigrationAnchor(fixture.anchor, 'v9')
  const store = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV9Task(fixture.state.taskId, migratedAt), /simulated v9 migration anchor advance failure/)
  assert.equal((await anchor.get(fixture.state.taskId))?.schemaVersion, 9)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), true)

  const recovered = await store.load(fixture.state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, fixture.record.revision)
  assert.equal(recovered.previousStateHash, fixture.legacy.previousStateHash)
  assert.equal(recovered.skuLegacyUnverified, true)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), false)
})

test('a crashed v8 migration recovers its signed current-schema intent without changing revision', async (t) => {
  const fixture = await seededV8('crash')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const anchor = crashingMigrationAnchor(fixture.anchor, 'v8')
  const store = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV8Task(fixture.state.taskId, migratedAt), /simulated v8 migration anchor advance failure/)
  assert.equal((await anchor.get(fixture.state.taskId))?.schemaVersion, AGENT_LEARNING_RECEIPT_SCHEMA_VERSION)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), true)

  const recovered = await store.load(fixture.state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, fixture.record.revision)
  assert.equal(recovered.previousStateHash, fixture.legacy.previousStateHash)
  assert.equal(recovered.skuLegacyUnverified, true)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), false)
})

test('a crashed v10 migration recovers its signed current-schema intent without changing revision', async (t) => {
  const fixture = await seededV10('crash')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const anchor = crashingMigrationAnchor(fixture.anchor, 'v10')
  const store = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV10Task(fixture.state.taskId, migratedAt), /simulated v10 migration anchor advance failure/)
  assert.equal((await anchor.get(fixture.state.taskId))?.schemaVersion, AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), true)

  const recovered = await store.load(fixture.state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, fixture.record.revision)
  assert.equal(recovered.previousStateHash, fixture.legacy.previousStateHash)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), false)
})

test('explicit v11 migration preserves signed history and initializes production attempt state', async (t) => {
  const fixture = await seededV11('migrate')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  await assert.rejects(() => fixture.store.load(fixture.state.taskId), /explicit schema migration/)
  await assert.rejects(() => restoreAgentTaskState(fixture.legacy, { storageKey, minimumRevision: 0 }))

  const migrated = await fixture.store.migrateV11Task(fixture.state.taskId, migratedAt)
  assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(migrated.phase, fixture.state.phase)
  assert.equal(migrated.revision, fixture.record.revision)
  assert.equal(migrated.previousStateHash, fixture.legacy.previousStateHash)
  assert.equal(migrated.productionAttempt, 1)
  assert.deepEqual(migrated.attempts, [])
  assert.equal(migrated.transitions.at(-1)?.event, fixture.state.transitions.at(-1)?.event)

  const coldStore = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor: fixture.anchor })
  assert.equal((await coldStore.load(fixture.state.taskId)).revision, migrated.revision)
  assert.equal((await coldStore.migrateV11Task(fixture.state.taskId, migratedAt)).revision, migrated.revision)
})

test('v11 migration rejects states that already contain production attempt data', async (t) => {
  const fixture = await seededV11('already-attempt')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const invalid: Record<string, unknown> = { ...fixture.legacy, productionAttempt: 1 }
  invalid.stateSignature = signCanonicalPayload(invalid, storageKey)
  const anchor = new MemoryAgentTaskStateAnchor()
  const record = persistLegacy(fixture.directory, anchor, invalid, AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV11Task(record.taskId, migratedAt), /must not contain production attempt data/)
  assert.equal((await anchor.get(record.taskId))?.schemaVersion, AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION)
})

test('v11 pending intents fail closed and remain intact', async (t) => {
  const fixture = await seededV11('pending')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const payload = {
    schemaVersion: AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION,
    taskId: fixture.state.taskId,
    revision: fixture.record.revision + 1,
    stateHash: sha256(JSON.stringify(fixture.legacy, null, 2) + '\n'),
    baseRevision: fixture.record.revision,
    baseStateHash: fixture.record.stateHash,
    serializedState: JSON.stringify(fixture.legacy, null, 2) + '\n',
  }
  const intentPath = join(fixture.directory, fixture.state.taskId + '.intent.json')
  writeFileSync(intentPath, JSON.stringify({ ...payload, signature: signCanonicalPayload(payload, storageKey) }))
  await assert.rejects(() => fixture.store.migrateV11Task(fixture.state.taskId, migratedAt), /no pending intent/)
  await assert.rejects(() => fixture.store.load(fixture.state.taskId), /Pending legacy agent task intent/)
  assert.equal(existsSync(intentPath), true)
})

test('a crashed v11 migration recovers its signed current-schema intent without changing revision', async (t) => {
  const fixture = await seededV11('crash')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  const anchor = crashingMigrationAnchor(fixture.anchor, 'v11')
  const store = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV11Task(fixture.state.taskId, migratedAt), /simulated v11 migration anchor advance failure/)
  assert.equal((await anchor.get(fixture.state.taskId))?.schemaVersion, AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), true)

  const recovered = await store.load(fixture.state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, fixture.record.revision)
  assert.equal(recovered.previousStateHash, fixture.legacy.previousStateHash)
  assert.equal(recovered.productionAttempt, 1)
  assert.deepEqual(recovered.attempts, [])
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), false)
})

test('explicit v11 migration through a durable file anchor preserves revision and cold-loads as v12', async (t) => {
  const fixture = await seededV11WithFileAnchor('migrate')
  let coldAnchor: FileAgentTaskStateAnchor | undefined
  t.after(() => {
    coldAnchor?.close()
    fixture.anchor.close()
    rmSync(fixture.directory, { recursive: true, force: true })
  })
  await assert.rejects(() => fixture.store.load(fixture.state.taskId), /explicit schema migration/)

  const migrated = await fixture.store.migrateV11Task(fixture.state.taskId, migratedAt)
  assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(migrated.revision, fixture.record.revision)
  assert.equal(migrated.previousStateHash, fixture.legacy.previousStateHash)
  assert.equal(migrated.productionAttempt, 1)
  assert.deepEqual(migrated.attempts, [])

  const serialized = readFileSync(join(fixture.directory, fixture.state.taskId + '.json'), 'utf8')
  const migratedRecord: AgentTaskStateAnchorRecord = {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: fixture.state.taskId,
    revision: fixture.record.revision,
    stateHash: sha256(serialized),
  }
  assert.equal(serialized, JSON.stringify(migrated, null, 2) + '\n')
  assert.deepEqual(await fixture.anchor.get(fixture.state.taskId), migratedRecord)
  assert.deepEqual(JSON.parse(readFileSync(join(fixture.directory, fixture.state.taskId + '.head.json'), 'utf8')), migratedRecord)
  assert.equal(existsSync(join(fixture.directory, fixture.state.taskId + '.intent.json')), false)

  coldAnchor = new FileAgentTaskStateAnchor({ directory: join(fixture.directory, 'anchor') })
  const coldStore = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor: coldAnchor })
  const restored = await coldStore.load(fixture.state.taskId)
  assert.equal(restored.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(restored.revision, fixture.record.revision)
  assert.equal(restored.stateSignature, migrated.stateSignature)
})

test('a crashed v11 migration through a durable file anchor recovers its same-revision v12 intent on load', async (t) => {
  class CrashAfterSchemaAdvanceAnchor extends FileAgentTaskStateAnchor {
    private failed = false

    override async advanceSchemaMigration(taskId: string, record: AgentTaskStateAnchorRecord, base: AgentTaskStateAnchorRecord): Promise<void> {
      await super.advanceSchemaMigration(taskId, record, base)
      if (!this.failed) {
        this.failed = true
        throw new Error('simulated crash after file anchor schema advance')
      }
    }
  }

  const fixture = await seededV11WithFileAnchor('crash', (directory) => new CrashAfterSchemaAdvanceAnchor({ directory }))
  let coldAnchor: FileAgentTaskStateAnchor | undefined
  t.after(() => {
    coldAnchor?.close()
    fixture.anchor.close()
    rmSync(fixture.directory, { recursive: true, force: true })
  })
  await assert.rejects(() => fixture.store.migrateV11Task(fixture.state.taskId, migratedAt), /simulated crash after file anchor schema advance/)

  const intentPath = join(fixture.directory, fixture.state.taskId + '.intent.json')
  const intent = JSON.parse(readFileSync(intentPath, 'utf8')) as Record<string, unknown>
  assert.equal(intent.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(intent.revision, fixture.record.revision)
  assert.equal(intent.baseRevision, fixture.record.revision)
  assert.equal(intent.baseStateHash, fixture.record.stateHash)
  assert.match(String(intent.signature), /^[a-f0-9]{64}$/)
  assert.deepEqual(await fixture.anchor.get(fixture.state.taskId), {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: fixture.state.taskId,
    revision: fixture.record.revision,
    stateHash: intent.stateHash,
  })
  assert.equal(JSON.parse(readFileSync(join(fixture.directory, fixture.state.taskId + '.json'), 'utf8')).schemaVersion, AGENT_TASK_SCHEMA_VERSION)

  fixture.anchor.close()
  coldAnchor = new FileAgentTaskStateAnchor({ directory: join(fixture.directory, 'anchor') })
  const coldStore = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor: coldAnchor })
  const recovered = await coldStore.load(fixture.state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, fixture.record.revision)
  assert.equal(recovered.previousStateHash, fixture.legacy.previousStateHash)
  assert.equal(recovered.productionAttempt, 1)
  assert.deepEqual(recovered.attempts, [])
  assert.equal(existsSync(intentPath), false)
})

test('explicit v12 migration preserves revision history SKU plans and readiness', async (t) => {
  const fixture = await seededV12('migrate')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  assert.equal(await fixture.store.schemaVersion(fixture.state.taskId), AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  await assert.rejects(() => fixture.store.load(fixture.state.taskId), /explicit schema migration/)
  await assert.rejects(() => restoreAgentTaskState(fixture.legacy, { storageKey, minimumRevision: 0 }))

  const migrated = await fixture.store.migrateV12Task(fixture.state.taskId, migratedAt)
  assert.equal(await fixture.store.schemaVersion(fixture.state.taskId), AGENT_TASK_SCHEMA_VERSION)
  assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(migrated.phase, fixture.state.phase)
  assert.equal(migrated.revision, fixture.record.revision)
  assert.equal(migrated.previousStateHash, fixture.legacy.previousStateHash)
  assert.deepEqual(migrated.transitions, fixture.legacy.transitions)
  assert.deepEqual(migrated.skuPlans, fixture.legacy.skuPlans)
  assert.deepEqual(migrated.publishReadiness, fixture.legacy.publishReadiness)
  assert.equal(migrated.learningReceipt, undefined)
  assert.equal(migrated.packageManifest, undefined)

  const cold = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor: fixture.anchor })
  assert.deepEqual(await cold.load(fixture.state.taskId), migrated)
  assert.deepEqual(await cold.migrateV12Task(fixture.state.taskId, migratedAt), migrated)
})

test('v12 migration rejects complete package fields on the state or manifest', async (t) => {
  const fixture = await seededV12('complete-fields')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  for (const field of ['packageFormat', 'artifacts', 'contentsHash']) {
    const invalid: Record<string, unknown> = { ...fixture.legacy, [field]: field === 'packageFormat' ? 'complete-v1' : {} }
    invalid.stateSignature = signCanonicalPayload(invalid, storageKey)
    const anchor = new MemoryAgentTaskStateAnchor()
    const record = persistLegacy(fixture.directory, anchor, invalid, AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
    await anchor.advance(record.taskId, record)
    const store = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
    await assert.rejects(() => store.migrateV12Task(record.taskId, migratedAt), /must not contain complete package data/)
    assert.equal((await anchor.get(record.taskId))?.schemaVersion, AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  }
  const manifestFields: Record<string, unknown> = {
    ...fixture.legacy,
    packageManifest: { ...(fixture.legacy.packageManifest as object | undefined), packageFormat: 'complete-v1' },
  }
  manifestFields.stateSignature = signCanonicalPayload(manifestFields, storageKey)
  const anchor = new MemoryAgentTaskStateAnchor()
  const record = persistLegacy(fixture.directory, anchor, manifestFields, AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory: fixture.directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV12Task(record.taskId, migratedAt), /must not contain complete package data/)
})

test('v12 pending intents fail closed and a crashed migration recovers at the same revision', async (t) => {
  const pending = await seededV12('pending')
  t.after(() => rmSync(pending.directory, { recursive: true, force: true }))
  const payload = {
    schemaVersion: AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION, taskId: pending.state.taskId,
    revision: pending.record.revision + 1, stateHash: sha256(JSON.stringify(pending.legacy, null, 2) + '\n'),
    baseRevision: pending.record.revision, baseStateHash: pending.record.stateHash,
    serializedState: JSON.stringify(pending.legacy, null, 2) + '\n',
  }
  const intentPath = join(pending.directory, pending.state.taskId + '.intent.json')
  writeFileSync(intentPath, JSON.stringify({ ...payload, signature: signCanonicalPayload(payload, storageKey) }))
  assert.equal(await pending.store.schemaVersion(pending.state.taskId), AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  await assert.rejects(() => pending.store.migrateV12Task(pending.state.taskId, migratedAt), /no pending intent/)
  await assert.rejects(() => pending.store.load(pending.state.taskId), /Pending legacy agent task intent/)
  assert.equal(existsSync(intentPath), true)

  const crash = await seededV12('crash')
  t.after(() => rmSync(crash.directory, { recursive: true, force: true }))
  const anchor = crashingMigrationAnchor(crash.anchor, 'v12')
  const store = new FileAgentTaskStateStore({ directory: crash.directory, storageKey, anchor })
  assert.equal(await store.schemaVersion(crash.state.taskId), AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  await assert.rejects(() => store.migrateV12Task(crash.state.taskId, migratedAt), /simulated v12 migration anchor advance failure/)
  assert.equal((await anchor.get(crash.state.taskId))?.schemaVersion, AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  const recovered = await store.load(crash.state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, crash.record.revision)
  assert.equal(recovered.previousStateHash, crash.legacy.previousStateHash)
  assert.deepEqual(recovered.transitions, crash.legacy.transitions)
  assert.equal(existsSync(join(crash.directory, crash.state.taskId + '.intent.json')), false)
})

test('v12 durable file anchor migration and crash recovery preserve same-revision cold restore', async (t) => {
  class CrashAfterSchemaAdvanceAnchor extends FileAgentTaskStateAnchor {
    private failed = false
    override async advanceSchemaMigration(taskId: string, record: AgentTaskStateAnchorRecord, base: AgentTaskStateAnchorRecord): Promise<void> {
      await super.advanceSchemaMigration(taskId, record, base)
      if (!this.failed) {
        this.failed = true
        throw new Error('simulated crash after v12 file anchor schema advance')
      }
    }
  }
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v12-file-crash-'))
  const anchor = new CrashAfterSchemaAdvanceAnchor({ directory: join(directory, 'anchor') })
  let coldAnchor: FileAgentTaskStateAnchor | undefined
  t.after(() => {
    coldAnchor?.close()
    anchor.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const state = completeSkus(analyzed(grouped(await taskFor('v12-file-crash'))))
  const legacy = v12Copy(state)
  const record = persistLegacy(directory, anchor, legacy, AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  await seedFileAnchorRecord(anchor, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  assert.equal(await store.schemaVersion(state.taskId), AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  await assert.rejects(() => store.migrateV12Task(state.taskId, migratedAt), /simulated crash after v12 file anchor schema advance/)
  const intentPath = join(directory, state.taskId + '.intent.json')
  assert.equal(JSON.parse(readFileSync(intentPath, 'utf8')).schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  anchor.close()
  coldAnchor = new FileAgentTaskStateAnchor({ directory: join(directory, 'anchor') })
  const cold = new FileAgentTaskStateStore({ directory, storageKey, anchor: coldAnchor })
  const recovered = await cold.load(state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, record.revision)
  assert.equal(recovered.previousStateHash, legacy.previousStateHash)
  assert.deepEqual(recovered.transitions, legacy.transitions)
  assert.equal(existsSync(intentPath), false)
})

test('legacy completed v12 states keep their legacy manifest and cold restore without complete-v1 fields', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v12-completed-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const packaging = await completedStateForLegacyPackage(directory)
  const manifest = await createAgentPackageDirectory(packaging, join(directory, 'package'), now)
  const receipt = { status: 'applied' as const, eventIds: ['legacy-v12-event'], projectionVersion: 1 as const, receiptHash: '', evidenceHash: sha256('legacy-v12-evidence'), appliedAt: now }
  receipt.receiptHash = computeAgentLearningReceiptHash(receipt, storageKey)
  const completed = transitionAgentTask(packaging, { type: 'package-created', manifest, learningReceipt: receipt }, now, { storageKey })
  const unsigned: Record<string, unknown> = {
    ...completed, schemaVersion: AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION,
    packageManifest: { ...manifest, schemaVersion: AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION },
  }
  delete unsigned.stateSignature
  const preliminarySignature = signCanonicalPayload(unsigned, storageKey)
  const packageState = { ...unsigned, stateSignature: preliminarySignature } as unknown as AgentTaskState
  const packageBinding = { revision: manifest.baseRevision, stateHash: manifest.baseStateHash }
  writeFileSync(join(manifest.packagePath, 'package-contents.json'), JSON.stringify(buildAgentPackageContents(packageState, manifest.createdAt, packageBinding, AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION), null, 2) + '\n')
  const verified = await verifyAgentPackagePath(packageState, manifest.packagePath, manifest.createdAt, packageBinding, false, AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  unsigned.packageManifest = { ...manifest, schemaVersion: AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION, packageHash: verified.hash }
  const legacy: Record<string, unknown> = { ...unsigned, stateSignature: signCanonicalPayload(unsigned, storageKey) }
  const anchor = new MemoryAgentTaskStateAnchor()
  const record = persistLegacy(directory, anchor, legacy, AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await assert.rejects(() => store.load(record.taskId), /explicit schema migration/)
  assert.equal(await store.schemaVersion(record.taskId), AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION)
  const migrated = await store.migrateV12Task(record.taskId, migratedAt)
  assert.equal(await store.schemaVersion(record.taskId), AGENT_TASK_SCHEMA_VERSION)
  assert.equal(migrated.phase, 'completed')
  assert.equal(migrated.revision, record.revision)
  assert.deepEqual(migrated.transitions, legacy.transitions)
  assert.deepEqual(migrated.packageManifest, legacy.packageManifest)
  assert.deepEqual(migrated.learningReceipt, legacy.learningReceipt)
  assert.deepEqual(migrated.publishReadiness, legacy.publishReadiness)
  assert.equal(Object.hasOwn(migrated.packageManifest!, 'packageFormat'), false)
  assert.equal(Object.hasOwn(migrated.packageManifest!, 'artifacts'), false)
  assert.equal(Object.hasOwn(migrated.packageManifest!, 'contentsHash'), false)
  assert.notEqual((legacy.publishReadiness as { status?: string }).status, 'legacy-unverified')
  for (const image of packaging.sourceImages) rmSync(image.path, { force: true })
  for (const reviews of Object.values(packaging.directionReviews)) {
    for (const review of reviews) rmSync(review.imagePath, { force: true })
  }
  for (const asset of packaging.assets) rmSync(asset.path, { force: true })
  for (const attempt of packaging.attempts) {
    for (const asset of attempt.assets) rmSync(asset.path, { force: true })
  }
  const cold = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  assert.deepEqual((await cold.load(record.taskId)).packageManifest, legacy.packageManifest)
})

function v13Copy(state: AgentTaskState): Record<string, unknown> {
  const { requirements: _requirements, understanding: _understanding, understandingHistory: _history, understandingRevision: _revision, stateSignature: _signature, ...rest } = state
  const legacy = { ...rest, schemaVersion: 13 }
  return { ...legacy, stateSignature: signCanonicalPayload(legacy, storageKey) }
}

async function seededV13(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v13-' + prefix + '-'))
  const anchor = new MemoryAgentTaskStateAnchor()
  const state = completeSkus(analyzed(grouped(await taskFor(prefix))))
  const legacy = v13Copy(state)
  const record = persistLegacy(directory, anchor, legacy, AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION)
  await anchor.advance(record.taskId, record)
  return { directory, anchor, state, legacy, record, store: new FileAgentTaskStateStore({ directory, storageKey, anchor }) }
}

test('explicit v13 migration preserves revision and history without inventing understanding evidence', async (t) => {
  const fixture = await seededV13('explicit')
  t.after(() => rmSync(fixture.directory, { recursive: true, force: true }))
  await assert.rejects(() => fixture.store.load(fixture.state.taskId), /explicit schema migration/)
  const migrated = await fixture.store.migrateV13Task(fixture.state.taskId, migratedAt)
  assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(migrated.revision, fixture.record.revision)
  assert.equal(migrated.previousStateHash, fixture.legacy.previousStateHash)
  assert.deepEqual(migrated.transitions, fixture.legacy.transitions)
  assert.deepEqual(migrated.understandingHistory, [])
  assert.equal(migrated.understandingRevision, 0)
  assert.equal(migrated.understanding, undefined)
  assert.equal(await fixture.store.schemaVersion(fixture.state.taskId), AGENT_TASK_SCHEMA_VERSION)
})

test('v13 durable file anchor migration recovers a crashed same-revision intent on cold load', async (t) => {
  class CrashAfterV13AdvanceAnchor extends FileAgentTaskStateAnchor {
    private failed = false
    override async advanceSchemaMigration(taskId: string, record: AgentTaskStateAnchorRecord, base: AgentTaskStateAnchorRecord): Promise<void> {
      await super.advanceSchemaMigration(taskId, record, base)
      if (!this.failed) {
        this.failed = true
        throw new Error('simulated crash after v13 file anchor schema advance')
      }
    }
  }
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v13-file-crash-'))
  const anchor = new CrashAfterV13AdvanceAnchor({ directory: join(directory, 'anchor') })
  let coldAnchor: FileAgentTaskStateAnchor | undefined
  t.after(() => {
    coldAnchor?.close()
    anchor.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const state = completeSkus(analyzed(grouped(await taskFor('v13-file-crash'))))
  const legacy = v13Copy(state)
  const record = persistLegacy(directory, anchor, legacy, AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION)
  await seedFileAnchorRecord(anchor, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV13Task(state.taskId, migratedAt), /simulated crash after v13 file anchor schema advance/)
  anchor.close()
  coldAnchor = new FileAgentTaskStateAnchor({ directory: join(directory, 'anchor') })
  const cold = new FileAgentTaskStateStore({ directory, storageKey, anchor: coldAnchor })
  const recovered = await cold.load(state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, record.revision)
  assert.equal(recovered.previousStateHash, legacy.previousStateHash)
  assert.deepEqual(recovered.transitions, legacy.transitions)
  assert.deepEqual(recovered.understandingHistory, [])
  assert.equal(recovered.understandingRevision, 0)
  assert.equal(existsSync(join(directory, state.taskId + '.intent.json')), false)
})

test('v13 migration rejects future evidence and pending intents, then recovers a crash at the same revision', async (t) => {
  const invalid = await seededV13('invalid')
  t.after(() => rmSync(invalid.directory, { recursive: true, force: true }))
  const invalidCopy: Record<string, unknown> = { ...invalid.legacy, understandingHistory: [] }
  invalidCopy.stateSignature = signCanonicalPayload(invalidCopy, storageKey)
  const invalidRecord = persistLegacy(invalid.directory, invalid.anchor, invalidCopy, AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION)
  const invalidAnchor = new MemoryAgentTaskStateAnchor()
  await invalidAnchor.advance(invalid.state.taskId, invalidRecord)
  invalid.store = new FileAgentTaskStateStore({ directory: invalid.directory, storageKey, anchor: invalidAnchor })
  await assert.rejects(() => invalid.store.migrateV13Task(invalidRecord.taskId, migratedAt), /must not contain understanding data/)

  const pending = await seededV13('pending')
  t.after(() => rmSync(pending.directory, { recursive: true, force: true }))
  const payload = {
    schemaVersion: AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION, taskId: pending.state.taskId,
    revision: pending.record.revision + 1, stateHash: sha256(JSON.stringify(pending.legacy, null, 2) + '\n'),
    baseRevision: pending.record.revision, baseStateHash: pending.record.stateHash,
    serializedState: JSON.stringify(pending.legacy, null, 2) + '\n',
  }
  const intentPath = join(pending.directory, pending.state.taskId + '.intent.json')
  writeFileSync(intentPath, JSON.stringify({ ...payload, signature: signCanonicalPayload(payload, storageKey) }))
  await assert.rejects(() => pending.store.migrateV13Task(pending.state.taskId, migratedAt), /no pending intent/)
  assert.equal(existsSync(intentPath), true)

  const crash = await seededV13('crash')
  t.after(() => rmSync(crash.directory, { recursive: true, force: true }))
  const anchor = crashingMigrationAnchor(crash.anchor, 'v13')
  const store = new FileAgentTaskStateStore({ directory: crash.directory, storageKey, anchor })
  await assert.rejects(() => store.migrateV13Task(crash.state.taskId, migratedAt), /simulated v13 migration anchor advance failure/)
  const recovered = await store.load(crash.state.taskId)
  assert.equal(recovered.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(recovered.revision, crash.record.revision)
  assert.deepEqual(recovered.transitions, crash.legacy.transitions)
  assert.deepEqual(recovered.understandingHistory, [])
  assert.equal(existsSync(join(crash.directory, crash.state.taskId + '.intent.json')), false)
})

test('legacy deterministic task IDs remain migratable and signature-verified', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-legacy-id-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const anchor = new MemoryAgentTaskStateAnchor()
  const source = image('legacy-deterministic-migration')
  const verified = await verifySourceImages([source])
  const legacyTaskId = legacyAgentTaskIdFromSourceIdentity(verified)
  const state = await taskForSource(source)
  assert.equal(state.taskId, legacyTaskId)
  const legacy = legacyCopy(state)
  const record = persistLegacy(directory, anchor, legacy)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })

  const migrated = await store.migrateV6Task(record.taskId, migratedAt)
  assert.equal(migrated.taskId, legacyTaskId)
  assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(migrated.revision, record.revision + 1)
  assert.equal(migrated.previousStateHash, record.stateHash)
  assert.equal((await store.load(legacyTaskId)).taskId, legacyTaskId)
  assert.equal((await store.load(legacyTaskId)).sourceImages[0]?.hash, source.hash)
})

test('legacy schema migration rejects random task IDs without the legacy source identity', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-agent-v6-random-id-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const anchor = new MemoryAgentTaskStateAnchor()
  const state = await createAgentTaskState({ sourceImages: [image('legacy-random-id')], now, storageKey })
  const legacy = legacyCopy(state)
  const record = persistLegacy(directory, anchor, legacy)
  await anchor.advance(record.taskId, record)
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })

  await assert.rejects(() => store.migrateV6Task(record.taskId, migratedAt), /Task ID does not match the verified source image identity/)
  assert.equal((await anchor.get(record.taskId))?.schemaVersion, LEGACY_AGENT_TASK_SCHEMA_VERSION)
})
