import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import { buildPrompt, type PromptAIAdapter, type PromptBuildInput } from '../src/prompt/index.ts'
import { validatePromptFacts } from '../src/prompt/validation.ts'
import { planAssetWorkflowId } from '../src/agent/orchestrator.ts'
import type { AssetSpec, ProductFacts } from '../src/core/types.ts'

const fixedNow = () => new Date('2026-12-17T00:00:00.000Z')
const profile = getCategoryProfile('accessory')
const facts: ProductFacts = {
  productId: 'product-qwen',
  sourceImages: [{ id: 'source-qwen', path: 'source.png', hash: 'a'.repeat(64), width: 1024, height: 1024 }],
  facts: [],
  observedVisuals: [],
  uncertainties: [],
  forbiddenClaims: [],
  skuMetadata: [],
}
const asset: AssetSpec = {
  id: 'asset-qwen', kind: 'main', role: 'main-square', salesTask: '首屏识别',
  width: 1440, height: 1440, sourceImageId: 'source-qwen', requiredFacts: [], priority: 1,
  workflowId: 'qwen-image-2.1-direct-v1',
}

const GOOD_POSITIVE = '  以原图为唯一参考，保留商品  细节不变，在 柔和 自然光 下构图。 '
const GOOD_NEGATIVE = '  不要改变商品；不要添加文字、水印  或额外商品！ '

function input(overrides: Partial<AssetSpec> = {}): PromptBuildInput {
  return {
    productFacts: facts,
    categoryProfile: profile,
    assetSpec: { ...asset, ...overrides },
    provider: {
      id: 'comfyui',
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
    id: 'qwen-test-adapter',
    build: async () => ({
      positivePrompt: GOOD_POSITIVE,
      negativePrompt: GOOD_NEGATIVE,
      sceneBrief: '柔和自然光下的干净摄影台',
      lightingBrief: '左上方柔和自然光',
      compositionBrief: '商品居中留白',
      colorBrief: '中性浅色背景',
      controlHints: [],
      reasoningSummary: 'Qwen 中文自然语言提示词',
      ...patch,
    }),
  }
}

test('Qwen AI positive and negative reach the prompt unchanged with no local negative merge', async () => {
  const result = await buildPrompt(input(), { adapter: adapter({}), now: fixedNow })
  assert.equal(result.generation.mode, 'ai')
  assert.equal(result.prompt.positivePrompt, GOOD_POSITIVE)
  assert.equal(result.prompt.negativePrompt, GOOD_NEGATIVE)
  assert.equal(result.prompt.negativePrompt.includes('不要改变商品形态'), false)
  assert.equal(result.audit.prompt.positivePrompt, GOOD_POSITIVE)
  assert.equal(result.audit.prompt.negativePrompt, GOOD_NEGATIVE)
  assert.equal(result.validation.valid, true)
  assert.equal(result.generation.rejectedFields, undefined)
})

test('Qwen rejects empty, English and keyword-list prompts instead of falling back locally', async () => {
  await assert.rejects(buildPrompt(input(), { adapter: adapter({ positivePrompt: 'clean studio background, soft light' }), now: fixedNow }), /Qwen positive prompt.*Chinese natural language/)
  await assert.rejects(buildPrompt(input(), { adapter: adapter({ negativePrompt: '   ' }), now: fixedNow }), /Qwen negative prompt.*non-empty/)
  await assert.rejects(buildPrompt(input(), { adapter: adapter({ negativePrompt: '文字，水印，模糊' }), now: fixedNow }), /Qwen negative prompt.*keyword list/)
  await assert.rejects(buildPrompt(input(), { adapter: adapter({ negativePrompt: 'no text, watermark' }), now: fixedNow }), /Qwen negative prompt.*Chinese natural language/)
  await assert.rejects(buildPrompt(input(), { adapter: adapter({ positivePrompt: '保持 商品 clean studio background with soft lighting.' }), now: fixedNow }), /Qwen positive prompt.*Chinese natural language/)
})

test('Qwen prompt validation failures and adapter errors fail closed without local fallback', async () => {
  const failing: PromptAIAdapter = { id: 'failing', build: async () => { throw new Error('prompt model offline') } }
  await assert.rejects(buildPrompt(input(), { adapter: failing, now: fixedNow }), /prompt model offline/)
  await assert.rejects(buildPrompt(input(), { now: fixedNow }), /local prompt fallback is not allowed/)
  await assert.rejects(buildPrompt(input(), {
    adapter: adapter({ positivePrompt: '经过认证，品质保证。' }),
    now: fixedNow,
  }), /禁用宣称/)
})

test('validatePromptFacts flags Qwen prompt contracts separately per field', () => {
  const value = input()
  const prompt = {
    positivePrompt: 'clean studio',
    negativePrompt: '',
    subjectLocks: [],
    sceneBrief: 'x',
    lightingBrief: 'x',
    compositionBrief: 'x',
    colorBrief: 'x',
    controlHints: [],
    textExclusion: [],
    uncertaintyFlags: [],
    workflowRoute: 'comfyui-img2img' as const,
    confidence: 0.9,
    reasoningSummary: 'test',
  }
  const validation = validatePromptFacts(value, prompt, fixedNow())
  assert.equal(validation.valid, false)
  assert.ok(validation.issues.some((issue) => issue.code === 'QWEN_PROMPT_INVALID' && issue.field === 'positivePrompt'))
  assert.ok(validation.issues.some((issue) => issue.code === 'QWEN_PROMPT_INVALID' && issue.field === 'negativePrompt'))
})

test('orchestrator workflow resolution preserves Qwen pins and fails closed on scene/Sharp conflicts', () => {
  const qwenAsset = { role: 'main-square', workflowId: 'qwen-image-2.1-direct-v1' }
  assert.equal(planAssetWorkflowId(qwenAsset, { providerMode: 'comfyui', injectedProvider: false }), 'qwen-image-2.1-direct-v1')
  assert.equal(planAssetWorkflowId(qwenAsset, { providerMode: 'auto', injectedProvider: false }), 'qwen-image-2.1-direct-v1')
  assert.equal(planAssetWorkflowId(qwenAsset, { providerMode: 'sharp', injectedProvider: true }), 'qwen-image-2.1-direct-v1')
  assert.throws(() => planAssetWorkflowId(qwenAsset, { providerMode: 'sharp', injectedProvider: false }), /Sharp cannot execute/)
  assert.throws(() => planAssetWorkflowId({
    role: 'main-square',
    workflowId: 'qwen-image-2.1-direct-v1',
    sceneVariant: {
      key: 'v1', sceneId: 'neutral-studio', sceneDirection: 'x', lightingDirection: 'x',
      compositionId: 'center', compositionDirection: 'x', productScale: 0.5, denoise: 0.8,
    },
  }, { providerMode: 'comfyui', injectedProvider: false }), /cannot be combined with a scene/)
  assert.equal(planAssetWorkflowId({ role: 'main-square' }, { providerMode: 'comfyui', injectedProvider: false }), 'product-fidelity-v1')
})
