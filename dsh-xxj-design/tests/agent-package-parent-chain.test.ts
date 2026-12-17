import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import type { GenerationRequest, GenerationResult, ImageProvider } from '../src/core/types.ts'
import { buildAgentPackageManifest, createAgentTaskState, transitionAgentTask, verifyDirectionSampleReviews, type AgentSourceImage, type AgentTaskState, type ProductGroup } from '../src/agent/interaction.ts'
import { applyAgentLearningProjection, deriveAgentPackageLearningEvent } from '../src/agent/learningProjection.ts'
import {
  createAgentDirectoryCleanupToken,
  createAgentPackageDirectory,
  safelyRemoveAgentDirectory,
} from '../src/agent/packageDirectory.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { produceVerifiedAgentDirectionSampleSet } from '../src/agent/directionSamples.ts'
import { scoreAgentDirectionSample } from '../src/agent/directionSampleScorer.ts'
import { createAgentProductionTools } from '../src/tools/agentProduction.ts'
import { createAgentDirectionSampleTools } from '../src/tools/agentDirectionSamples.ts'
import { loadComfyWorkflow } from '../src/providers/comfyWorkflow.ts'
import { openLearningStore, type LearningStore } from '../src/learning/store.ts'
import { completeAnalysisForTest, localProductionOutputForTest, passedAssetReportsForTest, planPublishReadyDeliveryForTest, saveAnalysisForTest, saveReadinessForTest } from './agentSkuFixture.ts'

const now = '2026-12-05T00:00:00.000Z'
const storageKey = 'agent-package-parent-chain-test-storage-key'
const workflowPath = fileURLToPath(new URL('../workflows/comfyui/product-fidelity-v1.json', import.meta.url))

async function productPng(width: number, height: number, background: string): Promise<Buffer> {
  const productWidth = Math.round(width * 0.5)
  const productHeight = Math.round(height * 0.58)
  const product = await sharp({ create: { width: productWidth, height: productHeight, channels: 3, background: '#202124' } }).png().toBuffer()
  return sharp({ create: { width, height, channels: 3, background } }).composite([{ input: product, left: Math.floor((width - productWidth) / 2), top: Math.floor((height - productHeight) / 2) }]).removeAlpha().png().toBuffer()
}

async function createSamplingFixture(root: string, commitSamples = true) {
  const sourceBytes = await productPng(32, 32, '#ffffff')
  const sourcePath = join(root, 'source.png')
  writeFileSync(sourcePath, sourceBytes)
  const source: AgentSourceImage = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
  const group: ProductGroup = { id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  const analyzed = completeAnalysisForTest(grouped, {
    type: 'analysis-completed',
    categoryProfile: getCategoryProfile('accessory'),
    productAnalyses: [{
      productId: 'product-1',
      sourceImages: [source],
      facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }],
      observedVisuals: ['一对发夹'], uncertainties: [], forbiddenClaims: [], skuMetadata: [],
    }],
  }, now, { storageKey })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(root, 'state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, analyzed)
  const workflow = await loadComfyWorkflow(workflowPath)
  const workflowHash = sha256(stableJson(workflow))
  let sequence = 0
  const provider: ImageProvider = {
    id: 'comfyui',
    capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
    healthcheck: async () => ({ ok: true }),
    generate: async (request: GenerationRequest): Promise<GenerationResult> => {
      sequence += 1
      const outputPath = join(root, 'samples', 'sample-' + sequence + '.png')
      mkdirSync(dirname(outputPath), { recursive: true })
      const bytes = await productPng(48, 48, sequence === 1 ? '#ffffff' : sequence === 2 ? '#f7f7f7' : '#f4f5f7')
      writeFileSync(outputPath, bytes)
      return {
        assetId: request.assetSpec.id, providerId: 'comfyui', workflowId: workflow.meta.id, seed: request.seed,
        outputPaths: [outputPath], editableLayers: [], usage: { attempts: 1, successes: 1, cloudCalls: 0 }, warnings: [],
        provenance: { inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))), promptVersion: workflow.meta.id, createdAt: now, executionId: 'parent-chain-sample-' + sequence, requestHash: sha256(stableJson(request)), workflowHash, endpointOrigin: 'http://127.0.0.1:8188' },
      }
    },
  }
  let sampled = analyzed
  if (commitSamples) {
    const produced = await produceVerifiedAgentDirectionSampleSet(analyzed, 'product-1', provider, {
      outputDirectory: join(root, 'samples'),
      providerOutputRoot: root,
      workflowPath,
      reviewer: (input) => scoreAgentDirectionSample(input),
      now: () => now,
    })
    sampled = transitionAgentTask(analyzed, {
      type: 'direction-samples-reviewed',
      productId: 'product-1',
      candidates: produced.candidates,
      reviews: produced.reviews,
      evidence: produced.evidence,
    }, now, { storageKey })
    await store.save(sampled)
    assert.equal(sampled.phase, 'direction-selection')
  }
  return { state: sampled, store, anchor, stateDirectory, provider, analyzed }
}

async function createPackagingFixture(root: string, learningStore?: LearningStore) {
  const fixture = await createSamplingFixture(root)
  const productionTools = createAgentProductionTools({
    stateDirectory: fixture.stateDirectory,
    storageKey,
    anchor: fixture.anchor,
    learningStore,
    requireDelivery: true,
    producer: async (context) => {
      const assets = await Promise.all(context.delivery!.products[0]!.imagePlan.items.map(async (item) => {
        const outputPath = join(root, 'production', context.taskId + '-' + item.id + '.png')
        const bytes = await sharp({ create: { width: item.width, height: item.height, channels: 3, background: '#b8c4d8' } }).png().toBuffer()
        mkdirSync(dirname(outputPath), { recursive: true })
        writeFileSync(outputPath, bytes)
        return { assetId: item.id, productId: 'product-1', role: item.role, path: outputPath, hash: sha256(bytes), width: item.width, height: item.height }
      }))
      return localProductionOutputForTest(assets, context.delivery)
    },
    reviewer: async (state) => ({ status: 'passed', assetReports: passedAssetReportsForTest(state, now) }),
    packageDirectory: join(root, 'unused-packages'),
    now: () => now,
  })
  const planned = planPublishReadyDeliveryForTest(fixture.state, now, { storageKey })
  await fixture.store.save(planned)
  const started = await productionTools.startAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: planned.revision })
  const completed = await productionTools.completeAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: started.revision })
  await productionTools.reviewAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: completed.revision })
  const state = await saveReadinessForTest(fixture.store, await fixture.store.load(fixture.analyzed.taskId), now, { storageKey })
  assert.equal(state.phase, 'packaging')
  return { ...fixture, state }
}

async function createPackagingState(root: string) {
  return (await createPackagingFixture(root)).state
}

function createDirectoryLink(linkPath: string, targetPath: string): void {
  if (process.platform === 'win32') {
    try {
      symlinkSync(targetPath, linkPath, 'junction')
      return
    } catch {
      symlinkSync(targetPath, linkPath, 'dir')
    }
    return
  }
  symlinkSync(targetPath, linkPath, 'dir')
}

test('package parent chains reject links before writes and allow real paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-package-parent-chain-'))
  const linkPath = join(root, 'linked-parent')
  try {
    const state = await createPackagingState(root)
    const ordinaryDestination = join(root, 'ordinary', 'missing', 'nested', 'package')
    const ordinaryManifest = await createAgentPackageDirectory(state, ordinaryDestination, now)
    assert.equal(ordinaryManifest.packagePath, ordinaryDestination)
    assert.equal(lstatSync(ordinaryDestination).isDirectory(), true)
    assert.equal(JSON.parse(readFileSync(join(ordinaryDestination, 'package-contents.json'), 'utf8')).taskId, state.taskId)

    const externalTarget = join(root, 'external-target')
    mkdirSync(externalTarget)
    createDirectoryLink(linkPath, externalTarget)
    const linkedDestination = join(linkPath, 'missing', 'nested', 'package')
    await assert.rejects(createAgentPackageDirectory(state, linkedDestination, now), /symbolic link|junction/i)
    assert.deepEqual(readdirSync(externalTarget), [])
    assert.equal(existsSync(join(linkPath, 'missing')), false)

    const hostUrl = new URL('../../dsh-xxj-design-host/host.js', import.meta.url)
    const { createAgentHostTools } = await import(hostUrl.href) as {
      createAgentHostTools: (ctx: unknown, config: Record<string, unknown>) => { close: () => void }
    }
    const rejectedStateDirectory = join(root, 'host-rejected-state')
    const rejectedOutputDirectory = join(root, 'host-rejected-output')
    assert.throws(() => createAgentHostTools({}, {
      stateDirectory: rejectedStateDirectory,
      outputDirectory: rejectedOutputDirectory,
      packageDirectory: join(linkPath, 'packages'),
      learningDatabasePath: join(rejectedStateDirectory, 'agent-learning.sqlite'),
    }), /symbolic link|junction/i)
    assert.equal(existsSync(rejectedStateDirectory), false)
    assert.equal(existsSync(rejectedOutputDirectory), false)

    const hostStateDirectory = join(root, 'host-state')
    const hostOutputDirectory = join(root, 'host-output')
    const hostPackageDirectory = join(root, 'host-packages', 'nested')
    const hostTools = createAgentHostTools({}, {
      stateDirectory: hostStateDirectory,
      outputDirectory: hostOutputDirectory,
      packageDirectory: hostPackageDirectory,
      learningDatabasePath: join(hostStateDirectory, 'agent-learning.sqlite'),
    })
    try {
      assert.equal(lstatSync(hostPackageDirectory).isDirectory(), true)
    } finally {
      hostTools.close()
    }
  } finally {
    try {
      if (lstatSync(linkPath).isSymbolicLink()) unlinkSync(linkPath)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('safe directory cleanup removes a validated real directory through the custom cleaner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-safe-cleanup-normal-'))
  try {
    const parent = join(root, 'parent')
    const target = join(parent, 'target')
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, 'payload.txt'), 'remove-me')
    const token = await createAgentDirectoryCleanupToken(target, realpathSync.native(parent))
    const calls: string[] = []
    await safelyRemoveAgentDirectory(target, token, {
      removeDirectory: async (path) => {
        calls.push(path)
        rmSync(path, { recursive: true, force: true })
      },
    })
    assert.deepEqual(calls, [target])
    assert.equal(existsSync(target), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('safe directory cleanup rejects a child replaced by a link before calling the cleaner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-safe-cleanup-child-link-'))
  const target = join(root, 'parent', 'target')
  const external = join(root, 'external')
  try {
    mkdirSync(target, { recursive: true })
    mkdirSync(external)
    writeFileSync(join(external, 'sentinel.txt'), 'keep')
    const token = await createAgentDirectoryCleanupToken(target, realpathSync.native(dirname(target)))
    rmSync(target, { recursive: true, force: true })
    createDirectoryLink(target, external)
    let cleanerCalls = 0
    await assert.rejects(safelyRemoveAgentDirectory(target, token, {
      removeDirectory: async (path) => {
        cleanerCalls += 1
        rmSync(path, { recursive: true, force: true })
      },
    }), /symbolic link|junction|changed|containment|confirmed parent/i)
    assert.equal(cleanerCalls, 0)
    assert.equal(readFileSync(join(external, 'sentinel.txt'), 'utf8'), 'keep')
    assert.deepEqual(readdirSync(external), ['sentinel.txt'])
  } finally {
    try {
      if (lstatSync(target).isSymbolicLink()) unlinkSync(target)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('safe directory cleanup rejects a replaced parent link before calling the cleaner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-safe-cleanup-parent-link-'))
  const parent = join(root, 'parent')
  const target = join(parent, 'target')
  const externalParent = join(root, 'external-parent')
  try {
    mkdirSync(target, { recursive: true })
    mkdirSync(join(externalParent, 'target'), { recursive: true })
    writeFileSync(join(externalParent, 'target', 'sentinel.txt'), 'keep')
    const token = await createAgentDirectoryCleanupToken(target, realpathSync.native(parent))
    rmSync(parent, { recursive: true, force: true })
    createDirectoryLink(parent, externalParent)
    let cleanerCalls = 0
    await assert.rejects(safelyRemoveAgentDirectory(target, token, {
      removeDirectory: async (path) => {
        cleanerCalls += 1
        rmSync(path, { recursive: true, force: true })
      },
    }), /symbolic link|junction|changed/i)
    assert.equal(cleanerCalls, 0)
    assert.equal(readFileSync(join(externalParent, 'target', 'sentinel.txt'), 'utf8'), 'keep')
    assert.deepEqual(readdirSync(join(externalParent, 'target')), ['sentinel.txt'])
  } finally {
    try {
      if (lstatSync(parent).isSymbolicLink()) unlinkSync(parent)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('package publication rollback refuses a destination replaced by a link', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-package-cleanup-race-'))
  const packagePath = join(root, 'packages', 'race-package')
  const external = join(root, 'external-package')
  try {
    const state = await createPackagingState(root)
    mkdirSync(external)
    writeFileSync(join(external, 'sentinel.txt'), 'keep')
    const cleanedPaths: string[] = []
    await assert.rejects(createAgentPackageDirectory(state, packagePath, now, {
      onPublished: () => {
        rmSync(packagePath, { recursive: true, force: true })
        createDirectoryLink(packagePath, external)
      },
      removeDirectory: async (path) => {
        cleanedPaths.push(path)
        rmSync(path, { recursive: true, force: true })
      },
    }), /symbolic link|junction|changed|package/i)
    assert.equal(cleanedPaths.includes(packagePath), false)
    assert.equal(readFileSync(join(external, 'sentinel.txt'), 'utf8'), 'keep')
    assert.deepEqual(readdirSync(external), ['sentinel.txt'])
  } finally {
    try {
      if (lstatSync(packagePath).isSymbolicLink()) unlinkSync(packagePath)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('production tool rollback refuses a package replaced by a link after publication', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-production-cleanup-race-'))
  const packageRoot = join(root, 'packages')
  const external = join(root, 'external-package')
  let packagePath: string | undefined
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  try {
    const fixture = await createPackagingFixture(root)
    const state = fixture.state
    packagePath = join(packageRoot, state.taskId)
    mkdirSync(external)
    writeFileSync(join(external, 'sentinel.txt'), 'keep')
    const tools = createAgentProductionTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      requireDelivery: false,
      producer: async () => { throw new Error('package rollback test must not produce assets') },
      reviewer: async () => ({ status: 'passed' }),
      packageDirectory: packageRoot,
      cleanupPackage: async (path) => {
        rmSync(path, { recursive: true, force: true })
      },
      now: () => now,
    })
    let leaseCalls = 0
    FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
      taskId: string,
      work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T> | T,
    ): Promise<T> {
      leaseCalls += 1
      assert.equal(taskId, state.taskId)
      if (leaseCalls === 1) {
        rmSync(packagePath!, { recursive: true, force: true })
        createDirectoryLink(packagePath!, external)
        throw new Error('injected-package-lease-failure')
      }
      return originalLease.call(this, taskId, work) as Promise<T>
    }
    await assert.rejects(tools.packageAgentAssets.execute({ taskId: state.taskId, expectedRevision: state.revision }), (error: unknown) => {
      assert.ok(error instanceof AggregateError, error instanceof Error ? error.stack : String(error))
      assert.match(String(error.errors[0]), /injected-package-lease-failure/)
      assert.match(String(error.errors[1]), /symbolic link|junction|changed|containment|confirmed parent/i)
      assert.equal(error.errors.length, 2)
      return true
    })
    assert.equal(leaseCalls, 2)
    assert.equal(readFileSync(join(external, 'sentinel.txt'), 'utf8'), 'keep')
    assert.deepEqual(readdirSync(external), ['sentinel.txt'])
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
    try {
      if (packagePath && lstatSync(packagePath).isSymbolicLink()) unlinkSync(packagePath)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('direction sampling commits verified samples under the task lease', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-direction-normal-lease-'))
  const outputDirectory = join(root, 'direction-output')
  try {
    const fixture = await createSamplingFixture(root, false)
    const tools = createAgentDirectionSampleTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      provider: fixture.provider,
      providerOutputRoot: root,
      workflowPath,
      outputDirectory,
      now: () => now,
    })
    const result = await tools.sampleAgentDirections.execute({
      taskId: fixture.state.taskId,
      expectedRevision: fixture.state.revision,
      productId: 'product-1',
    })
    assert.equal(result.phase, 'direction-selection')
    assert.equal(result.reviews.length, 3)
    const finalDirectory = join(outputDirectory, fixture.state.taskId, sha256('product-1'))
    assert.equal(existsSync(finalDirectory), true)
    assert.equal(readdirSync(finalDirectory).filter((name) => name.endsWith('.png')).length, 3)
    const cold = await fixture.store.load(fixture.state.taskId)
    assert.equal(cold.directionSampleEvidence['product-1']?.sampleSetId, result.sampleSetId)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('direction sample rollback refuses a publication replaced by a link after save failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-direction-cleanup-race-'))
  const outputDirectory = join(root, 'direction-output')
  const external = join(root, 'external-direction')
  let finalDirectory: string | undefined
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  let leaseCalls = 0
  try {
    const fixture = await createSamplingFixture(root, false)
    finalDirectory = join(outputDirectory, fixture.state.taskId, sha256('product-1'))
    mkdirSync(external)
    writeFileSync(join(external, 'sentinel.txt'), 'keep')
    const tools = createAgentDirectionSampleTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      provider: fixture.provider,
      providerOutputRoot: root,
      workflowPath,
      outputDirectory,
      cleanupStagingDirectory: async (path) => {
        rmSync(path, { recursive: true, force: true })
      },
      now: () => now,
    })
    let injected = false
    FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
      taskId: string,
      work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T> | T,
    ): Promise<T> {
      leaseCalls += 1
      if (leaseCalls === 1) {
        return originalLease.call(this, taskId, (latest, save) => work(latest, async (next) => {
          if (!injected && next.phase === 'direction-selection' && next.directionSampleEvidence['product-1']) {
            injected = true
            rmSync(finalDirectory!, { recursive: true, force: true })
            createDirectoryLink(finalDirectory!, external)
            throw new Error('injected-direction-save-failure')
          }
          await save(next)
        })) as Promise<T>
      }
      return originalLease.call(this, taskId, work) as Promise<T>
    }
    await assert.rejects(tools.sampleAgentDirections.execute({
      taskId: fixture.state.taskId,
      expectedRevision: fixture.state.revision,
      productId: 'product-1',
    }), (error: unknown) => {
      assert.ok(error instanceof AggregateError, error instanceof Error ? error.stack : String(error))
      assert.match(String(error.errors[0]), /injected-direction-save-failure/)
      assert.match(String(error.errors[1]), /symbolic link|junction|changed|containment|confirmed parent/i)
      assert.equal(error.errors.length, 2)
      return true
    })
    assert.equal(injected, true)
    assert.equal(leaseCalls, 2)
    assert.equal(readFileSync(join(external, 'sentinel.txt'), 'utf8'), 'keep')
    assert.deepEqual(readdirSync(external), ['sentinel.txt'])
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
    try {
      if (finalDirectory && lstatSync(finalDirectory).isSymbolicLink()) unlinkSync(finalDirectory)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('package recovery lease preserves the event after a concurrent completed commit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-package-completed-recovery-'))
  const learningStore = openLearningStore({ databasePath: join(root, 'learning.sqlite') })
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  const originalDiscard = learningStore.discardAgentPackageLearningEvent
  let leaseCalls = 0
  let discardCalls = 0
  try {
    const fixture = await createPackagingFixture(root, learningStore)
    const packageRoot = join(root, 'packages')
    const tools = createAgentProductionTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      learningStore,
      requireDelivery: false,
      producer: async () => { throw new Error('package recovery test must not produce assets') },
      reviewer: async () => ({ status: 'passed' }),
      packageDirectory: packageRoot,
      now: () => now,
    })
    learningStore.discardAgentPackageLearningEvent = (id) => {
      discardCalls += 1
      return originalDiscard(id)
    }
    FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
      taskId: string,
      work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T> | T,
    ): Promise<T> {
      leaseCalls += 1
      if (leaseCalls === 1) {
        return originalLease.call(this, taskId, (latest, save) => work(latest, async (next) => {
          await save(next)
          if (next.phase === 'completed') throw new Error('injected-package-post-save-failure')
        })) as Promise<T>
      }
      return originalLease.call(this, taskId, work) as Promise<T>
    }
    await assert.rejects(
      tools.packageAgentAssets.execute({ taskId: fixture.state.taskId, expectedRevision: fixture.state.revision }),
      /injected-package-post-save-failure/,
    )
    assert.equal(leaseCalls, 2)
    assert.equal(discardCalls, 0)
    const cold = await fixture.store.load(fixture.state.taskId)
    assert.equal(cold.phase, 'completed')
    const packageEvent = learningStore.listAgentLearningEvents(cold.taskId).find((event) => event.eventType === 'package-created')
    assert.equal(packageEvent?.status, 'applied')
    assert.equal(packageEvent?.payload.evidence.packageHash, cold.packageManifest?.packageHash)
    assert.equal(existsSync(join(packageRoot, cold.taskId)), true)
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
    learningStore.discardAgentPackageLearningEvent = originalDiscard
    learningStore.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('package recovery lease discards a stale non-completed event only while leased', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-package-stale-recovery-'))
  const learningStore = openLearningStore({ databasePath: join(root, 'learning.sqlite') })
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  const originalDiscard = learningStore.discardAgentPackageLearningEvent
  let leaseCalls = 0
  let leaseDepth = 0
  let discardCalls = 0
  let discardLeaseDepth = -1
  try {
    const fixture = await createPackagingFixture(root, learningStore)
    const tools = createAgentProductionTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      learningStore,
      requireDelivery: false,
      producer: async () => { throw new Error('package recovery test must not produce assets') },
      reviewer: async () => ({ status: 'passed' }),
      packageDirectory: join(root, 'packages'),
      now: () => now,
    })
    learningStore.discardAgentPackageLearningEvent = (id) => {
      discardCalls += 1
      discardLeaseDepth = leaseDepth
      return originalDiscard(id)
    }
    FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
      taskId: string,
      work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T> | T,
    ): Promise<T> {
      leaseCalls += 1
      leaseDepth += 1
      try {
        if (leaseCalls === 1) {
          return await originalLease.call(this, taskId, (latest, save) => work(latest, async (next) => {
            if (next.phase === 'completed') throw new Error('injected-package-save-failure')
            await save(next)
          })) as T
        }
        return await originalLease.call(this, taskId, work) as T
      } finally {
        leaseDepth -= 1
      }
    }
    await assert.rejects(
      tools.packageAgentAssets.execute({ taskId: fixture.state.taskId, expectedRevision: fixture.state.revision }),
      /injected-package-save-failure/,
    )
    assert.equal(leaseCalls, 2)
    assert.equal(discardCalls, 1)
    assert.equal(discardLeaseDepth, 1)
    const cold = await fixture.store.load(fixture.state.taskId)
    assert.equal(cold.phase, 'packaging')
    assert.equal(learningStore.listAgentLearningEvents(cold.taskId).some((event) => event.eventType === 'package-created'), false)
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
    learningStore.discardAgentPackageLearningEvent = originalDiscard
    learningStore.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('package apply-failure rollback preserves a concurrently adopted completed package', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-package-apply-race-'))
  const learningStore = openLearningStore({ databasePath: join(root, 'learning.sqlite') })
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  const originalPrepare = learningStore.prepareAgentLearningEvent
  let leaseCalls = 0
  let concurrentCommitStarted = false
  let injected = false
  let markRecoveryStarted!: () => void
  let markCleanupStarted!: () => void
  let releaseRecovery!: () => void
  const recoveryStarted = new Promise<void>((resolve) => { markRecoveryStarted = resolve })
  const cleanupStarted = new Promise<void>((resolve) => { markCleanupStarted = resolve })
  const recoveryGate = new Promise<void>((resolve) => { releaseRecovery = resolve })
  try {
    const fixture = await createPackagingFixture(root, learningStore)
    const packageRoot = join(root, 'packages')
    const packagePath = join(packageRoot, fixture.state.taskId)
    const tools = createAgentProductionTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      learningStore,
      requireDelivery: false,
      producer: async () => { throw new Error('package apply race must not produce assets') },
      reviewer: async () => ({ status: 'passed' }),
      packageDirectory: packageRoot,
      cleanupPackage: async (path) => {
        if (path === packagePath) {
          markCleanupStarted()
          await recoveryGate
        }
        rmSync(path, { recursive: true, force: true })
      },
      now: () => now,
    })
    learningStore.prepareAgentLearningEvent = (input) => {
      if (!injected && input.eventType === 'package-created') {
        injected = true
        throw new Error('injected-package-apply-failure')
      }
      return originalPrepare(input)
    }
    FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
      taskId: string,
      work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T> | T,
    ): Promise<T> {
      leaseCalls += 1
      if (leaseCalls === 2 && !concurrentCommitStarted) {
        markRecoveryStarted()
        await recoveryGate
      }
      return originalLease.call(this, taskId, work) as Promise<T>
    }
    const input = { taskId: fixture.state.taskId, expectedRevision: fixture.state.revision }
    const firstAttempt = tools.packageAgentAssets.execute(input)
    await Promise.race([recoveryStarted, cleanupStarted])
    concurrentCommitStarted = true
    const adopted = await tools.packageAgentAssets.execute(input)
    releaseRecovery()
    await assert.rejects(firstAttempt, /injected-package-apply-failure/)
    assert.equal(injected, true)
    assert.equal(leaseCalls, 3)
    const cold = await fixture.store.load(fixture.state.taskId)
    assert.equal(cold.phase, 'completed')
    assert.equal(cold.packageManifest?.packageHash, adopted.packageHash)
    assert.equal(existsSync(packagePath), true)
  } finally {
    releaseRecovery()
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
    learningStore.prepareAgentLearningEvent = originalPrepare
    learningStore.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('direction rollback preserves evidence committed between failure and recovery lease', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-direction-recovery-race-'))
  const outputDirectory = join(root, 'direction-output')
  const originalSave = FileAgentTaskStateStore.prototype.save
  const originalLoad = FileAgentTaskStateStore.prototype.load
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  let leaseCalls = 0
  let failedSave = false
  let recoveryGateUsed = false
  let reviewedForConcurrentCommit: AgentTaskState | undefined
  let markRecoveryStarted!: () => void
  let releaseRecovery!: () => void
  const recoveryStarted = new Promise<void>((resolve) => { markRecoveryStarted = resolve })
  const recoveryGate = new Promise<void>((resolve) => { releaseRecovery = resolve })
  try {
    const fixture = await createSamplingFixture(root, false)
    const tools = createAgentDirectionSampleTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      provider: fixture.provider,
      providerOutputRoot: root,
      workflowPath,
      outputDirectory,
      now: () => now,
    })
    FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
      taskId: string,
      work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T> | T,
    ): Promise<T> {
      leaseCalls += 1
      if (leaseCalls === 1) {
        return originalLease.call(this, taskId, (latest, save) => work(latest, async (next) => {
          if (!failedSave && next.phase === 'direction-selection' && next.directionSampleEvidence['product-1']) {
            failedSave = true
            reviewedForConcurrentCommit = next
            throw new Error('injected-direction-save-failure')
          }
          await save(next)
        })) as Promise<T>
      }
      if (leaseCalls === 2 && !recoveryGateUsed) {
        recoveryGateUsed = true
        markRecoveryStarted()
        await recoveryGate
      }
      return originalLease.call(this, taskId, work) as Promise<T>
    }
    const firstAttempt = tools.sampleAgentDirections.execute({
      taskId: fixture.state.taskId,
      expectedRevision: fixture.state.revision,
      productId: 'product-1',
    })
    await recoveryStarted
    assert.ok(reviewedForConcurrentCommit)
    await originalSave.call(fixture.store, reviewedForConcurrentCommit)
    releaseRecovery()
    await assert.rejects(firstAttempt, /injected-direction-save-failure/)
    assert.equal(leaseCalls, 2)
    const finalDirectory = join(outputDirectory, fixture.state.taskId, sha256('product-1'))
    assert.equal(existsSync(finalDirectory), true)
    const cold = await originalLoad.call(fixture.store, fixture.state.taskId)
    assert.equal(cold.directionSampleEvidence['product-1']?.sampleSetId, reviewedForConcurrentCommit.directionSampleEvidence['product-1']?.sampleSetId)
  } finally {
    releaseRecovery()
    FileAgentTaskStateStore.prototype.save = originalSave
    FileAgentTaskStateStore.prototype.load = originalLoad
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
    rmSync(root, { recursive: true, force: true })
  }
})

test('direction commit lease preserves a publication committed between cold read and reconcile', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-direction-precommit-race-'))
  const outputDirectory = join(root, 'direction-output')
  const originalLoad = FileAgentTaskStateStore.prototype.load
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  let loadCalls = 0
  let leaseCalls = 0
  let interleavingStarted = false
  let markInterleavingStarted!: () => void
  let releaseInterleaving!: () => void
  const interleavingReady = new Promise<void>((resolve) => { markInterleavingStarted = resolve })
  const interleavingGate = new Promise<void>((resolve) => { releaseInterleaving = resolve })
  try {
    const fixture = await createSamplingFixture(root, false)
    const tools = createAgentDirectionSampleTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      provider: fixture.provider,
      providerOutputRoot: root,
      workflowPath,
      outputDirectory,
      now: () => now,
    })
    FileAgentTaskStateStore.prototype.load = async function (taskId) {
      const loaded = await originalLoad.call(this, taskId)
      loadCalls += 1
      if (loadCalls === 2 && !interleavingStarted) {
        interleavingStarted = true
        markInterleavingStarted()
        await interleavingGate
      }
      return loaded
    }
    FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
      taskId: string,
      work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T> | T,
    ): Promise<T> {
      leaseCalls += 1
      if (leaseCalls === 1 && !interleavingStarted) {
        interleavingStarted = true
        markInterleavingStarted()
        await interleavingGate
      }
      return originalLease.call(this, taskId, work) as Promise<T>
    }
    const firstAttempt = tools.sampleAgentDirections.execute({
      taskId: fixture.state.taskId,
      expectedRevision: fixture.state.revision,
      productId: 'product-1',
    })
    await interleavingReady
    let concurrentSequence = 0
    const concurrentProvider: ImageProvider = {
      ...fixture.provider,
      generate: async (request, context) => {
        const generated = await fixture.provider.generate(request, context)
        const outputPath = generated.outputPaths[0]
        if (!outputPath) throw new Error('Concurrent provider did not return an output path')
        const backgrounds = ['#ffffff', '#f7f7f7', '#f4f5f7']
        const background = backgrounds[Math.min(concurrentSequence, backgrounds.length - 1)] ?? '#f4f5f7'
        const bytes = await productPng(48, 48, background)
        concurrentSequence += 1
        writeFileSync(outputPath, bytes)
        return generated
      },
    }
    const concurrentOutput = join(root, 'concurrent-direction-samples')
    const produced = await produceVerifiedAgentDirectionSampleSet(fixture.state, 'product-1', concurrentProvider, {
      outputDirectory: concurrentOutput,
      providerOutputRoot: root,
      workflowPath,
      reviewer: (input) => scoreAgentDirectionSample(input),
    })
    const finalDirectory = join(outputDirectory, fixture.state.taskId, sha256('product-1'))
    mkdirSync(finalDirectory, { recursive: true })
    for (const review of produced.reviews) {
      await fsPromises.rename(review.imagePath, join(finalDirectory, basename(review.imagePath)))
    }
    const publishedReviews = produced.reviews.map((review) => ({
      ...review,
      imagePath: join(finalDirectory, basename(review.imagePath)),
    }))
    const verifiedPublishedReviews = await verifyDirectionSampleReviews(publishedReviews, {
      expectedSampleSetId: produced.sampleSetId,
      sourceImage: fixture.state.sourceImages[0],
      candidates: produced.candidates,
    })
    writeFileSync(join(finalDirectory, '.agent-direction-publication.json'), JSON.stringify({
      version: 1,
      taskId: fixture.state.taskId,
      productId: 'product-1',
      sampleSetId: produced.sampleSetId,
    }, null, 2) + '\n')
    await originalLease.call(fixture.store, fixture.state.taskId, (latest, saveLeased) => {
      const reviewed = transitionAgentTask(latest, {
        type: 'direction-samples-reviewed',
        productId: 'product-1',
        candidates: produced.candidates,
        reviews: verifiedPublishedReviews,
        evidence: produced.evidence,
      }, now, { storageKey })
      return saveLeased(reviewed)
    })
    releaseInterleaving()
    await assert.rejects(firstAttempt, /Agent task changed while direction samples were generated/)
    assert.equal(leaseCalls, 1)
    assert.equal(loadCalls, 1)
    assert.equal(existsSync(finalDirectory), true)
    assert.equal(readdirSync(finalDirectory).filter((name) => name.endsWith('.png')).length, 3)
    const cold = await originalLoad.call(fixture.store, fixture.state.taskId)
    assert.equal(cold.directionSampleEvidence['product-1']?.sampleSetId, produced.sampleSetId)
  } finally {
    releaseInterleaving()
    FileAgentTaskStateStore.prototype.load = originalLoad
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
    rmSync(root, { recursive: true, force: true })
  }
})

test('package rollback preserves the publication when the recovery lease outcome is unknown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-package-unknown-recovery-'))
  const learningStore = openLearningStore({ databasePath: join(root, 'learning.sqlite') })
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  const originalPrepare = learningStore.prepareAgentLearningEvent
  let leaseCalls = 0
  let cleanupCalls = 0
  let injected = false
  try {
    const fixture = await createPackagingFixture(root, learningStore)
    const packageRoot = join(root, 'packages')
    const packagePath = join(packageRoot, fixture.state.taskId)
    const tools = createAgentProductionTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      learningStore,
      requireDelivery: false,
      producer: async () => { throw new Error('unknown package recovery must not produce assets') },
      reviewer: async () => ({ status: 'passed' }),
      packageDirectory: packageRoot,
      cleanupPackage: async (path) => {
        cleanupCalls += 1
        rmSync(path, { recursive: true, force: true })
      },
      now: () => now,
    })
    learningStore.prepareAgentLearningEvent = (input) => {
      if (!injected && input.eventType === 'package-created') {
        injected = true
        throw new Error('injected-package-apply-failure')
      }
      return originalPrepare(input)
    }
    FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
      taskId: string,
      work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T> | T,
    ): Promise<T> {
      leaseCalls += 1
      if (leaseCalls === 2) throw new Error('injected-package-recovery-lease-failure')
      return originalLease.call(this, taskId, work) as Promise<T>
    }
    await assert.rejects(
      tools.packageAgentAssets.execute({ taskId: fixture.state.taskId, expectedRevision: fixture.state.revision }),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError)
        assert.match(String(error.errors[0]), /injected-package-apply-failure/)
        assert.match(String(error.errors[1]), /injected-package-recovery-lease-failure/)
        assert.equal(error.errors.length, 2)
        return true
      },
    )
    assert.equal(leaseCalls, 2)
    assert.equal(cleanupCalls, 0)
    assert.equal(existsSync(packagePath), true)
    assert.equal((await fixture.store.load(fixture.state.taskId)).phase, 'packaging')
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
    learningStore.prepareAgentLearningEvent = originalPrepare
    learningStore.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('direction rollback preserves the publication when the recovery lease outcome is unknown', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-direction-unknown-recovery-'))
  const outputDirectory = join(root, 'direction-output')
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  let leaseCalls = 0
  let injected = false
  try {
    const fixture = await createSamplingFixture(root, false)
    const tools = createAgentDirectionSampleTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      provider: fixture.provider,
      providerOutputRoot: root,
      workflowPath,
      outputDirectory,
      now: () => now,
    })
    FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
      taskId: string,
      work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T> | T,
    ): Promise<T> {
      leaseCalls += 1
      if (leaseCalls === 1) {
        return originalLease.call(this, taskId, (latest, save) => work(latest, async (next) => {
          if (!injected && next.phase === 'direction-selection' && next.directionSampleEvidence['product-1']) {
            injected = true
            throw new Error('injected-direction-save-failure')
          }
          await save(next)
        })) as Promise<T>
      }
      if (leaseCalls === 2) throw new Error('injected-direction-recovery-lease-failure')
      return originalLease.call(this, taskId, work) as Promise<T>
    }
    await assert.rejects(
      tools.sampleAgentDirections.execute({ taskId: fixture.state.taskId, expectedRevision: fixture.state.revision, productId: 'product-1' }),
      (error: unknown) => {
        assert.ok(error instanceof AggregateError)
        assert.match(String(error.errors[0]), /injected-direction-save-failure/)
        assert.match(String(error.errors[1]), /injected-direction-recovery-lease-failure/)
        assert.equal(error.errors.length, 2)
        return true
      },
    )
    assert.equal(injected, true)
    assert.equal(leaseCalls, 2)
    const finalDirectory = join(outputDirectory, fixture.state.taskId, sha256('product-1'))
    assert.equal(existsSync(finalDirectory), true)
    assert.equal((await fixture.store.load(fixture.state.taskId)).directionSampleEvidence['product-1'], undefined)
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
    rmSync(root, { recursive: true, force: true })
  }
})

test('post-publish verification failure preserves a concurrently adopted completed package', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-package-post-publish-recovery-'))
  const learningStore = openLearningStore({ databasePath: join(root, 'learning.sqlite') })
  let releaseCleanup!: () => void
  const cleanupGate = new Promise<void>((resolve) => { releaseCleanup = resolve })
  let markCleanupStarted!: () => void
  const cleanupStarted = new Promise<void>((resolve) => { markCleanupStarted = resolve })
  let destinationCleanupCalls = 0
  let originalContents: Buffer | undefined
  try {
    const fixture = await createPackagingFixture(root, learningStore)
    const packageRoot = join(root, 'post-publish-packages')
    const packagePath = join(packageRoot, fixture.state.taskId)
    const contentsPath = join(packagePath, 'package-contents.json')
    const attempt = createAgentPackageDirectory(fixture.state, packagePath, now, {
      onPublished: () => {
        originalContents = readFileSync(contentsPath)
        writeFileSync(contentsPath, '{"broken":')
      },
      removeDirectory: async (path) => {
        if (path === packagePath) {
          destinationCleanupCalls += 1
          markCleanupStarted()
          await cleanupGate
        }
        rmSync(path, { recursive: true, force: true })
      },
    })
    const settled = attempt.then(() => null, (error: unknown) => error)
    const winner = await Promise.race([
      cleanupStarted.then(() => 'cleanup' as const),
      settled.then(() => 'settled' as const),
    ])
    assert.ok(originalContents)
    writeFileSync(contentsPath, originalContents)

    // Simulate the cross-process adopter: it validates the same published
    // package and commits completion while the original attempt is failing.
    const manifest = await buildAgentPackageManifest(fixture.state, packagePath, now)
    await fixture.store.withTaskLease(fixture.state.taskId, async (latest, save) => {
      const packageEvent = deriveAgentPackageLearningEvent(latest, manifest.packageHash)
      const learningReceipt = applyAgentLearningProjection(learningStore, latest, now, storageKey, [packageEvent])
      const completed = transitionAgentTask(latest, { type: 'package-created', manifest, learningReceipt }, now, { storageKey })
      await save(completed)
    })
    if (winner === 'cleanup') releaseCleanup()

    const error = await settled
    assert.ok(error instanceof Error)
    assert.equal(destinationCleanupCalls, 0, 'post-publish verification failure must not delete outside the task lease')
    assert.equal(existsSync(packagePath), true)
    const cold = await fixture.store.load(fixture.state.taskId)
    assert.equal(cold.phase, 'completed')
    assert.equal(cold.packageManifest?.packageHash, manifest.packageHash)
  } finally {
    releaseCleanup()
    learningStore.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('safe directory cleanup does not delete a target introduced after an ENOENT lstat', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-package-missing-race-'))
  const target = join(root, 'introduced-after-missing')
  const originalLstat = fsPromises.lstat
  let injected = false
  let cleanupCalls = 0
  fsPromises.lstat = (async (path: Parameters<typeof originalLstat>[0]) => {
    try {
      return await originalLstat(path)
    } catch (error) {
      if (!injected && String(path) === target) {
        injected = true
        mkdirSync(target)
        writeFileSync(join(target, 'sentinel.txt'), 'must survive')
      }
      throw error
    }
  }) as typeof fsPromises.lstat
  syncBuiltinESMExports()
  try {
    await safelyRemoveAgentDirectory(target, realpathSync.native(root), {
      allowMissing: true,
      removeDirectory: async (path) => {
        cleanupCalls += 1
        rmSync(path, { recursive: true, force: true })
      },
    })
    assert.equal(injected, true)
    assert.equal(cleanupCalls, 0)
    assert.equal(existsSync(target), true)
    assert.equal(readFileSync(join(target, 'sentinel.txt'), 'utf8'), 'must survive')
  } finally {
    fsPromises.lstat = originalLstat
    syncBuiltinESMExports()
    rmSync(root, { recursive: true, force: true })
  }
})

test('direction sampling rejects an output root replaced before staging creation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-direction-output-root-race-'))
  const outputDirectory = join(root, 'direction-output')
  const external = join(root, 'external-output')
  const originalMkdtemp = fsPromises.mkdtemp
  let mkdtempCalls = 0
  try {
    mkdirSync(outputDirectory)
    mkdirSync(external)
    writeFileSync(join(external, 'sentinel.txt'), 'keep')
    const fixture = await createSamplingFixture(root, false)
    const tools = createAgentDirectionSampleTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      provider: fixture.provider,
      providerOutputRoot: root,
      workflowPath,
      outputDirectory,
      now: () => now,
    })
    rmSync(outputDirectory, { recursive: true, force: true })
    createDirectoryLink(outputDirectory, external)
    fsPromises.mkdtemp = (async (...args: Parameters<typeof originalMkdtemp>) => {
      mkdtempCalls += 1
      return originalMkdtemp(...args)
    }) as typeof fsPromises.mkdtemp
    syncBuiltinESMExports()
    await assert.rejects(tools.sampleAgentDirections.execute({
      taskId: fixture.state.taskId,
      expectedRevision: fixture.state.revision,
      productId: 'product-1',
    }), /changed|junction|symbolic link|identity|canonical/i)
    assert.equal(mkdtempCalls, 0, 'a replaced output root must be rejected before staging creation')
    assert.equal(readFileSync(join(external, 'sentinel.txt'), 'utf8'), 'keep')
    assert.deepEqual(readdirSync(external), ['sentinel.txt'])
  } finally {
    fsPromises.mkdtemp = originalMkdtemp
    syncBuiltinESMExports()
    try {
      if (lstatSync(outputDirectory).isSymbolicLink()) unlinkSync(outputDirectory)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('package staging cleanup refuses a real-directory replacement after token capture', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-package-staging-identity-'))
  const originalWriteFile = fsPromises.writeFile
  let stagingPath: string | undefined
  let stagingWrites = 0
  let injected = false
  const cleanupCalls: string[] = []
  try {
    const state = await createPackagingState(root)
    const destination = join(root, 'packages', state.taskId)
    fsPromises.writeFile = (async (...args: Parameters<typeof originalWriteFile>) => {
      const path = String(args[0])
      if (path.includes('.tmp-')) {
        stagingWrites += 1
        if (stagingWrites === 1) {
          injected = true
          stagingPath = dirname(path)
          while (!basename(stagingPath).includes('.tmp-')) stagingPath = dirname(stagingPath)
          renameSync(stagingPath, stagingPath + '.original')
          mkdirSync(stagingPath)
          writeFileSync(join(stagingPath, 'sentinel.txt'), 'keep')
        } else if (stagingWrites === 2) {
          throw new Error('injected-staging-write-failure')
        }
      }
      return originalWriteFile(...args)
    }) as typeof fsPromises.writeFile
    syncBuiltinESMExports()
    await assert.rejects(createAgentPackageDirectory(state, destination, now, {
      removeDirectory: async (path) => {
        cleanupCalls.push(path)
        rmSync(path, { recursive: true, force: true })
      },
    }), (error: unknown) => {
      assert.ok(error instanceof AggregateError, 'cleanup rejection must remain aggregated')
      assert.ok(error.errors.some((item) => item instanceof Error && /changed|identity|containment|confirmed parent/i.test(item.message)))
      return true
    })
    assert.equal(injected, true)
    assert.ok(stagingPath)
    assert.equal(cleanupCalls.includes(stagingPath), false, 'replaced staging identity must not be recursively removed')
    assert.equal(readFileSync(join(stagingPath, 'sentinel.txt'), 'utf8'), 'keep')
  } finally {
    fsPromises.writeFile = originalWriteFile
    syncBuiltinESMExports()
    rmSync(root, { recursive: true, force: true })
  }
})

test('package reservation rollback refuses a real-directory replacement after token capture', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-package-reservation-identity-'))
  const originalRename = fsPromises.rename
  let destination: string | undefined
  let injected = false
  const cleanupCalls: string[] = []
  try {
    const state = await createPackagingState(root)
    destination = join(root, 'packages', state.taskId)
    fsPromises.rename = (async (...args: Parameters<typeof originalRename>) => {
      if (!injected && String(args[1]) === destination) {
        injected = true
        renameSync(destination, destination + '.original')
        mkdirSync(destination)
        writeFileSync(join(destination, 'sentinel.txt'), 'keep')
        throw new Error('injected-package-rename-failure')
      }
      return originalRename(...args)
    }) as typeof fsPromises.rename
    syncBuiltinESMExports()
    await assert.rejects(createAgentPackageDirectory(state, destination, now, {
      removeDirectory: async (path) => {
        cleanupCalls.push(path)
        rmSync(path, { recursive: true, force: true })
      },
    }), (error: unknown) => {
      assert.ok(error instanceof AggregateError, error instanceof Error ? error.stack : String(error))
      assert.ok(error.errors.some((item) => String(item).includes('injected-package-rename-failure')))
      assert.ok(error.errors.some((item) => /changed|identity|containment|confirmed parent/i.test(String(item))))
      return true
    })
    assert.equal(injected, true)
    assert.equal(cleanupCalls.includes(destination), false, 'replaced reservation identity must not be removed')
    assert.equal(readFileSync(join(destination, 'sentinel.txt'), 'utf8'), 'keep')
  } finally {
    fsPromises.rename = originalRename
    syncBuiltinESMExports()
    rmSync(root, { recursive: true, force: true })
  }
})

test('direction staged receipt write rejects a samples directory replaced before revalidation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-direction-staged-receipt-race-'))
  const outputDirectory = join(root, 'direction-output')
  const external = join(root, 'external-staged-receipt')
  const originalLstat = fsPromises.lstat
  let generateCalls = 0
  let generated = false
  let samplesPath: string | undefined
  let targetLstats = 0
  let injected = false
  try {
    mkdirSync(external)
    writeFileSync(join(external, 'sentinel.txt'), 'keep')
    const fixture = await createSamplingFixture(root, false)
    const stagingPrefix = '.' + fixture.state.taskId + '-' + sha256('product-1') + '-staging-'
    const provider: ImageProvider = {
      ...fixture.provider,
      generate: async (request, context) => {
        const result = await fixture.provider.generate(request, context)
        generateCalls += 1
        if (generateCalls === 3) generated = true
        return result
      },
    }
    const tools = createAgentDirectionSampleTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      provider,
      providerOutputRoot: root,
      workflowPath,
      outputDirectory,
      now: () => now,
    })
    fsPromises.lstat = (async (...args: Parameters<typeof originalLstat>) => {
      const path = String(args[0])
      if (generated && basename(path) === 'samples' && basename(dirname(path)).startsWith(stagingPrefix)) {
        targetLstats += 1
        if (targetLstats === 3) {
          injected = true
          samplesPath = path
          renameSync(path, path + '.original')
          createDirectoryLink(path, external)
        }
      }
      return originalLstat(...args)
    }) as typeof fsPromises.lstat
    syncBuiltinESMExports()
    await assert.rejects(tools.sampleAgentDirections.execute({
      taskId: fixture.state.taskId,
      expectedRevision: fixture.state.revision,
      productId: 'product-1',
    }), /changed|junction|symbolic link|identity|canonical|remain inside|confirmed parent/i)
    assert.equal(injected, true, 'the replacement must intersect the staged receipt revalidation')
    assert.equal(readFileSync(join(external, 'sentinel.txt'), 'utf8'), 'keep')
    assert.deepEqual(readdirSync(external), ['sentinel.txt'])
  } finally {
    fsPromises.lstat = originalLstat
    syncBuiltinESMExports()
    try {
      if (samplesPath && lstatSync(samplesPath).isSymbolicLink()) unlinkSync(samplesPath)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    rmSync(root, { recursive: true, force: true })
  }
})

test('direction committed receipt cleanup preserves a replacement publication receipt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-direction-final-receipt-race-'))
  const outputDirectory = join(root, 'direction-output')
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  const originalLstat = fsPromises.lstat
  let committed = false
  let replaced = false
  try {
    const fixture = await createSamplingFixture(root, false)
    const finalDirectory = join(outputDirectory, fixture.state.taskId, sha256('product-1'))
    const receiptPath = join(finalDirectory, '.agent-direction-publication.json')
    const tools = createAgentDirectionSampleTools({
      stateDirectory: fixture.stateDirectory,
      storageKey,
      anchor: fixture.anchor,
      provider: fixture.provider,
      providerOutputRoot: root,
      workflowPath,
      outputDirectory,
      now: () => now,
    })
    FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
      taskId: string,
      work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T> | T,
    ): Promise<T> {
      return originalLease.call(this, taskId, (latest, save) => work(latest, async (next) => {
        await save(next)
        committed = true
      })) as Promise<T>
    }
    fsPromises.lstat = (async (...args: Parameters<typeof originalLstat>) => {
      if (committed && !replaced && String(args[0]) === receiptPath) {
        replaced = true
        renameSync(finalDirectory, finalDirectory + '.original')
        mkdirSync(finalDirectory)
        writeFileSync(receiptPath, 'must-survive')
      }
      return originalLstat(...args)
    }) as typeof fsPromises.lstat
    syncBuiltinESMExports()
    const result = await tools.sampleAgentDirections.execute({
      taskId: fixture.state.taskId,
      expectedRevision: fixture.state.revision,
      productId: 'product-1',
    })
    assert.equal(result.phase, 'direction-selection')
    assert.ok(result.sampleSetId)
    assert.equal(replaced, true, 'the replacement must intersect final receipt cleanup')
    assert.equal(readFileSync(receiptPath, 'utf8'), 'must-survive')
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
    fsPromises.lstat = originalLstat
    syncBuiltinESMExports()
    rmSync(root, { recursive: true, force: true })
  }
})
