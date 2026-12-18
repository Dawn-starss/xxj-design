import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import type { GenerationRequest, GenerationResult, ImageProvider, ProductFacts, ProviderContext } from '../src/core/types.ts'
import { verifyAgentDirectionSampleEvidence, sampleCandidatesHash } from '../src/agent/directionSampleEvidence.ts'
import { produceVerifiedAgentDirectionSampleSet, type AgentDirectionSampleReviewInput } from '../src/agent/directionSamples.ts'
import { scoreAgentDirectionSample } from '../src/agent/directionSampleScorer.ts'
import {
  agentTaskStateSchema,
  askUserOnce,
  createAgentTaskState,
  restoreAgentTaskState,
  transitionAgentTask,
  verifyDirectionSampleReviews,
  type AgentSourceImage,
  type AgentTaskState,
  type ProductGroup,
} from '../src/agent/interaction.ts'
import { signCanonicalPayload } from '../src/agent/stateSigning.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { openLearningStore } from '../src/learning/store.ts'
import { completeAnalysisForTest, saveAnalysisForTest } from './agentSkuFixture.ts'
import { planDirectionCandidates } from '../src/agent/directionPlanning.ts'
import { loadComfyWorkflow } from '../src/providers/comfyWorkflow.ts'
import { createAgentDirectionSampleTools } from '../src/tools/agentDirectionSamples.ts'

const now = '2026-12-03T00:00:00.000Z'
const storageKey = 'direction-sample-test-storage-key-at-least-32-chars'
const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-direction-samples-'))
const workflowPath = fileURLToPath(new URL('../workflows/comfyui/product-fidelity-v1.json', import.meta.url))
const workflow = await loadComfyWorkflow(workflowPath)
const workflowHash = sha256(stableJson(workflow))
const sourcePng = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#c8a97e' } }).png().toBuffer()
const alternateSourcePng = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#7e9ec8' } }).png().toBuffer()
after(() => rmSync(fixtureDir, { recursive: true, force: true }))

test('direction sampling healthcheck fails closed before generation or state changes', async (t) => {
  let timeoutSignal: AbortSignal | undefined
  const cases: Array<{ name: string; healthcheck: ImageProvider['healthcheck']; timeout?: number; expected: RegExp }> = [
    { name: 'unhealthy', healthcheck: async () => ({ ok: false, detail: 'offline' }), expected: /healthcheck failed: offline/ },
    { name: 'throws', healthcheck: async () => { throw new Error('probe-threw') }, expected: /healthcheck failed: probe-threw/ },
    { name: 'timeout', healthcheck: async (context) => { timeoutSignal = context?.signal; return new Promise(() => {}) }, timeout: 5, expected: /healthcheck timed out after 5 ms/ },
  ]
  for (const [index, scenario] of cases.entries()) {
    const { initial, grouped, state } = await samplingStateChain()
    const anchor = new MemoryAgentTaskStateAnchor()
    const directory = join(fixtureDir, 'healthcheck-' + index + '-state')
    const outputDirectory = join(fixtureDir, 'healthcheck-' + index + '-output')
    const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
    await store.save(initial)
    await store.save(grouped)
    await saveAnalysisForTest(store, state)
    const { provider, calls } = fakeProvider({ healthcheck: scenario.healthcheck })
    const tools = createAgentDirectionSampleTools({ stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory, healthcheckTimeoutMs: scenario.timeout ?? 1_000, now: () => now })
    await assert.rejects(tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' }), scenario.expected, scenario.name)
    if (scenario.name === 'timeout') assert.equal(timeoutSignal?.aborted, true, 'timeout must abort the in-flight healthcheck')
    assert.equal(calls.length, 0, scenario.name + ' must not generate')
    assert.equal((await store.load(state.taskId)).revision, state.revision, scenario.name + ' must not advance revision')
    assert.deepEqual(existsSync(outputDirectory) ? readdirSync(outputDirectory) : [], [], scenario.name + ' must not leave staging entries')
    t.after(() => rmSync(directory, { recursive: true, force: true }))
  }
})

function image(id: string, bytes: Buffer = sourcePng): AgentSourceImage {
  const path = join(fixtureDir, id + '.png')
  writeFileSync(path, bytes)
  return { id, path, hash: sha256(bytes), width: 32, height: 32 }
}

function groupFor(sources: AgentSourceImage[], productId = 'product-1'): ProductGroup {
  return { id: 'group-product-1', productId, sourceImageIds: sources.map((source) => source.id), primaryImageId: sources[0]!.id, status: 'grouped' }
}

function factsFor(sources: AgentSourceImage[], productId = 'product-1'): ProductFacts {
  return {
    productId,
    sourceImages: sources,
    facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + sources[0]!.id], requiresUserConfirmation: false }],
    observedVisuals: ['一对发夹'], uncertainties: [], forbiddenClaims: [], skuMetadata: [],
  }
}

async function samplingStateChain(sources = [image('sample-source')], productId = 'product-1'): Promise<{ initial: AgentTaskState; grouped: AgentTaskState; state: AgentTaskState }> {
  const initial = await createAgentTaskState({ sourceImages: sources, now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [groupFor(sources, productId)] }, now, { storageKey })
  const state = completeAnalysisForTest(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [factsFor(sources, productId)] }, now, { storageKey })
  return { initial, grouped, state }
}

async function samplingState(sources = [image('sample-source')], productId = 'product-1'): Promise<AgentTaskState> {
  return (await samplingStateChain(sources, productId)).state
}

const reviewer = async (input: AgentDirectionSampleReviewInput) => scoreAgentDirectionSample({
  candidate: input.candidate, sourceImage: input.sourceImage, imagePath: input.imagePath,
  imageHash: input.imageHash, width: input.width, height: input.height,
})

function fakeProvider(options: { id?: string; localOnly?: boolean; maxBatch?: number; cloudCalls?: number; endpointOrigin?: string; requestHash?: string; inputHashes?: string[]; duplicatePixels?: boolean; whiteProducts?: boolean; blockedProducts?: boolean; outputRoot?: string; healthcheck?: ImageProvider['healthcheck']; onGenerate?: (request: GenerationRequest) => Promise<void> | void } = {}) {
  const calls: GenerationRequest[] = []
  const contexts: ProviderContext[] = []
  const outputs: string[] = []
  let sequence = 0
  const provider: ImageProvider = {
    id: options.id ?? 'comfyui',
    capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: options.maxBatch ?? 1, supportedRatios: ['1:1'], localOnly: options.localOnly ?? true, costPerImage: 0 },
    healthcheck: options.healthcheck ?? (async () => ({ ok: true })),
    generate: async (request, context): Promise<GenerationResult> => {
      contexts.push(context)
      if (context?.signal?.aborted) throw new Error('generation aborted')
      calls.push(request)
      await options.onGenerate?.(request)
      sequence += 1
      const outputPath = join(options.outputRoot ?? fixtureDir, 'sample-output-' + sequence + '-' + Math.random().toString(16).slice(2) + '.png')
      const background = options.duplicatePixels ? '#c8a97e' : ['#d8c3a5', '#eeeeee', '#c7d3cc'][(sequence - 1) % 3] ?? '#c7d3cc'
      const blockedBackground = ['#1c1c1c', '#3a3a3a', '#565656'][(sequence - 1) % 3] ?? '#1c1c1c'
      const bytes = options.blockedProducts
        ? await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" fill="${blockedBackground}"/><circle cx="${4 + (sequence % 5) * 8}" cy="${6 + (sequence % 4) * 9}" r="1.5" fill="#ffffff"/></svg>`)).removeAlpha().png().toBuffer()
        : options.whiteProducts
        ? await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" fill="${background}"/><path d="M0 ${sequence * 3} L48 ${sequence * 3 + 5}" stroke="#202124" stroke-width="2"/><circle cx="${sequence * 7}" cy="7" r="3" fill="#ffffff"/><rect x="12" y="10" width="24" height="28" fill="#ffffff"/></svg>`)).flatten({ background }).removeAlpha().png().toBuffer()
        : await sharp({ create: { width: 48, height: 48, channels: 3, background } })
          .png(options.duplicatePixels ? { compressionLevel: sequence } : {}).toBuffer()
      writeFileSync(outputPath, bytes)
      outputs.push(outputPath)
      return {
        assetId: request.assetSpec.id, providerId: 'comfyui', workflowId: workflow.meta.id, seed: request.seed,
        outputPaths: [outputPath], editableLayers: [], usage: { attempts: 1, successes: 1, cloudCalls: options.cloudCalls ?? 0 }, warnings: [],
        provenance: { inputHashes: options.inputHashes ?? request.sourceImages.map((path) => sha256(readFileSync(path))), promptVersion: workflow.meta.id, createdAt: now, executionId: 'execution-' + sequence, requestHash: options.requestHash ?? sha256(stableJson(request)), workflowHash, endpointOrigin: options.endpointOrigin ?? 'http://127.0.0.1:8188' },
      }
    },
  }
  return { provider, calls, contexts, outputs }
}

test('direction sampling reuses the supplied workflow object for every generation', async () => {
  const state = await samplingState()
  const { provider, contexts } = fakeProvider()
  const executionWorkflow = structuredClone(workflow)
  await produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory: join(fixtureDir, 'workflow-identity-output'),
    providerOutputRoot: fixtureDir,
    workflowPath,
    execution: { workflow: executionWorkflow, workflowPath, comfyBaseUrl: 'http://127.0.0.1:8188' },
    reviewer,
    now: () => now,
  })
  assert.equal(contexts.length, 3)
  for (const context of contexts) {
    assert.equal(context.workflow, executionWorkflow)
    assert.equal(context.workflowPath, workflowPath)
    assert.equal(context.comfyBaseUrl, 'http://127.0.0.1:8188')
  }
})

test('three real local samples bind evidence, commit atomically and cold restore', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const outputDirectory = join(fixtureDir, 'success-output')
  const { provider, calls, outputs } = fakeProvider()
  const factsBefore = stableJson(state.productAnalyses)
  const produced = await produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, { outputDirectory, providerOutputRoot: fixtureDir, workflowPath, reviewer, now: () => now })
  assert.equal(calls.length, 3)
  assert.equal(stableJson(state.productAnalyses), factsBefore)
  assert.deepEqual(calls[1]!.prompt.subjectLocks, calls[0]!.prompt.subjectLocks)
  assert.deepEqual(calls[2]!.prompt.subjectLocks, calls[0]!.prompt.subjectLocks)
  const promptsWithoutSeed = calls.map(({ seed: _seed, ...request }) => stableJson(request))
  assert.equal(new Set(promptsWithoutSeed).size, 3)
  for (const [index, candidate] of produced.candidates.entries()) {
    const prompt = calls[index]!.prompt
    assert.ok(prompt.positivePrompt.includes(candidate.directionId))
    for (const color of candidate.palette) assert.ok(prompt.positivePrompt.includes(color))
    assert.ok(prompt.positivePrompt.includes(candidate.backgroundGuidance))
    assert.ok(prompt.positivePrompt.includes(candidate.composition))
    assert.ok(prompt.positivePrompt.includes(candidate.lighting))
    assert.ok(prompt.positivePrompt.includes(candidate.positiveHint!))
    assert.ok(prompt.negativePrompt.includes(candidate.negativeHint!))
    assert.equal(prompt.sceneBrief, candidate.backgroundGuidance)
    assert.ok(prompt.compositionBrief.includes(candidate.composition))
    assert.equal(prompt.lightingBrief, candidate.lighting)
    assert.equal(prompt.workflowRoute, 'comfyui-img2img')
    assert.ok(prompt.controlHints.includes('direction-sample'))
  }
  assert.equal(produced.reviews.length, 3)
  assert.equal(outputs.every((outputPath) => !existsSync(outputPath)), true, 'provider raw outputs must be removed after verified copy')
  assert.equal(Object.isFrozen(produced.evidence), true)
  assert.equal(produced.evidence.providerId, 'comfyui')
  assert.equal(produced.evidence.cloudCalls, 0)
  assert.equal(produced.evidence.endpointOrigin, 'http://127.0.0.1:8188')
  assert.equal(produced.evidence.workflowHash, workflowHash)
  assert.equal(new Set(produced.reviews.map((review) => review.imageHash)).size, 3)
  assert.equal(existsSync(calls[0]!.sourceImages[0]!), false)
  assert.equal(sha256(readFileSync(state.sourceImages[0]!.path)), state.sourceImages[0]!.hash)

  const selected = transitionAgentTask(state, { type: 'direction-samples-reviewed', productId: 'product-1', candidates: produced.candidates, reviews: produced.reviews, evidence: produced.evidence }, now, { storageKey })
  assert.equal(selected.phase, 'direction-selection')
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'state-success')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  await store.save(selected)
  const coldStore = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  const restored = await coldStore.load(state.taskId)
  assert.equal(restored.revision, selected.revision)
  assert.deepEqual(restored.directionSampleEvidence, selected.directionSampleEvidence)
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('committing samples rewrites each candidate sample state from its verified review', async (t) => {
  const state = await samplingState()
  const { provider } = fakeProvider()
  const produced = await produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory: join(fixtureDir, 'sample-state-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer, now: () => now,
  })
  // Sampling proves the images; only the state machine turns that proof into a sample record.
  assert.ok(produced.candidates.every((candidate) => candidate.sampleState?.status === 'not-generated'))
  assert.equal(produced.evidence.candidatesHash, sampleCandidatesHash(produced.candidates))
  const selected = transitionAgentTask(state, { type: 'direction-samples-reviewed', productId: 'product-1', candidates: produced.candidates, reviews: produced.reviews, evidence: produced.evidence }, now, { storageKey })
  const stored = selected.directionCandidates['product-1']!
  assert.equal(stored.length, 3)
  for (const [index, candidate] of stored.entries()) {
    const review = selected.directionReviews['product-1']!.find((item) => item.candidateId === candidate.id)!
    const sampleState = candidate.sampleState
    assert.ok(sampleState?.status === 'generated')
    assert.equal(sampleState.realSample, true)
    assert.equal(sampleState.sampleSetId, review.sampleSetId)
    assert.equal(sampleState.imageHash, review.imageHash)
    assert.equal('imagePath' in sampleState, false, 'the record references the review instead of duplicating a filesystem path')
    const { sampleState: _stored, ...planning } = candidate
    const { sampleState: _sampled, ...original } = produced.candidates[index]!
    assert.deepEqual(planning, original, 'committing samples must not change the sampled planning text')
  }
  // The evidence stays bound to the stored candidates although their sample record changed.
  assert.equal(selected.directionSampleEvidence['product-1']?.candidatesHash, sampleCandidatesHash(stored))
  const restored = await restoreAgentTaskState(JSON.parse(JSON.stringify(selected)), { storageKey, minimumRevision: selected.revision })
  assert.deepEqual(restored.directionCandidates['product-1'], stored)
  t.after(() => rmSync(join(fixtureDir, 'sample-state-output'), { recursive: true, force: true }))
})

test('a stored sample state must quote the verified review and stays bound to the sampled planning text', async (t) => {
  const state = await samplingState()
  const { provider } = fakeProvider()
  const produced = await produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory: join(fixtureDir, 'forged-sample-state-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer, now: () => now,
  })
  const selected = transitionAgentTask(state, { type: 'direction-samples-reviewed', productId: 'product-1', candidates: produced.candidates, reviews: produced.reviews, evidence: produced.evidence }, now, { storageKey })
  interface Shape {
    directionCandidates: Record<string, Array<Record<string, unknown>>>
    directionSampleEvidence: Record<string, { candidatesHash: string }>
  }
  const forge = (mutate: (shape: Shape) => void): unknown => {
    const shape = JSON.parse(JSON.stringify(selected)) as Shape
    mutate(shape)
    return shape
  }
  assert.equal(agentTaskStateSchema.safeParse(forge(() => {})).success, true)
  const cases: Array<{ name: string; mutate: (shape: Shape) => void; expected: RegExp | null }> = [
    { name: 'image hash from another sample', mutate: (shape) => { shape.directionCandidates['product-1']![0]!.sampleState = { status: 'generated', realSample: true, sampleSetId: produced.sampleSetId, imageHash: '0'.repeat(64), reason: 'forged' } }, expected: /Generated direction sample state must match its verified sample review/ },
    { name: 'sample set from another run', mutate: (shape) => { (shape.directionCandidates['product-1']![0]!.sampleState as Record<string, unknown>).sampleSetId = 'direction_samples_other' }, expected: /Generated direction sample state must match its verified sample review/ },
    { name: 'generated record without its review hash', mutate: (shape) => { shape.directionCandidates['product-1']![0]!.sampleState = { status: 'generated', realSample: true } }, expected: null },
    { name: 'planning-time record left stale beside sampled evidence', mutate: (shape) => { shape.directionCandidates['product-1']![0]!.sampleState = { status: 'not-generated', realSample: false, imagePath: null, reason: 'stale' } }, expected: /must record their generated sample state/ },
    { name: 'planning text edited after sampling', mutate: (shape) => { shape.directionCandidates['product-1']![0]!.rationale = 'edited after sampling' }, expected: /Direction candidates must match the bound product analysis and category profile/ },
    { name: 'evidence hash from neither the exact nor the planning candidates', mutate: (shape) => { shape.directionSampleEvidence['product-1']!.candidatesHash = '0'.repeat(64) }, expected: /Direction sample evidence must match/ },
  ]
  for (const scenario of cases) {
    const outcome = agentTaskStateSchema.safeParse(forge(scenario.mutate))
    assert.equal(outcome.success, false, scenario.name)
    if (scenario.expected) assert.match(JSON.stringify(outcome.error.issues), scenario.expected, scenario.name)
  }
  t.after(() => rmSync(join(fixtureDir, 'forged-sample-state-output'), { recursive: true, force: true }))
})

test('states signed before the sample state rewrite still restore and continue', async (t) => {
  const state = await samplingState()
  const { provider } = fakeProvider()
  const produced = await produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory: join(fixtureDir, 'pre-rewrite-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer, now: () => now,
  })
  const committed = transitionAgentTask(state, { type: 'direction-samples-reviewed', productId: 'product-1', candidates: produced.candidates, reviews: produced.reviews, evidence: produced.evidence }, now, { storageKey })
  // What earlier reducers wrote: the candidates exactly as sampled, still
  // "not-generated", with evidence hashed over those exact candidates. Tasks signed
  // before the pool gained its `source` marker carry the same candidates without it.
  const { stateSignature: _signature, ...rest } = JSON.parse(JSON.stringify(committed)) as AgentTaskState
  type StoredCandidates = AgentTaskState['directionCandidates'][string]
  const asSampled = structuredClone(produced.candidates) as StoredCandidates
  const beforeSourceMarker = asSampled.map(({ source: _source, ...candidate }) => candidate) as StoredCandidates
  for (const [label, candidates] of [['as sampled', asSampled], ['before the source marker', beforeSourceMarker]] as const) {
    const preRewrite: AgentTaskState = {
      ...rest,
      directionCandidates: { 'product-1': structuredClone(candidates) },
      directionSampleEvidence: { 'product-1': { ...rest.directionSampleEvidence['product-1']!, candidatesHash: sha256(stableJson(candidates)) } },
    }
    assert.equal(agentTaskStateSchema.safeParse(preRewrite).success, true, label)
    await verifyAgentDirectionSampleEvidence(preRewrite.directionSampleEvidence['product-1'], {
      taskId: state.taskId, productId: 'product-1',
      sourceImages: [{ id: state.sourceImages[0]!.id, hash: state.sourceImages[0]!.hash }],
      analysis: state.productAnalyses[0]!, categoryProfile: state.categoryProfile!,
      candidates: preRewrite.directionCandidates['product-1']!, reviews: preRewrite.directionReviews['product-1']!,
    })
    const restored = await restoreAgentTaskState({ ...preRewrite, stateSignature: signCanonicalPayload(preRewrite, storageKey) }, { storageKey, minimumRevision: committed.revision })
    assert.ok(restored.directionCandidates['product-1']?.every((candidate) => candidate.sampleState?.status === 'not-generated'), label)
    // A restored earlier task is still a trusted, transitionable state.
    const continued = askUserOnce(restored, [{ id: 'pre-rewrite-continue', code: 'brand-direction', kind: 'brand-direction', question: '确认品牌调性？', required: true }], now, { storageKey })
    assert.equal(continued.revision, restored.revision + 1, label)
    assert.equal(continued.phase, 'awaiting-user', label)
  }
  t.after(() => rmSync(join(fixtureDir, 'pre-rewrite-output'), { recursive: true, force: true }))
})

function aiCandidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    directionId: 'ai-sharp', name: 'AI 清晰编辑', styleId: 'sharp-clean-editorial',
    composition: '商品完整居中，保留标题安全区', lighting: '柔和均匀光，保留商品原始颜色',
    backgroundGuidance: '中性浅色摄影台，不添加道具', palette: ['#FFFFFF', '#202124'],
    narrative: '中性浅色与稳定留白突出商品本体', fidelityConstraints: ['不得改变商品轮廓、颜色与材质'], reasoning: '首屏识别效率优先',
    ...overrides,
  }
}

function aiPlan() {
  return {
    candidates: [
      aiCandidate(),
      aiCandidate({
        directionId: 'ai-warm', name: 'AI 暖调陈列', styleId: 'warm-editorial', composition: '非对称留白，商品置于稳定基座',
        lighting: '柔和暖色侧光', backgroundGuidance: '暖色渐变摄影台', palette: ['#F5EFE6', '#5B4636'],
        narrative: '暖色与编辑式留白建立质感', reasoning: '与清晰基线形成温度差异',
      }),
      aiCandidate({
        directionId: 'ai-soft', name: 'AI 轻生活', styleId: 'soft-lifestyle', composition: '商品偏居一侧，留出呼吸空间',
        lighting: '自然窗光，低对比', backgroundGuidance: '低对比浅色生活背景', palette: ['#FBF8F3', '#B9A98F'],
        narrative: '自然光感与负空间支持叙事', reasoning: '补充轻生活语义',
      }),
    ],
  }
}

async function storedSamplingState(prefix: string, sources?: AgentSourceImage[], productId = 'product-1') {
  const { initial, grouped, state } = await samplingStateChain(sources, productId)
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, prefix + '-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  return { state, anchor, directory, store, analyzed: state }
}

test('AI-planned directions commit with their samples and stay bound to the sampled planning text', async (t) => {
  const { state, anchor, directory, store, analyzed } = await storedSamplingState('ai-direction')
  const { provider, calls } = fakeProvider()
  const tools = createAgentDirectionSampleTools({ stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory: join(fixtureDir, 'ai-direction-output'), now: () => now })
  // Three real generations are spent before the commit, so the commit must accept what was sampled.
  const result = await tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1', directionPlan: aiPlan() })
  assert.equal(calls.length, 3)
  assert.equal(result.directionSource, 'ai')
  assert.equal(result.phase, 'direction-selection')
  assert.equal(result.warnings, undefined)
  const cold = await new FileAgentTaskStateStore({ directory, storageKey, anchor }).load(state.taskId)
  const stored = cold.directionCandidates['product-1']!
  assert.deepEqual(stored.map((candidate) => candidate.directionId), ['ai-sharp', 'ai-warm', 'ai-soft'])
  assert.deepEqual(stored.map((candidate) => candidate.source), ['ai', 'ai', 'ai'])
  assert.ok(stored.every((candidate) => candidate.sampleState?.status === 'generated'))
  assert.equal(cold.directionSampleEvidence['product-1']?.candidatesHash, sampleCandidatesHash(stored))
  for (const [index, candidate] of stored.entries()) {
    assert.ok(calls[index]!.prompt.positivePrompt.includes(candidate.positiveHint!), 'the sampler must receive the stored planning text')
    assert.ok(calls[index]!.prompt.positivePrompt.includes(candidate.directionId))
  }

  interface Shape { directionCandidates: Record<string, Array<Record<string, unknown>>> }
  const forge = (mutate: (shape: Shape) => void): unknown => {
    const shape = JSON.parse(JSON.stringify(cold)) as Shape
    mutate(shape)
    return shape
  }
  assert.equal(agentTaskStateSchema.safeParse(forge(() => {})).success, true)
  for (const scenario of [
    { name: 'AI planning text edited after sampling', mutate: (shape: Shape) => { shape.directionCandidates['product-1']![0]!.positiveHint = 'edited after sampling' } },
    { name: 'AI rationale edited after sampling', mutate: (shape: Shape) => { shape.directionCandidates['product-1']![1]!.rationale = 'edited after sampling' } },
    { name: 'AI candidate relabelled after sampling', mutate: (shape: Shape) => { shape.directionCandidates['product-1']![0]!.source = 'fallback' } },
  ]) {
    const outcome = agentTaskStateSchema.safeParse(forge(scenario.mutate))
    assert.equal(outcome.success, false, scenario.name)
    assert.match(JSON.stringify(outcome.error?.issues), /or be bound to verified sample evidence/, scenario.name)
  }

  // Before sampling there is no evidence to bind AI candidates to, so they cannot enter signed state.
  const unbound = JSON.parse(JSON.stringify(analyzed)) as Shape
  unbound.directionCandidates = { 'product-1': structuredClone(planDirectionCandidates({ facts: state.productAnalyses[0]!, profile: state.categoryProfile!, plan: aiPlan() }).candidates) as Array<Record<string, unknown>> }
  assert.equal(agentTaskStateSchema.safeParse(unbound).success, false)
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('a rejected AI plan still samples and commits the deterministic pool with a visible warning', async (t) => {
  const { state, anchor, directory, store } = await storedSamplingState('rejected-ai-direction')
  const { provider, calls } = fakeProvider()
  const tools = createAgentDirectionSampleTools({ stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory: join(fixtureDir, 'rejected-ai-direction-output'), now: () => now })
  const result = await tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1', directionPlan: { candidates: [] } })
  assert.equal(calls.length, 3)
  assert.equal(result.directionSource, 'fallback')
  assert.match(result.warnings?.[0] ?? '', /AI direction plan was rejected/)
  const cold = await store.load(state.taskId)
  const stored = cold.directionCandidates['product-1']!
  assert.deepEqual(stored.map((candidate) => candidate.source), ['fallback', 'fallback', 'fallback'])
  assert.ok(stored.every((candidate) => candidate.sampleState?.status === 'generated'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('direction sampling forwards the abort signal and stops before the next provider call', async () => {
  const state = await samplingState()
  const controller = new AbortController()
  const { provider, calls, contexts } = fakeProvider({ onGenerate: () => controller.abort() })
  await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory: join(fixtureDir, 'aborted-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer, signal: controller.signal,
  }), /generation aborted/)
  assert.equal(calls.length, 1)
  assert.equal(contexts.length, 2)
  assert.equal(contexts[0]?.signal, controller.signal)
  assert.equal(contexts[1]?.signal, controller.signal)
})

test('direction sampling rejects non-local or batched providers before generation', async () => {
  const state = await samplingState()
  for (const options of [{ id: 'fake' }, { localOnly: false }, { maxBatch: 2 }]) {
    const { provider, calls } = fakeProvider(options)
    await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, { outputDirectory: join(fixtureDir, 'rejected'), providerOutputRoot: fixtureDir, workflowPath, reviewer }), /local ComfyUI provider/)
    assert.equal(calls.length, 0)
  }
})

test('direction sampling rejects forged request and input hash provenance', async () => {
  const state = await samplingState()
  for (const options of [{ requestHash: '0'.repeat(64) }, { inputHashes: ['0'.repeat(64)] }]) {
    const { provider } = fakeProvider(options)
    await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, { outputDirectory: join(fixtureDir, 'forged-provenance-' + Math.random().toString(16).slice(2)), providerOutputRoot: fixtureDir, workflowPath, reviewer }), /provenance/i)
  }
})

test('multi-source groups fail closed instead of silently selecting the primary image', async () => {
  const state = await samplingState([image('multi-a'), image('multi-b', alternateSourcePng)])
  {
    const { provider, calls } = fakeProvider()
    await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
      outputDirectory: join(fixtureDir, 'multi-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer,
    }), /explicit sourceImageId|multi-source/i)
    assert.equal(calls.length, 0, 'missing selection must not generate')
  }
  {
    const { provider, calls } = fakeProvider()
    await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
      outputDirectory: join(fixtureDir, 'multi-foreign-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer,
      sourceImageId: 'foreign-source',
    }), /sourceImageId does not belong to the product group/)
    assert.equal(calls.length, 0, 'foreign selection must not generate')
  }
})

test('multi-source sampling binds generation and evidence to the explicitly selected member', async (t) => {
  const sources = [image('selectable-a'), image('selectable-b', alternateSourcePng)]
  const state = await samplingState(sources)
  const selected = state.sourceImages.find((item) => item.id === 'selectable-b')!
  const unselected = state.sourceImages.find((item) => item.id === 'selectable-a')!
  const snapshots: string[] = []
  const reviewInputs: AgentDirectionSampleReviewInput[] = []
  const { provider, calls } = fakeProvider({
    onGenerate: (request) => {
      assert.equal(request.sourceImages.length, 1)
      snapshots.push(sha256(readFileSync(request.sourceImages[0]!)))
    },
  })
  const capturingReviewer = async (input: AgentDirectionSampleReviewInput) => {
    reviewInputs.push(input)
    return reviewer(input)
  }
  const outputDirectory = join(fixtureDir, 'selected-source-output')
  const produced = await produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory, providerOutputRoot: fixtureDir, workflowPath, reviewer: capturingReviewer,
    sourceImageId: 'selectable-b', now: () => now,
  })
  assert.equal(calls.length, 3)
  assert.ok(calls.every((call) => call.assetSpec.sourceImageId === 'selectable-b'))
  assert.deepEqual(snapshots, [selected.hash, selected.hash, selected.hash])
  assert.equal(reviewInputs.length, 3)
  assert.ok(reviewInputs.every((input) => input.sourceImage.id === 'selectable-b' && input.sourceImage.hash === selected.hash))
  assert.deepEqual(produced.evidence.sourceImageIds, ['selectable-a', 'selectable-b'])
  assert.deepEqual(produced.evidence.sourceImageHashes, {
    'selectable-a': unselected.hash,
    'selectable-b': selected.hash,
  })
  assert.equal(produced.evidence.sourceImageId, 'selectable-b')
  assert.ok(produced.reviews.every((review) => review.scorer?.sourceImageHash === selected.hash))
  const verified = await verifyAgentDirectionSampleEvidence(produced.evidence, {
    taskId: state.taskId, productId: 'product-1',
    sourceImages: sources.map((source) => ({ id: source.id, hash: source.hash })),
    analysis: state.productAnalyses[0]!, categoryProfile: state.categoryProfile!, candidates: produced.candidates, reviews: produced.reviews,
  })
  assert.equal(verified.sourceImageId, 'selectable-b')
  t.after(() => rmSync(outputDirectory, { recursive: true, force: true }))
})

test('multi-source selection fails closed on stale input and tampered evidence', async (t) => {
  const sources = [image('fail-a'), image('fail-b', alternateSourcePng)]
  const state = await samplingState(sources)
  const selected = state.sourceImages.find((item) => item.id === 'fail-b')!

  const corruptedState = await samplingState([image('corrupt-a'), image('corrupt-b', alternateSourcePng)])
  const corruptedSelected = corruptedState.sourceImages.find((item) => item.id === 'corrupt-b')!
  writeFileSync(corruptedSelected.path, 'corrupted-before-sampling')
  const corrupted = fakeProvider()
  await assert.rejects(produceVerifiedAgentDirectionSampleSet(corruptedState, 'product-1', corrupted.provider, {
    outputDirectory: join(fixtureDir, 'corrupt-before-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer,
    sourceImageId: 'corrupt-b',
  }), /source or output hash|source image hash/i)
  assert.equal(corrupted.calls.length, 0, 'hash mismatch must fail before generation')

  {
    const { provider, calls } = fakeProvider({ onGenerate: () => writeFileSync(selected.path, 'changed-during-sampling') })
    await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
      outputDirectory: join(fixtureDir, 'stale-selected-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer,
      sourceImageId: 'fail-b',
    }), /source or output hash|source image hash/i)
    assert.equal(calls.length, 1)
  }
  {
    const staleSources = [image('stale-unselected-a'), image('stale-unselected-b', alternateSourcePng)]
    const staleState = await samplingState(staleSources)
    const staleUnselected = staleState.sourceImages.find((item) => item.id === 'stale-unselected-a')!
    const { provider, calls } = fakeProvider({ onGenerate: () => writeFileSync(staleUnselected.path, 'changed-unselected-during-sampling') })
    await assert.rejects(produceVerifiedAgentDirectionSampleSet(staleState, 'product-1', provider, {
      outputDirectory: join(fixtureDir, 'stale-unselected-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer,
      sourceImageId: 'stale-unselected-b',
    }), /source or output hash|source image hash/i)
    assert.equal(calls.length, 3, 'a stale verified group member must block evidence commitment')
  }

  const freshSources = [image('tamper-a'), image('tamper-b', alternateSourcePng)]
  const freshState = await samplingState(freshSources)
  const { provider } = fakeProvider()
  const outputDirectory = join(fixtureDir, 'tamper-multi-output')
  const produced = await produceVerifiedAgentDirectionSampleSet(freshState, 'product-1', provider, {
    outputDirectory, providerOutputRoot: fixtureDir, workflowPath, reviewer, sourceImageId: 'tamper-b', now: () => now,
  })
  const verifyOptions = {
    taskId: freshState.taskId, productId: 'product-1',
    sourceImages: freshSources.map((source) => ({ id: source.id, hash: source.hash })),
    analysis: freshState.productAnalyses[0]!, categoryProfile: freshState.categoryProfile!,
    candidates: produced.candidates, reviews: produced.reviews,
  }
  const foreign = structuredClone(produced.evidence) as typeof produced.evidence
  ;(foreign as { sourceImageId?: string }).sourceImageId = 'foreign-source'
  await assert.rejects(verifyAgentDirectionSampleEvidence(foreign, verifyOptions), /selected source image must belong/i)
  const switched = structuredClone(produced.evidence) as typeof produced.evidence
  ;(switched as { sourceImageId?: string }).sourceImageId = 'tamper-a'
  await assert.rejects(verifyAgentDirectionSampleEvidence(switched, verifyOptions), /selected source image does not match the review scorer source/i)
  const { sourceImageId: _removed, ...missingSelection } = structuredClone(produced.evidence) as typeof produced.evidence
  await assert.rejects(verifyAgentDirectionSampleEvidence(missingSelection, verifyOptions), /requires a selected source image for multi-source groups/i)
  const hashTampered = structuredClone(produced.evidence) as { sourceImageHashes: Record<string, string> }
  hashTampered.sourceImageHashes['tamper-b'] = '0'.repeat(64)
  await assert.rejects(verifyAgentDirectionSampleEvidence(hashTampered, verifyOptions), /source hash does not match: tamper-b/i)
  t.after(() => rmSync(outputDirectory, { recursive: true, force: true }))
})

test('single-source groups keep the legacy default and reject a foreign selection', async (t) => {
  const source = image('legacy-default-source')
  const state = await samplingState([source])
  const { provider, calls } = fakeProvider()
  const outputDirectory = join(fixtureDir, 'legacy-default-output')
  const produced = await produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory, providerOutputRoot: fixtureDir, workflowPath, reviewer, now: () => now,
  })
  assert.equal(calls.length, 3)
  assert.ok(calls.every((call) => call.assetSpec.sourceImageId === source.id))
  assert.equal(produced.evidence.sourceImageId, source.id)
  const foreign = fakeProvider()
  await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', foreign.provider, {
    outputDirectory: join(fixtureDir, 'legacy-foreign-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer,
    sourceImageId: 'foreign-source',
  }), /sourceImageId does not belong to the product group/)
  assert.equal(foreign.calls.length, 0)
  t.after(() => rmSync(outputDirectory, { recursive: true, force: true }))
})

test('single-source legacy evidence without sourceImageId still verifies and restores', async (t) => {
  const source = image('legacy-evidence-source')
  const state = await samplingState([source])
  const { provider } = fakeProvider()
  const outputDirectory = join(fixtureDir, 'legacy-evidence-output')
  const produced = await produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory, providerOutputRoot: fixtureDir, workflowPath, reviewer, now: () => now,
  })
  assert.equal(produced.evidence.sourceImageId, source.id)
  const { sourceImageId: _omitted, ...legacyInput } = structuredClone(produced.evidence) as typeof produced.evidence
  const legacyVerified = await verifyAgentDirectionSampleEvidence(legacyInput, {
    taskId: state.taskId, productId: 'product-1',
    sourceImages: [{ id: source.id, hash: source.hash }],
    analysis: state.productAnalyses[0]!, categoryProfile: state.categoryProfile!, candidates: produced.candidates, reviews: produced.reviews,
  })
  assert.equal(Object.hasOwn(legacyVerified, 'sourceImageId'), false, 'legacy evidence must restore without being rewritten')
  const committed = transitionAgentTask(state, {
    type: 'direction-samples-reviewed', productId: 'product-1', candidates: produced.candidates, reviews: produced.reviews, evidence: legacyVerified,
  }, now, { storageKey })
  assert.equal(committed.phase, 'direction-selection')
  const restored = await restoreAgentTaskState(JSON.parse(JSON.stringify(committed)), { storageKey, minimumRevision: committed.revision })
  assert.equal(restored.phase, 'direction-selection')
  const restoredEvidence = restored.directionSampleEvidence['product-1']!
  assert.equal(Object.hasOwn(restoredEvidence, 'sourceImageId'), false)
  assert.deepEqual(restoredEvidence.sourceImageIds, [source.id])
  assert.equal(restoredEvidence.sourceImageHashes[source.id], source.hash)
  t.after(() => rmSync(outputDirectory, { recursive: true, force: true }))
})

test('provider cloud usage, non-loopback provenance and tampered evidence are rejected', async (t) => {
  const state = await samplingState()
  const cloud = fakeProvider({ cloudCalls: 1 })
  await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', cloud.provider, { outputDirectory: join(fixtureDir, 'cloud-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer }), /zero cloud calls/)
  const remote = fakeProvider({ endpointOrigin: 'https://example.com' })
  await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', remote.provider, { outputDirectory: join(fixtureDir, 'remote-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer }), /loopback|origin|endpoint/i)

  const local = fakeProvider()
  const produced = await produceVerifiedAgentDirectionSampleSet(state, 'product-1', local.provider, { outputDirectory: join(fixtureDir, 'tamper-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer })
  const tampered = structuredClone(produced.evidence) as typeof produced.evidence
  ;(tampered.executions as Array<{ outputHash: string }>)[0]!.outputHash = sha256('tampered')
  const group = state.groups[0]!
  await assert.rejects(verifyAgentDirectionSampleEvidence(tampered, {
    taskId: state.taskId, productId: 'product-1',
    sourceImages: group.sourceImageIds.map((id) => state.sourceImages.find((source) => source.id === id)!),
    analysis: state.productAnalyses[0]!, categoryProfile: state.categoryProfile!, candidates: produced.candidates, reviews: produced.reviews,
  }), /output|hash|match/i)
  t.after(() => rmSync(join(fixtureDir, 'tamper-output'), { recursive: true, force: true }))
})

test('host tool persists verified samples, hides paths and rejects extra fields or stale revisions', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'tool-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  const { provider, calls, contexts } = fakeProvider()
  const tools = createAgentDirectionSampleTools({ stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory: join(fixtureDir, 'tool-output'), now: () => now })
  await assert.rejects(tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1', provider: 'cloud' } as never), /Unrecognized key|strict/i)
  await assert.rejects(tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision - 1, productId: 'product-1' }), /revision conflict/)
  assert.equal(calls.length, 0)
  const controller = new AbortController()
  const result = await tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' }, { signal: controller.signal })
  assert.equal(contexts.length, 3)
  assert.equal(contexts.every((context) => context.signal === controller.signal), true)
  assert.equal(result.revision, state.revision + 1)
  assert.equal(result.phase, 'direction-selection')
  assert.equal(result.reviews.length, 3)
  assert.equal(JSON.stringify(result).includes('imagePath'), false)
  assert.equal(JSON.stringify(result).includes(storageKey), false)
  const cold = await new FileAgentTaskStateStore({ directory, storageKey, anchor }).load(state.taskId)
  assert.equal(cold.directionSampleEvidence['product-1']?.sampleSetId, result.sampleSetId)
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('host tool does not commit samples when task state changes during generation', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'tool-cas-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  let changed = false
  const { provider, calls } = fakeProvider({ onGenerate: async () => {
    if (!changed) {
      changed = true
      const failed = transitionAgentTask(state, { type: 'failed', code: 'concurrent-change', message: 'state changed during sampling' }, now, { storageKey })
      await store.save(failed)
    }
  } })
  const outputDirectory = join(fixtureDir, 'tool-cas-output')
  const tools = createAgentDirectionSampleTools({ stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory, now: () => now })
  await assert.rejects(tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' }), /changed while direction samples were generated/)
  assert.equal(calls.length, 3)
  assert.equal(existsSync(join(outputDirectory, state.taskId, sha256('product-1'))), false, 'CAS failure must not publish a final sample directory')
  assert.equal(readdirSync(outputDirectory).length, 0, 'CAS failure must remove staging directories')
  const cold = await store.load(state.taskId)
  assert.equal(cold.phase, 'failed')
  assert.deepEqual(cold.directionSampleEvidence, {})
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})


test('host tool rejects reviewers without deterministic scorer metadata', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const { provider, calls } = fakeProvider()
  const anchor = new MemoryAgentTaskStateAnchor()
  const tools = createAgentDirectionSampleTools({
    stateDirectory: join(fixtureDir, 'unscored-state'), storageKey, anchor,
    provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory: join(fixtureDir, 'unscored-output'), reviewer: (() => ({ scores: { productFidelity: 92, brandFit: 88, platformReadability: 90, composition: 86, differentiation: 84 }, issues: [] })) as unknown as typeof reviewer,
  })
  const store = new FileAgentTaskStateStore({ directory: join(fixtureDir, 'unscored-state'), storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  await assert.rejects(tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' }), /deterministic scorer metadata/)
  assert.equal(calls.length, 1)
  t.after(() => rmSync(join(fixtureDir, 'unscored-state'), { recursive: true, force: true }))
  t.after(() => rmSync(join(fixtureDir, 'unscored-output'), { recursive: true, force: true }))
})

test('deterministic reviewer scores are persisted, cold-verified and tamper rejected', async (t) => {
  const state = await samplingState()
  const { provider } = fakeProvider()
  const deterministicReviewer = async (input: AgentDirectionSampleReviewInput) => {
    const result = await scoreAgentDirectionSample({
      candidate: input.candidate,
      sourceImage: input.sourceImage,
      imagePath: input.imagePath,
      imageHash: input.imageHash,
      width: input.width,
      height: input.height,
    })
    return { scores: result.scores, issues: result.issues, scorer: result.scorer }
  }
  const produced = await produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory: join(fixtureDir, 'deterministic-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer: deterministicReviewer, now: () => now,
  })
  assert.equal(produced.reviews.every((review) => review.scorer?.name === 'deterministic-pixel-v1'), true)
  const selected = transitionAgentTask(state, { type: 'direction-samples-reviewed', productId: 'product-1', candidates: produced.candidates, reviews: produced.reviews, evidence: produced.evidence }, now, { storageKey })
  assert.equal(selected.phase, 'direction-selection')
  assert.equal(selected.directionReviews['product-1']?.[0]?.scorer?.version, 4)

  const tampered = structuredClone(produced.reviews) as typeof produced.reviews
  tampered[0]!.scores.productFidelity = 0
  await assert.rejects(verifyDirectionSampleReviews(tampered, {
    expectedSampleSetId: produced.evidence.sampleSetId,
    sourceImage: state.sourceImages[0],
    candidates: produced.candidates,
  }), /scores do not match/)
  t.after(() => rmSync(join(fixtureDir, 'deterministic-output'), { recursive: true, force: true }))
})

test('direction sampling rejects identical decoded pixels even when PNG bytes differ', async () => {
  const state = await samplingState()
  const { provider, calls, outputs } = fakeProvider({ duplicatePixels: true })
  const outputDirectory = join(fixtureDir, 'duplicate-pixels-output')
  await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory, providerOutputRoot: fixtureDir, workflowPath, reviewer,
  }), /distinct decoded pixel images/)
  assert.equal(calls.length, 3)
  assert.equal(outputs.every((outputPath) => !existsSync(outputPath)), true, 'failed sampling must remove provider raw outputs')
  assert.equal(readdirSync(outputDirectory).length, 0, 'failed sampling must remove copied final files')
})

test('deterministic reviewer cannot forge or clear issues', async () => {
  const state = await samplingState()
  const { provider, calls } = fakeProvider()
  const forgedReviewer = async (input: AgentDirectionSampleReviewInput) => {
    const result = await scoreAgentDirectionSample({
      candidate: input.candidate, sourceImage: input.sourceImage, imagePath: input.imagePath,
      imageHash: input.imageHash, width: input.width, height: input.height,
    })
    return { scores: result.scores, issues: ['forged'], scorer: result.scorer }
  }
  await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory: join(fixtureDir, 'forged-issues-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer: forgedReviewer,
  }), /issues do not match/)
  assert.equal(calls.length, 3)
})

test('source and snapshot mutations during provider execution fail closed', async () => {
  const sourceState = await samplingState()
  const changedSource = fakeProvider({ onGenerate: () => writeFileSync(sourceState.sourceImages[0]!.path, 'changed') })
  await assert.rejects(produceVerifiedAgentDirectionSampleSet(sourceState, 'product-1', changedSource.provider, { outputDirectory: join(fixtureDir, 'changed-source-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer }), /source or output hash|source image hash/i)

  const snapshotState = await samplingState()
  const changedSnapshot = fakeProvider({ onGenerate: (request) => writeFileSync(request.sourceImages[0]!, 'changed snapshot') })
  await assert.rejects(produceVerifiedAgentDirectionSampleSet(snapshotState, 'product-1', changedSnapshot.provider, { outputDirectory: join(fixtureDir, 'changed-snapshot-output'), providerOutputRoot: fixtureDir, workflowPath, reviewer }), /source or output hash|snapshot/i)
})


test('provider outputs outside the configured root are rejected without deletion', async () => {
  const state = await samplingState()
  const allowedRoot = join(fixtureDir, 'allowed-provider-root')
  const outsideRoot = join(fixtureDir, 'outside-provider-root')
  mkdirSync(allowedRoot, { recursive: true })
  mkdirSync(outsideRoot, { recursive: true })
  const { provider, outputs } = fakeProvider({ outputRoot: outsideRoot })
  const outputDirectory = join(fixtureDir, 'outside-provider-output')
  await assert.rejects(produceVerifiedAgentDirectionSampleSet(state, 'product-1', provider, {
    outputDirectory, providerOutputRoot: allowedRoot, workflowPath, reviewer,
  }), /outside the allowed provider root/)
  assert.equal(outputs.length, 1)
  assert.equal(existsSync(outputs[0]!), true, 'an untrusted outside path must not be recursively deleted')
  assert.equal(readdirSync(outputDirectory).length, 0)
})

test('host tool hashes product ids into one safe directory segment', async (t) => {
  const productId = '../escaped-product'
  const { initial, grouped, state } = await samplingStateChain([image('traversal-source')], productId)
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'traversal-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  const { provider, calls } = fakeProvider()
  const outputDirectory = join(fixtureDir, 'traversal-output')
  const tools = createAgentDirectionSampleTools({ stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory, now: () => now })
  const result = await tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId })
  assert.equal(calls.length, 3)
  assert.deepEqual(readdirSync(join(outputDirectory, state.taskId)), [sha256(productId)])
  assert.equal(existsSync(join(fixtureDir, 'escaped-product')), false)
  assert.equal(result.productId, productId)
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('direction retry reconciles an uncommitted publication after cold-read recovery', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'uncommitted-recovery-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  const { provider } = fakeProvider()
  const outputDirectory = join(fixtureDir, 'uncommitted-recovery-output')
  const tools = createAgentDirectionSampleTools({
    stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory, now: () => now,
  })
  const originalLoad = FileAgentTaskStateStore.prototype.load
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  let failReads = false
  let failNextSave = true
  FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
    taskId: string,
    work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    if (failReads) throw new Error('injected-cold-read-failure')
    return originalLease.call(this, taskId, (current, save) => work(current, async (next) => {
      if (next.revision === state.revision + 1 && failNextSave) {
        failNextSave = false
        failReads = true
        throw new Error('injected-pre-commit-save-failure')
      }
      await save(next)
    })) as Promise<T>
  }
  try {
    await assert.rejects(tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' }), (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.match(String(error.errors[0]), /injected-pre-commit-save-failure/)
      assert.match(String(error.errors[1]), /injected-cold-read-failure/)
      assert.equal(error.errors.length, 2)
      return true
    })
    const finalDirectory = join(outputDirectory, state.taskId, sha256('product-1'))
    const receiptPath = join(finalDirectory, '.agent-direction-publication.json')
    assert.equal(existsSync(finalDirectory), true, 'unknown commit status must preserve final evidence')
    assert.equal(existsSync(receiptPath), true, 'unknown commit status must preserve the recovery receipt')
    const cold = await originalLoad.call(store, state.taskId)
    assert.equal(cold.directionSampleEvidence['product-1'], undefined)

    failReads = false
    const retried = await tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' })
    assert.equal(retried.phase, 'direction-selection')
    assert.equal(existsSync(receiptPath), false, 'successful retry must remove the stale recovery receipt')
    const committed = await originalLoad.call(store, state.taskId)
    assert.ok((committed.directionSampleEvidence['product-1']?.sampleSetId.length ?? 0) > 0)
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
  }
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('unknown cold-read commit status preserves published direction evidence', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'unknown-commit-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  const { provider } = fakeProvider()
  const outputDirectory = join(fixtureDir, 'unknown-commit-output')
  const tools = createAgentDirectionSampleTools({
    stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory, now: () => now,
    cleanupStagingDirectory: async (path) => {
      if (path.includes('-staging-')) throw new Error('injected-staging-cleanup-failure')
      await fsPromises.rm(path, { recursive: true, force: true })
    },
  })
  const originalLoad = FileAgentTaskStateStore.prototype.load
  const originalLease = FileAgentTaskStateStore.prototype.withTaskLease
  let failReads = false
  FileAgentTaskStateStore.prototype.withTaskLease = async function <T>(
    taskId: string,
    work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    if (failReads) throw new Error('injected-cold-read-failure')
    return originalLease.call(this, taskId, (current, save) => work(current, async (next) => {
      await save(next)
      if (next.revision === state.revision + 1) {
        failReads = true
        throw new Error('injected-post-save-failure')
      }
    })) as Promise<T>
  }
  try {
    await assert.rejects(tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' }), (error: unknown) => {
      assert.ok(error instanceof AggregateError)
      assert.match(String(error.errors[0]), /injected-post-save-failure/)
      assert.match(String(error.errors[1]), /injected-cold-read-failure/)
      assert.equal(error.errors.length, 3)
      assert.match(String(error.errors[2]), /injected-staging-cleanup-failure/)
      return true
    })
    const finalDirectory = join(outputDirectory, state.taskId, sha256('product-1'))
    assert.equal(existsSync(finalDirectory), true, 'unknown commit status must preserve final evidence')
    const cold = await originalLoad.call(store, state.taskId)
    assert.ok((cold.directionSampleEvidence['product-1']?.sampleSetId.length ?? 0) > 0)
  } finally {
    FileAgentTaskStateStore.prototype.withTaskLease = originalLease
  }
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('host tool returns committed samples with a warning when staging cleanup fails', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'committed-cleanup-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  const { provider } = fakeProvider()
  const outputDirectory = join(fixtureDir, 'committed-cleanup-output')
  let injected = false
  const tools = createAgentDirectionSampleTools({
    stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory, now: () => now,
    cleanupStagingDirectory: async (path) => {
      if (path.includes('-staging-')) {
        injected = true
        throw new Error('injected-staging-cleanup-failure')
      }
      await fsPromises.rm(path, { recursive: true, force: true })
    },
  })
  try {
    const result = await tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' })
    assert.equal(injected, true)
    assert.equal(result.revision, state.revision + 1)
    assert.equal(result.phase, 'direction-selection')
    assert.equal(result.warnings?.length, 1)
    assert.match(result.warnings![0]!, /committed, but staging cleanup failed/)
    const cold = await new FileAgentTaskStateStore({ directory, storageKey, anchor }).load(state.taskId)
    assert.equal(cold.directionSampleEvidence['product-1']?.sampleSetId, result.sampleSetId)
    await assert.rejects(tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' }), /revision conflict/)
  } finally {
    // The injected cleanup dependency is scoped to this tool instance.
  }
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('direction publication recovery errors name the product but never the local path', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'publication-path-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  const { provider } = fakeProvider()
  const outputDirectory = join(fixtureDir, 'publication-path-output')
  const tools = createAgentDirectionSampleTools({
    stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory, now: () => now,
  })
  // Leave a publication directory behind without its recovery receipt: the retry can only
  // tell the operator what is wrong by naming the task and product.
  const finalDirectory = join(outputDirectory, state.taskId, sha256('product-1'))
  mkdirSync(finalDirectory, { recursive: true })
  await assert.rejects(
    tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' }),
    (error: unknown) => {
      const message = String((error as Error).message)
      assert.match(message, /Direction publication exists without a recovery receipt for product: product-1/)
      for (const local of [outputDirectory, directory, fixtureDir]) {
        assert.equal(message.includes(local), false, 'the model-visible error must not carry the local path ' + local)
      }
      return true
    },
  )
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('host tool serializes concurrent direction publications for the same task and product', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'concurrent-direction-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)

  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolveGate) => { releaseFirst = resolveGate })
  let markFirstStarted!: () => void
  const firstStarted = new Promise<void>((resolveStarted) => { markFirstStarted = resolveStarted })
  let generateCalls = 0
  const { provider, calls } = fakeProvider({
    onGenerate: async () => {
      generateCalls += 1
      if (generateCalls === 1) {
        markFirstStarted()
        await firstGate
      }
    },
  })
  const outputDirectory = join(fixtureDir, 'concurrent-direction-output')
  const toolOptions = {
    stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory, now: () => now,
  }
  const tools = createAgentDirectionSampleTools(toolOptions)
  const concurrentTools = createAgentDirectionSampleTools(toolOptions)
  const input = { taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' }
  const firstPromise = tools.sampleAgentDirections.execute(input)
  let secondSettled = false
  let secondPromise!: ReturnType<typeof tools.sampleAgentDirections.execute>
  try {
    await firstStarted
    secondPromise = concurrentTools.sampleAgentDirections.execute(input)
    void secondPromise.then(() => { secondSettled = true }, () => { secondSettled = true })
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
    assert.equal(calls.length, 1)
    assert.equal(secondSettled, false)
    releaseFirst()
    const [firstOutcome, secondOutcome] = await Promise.allSettled([firstPromise, secondPromise])
    assert.equal(firstOutcome.status, 'fulfilled')
    assert.equal(firstOutcome.value.revision, state.revision + 1)
    assert.equal(firstOutcome.value.phase, 'direction-selection')
    assert.equal(secondOutcome.status, 'rejected')
    assert.match(String(secondOutcome.reason), /revision conflict/)
    assert.equal(calls.length, 3)
    const cold = await new FileAgentTaskStateStore({ directory, storageKey, anchor }).load(state.taskId)
    assert.equal(cold.directionSampleEvidence['product-1']?.sampleSetId, firstOutcome.value.sampleSetId)
    const finalDirectory = join(outputDirectory, state.taskId, sha256('product-1'))
    assert.equal(existsSync(finalDirectory), true)
    assert.equal(readdirSync(outputDirectory).some((name) => name.includes('-staging-')), false)
  } finally {
    releaseFirst()
  }
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('abort keeps the publication lock until a started operation settles', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'abort-concurrent-direction-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)

  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolveGate) => { releaseFirst = resolveGate })
  let markFirstStarted!: () => void
  const firstStarted = new Promise<void>((resolveStarted) => { markFirstStarted = resolveStarted })
  let generateCalls = 0
  const { provider } = fakeProvider({
    onGenerate: async () => {
      generateCalls += 1
      if (generateCalls === 1) {
        markFirstStarted()
        await firstGate
      }
    },
  })
  const outputDirectory = join(fixtureDir, 'abort-concurrent-direction-output')
  const toolOptions = {
    stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir, workflowPath, outputDirectory, now: () => now,
  }
  const firstTools = createAgentDirectionSampleTools(toolOptions)
  const secondTools = createAgentDirectionSampleTools(toolOptions)
  const input = { taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' }
  const controller = new AbortController()
  const firstPromise = firstTools.sampleAgentDirections.execute(input, { signal: controller.signal })
  let firstSettled = false
  void firstPromise.then(() => { firstSettled = true }, () => { firstSettled = true })

  try {
    await firstStarted
    controller.abort(new Error('abort during direction generation'))
    let secondSettled = false
    const secondPromise = secondTools.sampleAgentDirections.execute(input)
    void secondPromise.then(() => { secondSettled = true }, () => { secondSettled = true })
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25))
    assert.equal(generateCalls, 1)
    assert.equal(firstSettled, false, 'started operation must drain instead of reporting a false abort')
    assert.equal(secondSettled, false)

    const queuedController = new AbortController()
    const queuedPromise = secondTools.sampleAgentDirections.execute(input, { signal: queuedController.signal })
    queuedController.abort(new Error('queued operation cancelled'))
    await assert.rejects(queuedPromise, /queued operation cancelled/)

    releaseFirst()
    await assert.rejects(firstPromise, /generation aborted/)
    const secondResult = await secondPromise
    assert.equal(secondResult.revision, state.revision + 1)
    assert.equal(secondSettled, true)
    const finalDirectory = join(outputDirectory, state.taskId, sha256('product-1'))
    assert.equal(existsSync(finalDirectory), true)
    assert.equal(readdirSync(outputDirectory).some((name) => name.includes('-staging-')), false)
  } finally {
    releaseFirst()
  }
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('blocked sample retries use the next product round and preserve the prior publication directory', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'blocked-retry-state')
  const learningStore = openLearningStore({ databasePath: join(directory, 'agent-learning.sqlite') })
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor, learningStore })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  const outputDirectory = join(fixtureDir, 'blocked-retry-output')
  const { provider } = fakeProvider({ whiteProducts: true })
  const tools = createAgentDirectionSampleTools({
    stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir,
    workflowPath, outputDirectory, learningStore, now: () => now,
  })

  const first = await tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1' })
  assert.equal(first.phase, 'direction-selection')
  const firstDirectory = join(outputDirectory, state.taskId, sha256('product-1'))
  assert.equal(existsSync(firstDirectory), true)
  assert.equal((await store.load(state.taskId)).selectedDirections['product-1']?.status, 'blocked')
  const firstReceiptPath = join(firstDirectory, '.agent-direction-publication.json')
  writeFileSync(firstReceiptPath, JSON.stringify({
    version: 1,
    taskId: state.taskId,
    productId: 'product-1',
    sampleSetId: first.sampleSetId,
  }))

  const second = await tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: first.revision, productId: 'product-1' })
  assert.equal(second.phase, 'direction-selection')
  assert.notEqual(second.sampleSetId, first.sampleSetId)
  assert.equal(existsSync(firstDirectory), true, 'superseding a blocked round retains its historical sample directory')
  assert.equal(existsSync(firstReceiptPath), false, 'a stale first-round receipt is reconciled before publishing the retry')
  assert.equal(existsSync(join(outputDirectory, state.taskId, sha256('product-1') + '-r2')), true)
  const committed = await store.load(state.taskId)
  assert.equal(committed.directionSampleEvidence['product-1']?.sampleSetId, second.sampleSetId)
  assert.equal(committed.transitions.filter((item) => item.event === 'direction-samples-reviewed').length, 2)
  const learningEvents = learningStore.listAgentLearningEvents(state.taskId)
  assert.equal(learningEvents.filter((event) => event.eventType === 'direction-samples-reviewed').length, 2)
  assert.ok(learningEvents.every((event) => event.status === 'applied'), 'applied first-round learning evidence remains in history')
  assert.ok(learningEvents.some((event) => event.payload.evidence.sampleSetId === first.sampleSetId))
  assert.ok(learningEvents.some((event) => event.payload.evidence.sampleSetId === second.sampleSetId))
  t.after(() => learningStore.close())
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('blocked samples expose recovery guidance and fail clearly after the round limit', async (t) => {
  const { initial, grouped, state } = await samplingStateChain()
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'blocked-limit-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  const outputDirectory = join(fixtureDir, 'blocked-limit-output')
  const { provider } = fakeProvider({ blockedProducts: true })
  const tools = createAgentDirectionSampleTools({
    stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir,
    workflowPath, outputDirectory, now: () => now,
  })
  interface BlockedDirectionView { readonly status: string; readonly reason: string }
  let expectedRevision = state.revision
  for (let round = 1; round <= 2; round += 1) {
    const result = await tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision, productId: 'product-1' })
    assert.equal(result.phase, 'direction-selection')
    assert.equal(result.nextAction, 'resample-direction-samples')
    const selected = result.selectedDirection as BlockedDirectionView
    assert.equal(selected.status, 'blocked')
    assert.match(selected.reason, /Failed dimensions:/)
    assert.match(selected.reason, new RegExp('Sampling round ' + round + '/3'))
    assert.match(selected.reason, new RegExp((3 - round) + ' resampling round'))
    expectedRevision = result.revision
  }
  const third = await tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision, productId: 'product-1' })
  assert.equal(third.phase, 'failed')
  assert.equal(third.nextAction, 'direction-samples-exhausted')
  const exhausted = third.selectedDirection as BlockedDirectionView
  assert.equal(exhausted.status, 'blocked')
  assert.match(exhausted.reason, /no resampling rounds remain/)
  const committed = await store.load(state.taskId)
  assert.equal(committed.phase, 'failed')
  assert.equal(committed.failure?.code, 'direction-blocked')
  assert.match(committed.failure?.message ?? '', /after 3 sampling rounds/)
  assert.match(committed.failure?.message ?? '', /Failed dimensions:/)
  await assert.rejects(
    tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: third.revision, productId: 'product-1' }),
    /3 rounds|terminal|Directions can only/,
  )
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  t.after(() => rmSync(outputDirectory, { recursive: true, force: true }))
})

test('four products each receive an independent first sampling round', async (t) => {
  const productIds = ['product-a', 'product-b', 'product-c', 'product-d']
  const sources = productIds.map((productId) => image('four-products-' + productId))
  const groups = sources.map((source, index) => ({
    id: 'group-' + productIds[index],
    productId: productIds[index]!,
    sourceImageIds: [source.id],
    primaryImageId: source.id,
    status: 'grouped' as const,
  }))
  const analyses = productIds.map((productId, index) => factsFor([sources[index]!], productId))
  const initial = await createAgentTaskState({ sourceImages: sources, now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups }, now, { storageKey })
  const state = completeAnalysisForTest(grouped, {
    type: 'analysis-completed',
    categoryProfile: getCategoryProfile('accessory'),
    productAnalyses: analyses,
  }, now, { storageKey })
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'four-product-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await saveAnalysisForTest(store, state)
  const outputDirectory = join(fixtureDir, 'four-product-output')
  const { provider } = fakeProvider()
  const tools = createAgentDirectionSampleTools({
    stateDirectory: directory, storageKey, anchor, provider, providerOutputRoot: fixtureDir,
    workflowPath, outputDirectory, now: () => now,
  })

  let revision = state.revision
  const sampleSets: string[] = []
  for (const productId of productIds) {
    const result = await tools.sampleAgentDirections.execute({ taskId: state.taskId, expectedRevision: revision, productId })
    sampleSets.push(result.sampleSetId)
    revision = result.revision
  }

  assert.equal(new Set(sampleSets).size, productIds.length)
  const committed = await store.load(state.taskId)
  assert.equal(Object.keys(committed.directionSampleEvidence).length, productIds.length)
  for (const productId of productIds) {
    assert.ok(existsSync(join(outputDirectory, state.taskId, sha256(productId))))
  }
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})
