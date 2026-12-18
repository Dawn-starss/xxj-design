import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import type { ProductFacts } from '../src/core/types.ts'
import {
  createAgentTaskState,
  transitionAgentTask,
  type AgentSourceImage,
  type AgentTaskState,
  type ProductGroup,
} from '../src/agent/interaction.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import {
  defaultUserRequirements,
  productFactsFromUnderstanding,
  type ProductUnderstanding,
} from '../src/agent/understanding.ts'
import type { LearningStore } from '../src/learning/store.ts'
import { createAgentSkuTools } from '../src/tools/agentSku.ts'

const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-agent-sku-tools-'))
const storageKey = 'agent-sku-test-storage-key-at-least-32-characters'
const now = '2026-12-05T12:00:00.000Z'
const profile = getCategoryProfile('accessory')
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
let fixtureSequence = 0

after(() => rmSync(fixtureDir, { recursive: true, force: true }))

function image(id: string): AgentSourceImage {
  const path = join(fixtureDir, id + '.png')
  const bytes = Buffer.concat([png, Buffer.from(id, 'utf8')])
  writeFileSync(path, bytes)
  return { id, path, hash: sha256(bytes), width: 1, height: 1 }
}

function factsFor(group: ProductGroup, sourceImages: AgentSourceImage[]): ProductFacts {
  const sources = sourceImages.filter((source) => group.sourceImageIds.includes(source.id))
  return {
    productId: group.productId,
    sourceImages: sources.map((source) => ({ ...source })),
    facts: [{
      key: 'product_type',
      value: '发夹',
      source: 'image',
      confidence: 'high',
      evidenceRefs: ['source:' + sources[0]!.id],
      requiresUserConfirmation: false,
    }],
    observedVisuals: ['一对发夹'],
    uncertainties: [],
    forbiddenClaims: [],
    skuMetadata: [],
  }
}

async function harness(imageCount = 2, withLearningStore = false) {
  const sequence = ++fixtureSequence
  const stateDirectory = join(fixtureDir, 'state-' + sequence)
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  const sourceImages = Array.from({ length: imageCount }, (_, index) => image('sku-' + sequence + '-' + index))
  const initial = await createAgentTaskState({ sourceImages, now, storageKey })
  await store.save(initial)
  const group: ProductGroup = {
    id: 'group-product-1',
    productId: 'product-1',
    sourceImageIds: sourceImages.map((source) => source.id),
    primaryImageId: sourceImages[0]!.id,
    status: 'grouped',
  }
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
  await store.save(grouped)
  const state = transitionAgentTask(grouped, {
    type: 'analysis-completed',
    categoryProfile: profile,
    productAnalyses: [factsFor(group, sourceImages)],
  }, now, { storageKey })
  await store.save(state)
  const learningCalls: Array<{ categoryId: string | undefined, productIds: readonly string[] | undefined }> = []
  const learningStore = {
    getAgentSkuLearningContext(categoryId?: string, productIds?: readonly string[]) {
      learningCalls.push({ categoryId, productIds })
      return {
        suggestedSpecKeys: ['color', 'size'],
        sourceEventIds: ['learning-event-1'],
        evidenceRefs: ['learning:event-1'],
        scope: 'none' as const,
      }
    },
  } as unknown as LearningStore
  const tools = createAgentSkuTools({
    stateDirectory,
    storageKey,
    anchor,
    ...(withLearningStore ? { learningStore } : {}),
    now: () => now,
  })
  return { store, tools, state, stateDirectory, anchor, learningCalls }
}

function proposeInput(state: AgentTaskState, expectedRevision = state.revision) {
  return { taskId: state.taskId, expectedRevision, productId: 'product-1' }
}

function confirmInput(state: AgentTaskState, decisions: Array<{
  candidateKey: string
  action: 'confirm' | 'reject'
  sourceImageId?: string
  specs?: Record<string, string>
  categoryId?: string
  attributeValues?: Record<string, string>
}>, confirmationRevision = 1) {
  return { taskId: state.taskId, expectedRevision: state.revision, productId: 'product-1', confirmationRevision, decisions }
}

function categoryId(): string {
  return profile.publishSchema.skuClassification.categories[0]!.id
}

test('SKU tools explicitly propose and confirm a signed plan, persist it, and attach learning context', async () => {
  const { store, tools, state, stateDirectory, anchor, learningCalls } = await harness(2, true)
  assert.deepEqual([tools.proposeAgentSkus.name, tools.confirmAgentSkus.name], ['propose_agent_skus', 'confirm_agent_skus'])

  const proposal = await tools.proposeAgentSkus.execute(proposeInput(state))
  assert.equal(proposal.revision, 3)
  assert.equal(proposal.phase, 'sku-confirmation')
  assert.equal(proposal.nextAction, 'confirm-product-skus')
  assert.equal(proposal.productId, 'product-1')
  assert.equal(proposal.plan.status, 'pending')
  assert.deepEqual(proposal.plan.records, [])
  assert.equal(proposal.plan.candidates.length, 2)
  assert.deepEqual(proposal.learningContext, {
    suggestedSpecKeys: ['color', 'size'],
    sourceEventIds: ['learning-event-1'],
    evidenceRefs: ['learning:event-1'],
    scope: 'none',
  })
  assert.deepEqual(learningCalls, [{ categoryId: undefined, productIds: ['product-1'] }])
  assert.equal(Object.isFrozen(proposal), true)
  assert.equal(Object.isFrozen(proposal.plan), true)
  assert.equal(Object.isFrozen(proposal.learningContext), true)
  assert.equal(JSON.stringify(proposal).includes(storageKey), false)

  const proposedState = await store.load(state.taskId)
  assert.equal(proposedState.revision, 3)
  assert.deepEqual(proposedState.skuPlans['product-1'], proposal.plan)
  assert.ok(proposedState.stateSignature)

  const confirmed = await tools.confirmAgentSkus.execute(confirmInput(proposedState, [
    {
      candidateKey: proposal.plan.candidates[0]!.candidateKey,
      action: 'confirm',
      sourceImageId: proposal.plan.candidates[0]!.proposedSourceImageIds[0]!,
      specs: { color: '黑色', size: '均码' },
      categoryId: categoryId(),
      attributeValues: { color: '黑色', size: '均码' },
    },
    { candidateKey: proposal.plan.candidates[1]!.candidateKey, action: 'reject' },
  ]))

  assert.equal(confirmed.revision, 4)
  assert.equal(confirmed.phase, 'direction-sampling')
  assert.equal(confirmed.nextAction, 'generate-three-real-direction-samples')
  assert.equal(confirmed.plan.status, 'confirmed')
  assert.equal(confirmed.plan.confirmationRevision, 1)
  assert.equal(confirmed.plan.records.length, 1)
  assert.deepEqual(confirmed.plan.candidates.map((candidate) => candidate.status), ['confirmed', 'rejected'])
  assert.deepEqual(confirmed.learningContext, proposal.learningContext)
  assert.deepEqual(learningCalls, [
    { categoryId: undefined, productIds: ['product-1'] },
    { categoryId: categoryId(), productIds: ['product-1'] },
  ])
  assert.equal(Object.isFrozen(confirmed.plan.records[0]), true)

  const coldStore = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  const persisted = await coldStore.load(state.taskId)
  assert.equal(persisted.phase, 'direction-sampling')
  assert.equal(persisted.revision, 4)
  assert.equal(persisted.skuPlans['product-1']?.status, 'confirmed')
  assert.deepEqual(persisted.skuPlans['product-1']?.records, confirmed.plan.records)
  assert.ok(persisted.stateSignature)
})

test('SKU tools order by understood primary, expose per-source observations, and keep both views after one-SKU confirmation', async () => {
  for (const order of ['back-first', 'front-first'] as const) {
    const sequence = ++fixtureSequence
    const stateDirectory = join(fixtureDir, 'state-primary-' + sequence)
    const anchor = new MemoryAgentTaskStateAnchor()
    const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
    const back = image('sku-back-' + sequence)
    const front = image('sku-front-' + sequence)
    const uploads = order === 'back-first' ? [back, front] : [front, back]
    const initial = await createAgentTaskState({ sourceImages: uploads, now, storageKey })
    await store.save(initial)
    const group: ProductGroup = {
      id: 'group-product-1', productId: 'product-1',
      sourceImageIds: uploads.map((source) => source.id), primaryImageId: uploads[0]!.id, status: 'grouped',
    }
    const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [group] }, now, { storageKey })
    await store.save(grouped)
    const requirements = defaultUserRequirements()
    requirements.authorization = { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }
    const withRequirements = transitionAgentTask(grouped, { type: 'requirements-updated', requirements }, now, { storageKey })
    await store.save(withRequirements)
    const understanding: ProductUnderstanding = {
      requirements,
      observations: [{
        productId: 'product-1', productType: '发夹', quantity: 1,
        colors: [], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [],
        observations: [
          { text: '正面展示主体与夹扣', evidenceRefs: ['source:' + front.id] },
          { text: '背面展示金属夹扣', evidenceRefs: ['source:' + back.id] },
          { text: '整体轮廓清晰', evidenceRefs: ['source:' + front.id, 'source:' + back.id] },
        ],
        uncertainties: ['背面内部结构不可见'],
      }],
      facts: [],
      grouping: [{ productId: 'product-1', sourceImageIds: uploads.map((source) => source.id), primaryImageId: front.id }],
      conflicts: [], questions: [], model: 'test-vision', source: 'ai',
      analyzedSourceHashes: Object.fromEntries(uploads.map((source) => [source.id, source.hash])),
      answersRevision: 0,
    }
    const productAnalyses = productFactsFromUnderstanding(understanding, {
      groups: withRequirements.groups,
      sourceImages: withRequirements.sourceImages,
    })
    const state = transitionAgentTask(withRequirements, {
      type: 'analysis-completed', categoryProfile: profile, productAnalyses, understanding, requirements,
    }, now, { storageKey })
    await store.save(state)
    assert.equal(state.groups[0]?.primaryImageId, front.id, order + ' must adopt the understood primary')
    assert.deepEqual(state.groups[0]?.sourceImageIds, uploads.map((source) => source.id))

    const tools = createAgentSkuTools({ stateDirectory, storageKey, anchor, now: () => now })
    const proposal = await tools.proposeAgentSkus.execute(proposeInput(state))
    assert.equal(proposal.plan.status, 'pending')
    assert.equal(proposal.recommendedPrimarySourceImageId, front.id)
    assert.deepEqual(proposal.plan.candidates.map((candidate) => candidate.proposedSourceImageIds[0]), [front.id, back.id])
    assert.deepEqual(proposal.sourceEvidence, [
      { sourceImageId: front.id, recommendedPrimary: true, observations: ['正面展示主体与夹扣', '整体轮廓清晰'] },
      { sourceImageId: back.id, recommendedPrimary: false, observations: ['背面展示金属夹扣', '整体轮廓清晰'] },
    ])

    const categoryId = profile.publishSchema.skuClassification.categories[0]!.id
    const frontCandidate = proposal.plan.candidates[0]!
    const backCandidate = proposal.plan.candidates[1]!
    assert.deepEqual(frontCandidate.proposedSourceImageIds, [front.id])
    assert.deepEqual(backCandidate.proposedSourceImageIds, [back.id])
    const confirmed = await tools.confirmAgentSkus.execute({
      taskId: state.taskId,
      expectedRevision: proposal.revision,
      productId: 'product-1',
      confirmationRevision: 1,
      decisions: [
        {
          candidateKey: frontCandidate.candidateKey,
          action: 'confirm',
          sourceImageId: front.id,
          specs: { color: '黑色', size: '均码' },
          categoryId,
          attributeValues: { color: '黑色', size: '均码' },
        },
        { candidateKey: backCandidate.candidateKey, action: 'reject', reason: '同款背面视角，不另设 SKU' },
      ],
    })
    assert.equal(confirmed.plan.status, 'confirmed')
    assert.equal(confirmed.plan.records.length, 1)
    assert.equal(confirmed.plan.records[0]?.sourceImageId, front.id)
    assert.deepEqual(confirmed.plan.candidates.map((candidate) => candidate.status), ['confirmed', 'rejected'])
    assert.equal(confirmed.recommendedPrimarySourceImageId, front.id)
    assert.deepEqual(confirmed.sourceEvidence.map((item) => item.sourceImageId), [front.id, back.id])
    assert.deepEqual(confirmed.sourceEvidence[1]?.observations, ['背面展示金属夹扣', '整体轮廓清晰'])

    const persisted = await store.load(state.taskId)
    assert.equal(persisted.phase, 'direction-sampling')
    assert.equal(persisted.groups[0]?.primaryImageId, front.id)
    assert.deepEqual(persisted.groups[0]?.sourceImageIds, uploads.map((source) => source.id), 'rejecting a view candidate must not drop it from the group')
    assert.deepEqual(persisted.sourceImages.map((source) => source.id), uploads.map((source) => source.id))
    assert.deepEqual(persisted.productAnalyses[0]?.sourceImages.map((source) => source.id), uploads.map((source) => source.id))
    assert.ok(persisted.groups[0]?.sourceImageIds.includes(back.id), 'the back view stays available as evidence and detail source')
  }
})

test('SKU tools reject stale expected revisions for both proposal and confirmation', async () => {
  const { store, tools, state } = await harness(1)
  await assert.rejects(
    tools.proposeAgentSkus.execute(proposeInput(state, state.revision - 1)),
    /Agent task revision conflict: expected 1, found 2/,
  )

  const proposal = await tools.proposeAgentSkus.execute(proposeInput(state))
  await assert.rejects(
    tools.confirmAgentSkus.execute({
      ...confirmInput(state, [{ candidateKey: proposal.plan.candidates[0]!.candidateKey, action: 'reject' }]),
      expectedRevision: state.revision,
    }),
    /Agent task revision conflict: expected 2, found 3/,
  )
  assert.equal((await store.load(state.taskId)).revision, 3)
})

test('SKU tools reject wrong phases and missing proposals without changing state', async () => {
  const { store, tools } = await harness(1)
  const initial = await createAgentTaskState({ sourceImages: [image('wrong-phase')], now, storageKey })
  await store.save(initial)
  await assert.rejects(tools.proposeAgentSkus.execute(proposeInput(initial)), /SKU operations require the sku-confirmation phase/)
  await assert.rejects(
    tools.confirmAgentSkus.execute(confirmInput(initial, [{ candidateKey: 'unknown', action: 'reject' }])),
    /SKU operations require the sku-confirmation phase/,
  )
  assert.equal((await store.load(initial.taskId)).revision, 0)

  const ready = await harness(1)
  await assert.rejects(
    ready.tools.confirmAgentSkus.execute(confirmInput(ready.state, [{ candidateKey: 'unknown', action: 'reject' }])),
    /SKU proposal is missing for product: product-1/,
  )
  assert.deepEqual((await ready.store.load(ready.state.taskId)).skuPlans, {})
})

test('SKU confirmation requires the next confirmation revision', async () => {
  const { store, tools, state } = await harness(1)
  const proposal = await tools.proposeAgentSkus.execute(proposeInput(state))
  const proposedState = await store.load(state.taskId)
  await assert.rejects(
    tools.confirmAgentSkus.execute(confirmInput(proposedState, [
      { candidateKey: proposal.plan.candidates[0]!.candidateKey, action: 'reject' },
    ], 2)),
    /SKU confirmation revision must be the next revision: 1/,
  )
  const persisted = await store.load(state.taskId)
  assert.equal(persisted.revision, 3)
  assert.equal(persisted.skuPlans['product-1']?.status, 'pending')
})

test('SKU tools surface unknown candidate conflicts and leave the pending proposal unchanged', async () => {
  const { store, tools, state } = await harness(1)
  const proposal = await tools.proposeAgentSkus.execute(proposeInput(state))
  const proposedState = await store.load(state.taskId)
  await assert.rejects(
    tools.confirmAgentSkus.execute(confirmInput(proposedState, [{ candidateKey: 'unknown-candidate', action: 'reject' }])),
    /SKU plan has conflicts: unknown-candidate/,
  )
  const persisted = await store.load(state.taskId)
  assert.equal(persisted.revision, 3)
  assert.deepEqual(persisted.skuPlans['product-1'], proposal.plan)
})

test('SKU conflict errors name the attribute a person still has to supply', async () => {
  const { store, tools, state } = await harness(1)
  const proposal = await tools.proposeAgentSkus.execute(proposeInput(state))
  const proposedState = await store.load(state.taskId)
  const candidate = proposal.plan.candidates[0]!
  await assert.rejects(
    tools.confirmAgentSkus.execute(confirmInput(proposedState, [{ candidateKey: candidate.candidateKey, action: 'confirm', sourceImageId: candidate.proposedSourceImageIds[0]!, categoryId: categoryId(), attributeValues: {} }])),
    /SKU plan has conflicts: required-attribute-missing: SKU 分类缺少必填属性：color/,
  )
})

test('SKU tools surface duplicate normalized spec conflicts without persisting a failed plan', async () => {
  const { store, tools, state } = await harness(2)
  const proposal = await tools.proposeAgentSkus.execute(proposeInput(state))
  const proposedState = await store.load(state.taskId)
  const decisions = proposal.plan.candidates.map((candidate) => ({
    candidateKey: candidate.candidateKey,
    action: 'confirm' as const,
    sourceImageId: candidate.proposedSourceImageIds[0]!,
    specs: { color: ' 黑色 ', size: '均码' },
    categoryId: categoryId(),
    attributeValues: { color: '黑色', size: '均码' },
  }))
  await assert.rejects(
    tools.confirmAgentSkus.execute(confirmInput(proposedState, decisions)),
    /SKU plan has conflicts: duplicate-spec-combination/,
  )
  const persisted = await store.load(state.taskId)
  assert.equal(persisted.revision, 3)
  assert.equal(persisted.skuPlans['product-1']?.status, 'pending')
  assert.deepEqual(persisted.skuPlans['product-1']?.records, [])
})

test('SKU confirmation replays idempotently and rejects conflicting replay', async () => {
  const { store, tools, state } = await harness(1)
  const proposal = await tools.proposeAgentSkus.execute(proposeInput(state))
  const proposedState = await store.load(state.taskId)
  const decisions = [
    {
      candidateKey: proposal.plan.candidates[0]!.candidateKey,
      action: 'confirm' as const,
      sourceImageId: proposal.plan.candidates[0]!.proposedSourceImageIds[0]!,
      specs: { color: '黑色', size: '均码' },
      categoryId: categoryId(),
      attributeValues: { color: '黑色', size: '均码' },
    },
  ]
  const confirmed = await tools.confirmAgentSkus.execute(confirmInput(proposedState, decisions))
  const replay = await tools.confirmAgentSkus.execute(confirmInput(proposedState, decisions))
  assert.equal(replay.revision, confirmed.revision)
  assert.equal(replay.phase, confirmed.phase)
  assert.deepEqual(replay.plan, confirmed.plan)
  await assert.rejects(
    tools.confirmAgentSkus.execute(confirmInput(proposedState, [
      { candidateKey: proposal.plan.candidates[0]!.candidateKey, action: 'reject' },
    ])),
    /SKU confirmation replay does not match the confirmed plan/,
  )
  await assert.rejects(
    tools.confirmAgentSkus.execute(confirmInput({ ...state, revision: confirmed.revision }, [
      { candidateKey: proposal.plan.candidates[0]!.candidateKey, action: 'reject' },
    ], 2)),
    /SKU operations require the sku-confirmation phase/,
  )
  const persisted = await store.load(state.taskId)
  assert.equal(persisted.revision, 4)
  assert.equal(persisted.skuPlans['product-1']?.status, 'confirmed')
  assert.equal(persisted.skuPlans['product-1']?.confirmationRevision, 1)
})
