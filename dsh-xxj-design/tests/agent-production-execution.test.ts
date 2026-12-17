import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import {
  AGENT_TASK_SCHEMA_VERSION,
  createAgentTaskState,
  legacyAgentTaskIdFromSourceIdentity,
  migrateAgentTaskStateFromV11,
  restoreAgentTaskState,
  runAgentProduction,
  transitionAgentTask,
  verifyAgentProductionExecution,
  verifySourceImages,
  type AgentAssetReference,
  type AgentProductionContext,
  type AgentProductionExecution,
  type AgentSourceImage,
  type AgentTaskState,
  type ProductGroup,
} from '../src/agent/interaction.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { signCanonicalPayload } from '../src/agent/stateSigning.ts'
import { createAgentDirectionSampleTools } from '../src/tools/agentDirectionSamples.ts'
import { loadComfyWorkflow } from '../src/providers/comfyWorkflow.ts'
import { getCategoryProfile } from '../src/category/profile.ts'
import { resolvePlatformProfile } from '../src/strategy/platformProfile.ts'
import type { AgentDeliveryContract } from '../src/agent/delivery.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import type { GenerationRequest, GenerationResult, ImageProvider } from '../src/core/types.ts'
import { completeAnalysisForTest, evaluateReadinessForTest, passedAssetReportsForTest, planPublishReadyDeliveryForTest, saveAnalysisForTest } from './agentSkuFixture.ts'
import { buildCompleteAgentPackageEntries } from '../src/agent/packageArchive.ts'
import { createAgentPackageDirectory } from '../src/agent/packageDirectory.ts'
import { applyAgentLearningProjection, deriveAgentPackageLearningEvent } from '../src/agent/learningProjection.ts'
import { createAgentProductionTools } from '../src/tools/agentProduction.ts'
import * as fsPromises from 'node:fs/promises'
import { openLearningStore } from '../src/learning/store.ts'

const now = '2026-12-03T00:00:00.000Z'
const storageKey = 'agent-production-execution-storage-key-at-least-32-chars'
const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-agent-production-execution-'))
const workflowPath = fileURLToPath(new URL('../workflows/comfyui/product-fidelity-v1.json', import.meta.url))
const workflow = await loadComfyWorkflow(workflowPath)
const workflowHash = sha256(stableJson(workflow))
const productionStateContexts = new Map<string, { anchor: MemoryAgentTaskStateAnchor; stateDirectory: string; store: FileAgentTaskStateStore }>()
after(() => rmSync(fixtureDir, { recursive: true, force: true }))

async function productPng(width: number, height: number, background: string): Promise<Buffer> {
  const productWidth = Math.round(width * 0.5)
  const productHeight = Math.round(height * 0.58)
  const product = await sharp({ create: { width: productWidth, height: productHeight, channels: 3, background: '#202124' } }).png().toBuffer()
  return sharp({ create: { width, height, channels: 3, background } })
    .composite([{ input: product, left: Math.floor((width - productWidth) / 2), top: Math.floor((height - productHeight) / 2) }])
    .removeAlpha().png().toBuffer()
}

function sampleProvider(): ImageProvider {
  let sequence = 0
  return {
    id: 'comfyui',
    capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
    healthcheck: async () => ({ ok: true }),
    generate: async (request: GenerationRequest): Promise<GenerationResult> => {
      sequence += 1
      const outputPath = join(fixtureDir, 'sample-' + sequence + '.png')
      const background = sequence === 1 ? '#ffffff' : sequence === 2 ? '#f7f7f7' : '#f4f5f7'
      const bytes = await productPng(48, 48, background)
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
          executionId: 'production-execution-sample-' + sequence,
          requestHash: sha256(stableJson(request)),
          workflowHash,
          endpointOrigin: 'http://127.0.0.1:8188',
        },
      }
    },
  }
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

async function productionState(prefix: string, legacyIdentity = false, withPlatform = false) {
  const sourcePath = join(fixtureDir, prefix + '-source.png')
  const sourceBytes = await productPng(32, 32, '#ffffff')
  writeFileSync(sourcePath, sourceBytes)
  const source: AgentSourceImage = { id: prefix + '-source', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
  const group: ProductGroup = { id: prefix + '-group', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = legacyIdentity
    ? await createLegacyInitialState(source)
    : await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  const analyzed = completeAnalysisForTest(grouped, {
    type: 'analysis-completed',
    categoryProfile: getCategoryProfile('accessory'),
    productAnalyses: [{
      productId: 'product-1',
      sourceImages: [source],
      facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + source.id], requiresUserConfirmation: false }],
      observedVisuals: ['一对发夹'],
      uncertainties: [],
      forbiddenClaims: [],
      skuMetadata: [],
    }],
  }, now, { storageKey })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, prefix + '-state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, analyzed)
  const sampleTools = createAgentDirectionSampleTools({
    stateDirectory,
    storageKey,
    anchor,
    provider: sampleProvider(),
    providerOutputRoot: fixtureDir,
    workflowPath,
    outputDirectory: join(fixtureDir, prefix + '-samples'),
    now: () => now,
  })
  const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'product-1' })
  const sampledState = await store.load(sampled.taskId)
  const planned = planPublishReadyDeliveryForTest(sampledState, now, {
    storageKey,
    ...(withPlatform ? { platform: resolvePlatformProfile({ platform: 'taobao' }) } : {}),
  })
  await store.save(planned)
  const started = transitionAgentTask(planned, { type: 'production-started' }, now, { storageKey })
  await store.save(started)
  productionStateContexts.set(started.taskId, { anchor, stateDirectory, store })
  return started
}

async function stageProductionAsset(context: AgentProductionContext): Promise<{ assets: AgentAssetReference[]; execution: AgentProductionExecution }> {
  const assets: AgentAssetReference[] = []
  for (const product of context.delivery?.products ?? []) {
    for (const item of product.imagePlan.items) {
      const outputPath = join(fixtureDir, context.taskId + '-attempt-' + context.productionAttempt + '-' + item.id + '.png')
      const bytes = await sharp({ create: { width: item.width, height: item.height, channels: 3, background: '#cccccc' } }).png().toBuffer()
      writeFileSync(outputPath, bytes)
      assets.push({ assetId: item.id, productId: product.productId, role: item.role, path: outputPath, hash: sha256(bytes), width: item.width, height: item.height })
    }
  }
  const plannedById = new Map((context.delivery?.products ?? []).flatMap((product) => product.imagePlan.items).map((item) => [item.id, item]))
  const execution: AgentProductionExecution = {
    mode: 'local',
    primaryProvider: 'comfyui',
    routes: assets.map((asset) => {
      const planned = plannedById.get(asset.assetId)
      const providerId: 'comfyui' | 'sharp' = planned?.processingRoute === 'white-background-composite' ? 'sharp' : 'comfyui'
      const attempts: Array<'comfyui' | 'sharp'> = [providerId]
      return {
        assetId: asset.assetId,
        assetHash: asset.hash,
        providerId,
        attempts,
        fallbackUsed: false,
        cloudCalls: 0,
        ...(planned?.processingRoute
          ? {
              processingRoute: planned.processingRoute,
              ...(planned.workflowId ? { workflowId: planned.workflowId } : {}),
            }
          : {}),
      }
    }),
  }
  return { assets, execution }
}

test('review requires exact per-asset reports with an aggregate status that matches before allowing retry', async (t) => {
  const production = await productionState('review-contract')
  const { stateDirectory, store } = productionStateContexts.get(production.taskId)!
  const completedRun = await runAgentProduction(production, async (context) => stageProductionAsset(context))
  const completed = transitionAgentTask(production, { type: 'production-completed', productionRun: completedRun }, now, { storageKey })
  await store.save(completed)
  assert.ok(completed.assets.length > 1, 'review contract fixture must cover multiple assets')

  const completeReports = passedAssetReportsForTest(completed, now)
  const invalidDecisions = [
    { status: 'passed' as const, assetReports: completeReports.slice(1) },
    { status: 'passed' as const, assetReports: [...completeReports, completeReports[0]!] },
    { status: 'passed' as const, assetReports: [...completeReports.slice(1), { ...completeReports[0]!, assetId: 'unknown-asset' }] },
    { status: 'passed' as const, assetReports: completeReports.map((report, index) => index === 0 ? { ...report, status: 'failed' as const } : report) },
  ]
  for (const decision of invalidDecisions) {
    assert.throws(
      () => transitionAgentTask(completed, { type: 'review-completed', ...decision }, now, { storageKey }),
      /Review reports must cover every produced asset exactly once|Aggregate review status must match all asset reports/,
    )
  }
  const reviewed = transitionAgentTask(completed, { type: 'review-completed', status: 'passed', assetReports: completeReports }, now, { storageKey })
  assert.equal(reviewed.phase, 'packaging', 'valid review must still succeed after each rejected attempt')
  assert.equal(reviewed.review.assetReports?.length, completed.assets.length)
})

test('production publication lease serializes concurrent task progression and preserves published files', async (t) => {
  const production = await productionState('publish-lease')
  const context = productionStateContexts.get(production.taskId)!
  const { anchor, stateDirectory, store } = context
  let enteredPublish!: () => void
  const publishEntered = new Promise<void>((resolve) => { enteredPublish = resolve })
  let releasePublish!: () => void
  const publishGate = new Promise<void>((resolve) => { releasePublish = resolve })
  let rollbackCalls = 0
  const finalDirectory = join(fixtureDir, 'publish-lease-final')
  const polish = {
    polishRounds: 2,
    polishFindings: [{ round: 2, assetId: production.delivery!.products[0]!.imagePlan.items[0]!.id, issue: '背景干扰', instruction: 'clean the background' }],
    polishAccepted: false,
  }
  const tools = createAgentProductionTools({
    stateDirectory, storageKey, anchor, requireDelivery: false,
    producer: async (context) => ({ ...await stageProductionAsset(context), polish }),
    publishAssets: async (assets, context) => {
      assert.equal(context?.state.phase, 'production')
      mkdirSync(finalDirectory, { recursive: true })
      const publishedAssets = await Promise.all(assets.map(async (asset) => {
        const path = join(finalDirectory, asset.assetId + '.png')
        await fsPromises.copyFile(asset.path, path)
        return { ...asset, path }
      }))
      enteredPublish()
      await publishGate
      return {
        assets: publishedAssets,
        rollback: async (context) => {
          rollbackCalls += 1
          assert.equal(context?.state.phase, 'failed')
          await fsPromises.rm(finalDirectory, { recursive: true, force: true })
        },
      }
    },
    reviewer: async () => ({ status: 'passed', assetReports: passedAssetReportsForTest(production, now) }),
    packageDirectory: join(fixtureDir, 'publish-lease-packages'), now: () => now,
  })
  const completion = tools.completeAgentProduction.execute({ taskId: production.taskId, expectedRevision: production.revision })
  await publishEntered
  let concurrentSawPhase: string | undefined
  const concurrentAdvance = store.withTaskLease(production.taskId, async (latest, saveLeased) => {
    concurrentSawPhase = latest.phase
    assert.deepEqual(latest.polish, polish)
    assert.deepEqual(latest.productionRun?.polish, polish)
    assert.throws(() => transitionAgentTask(latest, {
      type: 'review-completed', status: 'passed', assetReports: passedAssetReportsForTest(latest, now),
    }, now, { storageKey }), /visual polish findings remain/)
    const failed = transitionAgentTask(latest, { type: 'failed', code: 'concurrent-publish-test', message: 'serialized after publication' }, now, { storageKey })
    await saveLeased(failed)
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(concurrentSawPhase, undefined, 'task lease must remain held while assets are being published')
  releasePublish()
  const completed = await completion
  await concurrentAdvance
  assert.equal(completed.phase, 'review')
  assert.equal(concurrentSawPhase, 'review', 'concurrent transition must load the state committed after publication')
  assert.equal((await store.load(production.taskId)).phase, 'failed')
  assert.equal(rollbackCalls, 0, 'a serialized later transition must not roll back committed publication')
  assert.equal(existsSync(finalDirectory), true)
  assert.ok(readdirSync(finalDirectory).length > 0)
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }))
})

 test('mixed fallback evidence must include the failed cloud call', () => {
  const asset: AgentAssetReference = { assetId: 'asset-1', productId: 'product-1', role: 'main-square', path: '/tmp/asset-1.png', hash: 'a'.repeat(64), width: 1024, height: 1024 }
  const route: AgentProductionExecution = {
    mode: 'mixed',
    primaryProvider: 'openai-compat',
    routes: [{ assetId: asset.assetId, assetHash: asset.hash, providerId: 'comfyui', attempts: ['openai-compat', 'comfyui'], fallbackUsed: true, cloudCalls: 0 }],
  }
  assert.throws(() => verifyAgentProductionExecution(route, [asset]), /cloud call evidence does not match actual cloud generation attempts/)
  assert.equal(verifyAgentProductionExecution({ ...route, routes: [{ ...route.routes[0]!, cloudCalls: 1 }] }, [asset]).routes[0]!.cloudCalls, 1)
  assert.throws(() => verifyAgentProductionExecution({
    mode: 'local', primaryProvider: 'comfyui',
    routes: [
      { assetId: asset.assetId, assetHash: asset.hash, providerId: 'comfyui', attempts: ['comfyui'], fallbackUsed: false, cloudCalls: 0 },
      { assetId: asset.assetId, assetHash: asset.hash, providerId: 'comfyui', attempts: ['comfyui'], fallbackUsed: false, cloudCalls: 0 },
    ],
  }, [asset]), /cover every asset exactly once/)
  assert.throws(() => verifyAgentProductionExecution({
    mode: 'local', primaryProvider: 'comfyui',
    routes: [{ assetId: 'unknown-asset', assetHash: asset.hash, providerId: 'comfyui', attempts: ['comfyui'], fallbackUsed: false, cloudCalls: 0 }],
  }, [asset]), /cover every asset exactly once/)
})

test('runAgentProduction keeps attempt 1 in context and execution', async () => {
  const state = await productionState('attempt-1')
  const run = await runAgentProduction(state, async (context) => {
    assert.equal(context.productionAttempt, 1)
    return stageProductionAsset(context)
  })
  assert.equal(run.execution?.mode, 'local')
  assert.equal(run.execution?.routes.length, run.assets.length)
  assert.equal(run.execution?.routes[0]?.assetId, run.assets[0]?.assetId)
  assert.equal(run.execution?.routes[0]?.assetHash, run.assets[0]?.hash)
})

test('restarted production uses attempt 2 in context and execution', async () => {
  let state = await productionState('attempt-2')
  const firstRun = await runAgentProduction(state, async (context) => stageProductionAsset(context))
  state = transitionAgentTask(state, { type: 'production-completed', productionRun: firstRun }, now, { storageKey })
  state = transitionAgentTask(state, { type: 'review-completed', status: 'failed', reason: 'revise', assetReports: passedAssetReportsForTest(state, now).map((report) => ({ ...report, status: 'failed' as const, issues: [{ severity: 'error' as const, code: 'injected-review-failure', message: 'revise production' }] })) }, now, { storageKey })
  state = transitionAgentTask(state, { type: 'production-restarted' }, now, { storageKey })
  const secondRun = await runAgentProduction(state, async (context) => {
    assert.equal(context.productionAttempt, 2)
    return stageProductionAsset(context)
  })
  assert.equal(secondRun.execution?.routes.length, secondRun.assets.length)
  assert.equal(state.productionAttempt, 2)
})

test('v11 migration preserves an existing production run as attempt one', async () => {
  const state = await productionState('migrate-v11', true)
  const run = await runAgentProduction(state, async (context) => stageProductionAsset(context))
  const reviewed = transitionAgentTask(state, { type: 'production-completed', productionRun: run }, now, { storageKey })
  const { productionAttempt: _productionAttempt, attempts: _attempts, stateSignature: _stateSignature, ...rest } = reviewed
  const legacyRun = { ...reviewed.productionRun! }
  delete (legacyRun as { attempt?: number }).attempt
  const legacy = { ...rest, productionRun: legacyRun, schemaVersion: 11 }
  const signed = { ...legacy, stateSignature: signCanonicalPayload(legacy, storageKey) }

  const migrated = await migrateAgentTaskStateFromV11(signed, {
    storageKey,
    baseStateHash: sha256(stableJson(signed)),
    now,
  })

  assert.equal(migrated.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(migrated.phase, 'review')
  assert.equal(migrated.productionAttempt, 1)
  assert.deepEqual(migrated.attempts, [])
  assert.equal(migrated.productionRun?.attempt, 1)
  assert.deepEqual(migrated.productionRun?.assets, reviewed.productionRun?.assets)
})

test('complete-v1 manifest contract and same-revision cold restore use package bytes only', async () => {
  let state = await productionState('complete-cold')
  const run = await runAgentProduction(state, async (context) => stageProductionAsset(context))
  state = transitionAgentTask(state, { type: 'production-completed', productionRun: run }, now, { storageKey })
  state = transitionAgentTask(state, { type: 'review-completed', status: 'passed', assetReports: passedAssetReportsForTest(state, now) }, now, { storageKey })
  state = evaluateReadinessForTest(state, now, { storageKey })
  const binding = { revision: state.revision, stateHash: sha256(JSON.stringify(state, null, 2) + '\n') }
  const entries = await buildCompleteAgentPackageEntries(state, now, binding)
  const manifest = await createAgentPackageDirectory(state, join(fixtureDir, 'complete-cold-package'), now, { entries })
  assert.equal(manifest.schemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(manifest.packageFormat, 'complete-v1')
  assert.equal(manifest.contentsHash, manifest.artifacts?.contentsHash)
  assert.equal(manifest.packageHash, manifest.artifacts?.directory.treeHash)
  const learningStore = openLearningStore({ dataDir: join(fixtureDir, 'complete-cold-learning') })
  let completed: ReturnType<typeof transitionAgentTask>
  try {
    const learningReceipt = applyAgentLearningProjection(
      learningStore,
      state,
      now,
      storageKey,
      [deriveAgentPackageLearningEvent(state, manifest.packageHash)],
    )
    completed = transitionAgentTask(state, {
      type: 'package-created',
      manifest,
      learningReceipt,
    }, now, { storageKey })
  } finally {
    learningStore.close()
  }

  for (const image of completed.sourceImages) rmSync(image.path, { force: true })
  for (const reviews of Object.values(completed.directionReviews)) {
    for (const review of reviews) rmSync(review.imagePath, { force: true })
  }
  for (const asset of completed.assets) rmSync(asset.path, { force: true })
  for (const attempt of completed.attempts) {
    for (const asset of attempt.assets) rmSync(asset.path, { force: true })
  }
  const first = await restoreAgentTaskState(completed, { storageKey, minimumRevision: completed.revision })
  const retried = await restoreAgentTaskState(first, { storageKey, minimumRevision: completed.revision })
  assert.equal(retried.packageManifest?.packageHash, manifest.packageHash)

  writeFileSync(join(manifest.packagePath, 'copy.json'), readFileSync(join(manifest.packagePath, 'copy.json'), 'utf8') + ' ')
  await assert.rejects(() => restoreAgentTaskState(retried, { storageKey, minimumRevision: completed.revision }))
})

test('white-background assets are produced by Sharp and other roles by ComfyUI', () => {
  const generated: AgentAssetReference = { assetId: 'asset-main', productId: 'product-1', role: 'main-square', path: '/tmp/main.png', hash: 'a'.repeat(64), width: 1440, height: 1440 }
  const white: AgentAssetReference = { assetId: 'asset-white', productId: 'product-1', role: 'white-background', path: '/tmp/white.png', hash: 'b'.repeat(64), width: 800, height: 800 }
  const execution: AgentProductionExecution = {
    mode: 'local',
    primaryProvider: 'comfyui',
    routes: [
      { assetId: generated.assetId, assetHash: generated.hash, providerId: 'comfyui', attempts: ['comfyui'], fallbackUsed: false, cloudCalls: 0 },
      { assetId: white.assetId, assetHash: white.hash, providerId: 'sharp', attempts: ['sharp'], fallbackUsed: false, cloudCalls: 0, model: 'sharp-8' },
    ],
  }
  assert.equal(verifyAgentProductionExecution(execution, [generated, white]).routes.length, 2)

  // Sharp may not claim a generated role.
  assert.throws(() => verifyAgentProductionExecution({
    ...execution,
    routes: [{ ...execution.routes[0]!, providerId: 'sharp', attempts: ['sharp'] }, execution.routes[1]!],
  }, [generated, white]), /Only white-background assets may be produced by Sharp/)

  // A Sharp route may not claim an attempt or a cloud call.
  assert.throws(() => verifyAgentProductionExecution({
    ...execution,
    routes: [execution.routes[0]!, { ...execution.routes[1]!, cloudCalls: 1 }],
  }, [generated, white]), /single zero-cloud attempt/)

  // Local production still requires at least one real generation attempt.
  assert.throws(() => verifyAgentProductionExecution({
    mode: 'local',
    primaryProvider: 'comfyui',
    routes: [execution.routes[1]!],
  }, [white]), /at least one ComfyUI generation attempt/)
})

test('production execution evidence binds explicit delivery routes and exempts only legacy delivery', () => {
  const asset: AgentAssetReference = { assetId: 'asset-main', productId: 'product-1', role: 'main-square', path: '/tmp/main.png', hash: 'a'.repeat(64), width: 1024, height: 1024 }
  const planned = { id: asset.assetId, kind: 'main', role: 'main-square', processingRoute: 'direct-reference-image', workflowId: 'qwen-image-2.1-direct-v1' }
  const delivery = {
    contractVersion: 1,
    createdAt: now,
    products: [{ productId: 'product-1', imagePlan: { mainCount: 1, detailCount: 0, items: [planned] } }],
  } as unknown as AgentDeliveryContract
  const baseRoute = { assetId: asset.assetId, assetHash: asset.hash, providerId: 'comfyui' as const, attempts: ['comfyui' as const], fallbackUsed: false, cloudCalls: 0 }
  const execution: AgentProductionExecution = { mode: 'local', primaryProvider: 'comfyui', routes: [baseRoute] }

  assert.throws(() => verifyAgentProductionExecution(execution, [asset], delivery), /must declare processingRoute/)
  assert.throws(() => verifyAgentProductionExecution({
    ...execution,
    routes: [{ ...baseRoute, processingRoute: 'source-preserving-img2img', workflowId: 'product-fidelity-v1' }],
  }, [asset], delivery), /does not match the planned route/)
  const matched: AgentProductionExecution = {
    ...execution,
    routes: [{ ...baseRoute, processingRoute: 'direct-reference-image', workflowId: 'qwen-image-2.1-direct-v1' }],
  }
  assert.doesNotThrow(() => verifyAgentProductionExecution(matched, [asset], delivery))
  assert.throws(() => verifyAgentProductionExecution({
    ...matched,
    routes: [{ ...matched.routes[0]!, workflowId: undefined }],
  }, [asset], delivery), /Direct-reference production evidence/)

  const legacyDelivery = {
    contractVersion: 1,
    createdAt: now,
    products: [{ productId: 'product-1', imagePlan: { mainCount: 1, detailCount: 0, items: [{ id: asset.assetId, role: 'main-square' }] } }],
  } as unknown as AgentDeliveryContract
  assert.doesNotThrow(() => verifyAgentProductionExecution(execution, [asset], legacyDelivery))
})

test('runAgentProduction rejects explicit delivery evidence missing route fields and accepts matching evidence', async () => {
  const state = await productionState('explicit-route-binding', false, true)
  await assert.rejects(runAgentProduction(state, async (context) => {
    const staged = await stageProductionAsset(context)
    return {
      assets: staged.assets,
      execution: {
        ...staged.execution,
        routes: staged.execution.routes.map((route) => {
          const { processingRoute: _processingRoute, workflowId: _workflowId, ...legacyRoute } = route
          return legacyRoute
        }),
      },
    }
  }), /must declare processingRoute/)
  const run = await runAgentProduction(state, async (context) => stageProductionAsset(context))
  assert.equal(run.execution?.routes.length, run.assets.length)
  assert.ok(run.execution?.routes.some((route) => route.processingRoute === 'direct-reference-image' && route.workflowId === 'qwen-image-2.1-direct-v1'))
  assert.ok(run.execution?.routes.some((route) => route.processingRoute === 'white-background-composite' && route.providerId === 'sharp'))
})
