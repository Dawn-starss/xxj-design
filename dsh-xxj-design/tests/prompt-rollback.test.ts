import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import { buildPrompt, type PromptAIAdapter, type PromptBuildInput } from '../src/prompt/index.ts'
import type { AssetSpec, ProductFacts } from '../src/core/types.ts'

const fixedNow = () => new Date('2026-12-10T00:00:00.000Z')
const profile = getCategoryProfile('necklace')
const facts: ProductFacts = {
  productId: 'product-1',
  sourceImages: [{ id: 'source-1', path: 'source.png', hash: 'a'.repeat(64), width: 1440, height: 1440 }],
  facts: [
    { key: '材质', value: '银', source: 'user', confidence: 'high', evidenceRefs: ['answer:q1'], requiresUserConfirmation: false },
  ],
  observedVisuals: [],
  uncertainties: [],
  forbiddenClaims: [],
  skuMetadata: [],
}
const asset: AssetSpec = {
  id: 'asset-1', kind: 'main', role: 'main-square', salesTask: '首图识别',
  width: 1440, height: 1440, sourceImageId: 'source-1', headline: '轻盈项链', subline: '日常搭配',
  requiredFacts: ['材质'], priority: 1,
}

function input(overrides: Partial<AssetSpec> = {}): PromptBuildInput {
  return {
    productFacts: facts,
    categoryProfile: profile,
    assetSpec: { ...asset, ...overrides },
    userCopy: { headline: '轻盈项链', subline: '日常搭配' },
    provider: {
      id: 'local',
      capabilities: {
        referenceImages: true, imageToImage: true, maskInpaint: true, textRendering: false,
        maxBatch: 1, supportedRatios: ['1:1'], localOnly: true,
      },
    },
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
  }
}

function adapter(patch: Record<string, unknown>): PromptAIAdapter {
  return {
    id: 'd2-test-adapter',
    build: async () => ({
      positivePrompt: '轻盈项链 日常搭配，干净摄影台',
      negativePrompt: '',
      sceneBrief: 'AI 场景',
      lightingBrief: 'AI 光线',
      compositionBrief: 'AI 构图',
      colorBrief: 'AI 配色',
      controlHints: [],
      reasoningSummary: 'D2 test',
      ...patch,
    }),
  }
}

test('only the rejected positive field is rolled back while AI briefs survive', async () => {
  const result = await buildPrompt(input(), {
    adapter: adapter({ positivePrompt: '纯银材质' }), now: fixedNow,
  })
  assert.equal(result.generation.mode, 'ai')
  assert.ok(result.generation.rejectedFields?.some((item) => item.field === 'positivePrompt'))
  assert.ok(result.prompt.positivePrompt.includes('轻盈项链'), 'the local positive must restore user copy')
  assert.doesNotMatch(result.prompt.positivePrompt, /纯银/)
  assert.equal(result.prompt.sceneBrief, 'AI 场景')
  assert.equal(result.prompt.colorBrief, 'AI 配色')
  assert.equal(result.validation.valid, true)
  assert.ok(result.prompt.uncertaintyFlags.some((flag) => flag.includes('局部回退')))
})

test('a rejected colour brief does not discard a valid AI positive prompt', async () => {
  const result = await buildPrompt(input(), {
    adapter: adapter({ colorBrief: '纯银材质' }), now: fixedNow,
  })
  assert.equal(result.generation.mode, 'ai')
  assert.ok(result.generation.rejectedFields?.some((item) => item.field === 'colorBrief'))
  assert.match(result.prompt.positivePrompt, /干净摄影台/)
  assert.doesNotMatch(result.prompt.colorBrief, /纯银/)
  assert.equal(result.prompt.sceneBrief, 'AI 场景')
  assert.equal(result.validation.valid, true)
})

test('all descriptive fields rejected falls back to local rules with field evidence', async () => {
  const result = await buildPrompt(input(), {
    adapter: adapter({
      positivePrompt: '纯银材质',
      sceneBrief: '纯银',
      lightingBrief: '皮革',
      compositionBrief: '黄金',
      colorBrief: '纯金',
    }),
    now: fixedNow,
  })
  assert.equal(result.generation.mode, 'local-rules')
  assert.ok((result.generation.rejectedFields?.length ?? 0) >= 5)
  assert.match(result.generation.fallbackReason ?? '', /未通过|回退/)
  assert.equal(result.validation.valid, true)
  assert.ok(result.audit.lockLayers?.product.length)
  assert.ok(result.audit.lockLayers?.facts.length)
})

test('scene positives combine local briefs with the AI supplement', async () => {
  const result = await buildPrompt(input({
    sceneVariant: {
      key: 'v1', sceneId: 'neutral-studio', sceneDirection: 'warm beige studio',
      lightingDirection: 'soft window light', compositionId: 'center', compositionDirection: 'centered',
      productScale: 0.7, denoise: 0.25,
    },
  }), { adapter: adapter({ positivePrompt: 'AI_SCENE_SUPPLEMENT' }), now: fixedNow })
  assert.equal(result.generation.mode, 'ai')
  assert.match(result.prompt.positivePrompt, /AI_SCENE_SUPPLEMENT/)
  assert.match(result.prompt.positivePrompt, /warm beige studio/)
  assert.match(result.prompt.positivePrompt, /soft window light/)
  assert.match(result.prompt.positivePrompt, /centered/)
})

test('negative merges keep the local hard constraints and the AI supplement', async () => {
  const result = await buildPrompt(input(), {
    adapter: adapter({ negativePrompt: 'AI_NEGATIVE_SUPPLEMENT' }), now: fixedNow,
  })
  assert.equal(result.generation.mode, 'ai')
  assert.match(result.prompt.negativePrompt, /不要改变商品形态/)
  assert.match(result.prompt.negativePrompt, /AI_NEGATIVE_SUPPLEMENT/)
})
