import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { getCategoryProfile } from '../src/category/profile.ts'
import type { ProductFacts } from '../src/core/types.ts'
import { openCollectionStore, type ProductSnapshotInput } from '../src/collection/index.ts'
import { openLearningStore } from '../src/learning/store.ts'
import {
  TOOL_DEFINITIONS, TOOL_NAMES, analyze_product, plan_assets, build_prompt,
  read_learning_context, select_workflow, run_generation, review_output,
  build_attribute_candidates, confirm_attributes, classify_skus, publish_preflight,
  collect_taobao, type GenerationRequest,
} from '../src/tools/index.ts'

const profile = getCategoryProfile('necklace')
const facts: ProductFacts = {
  productId: 'fixture-product',
  sourceImages: [{ id: 'source-1', path: '/tmp/source.png', hash: 'a'.repeat(64), width: 800, height: 1000 }],
  facts: [{ key: 'category', value: '项链', source: 'user', confidence: 'high', evidenceRefs: ['user'], requiresUserConfirmation: false }],
  observedVisuals: ['金色圆形吊坠'], uncertainties: ['材质未确认'], forbiddenClaims: ['纯银', '认证'], skuMetadata: [],
}

function snapshot(overrides: Partial<ProductSnapshotInput> = {}): ProductSnapshotInput {
  return {
    platform: 'taobao', platformProductId: 'item-1', title: '珍珠项链', capturedAt: '2026-12-01T00:00:00.000Z',
    mainImages: [], detailImages: [], skus: [], ...overrides,
  }
}

test('registry covers every named tool and preserves side-effect declarations', () => {
  assert.deepEqual(TOOL_NAMES, [
    'analyze_product', 'plan_assets', 'build_prompt', 'read_learning_context', 'select_workflow',
    'run_generation', 'review_output', 'build_attribute_candidates', 'confirm_attributes',
    'classify_skus', 'publish_preflight', 'record_feedback', 'collect_taobao',
  ])
  assert.equal(TOOL_DEFINITIONS.length, TOOL_NAMES.length)
  assert.equal(TOOL_DEFINITIONS.find((item) => item.name === 'run_generation')?.sideEffects, 'injected-side-effect')
  assert.equal(TOOL_DEFINITIONS.find((item) => item.name === 'collect_taobao')?.sideEffects, 'local-write')
  assert.equal(TOOL_DEFINITIONS.find((item) => item.name === 'build_prompt')?.sideEffects, 'local-write')
})

test('planning and prompt tools are deterministic pure wrappers', () => {
  const assets = plan_assets(facts, profile, { mainCount: 2, detailCount: 2 })
  assert.equal(assets.length, 5)
  assert.equal(assets.filter((asset) => asset.role === 'white-background').length, 1)
  assert.deepEqual(plan_assets(facts, profile, { mainCount: 2, detailCount: 2 }), assets)
  const prompt = build_prompt(assets[0]!, facts, profile)
  assert.equal(prompt.workflowRoute, 'sharp-layout')
  assert.ok(prompt.positivePrompt.length > 0)
})

test('build_prompt advanced entry uses the prompt engine and persists audit metadata', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-prompt-tool-'))
  const store = openLearningStore({ dataDir: dir })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const asset = plan_assets(facts, profile, { mainCount: 1, detailCount: 0 })[0]!
  const result = await build_prompt({
    productFacts: facts,
    categoryProfile: profile,
    assetSpec: asset,
    provider: {
      id: 'sharp',
      capabilities: {
        referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false,
        maxBatch: 1, supportedRatios: ['1:1'], localOnly: true,
      },
    },
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
    workflowVersion: 'tool-contract-v1',
  }, { store, now: () => new Date('2026-12-01T00:00:00.000Z') })
  assert.equal(result.generation.mode, 'local-rules')
  assert.equal(result.audit.assetId, asset.id)
  assert.equal(result.audit.workflowVersion, 'tool-contract-v1')
  assert.equal(result.validation.valid, false)
  assert.ok(result.validation.issues.some((issue) => issue.code === 'REQUIRED_FACT_MISSING'))
  assert.ok(result.prompt.uncertaintyFlags.some((flag) => flag.includes('AI 适配器未配置')))
  assert.equal(store.getPromptRun(result.audit.id)?.inputHash, result.audit.inputHash)
  assert.equal(store.getPromptAudit(result.audit.id)?.assetId, asset.id)
  assert.equal(store.listPromptAudits(result.audit.inputHash).length, 1)
})

test('analyze_product uses fresh cache without touching the image path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tools-'))
  const store = openCollectionStore({ dataDir: dir })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  store.ingestProductSnapshot(snapshot())
  const result = await analyze_product({
    store, platform: 'taobao', platformProductId: 'item-1', imagePath: '/definitely/missing.png',
    now: '2026-12-01T00:01:00.000Z', ttlSeconds: 60,
  })
  assert.equal(result.status, 'cache-hit')
  assert.equal(result.freshness.status, 'fresh')
  await assert.rejects(() => analyze_product({ imagePath: '' }), /imagePath is required/)
})

test('collect_taobao is cache-first and queues stale or missing offline refreshes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tools-'))
  const store = openCollectionStore({ dataDir: dir })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const missing = collect_taobao({ store, platformProductId: 'missing', now: '2026-12-01T00:00:00.000Z' })
  assert.equal(missing.status, 'blocked')
  if (missing.status === 'blocked') {
    const payload = JSON.parse(missing.queue.payloadJson) as Record<string, unknown>
    assert.equal(payload.platform, 'taobao')
    assert.equal(payload.platformProductId, 'missing')
    assert.equal(payload.reason, 'cache-missing')
    assert.equal(payload.offlineOnly, true)
  }
  const otherMissing = collect_taobao({ store, platformProductId: 'missing-2', now: '2026-12-01T00:00:00.000Z' })
  assert.equal(otherMissing.status, 'blocked')
  const ingested = collect_taobao({ store, platformProductId: 'item-1', now: '2026-12-01T00:00:00.000Z', offlineSnapshot: { title: '离线快照', mainImages: [], detailImages: [], skus: [], capturedAt: '2026-12-01T00:00:00.000Z' } })
  assert.equal(ingested.status, 'ingested')
  const fresh = collect_taobao({ store, platformProductId: 'item-1', now: '2026-12-01T00:00:10.000Z', ttlSeconds: 60 })
  assert.equal(fresh.status, 'cache-hit')
  const stale = collect_taobao({ store, platformProductId: 'item-1', now: '2026-12-02T00:00:00.000Z', ttlSeconds: 60 })
  assert.equal(stale.status, 'blocked')
  assert.equal(store.listCollectionQueue().length, 3)
})

test('workflow selection never silently falls back or probes a provider', () => {
  const assets = plan_assets(facts, profile, { mainCount: 1, detailCount: 0 })
  const asset = assets[0]!
  const prompt = build_prompt(asset, facts, profile)
  assert.equal(select_workflow({ assetSpec: asset, facts, profile }).provider, 'sharp')
  const comfy = select_workflow({ assetSpec: asset, facts, profile, prompt: { ...prompt, workflowRoute: 'comfyui-inpaint' } })
  assert.equal(comfy.ready, false)
  assert.equal(comfy.workflow, undefined)
  assert.equal(select_workflow({ assetSpec: asset, facts, profile, prompt: { ...prompt, workflowRoute: 'comfyui-inpaint' }, workflow: 'explicit.json' }).ready, true)
})

test('run_generation is blocked without injection and passes locked input to an injected runner', async () => {
  const assets = plan_assets(facts, profile, { mainCount: 1, detailCount: 0 })
  const assetSpec = assets[0]!
  const prompt = build_prompt(assetSpec, facts, profile)
  const workflow = select_workflow({ assetSpec, facts, profile })
  const blocked = await run_generation({ workflow, facts, assetSpec, prompt, outputPath: '/tmp/out.png' })
  assert.equal(blocked.status, 'blocked')
  let observed: GenerationRequest | undefined
  const succeeded = await run_generation({
    workflow, facts, assetSpec, prompt, outputPath: '/tmp/out.png',
    runner: async (request) => { observed = request; return { outputPath: '/tmp/out.png', provider: 'fake' } },
  })
  assert.equal(succeeded.status, 'succeeded')
  assert.equal(observed?.sourceImagePath, '/tmp/source.png')
  assert.equal(observed?.assetId, assetSpec.id)
  assert.deepEqual(observed?.prompt.subjectLocks, prompt.subjectLocks)
  const failed = await run_generation({ workflow, facts, assetSpec, prompt, outputPath: '/tmp/out.png', runner: async () => { throw new Error('offline runner failed') } })
  assert.deepEqual(failed, { status: 'failed', reason: 'offline runner failed' })
})

test('review_output delegates to local image review only', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-review-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const imagePath = join(dir, 'source.png')
  await sharp({ create: { width: 800, height: 1000, channels: 3, background: '#ffffff' } }).png().toFile(imagePath)
  const asset = plan_assets({ ...facts, sourceImages: [{ ...facts.sourceImages[0]!, path: imagePath }] }, profile, { mainCount: 1, detailCount: 0 })[0]!
  const report = await review_output(asset, imagePath)
  assert.ok(['passed', 'needs-human', 'failed'].includes(report.status))
})

test('attribute, SKU and preflight wrappers retain needs-human gates', () => {
  const candidates = build_attribute_candidates({ categoryProfile: profile, productFacts: facts })
  assert.ok(Array.isArray(candidates))
  assert.deepEqual(confirm_attributes(candidates), candidates)
  assert.deepEqual(classify_skus({ categoryProfile: profile, skuMetadata: [] }), [])
  const assets = plan_assets(facts, profile, { mainCount: 1, detailCount: 0 })
  const report = publish_preflight({ categoryProfile: profile, attributeCandidates: candidates, skuMetadata: [], skuClassifications: [], assets, reviews: [] })
  assert.equal(report.status, 'needs-human')
  assert.equal(report.canAutoPublish, false)
})

test('read_learning_context reads an isolated local learning store', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-learning-'))
  const store = openLearningStore({ dataDir: dir })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const context = read_learning_context(store, 'necklace')
  assert.ok(context)
})
