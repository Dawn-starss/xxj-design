import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import { buildAgentDeliveryContract, type BuildAgentDeliveryInput } from '../src/agent/delivery.ts'
import { buildDirectionCandidates } from '../src/strategy/directionCandidates.ts'
import { planSalesCopy } from '../src/strategy/salesStrategy.ts'
import { resolvePlatformProfile } from '../src/strategy/platformProfile.ts'
import { buildPrompt, hashPromptInput } from '../src/prompt/index.ts'
import type { AssetSpec, ProductFacts } from '../src/core/types.ts'

const profile = getCategoryProfile('accessory')
const source = { id: 'source-1', path: 'fixture.png', hash: 'a'.repeat(64), width: 800, height: 800 }
const facts: ProductFacts = {
  productId: 'product-1',
  sourceImages: [{ id: 'source-1', path: 'fixture.png', hash: 'a'.repeat(64), width: 800, height: 800 }],
  facts: [
    { key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false },
    { key: 'material', value: '布面与金属配件', source: 'user', confidence: 'high', evidenceRefs: ['answer:q1'], requiresUserConfirmation: false },
  ],
  observedVisuals: ['一对发夹'],
  uncertainties: [],
  forbiddenClaims: [],
  skuMetadata: [],
}
const createdAt = '2026-12-10T00:00:00.000Z'
const groups = [{ productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1' }]

function directionCandidates() {
  return buildDirectionCandidates(facts, profile).candidates
}

function deliveryInput(overrides: Partial<BuildAgentDeliveryInput> = {}): BuildAgentDeliveryInput {
  const candidates = directionCandidates()
  const candidate = candidates.find((item) => item.directionId === 'warm-editorial')!
  return {
    createdAt,
    groups,
    sourceImages: [source],
    productAnalyses: [facts],
    categoryProfile: profile,
    selectedDirections: { 'product-1': { candidateId: candidate.id } },
    directionCandidates: { 'product-1': candidates },
    ...overrides,
  }
}

test('delivery writes the selected direction and its style onto every planned asset', () => {
  const delivery = buildAgentDeliveryContract(deliveryInput())
  const items = delivery.products[0]!.imagePlan.items
  assert.ok(items.length > 0)
  for (const item of items) {
    assert.equal(item.directionId, 'warm-editorial')
    assert.equal(item.styleDirectionId, 'warm-editorial')
  }
})

test('an explicit user style wins over the direction-derived style and unknown styles fail closed', () => {
  const overridden = buildAgentDeliveryContract(deliveryInput({ preferredStyleId: 'bright-commerce' }))
  for (const item of overridden.products[0]!.imagePlan.items) {
    assert.equal(item.styleDirectionId, 'bright-commerce')
    assert.equal(item.directionId, 'warm-editorial', 'the direction is not replaced by the style choice')
  }
  assert.throws(
    () => buildAgentDeliveryContract(deliveryInput({ preferredStyleId: 'no-such-style' })),
    /Unknown style id: no-such-style/,
  )
})

test('the asset matrix plans delivery slots when counts and platform are supplied', () => {
  const platform = resolvePlatformProfile({ platform: 'taobao' })
  const delivery = buildAgentDeliveryContract(deliveryInput({
    assetMatrix: { whiteBackground: 1, sellingPoint: 0, scene: 1, other: 1, generateListingCopy: true },
    platform,
    seed: 3,
  }))
  const items = delivery.products[0]!.imagePlan.items
  // white-background and detail-story come from the matrix; main-square is appended because
  // the category profile requires it and no matrix slot category produces it.
  assert.equal(items.length, 4)
  assert.deepEqual(items.map((item) => item.role), ['white-background', 'detail-story', 'detail-facts', 'main-square'])
  assert.deepEqual(items.map((item) => item.kind), ['main', 'detail', 'detail', 'main'])
  assert.deepEqual(items.map((item) => item.moduleId), ['hero', 'usage-scene', 'product-detail', 'hero'])
  assert.deepEqual(items.map((item) => item.layoutId), ['hero-centered', 'scene-full-bleed', 'detail-callout', 'hero-centered'])
  assert.equal(items[0]!.width, 800)
  assert.equal(items[0]!.height, 800)
  assert.equal(items[0]!.sceneVariant, undefined, 'white background must never carry a scene variant')
  for (const item of items) {
    assert.equal(item.directionId, 'warm-editorial')
    assert.equal(item.styleDirectionId, 'warm-editorial')
  }
})

test('required asset roles are counted against platform caps after matrix expansion', () => {
  const base = resolvePlatformProfile({ platform: 'taobao' })
  assert.throws(() => buildAgentDeliveryContract(deliveryInput({
    assetMatrix: { whiteBackground: 1, sellingPoint: 1, scene: 0, other: 0, generateListingCopy: true },
    platform: { ...base, mainImageMax: 2 },
  })), /after required roles were added/)
  assert.throws(() => buildAgentDeliveryContract(deliveryInput({
    assetMatrix: { whiteBackground: 0, sellingPoint: 0, scene: 0, other: 1, generateListingCopy: true },
    platform: { ...base, detailImageMax: 1 },
  })), /Planned detail image count 2 exceeds the platform maximum 1 after required roles were added/)
})

test('role-plan fallback honours platform sizes and caps when no asset matrix is supplied', () => {
  const amazon = resolvePlatformProfile({ platform: 'amazon', region: 'US' })
  const delivery = buildAgentDeliveryContract(deliveryInput({ platform: amazon }))
  const items = delivery.products[0]!.imagePlan.items
  const white = items.find((item) => item.role === 'white-background')
  assert.equal(white?.width, amazon.whiteBackgroundSize)
  assert.equal(white?.height, amazon.whiteBackgroundSize)
  const main = items.find((item) => item.role === 'main-square')
  assert.equal(main?.width, 1600)
  assert.equal(main?.height, 1600)
  assert.ok(items.filter((item) => item.kind === 'detail').every((item) => item.width >= amazon.detailMinWidth))

  const base = resolvePlatformProfile({ platform: 'taobao' })
  assert.throws(() => buildAgentDeliveryContract(deliveryInput({
    platform: { ...base, mainImageMax: 2 },
  })), /Planned main image count 3 exceeds the platform maximum 2 after required roles were added/)
  assert.throws(() => buildAgentDeliveryContract(deliveryInput({
    platform: { ...base, detailImageMax: 1 },
    productAnalyses: [{
      ...facts,
      facts: [
        ...facts.facts,
        { key: 'size', value: '约 6 cm', source: 'user', confidence: 'high', evidenceRefs: ['answer:q2'], requiresUserConfirmation: false },
        { key: 'craft', value: '手工', source: 'user', confidence: 'high', evidenceRefs: ['answer:q3'], requiresUserConfirmation: false },
        { key: 'included', value: '收纳袋', source: 'user', confidence: 'high', evidenceRefs: ['answer:q4'], requiresUserConfirmation: false },
        { key: 'weight', value: '20 g', source: 'user', confidence: 'high', evidenceRefs: ['answer:q5'], requiresUserConfirmation: false },
      ],
    }],
  })), /Planned detail image count 2 exceeds the platform maximum 1 after required roles were added/)
})

test('a required white-background role added by the matrix stays a main white-background asset', () => {
  const platform = resolvePlatformProfile({ platform: 'taobao' })
  const profileWithRequiredWhite = {
    ...profile,
    publishSchema: { ...profile.publishSchema, requiredAssetRoles: [...profile.publishSchema.requiredAssetRoles, 'white-background'] },
  }
  const delivery = buildAgentDeliveryContract(deliveryInput({
    categoryProfile: profileWithRequiredWhite,
    assetMatrix: { whiteBackground: 0, sellingPoint: 0, scene: 0, other: 1, generateListingCopy: false },
    platform,
  }))
  const items = delivery.products[0]!.imagePlan.items
  const white = items.find((item) => item.role === 'white-background')
  assert.ok(white, 'required white-background role must be planned')
  assert.equal(white.kind, 'main')
  assert.equal(white.width, 800)
  assert.equal(white.height, 800)
  assert.equal(white.processingRoute, 'white-background-composite')
  assert.equal(white.workflowId, undefined)
})

test('the asset matrix refuses to plan without an explicit platform', () => {
  assert.throws(
    () => buildAgentDeliveryContract(deliveryInput({
      assetMatrix: { whiteBackground: 1, sellingPoint: 0, scene: 0, other: 0, generateListingCopy: true },
    })),
    /requires an explicit platform profile/,
  )
})

test('a deterministic copy fallback keeps its source and adapter error in the signed delivery strategy', () => {
  const planned = planSalesCopy({ facts, profile, fallbackReason: 'Copy response used an unsupported title field' })
  const delivery = buildAgentDeliveryContract(deliveryInput({ copyPlans: { 'product-1': planned } }))
  const strategy = delivery.products[0]!.copy.strategy
  assert.equal(strategy.copySource, 'fallback')
  assert.equal(strategy.copyFallbackReason, 'Copy response used an unsupported title field')
})

test('an AI copy plan replaces the deterministic titles and selling points in the signed delivery', () => {
  const planned = planSalesCopy({
    facts,
    profile,
    plan: {
      titles: [
        { kind: 'search', text: '发夹 布面与金属配件' },
        { kind: 'conversion', text: '布面发夹 日常百搭' },
        { kind: 'differentiation', text: '布面与金属配件 发夹细节' },
        { kind: 'conservative', text: '发夹 日常发饰' },
      ],
      sellingPoints: [
        { kind: 'fact', headline: '材质', body: '布面与金属配件', factKeys: ['material'] },
        { kind: 'detail', headline: '商品类型', body: '发夹，日常佩戴', factKeys: ['product_type'] },
      ],
    },
  })
  assert.equal(planned.source, 'ai')
  const delivery = buildAgentDeliveryContract(deliveryInput({ copyPlans: { 'product-1': planned } }))
  const strategy = delivery.products[0]!.copy.strategy
  assert.equal(strategy.copySource, 'ai')
  assert.deepEqual(strategy.titleCandidates.map((item) => item.text), planned.titleCandidates.map((item) => item.text))
  assert.deepEqual(strategy.sellingPointCandidates.map((item) => item.body), planned.sellingPointCandidates.map((item) => item.body))
})

test('an AI module outline controls slot order, modules and layouts in the matrix delivery', () => {
  const platform = resolvePlatformProfile({ platform: 'taobao' })
  const outline = [
    { category: 'white-background' as const, moduleId: 'hero' as const, layoutId: 'hero-centered', assetRole: 'main-square', rationale: '白底合规主图' },
    { category: 'scene' as const, moduleId: 'usage-scene' as const, layoutId: 'scene-full-bleed', assetRole: 'detail-story', rationale: '日常佩戴场景' },
    { category: 'other' as const, moduleId: 'spec-table' as const, layoutId: 'spec-table-two-column', assetRole: 'detail-facts', rationale: '参数核对' },
    { category: 'other' as const, moduleId: 'product-detail' as const, layoutId: 'detail-callout', assetRole: 'detail-facts', rationale: '细节放大' },
  ]
  const delivery = buildAgentDeliveryContract(deliveryInput({
    assetMatrix: { whiteBackground: 1, sellingPoint: 0, scene: 1, other: 2, generateListingCopy: true },
    platform,
    modulePlans: { 'product-1': outline },
    productAnalyses: [{
      ...facts,
      facts: [...facts.facts, {
        key: 'size', value: '约 8 cm', source: 'user', confidence: 'high', evidenceRefs: ['answer:q2'], requiresUserConfirmation: false,
      }],
    }],
  }))
  const items = delivery.products[0]!.imagePlan.items
  // The AI may only pick the module; a white-background slot stays a white-background
  // asset so the platform compliance image is not replaced by a generated scene. The
  // platform-required main-square is appended because no matrix category produces it.
  assert.deepEqual(items.map((item) => item.role), ['white-background', 'detail-story', 'detail-facts', 'detail-facts', 'main-square'])
  assert.deepEqual(items.map((item) => item.moduleId), ['hero', 'usage-scene', 'spec-table', 'product-detail', 'hero'])
  assert.deepEqual(items.map((item) => item.layoutId), ['hero-centered', 'scene-full-bleed', 'spec-table-two-column', 'detail-callout', 'hero-centered'])
  assert.deepEqual(items.map((item) => item.salesTask), ['白底合规主图', '日常佩戴场景', '参数核对', '细节放大', '平台必需素材角色：main-square'])
})

test('the selected direction reaches the prompt and changes the prompt input hash', async () => {
  const assetSpec: AssetSpec = {
    id: 'asset_1', kind: 'main', role: 'main-square', salesTask: '识别商品', width: 1440, height: 1440,
    sourceImageId: 'source-1', requiredFacts: ['material'], priority: 1,
  }
  const direction = {
    directionId: 'warm-editorial',
    palette: ['#F5EFE6', '#D8C3A5'],
    composition: '非对称留白，商品完整置于稳定基座',
    lighting: '柔和暖色侧光',
    backgroundGuidance: '暖色渐变摄影台',
    positiveHint: '保持商品轮廓与材质，暖调侧光',
    negativeHint: '禁止冷色硬光',
  }
  const base = {
    productFacts: facts,
    categoryProfile: profile,
    assetSpec,
    provider: {
      id: 'comfyui',
      capabilities: { referenceImages: true, imageToImage: true, maskInpaint: true, textRendering: false, maxBatch: 1, supportedRatios: ['1:1', '4:5'], localOnly: true },
    },
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
  }
  const without = await buildPrompt(base)
  const withDirection = await buildPrompt({ ...base, direction })
  assert.match(withDirection.prompt.positivePrompt, /warm-editorial/)
  assert.match(withDirection.prompt.positivePrompt, /暖调侧光/)
  assert.match(withDirection.prompt.negativePrompt, /禁止冷色硬光/)
  assert.notEqual(hashPromptInput(base), hashPromptInput({ ...base, direction }), 'direction must be part of the prompt input hash')
  assert.notEqual(without.audit.inputHash, withDirection.audit.inputHash, 'audited input hashes must change with the direction')
  assert.match(without.prompt.positivePrompt, /main-square/)
})
