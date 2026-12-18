import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import type { GenerationRequest, GenerationResult, ImageProvider } from '../src/core/types.ts'
import { createAgentTaskState, getNextAgentTaskAction, transitionAgentTask, type AgentSourceImage, type AgentTaskState, type ProductGroup } from '../src/agent/interaction.ts'
import { createAgentFileCleanupToken, createAgentZipPackage, safelyRemoveAgentFile, type AgentFileCleanupToken } from '../src/agent/packageZip.ts'
import { createAgentPackageDirectory } from '../src/agent/packageDirectory.ts'
import { createAgentCompletePackage } from '../src/agent/packageDelivery.ts'
import { buildStoredZip, verifyAgentPackagePathSync } from '../src/agent/packageArchive.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { loadComfyWorkflow } from '../src/providers/comfyWorkflow.ts'
import { createAgentDirectionSampleTools } from '../src/tools/agentDirectionSamples.ts'
import { createAgentProductionTools } from '../src/tools/agentProduction.ts'
import { createAgentDeliveryTool } from '../src/tools/agentDelivery.ts'
import { agentDeliveryHash, buildAgentDeliveryContract, type AgentDeliveryImagePlanItem, type AgentDeliveryProductInput } from '../src/agent/delivery.ts'
import { planSalesCopy } from '../src/strategy/salesStrategy.ts'
import { completeAnalysisForTest, evaluateReadinessForTest, localProductionOutputForTest, passedAssetReportsForTest, planPublishReadyDeliveryForTest, saveAnalysisForTest, saveReadinessForTest } from './agentSkuFixture.ts'

const now = '2026-12-03T00:00:00.000Z'
const storageKey = 'agent-e2e-test-storage-key-at-least-32-chars'
const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-agent-e2e-'))
const workflowPath = fileURLToPath(new URL('../workflows/comfyui/product-fidelity-v1.json', import.meta.url))
const workflow = await loadComfyWorkflow(workflowPath)
const workflowHash = sha256(stableJson(workflow))
async function productPng(width: number, height: number, background: string): Promise<Buffer> {
  const productWidth = Math.round(width * 0.5)
  const productHeight = Math.round(height * 0.58)
  const product = await sharp({ create: { width: productWidth, height: productHeight, channels: 3, background: '#202124' } }).png().toBuffer()
  return sharp({ create: { width, height, channels: 3, background } }).composite([{ input: product, left: Math.floor((width - productWidth) / 2), top: Math.floor((height - productHeight) / 2) }]).removeAlpha().png().toBuffer()
}
const sourcePng = await productPng(32, 32, '#ffffff')
after(() => rmSync(fixtureDir, { recursive: true, force: true }))

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
function readStoredZip(bytes: Buffer): Map<string, Buffer> {
  assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50)
  const count = bytes.readUInt16LE(bytes.length - 12)
  const centralSize = bytes.readUInt32LE(bytes.length - 10)
  const centralOffset = bytes.readUInt32LE(bytes.length - 6)
  assert.equal(centralOffset + centralSize, bytes.length - 22)
  const entries = new Map<string, Buffer>()
  let cursor = centralOffset
  for (let index = 0; index < count; index += 1) {
    assert.equal(bytes.readUInt32LE(cursor), 0x02014b50)
    const crc = bytes.readUInt32LE(cursor + 16)
    const compressedSize = bytes.readUInt32LE(cursor + 20)
    assert.equal(bytes.readUInt16LE(cursor + 10), 0)
    const nameLength = bytes.readUInt16LE(cursor + 28)
    const extraLength = bytes.readUInt16LE(cursor + 30)
    const commentLength = bytes.readUInt16LE(cursor + 32)
    const localOffset = bytes.readUInt32LE(cursor + 42)
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    assert.equal(bytes.readUInt32LE(localOffset), 0x04034b50)
    const localNameLength = bytes.readUInt16LE(localOffset + 26)
    const localExtraLength = bytes.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const data = bytes.subarray(dataStart, dataStart + compressedSize)
    assert.equal(crc32(data), crc)
    entries.set(name, data)
    cursor += 46 + nameLength + extraLength + commentLength
  }
  assert.equal(cursor, centralOffset + centralSize)
  return entries
}

function sampleProvider(): ImageProvider {
  let sequence = 0
  return {
    id: 'comfyui',
    capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
    healthcheck: async () => ({ ok: true }),
    generate: async (request: GenerationRequest): Promise<GenerationResult> => {
      sequence += 1
      const outputPath = join(fixtureDir, 'direction-' + sequence + '.png')
      const bytes = await productPng(48, 48, sequence === 1 ? '#ffffff' : sequence === 2 ? '#f7f7f7' : '#f4f5f7')
      writeFileSync(outputPath, bytes)
      return {
        assetId: request.assetSpec.id, providerId: 'comfyui', workflowId: workflow.meta.id, seed: request.seed,
        outputPaths: [outputPath], editableLayers: [], usage: { attempts: 1, successes: 1, cloudCalls: 0 }, warnings: [],
        provenance: { inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))), promptVersion: workflow.meta.id, createdAt: now, executionId: 'e2e-execution-' + sequence, requestHash: sha256(stableJson(request)), workflowHash, endpointOrigin: 'http://127.0.0.1:8188' },
      }
    },
  }
}

test('stored ZIP timestamps are encoded in UTC', () => {
  const bytes = buildStoredZip([{ name: 'entry.txt', data: Buffer.from('value') }], '2026-12-03T00:00:00.000Z')
  assert.equal(bytes.readUInt16LE(10), 0)
  assert.equal(bytes.readUInt16LE(12), ((2026 - 1980) << 9) | (12 << 5) | 3)
})

test('agent closes the loop from grouped analysis to verified delivery folder and cold restore', async (t) => {
  const sourcePath = join(fixtureDir, 'source.png')
  writeFileSync(sourcePath, sourcePng)
  const source: AgentSourceImage = { id: 'source-1', path: sourcePath, hash: sha256(sourcePng), width: 32, height: 32 }
  const group: ProductGroup = { id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  const analyzed = completeAnalysisForTest(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: ['一对发夹'], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, 'state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, analyzed)

  const sampleTools = createAgentDirectionSampleTools({ stateDirectory, storageKey, anchor, provider: sampleProvider(), providerOutputRoot: fixtureDir, workflowPath, outputDirectory: join(fixtureDir, 'samples'), now: () => now })
  await assert.rejects(sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'product-1', provider: 'cloud' } as never), /Unrecognized key|strict/i)
  const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'product-1' })
  assert.equal(sampled.phase, 'direction-selection')
  assert.equal(sampled.selectedDirection && (sampled.selectedDirection as { status: string }).status, 'selected')

  let producedBytes: Buffer | undefined
  const productionTools = createAgentProductionTools({
    stateDirectory, storageKey, anchor, requireDelivery: false,
    producer: async (context) => {
      const outputPath = join(fixtureDir, 'production', context.taskId + '-hero.png')
      producedBytes = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#b8c4d8' } }).png().toBuffer()
      const { mkdirSync } = await import('node:fs')
      mkdirSync(join(fixtureDir, 'production'), { recursive: true })
      writeFileSync(outputPath, producedBytes)
      return [{ assetId: 'asset-hero-1', productId: 'product-1', role: 'hero', path: outputPath, hash: sha256(producedBytes), width: 64, height: 64 }]
    },
    reviewer: async (state) => {
      assert.equal(state.phase, 'review')
      assert.equal(state.assets.length, 1)
      return {
        status: 'passed',
        assetReports: state.assets.map((asset) => ({ assetId: asset.assetId, status: 'passed', issues: [], checkedAt: now, reviewer: 'local-rules' as const })),
      }
    },
    packageDirectory: join(fixtureDir, 'packages'),
    now: () => now,
  })
  await assert.rejects(productionTools.startAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision, status: 'passed' } as never), /Unrecognized key|strict/i)
  const started = await productionTools.startAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision })
  assert.equal(started.phase, 'production')
  const completed = await productionTools.completeAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: started.revision })
  assert.equal(completed.phase, 'review')
  assert.deepEqual(completed.assetIds, ['asset-hero-1'])
  const reviewed = await productionTools.reviewAgentAssets.execute({ taskId: analyzed.taskId, expectedRevision: completed.revision })
  assert.equal(reviewed.phase, 'packaging')
  assert.equal(reviewed.reviewStatus, 'passed')
  await assert.rejects(
    productionTools.packageAgentAssets.execute({ taskId: analyzed.taskId, expectedRevision: reviewed.revision }),
    /Packaging requires an evaluated publish readiness receipt/,
  )
  const cold = await new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor }).load(analyzed.taskId)
  assert.equal(cold.phase, 'packaging')
  assert.equal(cold.packageManifest, undefined)
  assert.equal(getNextAgentTaskAction(cold), 'evaluate-publish-readiness')

  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }))
})

test('delivery plan gates production and packages copy, specifications, SKU sources and dynamic images', async (t) => {
  const sourcePath = join(fixtureDir, 'delivery-source.png')
  writeFileSync(sourcePath, sourcePng)
  const source: AgentSourceImage = { id: 'source-1', path: sourcePath, hash: sha256(sourcePng), width: 32, height: 32 }
  const group: ProductGroup = { id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  const analyzed = completeAnalysisForTest(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: ['一对发夹'], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, 'delivery-state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, analyzed)
  const sampleTools = createAgentDirectionSampleTools({ stateDirectory, storageKey, anchor, provider: sampleProvider(), providerOutputRoot: fixtureDir, workflowPath, outputDirectory: join(fixtureDir, 'delivery-samples'), now: () => now })
  const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'product-1' })
  const deliveryTools = createAgentDeliveryTool({ stateDirectory, storageKey, anchor, now: () => now })
  const products: AgentDeliveryProductInput[] = [{
    productId: 'product-1',
    userFacts: [{ key: 'product_type', value: '发夹', source: 'user' as const, confidence: 'high' as const, evidenceRefs: ['user:delivery'], requiresUserConfirmation: false }],
    attributeDecisions: [
      { key: 'brand', status: 'confirmed', value: '示例品牌' },
      { key: 'material', status: 'confirmed', value: '合金' },
      { key: 'color', status: 'confirmed', value: '黑色' },
      { key: 'audience', status: 'confirmed', value: '通用' },
    ],
    logistics: { dispatchTime: '48小时内', dispatchLocation: '杭州', deliveryMethod: '快递', returnService: '七天无理由' },
  }]
  const aiCopyPlan = {
    titles: [
      { kind: 'search', text: '发夹 日常发饰' },
      { kind: 'conversion', text: '发夹 百搭发饰' },
      { kind: 'differentiation', text: '发夹 细节清晰' },
      { kind: 'conservative', text: '发夹' },
    ],
    sellingPoints: [
      { kind: 'fact', headline: '商品类型', body: '发夹', factKeys: ['product_type'] },
    ],
  }
  const plannedCopy = planSalesCopy({ facts: analyzed.productAnalyses[0]!, profile: analyzed.categoryProfile!, plan: aiCopyPlan })
  assert.equal(plannedCopy.source, 'ai')
  const draftDelivery = buildAgentDeliveryContract({ createdAt: now, groups: [group], sourceImages: [source], productAnalyses: analyzed.productAnalyses, categoryProfile: analyzed.categoryProfile!, selectedDirections: (await store.load(analyzed.taskId)).selectedDirections, skuPlans: analyzed.skuPlans, productInputs: products, copyPlans: { 'product-1': plannedCopy } })
  products[0]!.selectedTitleCandidateId = draftDelivery.products[0]!.copy.strategy.titleCandidates[0]!.id
  const gated = createAgentProductionTools({ stateDirectory, storageKey, anchor, producer: async () => [], reviewer: async () => ({ status: 'passed' }), packageDirectory: join(fixtureDir, 'gated-packages'), requireDelivery: true, now: () => now })
  await assert.rejects(gated.startAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision }), /signed delivery plan is required/)
  const defaultGated = createAgentProductionTools({ stateDirectory, storageKey, anchor, producer: async () => [], reviewer: async () => ({ status: 'passed' }), packageDirectory: join(fixtureDir, 'default-gated-packages'), now: () => now })
  await assert.rejects(defaultGated.startAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision }), /signed delivery plan is required/)
  await assert.rejects(defaultGated.completeAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision }), /signed delivery plan is required/)
  await assert.rejects(deliveryTools.execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision + 1, products }), /revision|changed/i)
  await assert.rejects(deliveryTools.execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision, products: [{ productId: 'product-1', userFacts: [{ key: 'material', value: '合金', source: 'inferred', confidence: 'high', evidenceRefs: [], requiresUserConfirmation: false }] }] }))
  const planned = await deliveryTools.execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision, products, copyPlans: { 'product-1': aiCopyPlan }, platform: { platform: 'taobao' } })
  if ('preview' in planned) throw new Error('expected a signed delivery plan')
  assert.equal(planned.phase, 'direction-selection')
  assert.equal(planned.copySources['product-1']?.source, 'ai')
  assert.deepEqual(planned.delivery!.products[0]!.copy.strategy.titleCandidates.map((item) => item.text), aiCopyPlan.titles.map((item) => item.text))
  assert.equal(planned.nextAction, 'start-production')
  assert.equal(planned.deliverySummary?.productCount, 1)
  assert.equal(planned.deliverySummary?.skuCount, 1)
  const delivery = planned.delivery!
  assert.ok(delivery.products[0]!.copy.strategy.titleCandidates.length > 0)
  assert.ok(delivery.products[0]!.specifications.attributes.length > 0)
  const confirmedSku = analyzed.skuPlans['product-1']!.records[0]!
  assert.deepEqual(delivery.products[0]!.skuSourceMap, [{ skuId: confirmedSku.skuId, sourceImageId: source.id, sourceHash: source.hash }])
  assert.deepEqual(delivery.products[0]!.specifications.skus[0]!.specs, confirmedSku.specs)
  assert.deepEqual(delivery.products[0]!.specifications.skuMatrix, analyzed.skuPlans['product-1']!.matrix)
  assert.ok(delivery.products[0]!.imagePlan.items.some((item) => item.kind === 'main'))
  assert.ok(delivery.products[0]!.imagePlan.items.some((item) => item.kind === 'detail'))
  assert.equal(agentDeliveryHash(delivery), sha256(stableJson(delivery)))
  const repeated = await deliveryTools.execute({ taskId: analyzed.taskId, expectedRevision: planned.revision, products, copyPlans: { 'product-1': aiCopyPlan }, platform: { platform: 'taobao' } })
  if ('preview' in repeated) throw new Error('expected an idempotent signed delivery plan')
  assert.equal(repeated.revision, planned.revision)
  assert.deepEqual(repeated.delivery, planned.delivery)
  const richer = buildAgentDeliveryContract({ createdAt: now, groups: [group], sourceImages: [source], productAnalyses: analyzed.productAnalyses, categoryProfile: analyzed.categoryProfile!, selectedDirections: (await store.load(analyzed.taskId)).selectedDirections, skuPlans: analyzed.skuPlans, productInputs: [{ productId: 'product-1', userFacts: [...(products[0]!.userFacts ?? []), { key: 'material', value: '合金', source: 'user', confidence: 'high', evidenceRefs: ['user:delivery'], requiresUserConfirmation: false }, { key: 'color', value: '黑色', source: 'user', confidence: 'high', evidenceRefs: ['user:delivery'], requiresUserConfirmation: false }] }] })
  assert.ok(richer.products[0]!.imagePlan.items.length > delivery.products[0]!.imagePlan.items.length, 'more confirmed facts must dynamically expand the image plan')
  const productionTools = createAgentProductionTools({
    stateDirectory, storageKey, anchor, requireDelivery: true,
    producer: async (context) => {
      const items = context.delivery!.products[0]!.imagePlan.items
      const assets = await Promise.all(items.map(async (item) => {
        const bytes = await sharp({ create: { width: item.width, height: item.height, channels: 3, background: '#d9dee8' } }).png().toBuffer()
        const path = join(fixtureDir, 'delivery-' + item.id + '.png')
        writeFileSync(path, bytes)
        return { assetId: item.id, productId: 'product-1', role: item.role, path, hash: sha256(bytes), width: item.width, height: item.height }
      }))
      return localProductionOutputForTest(assets, context.delivery)
    },
    reviewer: async (state) => {
      assert.equal(state.assets.length, delivery.products[0]!.imagePlan.items.length)
      return {
        status: 'passed',
        assetReports: passedAssetReportsForTest(state, now),
        ...(state.detailPages ? {
          pageReports: state.detailPages.map((page) => ({
            productId: page.productId,
            pageHash: page.outputHash,
            status: 'passed' as const,
            issues: [],
            checkedAt: now,
            reviewer: 'vision-ai' as const,
          })),
        } : {}),
        reviewer: 'vision-ai',
      }
    },
    packageDirectory: join(fixtureDir, 'delivery-packages'), now: () => now,
  })
  const started = await productionTools.startAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: planned.revision })
  assert.ok(started.deliverySummary)
  const completed = await productionTools.completeAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: started.revision })
  assert.equal(completed.assetIds?.length, delivery.products[0]!.imagePlan.items.length)
  assert.deepEqual(completed.deliverySummary, planned.deliverySummary)
  const reviewed = await productionTools.reviewAgentAssets.execute({ taskId: analyzed.taskId, expectedRevision: completed.revision })
  const ready = await saveReadinessForTest(store, await store.load(analyzed.taskId), now, { storageKey })
  assert.equal(ready.publishReadiness?.status, 'publish-ready')
  const packaged = await productionTools.packageAgentAssets.execute({ taskId: analyzed.taskId, expectedRevision: ready.revision })
  assert.equal(packaged.phase, 'completed')
  assert.ok(packaged.delivery)
  const cold = await new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor }).load(analyzed.taskId)
  assert.deepEqual(cold.delivery, packaged.delivery)
  assert.equal(cold.delivery!.products[0]!.generatedAssetIds.length, cold.assets.length)
  const entries = new Map(readdirSync(packaged.packagePath!, { recursive: true }).filter((name) => lstatSync(join(packaged.packagePath!, String(name))).isFile()).map((name) => [String(name).split(sep).join('/'), readFileSync(join(packaged.packagePath!, String(name)))]))
  assert.deepEqual(JSON.parse(entries.get('delivery.json')!.toString('utf8')), packaged.delivery)
  const contents = JSON.parse(entries.get('package-contents.json')!.toString('utf8'))
  assert.equal(contents.deliveryHash, agentDeliveryHash(packaged.delivery!))
  const sourceEntries = [...entries.entries()].filter(([name]) => name.startsWith('sources/'))
  assert.equal(sourceEntries.length, 1)
  assert.deepEqual(sourceEntries[0]![1], sourcePng)
  assert.deepEqual(JSON.parse(entries.get('sku-matrix.json')!.toString('utf8')), { contractVersion: 1, products: [{ productId: 'product-1', matrix: analyzed.skuPlans['product-1']!.matrix }] })
  assert.equal(entries.size, cold.assets.length + 11)
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }))
})

test('delivery rejects a producer that omits planned asset IDs', async (t) => {
  const sourcePath = join(fixtureDir, 'delivery-mismatch-source.png')
  writeFileSync(sourcePath, sourcePng)
  const source: AgentSourceImage = { id: 'source-1', path: sourcePath, hash: sha256(sourcePng), width: 32, height: 32 }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }] }, now, { storageKey })
  const analyzed = completeAnalysisForTest(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: ['一对发夹'], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, 'delivery-mismatch-state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  await store.save(initial); await store.save(grouped); await saveAnalysisForTest(store, analyzed)
  const samples = createAgentDirectionSampleTools({ stateDirectory, storageKey, anchor, provider: sampleProvider(), providerOutputRoot: fixtureDir, workflowPath, outputDirectory: join(fixtureDir, 'delivery-mismatch-samples'), now: () => now })
  const sampled = await samples.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'product-1' })
  const deliveryTools = createAgentDeliveryTool({ stateDirectory, storageKey, anchor, now: () => now })
  // This test only checks the producer contract, so it accepts a plan that is still missing
  // the title, attribute and logistics decisions a person would have to supply.
  const planned = await deliveryTools.execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision, products: [{ productId: 'product-1' }], platform: { platform: 'taobao' }, acceptUnresolvedChecks: true })
  if ('preview' in planned) throw new Error('expected a signed delivery plan')
  const outputPath = join(fixtureDir, 'wrong-delivery-asset.png')
  writeFileSync(outputPath, await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).png().toBuffer())
  const tools = createAgentProductionTools({ stateDirectory, storageKey, anchor, requireDelivery: true, producer: async () => [{ assetId: 'wrong-asset', productId: 'product-1', role: 'hero', path: outputPath, hash: sha256(readFileSync(outputPath)), width: 64, height: 64 }], reviewer: async () => ({ status: 'passed' }), packageDirectory: join(fixtureDir, 'mismatch-packages'), now: () => now })
  const started = await tools.startAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: planned.revision })
  await assert.rejects(tools.completeAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: started.revision }), /delivery|planned|asset/i)
  const unchanged = await store.load(analyzed.taskId)
  assert.equal(unchanged.phase, 'production')
  assert.equal(unchanged.assets.length, 0)
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }))
})

test('legacy ZIP helper rejects tampered assets and complete packaging adopts verified directories', async (t) => {
  const sourcePath = join(fixtureDir, 'zip-source.png')
  writeFileSync(sourcePath, sourcePng)
  const source: AgentSourceImage = { id: 'zip-source', path: sourcePath, hash: sha256(sourcePng), width: 32, height: 32 }
  const group: ProductGroup = { id: 'zip-group', productId: 'zip-product', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  const analyzed = completeAnalysisForTest(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'zip-product', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:zip-source'], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, 'zip-state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, analyzed)
  const sampleTools = createAgentDirectionSampleTools({ stateDirectory, storageKey, anchor, provider: sampleProvider(), providerOutputRoot: fixtureDir, workflowPath, outputDirectory: join(fixtureDir, 'zip-samples'), now: () => now })
  const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'zip-product' })
  const planned = planPublishReadyDeliveryForTest(await store.load(analyzed.taskId), now, { storageKey })
  await store.save(planned)
  const producedBytes = new Map<string, Buffer>()
  let cleanupPackagePath: string | undefined
  const productionTools = createAgentProductionTools({
    stateDirectory, storageKey, anchor, requireDelivery: false,
    producer: async (context) => {
      const assets = await Promise.all(planned.delivery!.products[0]!.imagePlan.items.map(async (item) => {
        const outputPath = join(fixtureDir, 'zip-production', analyzed.taskId + '-' + item.id + '.png')
        const bytes = await sharp({ create: { width: item.width, height: item.height, channels: 3, background: '#b8c4d8' } }).png().toBuffer()
        mkdirSync(join(fixtureDir, 'zip-production'), { recursive: true })
        writeFileSync(outputPath, bytes)
        producedBytes.set(item.id, bytes)
        return { assetId: item.id, productId: 'zip-product', role: item.role, path: outputPath, hash: sha256(bytes), width: item.width, height: item.height }
      }))
      return localProductionOutputForTest(assets, context.delivery)
    },
    reviewer: async (state) => ({ status: 'passed', assetReports: passedAssetReportsForTest(state, now) }),
    packageDirectory: join(fixtureDir, 'zip-packages'),
    cleanupPackage: async (path) => {
      if (path === cleanupPackagePath) throw new Error('injected-directory-unlink-failure')
      await fsPromises.rm(path, { recursive: true, force: true })
    },
    now: () => now,
  })
  const started = await productionTools.startAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: planned.revision })
  const completed = await productionTools.completeAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: started.revision })
  const reviewed = await productionTools.reviewAgentAssets.execute({ taskId: analyzed.taskId, expectedRevision: completed.revision })
  const packaging = await saveReadinessForTest(store, await store.load(analyzed.taskId), now, { storageKey })
  assert.equal(packaging.phase, 'packaging')

  const directoryPath = join(fixtureDir, 'delivery-folders', 'delivery')
  const directoryManifest = await createAgentPackageDirectory(packaging, directoryPath, now)
  assert.equal(directoryManifest.packageHash, verifyAgentPackagePathSync(packaging, directoryPath, now).hash)
  assert.equal(Object.hasOwn(directoryManifest, 'warnings'), false)
  const adoptedLater = await createAgentPackageDirectory(packaging, directoryPath, '2026-12-04T00:00:00.000Z')
  assert.equal(adoptedLater.packageHash, directoryManifest.packageHash)
  assert.equal(adoptedLater.createdAt, now)
  assert.equal(Object.hasOwn(adoptedLater, 'warnings'), false)
  assert.deepEqual(readdirSync(dirname(directoryPath)).filter((name) => name.startsWith('.delivery.tmp-')), [])
  const concurrentDirectoryPath = join(fixtureDir, 'delivery-folders', 'concurrent')
  const concurrentDirectories = await Promise.allSettled([
    createAgentPackageDirectory(packaging, concurrentDirectoryPath, now),
    createAgentPackageDirectory(packaging, concurrentDirectoryPath, now),
  ])
  assert.equal(concurrentDirectories.filter((result) => result.status === 'fulfilled').length, 2)
  assert.equal(concurrentDirectories[0].status === 'fulfilled' ? concurrentDirectories[0].value.packageHash : '', concurrentDirectories[1].status === 'fulfilled' ? concurrentDirectories[1].value.packageHash : '')

  const emptyDirectoryPath = join(fixtureDir, 'delivery-folders', 'existing-empty')
  mkdirSync(emptyDirectoryPath)
  await assert.rejects(createAgentPackageDirectory(packaging, emptyDirectoryPath, now))
  assert.deepEqual(readdirSync(emptyDirectoryPath), [])
  assert.deepEqual(readdirSync(dirname(emptyDirectoryPath)).filter((name) => name.startsWith('.existing-empty.tmp-')), [])

  const warningDirectoryPath = join(fixtureDir, 'delivery-folders', 'warning')
  await createAgentPackageDirectory(packaging, warningDirectoryPath, now)
  assert.deepEqual(readdirSync(dirname(warningDirectoryPath)).filter((name) => name.startsWith('.warning.tmp-')), [])
  const warningDirectory = await createAgentPackageDirectory(packaging, warningDirectoryPath, now, {
    removeDirectory: async (path) => {
      if (path.includes('.tmp-')) throw new Error('injected-directory-staging-cleanup-failure')
      await fsPromises.rm(path, { recursive: true, force: true })
    },
  })
  assert.match(warningDirectory.warnings?.join('\n') ?? '', /injected-directory-staging-cleanup-failure/)
  assert.equal(warningDirectory.packageHash, verifyAgentPackagePathSync(packaging, warningDirectoryPath, now).hash)

  const rollbackDirectoryPath = join(fixtureDir, 'delivery-folders', 'rollback')
  let destinationCleanupAttempted = false
  await assert.rejects(createAgentPackageDirectory(packaging, rollbackDirectoryPath, now, {
    onPublished: () => rmSync(rollbackDirectoryPath, { recursive: true, force: true }),
    removeDirectory: async (path) => {
      if (path === rollbackDirectoryPath) {
        destinationCleanupAttempted = true
        throw new Error('injected-directory-rollback-failure')
      }
      await fsPromises.rm(path, { recursive: true, force: true })
    },
  }), /ENOENT|does not exist|realpath/i)
  assert.equal(destinationCleanupAttempted, false)

  const symlinkDirectoryPath = join(fixtureDir, 'delivery-folders', 'linked')
  const symlinkTargetPath = join(fixtureDir, 'delivery-folders', 'target')
  mkdirSync(symlinkTargetPath, { recursive: true })
  symlinkSync(symlinkTargetPath, symlinkDirectoryPath, 'junction')
  await assert.rejects(createAgentPackageDirectory(packaging, symlinkDirectoryPath, now), (error: unknown) => {
    const messages = error instanceof AggregateError ? error.errors.map(String) : [String(error)]
    assert.ok(messages.some((message) => /symbolic link/i.test(message)), messages.join('\n'))
    return true
  })
  assert.throws(() => verifyAgentPackagePathSync(packaging, symlinkDirectoryPath, now), /symbolic link/i)

  const concurrentPath = join(fixtureDir, 'zip-packages', 'concurrent.zip')
  const concurrent = await Promise.allSettled([
    createAgentZipPackage(packaging, concurrentPath, now),
    createAgentZipPackage(packaging, concurrentPath, now),
  ])
  assert.equal(concurrent.filter((result) => result.status === 'fulfilled').length, 2)
  assert.equal(concurrent.filter((result) => result.status === 'rejected').length, 0)
  const manifests = concurrent.map((result) => result.status === 'fulfilled' ? result.value : undefined)
  assert.ok(manifests[0] && manifests[1])
  assert.equal(manifests[0]!.packageHash, manifests[1]!.packageHash)
  assert.equal(sha256(readFileSync(concurrentPath)), manifests[0]!.packageHash)
  rmSync(concurrentPath)
  const packagePath = join(fixtureDir, 'zip-packages', 'agent.zip')
  const assetPath = packaging.assets[0]!.path
  writeFileSync(assetPath, Buffer.from('tampered'))
  await assert.rejects(createAgentZipPackage(packaging, packagePath, now), /hash does not match/)
  assert.equal(existsSync(packagePath), false)
  writeFileSync(assetPath, producedBytes.get(packaging.assets[0]!.assetId)!)
  const manifest = await createAgentZipPackage(packaging, packagePath, now)
  assert.equal(manifest.packageHash, sha256(readFileSync(packagePath)))
  assert.equal(Object.hasOwn(manifest, 'warnings'), false, 'successful packages preserve the legacy manifest shape')
  const adopted = await createAgentZipPackage(packaging, packagePath, now)
  assert.equal(adopted.packageHash, manifest.packageHash)
  assert.equal(sha256(readFileSync(packagePath)), manifest.packageHash)

  const tokenPackagePath = join(fixtureDir, 'zip-packages', 'cleanup-token.zip')
  let fileToken: AgentFileCleanupToken | undefined
  await createAgentZipPackage(packaging, tokenPackagePath, now, (token) => { fileToken = token })
  assert.ok(fileToken)
  writeFileSync(tokenPackagePath, Buffer.from('tampered-after-publication'))
  await assert.rejects(safelyRemoveAgentFile(tokenPackagePath, fileToken), /changed after its cleanup token was issued/i)
  assert.equal(existsSync(tokenPackagePath), true)
  writeFileSync(tokenPackagePath, readFileSync(packagePath))
  fileToken = await createAgentFileCleanupToken(tokenPackagePath, fileToken.canonicalParent, 'Agent ZIP package destination')
  await safelyRemoveAgentFile(tokenPackagePath, fileToken)
  assert.equal(existsSync(tokenPackagePath), false)

  const warningPackagePath = join(fixtureDir, 'zip-packages', 'cleanup-warning.zip')
  const warningManifest = await createAgentZipPackage(packaging, warningPackagePath, now, undefined, async (path) => {
    if (path.endsWith('.tmp')) throw new Error('injected-temporary-cleanup-failure')
    await fsPromises.unlink(path)
  })
  assert.match(warningManifest.warnings?.join('\n') ?? '', /injected-temporary-cleanup-failure/)
  assert.equal(warningManifest.packageHash, sha256(readFileSync(warningPackagePath)))
  rmSync(warningPackagePath)

  const rollbackPackagePath = join(fixtureDir, 'zip-packages', 'rollback-failure.zip')
  await assert.rejects(createAgentZipPackage(packaging, rollbackPackagePath, now, () => {
    throw new Error('injected-post-publish-failure')
  }, async (path) => {
    if (path === rollbackPackagePath) throw new Error('injected-rollback-unlink-failure')
    await fsPromises.unlink(path)
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError, error instanceof Error ? error.stack : String(error))
    assert.match(String(error.errors[0]), /injected-post-publish-failure/)
    assert.match(String(error.errors[1]), /injected-rollback-unlink-failure/)
    return true
  })
  assert.equal(existsSync(rollbackPackagePath), true)
  rmSync(rollbackPackagePath, { force: true })

  const toolPackagePath = join(fixtureDir, 'zip-packages', analyzed.taskId)
  cleanupPackagePath = toolPackagePath
  const originalPackageLease = FileAgentTaskStateStore.prototype.withTaskLease
  FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
    taskId: string,
    work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    if (taskId === analyzed.taskId) throw new Error('injected-package-load-failure')
    return originalPackageLease.call(this, taskId, work) as Promise<T>
  }
  try {
    await assert.rejects(productionTools.packageAgentAssets.execute({ taskId: analyzed.taskId, expectedRevision: packaging.revision }), (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.match(String(error.errors[0]), /injected-package-load-failure/)
      assert.match(String(error.errors[1]), /injected-package-load-failure/)
      assert.equal(error.errors.length, 2)
      return true
    })
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalPackageLease
  }
  assert.equal(lstatSync(toolPackagePath).isDirectory(), true, 'failed folder cleanup must preserve the package for inspection')
  assert.equal(existsSync(toolPackagePath + '.zip'), false, 'directory-only delivery must not create a ZIP')
  assert.equal((await store.load(analyzed.taskId)).phase, 'packaging')
  rmSync(toolPackagePath, { recursive: true, force: true })

  mkdirSync(toolPackagePath)
  writeFileSync(join(toolPackagePath, 'unexpected.txt'), Buffer.from('not a package member'))
  await assert.rejects(productionTools.packageAgentAssets.execute({ taskId: analyzed.taskId, expectedRevision: packaging.revision }), /entries|directory/i)
  assert.equal(existsSync(toolPackagePath), true)
  assert.equal((await store.load(analyzed.taskId)).phase, 'packaging')
  rmSync(toolPackagePath, { recursive: true, force: true })

  const crashed = await createAgentCompletePackage(packaging, toolPackagePath, now)
  const recovered = await productionTools.packageAgentAssets.execute({ taskId: analyzed.taskId, expectedRevision: packaging.revision })
  assert.equal(recovered.phase, 'completed')
  assert.equal(recovered.packageFormat, 'complete-v1')
  assert.equal(recovered.packageHash, crashed.manifest.packageHash)
  assert.equal(recovered.packageArtifacts?.directory.treeHash, crashed.manifest.artifacts?.directory.treeHash)
  assert.equal(recovered.packageContentsHash, crashed.manifest.contentsHash)
  assert.equal(existsSync(toolPackagePath + '.zip'), false)
  assert.equal((await store.load(analyzed.taskId)).phase, 'completed')
  assert.equal(verifyAgentPackagePathSync(await store.load(analyzed.taskId), toolPackagePath, now, { revision: recovered.revision - 1, stateHash: crashed.manifest.baseStateHash }, true).hash, crashed.manifest.packageHash)
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }))
})

test('production completion does not commit when task state changes during generation', async (t) => {
  const sourcePath = join(fixtureDir, 'cas-source.png')
  writeFileSync(sourcePath, sourcePng)
  const source: AgentSourceImage = { id: 'cas-source', path: sourcePath, hash: sha256(sourcePng), width: 32, height: 32 }
  const group: ProductGroup = { id: 'cas-group', productId: 'cas-product', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  const analyzed = completeAnalysisForTest(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'cas-product', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:cas-source'], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, 'cas-production-state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, analyzed)
  const sampleTools = createAgentDirectionSampleTools({ stateDirectory, storageKey, anchor, provider: sampleProvider(), providerOutputRoot: fixtureDir, workflowPath, outputDirectory: join(fixtureDir, 'cas-production-samples'), now: () => now })
  const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'cas-product' })
  let changed = false
  const stagingOutputPath = join(fixtureDir, 'cas-production-staging.png')
  const finalOutputPath = join(fixtureDir, 'cas-production-output.png')
  const productionTools = createAgentProductionTools({
    stateDirectory, storageKey, anchor, requireDelivery: false,
    producer: async (context) => {
      const current = await store.load(context.taskId)
      if (!changed) {
        changed = true
        await store.save(transitionAgentTask(current, { type: 'failed', code: 'concurrent-change', message: 'state changed during production' }, now, { storageKey }))
      }
      const bytes = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#b8c4d8' } }).png().toBuffer()
      writeFileSync(stagingOutputPath, bytes)
      return [{ assetId: 'cas-asset', productId: 'cas-product', role: 'hero', path: stagingOutputPath, hash: sha256(bytes), width: 64, height: 64 }]
    },
    publishAssets: async (assets) => {
      renameSync(stagingOutputPath, finalOutputPath)
      return {
        assets: assets.map((asset) => ({ ...asset, path: finalOutputPath })),
        rollback: () => rmSync(finalOutputPath, { force: true }),
      }
    },
    discardAssets: async () => rmSync(stagingOutputPath, { force: true }),
    reviewer: async () => ({ status: 'passed' }),
    packageDirectory: join(fixtureDir, 'cas-production-packages'),
    now: () => now,
  })
  const started = await productionTools.startAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision })
  await assert.rejects(productionTools.completeAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: started.revision }), /changed while production assets were generated/)
  const cold = await store.load(analyzed.taskId)
  assert.equal(cold.phase, 'failed')
  assert.equal(cold.productionRun, undefined)
  assert.deepEqual(cold.assets, [])
  assert.equal(existsSync(finalOutputPath), false, 'uncommitted publication must be rolled back')
  assert.equal(existsSync(stagingOutputPath), false, 'staging output must be consumed or removed')
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }))
})


async function prepareProductionPublicationFixture(prefix: string) {
  const sourcePath = join(fixtureDir, prefix + '-source.png')
  writeFileSync(sourcePath, sourcePng)
  const source: AgentSourceImage = { id: prefix + '-source', path: sourcePath, hash: sha256(sourcePng), width: 32, height: 32 }
  const productId = prefix + '-product'
  const group: ProductGroup = { id: prefix + '-group', productId, sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  const analyzed = completeAnalysisForTest(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId, sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + source.id], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, prefix + '-state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, analyzed)
  const sampleTools = createAgentDirectionSampleTools({ stateDirectory, storageKey, anchor, provider: sampleProvider(), providerOutputRoot: fixtureDir, workflowPath, outputDirectory: join(fixtureDir, prefix + '-samples'), now: () => now })
  const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId })
  const planned = planPublishReadyDeliveryForTest(await store.load(analyzed.taskId), now, { storageKey })
  await store.save(planned)
  const outputDirectory = join(fixtureDir, prefix + '-output')
  const stagingPath = join(outputDirectory, 'staging', 'assets', prefix + '.png')
  const finalPath = join(outputDirectory, 'production', 'assets', prefix + '.png')
  return { analyzed, sampled, planned, storageKey, anchor, stateDirectory, store, outputDirectory, stagingPath, finalPath, productId }
}

async function writeProductionStaging(path: string, productId: string, item: AgentDeliveryImagePlanItem) {
  const bytes = await sharp({ create: { width: item.width, height: item.height, channels: 3, background: '#b8c4d8' } }).png().toBuffer()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes)
  return { assetId: item.id, productId, role: item.role, path, hash: sha256(bytes), width: item.width, height: item.height }
}

function packageMemberSnapshot(path: string): { name: string; hash: string }[] {
  return readdirSync(path, { recursive: true })
    .map((name) => String(name).split(sep).join('/'))
    .filter((name) => lstatSync(join(path, ...name.split('/'))).isFile())
    .sort()
    .map((name) => ({ name, hash: sha256(readFileSync(join(path, ...name.split('/')))) }))
}

test('unknown production commit status preserves the publication receipt', async (t) => {
  const fixture = await prepareProductionPublicationFixture('unknown-production')
  let commitCalls = 0
  let rollbackCalls = 0
  let discardCalls = 0
  const tools = createAgentProductionTools({
    stateDirectory: fixture.stateDirectory, storageKey: fixture.storageKey, anchor: fixture.anchor, requireDelivery: false,
    producer: async (context) => localProductionOutputForTest(await Promise.all(fixture.planned.delivery!.products[0]!.imagePlan.items.map((item) => writeProductionStaging(fixture.stagingPath.replace(/\.png$/, '-' + item.id + '.png'), fixture.productId, item))), context.delivery),
    publishAssets: async (assets) => {
      mkdirSync(join(fixture.outputDirectory, 'production'), { recursive: true })
      renameSync(dirname(fixture.stagingPath), join(fixture.outputDirectory, 'production', 'assets'))
      return { assets: assets.map((asset) => ({ ...asset, path: fixture.finalPath.replace(/\.png$/, '-' + asset.assetId + '.png') })), commit: () => { commitCalls += 1 }, rollback: () => { rollbackCalls += 1 } }
    },
    discardAssets: async () => { discardCalls += 1 },
    reviewer: async () => ({ status: 'passed' }),
    packageDirectory: join(fixtureDir, 'unknown-production-packages'), now: () => now,
  })
  const started = await tools.startAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: fixture.planned.revision })
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  let failRecoveryLease = false
  FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
    taskId: string,
    work: (state: AgentTaskState, saveLeased: (next: AgentTaskState) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    if (failRecoveryLease) throw new Error('injected-production-cold-read-failure')
    return originalLease.call(this, taskId, async (state, saveLeased) => work(state, async (next) => {
      await saveLeased(next)
      if (next.revision === started.revision + 1) {
        failRecoveryLease = true
        throw new Error('injected-production-post-save-failure')
      }
    })) as Promise<T>
  }
  try {
    await assert.rejects(tools.completeAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: started.revision }), (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.match(String(error.errors[0]), /injected-production-post-save-failure/)
      assert.match(String(error.errors[1]), /injected-production-cold-read-failure/)
      return true
    })
    assert.equal(existsSync(join(fixture.outputDirectory, 'production', 'assets')), true)
    assert.ok(readdirSync(join(fixture.outputDirectory, 'production', 'assets')).length > 0)
    assert.equal(commitCalls, 0)
    assert.equal(rollbackCalls, 0)
    assert.equal(discardCalls, 0)
    const cold = await originalLease.call(fixture.store, fixture.analyzed.taskId, async (state: AgentTaskState) => state) as AgentTaskState
    assert.equal(cold.phase, 'review')
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
  }
})

test('production rollback failure preserves the original CAS rejection reason', async (t) => {
  const fixture = await prepareProductionPublicationFixture('rollback-production')
  let commitCalls = 0
  let rollbackCalls = 0
  let discardCalls = 0
  const tools = createAgentProductionTools({
    stateDirectory: fixture.stateDirectory, storageKey: fixture.storageKey, anchor: fixture.anchor, requireDelivery: false,
    producer: async (context) => localProductionOutputForTest(await Promise.all(fixture.planned.delivery!.products[0]!.imagePlan.items.map((item) => writeProductionStaging(fixture.stagingPath.replace(/\.png$/, '-' + item.id + '.png'), fixture.productId, item))), context.delivery),
    publishAssets: async (assets) => {
      mkdirSync(join(fixture.outputDirectory, 'production'), { recursive: true })
      renameSync(dirname(fixture.stagingPath), join(fixture.outputDirectory, 'production', 'assets'))
      return { assets: assets.map((asset) => ({ ...asset, path: fixture.finalPath.replace(/\.png$/, '-' + asset.assetId + '.png') })), commit: () => { commitCalls += 1 }, rollback: () => { rollbackCalls += 1; throw new Error('injected-rollback-failure') } }
    },
    discardAssets: async () => { discardCalls += 1 },
    reviewer: async (state) => ({ status: 'passed', assetReports: passedAssetReportsForTest(state, now) }),
    packageDirectory: join(fixtureDir, 'rollback-production-packages'), now: () => now,
  })
  const started = await tools.startAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: fixture.planned.revision })
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
    taskId: string,
    work: (state: AgentTaskState, saveLeased: (next: AgentTaskState) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return originalLease.call(this, taskId, async (state, saveLeased) => work(state, async (next) => {
      if (next.revision === started.revision + 1) throw new Error('Agent task changed while production assets were generated; production was not committed')
      return saveLeased(next)
    })) as Promise<T>
  }
  try {
    await assert.rejects(tools.completeAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: started.revision }), (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.match(String(error.errors[0]), /changed while production assets were generated/)
      assert.match(String(error.errors[1]), /injected-rollback-failure/)
      return true
    })
    assert.equal(commitCalls, 0)
    assert.equal(rollbackCalls, 1)
    assert.equal(discardCalls, 0)
    assert.equal(existsSync(join(fixture.outputDirectory, 'production', 'assets')), true, 'a failed rollback must preserve published evidence')
    assert.ok(readdirSync(join(fixture.outputDirectory, 'production', 'assets')).length > 0)
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
  }
})


test('package pre-write save failure preserves the package and same-revision retry adopts it identically', async (t) => {
  const fixture = await prepareProductionPublicationFixture('package-pre-write')
  const packageRoot = join(fixtureDir, 'package-pre-write-packages')
  const packagePath = join(packageRoot, fixture.analyzed.taskId)
  let cleanupCalls = 0
  const tools = createAgentProductionTools({
    stateDirectory: fixture.stateDirectory, storageKey: fixture.storageKey, anchor: fixture.anchor, requireDelivery: false,
    producer: async (context) => localProductionOutputForTest(await Promise.all(fixture.planned.delivery!.products[0]!.imagePlan.items.map((item) => writeProductionStaging(fixture.stagingPath.replace(/\.png$/, '-' + item.id + '.png'), fixture.productId, item))), context.delivery),
    reviewer: async (state) => ({ status: 'passed', assetReports: passedAssetReportsForTest(state, now) }),
    packageDirectory: packageRoot,
    cleanupPackage: async (path) => {
      if (path === packagePath) {
        cleanupCalls += 1
        throw new Error('injected-package-cleanup-failure')
      }
      await fsPromises.rm(path, { recursive: true, force: true })
    },
    now: () => now,
  })
  const started = await tools.startAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: fixture.planned.revision })
  const completed = await tools.completeAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: started.revision })
  await tools.reviewAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: completed.revision })
  const packaging = await saveReadinessForTest(fixture.store, await fixture.store.load(fixture.analyzed.taskId), now, { storageKey: fixture.storageKey })
  const reviewed = packaging
  assert.equal(packaging.phase, 'packaging')

  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  const primaryError = new Error('injected-package-pre-write-save-failure')
  FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
    taskId: string,
    work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return originalLease.call(this, taskId, async (state, save) => work(state, async (next) => {
      if (next.revision === reviewed.revision + 1 && next.phase === 'completed') throw primaryError
      return save(next)
    })) as Promise<T>
  }
  try {
    await assert.rejects(tools.packageAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: reviewed.revision }), (error: unknown) => {
      assert.equal(error, primaryError, 'cleanup must not mask the primary pre-write save error')
      return true
    })
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
  }
  assert.equal(cleanupCalls, 0, 'a save attempt must preserve the published package for retry')
  assert.equal(lstatSync(packagePath).isDirectory(), true)
  assert.equal((await fixture.store.load(fixture.analyzed.taskId)).phase, 'packaging')
  const beforeMembers = packageMemberSnapshot(packagePath)
  const beforeHash = verifyAgentPackagePathSync(packaging, packagePath, now, undefined, true).hash
  assert.equal(beforeMembers.length, packaging.assets.length + (packaging.productionRun?.sourceImages.length ?? 0) + 8)

  const recovered = await tools.packageAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: reviewed.revision })
  assert.equal(recovered.phase, 'completed')
  assert.equal(recovered.revision, reviewed.revision + 1)
  assert.equal(recovered.packageHash, beforeHash)
  assert.deepEqual(packageMemberSnapshot(packagePath), beforeMembers)
  assert.deepEqual(readdirSync(packageRoot).sort(), [fixture.analyzed.taskId], 'retry must not create another package or leave staging')
  assert.equal(cleanupCalls, 0)
  const cold = await new FileAgentTaskStateStore({ directory: fixture.stateDirectory, storageKey: fixture.storageKey, anchor: fixture.anchor }).load(fixture.analyzed.taskId)
  assert.equal(cold.phase, 'completed')
  assert.equal(cold.packageManifest?.packageHash, beforeHash)
  t.after(() => rmSync(fixture.stateDirectory, { recursive: true, force: true }))
})

test('package post-write save throw conflicts on old revision and reloaded retry completes without repackaging', async (t) => {
  const fixture = await prepareProductionPublicationFixture('package-post-write')
  const packageRoot = join(fixtureDir, 'package-post-write-packages')
  const packagePath = join(packageRoot, fixture.analyzed.taskId)
  let cleanupCalls = 0
  const tools = createAgentProductionTools({
    stateDirectory: fixture.stateDirectory, storageKey: fixture.storageKey, anchor: fixture.anchor, requireDelivery: false,
    producer: async (context) => localProductionOutputForTest(await Promise.all(fixture.planned.delivery!.products[0]!.imagePlan.items.map((item) => writeProductionStaging(fixture.stagingPath.replace(/\.png$/, '-' + item.id + '.png'), fixture.productId, item))), context.delivery),
    reviewer: async (state) => ({ status: 'passed', assetReports: passedAssetReportsForTest(state, now) }),
    packageDirectory: packageRoot,
    cleanupPackage: async (path) => {
      if (path === packagePath) {
        cleanupCalls += 1
        throw new Error('injected-package-cleanup-failure')
      }
      await fsPromises.rm(path, { recursive: true, force: true })
    },
    now: () => now,
  })
  const started = await tools.startAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: fixture.planned.revision })
  const completed = await tools.completeAgentProduction.execute({ taskId: fixture.analyzed.taskId, expectedRevision: started.revision })
  await tools.reviewAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: completed.revision })
  const reviewed = await saveReadinessForTest(fixture.store, await fixture.store.load(fixture.analyzed.taskId), now, { storageKey: fixture.storageKey })

  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  const primaryError = new Error('injected-package-post-write-save-failure')
  FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
    taskId: string,
    work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return originalLease.call(this, taskId, async (state, save) => work(state, async (next) => {
      if (next.revision === reviewed.revision + 1 && next.phase === 'completed') {
        await save(next)
        throw primaryError
      }
      return save(next)
    })) as Promise<T>
  }
  try {
    await assert.rejects(tools.packageAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: reviewed.revision }), (error: unknown) => {
      assert.equal(error, primaryError, 'the original post-write save error must remain primary')
      return true
    })
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
  }
  assert.equal(cleanupCalls, 0, 'a committed package must not be cleaned up after an uncertain save result')
  const committed = await new FileAgentTaskStateStore({ directory: fixture.stateDirectory, storageKey: fixture.storageKey, anchor: fixture.anchor }).load(fixture.analyzed.taskId)
  assert.equal(committed.phase, 'completed')
  assert.equal(committed.revision, reviewed.revision + 1)
  const beforeMembers = packageMemberSnapshot(packagePath)
  const beforeHash = committed.packageManifest?.packageHash
  assert.ok(beforeHash)
  assert.equal(beforeMembers.length, committed.assets.length + (committed.productionRun?.sourceImages.length ?? 0) + 8)

  await assert.rejects(tools.packageAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: reviewed.revision }), /revision conflict/)
  const reloaded = await new FileAgentTaskStateStore({ directory: fixture.stateDirectory, storageKey: fixture.storageKey, anchor: fixture.anchor }).load(fixture.analyzed.taskId)
  const recoveryTools = createAgentProductionTools({
    stateDirectory: fixture.stateDirectory, storageKey: fixture.storageKey, anchor: fixture.anchor, requireDelivery: false,
    producer: async () => { throw new Error('completed package retry must not produce assets') },
    reviewer: async () => { throw new Error('completed package retry must not review assets') },
    packageDirectory: packageRoot,
    cleanupPackage: async (path) => {
      if (path === packagePath) {
        cleanupCalls += 1
        throw new Error('injected-package-cleanup-failure')
      }
      await fsPromises.rm(path, { recursive: true, force: true })
    },
    now: () => now,
  })
  const recovered = await recoveryTools.packageAgentAssets.execute({ taskId: fixture.analyzed.taskId, expectedRevision: reloaded.revision })
  assert.equal(recovered.phase, 'completed')
  assert.equal(recovered.revision, committed.revision)
  assert.equal(recovered.packageHash, beforeHash)
  assert.deepEqual(packageMemberSnapshot(packagePath), beforeMembers)
  assert.deepEqual(readdirSync(packageRoot).sort(), [fixture.analyzed.taskId], 'completed retry must not create another package or leave staging')
  assert.equal(cleanupCalls, 0)
  t.after(() => rmSync(fixture.stateDirectory, { recursive: true, force: true }))
})
