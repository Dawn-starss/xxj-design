import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import { buildStructuredPrompt } from '../src/prompt/builder.ts'
import {
  PRODUCT_PIXEL_LOCK,
  buildHardNegativeLocks,
  classifyPromptLocks,
  isUnconfirmedSensitiveUse,
} from '../src/prompt/locks.ts'
import { assembleComfyPrompts } from '../src/providers/comfyPromptAssembly.ts'
import type { AssetSpec, ProductFacts } from '../src/core/types.ts'

const profile = getCategoryProfile('necklace')
const facts: ProductFacts = {
  productId: 'product-1',
  sourceImages: [],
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

test('the four lock layers separate product, facts, scene and style', () => {
  const prompt = buildStructuredPrompt(asset, facts, profile)
  const layers = classifyPromptLocks(prompt, facts)
  assert.deepEqual(layers.product, [PRODUCT_PIXEL_LOCK])
  assert.deepEqual(layers.facts, ['材质: 银'])
  assert.deepEqual(layers.scene, [prompt.sceneBrief, prompt.lightingBrief, prompt.compositionBrief])
  assert.deepEqual(layers.style, [prompt.colorBrief])
})

test('hard locks become negative phrasing instead of positive prompt text', () => {
  const prompt = buildStructuredPrompt(asset, facts, profile)
  const negatives = buildHardNegativeLocks(prompt)
  assert.ok(negatives.some((line) => line.includes('Do not redraw')))
  assert.ok(negatives.some((line) => line.includes('Do not change 材质 away from 银')))
  const assembled = assembleComfyPrompts(prompt, false)
  assert.doesNotMatch(assembled.positive, /商品像素必须来自上传原图/)
  assert.doesNotMatch(assembled.positive, /材质: 银/)
  assert.doesNotMatch(assembled.positive, /用户文案/)
  assert.match(assembled.negative, /Do not redraw/)
  assert.match(assembled.negative, /Do not change 材质 away from 银/)
})

test('scene prompts keep the AI supplement and put hard locks in the negative', () => {
  const sceneAsset: AssetSpec = {
    ...asset,
    sceneVariant: {
      key: 'v1', sceneId: 'neutral-studio', sceneDirection: 'warm beige studio',
      lightingDirection: 'soft window light', compositionId: 'center', compositionDirection: 'centered',
      productScale: 0.7, denoise: 0.25,
    },
  }
  const prompt = buildStructuredPrompt(sceneAsset, facts, profile)
  const assembled = assembleComfyPrompts(prompt, true)
  assert.match(assembled.positive, /Bright high-key airy background only/)
  assert.doesNotMatch(assembled.positive, /商品像素必须来自上传原图/)
  assert.match(assembled.negative, /Do not redraw/)
  assert.match(assembled.negative, /changed pattern/)
})

test('scene assembly preserves an English AI negative and replaces a Chinese one for CLIP', () => {
  const sceneAsset: AssetSpec = {
    ...asset,
    sceneVariant: {
      key: 'v1', sceneId: 'neutral-studio', sceneDirection: 'warm beige studio',
      lightingDirection: 'soft window light', compositionId: 'center', compositionDirection: 'centered',
      productScale: 0.7, denoise: 0.25,
    },
  }
  const prompt = buildStructuredPrompt(sceneAsset, facts, profile)
  const english = assembleComfyPrompts({ ...prompt, negativePrompt: 'low quality, blurry' }, true)
  assert.match(english.negative, /low quality/)
  assert.match(english.negative, /Do not redraw/)
  const chinese = assembleComfyPrompts({ ...prompt, negativePrompt: '低清晰度，过暗' }, true)
  assert.doesNotMatch(chinese.negative, /[\u3400-\u9fff]/)
  assert.match(chinese.negative, /low quality/)
})

test('sensitive terms only block assertive uses; descriptive colour and negations pass', () => {
  assert.equal(isUnconfirmedSensitiveUse('纯银材质', '纯银'), true)
  assert.equal(isUnconfirmedSensitiveUse('不含皮革', '皮革'), false)
  assert.equal(isUnconfirmedSensitiveUse('银色光泽感', '银色'), false)
  assert.equal(isUnconfirmedSensitiveUse('材质是银色', '银色'), true)
  assert.equal(isUnconfirmedSensitiveUse('金色光线', '金色'), false)
  assert.equal(isUnconfirmedSensitiveUse('光线是金色', '金色'), false)
  assert.equal(isUnconfirmedSensitiveUse('主色是金色', '金色'), false)
  assert.equal(isUnconfirmedSensitiveUse('gold necklace', 'gold'), true)
  assert.equal(isUnconfirmedSensitiveUse('golden hour lighting', 'gold'), false)
  assert.equal(isUnconfirmedSensitiveUse('純銀材質', '纯银'), true)
})
