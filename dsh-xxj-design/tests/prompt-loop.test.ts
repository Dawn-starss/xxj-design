import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openLearningStore } from '../src/learning/store.ts'
import { getCategoryProfile } from '../src/category/profile.ts'
import type { ProductFacts, ReviewReport } from '../src/core/types.ts'
import {
  ADAPTER_FALLBACK_FLAG, attributPromptFailure, buildPrompt, buildStructuredPrompt,
  hashPromptInput, revisePrompt, suggestRegeneration, validatePromptFacts,
  type PromptBuildInput, type PromptAIAdapter,
} from '../src/prompt/index.ts'

const fixedNow = () => new Date('2026-12-01T00:00:00.000Z')
function input(): PromptBuildInput {
  const productFacts: ProductFacts = {
    productId: 'p1', sourceImages: [{ id: 'img1', path: 'source.png', hash: 'abc', width: 800, height: 800 }],
    facts: [
      { key: '材质', value: '银', source: 'user', confidence: 'high', evidenceRefs: ['user:1'], requiresUserConfirmation: false },
      { key: '尺寸', value: '42cm', source: 'user', confidence: 'high', evidenceRefs: ['user:2'], requiresUserConfirmation: false },
    ],
    observedVisuals: ['银色项链'], uncertainties: ['表面工艺待确认'], forbiddenClaims: ['永不褪色'], skuMetadata: [],
  }
  return {
    productFacts, categoryProfile: getCategoryProfile('necklace'),
    assetSpec: { id: 'a1', kind: 'main', role: 'hero', salesTask: '首图吸引', width: 800, height: 800,
      sourceImageId: 'img1', headline: '轻盈项链', subline: '日常搭配', requiredFacts: ['材质', '尺寸'], priority: 1 },
    userCopy: { headline: '轻盈项链', subline: '日常搭配' },
    styleDirection: { id: 'clean', direction: '干净高级', positiveHint: 'neutral studio background' },
    experience: { summary: '真实样本', rules: ['主体偏大'], sampleIds: ['sample-1'] },
    provider: { id: 'local', capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false,
      textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true } },
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 }, workflowVersion: 'product-fidelity-v1',
  }
}
function report(code: string, message: string): ReviewReport {
  return { status: 'failed', issues: [{ severity: 'error', code, message }], checkedAt: fixedNow().toISOString(), reviewer: 'vision-ai' }
}

test('default local path preserves old builder export and validates independently', async () => {
  const value = input()
  const result = await buildPrompt(value, { now: fixedNow, seed: 7, model: 'local-rules' })
  assert.equal(result.generation.mode, 'local-rules')
  assert.ok(result.generation.fallbackReason)
  assert.ok(result.prompt.uncertaintyFlags.includes(ADAPTER_FALLBACK_FLAG))
  assert.equal(result.validation.valid, true)
  assert.deepEqual(result.validation.checkedFactKeys, ['材质', '尺寸'])
  assert.equal(result.audit.seed, 7)
  assert.equal(result.audit.workflowVersion, 'product-fidelity-v1')
  assert.equal(result.audit.validation.valid, true)
  assert.equal(buildStructuredPrompt(value.assetSpec, value.productFacts, value.categoryProfile).workflowRoute, 'sharp-layout')
  assert.ok(result.prompt.positivePrompt.includes(value.userCopy!.headline!))
  assert.ok(result.prompt.controlHints.includes('local-text-layout'))
  assert.ok(result.prompt.controlHints.includes('experience-rule:主体偏大'))
})

test('injected AI adapter authors descriptive fields without changing fact locks', async () => {
  let received: PromptBuildInput | undefined
  const adapter: PromptAIAdapter = { id: 'fake-local-adapter', build: async (value) => {
    received = value
    return { positivePrompt: 'AI descriptive background only; 材质: 银; 尺寸: 42cm; 轻盈项链; 日常搭配', negativePrompt: 'no text',
      sceneBrief: 'clean studio', lightingBrief: 'soft light', compositionBrief: 'centered', colorBrief: 'neutral',
      controlHints: ['ai-authored'], reasoningSummary: 'translated confirmed facts only' }
  } }
  const result = await buildPrompt(input(), { adapter, now: fixedNow, model: 'fake-model' })
  assert.equal(result.generation.mode, 'ai')
  assert.equal(result.validation.valid, true)
  assert.equal(result.audit.model, 'fake-model')
  assert.equal(received?.assetSpec.role, 'hero')
  assert.equal(received?.styleDirection?.id, 'clean')
  assert.ok(result.prompt.controlHints.includes('ai-authored'))
  assert.ok(result.prompt.subjectLocks.includes('材质: 银'))
})

test('AI adapter receives only confirmed facts and no observed visuals', async () => {
  const value = input()
  value.productFacts.facts.push({ key: 'image.dominant_colors', value: '水晶紫', source: 'image', confidence: 'low', evidenceRefs: ['source:img1'], requiresUserConfirmation: true })
  let received: PromptBuildInput | undefined
  const adapter: PromptAIAdapter = { id: 'sanitized-input-adapter', build: async (adapterInput) => {
    received = adapterInput
    return { positivePrompt: '材质: 银; 尺寸: 42cm; 轻盈项链; 日常搭配', negativePrompt: 'no text',
      sceneBrief: 'clean studio', lightingBrief: 'soft light', compositionBrief: 'centered', colorBrief: 'neutral',
      controlHints: [], reasoningSummary: 'confirmed facts only' }
  } }
  const result = await buildPrompt(value, { adapter, now: fixedNow })
  assert.equal(result.generation.mode, 'ai')
  assert.deepEqual(received?.productFacts.observedVisuals, [])
  assert.deepEqual(received?.productFacts.facts.map((fact) => fact.key), ['材质', '尺寸'])
  assert.equal(value.productFacts.observedVisuals.length, 1)
  assert.equal(value.productFacts.facts.length, 3)
})

test('AI adapter cannot copy unconfirmed observations or invent sensitive claims under a general profile', async () => {
  for (const positivePrompt of [
    '纯银材质；轻盈项链；日常搭配',
    '铂金材质；轻盈项链；日常搭配',
    '牛皮材质；轻盈项链；日常搭配',
    '水晶紫；轻盈项链；日常搭配',
  ]) {
    const value = input()
    value.categoryProfile = getCategoryProfile()
    value.productFacts.facts = [{ key: 'image.dominant_colors', value: '水晶紫', source: 'image', confidence: 'low', evidenceRefs: ['source:img1'], requiresUserConfirmation: true }]
    value.assetSpec.requiredFacts = []
    value.productFacts.observedVisuals = ['纯银']
    const adapter: PromptAIAdapter = { id: 'unconfirmed-claim-adapter', build: async () => ({
      positivePrompt, negativePrompt: '', sceneBrief: 'x', lightingBrief: 'x',
      compositionBrief: 'x', colorBrief: '水晶紫', controlHints: [], reasoningSummary: 'bad',
    }) }
    const result = await buildPrompt(value, { adapter, now: fixedNow })
    assert.equal(result.generation.mode, 'ai')
    const rejected = result.generation.rejectedFields ?? []
    assert.ok(rejected.some((item) => item.field === 'positivePrompt'))
    assert.match(rejected.map((item) => item.reason).join(' '), /未确认视觉观察|未确认事实|未确认敏感宣称/)
    assert.equal(result.validation.valid, true)
  }
})

test('general profile rejects English sensitive claims from an AI adapter', async () => {
  for (const positivePrompt of [
    'pure silver necklace; 轻盈项链; 日常搭配',
    'sterling silver necklace; 轻盈项链; 日常搭配',
    'gold necklace; 轻盈项链; 日常搭配',
    'brass necklace; 轻盈项链; 日常搭配',
    'stainless steel necklace; 轻盈项链; 日常搭配',
    'leather necklace; 轻盈项链; 日常搭配',
    'handmade necklace; 轻盈项链; 日常搭配',
    'hand-made necklace; 轻盈项链; 日常搭配',
    'hand-crafted necklace; 轻盈项链; 日常搭配',
    'hand_made necklace; 轻盈项链; 日常搭配',
    'hand_crafted necklace; 轻盈项链; 日常搭配',
  ]) {
    const value = input()
    value.categoryProfile = getCategoryProfile()
    value.productFacts.facts = []
    value.productFacts.observedVisuals = []
    value.assetSpec.requiredFacts = []
    const adapter: PromptAIAdapter = { id: 'english-claim-adapter', build: async () => ({
      positivePrompt, negativePrompt: '', sceneBrief: 'x', lightingBrief: 'x',
      compositionBrief: 'x', colorBrief: 'warm neutral', controlHints: [], reasoningSummary: 'bad',
    }) }
    const result = await buildPrompt(value, { adapter, now: fixedNow })
    assert.equal(result.generation.mode, 'ai')
    const rejected = result.generation.rejectedFields ?? []
    assert.ok(rejected.some((item) => item.field === 'positivePrompt'))
    assert.match(rejected.map((item) => item.reason).join(' '), /未确认敏感宣称/)
    assert.equal(result.validation.valid, true)
  }
})

test('category term matching respects ASCII word boundaries for legitimate prose', async () => {
  for (const positivePrompt of [
    'golden hour lighting; 轻盈项链; 日常搭配',
    'silvery highlights; 轻盈项链; 日常搭配',
  ]) {
    const value = input()
    value.categoryProfile = getCategoryProfile()
    value.productFacts.facts = []
    value.productFacts.observedVisuals = []
    value.assetSpec.requiredFacts = []
    const adapter: PromptAIAdapter = { id: 'legitimate-prose-adapter', build: async () => ({
      positivePrompt, negativePrompt: '', sceneBrief: 'x', lightingBrief: 'x',
      compositionBrief: 'x', colorBrief: 'warm neutral', controlHints: [], reasoningSummary: 'legitimate prose',
    }) }
    const result = await buildPrompt(value, { adapter, now: fixedNow })
    assert.equal(result.generation.mode, 'ai')
    assert.equal(result.validation.valid, true)
  }
})

test('AI forbidden claims are rejected and fallback is explicitly uncertain', async () => {
  const adapter: PromptAIAdapter = { id: 'bad-adapter', build: async () => ({
    positivePrompt: '永不褪色', negativePrompt: '', sceneBrief: 'x', lightingBrief: 'x',
    compositionBrief: 'x', colorBrief: 'x', controlHints: [], reasoningSummary: 'bad',
  }) }
  const result = await buildPrompt(input(), { adapter, now: fixedNow })
  assert.equal(result.generation.mode, 'ai')
  assert.ok(result.generation.rejectedFields?.some((item) => item.field === 'positivePrompt' && /禁用宣称/.test(item.reason)))
  assert.ok(result.prompt.uncertaintyFlags.some((flag) => flag.includes('回退')))
  assert.equal(result.validation.valid, true)
})

test('AI cannot invent category materials or numeric dimensions', async () => {
  for (const positivePrompt of ['水晶材质; 轻盈项链; 日常搭配', '长度99cm; 轻盈项链; 日常搭配']) {
    const adapter: PromptAIAdapter = { id: 'hallucinating-adapter', build: async () => ({
      positivePrompt, negativePrompt: '', sceneBrief: 'x', lightingBrief: 'x',
      compositionBrief: 'x', colorBrief: 'x', controlHints: [], reasoningSummary: 'bad',
    }) }
    const result = await buildPrompt(input(), { adapter, now: fixedNow })
    assert.equal(result.generation.mode, 'ai')
    assert.ok(result.generation.rejectedFields?.some((item) => item.field === 'positivePrompt'))
    assert.match((result.generation.rejectedFields ?? []).map((item) => item.reason).join(' '), /未确认类目术语|无依据数值/)
  }
})

test('adapter exceptions and malformed output both fall back without API dependencies', async () => {
  for (const adapter of [
    { id: 'throws', build: async () => { throw new Error('offline') } },
    { id: 'malformed', build: async () => ({ positivePrompt: '' }) },
  ] satisfies PromptAIAdapter[]) {
    const result = await buildPrompt(input(), { adapter, now: fixedNow })
    assert.equal(result.generation.mode, 'local-rules')
    assert.ok(result.generation.fallbackReason)
    assert.equal(result.validation.valid, true)
  }
})

test('adapter AbortError propagates instead of becoming a local fallback', async () => {
  const abortError = new DOMException('adapter cancelled', 'AbortError')
  const adapter: PromptAIAdapter = { id: 'aborted-adapter', build: async () => { throw abortError } }
  await assert.rejects(buildPrompt(input(), { adapter, now: fixedNow }), (error: unknown) => error === abortError)
})

test('adapter ABORTED and TimeoutError control errors propagate instead of becoming fallbacks', async () => {
  for (const error of [
    Object.assign(new Error('host cancelled'), { code: 'ABORTED' }),
    Object.assign(new Error('adapter timed out'), { name: 'TimeoutError' }),
  ]) {
    const adapter: PromptAIAdapter = { id: 'control-error-adapter', build: async () => { throw error } }
    await assert.rejects(buildPrompt(input(), { adapter, now: fixedNow }), (received: unknown) => received === error)
  }
})

test('adapter cancellation signal prevents accepting a response after cancellation', async () => {
  const controller = new AbortController()
  const adapter: PromptAIAdapter = { id: 'late-adapter', build: async () => {
    controller.abort(new Error('prompt cancelled'))
    return { positivePrompt: 'good light; 轻盈项链; 日常搭配', negativePrompt: '', sceneBrief: 'x', lightingBrief: 'x',
      compositionBrief: 'x', colorBrief: 'neutral', controlHints: [], reasoningSummary: 'late response' }
  } }
  await assert.rejects(buildPrompt(input(), { adapter, now: fixedNow, signal: controller.signal }), /prompt cancelled/)
})

test('observed visuals cannot authorize unsupported category or numeric claims', () => {
  const value = input()
  value.productFacts.facts = []
  value.assetSpec.requiredFacts = []
  value.productFacts.observedVisuals = ['纯银材质', '长度42cm']
  const prompt = buildStructuredPrompt(value.assetSpec, value.productFacts, value.categoryProfile)
  prompt.positivePrompt += '；纯银材质；长度42cm'
  const validation = validatePromptFacts(value, prompt, fixedNow())
  assert.equal(validation.valid, false)
  assert.ok(validation.issues.some((issue) => issue.code === 'UNCONFIRMED_CATEGORY_TERM'))
  assert.ok(validation.issues.some((issue) => issue.code === 'UNSUPPORTED_NUMERIC_CLAIM'))
})

test('unconfirmed dominant colors stay out of prompt color guidance', () => {
  const value = input()
  value.productFacts.facts.push({ key: 'image.dominant_colors', value: '水晶紫', source: 'image', confidence: 'low', evidenceRefs: ['source:img1'], requiresUserConfirmation: true })
  const prompt = buildStructuredPrompt(value.assetSpec, value.productFacts, value.categoryProfile)
  assert.equal(prompt.colorBrief.includes('水晶紫'), false)
  assert.equal(prompt.positivePrompt.includes('水晶紫'), false)
})

test('required unconfirmed facts and unsupported locks cannot silently pass validation', async () => {
  const value = input()
  value.productFacts.facts[0]!.source = 'inferred'
  value.productFacts.facts[0]!.confidence = 'low'
  value.productFacts.facts[0]!.requiresUserConfirmation = true
  const result = await buildPrompt(value, { now: fixedNow })
  assert.equal(result.validation.valid, false)
  assert.ok(result.validation.issues.some((issue) => issue.code === 'REQUIRED_FACT_UNCONFIRMED'))
  const valid = input()
  const prompt = buildStructuredPrompt(valid.assetSpec, valid.productFacts, valid.categoryProfile)
  prompt.subjectLocks.push('材质: 黄金')
  assert.ok(validatePromptFacts(valid, prompt, fixedNow()).issues.some((issue) => issue.code === 'UNSUPPORTED_SUBJECT_LOCK'))
})

test('provider capability and budget consume constraints and warnings are surfaced', async () => {
  const value = input()
  value.assetSpec.sceneVariant = { key: 'v1', sceneId: 'neutral-studio', sceneDirection: 'studio',
    lightingDirection: 'soft', compositionId: 'center', compositionDirection: 'center', productScale: 0.7, denoise: 0.25 }
  const result = await buildPrompt(value, { now: fixedNow })
  assert.equal(result.prompt.workflowRoute, 'sharp-layout')
  assert.ok(result.warnings.some((warning) => warning.includes('不支持 mask')), JSON.stringify(result.warnings))
  value.assetSpec.width = 750
  const ratioResult = await buildPrompt(value, { now: fixedNow })
  assert.ok(ratioResult.warnings.some((warning) => warning.includes('支持列表')))
})

test('input hash is deterministic and budget contradictions fail before adapter invocation', async () => {
  const a = input(), b = input()
  assert.equal(hashPromptInput(a), hashPromptInput(b))
  a.budget.maxCloudCalls = 1
  let called = false
  await assert.rejects(buildPrompt(a, { adapter: { id: 'never', build: async () => { called = true; return {} } } }), /maxCloudCalls/)
  assert.equal(called, false)
})

test('failure attribution separates prompt, provider, facts and human uncertainty', () => {
  assert.equal(attributPromptFailure(report('TEXT_INCORRECT', 'wrong copy')).category, 'prompt')
  assert.equal(attributPromptFailure(report('LOW_RESOLUTION', 'small')).category, 'provider')
  assert.equal(attributPromptFailure(report('REQUIRED_FACT_MISSING', 'missing')).category, 'facts')
  const human = attributPromptFailure({ status: 'needs-human', issues: [], checkedAt: fixedNow().toISOString(), reviewer: 'local-rules' })
  assert.equal(human.category, 'needs-human')
  assert.equal(suggestRegeneration(human).action, 'human-review')
})

test('revision creates linked child audit with attribution and regeneration suggestion', async () => {
  const value = input()
  const parent = await buildPrompt(value, { now: fixedNow })
  const child = await revisePrompt(value, parent.audit, report('TEXT_INCORRECT', 'copy is unclear'), { now: fixedNow })
  assert.equal(child.audit.parentRunId, parent.audit.id)
  assert.equal(child.audit.revision, parent.audit.revision + 1)
  assert.notEqual(child.audit.id, parent.audit.id)
  assert.equal(child.audit.attribution?.category, 'prompt')
  assert.equal(child.audit.suggestion?.action, 'revise-prompt')
  assert.ok(child.audit.inputHash !== parent.audit.inputHash)
  assert.ok(child.prompt.positivePrompt.includes('本轮修订要求'))
})

test('fact failures advise no retry and passed reports cannot be revised', async () => {
  const value = input()
  const parent = await buildPrompt(value, { now: fixedNow })
  const child = await revisePrompt(value, parent.audit, report('REQUIRED_FACT_MISSING', 'missing'), { now: fixedNow })
  assert.equal(child.audit.suggestion?.action, 'no-retry')
  assert.equal(child.audit.suggestion?.requiresHuman, true)
  await assert.rejects(revisePrompt(value, parent.audit, { status: 'passed', issues: [], checkedAt: fixedNow().toISOString(), reviewer: 'local-rules' }), /passed review/)
})

test('no-retry child revisions sharing input and prompt hashes persist as independent audit versions', async () => {
  const value = input()
  const parent = await buildPrompt(value, { now: fixedNow })
  const child = await revisePrompt(value, parent.audit, report('REQUIRED_FACT_MISSING', 'missing'), { now: fixedNow })
  assert.equal(child.audit.suggestion?.action, 'no-retry')
  assert.equal(child.audit.inputHash, parent.audit.inputHash)
  assert.deepEqual(child.prompt, parent.prompt)
  assert.notEqual(child.audit.id, parent.audit.id)

  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-no-retry-audit-'))
  const store = openLearningStore({ dataDir })
  try {
    store.recordPromptRun(parent.audit)
    assert.equal(store.recordPromptRun(child.audit).id, parent.audit.id)
    store.recordPromptAudit(parent.audit)
    store.recordPromptAudit(child.audit)
    store.recordPromptAudit(child.audit)
    assert.equal(store.getLearningSummary().promptRuns, 1)
    assert.deepEqual(store.listPromptAudits(parent.audit.inputHash).map(item => item.id).sort(), [parent.audit.id, child.audit.id].sort())
    const reopened = openLearningStore({ dataDir })
    try {
      assert.equal(reopened.getPromptAudit(parent.audit.id)?.revision, 1)
      assert.equal(reopened.getPromptAudit(child.audit.id)?.revision, 2)
      assert.equal(reopened.getPromptAudit(child.audit.id)?.suggestion?.action, 'no-retry')
    } finally { reopened.close() }
  } finally {
    store.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
