import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import {
  AGENT_TASK_SCHEMA_VERSION,
  createAgentTaskState,
  migrateAgentTaskStateFromV11,
  restoreAgentTaskState,
  runAgentProduction,
  transitionAgentTask,
  verifyAgentProductionExecution,
  type AgentAssetReference,
  type AgentProductionContext,
  type AgentProductionExecution,
  type AgentSourceImage,
  type ProductGroup,
} from '../src/agent/interaction.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { signCanonicalPayload } from '../src/agent/stateSigning.ts'
import { createAgentDirectionSampleTools } from '../src/tools/agentDirectionSamples.ts'
import { loadComfyWorkflow } from '../src/providers/comfyWorkflow.ts'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import type { GenerationRequest, GenerationResult, ImageProvider } from '../src/core/types.ts'
import { completeAnalysisForTest, evaluateReadinessForTest, passedAssetReportsForTest, planPublishReadyDeliveryForTest, saveAnalysisForTest } from './agentSkuFixture.ts'
import { buildCompleteAgentPackageEntries } from '../src/agent/packageArchive.ts'
import { createAgentPackageDirectory } from '../src/agent/packageDirectory.ts'
import { applyAgentLearningProjection, deriveAgentPackageLearningEvent } from '../src/agent/learningProjection.ts'
import { openLearningStore } from '../src/learning/store.ts'

const now = '2026-12-03T00:00:00.000Z'
const storageKey = 'agent-production-execution-storage-key-at-least-32-chars'
const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-agent-production-execution-'))
const workflowPath = fileURLToPath(new URL('../workflows/comfyui/product-fidelity-v1.json', import.meta.url))
const workflow = await loadComfyWorkflow(workflowPath)
const workflowHash = sha256(stableJson(workflow))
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

async function productionState(prefix: string) {
  const sourcePath = join(fixtureDir, prefix + '-source.png')
  const sourceBytes = await productPng(32, 32, '#ffffff')
  writeFileSync(sourcePath, sourceBytes)
  const source: AgentSourceImage = { id: prefix + '-source', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
  const group: ProductGroup = { id: prefix + '-group', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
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
  const planned = planPublishReadyDeliveryForTest(sampledState, now, { storageKey })
  return transitionAgentTask(planned, { type: 'production-started' }, now, { storageKey })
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
  const execution: AgentProductionExecution = {
    mode: 'local',
    primaryProvider: 'comfyui',
    routes: assets.map((asset) => ({ assetId: asset.assetId, assetHash: asset.hash, providerId: 'comfyui', attempts: ['comfyui'], fallbackUsed: false, cloudCalls: 0 })),
  }
  return { assets, execution }
}

test('mixed fallback evidence must include the failed cloud call', () => {
  const asset: AgentAssetReference = { assetId: 'asset-1', productId: 'product-1', role: 'main-square', path: '/tmp/asset-1.png', hash: 'a'.repeat(64), width: 1024, height: 1024 }
  const route: AgentProductionExecution = {
    mode: 'mixed',
    primaryProvider: 'openai-compat',
    routes: [{ assetId: asset.assetId, assetHash: asset.hash, providerId: 'comfyui', attempts: ['openai-compat', 'comfyui'], fallbackUsed: true, cloudCalls: 0 }],
  }
  assert.throws(() => verifyAgentProductionExecution(route, [asset]), /requires a cloud call/)
  assert.equal(verifyAgentProductionExecution({ ...route, routes: [{ ...route.routes[0]!, cloudCalls: 1 }] }, [asset]).routes[0]!.cloudCalls, 1)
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
  state = transitionAgentTask(state, { type: 'review-completed', status: 'failed', reason: 'revise' }, now, { storageKey })
  state = transitionAgentTask(state, { type: 'production-restarted' }, now, { storageKey })
  const secondRun = await runAgentProduction(state, async (context) => {
    assert.equal(context.productionAttempt, 2)
    return stageProductionAsset(context)
  })
  assert.equal(secondRun.execution?.routes.length, secondRun.assets.length)
  assert.equal(state.productionAttempt, 2)
})

test('v11 migration preserves an existing production run as attempt one', async () => {
  const state = await productionState('migrate-v11')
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
