import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import { createAgentTaskState, transitionAgentTask, type AgentSourceImage, type AgentTaskState, type BlockingQuestion, type ProductGroup } from '../src/agent/interaction.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { createAgentQuestionTools } from '../src/tools/agentQuestions.ts'
import { createAgentSkuTools } from '../src/tools/agentSku.ts'

const now = '2026-12-03T00:00:00.000Z'
const storageKey = 'agent-question-test-storage-key-at-least-32-chars'
const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-agent-questions-'))
const sourcePng = await sharp({ create: { width: 24, height: 24, channels: 3, background: '#c8a97e' } }).png().toBuffer()
const secondSourcePng = await sharp({ create: { width: 24, height: 24, channels: 3, background: '#8c9bab' } }).png().toBuffer()
after(() => rmSync(fixtureDir, { recursive: true, force: true }))

async function analysisState(): Promise<AgentTaskState> {
  const path = join(fixtureDir, 'source-1.png')
  const secondPath = join(fixtureDir, 'source-2.png')
  writeFileSync(path, sourcePng)
  writeFileSync(secondPath, secondSourcePng)
  const source: AgentSourceImage = { id: 'source-1', path, hash: sha256(sourcePng), width: 24, height: 24 }
  const secondSource: AgentSourceImage = { id: 'source-2', path: secondPath, hash: sha256(secondSourcePng), width: 24, height: 24 }
  const group: ProductGroup = { id: 'group-1', productId: 'product-1', sourceImageIds: [source.id, secondSource.id], primaryImageId: source.id, status: 'grouped' }
  const initial = await createAgentTaskState({ sourceImages: [source, secondSource], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  return transitionAgentTask(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source, secondSource], facts: [], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey })
}

async function persist(state: AgentTaskState, directory: string, anchor: MemoryAgentTaskStateAnchor): Promise<FileAgentTaskStateStore> {
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  const initial = await createAgentTaskState({ sourceImages: state.sourceImages, now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: state.groups }, now, { storageKey })
  const analyzed = transitionAgentTask(grouped, { type: 'analysis-completed', categoryProfile: state.categoryProfile!, productAnalyses: state.productAnalyses }, now, { storageKey })
  assert.equal(analyzed.revision, state.revision)
  await store.save(initial)
  await store.save(grouped)
  await store.save(analyzed)
  return store
}

const questions: BlockingQuestion[] = [
  { id: 'material', productId: 'product-1', code: 'material', kind: 'product-fact', question: '请确认材质', required: true, choices: ['银', '不锈钢'] },
  { id: 'note', productId: 'product-1', code: 'note', kind: 'other', question: '补充说明', required: false },
]

test('question tools aggregate once, validate answers and preserve the SKU gate without reanalysis', async (t) => {
  const state = await analysisState()
  assert.equal(state.phase, 'sku-confirmation')
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'state')
  const store = await persist(state, directory, anchor)
  const tools = createAgentQuestionTools({ stateDirectory: directory, storageKey, anchor, now: () => now })
  await assert.rejects(tools.askAgentUserOnce.execute({ taskId: state.taskId, expectedRevision: state.revision, questions, resumePhase: 'analysis' } as never), /Unrecognized key|strict/i)
  await assert.rejects(tools.askAgentUserOnce.execute({ taskId: state.taskId, expectedRevision: state.revision - 1, questions }), /revision conflict/)
  const asked = await tools.askAgentUserOnce.execute({ taskId: state.taskId, expectedRevision: state.revision, questions })
  assert.equal(asked.revision, state.revision + 1)
  assert.equal(asked.phase, 'awaiting-user')
  assert.equal(asked.nextAction, 'wait-for-user-answers')
  assert.deepEqual(asked.blockingQuestions, questions)
  await assert.rejects(tools.askAgentUserOnce.execute({ taskId: state.taskId, expectedRevision: asked.revision, questions }), /aggregated into one user request/)
  await assert.rejects(tools.submitAgentUserAnswers.execute({ taskId: state.taskId, expectedRevision: asked.revision, answers: {} }), /required blocking question was not answered/)
  await assert.rejects(tools.submitAgentUserAnswers.execute({ taskId: state.taskId, expectedRevision: asked.revision, answers: { material: '铜' } }), /not an allowed choice/)
  await assert.rejects(tools.submitAgentUserAnswers.execute({ taskId: state.taskId, expectedRevision: asked.revision, answers: { material: '银', unknown: 'x' } }), /unknown blocking question/)
  const answered = await tools.submitAgentUserAnswers.execute({ taskId: state.taskId, expectedRevision: asked.revision, answers: { material: '银' } })
  assert.equal(answered.revision, asked.revision + 1)
  assert.equal(answered.phase, 'sku-confirmation')
  assert.equal(answered.nextAction, 'confirm-product-skus')
  assert.deepEqual(answered.answers, { material: '银' })
  assert.deepEqual(answered.blockingQuestions, [])
  const answeredState = await store.load(state.taskId)
  assert.equal(answeredState.revision, answered.revision)
  assert.equal(answeredState.resumePhase, undefined)
  assert.throws(() => transitionAgentTask(answeredState, {
    type: 'direction-overridden', productId: 'product-1', candidateId: 'candidate-1', reason: 'must not bypass SKU confirmation',
  }, now, { storageKey }), /Every product group requires a confirmed SKU plan/)

  const skuTools = createAgentSkuTools({ stateDirectory: directory, storageKey, anchor, now: () => now })
  const proposal = await skuTools.proposeAgentSkus.execute({ taskId: state.taskId, expectedRevision: answered.revision, productId: 'product-1' })
  assert.equal(proposal.revision, answered.revision + 1)
  assert.equal(proposal.phase, 'sku-confirmation')
  assert.equal(proposal.nextAction, 'confirm-product-skus')
  assert.equal(proposal.plan.candidates.length, 2)
  const categoryId = state.categoryProfile!.publishSchema.skuClassification.categories[0]?.id ?? ''
  const decisions = proposal.plan.candidates.map((candidate, index) => index === 0
    ? {
        candidateKey: candidate.candidateKey,
        action: 'confirm' as const,
        sourceImageId: candidate.proposedSourceImageIds[0]!,
        name: candidate.name,
        specs: { color: '黑色', size: '均码' },
        categoryId,
        attributeValues: { color: '黑色', size: '均码' },
      }
    : { candidateKey: candidate.candidateKey, action: 'reject' as const })
  const confirmed = await skuTools.confirmAgentSkus.execute({
    taskId: state.taskId,
    expectedRevision: proposal.revision,
    productId: 'product-1',
    confirmationRevision: 1,
    decisions,
  })
  assert.equal(confirmed.revision, proposal.revision + 1)
  assert.equal(confirmed.phase, 'direction-sampling')
  assert.equal(confirmed.nextAction, 'generate-three-real-direction-samples')
  assert.equal(confirmed.plan.status, 'confirmed')
  assert.deepEqual(confirmed.plan.candidates.map((candidate) => candidate.status), ['confirmed', 'rejected'])
  assert.equal(confirmed.plan.records.length, 1)
  assert.equal(confirmed.plan.records[0]?.sourceImageId, proposal.plan.candidates[0]?.proposedSourceImageIds[0])
  assert.deepEqual(confirmed.plan.records[0]?.specs, { color: '黑色', size: '均码' })
  assert.deepEqual(confirmed.plan.records[0]?.attributeValues, { color: '黑色', size: '均码' })

  const cold = await new FileAgentTaskStateStore({ directory, storageKey, anchor }).load(state.taskId)
  assert.equal(cold.revision, confirmed.revision)
  assert.equal(cold.phase, 'direction-sampling')
  assert.deepEqual(cold.productAnalyses, state.productAnalyses)
  assert.deepEqual(cold.answers, { material: '银' })
  assert.equal(cold.resumePhase, undefined)
  assert.deepEqual(cold.skuPlans['product-1'], confirmed.plan)
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})

test('analysis questions may be reworded but must ask the same understanding questions', async (t) => {
  const sourcePath = join(fixtureDir, 'rewrite-source.png')
  writeFileSync(sourcePath, sourcePng)
  const source: AgentSourceImage = { id: 'source-1', path: sourcePath, hash: sha256(sourcePng), width: 24, height: 24 }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }] }, now, { storageKey })
  const requirements = {
    platform: 'taobao', audience: 'buyers', brandTone: 'clear', scenes: ['product page'], priceBand: 'mid', intendedUse: 'listing',
    restrictions: [], authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }, assumptions: [],
  }
  const withRequirements = transitionAgentTask(grouped, { type: 'requirements-updated', requirements }, now, { storageKey })
  const understanding = {
    requirements,
    observations: [{ productId: 'product-1', productType: '手链', quantity: 1, colors: [], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [], observations: [{ text: '珍珠链', evidenceRefs: ['source:source-1'] }], uncertainties: [] }],
    facts: [],
    grouping: [{ productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1' }],
    conflicts: [],
    questions: [{ code: 'product-type', kind: 'product-identity' as const, question: '这条珍珠链在商品里是作为手链还是项链销售？（影响标题与类目）', required: true }],
    model: 'test/vision', source: 'ai' as const, analyzedSourceHashes: { 'source-1': sha256(sourcePng) }, answersRevision: 0,
  }
  const analysis = transitionAgentTask(withRequirements, { type: 'understanding-recorded', understanding }, now, { storageKey })
  assert.equal(analysis.phase, 'analysis')
  const anchor = new MemoryAgentTaskStateAnchor()
  const directory = join(fixtureDir, 'rewrite-state')
  const store = new FileAgentTaskStateStore({ directory, storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await store.save(withRequirements)
  await store.save(analysis)
  const tools = createAgentQuestionTools({ stateDirectory: directory, storageKey, anchor, now: () => now })

  // A real session model clarified the wording and echoed the product id; that must not be
  // treated as inventing a question, or the user is asked again forever.
  const reworded: BlockingQuestion[] = [{
    id: 'understanding-product-type-0', productId: 'product-1', code: 'product-type', kind: 'product-identity',
    question: '这条珍珠链在淘宝是作为手链还是项链销售？（影响标题与类目，图中尺寸看起来偏手链）', required: true,
  }]
  await assert.rejects(
    tools.askAgentUserOnce.execute({ taskId: analysis.taskId, expectedRevision: analysis.revision, questions: [{ ...reworded[0]!, code: 'other-code' }] }),
    /expected understanding-product-type-0/,
  )
  await assert.rejects(
    tools.askAgentUserOnce.execute({ taskId: analysis.taskId, expectedRevision: analysis.revision, questions: [] }),
    /Too small/,
  )
  const asked = await tools.askAgentUserOnce.execute({ taskId: analysis.taskId, expectedRevision: analysis.revision, questions: reworded })
  assert.equal(asked.phase, 'awaiting-user')
  // The persisted question is the canonical one, so answers stay bound to the understanding.
  assert.equal(asked.blockingQuestions.length, 1)
  assert.equal(asked.blockingQuestions[0]?.id, 'understanding-product-type-0')
  assert.equal(asked.blockingQuestions[0]?.question, '这条珍珠链在商品里是作为手链还是项链销售？（影响标题与类目）')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
})
