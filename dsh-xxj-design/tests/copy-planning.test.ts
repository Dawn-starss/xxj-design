import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import { buildSalesStrategy, aiSalesCopyPlanSchema, planSalesCopy } from '../src/strategy/salesStrategy.ts'
import type { ProductFacts } from '../src/core/types.ts'

const profile = getCategoryProfile('accessory')
const facts: ProductFacts = {
  productId: 'product-1',
  sourceImages: [],
  facts: [
    { key: 'product_type', value: '发夹', source: 'user', confidence: 'high', evidenceRefs: ['answer:q1'], requiresUserConfirmation: false },
    { key: 'material', value: '布面与金属配件', source: 'user', confidence: 'high', evidenceRefs: ['answer:q2'], requiresUserConfirmation: false },
    { key: 'size', value: '约 6 cm', source: 'inferred', confidence: 'low', evidenceRefs: ['image'], requiresUserConfirmation: true },
  ],
  observedVisuals: [],
  uncertainties: ['尺寸未确认'],
  forbiddenClaims: ['防水'],
  skuMetadata: [],
}

function validPlan(): {
  titles: Array<Record<string, unknown>>
  sellingPoints: Array<Record<string, unknown>>
} {
  return {
    titles: [
      { kind: 'search', text: '发夹 布面与金属配件 日常发饰' },
      { kind: 'conversion', text: '布面发夹 金属配件 日常百搭' },
      { kind: 'differentiation', text: '布面与金属配件 发夹细节清晰' },
      { kind: 'conservative', text: '发夹 日常发饰' },
    ],
    sellingPoints: [
      { kind: 'fact', headline: '材质', body: '布面与金属配件', factKeys: ['material'] },
      { kind: 'detail', headline: '商品类型', body: '发夹，适合日常佩戴', factKeys: ['product_type'] },
    ],
  }
}

test('a valid AI copy plan becomes four titles and fact-locked selling points', () => {
  const result = planSalesCopy({ facts, profile, plan: validPlan() })
  assert.equal(result.source, 'ai')
  assert.equal(result.fallbackReason, undefined)
  assert.deepEqual(result.titleCandidates.map((item) => item.kind), ['search', 'conversion', 'differentiation', 'conservative'])
  assert.deepEqual(result.titleCandidates.map((item) => item.characterCount), result.titleCandidates.map((item) => [...item.text].length))
  assert.ok(result.titleCandidates.every((item) => item.requiresUserSelection === true))
  assert.ok(result.titleCandidates[0]!.factKeys.includes('product_type'))
  assert.ok(result.titleCandidates[0]!.factKeys.includes('material'))
  assert.equal(result.sellingPointCandidates.length, 2)
  assert.deepEqual(result.sellingPointCandidates.map((item) => item.factKeys), [['material'], ['product_type']])
})

test('a missing AI plan falls back to the deterministic template and marks it', () => {
  const result = planSalesCopy({ facts, profile })
  assert.equal(result.source, 'fallback')
  assert.match(result.fallbackReason ?? '', /not supplied/i)
  assert.equal(result.titleCandidates.length, 4)
  assert.deepEqual(result.titleCandidates.map((item) => item.kind), ['search', 'conversion', 'differentiation', 'conservative'])
  assert.ok(result.sellingPointCandidates.length > 0)
})

test('prohibited claims, unconfirmed values, unknown keys and ungrounded points all fail closed', () => {
  const cases: Array<[(plan: ReturnType<typeof validPlan>) => void, RegExp]> = [
    [(plan) => { plan.titles[0]!.text = '防水发夹 日常发饰' }, /prohibited claim/i],
    [(plan) => { plan.sellingPoints[0]!.body = '布面与金属配件，约 6 cm' }, /unconfirmed fact value/i],
    [(plan) => { plan.sellingPoints[0]!.factKeys = ['certification'] }, /unconfirmed fact keys/i],
    [(plan) => { plan.sellingPoints[0]!.body = '高级质感' }, /does not ground/i],
    [(plan) => { plan.titles[1]!.kind = 'search' }, /intent kind/i],
    [(plan) => { plan.titles[1]!.text = plan.titles[0]!.text }, /distinct/i],
    [(plan) => { plan.titles[0]!.text = '发'.repeat(61) }, /platform limit/i],
  ]
  for (const [mutate, expected] of cases) {
    const plan = validPlan()
    mutate(plan)
    const result = planSalesCopy({ facts, profile, plan })
    assert.equal(result.source, 'fallback')
    assert.match(result.fallbackReason ?? '', expected)
  }
})

test('AI copy rejects medium-confidence and reference facts in titles and grounded points', () => {
  const unconfirmedFacts: ProductFacts = {
    ...facts,
    facts: [
      ...facts.facts,
      { key: 'color', value: '紫罗兰色', source: 'image', confidence: 'medium', evidenceRefs: ['image'], requiresUserConfirmation: false },
      { key: 'finish', value: '缎面效果', source: 'reference', confidence: 'high', evidenceRefs: ['reference'], requiresUserConfirmation: false },
    ],
  }
  for (const value of ['紫罗兰色', '缎面效果']) {
    for (const field of ['title', 'point']) {
      const plan = validPlan()
      if (field === 'title') plan.titles[0]!.text = '发夹 ' + value
      else plan.sellingPoints[0]!.body = '布面与金属配件 ' + value
      const result = planSalesCopy({ facts: unconfirmedFacts, profile, plan })
      assert.equal(result.source, 'fallback')
      assert.match(result.fallbackReason ?? '', /unconfirmed fact value/)
    }
  }
})

test('a strategy built from the AI copy keeps the AI candidates and the same fact ledger', () => {
  const planned = planSalesCopy({ facts, profile, plan: validPlan() })
  const strategy = buildSalesStrategy(facts, profile, planned)
  assert.deepEqual(strategy.titleCandidates.map((item) => item.text), planned.titleCandidates.map((item) => item.text))
  assert.deepEqual(strategy.sellingPointCandidates.map((item) => item.body), planned.sellingPointCandidates.map((item) => item.body))
  assert.equal(strategy.copySource, 'ai')
  assert.equal(strategy.copyFallbackReason, undefined)
  assert.ok(strategy.factDecisions.some((decision) => decision.key === 'size' && decision.accepted === false))
  assert.ok(strategy.uncertainties.some((item) => item.includes('约 6 cm')))
})

test('a fallback copy plan persists its visible reason in the signed strategy', () => {
  const planned = planSalesCopy({ facts, profile })
  const strategy = buildSalesStrategy(facts, profile, planned)
  assert.equal(strategy.copySource, 'fallback')
  assert.match(strategy.copyFallbackReason ?? '', /not supplied/i)
})

test('the AI copy schema is strict and fixes the title kinds and count', () => {
  assert.equal(aiSalesCopyPlanSchema.safeParse(validPlan()).success, true)
  assert.equal(aiSalesCopyPlanSchema.safeParse({ ...validPlan(), extra: 1 }).success, false)
  assert.equal(aiSalesCopyPlanSchema.safeParse({ titles: validPlan().titles.slice(0, 3), sellingPoints: validPlan().sellingPoints }).success, false)
  assert.equal(aiSalesCopyPlanSchema.safeParse({ titles: validPlan().titles, sellingPoints: [] }).success, false)
  const plan = validPlan()
  plan.titles[0]!.kind = 'news'
  assert.equal(aiSalesCopyPlanSchema.safeParse(plan).success, false)
})
