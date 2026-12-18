import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import type { CategoryProfile, ProductSourceImage } from '../src/core/types.ts'
import {
  buildSkuMatrix,
  confirmSkuPlan,
  proposeSkuPlan,
  skuCandidateSchema,
  skuConfirmationDecisionSchema,
  skuLearningContextSchema,
  skuPlanSchema,
  skuRecordSchema,
  validateSkuPlan,
} from '../src/publish/skuContract.ts'
import type { SkuConfirmationDecision, SkuPlan } from '../src/publish/skuContract.ts'

function image(id: string, hash = 'hash-' + id): ProductSourceImage {
  return { id, path: id + '.png', hash, width: 800, height: 800 }
}

function profile(): CategoryProfile {
  return structuredClone(getCategoryProfile('necklace'))
}

function decision(
  plan: SkuPlan,
  index: number,
  overrides: Partial<SkuConfirmationDecision> = {},
): SkuConfirmationDecision {
  const candidate = plan.candidates[index]
  assert.ok(candidate)
  return {
    candidateKey: candidate.candidateKey,
    action: 'confirm',
    sourceImageId: candidate.proposedSourceImageIds[0] as string,
    categoryId: 'standard',
    specs: { color: index === 0 ? '红色' : '蓝色', size: index === 0 ? 'M' : 'L' },
    ...overrides,
  }
}

function confirmAll(plan: SkuPlan, categoryProfile = profile()): SkuPlan {
  return confirmSkuPlan({
    plan,
    categoryProfile,
    sourceImages: plan.candidates.map((candidate) => image(candidate.proposedSourceImageIds[0] as string)),
    decisions: plan.candidates.map((_, index) => decision(plan, index)),
    confirmationRevision: 1,
  })
}

test('SKU schemas parse strict contract records and learning provenance fields', () => {
  const source = image('source-a')
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: [source] })
  assert.equal(skuCandidateSchema.safeParse(plan.candidates[0]).success, true)
  assert.equal(skuPlanSchema.safeParse(plan).success, true)
  assert.equal(skuRecordSchema.safeParse({
    skuId: 'sku_a', candidateKey: 'candidate-a', productId: 'product-a', name: 'A',
    specs: { color: '红色' }, sourceImageId: source.id, sourceHash: source.hash,
    categoryId: 'standard', attributeValues: {}, confirmationRevision: 1,
  }).success, true)
  assert.equal(skuConfirmationDecisionSchema.safeParse({
    candidateKey: 'candidate-a', action: 'confirm', sourceImageId: source.id,
  }).success, true)
  assert.equal(skuLearningContextSchema.safeParse({
    suggestedCategoryId: 'standard', suggestedSpecKeys: ['color'], sourceEventIds: ['event-1'],
  }).success, true)
  assert.equal(skuCandidateSchema.safeParse({ ...plan.candidates[0], invented: true }).success, false)
})

test('proposal creates one low-confidence pending candidate per distinct source without inventing metadata', () => {
  const sources = [image('source-a'), image('source-b')]
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  assert.equal(plan.status, 'pending')
  assert.deepEqual(plan.records, [])
  assert.equal(plan.candidates.length, 2)
  for (const [index, candidate] of plan.candidates.entries()) {
    const source = sources[index] as ProductSourceImage
    assert.equal(candidate.productId, 'product-a')
    assert.equal(candidate.candidateKey, sha256(stableJson(['product-a', source.id, source.hash])))
    assert.equal(candidate.name, source.id)
    assert.deepEqual(candidate.specs, {})
    assert.deepEqual(candidate.evidenceRefs, ['source:' + source.id])
    assert.equal(candidate.confidence, 'low')
    assert.equal(candidate.status, 'pending')
    assert.deepEqual(candidate.proposedSourceImageIds, [source.id])
  }
  assert.equal(plan.proposedHash, proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: [...sources].reverse() }).proposedHash)
})

test('primaryImageId orders candidates first without changing proposedHash or identities', () => {
  const sources = [image('source-back'), image('source-front')]
  const baseline = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const primary = proposeSkuPlan({
    productId: 'product-a', categoryProfile: profile(), sourceImages: sources, primaryImageId: 'source-front',
  })
  const reversed = proposeSkuPlan({
    productId: 'product-a', categoryProfile: profile(), sourceImages: [...sources].reverse(), primaryImageId: 'source-front',
  })
  assert.equal(primary.status, 'pending')
  assert.deepEqual(primary.candidates.map((candidate) => candidate.proposedSourceImageIds[0]), ['source-front', 'source-back'])
  assert.deepEqual(reversed.candidates.map((candidate) => candidate.proposedSourceImageIds[0]), ['source-front', 'source-back'])
  assert.deepEqual(primary.candidates, reversed.candidates)
  assert.equal(primary.proposedHash, baseline.proposedHash, 'candidate display order must not change proposedHash')
  assert.equal(primary.proposedHash, reversed.proposedHash)

  const unknown = proposeSkuPlan({
    productId: 'product-a', categoryProfile: profile(), sourceImages: sources, primaryImageId: 'source-missing',
  })
  assert.equal(unknown.status, 'failed')
  assert.ok(unknown.conflicts.some((conflict) => conflict.code === 'primary-image-not-found'))
  assert.equal(unknown.proposedHash, baseline.proposedHash, 'an invalid primary must not alter the source snapshot hash')
})

test('duplicate source hash and duplicate exact source identity fail closed', () => {
  const plan = proposeSkuPlan({
    productId: 'product-a', categoryProfile: profile(),
    sourceImages: [image('source-a', 'same-hash'), image('source-b', 'same-hash'), image('source-a', 'same-hash')],
  })
  assert.equal(plan.status, 'failed')
  assert.equal(plan.candidates.length, 2)
  assert.ok(plan.conflicts.some((item) => item.code === 'duplicate-source-identity'))
})

test('pending candidates never enter records and explicit reject remains auditable', () => {
  const sources = [image('source-a'), image('source-b')]
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const partiallyConfirmed = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0)], confirmationRevision: 1,
  })
  assert.equal(partiallyConfirmed.status, 'pending')
  assert.equal(partiallyConfirmed.records.length, 1)
  assert.equal(partiallyConfirmed.candidates[1]?.status, 'pending')
  const rejected = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0), decision(plan, 1, { action: 'reject', reason: 'not a SKU' })],
    confirmationRevision: 1,
  })
  assert.equal(rejected.status, 'confirmed')
  assert.equal(rejected.records.length, 1)
  assert.equal(rejected.candidates[1]?.status, 'rejected')
  assert.equal(rejected.candidates[1]?.candidateKey, plan.candidates[1]?.candidateKey)
})

test('multiple SKUs and dimensions produce a complete sorted matrix', () => {
  const sources = [image('source-a'), image('source-b'), image('source-c')]
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const confirmed = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [
      decision(plan, 0, { specs: { size: ' M ', color: ' 红色 ', material: '银' } }),
      decision(plan, 1, { specs: { color: '蓝色', size: 'L' } }),
      decision(plan, 2, { specs: { color: '黑色', size: 'S', material: '钢' } }),
    ],
    confirmationRevision: 7,
  })
  assert.equal(confirmed.status, 'confirmed')
  assert.equal(confirmed.records.length, 3)
  assert.deepEqual(confirmed.matrix.dimensions, ['color', 'material', 'size'])
  assert.deepEqual(confirmed.matrix.rows[0], { skuId: confirmed.records[0]?.skuId, values: { color: '红色', material: '银', size: 'M' } })
  assert.deepEqual(confirmed.matrix.rows[1], { skuId: confirmed.records[1]?.skuId, values: { color: '蓝色', material: '', size: 'L' } })
  assert.deepEqual(buildSkuMatrix(confirmed.records), confirmed.matrix)
  assert.deepEqual(validateSkuPlan(confirmed, profile(), sources), [])
})

test('duplicate decisions and unknown candidate keys fail closed', () => {
  const sources = [image('source-a')]
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const duplicate = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0), decision(plan, 0)], confirmationRevision: 1,
  })
  assert.equal(duplicate.status, 'failed')
  assert.equal(duplicate.records.length, 1)
  assert.ok(duplicate.conflicts.some((item) => item.code === 'duplicate-decision'))
  const unknown = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [{ candidateKey: 'not-known', action: 'reject' }], confirmationRevision: 1,
  })
  assert.equal(unknown.status, 'failed')
  assert.ok(unknown.conflicts.some((item) => item.code === 'unknown-candidate'))
})

test('duplicate normalized spec combinations are rejected', () => {
  const sources = [image('source-a'), image('source-b')]
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const result = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [
      decision(plan, 0, { specs: { color: '红色', size: 'M' } }),
      decision(plan, 1, { specs: { size: ' M ', color: ' 红色 ' } }),
    ],
    confirmationRevision: 1,
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.records.length, 1)
  assert.ok(result.conflicts.some((item) => item.code === 'duplicate-spec-combination'))
})

test('one source image cannot be used by multiple confirmed SKUs', () => {
  const source = image('source-a')
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: [source] })
  const second = {
    ...plan.candidates[0]!,
    candidateKey: sha256(stableJson(['product-a', 'forged-second-candidate'])),
  }
  const forgedPlan = { ...plan, candidates: [...plan.candidates, second] }
  const result = confirmSkuPlan({
    plan: forgedPlan, categoryProfile: profile(), sourceImages: [source],
    decisions: [
      decision(forgedPlan, 0),
      { ...decision(forgedPlan, 1), specs: { color: '蓝色', size: 'L' } },
    ],
    confirmationRevision: 1,
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.records.length, 1)
  assert.ok(result.conflicts.some((item) => item.code === 'same-source-multiple-skus'))
})

test('cross-group and unproposed source images cannot be confirmed', () => {
  const source = image('source-a')
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: [source] })
  const unproposed = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: [source, image('source-b')],
    decisions: [decision(plan, 0, { sourceImageId: 'source-b' })], confirmationRevision: 1,
  })
  assert.equal(unproposed.status, 'failed')
  assert.equal(unproposed.records.length, 0)
  assert.ok(unproposed.conflicts.some((item) => item.code === 'source-image-not-proposed'))
  const missingCollection = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: [],
    decisions: [decision(plan, 0)], confirmationRevision: 1,
  })
  assert.equal(missingCollection.status, 'failed')
  assert.ok(missingCollection.conflicts.some((item) => item.code === 'source-image-not-found'))
})

test('changed source hashes invalidate confirmation and plan revalidation', () => {
  const sources = [image('source-a', 'original-hash')]
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const changedSources = [image('source-a', 'changed-hash')]
  const attempted = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: changedSources,
    decisions: [decision(plan, 0)], confirmationRevision: 1,
  })
  assert.equal(attempted.status, 'failed')
  assert.equal(attempted.records.length, 0)
  assert.ok(attempted.conflicts.some((item) => item.code === 'proposed-hash-mismatch'))

  const confirmed = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0)], confirmationRevision: 1,
  })
  const revalidation = validateSkuPlan(confirmed, profile(), changedSources)
  assert.ok(revalidation.some((item) => item.code === 'source-hash-mismatch'))
  assert.ok(revalidation.some((item) => item.code === 'proposed-hash-mismatch'))
})

test('invalid or missing required classifications and empty requiredAttributes fail closed', () => {
  const sources = [image('source-a')]
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const invalidCategory = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0, { categoryId: 'not-allowed' })], confirmationRevision: 1,
  })
  assert.equal(invalidCategory.status, 'failed')
  assert.ok(invalidCategory.conflicts.some((item) => item.code === 'invalid-category'))
  const missingCategory = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0, { categoryId: undefined })], confirmationRevision: 1,
  })
  assert.equal(missingCategory.status, 'failed')
  assert.ok(missingCategory.conflicts.some((item) => item.code === 'classification-required'))
  const missingRequiredSpec = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0, { specs: { color: '红色' } })], confirmationRevision: 1,
  })
  assert.equal(missingRequiredSpec.status, 'failed')
  assert.ok(missingRequiredSpec.conflicts.some((item) => item.code === 'required-attribute-missing' && item.field === 'size'))
  const placeholderSpec = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0, { specs: { color: '红色', size: '未知' } })], confirmationRevision: 1,
  })
  assert.equal(placeholderSpec.status, 'failed')
  assert.ok(placeholderSpec.conflicts.some((item) => item.code === 'placeholder-attribute-value' && item.field === 'size'))

  const emptyRequirements = profile()
  emptyRequirements.publishSchema.skuClassification.categories[0]!.requiredAttributes = []
  const emptyRequired = confirmSkuPlan({
    plan, categoryProfile: emptyRequirements, sourceImages: sources,
    decisions: [decision(plan, 0)], confirmationRevision: 1,
  })
  assert.equal(emptyRequired.status, 'failed')
  assert.ok(emptyRequired.conflicts.some((item) => item.code === 'required-attributes-empty'))
})

test('allowedValues are enforced for important attributes', () => {
  const sources = [image('source-a')]
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const categoryProfile = profile()
  categoryProfile.publishSchema.importantAttributes.find((item) => item.key === 'color')!.allowedValues = ['蓝色']
  const result = confirmSkuPlan({
    plan, categoryProfile, sourceImages: sources,
    decisions: [decision(plan, 0, { specs: { color: '红色', size: 'M' } })], confirmationRevision: 1,
  })
  assert.equal(result.status, 'failed')
  assert.equal(result.records.length, 0)
  assert.ok(result.conflicts.some((item) => item.code === 'invalid-attribute-value' && item.field === 'color'))
})

test('spec keys and values are trimmed and empty keys or required values fail', () => {
  const sources = [image('source-a')]
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const normalized = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0, { specs: { ' color ': ' 红色 ', size: ' M ' }, attributeValues: { ' style ': ' 简约 ' } })],
    confirmationRevision: 1,
  })
  assert.equal(normalized.status, 'confirmed')
  assert.deepEqual(normalized.records[0]?.specs, { color: '红色', size: 'M' })
  assert.deepEqual(normalized.records[0]?.attributeValues, { style: '简约' })
  const emptyKey = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0, { specs: { ' ': '红色', color: '红色', size: 'M' } })], confirmationRevision: 1,
  })
  assert.equal(emptyKey.status, 'failed')
  assert.ok(emptyKey.conflicts.some((item) => item.code === 'invalid-spec-key'))
  const emptyRequired = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0, { specs: { color: '红色', size: '   ' } })], confirmationRevision: 1,
  })
  assert.equal(emptyRequired.status, 'failed')
  assert.ok(emptyRequired.conflicts.some((item) => item.code === 'invalid-spec-value'))
})

test('SKU IDs are stable and spec corrections produce a new ID', () => {
  const sources = [image('source-a')]
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const first = confirmAll(plan)
  const retry = confirmAll(plan)
  assert.equal(first.records[0]?.skuId, retry.records[0]?.skuId)
  assert.match(first.records[0]?.skuId ?? '', /^sku_[a-f0-9]{24}$/)
  const corrected = confirmSkuPlan({
    plan, categoryProfile: profile(), sourceImages: sources,
    decisions: [decision(plan, 0, { specs: { color: '红色', size: 'L' } })], confirmationRevision: 2,
  })
  assert.notEqual(corrected.records[0]?.skuId, first.records[0]?.skuId)
  assert.equal(corrected.records[0]?.confirmationRevision, 2)
})

test('validation detects matrix, record hash, and confirmed-candidate tampering', () => {
  const sources = [image('source-a')]
  const plan = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const confirmed = confirmAll(plan)
  const matrixTamper = structuredClone(confirmed)
  matrixTamper.matrix.rows[0]!.values.color = '蓝色'
  assert.ok(validateSkuPlan(matrixTamper, profile(), sources).some((item) => item.code === 'matrix-inconsistent'))
  const hashTamper = structuredClone(confirmed)
  hashTamper.records[0]!.sourceHash = 'tampered'
  assert.ok(validateSkuPlan(hashTamper, profile(), sources).some((item) => item.code === 'source-hash-mismatch'))
  const recordTamper = structuredClone(confirmed)
  recordTamper.records = []
  assert.ok(validateSkuPlan(recordTamper, profile(), sources).some((item) => item.code === 'confirmed-candidate-without-record'))
})

test('learning suggestions without source provenance remain inert and never auto-confirm', () => {
  const sources = [image('source-a')]
  const baseline = proposeSkuPlan({ productId: 'product-a', categoryProfile: profile(), sourceImages: sources })
  const noProvenance = proposeSkuPlan({
    productId: 'product-a', categoryProfile: profile(), sourceImages: sources,
    learningContext: { suggestedCategoryId: 'standard', suggestedSpecKeys: ['color', 'size'], sourceEventIds: [] },
  })
  const withProvenance = proposeSkuPlan({
    productId: 'product-a', categoryProfile: profile(), sourceImages: sources,
    learningContext: {
      suggestedCategoryId: 'standard', suggestedSpecKeys: ['color', 'size'],
      sourceEventIds: ['learning-event-1'], evidenceRefs: ['learning:event-1'],
    },
  })
  assert.deepEqual(noProvenance, baseline)
  assert.deepEqual(withProvenance, baseline)
  assert.equal(withProvenance.status, 'pending')
  assert.deepEqual(withProvenance.records, [])
  assert.ok(withProvenance.candidates.every((candidate) => candidate.status === 'pending' && Object.keys(candidate.specs).length === 0))
})
