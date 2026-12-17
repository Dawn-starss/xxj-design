import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import sharp from 'sharp'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import type { GenerationRequest, GenerationResult, ImageProvider } from '../src/core/types.ts'
import { createAgentTaskState, transitionAgentTask, type AgentSourceImage } from '../src/agent/interaction.ts'
import { unresolvedDeliveryChecks } from '../src/agent/delivery.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { loadComfyWorkflow } from '../src/providers/comfyWorkflow.ts'
import { createAgentDirectionSampleTools } from '../src/tools/agentDirectionSamples.ts'
import { createAgentDeliveryTool } from '../src/tools/agentDelivery.ts'
import { completeAnalysisForTest, saveAnalysisForTest } from './agentSkuFixture.ts'

const now = '2026-12-12T00:00:00.000Z'
const storageKey = 'agent-delivery-preview-storage-key-at-least-32-chars'
const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-agent-delivery-preview-'))
const workflowPath = fileURLToPath(new URL('../workflows/comfyui/product-fidelity-v1.json', import.meta.url))
const workflow = await loadComfyWorkflow(workflowPath)
const workflowHash = sha256(stableJson(workflow))
after(() => rmSync(fixtureDir, { recursive: true, force: true }))

async function productPng(width: number, height: number, background: string): Promise<Buffer> {
  const productWidth = Math.round(width * 0.5)
  const productHeight = Math.round(height * 0.58)
  const product = await sharp({ create: { width: productWidth, height: productHeight, channels: 3, background: '#202124' } }).png().toBuffer()
  return sharp({ create: { width, height, channels: 3, background } }).composite([{ input: product, left: Math.floor((width - productWidth) / 2), top: Math.floor((height - productHeight) / 2) }]).removeAlpha().png().toBuffer()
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
        provenance: { inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))), promptVersion: workflow.meta.id, createdAt: now, executionId: 'preview-execution-' + sequence, requestHash: sha256(stableJson(request)), workflowHash, endpointOrigin: 'http://127.0.0.1:8188' },
      }
    },
  }
}

/** A task parked in direction selection, which is where delivery planning starts. */
async function sampledTask(label: string) {
  const sourcePath = join(fixtureDir, label + '-source.png')
  const png = await productPng(32, 32, '#ffffff')
  writeFileSync(sourcePath, png)
  const source: AgentSourceImage = { id: 'source-1', path: sourcePath, hash: sha256(png), width: 32, height: 32 }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }] }, now, { storageKey })
  const analyzed = completeAnalysisForTest(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: ['一对发夹'], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, label + '-state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, analyzed)
  const samples = createAgentDirectionSampleTools({ stateDirectory, storageKey, anchor, provider: sampleProvider(), providerOutputRoot: fixtureDir, workflowPath, outputDirectory: join(fixtureDir, label + '-samples'), now: () => now })
  const sampled = await samples.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'product-1' })
  return { anchor, stateDirectory, store, taskId: analyzed.taskId, revision: sampled.revision }
}

test('a delivery preview lists what a person must decide and signs only once those decisions exist', async () => {
  const { anchor, stateDirectory, store, taskId, revision } = await sampledTask('preview')
  const tool = createAgentDeliveryTool({ stateDirectory, storageKey, anchor, now: () => now })
  const preview = await tool.execute({ taskId, expectedRevision: revision, products: [{ productId: 'product-1' }], preview: true })
  if (!('preview' in preview)) throw new Error('expected a delivery preview')
  assert.equal(preview.preview, true)
  assert.equal(preview.revision, revision, 'a preview does not advance the task')
  assert.equal(preview.phase, 'direction-selection')
  const product = preview.products[0]!
  assert.ok(product.titleCandidates.length > 0, 'the preview must show the titles it generated')
  assert.ok(Array.isArray(product.sellingPointCandidates))
  const unresolved = product.unresolvedChecks.map((check) => check.code)
  assert.ok(unresolved.includes('title.selected'), 'an unselected title is a decision a person still owes')
  // audience is not marked required in the profile, but the publish preflight checks every
  // important attribute: leaving it open would freeze a plan that can never be publish-ready.
  assert.ok(unresolved.includes('attribute.audience'), 'a non-required important attribute still has to be settled before signing')
  assert.ok(unresolved.every((code) => !code.startsWith('asset.role.')), 'asset roles settle after production, not before signing')
  assert.equal((await store.load(taskId)).delivery, undefined, 'a preview must not sign anything')

  // Without the decisions the tool says what is missing instead of freezing a plan that could
  // never become publish-ready.
  await assert.rejects(
    tool.execute({ taskId, expectedRevision: revision, products: [{ productId: 'product-1' }] }),
    (error: unknown) => {
      assert.match(String((error as Error).message), /Delivery plan cannot be signed while checks still need a person/)
      for (const code of unresolved) assert.ok(String((error as Error).message).includes(code), 'the refusal names ' + code)
      return true
    },
  )
  assert.equal((await store.load(taskId)).delivery, undefined, 'a refused plan must not be signed')

  // Every attribute the preview lists has to be settled: the publish preflight checks all
  // important attributes, so a plan signed with one still open can never become publish-ready.
  const decisions = product.attributes
    .filter((attribute) => attribute.status !== 'confirmed')
    .map((attribute) => ({ key: attribute.key, status: 'confirmed' as const, value: '用户确认的' + attribute.label }))
  const logistics = Object.fromEntries(product.requiredLogisticsFields.map((field) => [field, '用户确认的' + field]))
  await assert.rejects(
    tool.execute({ taskId, expectedRevision: revision, products: [{ productId: 'product-1', selectedTitleCandidateId: 'title-not-generated', attributeDecisions: decisions, logistics }] }),
    /Selected title must reference a generated candidate; candidates: title_/,
    'an unknown title reports the ids the plan actually generated',
  )

  const signed = await tool.execute({ taskId, expectedRevision: revision, products: [{ productId: 'product-1', selectedTitleCandidateId: product.titleCandidates[0]!.id, attributeDecisions: decisions, logistics }], platform: { platform: 'taobao' }, copyPlanFallbackReasons: { 'product-1': 'session copy output did not match the contract' } })
  if ('preview' in signed) throw new Error('expected a signed delivery plan')
  assert.deepEqual(unresolvedDeliveryChecks(signed.delivery!), [])
  assert.equal(signed.delivery!.products[0]!.copy.selectedTitleCandidateId, product.titleCandidates[0]!.id)
  assert.equal(signed.delivery!.products[0]!.copy.strategy.copySource, 'fallback')
  assert.equal(signed.delivery!.products[0]!.copy.strategy.copyFallbackReason, 'session copy output did not match the contract')
  assert.equal(signed.nextAction, 'start-production')
  const cold = await new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor }).load(taskId)
  assert.equal(cold.delivery?.products[0]!.copy.selectedTitleCandidateId, product.titleCandidates[0]!.id)
})

test('accepting unresolved checks signs a plan that can never become publish-ready', async () => {
  const { anchor, stateDirectory, taskId, revision } = await sampledTask('accepted')
  const tool = createAgentDeliveryTool({ stateDirectory, storageKey, anchor, now: () => now })
  const signed = await tool.execute({ taskId, expectedRevision: revision, products: [{ productId: 'product-1' }], platform: { platform: 'taobao' }, acceptUnresolvedChecks: true })
  if ('preview' in signed) throw new Error('expected a signed delivery plan')
  assert.ok(unresolvedDeliveryChecks(signed.delivery!).length > 0)
  assert.equal(signed.deliverySummary?.checklistStatus, 'needs-human')
})

test('requirements refuse an unknown preferred style id while they can still be changed', async () => {
  const sourcePath = join(fixtureDir, 'requirements-source.png')
  const png = await productPng(32, 32, '#ffffff')
  writeFileSync(sourcePath, png)
  const initial = await createAgentTaskState({ sourceImages: [{ id: 'source-1', path: sourcePath, hash: sha256(png), width: 32, height: 32 }], now, storageKey })
  const requirements = {
    platform: 'taobao', audience: '成人通用', brandTone: '干净可信', scenes: ['商品主图'], priceBand: '中端', intendedUse: '商品页素材',
    restrictions: [], authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }, assumptions: [],
  }
  // Delivery planning is the first place the style used to be resolved, and by then
  // requirements can no longer be changed.
  assert.throws(
    () => transitionAgentTask(initial, { type: 'requirements-updated', requirements: { ...requirements, preferredStyleId: 'no-such-style' } }, now, { storageKey }),
    /Unknown preferred style id: no-such-style\. Known style ids: .*sharp-clean-editorial/,
  )
  const accepted = transitionAgentTask(initial, { type: 'requirements-updated', requirements: { ...requirements, preferredStyleId: 'warm-editorial' } }, now, { storageKey })
  assert.equal(accepted.requirements?.preferredStyleId, 'warm-editorial')
})
