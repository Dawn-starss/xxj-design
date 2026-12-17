import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import type { GenerationRequest, GenerationResult, ImageProvider } from '../src/core/types.ts'
import {
  AGENT_TASK_SCHEMA_VERSION,
  createAgentTaskState,
  legacyAgentTaskIdFromSourceIdentity,
  migrateAgentTaskStateFromV8,
  restoreAgentTaskState,
  transitionAgentTask,
  verifySourceImages,
  type AgentSourceImage,
  type AgentTaskState,
  type ProductGroup,
} from '../src/agent/interaction.ts'
import {
  applyAgentLearningProjection,
  deriveAgentLearningEvents,
  recoverAgentLearningProjection,
} from '../src/agent/learningProjection.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { signCanonicalPayload } from '../src/agent/stateSigning.ts'
import { buildAgentPackageEntries, verifyAgentPackagePath } from '../src/agent/packageArchive.ts'
import { openLearningStore, type LearningStore } from '../src/learning/store.ts'
import { loadComfyWorkflow } from '../src/providers/comfyWorkflow.ts'
import { createAgentAnalysisTools } from '../src/tools/agentAnalysis.ts'
import { createAgentDirectionSampleTools } from '../src/tools/agentDirectionSamples.ts'
import { createAgentProductionTools } from '../src/tools/agentProduction.ts'
import { confirmSkuPlan, proposeSkuPlan } from '../src/publish/skuContract.ts'
import { localProductionOutputForTest, planPublishReadyDeliveryForTest, saveReadinessForTest } from './agentSkuFixture.ts'

const now = '2026-12-03T00:00:00.000Z'
const storageKey = 'agent-learning-integration-storage-key-at-least-32-chars'
const fixtureDir = mkdtempSync(join(fileURLToPath(new URL('.', import.meta.url)), '.learning-integration-'))
const workflowPath = fileURLToPath(new URL('../workflows/comfyui/product-fidelity-v1.json', import.meta.url))
const workflow = await loadComfyWorkflow(workflowPath)
const workflowHash = sha256(stableJson(workflow))
let sequence = 0

after(() => rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

function closeStore(store: LearningStore): void {
  try {
    store.close()
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'database is not open') throw error
  }
}

async function productPng(width: number, height: number, background: string): Promise<Buffer> {
  const productWidth = Math.round(width * 0.5)
  const productHeight = Math.round(height * 0.58)
  const product = await sharp({ create: { width: productWidth, height: productHeight, channels: 3, background: '#202124' } }).png().toBuffer()
  return sharp({ create: { width, height, channels: 3, background } })
    .composite([{ input: product, left: Math.floor((width - productWidth) / 2), top: Math.floor((height - productHeight) / 2) }])
    .removeAlpha().png().toBuffer()
}

async function uniqueSourcePng(): Promise<Buffer> {
  sequence += 1
  return productPng(32, 32, '#f4f5' + sequence.toString(16).padStart(2, '0'))
}

function sampleProvider(providerOutputRoot: string): ImageProvider {
  let sequence = 0
  return {
    id: 'comfyui',
    capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
    healthcheck: async () => ({ ok: true }),
    generate: async (request: GenerationRequest): Promise<GenerationResult> => {
      sequence += 1
      const outputPath = join(providerOutputRoot, 'direction-' + sequence + '.png')
      const bytes = await productPng(48, 48, sequence % 3 === 0 ? '#ffffff' : sequence % 3 === 1 ? '#f7f7f7' : '#f4f5f7')
      writeFileSync(outputPath, bytes)
      return {
        assetId: request.assetSpec.id,
        providerId: 'comfyui',
        workflowId: workflow.meta.id,
        seed: request.seed,
        outputPaths: [outputPath],
        editableLayers: [],
        usage: { attempts: 1, successes: 1, cloudCalls: 0 },
        warnings: [],
        provenance: {
          inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))),
          promptVersion: workflow.meta.id,
          createdAt: now,
          executionId: 'learning-integration-execution-' + sequence,
          requestHash: sha256(stableJson(request)),
          workflowHash,
          endpointOrigin: 'http://127.0.0.1:8188',
        },
      }
    },
  }
}

function factsFor(source: AgentSourceImage, productId = 'product-1') {
  return [{
    productId,
    sourceImages: [source],
    facts: [{ key: 'product_type', value: '发夹', source: 'image' as const, confidence: 'high' as const, evidenceRefs: ['source:' + source.id], requiresUserConfirmation: false }],
    observedVisuals: ['一对发夹'],
    uncertainties: [],
    forbiddenClaims: [],
    skuMetadata: [],
  }]
}

async function createLegacyInitialState(source: AgentSourceImage): Promise<AgentTaskState> {
  const verified = await verifySourceImages([source])
  const legacyTaskId = legacyAgentTaskIdFromSourceIdentity(verified)
  const created = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const historical = JSON.parse(JSON.stringify(created)) as Record<string, unknown>
  historical.taskId = legacyTaskId
  delete historical.stateSignature
  historical.stateSignature = signCanonicalPayload(historical, storageKey)
  return restoreAgentTaskState(historical, { storageKey, minimumRevision: 0 })
}

async function createAnalyzedFixture(label: string, categoryId = 'general/accessory', persistAnalyzed = true, legacyIdentity = false) {
  const root = join(fixtureDir, label)
  mkdirSync(root, { recursive: true })
  const sourcePath = join(root, 'source.png')
  const sourceBytes = await uniqueSourcePng()
  writeFileSync(sourcePath, sourceBytes)
  const source: AgentSourceImage = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
  const group: ProductGroup = { id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = legacyIdentity
    ? await createLegacyInitialState(source)
    : await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  const analyzed = transitionAgentTask(grouped, {
    type: 'analysis-completed',
    categoryProfile: getCategoryProfile(categoryId),
    productAnalyses: factsFor(source),
  }, now, { storageKey })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(root, 'state')
  const stateStore = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  await stateStore.save(initial)
  await stateStore.save(grouped)
  if (persistAnalyzed) await stateStore.save(analyzed)
  const learningStore = openLearningStore({ dataDir: join(root, 'learning') })
  return { root, source, categoryProfile: getCategoryProfile(categoryId), anchor, stateDirectory, stateStore, learningStore, initial, grouped, analyzed }
}

async function createGroupedFixture(label: string, categoryId = 'general/accessory') {
  // The analyzer tool is the later-task entry point, so retain the grouped revision.
  return createAnalyzedFixture(label, categoryId, false)
}

function selectedPassingCandidate(state: AgentTaskState) {
  const selectedId = state.selectedDirections['product-1']!.candidateId
  const candidate = state.directionCandidates['product-1']!.find((item) => item.id === selectedId)
  assert.ok(candidate, 'fixture must provide the selected passing direction candidate')
  return candidate
}

async function confirmFixtureSkus(fixture: Awaited<ReturnType<typeof createAnalyzedFixture>>) {
  const sourceImages = [fixture.source]
  const proposed = proposeSkuPlan({ productId: 'product-1', categoryProfile: fixture.categoryProfile, sourceImages })
  const plan = confirmSkuPlan({
    plan: proposed,
    categoryProfile: fixture.categoryProfile,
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
  const confirmed = transitionAgentTask(fixture.analyzed, { type: 'skus-confirmed', productId: 'product-1', plan }, now, { storageKey })
  await fixture.stateStore.save(confirmed)
  return confirmed
}

async function sampleDirections(fixture: Awaited<ReturnType<typeof createAnalyzedFixture>>, confirmedState?: AgentTaskState) {
  const confirmed = confirmedState ?? await confirmFixtureSkus(fixture)
  const tools = createAgentDirectionSampleTools({
    stateDirectory: fixture.stateDirectory,
    storageKey,
    anchor: fixture.anchor,
    provider: sampleProvider(fixture.root),
    providerOutputRoot: fixture.root,
    workflowPath,
    outputDirectory: join(fixture.root, 'samples'),
    learningStore: fixture.learningStore,
    now: () => now,
  })
  return tools.sampleAgentDirections.execute({ taskId: fixture.analyzed.taskId, expectedRevision: confirmed.revision, productId: 'product-1' })
}

function productionTools(fixture: Awaited<ReturnType<typeof createAnalyzedFixture>>, reviewOutcome: 'passed' | 'failed' = 'passed') {
  return createAgentProductionTools({
    stateDirectory: fixture.stateDirectory,
    storageKey,
    anchor: fixture.anchor,
    requireDelivery: false,
    producer: async (context) => {
      mkdirSync(join(fixture.root, 'production'), { recursive: true })
      const assets = await Promise.all(context.delivery!.products.flatMap((product) => product.imagePlan.items).map(async (item) => {
        const outputPath = join(fixture.root, 'production', context.taskId + '-' + item.id + '.png')
        const bytes = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#b8c4d8' } }).png().toBuffer()
        writeFileSync(outputPath, bytes)
        const productId = context.delivery!.products.find((product) => product.imagePlan.items.some((planned) => planned.id === item.id))!.productId
        return { assetId: item.id, productId, role: item.role, path: outputPath, hash: sha256(bytes), width: 64, height: 64 }
      }))
      return localProductionOutputForTest(assets, context.delivery)
    },
    reviewer: async (state) => {
      assert.equal(state.phase, 'review')
      assert.equal(state.assets.length, state.delivery!.products.flatMap((product) => product.imagePlan.items).length)
      return {
        status: reviewOutcome,
        assetReports: state.assets.map((asset) => ({ assetId: asset.assetId, status: reviewOutcome, issues: [], checkedAt: now, reviewer: 'local-rules' })),
        checkedAt: now,
        reviewer: 'local-rules',
      }
    },
    packageDirectory: join(fixture.root, 'packages'),
    learningStore: fixture.learningStore,
    now: () => now,
  })
}

async function startCompleteAndReview(fixture: Awaited<ReturnType<typeof createAnalyzedFixture>>, sampledRevision: number) {
  const tools = productionTools(fixture)
  const sampled = await fixture.stateStore.load(fixture.analyzed.taskId)
  assert.equal(sampled.revision, sampledRevision)
  const planned = planPublishReadyDeliveryForTest(sampled, now, { storageKey })
  await fixture.stateStore.save(planned)
  const started = await tools.startAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: planned.revision })
  const completed = await tools.completeAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: started.revision })
  await tools.reviewAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: completed.revision })
  const reviewCompleted = await fixture.stateStore.load(fixture.analyzed.taskId)
  const reviewed = await saveReadinessForTest(fixture.stateStore, reviewCompleted, now, { storageKey })
  return { tools, started, completed, reviewCompleted, reviewed }
}

async function completeProductionAndPackage(fixture: Awaited<ReturnType<typeof createAnalyzedFixture>>, sampledRevision: number) {
  const { tools, started, completed, reviewCompleted, reviewed } = await startCompleteAndReview(fixture, sampledRevision)
  const packaged = await tools.packageAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: reviewed.revision })
  return { started, completed, reviewCompleted, reviewed, packaged }
}

async function createCompletedFixture(label: string, legacyIdentity = false) {
  const fixture = await createAnalyzedFixture(label, 'general/accessory', true, legacyIdentity)
  try {
    const sampled = await sampleDirections(fixture)
    const production = await completeProductionAndPackage(fixture, sampled.revision)
    const cold = await new FileAgentTaskStateStore({
      directory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
    }).load(fixture.analyzed.taskId)
    return { ...fixture, sampled, ...production, cold }
  } catch (error) {
    closeStore(fixture.learningStore)
    throw error
  }
}

function eventMap(store: LearningStore, taskId: string) {
  return new Map(store.listAgentLearningEvents(taskId).map((event) => [event.eventType, event]))
}

function learningEventCount(store: LearningStore): number {
  const database = new DatabaseSync(store.databasePath)
  try {
    return Number((database.prepare('SELECT COUNT(*) AS count FROM learning_events').get() as { count: number }).count)
  } finally {
    database.close()
  }
}

test('Agent E2E derives stable direction, production, review and package events and persists the applied receipt', async (t) => {
  const fixture = await createCompletedFixture('stable-events')
  t.after(() => closeStore(fixture.learningStore))

  assert.equal(fixture.cold.phase, 'completed')
  assert.ok(fixture.cold.learningReceipt)
  assert.equal(fixture.cold.learningReceipt.status, 'applied')
  assert.equal(fixture.cold.learningReceipt.projectionVersion, 1)
  assert.equal(existsSync(fixture.cold.packagePath!), true)

  const events = fixture.learningStore.listAgentLearningEvents(fixture.cold.taskId)
  assert.equal(events.length, 6)
  assert.deepEqual(events.map((event) => event.eventType).sort(), [
    'direction-samples-reviewed',
    'direction-selected',
    'package-created',
    'production-completed',
    'review-completed',
    'sku-confirmed',
  ])
  assert.ok(events.every((event) => event.status === 'applied' && event.appliedAt !== undefined))
  assert.deepEqual([...fixture.cold.learningReceipt.eventIds].sort(), events.map((event) => event.id).sort())
  const byType = eventMap(fixture.learningStore, fixture.cold.taskId)
  const skuEvent = byType.get('sku-confirmed')!
  assert.deepEqual(skuEvent.payload.skuCategoryId, 'standard')
  assert.equal(skuEvent.payload.skuCorrection, false)
  assert.equal(skuEvent.payload.skuIds?.length, 1)
  const receiptEvidence = deriveAgentLearningEvents(fixture.cold).map((event) => {
    const record = fixture.learningStore.getAgentLearningEvent(event.id)!
    return {
      id: record.id, taskId: record.taskId, eventType: record.eventType,
      sourceRevision: record.sourceRevision, sourceStateHash: record.sourceStateHash,
      payloadHash: record.payloadHash, status: record.status, appliedAt: record.appliedAt,
    }
  })
  assert.equal(fixture.cold.learningReceipt.evidenceHash, sha256(stableJson(receiptEvidence)))
  assert.ok(fixture.cold.learningReceipt.eventIds.includes(skuEvent.id))
  assert.deepEqual(deriveAgentLearningEvents(fixture.cold).map((event) => event.id).sort(), [...fixture.cold.learningReceipt.eventIds].sort())
  assert.equal(byType.get('direction-samples-reviewed')?.sourceRevision, fixture.sampled.revision)
  assert.equal(byType.get('production-completed')?.sourceRevision, fixture.completed.revision)
  assert.equal(byType.get('review-completed')?.sourceRevision, fixture.reviewCompleted.revision)
  assert.equal(byType.get('package-created')?.sourceRevision, fixture.reviewed.revision)
  const packageEvent = byType.get('package-created')
  assert.ok(packageEvent)
  assert.ok('packageHash' in packageEvent.payload.evidence)
  assert.equal(packageEvent.payload.evidence.packageHash, fixture.packaged.packageHash)

  const summaryBefore = fixture.learningStore.getLearningSummary()
  const receiptBefore = applyAgentLearningProjection(fixture.learningStore, fixture.cold, '2026-12-04T00:00:00.000Z', storageKey)
  assert.deepEqual(receiptBefore, fixture.cold.learningReceipt)
  assert.deepEqual(fixture.learningStore.listAgentLearningEvents(fixture.cold.taskId), events)
  assert.deepEqual(fixture.learningStore.getLearningSummary(), summaryBefore)

  const contextBeforeReopen = fixture.learningStore.getAgentLearningContext('general/accessory')
  fixture.learningStore.close()
  const reopened = openLearningStore({ dataDir: join(fixture.root, 'learning') })
  t.after(() => closeStore(reopened))
  assert.deepEqual(reopened.listAgentLearningEvents(fixture.cold.taskId), events)
  assert.deepEqual(reopened.getAgentLearningContext('general/accessory'), contextBeforeReopen)
})

test('Agent learning retains failed and passed review evidence across production attempts', async (t) => {
  const fixture = await createAnalyzedFixture('attempt-history')
  t.after(() => closeStore(fixture.learningStore))
  const sampled = await sampleDirections(fixture)
  const sampledState = await fixture.stateStore.load(fixture.analyzed.taskId)
  const planned = planPublishReadyDeliveryForTest(sampledState, now, { storageKey })
  await fixture.stateStore.save(planned)

  const failedTools = productionTools(fixture, 'failed')
  const startedFirst = await failedTools.startAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: planned.revision })
  const completedFirst = await failedTools.completeAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: startedFirst.revision })
  const failed = await failedTools.reviewAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: completedFirst.revision })
  assert.equal(failed.phase, 'failed')
  assert.equal(failed.productionAttempt, 1)
  assert.deepEqual(failed.attempts, [])

  const restarted = await failedTools.startAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: failed.revision })
  assert.equal(restarted.productionAttempt, 2)
  assert.equal(restarted.attempts[0]?.productionAttempt, 1)
  assert.equal(restarted.attempts[0]?.review.status, 'failed')

  const passedTools = productionTools(fixture, 'passed')
  const completedSecond = await passedTools.completeAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: restarted.revision })
  const reviewedSecond = await passedTools.reviewAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: completedSecond.revision })
  assert.equal(reviewedSecond.phase, 'packaging')
  assert.equal(reviewedSecond.productionAttempt, 2)
  const reviewedState = await fixture.stateStore.load(fixture.analyzed.taskId)
  const ready = await saveReadinessForTest(fixture.stateStore, reviewedState, now, { storageKey })
  await passedTools.packageAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: ready.revision })

  const events = fixture.learningStore.listAgentLearningEvents(fixture.analyzed.taskId)
  assert.equal(events.length, 8)
  const productionEvents = events.filter((event) => event.eventType === 'production-completed')
  const reviewEvents = events.filter((event) => event.eventType === 'review-completed')
  assert.equal(productionEvents.length, 2)
  assert.equal(reviewEvents.length, 2)
  assert.equal(new Set(events.map((event) => event.id)).size, events.length)
  assert.deepEqual(reviewEvents.map((event) => event.payload.outcome).sort(), ['failed', 'passed'])
  assert.deepEqual(productionEvents.map((event) => event.sourceRevision).sort((a, b) => a - b), [completedFirst.revision, completedSecond.revision].sort((a, b) => a - b))
  assert.deepEqual(reviewEvents.map((event) => event.sourceRevision).sort((a, b) => a - b), [failed.revision, reviewedSecond.revision].sort((a, b) => a - b))

  const cold = await new FileAgentTaskStateStore({ directory: fixture.stateDirectory, storageKey, anchor: fixture.anchor }).load(fixture.analyzed.taskId)
  const derivedIds = deriveAgentLearningEvents(cold).map((event) => event.id).sort()
  assert.deepEqual(derivedIds, [...cold.learningReceipt!.eventIds].sort())
  const summaryBefore = fixture.learningStore.getLearningSummary()
  applyAgentLearningProjection(fixture.learningStore, cold, '2026-12-04T00:00:00.000Z', storageKey)
  assert.deepEqual(fixture.learningStore.listAgentLearningEvents(fixture.analyzed.taskId), events)
  assert.deepEqual(fixture.learningStore.getLearningSummary(), summaryBefore)
})

test('only explicit direction choices feed later same-category Agent context while another category stays isolated', async (t) => {
  const sourceTask = await createAnalyzedFixture('context-source')
  const laterSame = await createGroupedFixture('context-same', 'general/accessory')
  const laterOther = await createGroupedFixture('context-other', '饰品/流行首饰/时尚饰品新/项链')
  t.after(() => {
    closeStore(sourceTask.learningStore)
    closeStore(laterSame.learningStore)
    closeStore(laterOther.learningStore)
  })

  const sampled = await sampleDirections(sourceTask)
  const automaticContext = sourceTask.learningStore.getAgentLearningContext('general/accessory')
  assert.deepEqual(automaticContext, { reasons: [], sourceEventIds: [], scope: 'none' })
  assert.equal(sourceTask.learningStore.getLearningSummary().preferences, 0)

  const sampledState = await sourceTask.stateStore.load(sourceTask.analyzed.taskId)
  const explicitCandidate = selectedPassingCandidate(sampledState)
  const overridden = transitionAgentTask(sampledState, {
    type: 'direction-overridden', productId: 'product-1', candidateId: explicitCandidate.id, reason: 'explicit-user-choice',
  }, now, { storageKey })
  applyAgentLearningProjection(sourceTask.learningStore, overridden, now, storageKey)
  const directionEvent = sourceTask.learningStore.listAgentLearningEvents(sourceTask.analyzed.taskId)
    .find((event) => event.eventType === 'direction-selected' && event.payload.selectionMethod === 'explicit-user-override')!
  assert.ok(directionEvent.payload.directionIds?.length, JSON.stringify(directionEvent.payload))
  const expectedContext = sourceTask.learningStore.getAgentLearningContext('general/accessory')
  assert.equal(expectedContext.scope, 'category')
  assert.ok(expectedContext.preferredStyleDirectionId)
  assert.deepEqual(expectedContext.sourceEventIds, [directionEvent.id])

  const sameAnalyzerContexts: unknown[] = []
  const sameTools = createAgentAnalysisTools({
    stateDirectory: laterSame.stateDirectory,
    storageKey,
    anchor: laterSame.anchor,
    categoryProfile: getCategoryProfile('general/accessory'),
    learningStore: sourceTask.learningStore,
    now: () => now,
    analyzer: (context) => {
      sameAnalyzerContexts.push(context.learningContext)
      return factsFor(laterSame.source)
    },
  })
  const sameResult = await sameTools.analyzeAgentProducts.execute({ taskId: laterSame.grouped.taskId, expectedRevision: laterSame.grouped.revision })
  assert.deepEqual(sameResult.learningContext, expectedContext)
  assert.deepEqual(sameAnalyzerContexts, [expectedContext])

  const otherAnalyzerContexts: unknown[] = []
  const otherTools = createAgentAnalysisTools({
    stateDirectory: laterOther.stateDirectory,
    storageKey,
    anchor: laterOther.anchor,
    categoryProfile: getCategoryProfile('饰品/流行首饰/时尚饰品新/项链'),
    learningStore: sourceTask.learningStore,
    now: () => now,
    analyzer: (context) => {
      otherAnalyzerContexts.push(context.learningContext)
      return factsFor(laterOther.source)
    },
  })
  const otherResult = await otherTools.analyzeAgentProducts.execute({ taskId: laterOther.grouped.taskId, expectedRevision: laterOther.grouped.revision })
  assert.deepEqual(otherResult.learningContext, { reasons: [], sourceEventIds: [], scope: 'none' })
  assert.deepEqual(otherAnalyzerContexts, [otherResult.learningContext])
  assert.deepEqual(sourceTask.learningStore.listAgentLearningEvents(laterOther.grouped.taskId), [])
})

test('learning context only exposes applied direction sources that intersect the current product IDs', async (t) => {
  const sourceTask = await createAnalyzedFixture('context-product-intersection')
  t.after(() => closeStore(sourceTask.learningStore))
  await sampleDirections(sourceTask)
  const sampledState = await sourceTask.stateStore.load(sourceTask.analyzed.taskId)
  const explicitCandidate = selectedPassingCandidate(sampledState)
  const overridden = transitionAgentTask(sampledState, {
    type: 'direction-overridden', productId: 'product-1', candidateId: explicitCandidate.id, reason: 'explicit-user-choice',
  }, now, { storageKey })
  applyAgentLearningProjection(sourceTask.learningStore, overridden, now, storageKey)
  const direction = sourceTask.learningStore.listAgentLearningEvents(sourceTask.analyzed.taskId)
    .find((event) => event.eventType === 'direction-selected' && event.payload.selectionMethod === 'explicit-user-override')!
  assert.equal(direction.status, 'applied')
  assert.deepEqual(direction.payload.productIds, ['product-1'])
  assert.ok(direction.payload.directionIds?.length)

  const pending = sourceTask.learningStore.prepareAgentLearningEvent({
    id: direction.id + '-pending',
    taskId: direction.taskId,
    eventType: direction.eventType,
    sourceRevision: direction.sourceRevision,
    sourceStateHash: direction.sourceStateHash,
    payload: direction.payload,
    createdAt: direction.createdAt,
  })
  assert.equal(pending.status, 'pending')

  const matching = sourceTask.learningStore.getAgentLearningContext('general/accessory', ['product-1'])
  assert.equal(matching.scope, 'category')
  assert.deepEqual(matching.sourceEventIds, [direction.id])

  for (const context of [
    sourceTask.learningStore.getAgentLearningContext('general/accessory', []),
    sourceTask.learningStore.getAgentLearningContext('general/accessory', ['product-2']),
    sourceTask.learningStore.getAgentLearningContext('饰品/流行首饰/时尚饰品新/项链', ['product-1']),
  ]) {
    assert.equal(context.scope, 'none')
    assert.deepEqual(context.sourceEventIds, [])
  }
})

test('direction payloads exclude mutable planning context and replay remains hash-stable after context changes', async (t) => {
  const fixture = await createAnalyzedFixture('payload-context-stability')
  t.after(() => closeStore(fixture.learningStore))
  await sampleDirections(fixture)
  const committed = await new FileAgentTaskStateStore({
    directory: fixture.stateDirectory,
    storageKey,
    anchor: fixture.anchor,
  }).load(fixture.analyzed.taskId)
  const before = fixture.learningStore.listAgentLearningEvents(committed.taskId)[0]!
  assert.equal(Object.hasOwn(before.payload, 'preferredStyleDirectionId'), false)
  assert.equal(Object.hasOwn(before.payload, 'learningSourceEventIds'), false)
  const originalPayloadHash = before.payloadHash
  const originalPreferred = fixture.learningStore.getStylePlanningContext('general/accessory').preferredStyleDirectionId

  fixture.learningStore.recordStyleFeedback({ id: 'context-shift-a', assetId: 'context-asset-a', styleId: 'context-shift', outcome: 'accepted', scope: 'category:general/accessory' })
  fixture.learningStore.recordStyleFeedback({ id: 'context-shift-b', assetId: 'context-asset-b', styleId: 'context-shift', outcome: 'accepted', scope: 'category:general/accessory' })
  assert.notEqual(fixture.learningStore.getStylePlanningContext('general/accessory').preferredStyleDirectionId, originalPreferred)

  applyAgentLearningProjection(fixture.learningStore, committed, '2026-12-04T00:00:00.000Z', storageKey)
  const after = fixture.learningStore.listAgentLearningEvents(committed.taskId)[0]!
  assert.deepEqual(after, before)
  assert.equal(after.payloadHash, originalPayloadHash)
})

test('a completed state whose applied receipt was removed fails closed without rebuilding missing outbox evidence', async (t) => {
  const fixture = await createCompletedFixture('completed-receipt-removed')
  t.after(() => closeStore(fixture.learningStore))
  const before = fixture.learningStore.listAgentLearningEvents(fixture.cold.taskId)
  const direction = before.find((event) => event.eventType === 'direction-samples-reviewed')!
  const database = new DatabaseSync(fixture.learningStore.databasePath)
  try {
    database.prepare('DELETE FROM agent_learning_outbox WHERE event_id = ?').run(direction.id)
  } finally {
    database.close()
  }
  const withoutReceipt: Record<string, unknown> = { ...fixture.cold }
  delete withoutReceipt.learningReceipt
  delete withoutReceipt.stateSignature
  const tampered = {
    ...withoutReceipt,
    stateSignature: signCanonicalPayload(withoutReceipt, storageKey),
  } as unknown as AgentTaskState

  assert.throws(
    () => recoverAgentLearningProjection(fixture.learningStore, tampered, now, storageKey),
    /Completed agent task is missing an applied learning receipt|Completed agent task learning evidence is missing or not applied/,
  )
  const tools = productionTools(fixture)
  const originalLoad = FileAgentTaskStateStore.prototype.load
  FileAgentTaskStateStore.prototype.load = async function (taskId) {
    const loaded = await originalLoad.call(this, taskId)
    return taskId === fixture.cold.taskId ? tampered : loaded
  }
  try {
    await assert.rejects(
      tools.packageAgentAssets.execute({ taskId: fixture.cold.taskId, expectedRevision: fixture.cold.revision }),
      /Completed agent task is missing an applied learning receipt|Completed agent task learning evidence is missing or not applied/,
    )
  } finally {
    FileAgentTaskStateStore.prototype.load = originalLoad
  }
  assert.equal(fixture.learningStore.getAgentLearningEvent(direction.id), undefined)
  assert.equal(fixture.learningStore.listAgentLearningEvents(fixture.cold.taskId).length, before.length - 1)
})

test('a package state save failure with a cold non-completed state discards the package event and retry leaves no orphan', async (t) => {
  const fixture = await createAnalyzedFixture('package-save-not-committed')
  t.after(() => closeStore(fixture.learningStore))
  const sampled = await sampleDirections(fixture)
  const { tools, reviewed } = await startCompleteAndReview(fixture, sampled.revision)
  const learningEventsBefore = learningEventCount(fixture.learningStore)
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
    taskId: string,
    work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return originalLease.call(this, taskId, async (state, save) => work(state, async (next) => {
      if (next.phase === 'completed') throw new Error('injected-package-save-failure')
      return save(next)
    })) as Promise<T>
  }
  try {
    await assert.rejects(
      tools.packageAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: reviewed.revision }),
      /injected-package-save-failure/,
    )
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
  }

  const cold = await new FileAgentTaskStateStore({
    directory: fixture.stateDirectory,
    storageKey,
    anchor: fixture.anchor,
  }).load(fixture.analyzed.taskId)
  assert.equal(cold.phase, 'packaging')
  assert.equal(fixture.learningStore.listAgentLearningEvents(cold.taskId).length, 5)
  assert.equal(eventMap(fixture.learningStore, cold.taskId).has('package-created'), false)
  assert.equal(learningEventCount(fixture.learningStore), learningEventsBefore)

  const packaged = await tools.packageAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: cold.revision })
  const completed = await new FileAgentTaskStateStore({
    directory: fixture.stateDirectory,
    storageKey,
    anchor: fixture.anchor,
  }).load(fixture.analyzed.taskId)
  assert.equal(completed.phase, 'completed')
  assert.equal(completed.learningReceipt?.status, 'applied')
  const packageEvent = eventMap(fixture.learningStore, completed.taskId).get('package-created')
  assert.equal(packageEvent?.status, 'applied')
  assert.ok(packageEvent && 'packageHash' in packageEvent.payload.evidence)
  assert.equal(packageEvent.payload.evidence.packageHash, packaged.packageHash)
  assert.equal(fixture.learningStore.listAgentLearningEvents(completed.taskId).length, 6)
  assert.equal(learningEventCount(fixture.learningStore), learningEventsBefore + 1)
})

test('an unknown package save outcome with a cold completed state preserves the event and reentry stays idempotent', async (t) => {
  const fixture = await createAnalyzedFixture('package-save-unknown-committed')
  t.after(() => closeStore(fixture.learningStore))
  const sampled = await sampleDirections(fixture)
  const { tools, reviewed } = await startCompleteAndReview(fixture, sampled.revision)
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
    taskId: string,
    work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return originalLease.call(this, taskId, async (state, save) => work(state, async (next) => {
      await save(next)
      if (next.phase === 'completed') throw new Error('injected-package-post-save-failure')
    })) as Promise<T>
  }
  try {
    await assert.rejects(
      tools.packageAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: reviewed.revision }),
      /injected-package-post-save-failure/,
    )
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
  }

  const cold = await new FileAgentTaskStateStore({
    directory: fixture.stateDirectory,
    storageKey,
    anchor: fixture.anchor,
  }).load(fixture.analyzed.taskId)
  assert.equal(cold.phase, 'completed')
  assert.equal(cold.learningReceipt?.status, 'applied')
  const events = fixture.learningStore.listAgentLearningEvents(cold.taskId)
  assert.equal(events.length, 6)
  assert.equal(eventMap(fixture.learningStore, cold.taskId).get('package-created')?.status, 'applied')
  assert.equal(learningEventCount(fixture.learningStore), 5)

  const reentry = await tools.packageAgentAssets.execute({ taskId: cold.taskId, expectedRevision: cold.revision })
  assert.equal(reentry.phase, 'completed')
  assert.equal(reentry.packageHash, cold.packageManifest?.packageHash)
  assert.deepEqual(fixture.learningStore.listAgentLearningEvents(cold.taskId), events)
  assert.equal(learningEventCount(fixture.learningStore), 5)
})

test('recovery closes a committed-state-without-outbox crash, retries pending and failed projections, and stays idempotent', async (t) => {
  const fixture = await createAnalyzedFixture('recovery')
  t.after(() => closeStore(fixture.learningStore))
  await confirmFixtureSkus(fixture)
  const confirmed = await fixture.stateStore.load(fixture.analyzed.taskId)
  applyAgentLearningProjection(fixture.learningStore, confirmed, now, storageKey)
  const originalPrepare = fixture.learningStore.prepareAgentLearningEvent
  fixture.learningStore.prepareAgentLearningEvent = () => {
    throw new Error('injected-learning-prepare-failure')
  }
  try {
    await assert.rejects(sampleDirections(fixture, confirmed), (error) => {
      const errors = error instanceof AggregateError ? error.errors : [error]
      assert.ok(errors.some((item) => item instanceof Error && item.message.includes('injected-learning-prepare-failure')))
      return true
    })
  } finally {
    fixture.learningStore.prepareAgentLearningEvent = originalPrepare
  }

  const committed = await new FileAgentTaskStateStore({
    directory: fixture.stateDirectory,
    storageKey,
    anchor: fixture.anchor,
  }).peek(fixture.analyzed.taskId)
  assert.ok(committed)
  assert.equal(committed.phase, 'direction-selection')
  assert.deepEqual(fixture.learningStore.listAgentLearningEvents(committed.taskId).map((event) => event.eventType), ['sku-confirmed'], 'peek exposes the missing direction outbox window after the applied SKU event')
  const derived = deriveAgentLearningEvents(committed)
  assert.equal(derived.length, 3)
  const sampleEvent = derived.find((event) => event.eventType === 'direction-samples-reviewed')!
  const selectedEvent = derived.find((event) => event.eventType === 'direction-selected')!
  fixture.learningStore.prepareAgentLearningEvent(sampleEvent)
  assert.equal(fixture.learningStore.applyAgentLearningEvent(sampleEvent.id).status, 'applied')
  const pending = fixture.learningStore.prepareAgentLearningEvent(selectedEvent)
  assert.equal(pending.status, 'pending')

  const database = new DatabaseSync(fixture.learningStore.databasePath)
  try {
    database.exec(`CREATE TRIGGER fail_agent_learning_choice BEFORE INSERT ON direction_choices
      BEGIN SELECT RAISE(ABORT, 'forced recovery projection failure'); END`)
    assert.throws(() => fixture.learningStore.applyAgentLearningEvent(pending.id), /forced recovery projection failure/)
    const failed = fixture.learningStore.getAgentLearningEvent(pending.id)
    assert.equal(failed?.status, 'failed')
    assert.equal(failed?.attemptCount, 1)
    assert.equal(failed?.lastErrorCode, 'projection-failed')
    assert.equal(fixture.learningStore.getLearningSummary().directionChoices, 0)
    database.exec('DROP TRIGGER fail_agent_learning_choice')
  } finally {
    database.close()
  }

  assert.equal(recoverAgentLearningProjection(fixture.learningStore, committed, now, storageKey), 1)
  const applied = fixture.learningStore.getAgentLearningEvent(pending.id)
  assert.equal(applied?.status, 'applied')
  assert.equal(applied?.attemptCount, 2)
  assert.equal(recoverAgentLearningProjection(fixture.learningStore, committed, now, storageKey), 0)
  assert.deepEqual(fixture.learningStore.getAgentLearningContext('general/accessory').sourceEventIds, [])
  assert.equal(fixture.learningStore.getLearningSummary().directionChoices, 1)
  assert.equal(fixture.learningStore.getLearningSummary().preferences, 0)
})

test('recovery supersedes an unapplied sample event after signed direction evidence advances', async (t) => {
  const fixture = await createAnalyzedFixture('superseded-sample-recovery')
  t.after(() => closeStore(fixture.learningStore))
  await sampleDirections(fixture)
  const current = await fixture.stateStore.load(fixture.analyzed.taskId)
  const currentEvent = deriveAgentLearningEvents(current).find((event) => event.eventType === 'direction-samples-reviewed')!
  const oldSampleSetId = 'direction_samples_superseded_fixture'
  const oldEvent = {
    ...currentEvent,
    id: sha256(stableJson([current.taskId, 'direction-samples-reviewed', oldSampleSetId])),
    sourceStateHash: sha256('old-direction-sample-state'),
    payload: {
      ...currentEvent.payload,
      evidence: { ...currentEvent.payload.evidence, sampleSetId: oldSampleSetId },
    },
  }
  fixture.learningStore.prepareAgentLearningEvent(oldEvent)

  const recovered = recoverAgentLearningProjection(fixture.learningStore, current, now, storageKey)
  assert.ok(recovered >= 1, 'recovery must supersede the old pending sample event')
  const oldRecord = fixture.learningStore.getAgentLearningEvent(oldEvent.id)
  assert.equal(oldRecord?.status, 'superseded')
  assert.equal(oldRecord?.supersededBy, currentEvent.id)
  assert.equal(fixture.learningStore.getAgentLearningEvent(currentEvent.id)?.status, 'applied')
  assert.equal(fixture.learningStore.listAgentLearningEvents(current.taskId).some((event) => event.id === oldEvent.id), true, 'superseded evidence remains auditable')
})

test('learning context fails closed when a strong direction source payload was tampered with', async (t) => {
  const fixture = await createAnalyzedFixture('context-payload-tamper')
  t.after(() => closeStore(fixture.learningStore))
  await sampleDirections(fixture)
  const sampled = await fixture.stateStore.load(fixture.analyzed.taskId)
  const selected = sampled.selectedDirections['product-1']!
  const overridden = transitionAgentTask(sampled, {
    type: 'direction-overridden', productId: 'product-1', candidateId: selected.candidateId!, reason: 'explicit-user-choice',
  }, now, { storageKey })
  applyAgentLearningProjection(fixture.learningStore, overridden, now, storageKey)
  const target = fixture.learningStore.listAgentLearningEvents(fixture.analyzed.taskId)
    .find((event) => event.eventType === 'direction-selected' && event.payload.selectionMethod === 'explicit-user-override')!
  assert.deepEqual(
    fixture.learningStore.getAgentLearningContext('general/accessory', ['product-1']).sourceEventIds,
    [target.id],
  )
  const tamperedPayload = {
    ...target.payload,
    evidence: { ...target.payload.evidence, selectionHash: '0'.repeat(64) },
  }
  const database = new DatabaseSync(fixture.learningStore.databasePath)
  try {
    database.prepare('UPDATE agent_learning_outbox SET payload_json = ? WHERE event_id = ?')
      .run(JSON.stringify(tamperedPayload), target.id)
  } finally {
    database.close()
  }
  assert.throws(
    () => fixture.learningStore.getAgentLearningContext('general/accessory', ['product-1']),
    /Agent learning event payload integrity check failed/,
  )
})

test('a derived event ID with different committed payload evidence fails closed without rewriting the outbox', async (t) => {
  const fixture = await createCompletedFixture('identity-conflict')
  t.after(() => closeStore(fixture.learningStore))
  const original = fixture.learningStore.listAgentLearningEvents(fixture.cold.taskId)
  const direction = deriveAgentLearningEvents(fixture.cold).find((event) => event.eventType === 'direction-samples-reviewed')!
  const tampered = {
    ...direction,
    payload: {
      ...direction.payload,
      evidence: { ...direction.payload.evidence, selectionStatus: 'blocked' as const },
    },
  }
  assert.throws(() => fixture.learningStore.prepareAgentLearningEvent(tampered), /Agent learning event identity conflict/)
  assert.deepEqual(fixture.learningStore.listAgentLearningEvents(fixture.cold.taskId), original)
})

test('completed reads fail closed when an applied outbox payload was tampered with', async (t) => {
  const fixture = await createCompletedFixture('applied-record-tamper')
  t.after(() => closeStore(fixture.learningStore))
  const target = fixture.learningStore.listAgentLearningEvents(fixture.cold.taskId)
    .find((event) => event.eventType === 'direction-samples-reviewed')!
  const tamperedPayload = {
    ...target.payload,
    evidence: { ...target.payload.evidence, sampleSetId: 'tampered-sample-set' },
  }
  const database = new DatabaseSync(fixture.learningStore.databasePath)
  try {
    database.prepare('UPDATE agent_learning_outbox SET payload_json = ? WHERE event_id = ?')
      .run(JSON.stringify(tamperedPayload), target.id)
  } finally {
    database.close()
  }
  const guarded = new FileAgentTaskStateStore({
    directory: fixture.stateDirectory,
    storageKey,
    anchor: fixture.anchor,
    learningStore: fixture.learningStore,
  })
  await assert.rejects(() => guarded.peek(fixture.cold.taskId), /Agent learning event payload integrity check failed/)
})

test('legacy signed v8 completed states migrate to legacy-unverified and never fabricate learning events', async (t) => {
  const fixture = await createCompletedFixture('legacy-v8', true)
  t.after(() => closeStore(fixture.learningStore))
  const migrationNow = '2026-12-04T00:00:00.000Z'
  const originalManifest = fixture.cold.packageManifest!
  const legacyManifest: Record<string, unknown> = { ...originalManifest, schemaVersion: 8, packageHash: '0'.repeat(64) }
  delete legacyManifest.packageFormat
  delete legacyManifest.artifacts
  delete legacyManifest.contentsHash
  const legacyUnsigned: Record<string, unknown> = {
    ...fixture.cold,
    schemaVersion: 8,
    packageManifest: legacyManifest,
  }
  delete legacyUnsigned.packageFormat
  delete legacyUnsigned.artifacts
  delete legacyUnsigned.contentsHash
  delete legacyUnsigned.learningReceipt
  delete legacyUnsigned.stateSignature
  const receiptFor = (stateSignature: string) => ({
    status: 'legacy-unverified' as const,
    eventIds: [],
    projectionVersion: 1,
    receiptHash: sha256(stableJson({ taskId: fixture.cold.taskId, schemaVersion: 8, stateSignature })),
    appliedAt: migrationNow,
  })
  const preliminarySignature = signCanonicalPayload(legacyUnsigned, storageKey)
  const packageState = {
    ...legacyUnsigned,
    schemaVersion: 9,
    stateSignature: preliminarySignature,
    learningReceipt: receiptFor(preliminarySignature),
  } as unknown as typeof fixture.cold
  const packageBinding = { revision: originalManifest.baseRevision, stateHash: originalManifest.baseStateHash }
  const legacyPackagePath = join(fixture.root, 'legacy-package')
  mkdirSync(legacyPackagePath, { recursive: true })
  for (const entry of await buildAgentPackageEntries(packageState, originalManifest.createdAt, packageBinding)) {
    const entryPath = join(legacyPackagePath, entry.name)
    mkdirSync(dirname(entryPath), { recursive: true })
    writeFileSync(entryPath, entry.data)
  }
  const verifiedPackage = await verifyAgentPackagePath(packageState, legacyPackagePath, originalManifest.createdAt, packageBinding)
  legacyUnsigned.packagePath = legacyPackagePath
  legacyUnsigned.packageManifest = { ...legacyManifest, packagePath: legacyPackagePath, schemaVersion: 8, packageHash: verifiedPackage.hash }
  const legacy = { ...legacyUnsigned, stateSignature: signCanonicalPayload(legacyUnsigned, storageKey) }
  const baseStateHash = sha256(stableJson(legacy))
  const migrated = await migrateAgentTaskStateFromV8(legacy, { storageKey, baseStateHash, now: migrationNow })

  assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(migrated.phase, 'completed')
  assert.equal(migrated.revision, fixture.cold.revision)
  assert.equal(migrated.transitions.at(-1)?.event, 'package-created')
  assert.ok(migrated.learningReceipt)
  assert.equal(migrated.learningReceipt.status, 'legacy-unverified')
  assert.deepEqual(migrated.learningReceipt.eventIds, [])
  assert.equal(migrated.learningReceipt.receiptHash, sha256(stableJson({
    taskId: fixture.cold.taskId,
    schemaVersion: 8,
    stateSignature: legacy.stateSignature,
  })))
  assert.equal(migrated.learningReceipt.appliedAt, migrationNow)
  assert.equal(migrated.packageManifest?.packageHash, verifiedPackage.hash)

  const freshLearningStore = openLearningStore({ dataDir: join(fixture.root, 'legacy-learning') })
  t.after(() => closeStore(freshLearningStore))
  assert.equal(recoverAgentLearningProjection(freshLearningStore, migrated, now, storageKey), 0)
  assert.deepEqual(freshLearningStore.listAgentLearningEvents(migrated.taskId), [])
  assert.deepEqual(freshLearningStore.getAgentLearningContext('general/accessory'), { reasons: [], sourceEventIds: [], scope: 'none' })
})
