import assert from 'node:assert/strict'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import { aiDirectionPlanSchema, planDirectionCandidates } from '../src/agent/directionPlanning.ts'
import { buildDirectionCandidates } from '../src/strategy/directionCandidates.ts'
import { sampleAgentDirectionsInputSchema } from '../src/tools/agentDirectionSamples.ts'
import type { ProductFacts } from '../src/core/types.ts'

const profile = getCategoryProfile('accessory')
const facts: ProductFacts = {
  productId: 'product-1',
  sourceImages: [],
  facts: [
    { key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false },
    { key: 'material', value: '布面与金属配件', source: 'user', confidence: 'high', evidenceRefs: ['answer:q1'], requiresUserConfirmation: false },
    { key: 'size', value: '约 6 cm', source: 'inferred', confidence: 'low', evidenceRefs: ['image'], requiresUserConfirmation: true },
  ],
  observedVisuals: [],
  uncertainties: ['尺寸未确认'],
  forbiddenClaims: ['防水'],
  skuMetadata: [],
}

function candidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    directionId: 'ai-sharp',
    name: 'AI 清晰编辑',
    styleId: 'sharp-clean-editorial',
    composition: '商品完整居中，保留标题安全区',
    lighting: '柔和均匀光，保留商品原始颜色',
    backgroundGuidance: '中性浅色摄影台，不添加道具',
    palette: ['#FFFFFF', '#202124'],
    narrative: '中性浅色与稳定留白突出商品本体',
    fidelityConstraints: ['不得改变商品轮廓、颜色与材质'],
    reasoning: '首屏识别效率优先',
    ...overrides,
  }
}

function validPlan(): { candidates: Record<string, unknown>[] } {
  return {
    candidates: [
      candidate(),
      candidate({
        directionId: 'ai-warm',
        name: 'AI 暖调陈列',
        styleId: 'warm-editorial',
        composition: '非对称留白，商品置于稳定基座',
        lighting: '柔和暖色侧光',
        backgroundGuidance: '暖色渐变摄影台',
        palette: ['#F5EFE6', '#5B4636'],
        narrative: '暖色与编辑式留白建立质感',
        reasoning: '与清晰基线形成温度差异',
      }),
      candidate({
        directionId: 'ai-soft',
        name: 'AI 轻生活',
        styleId: 'soft-lifestyle',
        composition: '商品偏居一侧，留出呼吸空间',
        lighting: '自然窗光，低对比',
        backgroundGuidance: '低对比浅色生活背景',
        palette: ['#FBF8F3', '#B9A98F'],
        narrative: '自然光感与负空间支持叙事',
        reasoning: '补充轻生活语义',
      }),
    ],
  }
}

test('a valid AI plan becomes three complete AI-sourced direction candidates', () => {
  const result = planDirectionCandidates({ facts, profile, plan: validPlan() })
  assert.equal(result.source, 'ai')
  assert.equal(result.candidates.length, 3)
  assert.deepEqual(result.candidates.map((item) => item.source), ['ai', 'ai', 'ai'])
  assert.deepEqual(result.candidates.map((item) => item.styleId), ['sharp-clean-editorial', 'warm-editorial', 'soft-lifestyle'])
  for (const item of result.candidates) {
    assert.equal(item.status, 'candidate')
    assert.equal(item.requiresUserSelection, true)
    assert.equal(item.localOnly, true)
    assert.equal(item.imageGeneration, 'not-performed')
    assert.equal(item.styleDirection?.id, item.directionId)
    assert.equal(item.styleVersion, 1)
    assert.ok(item.factKeys.includes('material'))
    assert.ok(item.factKeys.includes('product_type'))
    assert.ok(!item.factKeys.includes('size'), 'unconfirmed facts must not become direction fact locks')
    assert.ok(item.positiveHint && item.positiveHint.length > 0)
    assert.ok(item.negativeHint && item.negativeHint.length > 0)
  }
})

test('a missing AI plan falls back to the deterministic pool and marks it', () => {
  const result = planDirectionCandidates({ facts, profile })
  assert.equal(result.source, 'fallback')
  assert.match(result.fallbackReason ?? '', /not supplied/i)
  assert.deepEqual(result.candidates.map((item) => item.source), ['fallback', 'fallback', 'fallback'])
  assert.deepEqual(result.candidates.map((item) => item.directionId), ['sharp-clean-editorial', 'warm-editorial', 'soft-lifestyle'])
})

test('visually identical AI directions are rejected instead of relabelled', () => {
  const plan = validPlan()
  plan.candidates[1] = { ...plan.candidates[0]!, directionId: 'ai-copy', name: '换皮候选' }
  const result = planDirectionCandidates({ facts, profile, plan })
  assert.equal(result.source, 'fallback')
  assert.match(result.fallbackReason ?? '', /visually distinct/i)
})

test('forbidden claims, unconfirmed facts and unknown styles all fail closed', () => {
  const cases: Array<[(plan: ReturnType<typeof validPlan>) => void, RegExp]> = [
    [(plan) => { plan.candidates[0]!.narrative = '本商品防水' }, /prohibited claim/i],
    [(plan) => { plan.candidates[0]!.narrative = '尺寸约 6 cm' }, /unconfirmed fact/i],
    [(plan) => { plan.candidates[0]!.styleId = 'no-such-style' }, /unknown style/i],
  ]
  for (const [mutate, expected] of cases) {
    const plan = validPlan()
    mutate(plan)
    const result = planDirectionCandidates({ facts, profile, plan })
    assert.equal(result.source, 'fallback')
    assert.match(result.fallbackReason ?? '', expected)
  }
})

test('the AI plan schema is strict and requires exactly three candidates', () => {
  assert.equal(aiDirectionPlanSchema.safeParse(validPlan()).success, true)
  assert.equal(aiDirectionPlanSchema.safeParse({ ...validPlan(), extra: 1 }).success, false)
  assert.equal(aiDirectionPlanSchema.safeParse({ candidates: validPlan().candidates.slice(0, 2) }).success, false)
  const plan = validPlan()
  plan.candidates[0]!.palette = ['red']
  assert.equal(aiDirectionPlanSchema.safeParse(plan).success, false)
})

test('the deterministic cards themselves carry the fallback source marker', () => {
  const cards = buildDirectionCandidates(facts, profile).candidates
  assert.deepEqual(cards.map((item) => item.source), ['fallback', 'fallback', 'fallback'])
})

test('an invalid injected plan falls back instead of failing the tool boundary', () => {
  const plan = { candidates: validPlan().candidates.slice(0, 2) }
  const result = planDirectionCandidates({ facts, profile, plan })
  assert.equal(result.source, 'fallback')
  assert.match(result.fallbackReason ?? '', /array|3/i)
  const parsed = sampleAgentDirectionsInputSchema.parse({
    taskId: 'agent_task_' + 'a'.repeat(24), expectedRevision: 0, productId: 'product-1', directionPlan: plan,
  })
  assert.deepEqual(parsed.directionPlan, plan)
})
