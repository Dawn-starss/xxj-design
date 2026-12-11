import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import { planAssetMatrix } from '../src/strategy/assetMatrix.ts'
import { aiModulePlanSchema, planModuleOutline } from '../src/strategy/modulePlanning.ts'
import { resolvePlatformProfile } from '../src/strategy/platformProfile.ts'
import type { ProductFacts } from '../src/core/types.ts'

const profile = getCategoryProfile('accessory')
const platform = resolvePlatformProfile({ platform: 'taobao' })
const facts: ProductFacts = {
  productId: 'product-1',
  sourceImages: [],
  facts: [
    { key: 'product_type', value: '发夹', source: 'user', confidence: 'high', evidenceRefs: ['answer:q1'], requiresUserConfirmation: false },
    { key: 'material', value: '布面与金属配件', source: 'user', confidence: 'high', evidenceRefs: ['answer:q2'], requiresUserConfirmation: false },
    { key: 'size', value: '约 6 cm', source: 'user', confidence: 'high', evidenceRefs: ['answer:q3'], requiresUserConfirmation: false },
    { key: 'craft', value: '手工缝合', source: 'inferred', confidence: 'low', evidenceRefs: ['image'], requiresUserConfirmation: true },
  ],
  observedVisuals: [],
  uncertainties: [],
  forbiddenClaims: ['防水'],
  skuMetadata: [],
}

const config = { whiteBackground: 1, sellingPoint: 1, scene: 1, other: 2, generateListingCopy: true }

function validPlan(): { slots: Array<Record<string, unknown>> } {
  return {
    slots: [
      { category: 'white-background', moduleId: 'hero', rationale: '平台白底主图合规' },
      { category: 'selling-point', moduleId: 'selling-points', rationale: '首屏后直接回答购买理由' },
      { category: 'scene', moduleId: 'usage-scene', rationale: '展示日常佩戴场景' },
      { category: 'other', moduleId: 'spec-table', rationale: '尺寸已确认，用参数表降低核对成本' },
      { category: 'other', moduleId: 'product-detail', rationale: '放大材质与工艺细节' },
    ],
  }
}

test('a valid AI module plan becomes an ordered outline with registry layouts and roles', () => {
  const result = planModuleOutline({ config, facts, profile, plan: validPlan() })
  assert.equal(result.source, 'ai')
  assert.equal(result.outline?.length, 5)
  assert.deepEqual(result.outline?.map((slot) => slot.moduleId), ['hero', 'selling-points', 'usage-scene', 'spec-table', 'product-detail'])
  assert.deepEqual(result.outline?.map((slot) => slot.layoutId), ['hero-centered', 'point-left-copy', 'scene-full-bleed', 'spec-table-two-column', 'detail-callout'])
  assert.deepEqual(result.outline?.map((slot) => slot.assetRole), ['main-square', 'selling-point', 'detail-story', 'detail-facts', 'detail-facts'])
  assert.match(result.outline![3]!.rationale, /参数表/)
})

test('a missing AI module plan falls back to the deterministic rotation and marks it', () => {
  const result = planModuleOutline({ config, facts, profile })
  assert.equal(result.source, 'fallback')
  assert.match(result.fallbackReason ?? '', /not supplied/i)
  assert.equal(result.outline, undefined)
})

test('the AI module plan cannot change category counts, fixed modules or use unavailable modules', () => {
  const cases: Array<[(plan: ReturnType<typeof validPlan>) => void, RegExp]> = [
    [(plan) => { plan.slots.pop() }, /matrix requires/i],
    [(plan) => { plan.slots[0]!.moduleId = 'usage-scene' }, /must use hero/i],
    [(plan) => { plan.slots[3]!.moduleId = 'hero' }, /only use|fixed category/i],
    [(plan) => { plan.slots[3]!.moduleId = 'multi-angle' }, /only use|not implemented/i],
    [(plan) => { plan.slots[3]!.moduleId = 'sku-showcase' }, /cannot run|color/i],
    [(plan) => { plan.slots[3]!.rationale = '' }, /too small|invalid/i],
    [(plan) => { plan.slots[0]!.rationale = '防水白底主图' }, /prohibited claim/i],
    [(plan) => { plan.slots[1]!.rationale = '手工缝合细节的卖点' }, /unconfirmed fact value/i],
  ]
  for (const [mutate, expected] of cases) {
    const plan = validPlan()
    mutate(plan)
    const result = planModuleOutline({ config, facts, profile, plan })
    assert.equal(result.source, 'fallback')
    assert.match(result.fallbackReason ?? '', expected)
  }
})

test('the asset matrix applies a validated outline in order and rejects a tampered one', () => {
  const outline = planModuleOutline({ config, facts, profile, plan: validPlan() }).outline!
  const matrix = planAssetMatrix({
    config,
    sources: [{ id: 'source-1', width: 800, height: 800 }],
    platform,
    moduleOutline: outline,
  })
  assert.deepEqual(matrix.slots.map((slot) => slot.moduleId), ['hero', 'selling-points', 'usage-scene', 'spec-table', 'product-detail'])
  assert.deepEqual(matrix.slots.map((slot) => slot.layoutId), ['hero-centered', 'point-left-copy', 'scene-full-bleed', 'spec-table-two-column', 'detail-callout'])
  assert.deepEqual(matrix.slots.map((slot) => slot.index), [1, 2, 3, 4, 5])
  // An AI outline may only swap the module; the category still owns the asset role, so a
  // white-background slot cannot turn into a generated main image.
  assert.deepEqual(matrix.slots.map((slot) => slot.assetRole), ['white-background', 'selling-point', 'detail-story', 'detail-facts', 'detail-facts'])
  const tampered = outline.map((slot, index) => index === 3 ? { ...slot, moduleId: 'hero' as const, layoutId: 'hero-centered', assetRole: 'main-square' } : slot)
  assert.throws(() => planAssetMatrix({ config, sources: [{ id: 'source-1', width: 800, height: 800 }], platform, moduleOutline: tampered }), /fixed category module/i)
  assert.throws(() => planAssetMatrix({ config, sources: [{ id: 'source-1', width: 800, height: 800 }], platform, moduleOutline: outline.slice(0, 4) }), /exactly 5 slots/i)
})

test('the AI module plan schema is strict and requires at least one slot', () => {
  assert.equal(aiModulePlanSchema.safeParse(validPlan()).success, true)
  assert.equal(aiModulePlanSchema.safeParse({ ...validPlan(), extra: 1 }).success, false)
  assert.equal(aiModulePlanSchema.safeParse({ slots: [] }).success, false)
  const plan = validPlan()
  plan.slots[0]!.category = 'banner'
  assert.equal(aiModulePlanSchema.safeParse(plan).success, false)
})
