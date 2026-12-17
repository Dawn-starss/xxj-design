import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import test, { after } from 'node:test'
import sharp from 'sharp'
import { getCategoryProfile } from '../src/category/profile.ts'
import { planSalesCopy } from '../src/strategy/salesStrategy.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import type { GenerationRequest, GenerationResult, ImageProvider } from '../src/core/types.ts'
import {
  createAgentTaskState,
  agentPackageManifestSchema,
  runAgentProduction,
  transitionAgentTask,
  type AgentTaskState,
  type AgentSourceImage,
  type ProductGroup,
} from '../src/agent/interaction.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { createAgentDirectionSampleTools } from '../src/tools/agentDirectionSamples.ts'
import { createAgentProductionTools } from '../src/tools/agentProduction.ts'
import { createAgentReadinessTool } from '../src/tools/agentReadiness.ts'
import { loadComfyWorkflow } from '../src/providers/comfyWorkflow.ts'
import { agentDeliveryHash, buildAgentDeliveryContract } from '../src/agent/delivery.ts'
import { confirmSkuPlan, proposeSkuPlan, type SkuConfirmationDecision } from '../src/publish/skuContract.ts'
import { resolvePlatformProfile } from '../src/strategy/platformProfile.ts'
import { moduleForAssetRole } from '../src/strategy/detailModules.ts'
import { resolveStyle } from '../src/strategy/styles.ts'
import {
  agentDetailPageReviewReportSchema,
  assertAgentDetailPageEvidence,
  composeAgentDetailPage,
  computeDetailPageContentHash,
  planDetailPageSections,
  reviewAgentDetailPages,
  type AgentDetailPageEvidence,
} from '../src/agent/detailPageComposer.ts'
import {
  buildAgentPublishReadiness,
  verifyAgentPublishReadiness,
  type AgentPublishReadinessReview,
} from '../src/agent/publishReadiness.ts'
import {
  buildCompleteAgentPackageEntries,
  verifyCompleteAgentPackageEntries,
  verifyCompleteAgentPackageEntriesAsync,
  type StoredZipEntry,
} from '../src/agent/packageArchive.ts'
import {
  completeAnalysisForTest,
  localProductionOutputForTest,
  passedAssetReportsForTest,
  planPublishReadyDeliveryForTest,
  saveAnalysisForTest,
} from './agentSkuFixture.ts'

const now = '2026-12-15T00:00:00.000Z'
const storageKey = 'agent-detail-page-pipeline-storage-key-at-least-32-chars'
const fixtureRoot = mkdtempSync(join(tmpdir(), 'dsh-agent-detail-pipeline-'))
const workflowPath = fileURLToPath(new URL('../workflows/comfyui/product-fidelity-v1.json', import.meta.url))
const workflow = await loadComfyWorkflow(workflowPath)
const workflowHash = sha256(stableJson(workflow))
after(() => rmSync(fixtureRoot, { recursive: true, force: true }))

async function productPng(width: number, height: number, background: string): Promise<Buffer> {
  const productWidth = Math.max(1, Math.round(width * 0.5))
  const productHeight = Math.max(1, Math.round(height * 0.58))
  const product = await sharp({ create: { width: productWidth, height: productHeight, channels: 3, background: '#202124' } }).png().toBuffer()
  return sharp({ create: { width, height, channels: 3, background } })
    .composite([{ input: product, left: Math.floor((width - productWidth) / 2), top: Math.floor((height - productHeight) / 2) }])
    .removeAlpha().png().toBuffer()
}

function platformProfileMaxFileBytes(platform: Parameters<typeof resolvePlatformProfile>[0]): number {
  return resolvePlatformProfile(platform).maxFileBytes
}

function sampleProvider(root: string): ImageProvider {
  let sequence = 0
  return {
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
          executionId: 'detail-pipeline-sample-' + sequence,
          requestHash: sha256(stableJson(request)),
          workflowHash,
          endpointOrigin: 'http://127.0.0.1:8188',
        },
      }
    },
  }
}

interface PlatformFixture {
  readonly root: string
  readonly store: FileAgentTaskStateStore
  readonly anchor: MemoryAgentTaskStateAnchor
  readonly stateDirectory: string
  readonly packageDirectory: string
  readonly detailPageDirectory: string
  readonly taskId: string
  readonly preDelivery: AgentTaskState
  readonly started: AgentTaskState
  readonly producer: (context: Parameters<Parameters<typeof createAgentProductionTools>[0]['producer']>[0]) => Promise<ReturnType<typeof localProductionOutputForTest>>
  readonly tools: ReturnType<typeof createAgentProductionTools>
}

async function createPlatformFixture(
  prefix: string,
  platform = resolvePlatformProfile({ platform: 'taobao' }),
  options: { readonly sku?: { readonly name: string; readonly specs: Record<string, string>; readonly attributeValues: Record<string, string> } } = {},
): Promise<PlatformFixture> {
  const root = join(fixtureRoot, prefix)
  const sourceBytes = await productPng(32, 32, '#ffffff')
  const sourcePath = join(root, 'source.png')
  mkdirSync(root, { recursive: true })
  writeFileSync(sourcePath, sourceBytes)
  const source: AgentSourceImage = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
  const group: ProductGroup = { id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  const categoryProfile = getCategoryProfile('accessory')
  const analysisEvent = {
    type: 'analysis-completed' as const,
    categoryProfile,
    productAnalyses: [{
      productId: 'product-1',
      sourceImages: [source],
      facts: [{ key: 'product_type', value: '发夹', source: 'image' as const, confidence: 'high' as const, evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }],
      observedVisuals: ['一对发夹'],
      uncertainties: [],
      forbiddenClaims: [],
      skuMetadata: [],
    }],
  }
  let analyzed: AgentTaskState
  let analysisRevisions: AgentTaskState[] | undefined
  if (options.sku) {
    const analyzedState = transitionAgentTask(grouped, analysisEvent, now, { storageKey })
    const proposal = proposeSkuPlan({ productId: 'product-1', categoryProfile, sourceImages: [source] })
    const proposedState = transitionAgentTask(analyzedState, { type: 'skus-proposed', productId: 'product-1', plan: proposal }, now, { storageKey })
    const categoryId = categoryProfile.publishSchema.skuClassification.categories[0]!.id
    const decisions: SkuConfirmationDecision[] = proposal.candidates.map((candidate, index) => index === 0
      ? {
          candidateKey: candidate.candidateKey,
          action: 'confirm',
          sourceImageId: candidate.proposedSourceImageIds[0]!,
          name: options.sku!.name,
          specs: options.sku!.specs,
          categoryId,
          attributeValues: options.sku!.attributeValues,
        }
      : { candidateKey: candidate.candidateKey, action: 'reject' })
    const plan = confirmSkuPlan({ plan: proposal, categoryProfile, sourceImages: [source], decisions, confirmationRevision: 1 })
    analyzed = transitionAgentTask(proposedState, { type: 'skus-confirmed', productId: 'product-1', plan }, now, { storageKey })
    analysisRevisions = [analyzedState, proposedState, analyzed]
  } else {
    analyzed = completeAnalysisForTest(grouped, analysisEvent, now, { storageKey })
  }
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(root, 'state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  if (analysisRevisions) {
    for (const revision of analysisRevisions) await store.save(revision)
  } else {
    await saveAnalysisForTest(store, analyzed)
  }
  const sampleTools = createAgentDirectionSampleTools({
    stateDirectory,
    storageKey,
    anchor,
    provider: sampleProvider(root),
    providerOutputRoot: root,
    workflowPath,
    outputDirectory: join(root, 'samples'),
    now: () => now,
  })
  const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'product-1' })
  assert.equal(sampled.phase, 'direction-selection')
  const sampledState = await store.load(analyzed.taskId)
  const preDelivery = sampledState
  const planned = planPublishReadyDeliveryForTest(sampledState, now, {
    storageKey,
    platform,
  })
  assert.ok(planned.delivery?.platform, 'platform delivery must be bound')
  await store.save(planned)
  const producer = async (context: Parameters<NonNullable<Parameters<typeof createAgentProductionTools>[0]['producer']>>[0]) => {
    const assets = await Promise.all(context.delivery!.products[0]!.imagePlan.items.map(async (item) => {
      const outputPath = join(root, 'production', context.taskId + '-' + item.id + '.png')
      mkdirSync(dirname(outputPath), { recursive: true })
      const bytes = await productPng(Math.min(item.width, 64), Math.min(item.height, 64), '#b8c4d8')
      writeFileSync(outputPath, bytes)
      return {
        assetId: item.id,
        productId: 'product-1',
        role: item.role,
        path: outputPath,
        hash: sha256(bytes),
        width: Math.min(item.width, 64),
        height: Math.min(item.height, 64),
      }
    }))
    return localProductionOutputForTest(assets, context.delivery)
  }
  const detailPageDirectory = join(root, 'published', 'detail-pages')
  const tools = createAgentProductionTools({
    stateDirectory,
    storageKey,
    anchor,
    requireDelivery: true,
    producer,
    reviewer: async (state) => {
      const pageReports = state.detailPages?.map((page) => ({
        productId: page.productId,
        pageHash: page.outputHash,
        status: 'passed' as const,
        issues: [],
        checkedAt: now,
        reviewer: 'vision-ai' as const,
      })) ?? []
      return {
        status: 'passed',
        assetReports: passedAssetReportsForTest(state, now),
        ...(state.detailPages ? { pageReports } : {}),
        checkedAt: now,
        reviewer: 'vision-ai',
      }
    },
    packageDirectory: join(root, 'packages'),
    detailPageDirectory,
    now: () => now,
  })
  const started = await tools.startAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: planned.revision })
  assert.equal(started.phase, 'production')
  return {
    root,
    store,
    anchor,
    stateDirectory,
    packageDirectory: join(root, 'packages'),
    detailPageDirectory,
    taskId: analyzed.taskId,
    preDelivery,
    started: await store.load(analyzed.taskId),
    producer,
    tools,
  }
}

function entry(entries: readonly StoredZipEntry[], name: string): StoredZipEntry {
  const found = entries.find((candidate) => candidate.name === name)
  assert.ok(found, 'missing package entry: ' + name)
  return found
}

async function createRawPlatformPackageState(root: string, productIds: readonly string[]): Promise<AgentTaskState> {
  mkdirSync(root, { recursive: true })
  const sourceBytes = await productPng(32, 32, '#eeeeee')
  const sourcePath = join(root, 'source.png')
  writeFileSync(sourcePath, sourceBytes)
  const sourceImages = [{ id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }]
  const groups = productIds.map((productId, index) => ({
    id: 'group-' + index,
    productId,
    sourceImageIds: ['source-1'],
    primaryImageId: 'source-1',
    status: 'grouped' as const,
  }))
  const products = []
  const assets = []
  const detailPages = []
  const pageReports = []
  const styleId = resolveStyle(undefined).id
  const moduleId = moduleForAssetRole('main-square')?.id ?? 'hero'
  for (const [index, productId] of productIds.entries()) {
    const assetId = 'asset-' + index
    const assetBytes = await productPng(32, 32, index === 0 ? '#aaaaaa' : '#bbbbbb')
    const assetPath = join(root, 'asset-' + index + '.png')
    writeFileSync(assetPath, assetBytes)
    const assetHash = sha256(assetBytes)
    const pageBytes = await productPng(800, 900, index === 0 ? '#cccccc' : '#dddddd')
    const pagePath = join(root, 'page-' + index + '.png')
    writeFileSync(pagePath, pageBytes)
    const outputHash = sha256(pageBytes)
    products.push({
      productId,
      copy: {},
      specifications: {},
      imagePlan: { mainCount: 1, detailCount: 0, items: [{ id: assetId, kind: 'main', role: 'main-square', sequence: 1 }] },
    })
    assets.push({ assetId, productId, role: 'main-square', path: assetPath, hash: assetHash, width: 32, height: 32 })
    const evidenceSections = [{
      order: 1,
      assetId,
      assetHash,
      role: 'main-square',
      moduleId,
      layoutId: 'hero-centered',
      height: 900,
      top: 0,
      contentHash: sha256('section:' + productId),
      facts: [],
      factHash: sha256('[]'),
    }]
    detailPages.push({
      schemaVersion: 1 as const,
      taskId: 'agent_task_' + 'a'.repeat(24),
      productId,
      productionAttempt: 1,
      sourceRevision: 1,
      sourceStateHash: sha256('production-state'),
      deliveryHash: '',
      platform: 'taobao',
      region: 'CN',
      language: 'zh-CN',
      styleId,
      styleSource: 'planned' as const,
      format: 'png' as const,
      fileBytes: pageBytes.length,
      width: 800,
      height: 900,
      outputPath: pagePath,
      outputHash,
      contentHash: computeDetailPageContentHash(evidenceSections),
      layout: {
        margin: 0,
        gap: 0,
        titleFontSize: 36,
        bodyFontSize: 22,
        safeArea: { left: 0, top: 0, right: 800, bottom: 900 },
      },
      sections: evidenceSections,
      createdAt: now,
    })
    pageReports.push({
      productId,
      pageHash: outputHash,
      status: 'passed' as const,
      issues: [],
      checkedAt: now,
      reviewer: 'vision-ai' as const,
    })
  }
  const delivery = {
    contractVersion: 1,
    createdAt: now,
    platform: { platform: 'taobao', region: 'CN', language: 'zh-CN' },
    products,
  }
  const deliveryHash = agentDeliveryHash(delivery as never)
  for (const page of detailPages) page.deliveryHash = deliveryHash
  const execution = {
    mode: 'local' as const,
    primaryProvider: 'comfyui' as const,
    routes: assets.map((asset) => ({
      assetId: asset.assetId,
      assetHash: asset.hash,
      providerId: 'comfyui' as const,
      attempts: ['comfyui' as const],
      fallbackUsed: false,
      cloudCalls: 0,
    })),
  }
  return {
    schemaVersion: 14,
    revision: 1,
    taskId: 'agent_task_' + 'a'.repeat(24),
    phase: 'packaging',
    groups,
    sourceImages,
    assets,
    productionAttempt: 1,
    productionRun: {
      taskId: 'agent_task_' + 'a'.repeat(24),
      attempt: 1,
      productIds: [...productIds],
      directions: {},
      sourceImages,
      groups,
      productAnalyses: [],
      categoryProfile: {},
      assets,
      execution,
    },
    review: { status: 'passed', assetIds: assets.map((asset) => asset.assetId), pageReports },
    delivery,
    detailPages,
  } as unknown as AgentTaskState
}

async function createRawPlatformPackageStateForCollision(root: string): Promise<AgentTaskState> {
  return createRawPlatformPackageState(root, ['product/a', 'product_a'])
}

function replaceEntry(entries: readonly StoredZipEntry[], name: string, data: Buffer): StoredZipEntry[] {
  return entries.map((candidate) => candidate.name === name ? { name, data } : candidate)
}

test('platform production composes detail pages, review covers exact hash, readiness binds them, and complete-v1 reuses frozen bytes/evidence', async (t) => {
  const fixture = await createPlatformFixture('full')
  const workflowDelivery = buildAgentDeliveryContract({
    createdAt: now,
    groups: fixture.preDelivery.groups,
    sourceImages: fixture.preDelivery.sourceImages,
    productAnalyses: fixture.preDelivery.productAnalyses,
    categoryProfile: fixture.preDelivery.categoryProfile!,
    selectedDirections: fixture.preDelivery.selectedDirections,
    skuPlans: fixture.preDelivery.skuPlans,
    productInputs: [{ productId: 'product-1' }],
  })
  assert.equal(workflowDelivery.platform, undefined)
  assert.ok(workflowDelivery.products[0]!.imagePlan.items.some((item) => item.workflowId !== undefined))
  assert.throws(() => transitionAgentTask(fixture.preDelivery, { type: 'delivery-planned', delivery: workflowDelivery }, now, { storageKey }), /explicit platform/)
  const staleAttemptDirectory = join(fixture.detailPageDirectory, fixture.taskId, 'attempts', '1', 'pages-stale')
  mkdirSync(staleAttemptDirectory, { recursive: true })
  writeFileSync(join(staleAttemptDirectory, 'orphan-marker'), 'preserve-unowned-orphan')
  const completed = await fixture.tools.completeAgentProduction.execute({ taskId: fixture.taskId, expectedRevision: fixture.started.revision })
  assert.equal(readFileSync(join(staleAttemptDirectory, 'orphan-marker'), 'utf8'), 'preserve-unowned-orphan')
  assert.equal(completed.phase, 'review')
  const reviewState = await fixture.store.load(fixture.taskId)
  assert.equal(reviewState.detailPages?.length, 1)
  const page = reviewState.detailPages![0]!
  assert.equal(page.taskId, fixture.taskId)
  assert.equal(page.productionAttempt, 1)
  assert.equal(page.sourceRevision, reviewState.revision - 1)
  assert.equal(page.deliveryHash, agentDeliveryHash(reviewState.delivery!))
  assert.equal(page.productId, 'product-1')
  assert.ok(page.outputPath.startsWith(join(fixture.detailPageDirectory, fixture.taskId)))
  assert.ok(page.outputPath.includes(join('attempts', String(page.productionAttempt))))
  assert.equal(sha256(await readFile(page.outputPath)), page.outputHash)
  assert.ok(page.sections.length > 0)

  const reviewed = await fixture.tools.reviewAgentAssets.execute({ taskId: fixture.taskId, expectedRevision: completed.revision })
  assert.equal(reviewed.phase, 'packaging')
  assert.equal(reviewed.reviewStatus, 'passed')
  const reviewedState = await fixture.store.load(fixture.taskId)
  assert.equal(reviewedState.review.pageReports?.length, 1)
  assert.equal(reviewedState.review.pageReports![0]!.productId, 'product-1')
  assert.equal(reviewedState.review.pageReports![0]!.pageHash, page.outputHash)
  assert.equal(reviewedState.review.pageReports![0]!.status, 'passed')
  assert.equal(reviewedState.detailPages![0]!.deliveryHash, agentDeliveryHash(reviewedState.delivery!))

  const readinessTool = createAgentReadinessTool({ stateDirectory: fixture.stateDirectory, storageKey, anchor: fixture.anchor, now: () => now })
  const ready = await readinessTool.execute({ taskId: fixture.taskId, expectedRevision: reviewed.revision })
  assert.equal(ready.readiness.status, 'publish-ready')
  assert.equal(ready.readiness.detailPageHashes?.['product-1'], page.outputHash)
  assert.doesNotThrow(() => verifyAgentPublishReadiness(ready.readiness, {
    delivery: reviewedState.delivery!,
    categoryProfile: reviewedState.categoryProfile!,
    review: {
      status: 'passed' as const,
      assetReports: reviewedState.review.assetReports,
      pageReports: reviewedState.review.pageReports,
    },
    productionAttempt: reviewedState.productionAttempt,
    assetHashes: Object.fromEntries(reviewedState.assets.map((asset) => [asset.assetId, asset.hash])),
    detailPages: reviewedState.detailPages,
    now,
  }))

  const baseReadinessInput = {
    delivery: reviewedState.delivery!,
    categoryProfile: reviewedState.categoryProfile!,
    review: {
      status: 'passed' as const,
      assetReports: reviewedState.review.assetReports,
      pageReports: reviewedState.review.pageReports,
    } as AgentPublishReadinessReview,
    productionAttempt: reviewedState.productionAttempt,
    assetHashes: Object.fromEntries(reviewedState.assets.map((asset) => [asset.assetId, asset.hash])),
    detailPages: reviewedState.detailPages,
    now,
  }
  const baseReadiness = buildAgentPublishReadiness(baseReadinessInput)
  const tamperedDetailPages = (mutate: (page: AgentDetailPageEvidence) => AgentDetailPageEvidence) => baseReadinessInput.detailPages!.map(mutate)
  assert.throws(() => buildAgentPublishReadiness({
    ...baseReadinessInput,
    detailPages: tamperedDetailPages((page) => ({ ...page, fileBytes: platformProfileMaxFileBytes(baseReadinessInput.delivery.platform!) + 1 })),
  }), /maxFileBytes/)
  assert.throws(() => buildAgentPublishReadiness({
    ...baseReadinessInput,
    detailPages: tamperedDetailPages((page) => ({ ...page, sections: page.sections.map((section, index) => index === 0 ? { ...section, order: 2 } : section) })),
  }), /order/)
  assert.throws(() => buildAgentPublishReadiness({
    ...baseReadinessInput,
    detailPages: tamperedDetailPages((page) => {
      const sections = page.sections.map((section, index) => index === 0 ? { ...section, moduleId: 'usage-scene', layoutId: 'scene-full-bleed' } : section)
      return { ...page, sections, contentHash: computeDetailPageContentHash(sections) }
    }),
  }), /module|layout/)
  assert.throws(() => buildAgentPublishReadiness({
    ...baseReadinessInput,
    detailPages: tamperedDetailPages((page) => ({ ...page, styleSource: 'planned' as const, styleId: 'warm-editorial' })),
  }), /style/)
  const { platform: _platform, ...platformlessDelivery } = reviewedState.delivery!
  assert.throws(() => buildAgentPublishReadiness({
    ...baseReadinessInput,
    delivery: platformlessDelivery as typeof reviewedState.delivery & object,
  }), /explicit delivery platform/)
  await assert.rejects(buildCompleteAgentPackageEntries({
    ...reviewedState,
    delivery: platformlessDelivery,
  } as unknown as AgentTaskState, now), /explicit delivery platform/)
  const changedHash = 'f'.repeat(64)
  const changedPages = reviewedState.detailPages!.map((item) => ({ ...item, outputHash: changedHash }))
  const changedReports = reviewedState.review.pageReports!.map((report) => ({ ...report, pageHash: changedHash }))
  assert.throws(() => verifyAgentPublishReadiness(baseReadiness, {
    ...baseReadinessInput,
    review: { ...baseReadinessInput.review, pageReports: changedReports },
    detailPages: changedPages,
  }), /evidenceHash/)
  const needsHumanReadiness = buildAgentPublishReadiness({
    ...baseReadinessInput,
    review: {
      ...baseReadinessInput.review,
      pageReports: reviewedState.review.pageReports!.map((report) => ({ ...report, status: 'needs-human' as const })),
    },
  })
  assert.equal(needsHumanReadiness.status, 'draft')
  assert.ok(needsHumanReadiness.blockers.some((blocker) => blocker.code === 'detail-page-review.needs-human' && blocker.field === 'product-1'))
  assert.notEqual(needsHumanReadiness.evidenceHash, baseReadiness.evidenceHash)

  const packaged = await fixture.tools.packageAgentAssets.execute({ taskId: fixture.taskId, expectedRevision: ready.revision })
  assert.equal(packaged.phase, 'completed')
  const completedState = await fixture.store.load(fixture.taskId)
  assert.ok(completedState.packageManifest?.artifacts?.evidence.some((artifact) => artifact.kind === 'detail-pages' && artifact.path === 'detail-pages.json'))
  assert.ok(completedState.packageManifest?.artifacts?.evidence.some((artifact) => artifact.kind === 'detail-pages' && artifact.path === 'detail-pages/product-1-detail-page.png'))
  assert.equal(completedState.packageManifest?.deliveryPlatform, 'taobao')
  const missingDetailEvidence = {
    ...completedState.packageManifest!,
    artifacts: {
      ...completedState.packageManifest!.artifacts!,
      evidence: completedState.packageManifest!.artifacts!.evidence.filter((artifact) => artifact.kind !== 'detail-pages'),
    },
  }
  assert.equal(agentPackageManifestSchema.safeParse(missingDetailEvidence).success, false)
  const legacyWithoutPlatformBinding = { ...missingDetailEvidence }
  delete (legacyWithoutPlatformBinding as { deliveryPlatform?: string }).deliveryPlatform
  assert.equal(agentPackageManifestSchema.safeParse(legacyWithoutPlatformBinding).success, true)
  const packagePath = completedState.packagePath!
  const packageEntries = new Map(readdirSync(packagePath, { recursive: true })
    .filter((name) => lstatSync(join(packagePath, String(name))).isFile())
    .map((name) => [String(name).split(sep).join('/'), readFileSync(join(packagePath, String(name)))]))
  const pageName = 'detail-pages/product-1-detail-page.png'
  assert.deepEqual(packageEntries.get(pageName), await readFile(page.outputPath))
  const manifest = JSON.parse(packageEntries.get('detail-pages.json')!.toString('utf8')) as {
    deliveryHash: string
    platform: { platform: string }
    products: Array<{ productId: string; path: string; outputHash: string; createdAt: string }>
  }
  assert.equal(manifest.deliveryHash, agentDeliveryHash(completedState.delivery!))
  assert.equal(manifest.platform.platform, 'taobao')
  assert.equal(manifest.products[0]!.productId, 'product-1')
  assert.equal(manifest.products[0]!.path, pageName)
  assert.equal(manifest.products[0]!.outputHash, page.outputHash)
  assert.equal(manifest.products[0]!.createdAt, page.createdAt)

  // Complete-v1 entries and verification are strict about page evidence, bytes, members and extras.
  const entries = await buildCompleteAgentPackageEntries(reviewedState, now)
  assert.equal(entries.some((item) => item.name === 'detail-pages.json'), true)
  assert.equal(entries.some((item) => item.name === pageName), true)
  verifyCompleteAgentPackageEntries(reviewedState, entries, now)
  await verifyCompleteAgentPackageEntriesAsync(reviewedState, entries, now)
  assert.throws(() => verifyCompleteAgentPackageEntries(reviewedState, replaceEntry(entries, pageName, Buffer.from('tampered')), now), /contents|detail page bytes/)
  assert.throws(() => verifyCompleteAgentPackageEntries(reviewedState, entries.filter((item) => item.name !== 'detail-pages.json'), now), /member set/)
  assert.throws(() => verifyCompleteAgentPackageEntries(reviewedState, entries.filter((item) => item.name !== pageName), now), /member set/)
  assert.throws(() => verifyCompleteAgentPackageEntries(reviewedState, [...entries, { name: 'detail-pages/extra-detail-page.png', data: Buffer.from('extra') }], now), /member set/)
  assert.throws(() => verifyCompleteAgentPackageEntries(reviewedState, replaceEntry(entries, 'detail-pages.json', Buffer.from('{}\n')), now), /contents|detail-pages\.json/)

  // Packaging copies frozen bytes and never recomposes: a changed page file is rejected, not regenerated.
  const originalPageBytes = await readFile(page.outputPath)
  writeFileSync(page.outputPath, await productPng(16, 16, '#ff0000'))
  await assert.rejects(buildCompleteAgentPackageEntries(reviewedState, now), /Frozen detail page bytes/)
  writeFileSync(page.outputPath, originalPageBytes)
  assert.equal(existsSync(page.outputPath), true)
  assert.equal(await fixture.store.load(fixture.taskId).then((state) => state.phase), 'completed')
})

test('multi-product platform packages keep unique detail-page members and reject sanitized file name collisions', async () => {
  const goodRoot = join(fixtureRoot, 'multi-good')
  const state = await createRawPlatformPackageState(goodRoot, ['product-1', 'product-2'])
  const entries = await buildCompleteAgentPackageEntries(state, now)
  const names = entries.map((item) => item.name)
  assert.equal(new Set(names).size, names.length)
  assert.equal(names.includes('detail-pages/product-1-detail-page.png'), true)
  assert.equal(names.includes('detail-pages/product-2-detail-page.png'), true)
  const manifest = JSON.parse(entry(entries, 'detail-pages.json').data.toString('utf8')) as { products: Array<{ productId: string; path: string }> }
  assert.deepEqual(manifest.products.map((product) => product.productId), ['product-1', 'product-2'])
  assert.equal(manifest.products[0]!.path, 'detail-pages/product-1-detail-page.png')
  assert.equal(manifest.products[1]!.path, 'detail-pages/product-2-detail-page.png')
  verifyCompleteAgentPackageEntries(state, entries, now)
  await verifyCompleteAgentPackageEntriesAsync(state, entries, now)

  const collisionRoot = join(fixtureRoot, 'multi-collision')
  const collisionState = await createRawPlatformPackageStateForCollision(collisionRoot)
  await assert.rejects(buildCompleteAgentPackageEntries(collisionState, now), /file name collision/)
  assert.throws(() => verifyCompleteAgentPackageEntries(collisionState, entries, now), /file name collision|member set|detail page/)
})

test('review reports exact page hash failures and aggregates detail-page needs-human with asset reports', async () => {
  const fixture = await createPlatformFixture('review')
  const run = await runAgentProduction(fixture.started, fixture.producer)
  assert.throws(
    () => transitionAgentTask(fixture.started, { type: 'production-completed', productionRun: run }, now, { storageKey }),
    /detail page evidence/,
  )
  const completed = await fixture.tools.completeAgentProduction.execute({ taskId: fixture.taskId, expectedRevision: fixture.started.revision })
  assert.equal(completed.phase, 'review')
  const state = await fixture.store.load(fixture.taskId)
  const page = state.detailPages![0]!
  const originalPageBytes = await readFile(page.outputPath)
  const structuralReports = await reviewAgentDetailPages(state, { now })
  assert.equal(structuralReports[0]!.status, 'needs-human')
  assert.equal(structuralReports[0]!.reviewer, 'local-rules')
  assert.equal(structuralReports[0]!.pageHash, page.outputHash)
  assert.equal(structuralReports[0]!.issues[0]!.code, 'detail-page-visual-review-required')

  writeFileSync(page.outputPath, await productPng(16, 16, '#ff0000'))
  await assert.rejects(fixture.store.load(fixture.taskId), /Detail page output hash/)
  const reports = await reviewAgentDetailPages(state, { now, reviewer: 'local-rules' })
  assert.equal(reports.length, 1)
  assert.equal(reports[0]!.productId, 'product-1')
  assert.equal(reports[0]!.pageHash, page.outputHash)
  assert.equal(reports[0]!.status, 'failed')
  assert.equal(reports[0]!.issues[0]!.code, 'detail-page-verification-failed')
  writeFileSync(page.outputPath, originalPageBytes)

  const assetReports = passedAssetReportsForTest(state, now)
  const pageReport = {
    productId: page.productId,
    pageHash: page.outputHash,
    status: 'needs-human' as const,
    issues: [{ severity: 'warning' as const, code: 'detail-page-manual-check', message: '需人工复核详情页' }],
    checkedAt: now,
    reviewer: 'local-rules' as const,
  }
  const forgedLocalPass = { ...pageReport, status: 'passed' as const, issues: [], reviewer: 'local-rules' as const }
  assert.throws(() => agentDetailPageReviewReportSchema.parse(forgedLocalPass), /vision-ai or human/)
  await assert.rejects(reviewAgentDetailPages(state, { now, reports: [forgedLocalPass] }), /vision-ai or human/)
  const forgedErrorPass = {
    ...pageReport,
    status: 'passed' as const,
    reviewer: 'vision-ai' as const,
    issues: [{ severity: 'error' as const, code: 'detail-page-visual-error', message: '页面文字溢出' }],
  }
  assert.throws(() => agentDetailPageReviewReportSchema.parse(forgedErrorPass), /cannot contain error issues/)
  await assert.rejects(reviewAgentDetailPages(state, { now, reports: [forgedErrorPass] }), /cannot contain error issues/)
  const visualReport = { ...pageReport, status: 'passed' as const, reviewer: 'vision-ai' as const, issues: [] }
  const visualReports = await reviewAgentDetailPages(state, { now, reports: [visualReport] })
  assert.equal(visualReports[0]!.status, 'passed')
  assert.equal(visualReports[0]!.reviewer, 'vision-ai')
  assert.equal(visualReports[0]!.pageHash, page.outputHash)
  assert.throws(() => transitionAgentTask(state, {
    type: 'review-completed',
    status: 'passed',
    assetReports,
    pageReports: [pageReport],
  }, now, { storageKey }), /Aggregate review status must match all asset reports and detail page reports/)
  assert.throws(() => transitionAgentTask(state, {
    type: 'review-completed',
    status: 'passed',
    assetReports,
    pageReports: [forgedLocalPass],
  }, now, { storageKey }), /vision-ai or human visual evidence/)
  assert.throws(() => transitionAgentTask(state, {
    type: 'review-completed',
    status: 'passed',
    assetReports,
    pageReports: [{ ...pageReport, status: 'passed', reviewer: 'vision-ai', pageHash: '0'.repeat(64) }],
  }, now, { storageKey }), /exact detail page hash/)
  const visualPassed = transitionAgentTask(state, {
    type: 'review-completed',
    status: 'passed',
    assetReports,
    pageReports: [visualReport],
  }, now, { storageKey })
  assert.equal(visualPassed.phase, 'packaging')
  assert.equal(visualPassed.review.pageReports?.[0]?.reviewer, 'vision-ai')
  assert.equal(visualPassed.review.pageReports?.[0]?.pageHash, page.outputHash)

  // Asset reviewer passing without explicit page visual reports must not pass the long page.
  const localTools = createAgentProductionTools({
    stateDirectory: fixture.stateDirectory,
    storageKey,
    anchor: fixture.anchor,
    requireDelivery: true,
    producer: fixture.producer,
    reviewer: async (reviewState) => ({
      status: 'passed',
      assetReports: passedAssetReportsForTest(reviewState, now),
      checkedAt: now,
      reviewer: 'local-rules',
    }),
    packageDirectory: fixture.packageDirectory,
    detailPageDirectory: fixture.detailPageDirectory,
    now: () => now,
  })
  const needsHumanReview = await localTools.reviewAgentAssets.execute({ taskId: fixture.taskId, expectedRevision: completed.revision })
  assert.equal(needsHumanReview.phase, 'failed')
  assert.equal(needsHumanReview.reviewStatus, 'needs-human')
  const needsHumanState = await fixture.store.load(fixture.taskId)
  assert.equal(needsHumanState.failure?.code, 'review-needs-human')
  assert.equal(needsHumanState.review.pageReports?.[0]?.status, 'needs-human')
  assert.equal(needsHumanState.review.pageReports?.[0]?.reviewer, 'local-rules')
})


test('Amazon detail pages use JPEG within maxFileBytes and stay reviewable and packageable', async () => {
  const amazon = resolvePlatformProfile({ platform: 'amazon', region: 'US' })
  const fixture = await createPlatformFixture('amazon-jpeg', amazon)
  const completed = await fixture.tools.completeAgentProduction.execute({ taskId: fixture.taskId, expectedRevision: fixture.started.revision })
  assert.equal(completed.phase, 'review')
  const state = await fixture.store.load(fixture.taskId)
  const page = state.detailPages![0]!
  assert.equal(page.format, 'jpeg')
  assert.equal(page.language, 'en-US')
  assert.match(page.outputPath, /\.jpg$/)
  assert.ok(page.fileBytes <= amazon.maxFileBytes)
  const pageBytes = readFileSync(page.outputPath)
  assert.ok(pageBytes[0] === 0xff && pageBytes[1] === 0xd8)
  assert.equal(pageBytes.length, page.fileBytes)
  assert.equal(page.sections[0]!.image?.fit, 'contain')
  assert.equal(page.sections[0]!.image?.crop, null)

  const reviewed = await fixture.tools.reviewAgentAssets.execute({ taskId: fixture.taskId, expectedRevision: completed.revision })
  assert.equal(reviewed.phase, 'packaging')
  const reviewedState = await fixture.store.load(fixture.taskId)
  const readinessTool = createAgentReadinessTool({ stateDirectory: fixture.stateDirectory, storageKey, anchor: fixture.anchor, now: () => now })
  const ready = await readinessTool.execute({ taskId: fixture.taskId, expectedRevision: reviewed.revision })
  assert.equal(ready.readiness.status, 'publish-ready')
  const packaged = await fixture.tools.packageAgentAssets.execute({ taskId: fixture.taskId, expectedRevision: ready.revision })
  assert.equal(packaged.phase, 'completed')
  const completeState = await fixture.store.load(fixture.taskId)
  const names = readdirSync(completeState.packagePath!, { recursive: true }).map(String)
  assert.ok(names.some((name) => name.endsWith('detail-page.jpg')))
})

test('detail page evidence binds content/facts/order and accepts an explicit style override consistently', async (t) => {
  const fixture = await createPlatformFixture('evidence-bind')
  const completed = await fixture.tools.completeAgentProduction.execute({ taskId: fixture.taskId, expectedRevision: fixture.started.revision })
  assert.equal(completed.phase, 'review')
  const state = await fixture.store.load(fixture.taskId)
  const profile = resolvePlatformProfile({ platform: 'taobao' })
  const outputPath = join(fixture.root, 'override-style.png')
  const evidence = await composeAgentDetailPage(state, 'product-1', {
    platform: profile,
    styleId: 'warm-editorial',
    outputPath,
    assets: state.assets,
  })
  assert.equal(evidence.styleId, 'warm-editorial')
  assert.equal((evidence as { styleSource?: string }).styleSource, 'override')
  assert.doesNotThrow(() => assertAgentDetailPageEvidence(state, evidence, state.assets))
  const first = evidence.sections[0]! as unknown as {
    contentHash?: string
    factHash?: string
    facts?: unknown[]
    order?: number
    image?: { fit?: string; crop?: unknown; sourceWidth?: number }
  }
  assert.match(first.contentHash ?? '', /^[a-f0-9]{64}$/)
  assert.match(first.factHash ?? '', /^[a-f0-9]{64}$/)
  assert.equal(first.order, 1)
  assert.equal(first.image?.fit, 'contain')
  assert.equal(first.image?.crop, null)
  assert.equal(typeof first.image?.sourceWidth, 'number')

  const changedContent = structuredClone(evidence) as unknown as { sections: Array<{ contentHash: string }> }
  changedContent.sections[0]!.contentHash = 'f'.repeat(64)
  assert.throws(() => assertAgentDetailPageEvidence(state, changedContent as never, state.assets), /content hash|contentHash/i)

  const changedOrder = structuredClone(evidence) as unknown as { sections: Array<{ order: number }> }
  changedOrder.sections[0]!.order = 99
  assert.throws(() => assertAgentDetailPageEvidence(state, changedOrder as never, state.assets), /order/i)
})

test('detail page planning and rendering preserve long titles, bodies, confirmed SKU values and all module facts', async () => {
  const longTitle = '布面与金属配件发夹，长标题完整保留，验证旧截断上限之后的尾部字符不再丢失，尾标T'
  const longBody = '这是一段较长的已确认卖点说明，用于验证规划层不会提前截断内容，渲染器会根据实际换行增加区块高度，并完整保留超过旧上限之后的尾部字符，尾标BODY-END'
  const material = '布面与金属配件，长规格说明需要完整保留并交给自适应排版器，确保旧上限之后的尾部字符完整展示，尾标M'
  const included = '发夹主体、收纳袋、说明卡，以及长规格说明需要完整保留的包装清单尾部内容，尾标INCLUDED-END'
  const longSkuName = '布面与金属配件长名称发夹，完整保留旧上限之后的SKU名称尾部字符，尾标NAME-END'
  const longSkuColor = '布面与金属配件组合配色，长规格说明需要完整保留并交给自适应排版器，尾标COLOR-END'
  const longSkuSize = '均码（约 8 cm，长规格说明需要完整保留并交给自适应排版器，尾标SIZE-END）'
  assert.ok([...longTitle].length > 34 && [...longTitle].length <= 60, 'title must pass the old 34-char truncation point')
  assert.ok([...longBody].length > 60, 'body must pass the old 60-char truncation point')
  assert.ok([...longSkuColor].length > 40 && [...longSkuSize].length > 40, 'SKU values must pass the old 40-char truncation point')
  const platform = resolvePlatformProfile({ platform: 'taobao' })
  const fixture = await createPlatformFixture('long-content', platform, {
    sku: { name: longSkuName, specs: { color: longSkuColor, size: longSkuSize }, attributeValues: { color: longSkuColor, size: longSkuSize } },
  })
  const pre = fixture.preDelivery
  const confirmedSku = pre.skuPlans['product-1']
  assert.equal(confirmedSku?.status, 'confirmed')
  assert.equal(confirmedSku?.records.length, 1)
  assert.deepEqual(confirmedSku?.records[0]?.specs, { color: longSkuColor, size: longSkuSize })
  const facts = {
    ...pre.productAnalyses[0]!,
    facts: [
      ...pre.productAnalyses[0]!.facts,
      { key: 'material', value: material, source: 'user' as const, confidence: 'high' as const, evidenceRefs: ['user:material'], requiresUserConfirmation: false },
      { key: 'included', value: included, source: 'user' as const, confidence: 'high' as const, evidenceRefs: ['user:included'], requiresUserConfirmation: false },
    ],
  }
  const profile = getCategoryProfile('accessory')
  const copyPlan = planSalesCopy({
    facts,
    profile,
    plan: {
      titles: [
        { kind: 'search', text: longTitle },
        { kind: 'conversion', text: '布面发夹 日常佩戴 长文案保留测试' },
        { kind: 'differentiation', text: '布面与金属配件 发夹细节说明测试' },
        { kind: 'conservative', text: '发夹 日常发饰 长内容回归验证' },
      ],
      sellingPoints: [
        { kind: 'fact', headline: '材质与结构', body: material + '；' + longBody, factKeys: ['material'] },
        { kind: 'specification', headline: '包装内容', body: '包装内含：' + included + '；' + longBody, factKeys: ['included'] },
      ],
    },
  })
  assert.equal(copyPlan.source, 'ai')
  const delivery = buildAgentDeliveryContract({
    createdAt: now,
    groups: pre.groups,
    sourceImages: pre.sourceImages,
    productAnalyses: [facts],
    categoryProfile: profile,
    selectedDirections: pre.selectedDirections,
    skuPlans: pre.skuPlans,
    platform,
    assetMatrix: { whiteBackground: 0, sellingPoint: 1, scene: 0, other: 3, generateListingCopy: true },
    modulePlans: {
      'product-1': [
        { category: 'selling-point', moduleId: 'selling-points', layoutId: 'point-left-copy', assetRole: 'selling-point', rationale: '用已确认卖点回答购买理由' },
        { category: 'other', moduleId: 'product-detail', layoutId: 'detail-callout', assetRole: 'detail-facts', rationale: '放大材质与结构细节' },
        { category: 'other', moduleId: 'sku-showcase', layoutId: 'sku-grid', assetRole: 'detail-story', rationale: '展示已确认的 SKU 规格' },
        { category: 'other', moduleId: 'spec-table', layoutId: 'spec-table-two-column', assetRole: 'detail-facts', rationale: '汇总已确认规格参数' },
      ],
    },
    copyPlans: { 'product-1': copyPlan },
  })
  const planned = transitionAgentTask(pre, { type: 'delivery-planned', delivery }, now, { storageKey })
  const plannedItems = planned.delivery!.products[0]!.imagePlan.items
  assert.deepEqual(plannedItems.map((item) => item.moduleId), ['selling-points', 'product-detail', 'sku-showcase', 'spec-table', 'hero'])
  const assets = await Promise.all(plannedItems.map(async (item, index) => {
    const assetPath = join(fixture.root, 'long-asset-' + item.id + '.png')
    const bytes = await productPng(64, 64, index % 2 === 0 ? '#d8c3a5' : '#b8c4d8')
    writeFileSync(assetPath, bytes)
    return {
      assetId: item.id,
      productId: 'product-1',
      role: item.role,
      path: assetPath,
      hash: sha256(bytes),
      width: 64,
      height: 64,
    }
  }))
  const sections = planDetailPageSections(planned, 'product-1', assets)
  const serialized = stableJson(sections)
  for (const value of [longTitle, longBody, longSkuName, longSkuColor, longSkuSize]) {
    assert.ok(serialized.includes(value), 'planned sections must retain the complete value ending with ' + value.slice(-10))
  }

  const heroSection = sections.find((section) => section.moduleId === 'hero')
  assert.ok(heroSection)
  assert.equal(heroSection.title, longTitle)
  assert.ok(heroSection.facts.some((fact) => fact.value === material))
  const sellingSection = sections.find((section) => section.moduleId === 'selling-points')
  assert.ok(sellingSection)
  assert.deepEqual(sellingSection.bullets, [material + '；' + longBody])
  const detailSection = sections.find((section) => section.moduleId === 'product-detail')
  assert.ok(detailSection)
  assert.equal(detailSection.layoutId, 'detail-callout')
  assert.equal(detailSection.table, undefined, 'detail-callout has no table slot, so product detail must render as bullets')
  const detailText = (detailSection.bullets ?? []).join('\n')
  for (const value of [material, included, longSkuColor, longSkuSize]) {
    assert.ok(detailText.includes(value), 'product-detail bullets must keep every fact: ' + value)
  }
  assert.ok(detailSection.facts.some((fact) => fact.value === material))
  assert.ok(detailSection.facts.some((fact) => fact.key === 'color' && fact.value === longSkuColor && fact.source === 'sku'))
  const skuSection = sections.find((section) => section.moduleId === 'sku-showcase')
  assert.ok(skuSection)
  assert.equal(skuSection.layoutId, 'sku-grid')
  assert.equal(skuSection.table?.[0]?.[0], longSkuName)
  assert.ok(skuSection.table?.[0]?.[1].includes(longSkuColor))
  assert.ok(skuSection.table?.[0]?.[1].includes(longSkuSize))
  const skuId = confirmedSku!.records[0]!.skuId
  assert.ok(skuSection.facts.some((fact) => fact.key === 'sku.name' && fact.value === longSkuName && fact.source === 'sku' && fact.evidenceRefs.includes('sku:' + skuId)))
  assert.ok(skuSection.facts.some((fact) => fact.key === 'color' && fact.value === longSkuColor && fact.source === 'sku' && fact.evidenceRefs.includes('sku:' + skuId)))
  assert.ok(skuSection.facts.some((fact) => fact.key === 'size' && fact.value === longSkuSize && fact.source === 'sku'))
  const specSection = sections.find((section) => section.moduleId === 'spec-table')
  assert.ok(specSection)
  assert.ok(specSection.table?.some(([label, value]) => label === '材质' && value === material))
  assert.ok(specSection.table?.some(([label, value]) => label === '包装内含' && value === included))
  assert.ok(specSection.table?.some(([label, value]) => label === '颜色' && value === longSkuColor))
  assert.ok(specSection.table?.some(([label, value]) => label === '尺寸' && value === longSkuSize))

  const evidence = await composeAgentDetailPage(planned, 'product-1', {
    platform,
    outputPath: join(fixture.root, 'long-content-detail-page.png'),
    assets,
    now: () => now,
  })
  assertAgentDetailPageEvidence(planned, evidence, assets)
  assert.equal(evidence.width, 800)
  assert.equal(evidence.sections.length, sections.length)
  const heroEvidence = evidence.sections.find((section) => section.moduleId === 'hero')
  const detailEvidence = evidence.sections.find((section) => section.moduleId === 'product-detail')
  const skuEvidence = evidence.sections.find((section) => section.moduleId === 'sku-showcase')
  const specEvidence = evidence.sections.find((section) => section.moduleId === 'spec-table')
  assert.ok(heroEvidence && heroEvidence.height > evidence.width, 'long title must grow the hero section instead of truncating')
  assert.ok(detailEvidence && detailEvidence.height > evidence.width, 'product-detail bullets must grow around complete facts')
  assert.ok(skuEvidence && skuEvidence.height > evidence.width, 'sku-showcase must grow around long SKU names and specs')
  assert.ok(specEvidence && specEvidence.height > evidence.width, 'spec-table must grow around long SKU values')
  const renderedBytes = await readFile(evidence.outputPath)
  assert.equal(renderedBytes.length, evidence.fileBytes)
  const renderedMetadata = await sharp(renderedBytes).metadata()
  assert.equal(renderedMetadata.width, evidence.width)
  assert.equal(renderedMetadata.height, evidence.height)
})

test('detail page planning merges delivery user facts and excludes prohibited claims', async () => {
  const fixture = await createPlatformFixture('merged-facts')
  const pre = fixture.preDelivery
  const delivery = buildAgentDeliveryContract({
    createdAt: now,
    groups: pre.groups,
    sourceImages: pre.sourceImages,
    productAnalyses: pre.productAnalyses,
    categoryProfile: pre.categoryProfile!,
    selectedDirections: pre.selectedDirections,
    skuPlans: pre.skuPlans,
    platform: resolvePlatformProfile({ platform: 'taobao' }),
    assetMatrix: { whiteBackground: 0, sellingPoint: 0, scene: 0, other: 1, generateListingCopy: false },
    modulePlans: {
      'product-1': [{ category: 'other', moduleId: 'spec-table', assetRole: 'detail-facts', layoutId: 'spec-table-two-column', rationale: '展示已确认规格' }],
    },
    productInputs: [{
      productId: 'product-1',
      userFacts: [
        { key: 'size', value: '12 cm', source: 'user', confidence: 'high', evidenceRefs: ['user:size'], requiresUserConfirmation: false },
        { key: 'capacity', value: '500 ml', source: 'user', confidence: 'high', evidenceRefs: ['user:capacity'], requiresUserConfirmation: false },
        { key: 'material', value: '认证材质', source: 'user', confidence: 'high', evidenceRefs: ['user:material'], requiresUserConfirmation: false },
      ],
    }],
  })
  const planned = transitionAgentTask(pre, { type: 'delivery-planned', delivery }, now, { storageKey })
  const assets = planned.delivery!.products[0]!.imagePlan.items.map((item) => ({
    assetId: item.id,
    productId: 'product-1',
    role: item.role,
    path: join(fixture.root, item.id + '.png'),
    hash: 'a'.repeat(64),
    width: 64,
    height: 64,
  }))
  const sections = planDetailPageSections(planned, 'product-1', assets)
  const visible = stableJson(sections.map((section) => ({
    title: section.title,
    subtitle: section.subtitle,
    bullets: section.bullets,
    table: section.table,
  })))
  const tables = stableJson(sections.map((section) => section.table).filter(Boolean))
  assert.match(tables, /500 ml/)
  assert.doesNotMatch(visible, /认证材质/)
  const specSection = sections.find((section) => section.moduleId === 'spec-table')
  assert.ok(specSection, 'spec-table section must be planned')
  assert.ok(specSection.facts.some((fact) => fact.key === 'capacity' && fact.value === '500 ml' && fact.source === 'user' && fact.evidenceRefs.includes('user:capacity')))
  assert.ok(!specSection.facts.some((fact) => fact.value.includes('认证材质')))

  const localized = planDetailPageSections(planned, 'product-1', assets, 'en-US').find((section) => section.moduleId === 'spec-table')!
  assert.equal(localized.title, 'Specifications')
  assert.equal(localized.subtitle, 'Only confirmed, verifiable details are shown')
  assert.ok(localized.table?.some(([label, value]) => label === 'Capacity' && value === '500 ml'))
})
