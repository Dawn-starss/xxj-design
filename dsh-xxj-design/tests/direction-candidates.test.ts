import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import type { ProductFacts } from '../src/core/types.ts'
import {
  buildDirectionCandidates,
  buildDirectionExploration,
  directionCandidatesSchema,
  directionSampleStateSchema,
  generatedSampleState,
  selectDirectionCandidate,
  selectDirectionCandidateCard,
} from '../src/strategy/directionCandidates.ts'

const profile = getCategoryProfile('necklace')
const facts: ProductFacts = {
  productId: 'direction-product',
  sourceImages: [],
  facts: [
    { key: 'category', value: '项链', source: 'user', confidence: 'high', evidenceRefs: ['user'], requiresUserConfirmation: false },
    { key: 'material', value: '合金', source: 'user', confidence: 'high', evidenceRefs: ['user'], requiresUserConfirmation: false },
    { key: 'craft', value: '手工', source: 'inferred', confidence: 'high', evidenceRefs: [], requiresUserConfirmation: false },
    { key: 'feature', value: '治疗', source: 'user', confidence: 'low', evidenceRefs: [], requiresUserConfirmation: false },
  ],
  observedVisuals: [],
  uncertainties: ['尺寸未确认'],
  forbiddenClaims: ['治疗'],
  skuMetadata: [],
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

test('direction module emits exactly three stable, selectable local-only cards', () => {
  const first = buildDirectionCandidates(facts, profile)
  const second = buildDirectionCandidates(facts, profile)
  assert.deepEqual(first, second)
  assert.equal(directionCandidatesSchema.safeParse(first).success, true)
  assert.equal(first.schemaVersion, 1)
  assert.equal(first.candidates.length, 3)
  assert.deepEqual(first.candidates.map((item) => item.directionId), ['sharp-clean-editorial', 'warm-editorial', 'soft-lifestyle'])
  assert.equal(new Set(first.candidates.map((item) => item.id)).size, 3)
  assert.ok(first.candidates.every((item) => item.status === 'candidate'))
  assert.ok(first.candidates.every((item) => item.localOnly === true))
  assert.ok(first.candidates.every((item) => item.imageGeneration === 'not-performed'))
  assert.ok(first.candidates.every((item) => item.requiresUserSelection === true))
})

test('exploration creates six cards and promotes exactly three complete directions from the pool', () => {
  const result = buildDirectionExploration(facts, profile)
  assert.equal(result.candidatePool.length, 6)
  assert.equal(result.directions.length, 3)
  assert.equal(new Set(result.candidatePool.map((item) => item.id)).size, 6)
  assert.equal(new Set(result.candidatePool.map((item) => item.directionId)).size, 6)
  assert.deepEqual(result.directions, result.candidates)
  assert.deepEqual(result.candidatePool.map((item) => item.directionId), [
    'sharp-clean-editorial', 'warm-editorial', 'soft-lifestyle',
    'monochrome-gallery', 'color-block-pop', 'dark-premium-studio',
  ])
  const completeIds = result.candidatePool.filter((item) => item.explorationStage === 'complete').map((item) => item.id)
  assert.deepEqual(completeIds, result.directions.map((item) => item.id))
  for (const direction of result.directions) {
    assert.equal(direction.candidateCardId, direction.id)
    assert.ok(result.candidatePool.some((card) => card.id === direction.id))
    assert.ok(direction.selectionReason)
  }
})

test('complete directions expose executable style and prompt inputs without real samples', () => {
  const result = buildDirectionExploration(facts, profile)
  assert.deepEqual(result.sampleState, {
    status: 'not-generated', realSample: false, imagePath: null,
    reason: '本地方向探索不调用图像 Provider，不伪造真实 AI 样张；仅提供可执行结构草案。',
  })
  for (const direction of result.directions) {
    assert.ok(direction.styleDirection)
    assert.equal(direction.styleDirection.id, direction.directionId)
    assert.deepEqual(direction.styleDirection.palette, direction.palette)
    assert.ok(direction.positiveHint?.includes('输入商品原图为唯一外观依据'))
    assert.ok(direction.negativeHint?.includes('禁止改变商品轮廓'))
    assert.ok(direction.structureDraft?.startsWith('结构草案：'))
    assert.deepEqual(direction.sampleState, result.sampleState)
    assert.equal(direction.imageGeneration, 'not-performed')
    assert.equal(direction.sampleState?.imagePath, null)
    assert.equal(direction.sampleState?.realSample, false)
  }
})

test('direction cards keep category vocabulary separate and exclude unconfirmed facts', () => {
  const result = buildDirectionCandidates(facts, profile)
  for (const candidate of result.candidates) {
    assert.deepEqual(candidate.factKeys, ['category', 'material'])
    assert.ok(candidate.uncertaintyFlags.some((item) => item.includes('尺寸未确认')))
    assert.ok(candidate.uncertaintyFlags.some((item) => item.includes('手工')))
    assert.ok(candidate.uncertaintyFlags.some((item) => item.includes('治疗')))
    assert.ok(candidate.categoryVocabularyReferences.includes('日常通勤'))
    assert.doesNotMatch(candidate.backgroundGuidance, /合金|手工|治疗/)
    assert.match(candidate.backgroundGuidance, /人工确认|已确认|不添加/)
  }
})

test('direction selection returns complete candidates and rejects unknown or pool-only IDs', () => {
  const result = buildDirectionCandidates(facts, profile)
  const candidate = result.candidates[1]
  assert.ok(candidate)
  assert.deepEqual(selectDirectionCandidate(result, candidate.id), candidate)
  assert.throws(() => selectDirectionCandidate(result, 'missing'), /Unknown direction candidate/)
  const poolOnly = result.candidatePool?.find((item) => item.explorationStage === 'pool')
  assert.ok(poolOnly)
  assert.throws(() => selectDirectionCandidate(result, poolOnly.id), /not a complete direction/)
  assert.deepEqual(selectDirectionCandidateCard(result, poolOnly.id), poolOnly)
  assert.throws(() => selectDirectionCandidateCard(result, 'missing'), /Unknown direction candidate/)
})

test('candidate IDs are stable, product-scoped, and independent of fact order', () => {
  const first = buildDirectionCandidates(facts, profile)
  const reordered = buildDirectionCandidates({ ...facts, facts: [...facts.facts].reverse() }, profile)
  assert.deepEqual(first.candidates.map((item) => item.id), reordered.candidates.map((item) => item.id))
  assert.equal(first.id, reordered.id)
  const other = buildDirectionCandidates({ ...facts, productId: 'other-product' }, profile)
  assert.notEqual(first.candidates[0]?.id, other.candidates[0]?.id)
})

test('exploration does not mutate or pollute the product fact lock', () => {
  const frozenFacts = deepFreeze(structuredClone(facts))
  const frozenProfile = deepFreeze(structuredClone(profile))
  const before = JSON.stringify({ facts: frozenFacts, profile: frozenProfile })
  const result = buildDirectionExploration(frozenFacts, frozenProfile)
  assert.equal(JSON.stringify({ facts: frozenFacts, profile: frozenProfile }), before)
  const executionText = result.directions.flatMap((item) => [
    item.positiveHint, item.negativeHint, item.structureDraft,
    item.styleDirection?.description, item.styleDirection?.backgroundGuidance,
  ]).filter(Boolean).join('\n')
  assert.doesNotMatch(executionText, /合金|手工|治疗/)
  assert.doesNotMatch(JSON.stringify(result.directions.map((item) => item.factKeys)), /craft|feature/)
})

test('new fields stay optional for old manifests while malformed exploration is rejected', () => {
  const result = buildDirectionCandidates(facts, profile)
  const legacy = {
    ...result,
    candidates: result.candidates.map(({ id, directionId, name, status, rationale, palette, typography, composition, lighting, backgroundGuidance, categoryVocabularyReferences, factKeys, uncertaintyFlags, requiresUserSelection, localOnly, imageGeneration }) => ({
      id, directionId, name, status, rationale, palette, typography, composition, lighting, backgroundGuidance,
      categoryVocabularyReferences, factKeys, uncertaintyFlags, requiresUserSelection, localOnly, imageGeneration,
    })),
  }
  delete (legacy as Partial<typeof legacy>).candidatePool
  delete (legacy as Partial<typeof legacy>).sampleState
  assert.equal(directionCandidatesSchema.safeParse(legacy).success, true)

  const duplicate = structuredClone(result)
  if (duplicate.candidatePool) duplicate.candidatePool[1]!.id = duplicate.candidatePool[0]!.id
  assert.equal(directionCandidatesSchema.safeParse(duplicate).success, false)

  const forgedSample = structuredClone(result)
  if (forgedSample.sampleState) (forgedSample.sampleState as { realSample: boolean }).realSample = true
  assert.equal(directionCandidatesSchema.safeParse(forgedSample).success, false)

  const missingPromotion = structuredClone(result)
  if (missingPromotion.candidatePool) missingPromotion.candidatePool[0]!.id = 'not-in-pool'
  assert.equal(directionCandidatesSchema.safeParse(missingPromotion).success, false)
})

test('a generated sample record is only built from a sample set and its reviewed image hash', () => {
  const generated = generatedSampleState({ sampleSetId: 'direction_samples_abc', imageHash: 'a'.repeat(64) })
  assert.equal(generated.status, 'generated')
  assert.equal(generated.realSample, true)
  assert.equal(generated.sampleSetId, 'direction_samples_abc')
  assert.equal(generated.imageHash, 'a'.repeat(64))
  assert.equal(directionSampleStateSchema.safeParse(generated).success, true)
  for (const forged of [
    { ...generated, realSample: false },
    { ...generated, status: 'not-generated' },
    { ...generated, imageHash: 'not-a-sha256' },
    { ...generated, sampleSetId: '' },
    { status: 'generated', realSample: true, imagePath: null, reason: 'claims a sample without a hash' },
  ]) {
    assert.equal(directionSampleStateSchema.safeParse(forged).success, false)
  }
})

test('candidates accept a generated sample record while local exploration never produces one', () => {
  const generated = generatedSampleState({ sampleSetId: 'direction_samples_abc', imageHash: 'b'.repeat(64) })
  const sampled = structuredClone(buildDirectionCandidates(facts, profile))
  for (const candidate of sampled.candidatePool ?? []) candidate.sampleState = structuredClone(generated)
  assert.equal(directionCandidatesSchema.safeParse(sampled).success, true)

  const exploration = buildDirectionExploration(facts, profile)
  assert.equal(exploration.sampleState.status, 'not-generated')
  assert.ok(exploration.candidatePool.every((candidate) => candidate.sampleState?.status === 'not-generated'))

  // The set is built without a provider, so it cannot claim a generated sample of its own.
  const forgedSet = structuredClone(buildDirectionCandidates(facts, profile)) as { sampleState?: unknown }
  forgedSet.sampleState = structuredClone(generated)
  assert.equal(directionCandidatesSchema.safeParse(forgedSet).success, false)
})
