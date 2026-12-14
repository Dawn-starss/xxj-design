import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import type { ProductFacts, ReviewReport } from '../src/core/types.ts'
import { buildAttributeCandidates, confirmAttributes, getConfirmedAttributeValues } from '../src/publish/attributes.ts'
import { buildPublishPreflight } from '../src/publish/preflight.ts'
import { buildSkuClassifications } from '../src/publish/skuClassification.ts'
import { planAssets } from '../src/strategy/assetPlanner.ts'

function facts(): ProductFacts {
  return {
    productId: 'publish-test',
    sourceImages: [{ id: 'source-1', path: 'source.png', hash: 'test-hash', width: 800, height: 1000 }],
    facts: [],
    observedVisuals: [],
    uncertainties: [],
    forbiddenClaims: [],
    skuMetadata: [],
  }
}

function passedReviews(assets: ReturnType<typeof planAssets>): Array<ReviewReport & { assetId: string }> {
  return assets.map((asset) => ({ assetId: asset.id, status: 'passed', issues: [], checkedAt: new Date().toISOString(), reviewer: 'local-rules' }))
}

test('attribute candidates require explicit decisions and expose only confirmed values', () => {
  const profile = getCategoryProfile('necklace')
  const productFacts = facts()
  productFacts.facts.push({ key: '品牌', value: '示例品牌', source: 'user', confidence: 'high', evidenceRefs: ['user:brand'], requiresUserConfirmation: false })
  const pending = buildAttributeCandidates({ categoryProfile: profile, productFacts })
  assert.equal(pending.find((candidate) => candidate.key === 'brand')?.status, 'pending')
  assert.deepEqual(getConfirmedAttributeValues(pending), {})

  const confirmed = confirmAttributes(pending, [
      { key: 'brand', status: 'confirmed' },
      { key: 'material', status: 'confirmed', value: '银' },
      { key: 'color', status: 'rejected', value: '红色' },
    ],
  )
  assert.equal(confirmed.find((candidate) => candidate.key === 'brand')?.confirmedValue, '示例品牌')
  assert.equal(confirmed.find((candidate) => candidate.key === 'material')?.confirmedValue, '银')
  assert.equal(confirmed.find((candidate) => candidate.key === 'color')?.status, 'rejected')
  assert.deepEqual(getConfirmedAttributeValues(confirmed), { brand: '示例品牌', material: '银' })
})

test('complete confirmed publish context passes preflight with zero cloud dependency', () => {
  const profile = getCategoryProfile('necklace')
  const productFacts = facts()
  productFacts.skuMetadata = [{ skuId: 'sku-1', name: '银色 42cm', specs: { color: '银色', size: '42cm' }, imagePath: 'source.png' }]
  const assets = planAssets(productFacts, profile)
  const attributeCandidates = confirmAttributes(buildAttributeCandidates({ categoryProfile: profile, productFacts }), profile.publishSchema.importantAttributes.map((definition) => ({
      key: definition.key,
      status: 'confirmed',
      value: definition.key === 'material' ? '银' : definition.key === 'color' ? '银色' : '已确认',
    })),
  )
  const skuClassifications = buildSkuClassifications({
    categoryProfile: profile,
    skuMetadata: productFacts.skuMetadata,
    decisions: [{ skuId: 'sku-1', categoryId: 'standard', attributeValues: { color: '银色', size: '42cm' } }],
  })
  const report = buildPublishPreflight({
    categoryProfile: profile,
    attributeCandidates,
    skuMetadata: productFacts.skuMetadata,
    skuClassifications,
    assets,
    reviews: passedReviews(assets),
    title: '示例品牌 银色项链',
    logistics: { dispatchTime: '24小时内', dispatchLocation: '浙江杭州', deliveryMethod: '物流配送' },
  })
  assert.equal(report.status, 'passed')
  assert.equal(report.canAutoPublish, true)
  assert.ok(report.importantAttributeChecks.every((check) => check.status === 'passed'))
  assert.ok(report.skuClassificationChecks.every((check) => check.status === 'passed'))
})

test('asset review coverage is ID-based, order-independent and never auto-publishes incomplete multi-asset evidence', () => {
  const profile = getCategoryProfile('necklace')
  const productFacts = facts()
  productFacts.skuMetadata = [{ skuId: 'sku-coverage', name: '银色 42cm', specs: { color: '银色', size: '42cm' }, imagePath: 'source.png' }]
  const assets = planAssets(productFacts, profile)
  assert.ok(assets.length > 1, 'coverage fixture must exercise multiple assets')
  const attributeCandidates = confirmAttributes(buildAttributeCandidates({ categoryProfile: profile, productFacts }), profile.publishSchema.importantAttributes.map((definition) => ({
    key: definition.key,
    status: 'confirmed' as const,
    value: definition.key === 'material' ? '银' : definition.key === 'color' ? '银色' : '已确认',
  })))
  const skuClassifications = buildSkuClassifications({
    categoryProfile: profile,
    skuMetadata: productFacts.skuMetadata,
    decisions: [{ skuId: 'sku-coverage', categoryId: 'standard', attributeValues: { color: '银色', size: '42cm' } }],
  })
  const completeReports = passedReviews(assets)
  const base = {
    categoryProfile: profile,
    attributeCandidates,
    skuMetadata: productFacts.skuMetadata,
    skuClassifications,
    assets,
    title: '示例品牌 银色项链',
    logistics: { dispatchTime: '24小时内', dispatchLocation: '浙江杭州', deliveryMethod: '物流配送' },
  }
  const reordered = buildPublishPreflight({ ...base, reviews: [...completeReports].reverse() })
  assert.equal(reordered.status, 'passed')
  assert.equal(reordered.canAutoPublish, true, 'review order must not affect asset association')

  const missing = buildPublishPreflight({ ...base, reviews: completeReports.slice(1) })
  assert.equal(missing.canAutoPublish, false)
  assert.ok(missing.assetChecks.some((check) => check.code === 'asset-review-coverage-incomplete'))

  const duplicate = buildPublishPreflight({ ...base, reviews: [...completeReports.slice(1), completeReports[0]!, completeReports[0]!] })
  assert.equal(duplicate.canAutoPublish, false)
  assert.ok(duplicate.assetChecks.some((check) => check.code === 'asset-review-id-duplicate'))

  const extra = buildPublishPreflight({ ...base, reviews: [...completeReports, { ...completeReports[0]!, assetId: 'unknown-asset' }] })
  assert.equal(extra.canAutoPublish, false)
  assert.ok(extra.assetChecks.some((check) => check.code === 'asset-review-id-unknown'))

  const missingId = buildPublishPreflight({ ...base, reviews: completeReports.map((review, index) => index === 0 ? (({ assetId: _assetId, ...legacy }) => legacy)(review) : review) })
  assert.equal(missingId.canAutoPublish, false)
  assert.ok(missingId.assetChecks.some((check) => check.code === 'asset-review-id-missing'))

  const legacy = buildPublishPreflight({ ...base, reviews: completeReports.map(({ assetId: _assetId, ...report }) => report) })
  assert.equal(legacy.canAutoPublish, false)
  assert.ok(legacy.assetChecks.some((check) => check.code === 'asset-review-id-required'))
})

test('missing required publish data needs human action and invalid values fail', () => {
  const profile = getCategoryProfile('necklace')
  const productFacts = facts()
  const assets = planAssets(productFacts, profile)
  const missing = buildPublishPreflight({
    categoryProfile: profile,
    attributeCandidates: [],
    skuMetadata: [],
    skuClassifications: [],
    assets,
    reviews: passedReviews(assets),
  })
  assert.equal(missing.status, 'needs-human')
  assert.equal(missing.canAutoPublish, false)
  assert.ok(missing.importantAttributeChecks.some((check) => check.field === 'material' && check.status === 'needs-human'))
  assert.ok(missing.skuClassificationChecks.some((check) => check.code === 'sku-metadata-missing'))

  const invalid = confirmAttributes(buildAttributeCandidates({ categoryProfile: profile, productFacts }), [
    { key: 'material', status: 'confirmed', value: '不存在' },
  ])
  const failed = buildPublishPreflight({
    categoryProfile: profile,
    attributeCandidates: invalid,
    skuMetadata: [],
    skuClassifications: [],
    assets,
    reviews: passedReviews(assets),
  })
  assert.equal(failed.status, 'failed')
  assert.ok(failed.importantAttributeChecks.some((check) => check.code === 'important-attribute-invalid'))
})

test('invalid SKU classification category fails preflight', () => {
  const profile = getCategoryProfile('bag')
  const productFacts = facts()
  productFacts.skuMetadata = [{ skuId: 'sku-bag', name: '棕色', specs: { color: '棕色', size: '均码' }, imagePath: 'source.png' }]
  const assets = planAssets(productFacts, profile)
  const classifications = buildSkuClassifications({
    categoryProfile: profile,
    skuMetadata: productFacts.skuMetadata,
    decisions: [{ skuId: 'sku-bag', categoryId: 'not-allowed', attributeValues: { color: '棕色', size: '均码' } }],
  })
  const report = buildPublishPreflight({
    categoryProfile: profile,
    attributeCandidates: [],
    skuMetadata: productFacts.skuMetadata,
    skuClassifications: classifications,
    assets,
    reviews: passedReviews(assets),
  })
  assert.equal(report.status, 'failed')
  assert.ok(report.skuClassificationChecks.some((check) => check.code === 'sku-classification-category-invalid'))
})
