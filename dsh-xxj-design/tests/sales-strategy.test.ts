import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import type { ProductFacts } from '../src/core/types.ts'
import {
  buildSalesStrategy,
  salesStrategySchema,
  selectSellingPointCandidate,
  selectTitleCandidate,
} from '../src/strategy/salesStrategy.ts'

const profile = getCategoryProfile('necklace')
const facts: ProductFacts = {
  productId: 'sales-product',
  sourceImages: [],
  facts: [
    { key: 'category', value: '项链', source: 'user', confidence: 'high', evidenceRefs: ['user'], requiresUserConfirmation: false },
    { key: 'material', value: '合金', source: 'user', confidence: 'high', evidenceRefs: ['user'], requiresUserConfirmation: false },
    { key: 'color', value: '金色', source: 'image', confidence: 'medium', evidenceRefs: ['source-1'], requiresUserConfirmation: false },
    { key: 'style', value: '简约', source: 'reference', confidence: 'medium', evidenceRefs: ['ref-1'], requiresUserConfirmation: false },
    { key: 'craft', value: '抛光', source: 'inferred', confidence: 'high', evidenceRefs: [], requiresUserConfirmation: false },
    { key: 'feature', value: '超防水', source: 'user', confidence: 'low', evidenceRefs: [], requiresUserConfirmation: false },
    { key: 'size', value: '45cm', source: 'user', confidence: 'high', evidenceRefs: ['user'], requiresUserConfirmation: true },
    { key: 'brand', value: '纯金', source: 'user', confidence: 'high', evidenceRefs: ['user'], requiresUserConfirmation: false },
  ],
  observedVisuals: [],
  uncertainties: ['包装未确认'],
  forbiddenClaims: ['超防水'],
  skuMetadata: [],
}

test('sales strategy has a stable schema, deterministic IDs and four title candidates', () => {
  const first = buildSalesStrategy(facts, profile)
  const second = buildSalesStrategy(facts, profile)
  assert.deepEqual(first, second)
  assert.equal(salesStrategySchema.safeParse(first).success, true)
  assert.equal(first.schemaVersion, 1)
  assert.equal(first.localOnly, true)
  assert.equal(first.selectionRequired, true)
  assert.deepEqual(first.titleCandidates.map((item) => item.kind), ['search', 'conversion', 'differentiation', 'conservative'])
  assert.equal(new Set(first.titleCandidates.map((item) => item.id)).size, 4)
  assert.ok(first.titleCandidates.every((item) => item.characterCount <= 30))
})

test('only confirmed facts enter titles and selling points; all exclusions become uncertainties', () => {
  const result = buildSalesStrategy(facts, profile)
  const copy = JSON.stringify({ titles: result.titleCandidates, points: result.sellingPointCandidates })
  assert.match(copy, /合金/)
  assert.doesNotMatch(copy, /金色/)
  assert.doesNotMatch(copy, /抛光/)
  assert.doesNotMatch(copy, /超防水/)
  assert.doesNotMatch(copy, /45cm/)
  assert.doesNotMatch(copy, /纯金/)
  assert.ok(result.uncertainties.some((item) => item.includes('金色') && item.includes('medium-confidence')))
  assert.ok(result.uncertainties.some((item) => item.includes('简约') && item.includes('reference-source')))
  assert.ok(result.uncertainties.some((item) => item.includes('抛光')))
  assert.ok(result.uncertainties.some((item) => item.includes('超防水')))
  assert.ok(result.uncertainties.some((item) => item.includes('45cm')))
  assert.ok(result.uncertainties.some((item) => item.includes('纯金')))
  assert.deepEqual(result.factsUsed.map((item) => item.key), ['category', 'material'])
})

test('category vocabulary is not promoted into a product claim', () => {
  const empty: ProductFacts = {
    productId: 'empty-product', sourceImages: [], facts: [], observedVisuals: [],
    uncertainties: [], forbiddenClaims: [], skuMetadata: [],
  }
  const result = buildSalesStrategy(empty, profile)
  const copy = JSON.stringify({ titles: result.titleCandidates, points: result.sellingPointCandidates })
  assert.doesNotMatch(copy, /纯金|真钻|约会|礼物|治疗|功效/)
  assert.equal(result.titleCandidates[0]?.text, '项链')
  assert.equal(result.priceBandReferences.length, profile.priceBands.length)
  assert.match(result.priceGuidance, /价格未确认/)
  assert.ok(result.uncertainties.some((item) => item.includes('商品类型未确认')))
})

test('candidate selection is explicit and rejects unknown IDs', () => {
  const result = buildSalesStrategy(facts, profile)
  const title = result.titleCandidates[0]
  const point = result.sellingPointCandidates[0]
  assert.ok(title)
  assert.ok(point)
  assert.deepEqual(selectTitleCandidate(result, title.id), title)
  assert.deepEqual(selectSellingPointCandidate(result, point.id), point)
  assert.throws(() => selectTitleCandidate(result, 'missing'), /Unknown title candidate/)
  assert.throws(() => selectSellingPointCandidate(result, 'missing'), /Unknown selling-point candidate/)
})

test('category ids never leak into titles when no product type is confirmed', () => {
  const bare: ProductFacts = {
    productId: 'houndstooth-crystal-clips',
    sourceImages: [],
    facts: [
      { key: 'image.width', value: '3000', source: 'image', confidence: 'high', evidenceRefs: ['source:1'], requiresUserConfirmation: false },
      { key: 'image.height', value: '4000', source: 'image', confidence: 'high', evidenceRefs: ['source:1'], requiresUserConfirmation: false },
    ],
    observedVisuals: [],
    uncertainties: [],
    forbiddenClaims: [],
    skuMetadata: [],
  }
  const strategy = buildSalesStrategy(bare, getCategoryProfile('accessory'))
  for (const candidate of strategy.titleCandidates) {
    assert.doesNotMatch(candidate.text, /accessory/i, 'category id must never appear in a title')
    assert.doesNotMatch(candidate.text, /\//, 'category path must never appear in a title')
  }
  assert.ok(strategy.uncertainties.some((note) => note.includes('占位')), 'placeholder title must be disclosed')
})
