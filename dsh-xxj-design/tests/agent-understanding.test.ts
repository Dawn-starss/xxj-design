import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sha256 } from '../src/core/hash.ts'
import { getCategoryProfile } from '../src/category/profile.ts'
import {
  AgentProductAnalysisError,
  analyzeAgentProductGroups,
} from '../src/agent/productAnalysis.ts'
import {
  agentTaskStateSchema,
  createAgentTaskState,
  transitionAgentTask,
  verifySourceImages,
  type AgentSourceImage,
  type AgentTaskState,
} from '../src/agent/interaction.ts'
import {
  defaultUserRequirements,
  normalizeProductUnderstanding,
  productFactsFromUnderstanding,
  productUnderstandingCandidateSchema,
  productUnderstandingCandidateJsonSchema,
  productUnderstandingHash,
  type ProductUnderstanding,
} from '../src/agent/understanding.ts'
import { createAgentRequirementsTools } from '../src/tools/agentRequirements.ts'
import { createAgentIntakeTools } from '../src/tools/agentIntake.ts'
import { analyzeAgentProductsInputSchema, createAgentAnalysisTools } from '../src/tools/agentAnalysis.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'

const now = '2026-12-07T12:00:00.000Z'
const key = 'understanding-test-storage-key-at-least-32-chars'
const directory = mkdtempSync(join(tmpdir(), 'dsh-understanding-'))
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
after(() => rmSync(directory, { recursive: true, force: true }))

async function groupedWithInitial(id: string): Promise<{ initial: AgentTaskState; grouped: AgentTaskState }> {
  const path = join(directory, id + '.png')
  writeFileSync(path, png)
  const source: AgentSourceImage = { id, path, hash: sha256(png), width: 1, height: 1 }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey: key })
  const grouped = transitionAgentTask(initial, {
    type: 'products-grouped',
    groups: [{ id: 'group-' + id, productId: 'product-' + id, sourceImageIds: [id], primaryImageId: id, status: 'grouped' }],
  }, now, { storageKey: key })
  return { initial, grouped }
}

async function grouped(id: string): Promise<AgentTaskState> {
  return (await groupedWithInitial(id)).grouped
}

function candidateFor(state: AgentTaskState) {
  const value = understood(state)
  return productUnderstandingCandidateSchema.parse({
    observations: value.observations,
    facts: value.facts,
    grouping: value.grouping,
    conflicts: value.conflicts,
    questions: value.questions,
  })
}

function understood(state: AgentTaskState, answersRevision = 0): ProductUnderstanding {
  const requirements = defaultUserRequirements()
  requirements.authorization = { cloudProcessing: true, budgetCny: 10, privacyAcknowledged: true }
  return {
    requirements,
    observations: [{
      productId: state.groups[0]!.productId,
      productType: '发夹', quantity: 1, colors: ['黑色'], materialClues: [], structuralFeatures: ['发夹造型'],
      accessories: [], packaging: [], skuRelations: [],
      observations: [{ text: '图中为黑色发夹', evidenceRefs: ['source:' + state.sourceImages[0]!.id] }],
      uncertainties: ['材质未确认'],
    }],
    facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + state.sourceImages[0]!.id], requiresUserConfirmation: false }],
    grouping: state.groups.map((group) => ({ productId: group.productId, sourceImageIds: [...group.sourceImageIds], primaryImageId: group.primaryImageId })),
    conflicts: [], questions: [], model: 'test-vision', source: 'ai',
    analyzedSourceHashes: Object.fromEntries(state.sourceImages.map((image) => [image.id, image.hash])),
    answersRevision,
  }
}

test('candidate JSON Schema exposes the complete strict shape without unsupported keywords', () => {
  const schema = productUnderstandingCandidateJsonSchema
  assert.equal(schema.additionalProperties, false)
  assert.deepEqual(schema.required, ['observations', 'facts', 'grouping', 'conflicts', 'questions'])
  assert.deepEqual(schema.properties.observations.items.required, ['productId', 'productType', 'quantity', 'colors', 'materialClues', 'structuralFeatures', 'accessories', 'packaging', 'skuRelations', 'observations', 'uncertainties'])
  assert.deepEqual(schema.properties.observations.items.properties.observations.items.required, ['text', 'evidenceRefs'])
  assert.deepEqual(schema.properties.grouping.items.required, ['productId', 'sourceImageIds', 'primaryImageId'])
  const unsupported = new Set(['pattern', 'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength', 'exclusiveMinimum'])
  const walk = (node: unknown) => {
    assert.equal(typeof node, 'object')
    assert.notEqual(node, null)
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      assert.equal(unsupported.has(key), false, key + ' is not supported by DSH')
      if (key === 'properties') {
        assert.equal(typeof value, 'object')
        assert.notEqual(value, null)
        for (const child of Object.values(value as Record<string, unknown>)) walk(child)
      } else if (key === 'items') walk(value)
    }
  }
  walk(schema)
})

test('understanding candidates contain only untrusted model fields', () => {
  const candidate = candidateFor({ groups: [{ productId: 'product', sourceImageIds: ['image'], primaryImageId: 'image' }], sourceImages: [{ id: 'image' }] } as AgentTaskState)
  assert.deepEqual(Object.keys(candidate).sort(), ['conflicts', 'facts', 'grouping', 'observations', 'questions'])
  const trusted = understood({ groups: candidate.grouping.map((group) => ({ ...group, id: 'group', status: 'grouped' })), sourceImages: [{ id: 'image' }] } as AgentTaskState)
  for (const field of ['requirements', 'model', 'source', 'analyzedSourceHashes', 'answersRevision'] as const) {
    assert.equal(productUnderstandingCandidateSchema.safeParse({ ...candidate, [field]: trusted[field] }).success, false)
  }
  assert.equal(productUnderstandingCandidateSchema.safeParse({
    ...candidate,
    grouping: [{ ...candidate.grouping[0], duplicateOf: 'other-product' }],
  }).success, false)
  assert.equal(productUnderstandingCandidateSchema.safeParse({
    ...candidate,
    questions: Array.from({ length: 4 }, (_, index) => ({ code: 'q' + index, kind: 'other', question: '继续吗？', required: false })),
  }).success, false)
})

test('understanding candidate tool preserves trusted fields and forwards execution context', async () => {
  const { initial, grouped: withGroups } = await groupedWithInitial('understanding-candidate')
  const requirements = understood(withGroups).requirements
  const withRequirements = transitionAgentTask(withGroups, { type: 'requirements-updated', requirements }, now, { storageKey: key })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(directory, 'understanding-candidate')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey: key, anchor })
  await store.save(initial)
  await store.save(withGroups)
  const requirementTools = createAgentRequirementsTools({ stateDirectory, storageKey: key, anchor, now: () => now })
  await requirementTools.updateAgentRequirements.execute({ taskId: withGroups.taskId, expectedRevision: withGroups.revision, requirements })
  const agent = { id: 'native-session' }
  const controller = new AbortController()
  let resolverCalls = 0
  const tools = createAgentAnalysisTools({
    stateDirectory,
    storageKey: key,
    anchor,
    categoryProfile: getCategoryProfile('accessory'),
    analyzer: () => { throw new Error('legacy analyzer must not run') },
    understand: async () => { throw new Error('host adapter must not run') },
    resolveUnderstandingCandidate: async (candidate, trustedState, context) => {
      resolverCalls += 1
      assert.deepEqual(candidate, candidateFor(withGroups))
      assert.equal(trustedState.taskId, withGroups.taskId)
      assert.equal(trustedState.requirements?.audience, requirements.audience)
      assert.equal(context.agent, agent)
      assert.equal(context.signal, controller.signal)
      assert.equal(trustedState.sourceImages[0]?.hash, sha256(png))
      const tampered = {
        ...candidate,
        requirements: { ...requirements, audience: '候选覆盖人群', brandTone: '候选覆盖风格' },
        model: 'untrusted-model',
        source: 'ai',
        analyzedSourceHashes: { [withGroups.sourceImages[0]!.id]: 'f'.repeat(64) },
        answersRevision: Object.keys(trustedState.answers).length,
      }
      const resolved = { ...tampered, requirements: trustedState.requirements, model: 'native-session-vision', analyzedSourceHashes: { [withGroups.sourceImages[0]!.id]: sha256(png) }, answersRevision: Object.keys(trustedState.answers).length }
      return {
        ...tampered,
        requirements: resolved.requirements,
        analyzedSourceHashes: { ...tampered.analyzedSourceHashes, ...resolved.analyzedSourceHashes },
      }
    },
  })
  const result = await tools.analyzeAgentProducts.execute({ taskId: withGroups.taskId, expectedRevision: withRequirements.revision, candidate: candidateFor(withGroups) }, { agent, signal: controller.signal })
  assert.equal(resolverCalls, 1)
  assert.deepEqual(result.requirements, requirements)
  assert.equal(result.understanding?.requirements.audience, requirements.audience)
  assert.equal(result.understanding?.requirements.brandTone, requirements.brandTone)
  assert.equal(result.understanding?.model, 'untrusted-model')
  assert.equal(result.understanding?.source, 'ai')
  assert.deepEqual(result.understanding?.analyzedSourceHashes, { [withGroups.sourceImages[0]!.id]: sha256(png) })
  assert.equal(result.understanding?.answersRevision, 0)
  assert.notEqual(result.understanding?.answersRevision, 99)
  assert.equal(result.phase, 'sku-confirmation')

  const rejectedSeeded = await groupedWithInitial('understanding-candidate-rejected')
  const rejectedState = rejectedSeeded.grouped
  const rejectedRequirements = understood(rejectedState).requirements
  const rejectedWithRequirements = transitionAgentTask(rejectedState, { type: 'requirements-updated', requirements: rejectedRequirements }, now, { storageKey: key })
  const rejectedAnchor = new MemoryAgentTaskStateAnchor()
  const rejectedDirectory = join(directory, 'understanding-candidate-rejected')
  const rejectedStore = new FileAgentTaskStateStore({ directory: rejectedDirectory, storageKey: key, anchor: rejectedAnchor })
  await rejectedStore.save(rejectedSeeded.initial)
  await rejectedStore.save(rejectedState)
  await createAgentRequirementsTools({ stateDirectory: rejectedDirectory, storageKey: key, anchor: rejectedAnchor, now: () => now })
    .updateAgentRequirements.execute({ taskId: rejectedState.taskId, expectedRevision: rejectedState.revision, requirements: rejectedRequirements })
  const overridingTools = createAgentAnalysisTools({
    stateDirectory: rejectedDirectory,
    storageKey: key,
    anchor: rejectedAnchor,
    categoryProfile: getCategoryProfile('accessory'),
    analyzer: () => [],
    resolveUnderstandingCandidate: (candidate) => ({
      ...candidate,
      requirements: { ...rejectedRequirements, audience: '覆盖人群' },
      model: 'untrusted-model',
      source: 'ai',
      analyzedSourceHashes: { [rejectedState.sourceImages[0]!.id]: 'f'.repeat(64) },
      answersRevision: 99,
    }),
  })
  await assert.rejects(
    overridingTools.analyzeAgentProducts.execute({ taskId: rejectedState.taskId, expectedRevision: rejectedWithRequirements.revision, candidate: candidateFor(rejectedState) }),
    (error: unknown) => error instanceof AgentProductAnalysisError
      && error.code === 'invalid-analyzer-output'
      && /preserve the verified user requirements/.test(error.message),
  )
  assert.equal((await rejectedStore.load(rejectedState.taskId)).revision, rejectedWithRequirements.revision)

  await assert.rejects(
    createAgentAnalysisTools({ stateDirectory, storageKey: key, anchor, categoryProfile: getCategoryProfile('accessory'), analyzer: () => [] })
      .analyzeAgentProducts.execute({ taskId: withGroups.taskId, expectedRevision: result.revision, candidate: candidateFor(withGroups) }),
    /require a host resolver/,
  )
  assert.equal(analyzeAgentProductsInputSchema.safeParse({ taskId: withGroups.taskId, expectedRevision: result.revision, candidate: { ...candidateFor(withGroups), requirements } }).success, false)
})

test('understanding analysis binds evidence and immutable history to signed state', async () => {
  const state = await grouped('understanding-success')
  const requirements = understood(state).requirements
  const withRequirements = transitionAgentTask(state, { type: 'requirements-updated', requirements }, now, { storageKey: key })
  const analyzed = await analyzeAgentProductGroups(withRequirements, () => { throw new Error('legacy analyzer must not run') }, getCategoryProfile('accessory'), now, {
    storageKey: key,
    understand: async (context) => {
      assert.equal(context.requirements?.authorization.cloudProcessing, true)
      return understood(state)
    },
  })
  assert.equal(analyzed.understandingRevision, 1)
  assert.deepEqual(analyzed.understandingHistory, [analyzed.understanding])
  assert.equal(analyzed.understandingHistory[0]?.observations[0]?.materialClues.length, 0)
  assert.equal(analyzed.productAnalyses[0]?.facts[0]?.key, 'product_type')
  assert.doesNotThrow(() => agentTaskStateSchema.parse(analyzed))
  const tampered = structuredClone(analyzed) as any
  tampered.understandingHistory[0].facts[0].value = '戒指'
  assert.throws(() => agentTaskStateSchema.parse(tampered), /match the latest history entry/)
  assert.notEqual(productUnderstandingHash(tampered.understandingHistory[0]), productUnderstandingHash(analyzed.understanding!))
})

test('understanding grouping primaryImageId updates verified groups in both paths without reordering members or changing hashes', async () => {
  const back = imageFor('primary-order-back')
  const front = imageFor('primary-order-front')
  const requirements = defaultUserRequirements()
  requirements.authorization = { cloudProcessing: true, budgetCny: 10, privacyAcknowledged: true }
  const build = async (uploads: AgentSourceImage[], primaryImageId: string) => {
    const initial = await createAgentTaskState({ sourceImages: uploads, now, storageKey: key })
    const groupedState = transitionAgentTask(initial, {
      type: 'products-grouped',
      groups: [{
        id: 'group-primary-order', productId: 'product-primary-order',
        sourceImageIds: uploads.map((source) => source.id), primaryImageId: uploads[0]!.id, status: 'grouped',
      }],
    }, now, { storageKey: key })
    const withRequirements = transitionAgentTask(groupedState, { type: 'requirements-updated', requirements }, now, { storageKey: key })
    const value: ProductUnderstanding = {
      requirements,
      observations: [{
        productId: 'product-primary-order', productType: '发夹', quantity: 1,
        colors: [], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [],
        observations: uploads.map((source) => ({
          text: source.id === primaryImageId ? '正面展示主体与夹扣' : '补充视角展示背面细节',
          evidenceRefs: ['source:' + source.id],
        })),
        uncertainties: [],
      }],
      facts: [],
      grouping: [{ productId: 'product-primary-order', sourceImageIds: uploads.map((source) => source.id), primaryImageId }],
      conflicts: [],
      questions: [],
      model: 'test-vision', source: 'ai' as const,
      analyzedSourceHashes: Object.fromEntries(uploads.map((source) => [source.id, source.hash])),
      answersRevision: 0,
    }
    const productAnalyses = productFactsFromUnderstanding(value, {
      groups: withRequirements.groups,
      sourceImages: await verifySourceImages([...withRequirements.sourceImages]),
    })
    return { withRequirements, value, productAnalyses }
  }

  for (const uploads of [[back, front], [front, back]] as AgentSourceImage[][]) {
    const { withRequirements, value, productAnalyses } = await build(uploads, front.id)
    const analyzed = transitionAgentTask(withRequirements, {
      type: 'analysis-completed',
      categoryProfile: getCategoryProfile('accessory'),
      productAnalyses,
      understanding: value,
      requirements,
    }, now, { storageKey: key })
    const group = analyzed.groups[0]!
    assert.equal(group.primaryImageId, front.id, 'AI primary must win regardless of upload order')
    assert.equal(group.id, 'group-primary-order')
    assert.equal(group.status, 'grouped')
    assert.deepEqual(group.sourceImageIds, uploads.map((source) => source.id), 'member order must stay intact')
    assert.deepEqual(analyzed.sourceImages, withRequirements.sourceImages, 'source paths and hashes must stay intact')
    assert.deepEqual(analyzed.productAnalyses[0]?.sourceImages.map((source) => source.id), uploads.map((source) => source.id))
    assert.equal(analyzed.phase, 'sku-confirmation')

    const blocking = await build(uploads, front.id)
    blocking.value.questions = [{ code: 'confirm-view', kind: 'product-identity', question: '确认正面视角吗？', required: true, choices: ['是'] }]
    const recorded = transitionAgentTask(blocking.withRequirements, {
      type: 'understanding-recorded',
      understanding: blocking.value,
    }, now, { storageKey: key })
    assert.equal(recorded.phase, 'analysis')
    assert.equal(recorded.groups[0]?.primaryImageId, front.id)
    assert.equal(recorded.groups[0]?.id, 'group-primary-order')
    assert.equal(recorded.groups[0]?.status, 'grouped')
    assert.deepEqual(recorded.groups[0]?.sourceImageIds, uploads.map((source) => source.id))
    assert.deepEqual(recorded.sourceImages, blocking.withRequirements.sourceImages)
  }

  const { withRequirements, value, productAnalyses } = await build([back, front], front.id)
  const foreignPrimary = {
    ...value,
    grouping: [{ ...value.grouping[0]!, primaryImageId: 'foreign-image' }],
  }
  const rejected = transitionAgentTask(withRequirements, {
    type: 'analysis-completed',
    categoryProfile: getCategoryProfile('accessory'),
    productAnalyses,
    understanding: foreignPrimary,
    requirements,
  }, now, { storageKey: key })
  assert.equal(rejected.groups[0]?.primaryImageId, back.id, 'foreign primary must not replace the verified intake primary')
})

test('understanding rejects missing authorization, cross-group evidence and unconfirmed facts', async () => {
  const state = await grouped('understanding-invalid')
  const unauthorized = understood(state)
  unauthorized.requirements.authorization.privacyAcknowledged = false
  const wrongGroup = understood(state)
  wrongGroup.observations[0]!.observations[0]!.evidenceRefs = ['source:other']
  const unconfirmed = understood(state)
  unconfirmed.facts[0]!.requiresUserConfirmation = true
  for (const value of [unauthorized, wrongGroup, unconfirmed]) {
    await assert.rejects(
      analyzeAgentProductGroups(state, () => [], getCategoryProfile('accessory'), now, { storageKey: key, understand: () => value }),
      (error: unknown) => error instanceof AgentProductAnalysisError && error.code === 'invalid-analyzer-output',
    )
  }
  const context = {
    taskId: state.taskId, groups: state.groups,
    sourceImages: state.sourceImages as any, categoryProfile: getCategoryProfile('accessory'),
    requirements: unauthorized.requirements,
  }
  assert.throws(() => normalizeProductUnderstanding(unauthorized, context, {}), /acknowledged image-processing choice/)
})

test('native-session understanding permits local-only processing without authorizing cloud generation', async () => {
  const state = await grouped('understanding-native-local')
  const value = understood(state)
  value.requirements.authorization = { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }
  value.source = 'native-session'
  const withRequirements = transitionAgentTask(state, { type: 'requirements-updated', requirements: value.requirements }, now, { storageKey: key })
  const analyzed = await analyzeAgentProductGroups(withRequirements, () => { throw new Error('legacy analyzer must not run') }, getCategoryProfile('accessory'), now, {
    storageKey: key,
    understand: async () => value,
  })
  assert.equal(analyzed.understanding?.source, 'native-session')
  assert.equal(analyzed.requirements?.authorization.cloudProcessing, false)
  assert.equal(analyzed.productAnalyses[0]?.facts[0]?.key, 'product_type')
})

test('plugin AI understanding permits local-only analysis but not cloud generation', async () => {
  const state = await grouped('understanding-plugin-local')
  const value = understood(state)
  value.requirements.authorization = { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }
  const withRequirements = transitionAgentTask(state, { type: 'requirements-updated', requirements: value.requirements }, now, { storageKey: key })
  const analyzed = await analyzeAgentProductGroups(withRequirements, () => { throw new Error('legacy analyzer must not run') }, getCategoryProfile('accessory'), now, {
    storageKey: key,
    understand: async () => value,
  })
  assert.equal(analyzed.understanding?.source, 'ai')
  assert.equal(analyzed.requirements?.authorization.cloudProcessing, false)
})

test('native-session understanding still requires an acknowledged processing choice', async () => {
  const state = await grouped('understanding-native-privacy')
  const value = understood(state)
  value.source = 'native-session'
  value.requirements.authorization.privacyAcknowledged = false
  const context = {
    taskId: state.taskId, groups: state.groups,
    sourceImages: state.sourceImages as any, categoryProfile: getCategoryProfile('accessory'),
    requirements: value.requirements,
  }
  assert.throws(() => normalizeProductUnderstanding(value, context, {}), /acknowledged image-processing choice/)
})

test('vision adapter snapshot tampering fails closed after the model returns', async () => {
  const state = await grouped('understanding-snapshot-tamper')
  const requirements = understood(state).requirements
  const withRequirements = transitionAgentTask(state, { type: 'requirements-updated', requirements }, now, { storageKey: key })
  let snapshotPath = ''
  await assert.rejects(
    analyzeAgentProductGroups(withRequirements, () => [], getCategoryProfile('accessory'), now, {
      storageKey: key,
      understand: async (context) => {
        const { writeFileSync: writeSnapshot } = await import('node:fs')
        snapshotPath = context.sourceImages[0]!.path
        writeSnapshot(snapshotPath, Buffer.from('tampered'))
        return understood(state)
      },
    }),
    (error: unknown) => error instanceof AgentProductAnalysisError && error.code === 'source-changed',
  )
  assert.equal(existsSync(snapshotPath), false)
})

test('cancellation after the vision adapter returns cannot commit understanding', async () => {
  const state = await grouped('understanding-cancel-after-return')
  const requirements = understood(state).requirements
  const withRequirements = transitionAgentTask(state, { type: 'requirements-updated', requirements }, now, { storageKey: key })
  const controller = new AbortController()
  await assert.rejects(
    analyzeAgentProductGroups(withRequirements, () => [], getCategoryProfile('accessory'), now, {
      storageKey: key,
      signal: controller.signal,
      understand: async () => {
        controller.abort()
        return understood(state)
      },
    }),
    (error: unknown) => error instanceof AgentProductAnalysisError && error.code === 'analyzer-failed' && /cancelled/.test(error.message),
  )
  assert.equal(withRequirements.revision, 2)
  assert.equal(withRequirements.understandingHistory.length, 0)
})

test('requirements tool enforces revision conflicts and preserves prior revisions', async () => {
  const initial = await createAgentTaskState({ sourceImages: [imageFor('understanding-requirements')], now, storageKey: key })
  const source = initial.sourceImages[0]!
  const state = transitionAgentTask(initial, {
    type: 'products-grouped',
    groups: [{ id: 'group-requirements', productId: 'product-requirements', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }],
  }, now, { storageKey: key })
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory, storageKey: key, anchor })
  await store.save(initial)
  await store.save(state)
  const tools = createAgentRequirementsTools({ stateDirectory: directory, storageKey: key, anchor, now: () => now })
  const requirements = defaultUserRequirements()
  requirements.authorization.privacyAcknowledged = true
  const updated = await tools.updateAgentRequirements.execute({ taskId: state.taskId, expectedRevision: state.revision, requirements })
  assert.equal(updated.revision, state.revision + 1)
  await assert.rejects(
    tools.updateAgentRequirements.execute({ taskId: state.taskId, expectedRevision: state.revision, requirements }),
    /revision conflict/,
  )
})

test('blocking understanding questions remain suggestions while analysis completes', async () => {
  const initial = await createAgentTaskState({ sourceImages: [imageFor('understanding-question-loop')], now, storageKey: key })
  const state = transitionAgentTask(initial, {
    type: 'products-grouped',
    groups: [{ id: 'group-loop', productId: 'product-loop', sourceImageIds: [initial.sourceImages[0]!.id], primaryImageId: initial.sourceImages[0]!.id, status: 'grouped' }],
  }, now, { storageKey: key })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(directory, 'question-loop')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey: key, anchor })
  await store.save(initial)
  await store.save(state)
  const requirements = defaultUserRequirements()
  requirements.authorization = { cloudProcessing: true, budgetCny: 10, privacyAcknowledged: true }
  const requirementTools = createAgentRequirementsTools({ stateDirectory, storageKey: key, anchor, now: () => now })
  const withRequirements = await requirementTools.updateAgentRequirements.execute({ taskId: state.taskId, expectedRevision: state.revision, requirements })
  const first = understood(state)
  first.questions = [{ code: 'identity', kind: 'product-identity', question: '请确认商品类型', required: true }]
  const analysis = createAgentAnalysisTools({
    stateDirectory, storageKey: key, anchor, categoryProfile: getCategoryProfile('accessory'),
    analyzer: () => { throw new Error('legacy analyzer must not run') }, understand: async () => first,
  })
  const analyzed = await analysis.analyzeAgentProducts.execute({ taskId: state.taskId, expectedRevision: withRequirements.revision })
  assert.equal(analyzed.phase, 'sku-confirmation')
  assert.equal(analyzed.blockingQuestions?.length, 1)
  assert.equal(Object.hasOwn(analyzed, 'categoryProfile'), true)
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(analyzed)))
  const loaded = await store.load(state.taskId)
  assert.equal(loaded.phase, 'sku-confirmation')
  assert.deepEqual(loaded.blockingQuestions, [])
})

test('conversation facts bind to product sources and legacy answer evidence remains readable', async () => {
  const state = await grouped('user-fact-answer')
  const requirements = understood(state).requirements
  const withRequirements = transitionAgentTask(state, { type: 'requirements-updated', requirements }, now, { storageKey: key })
  const context = {
    taskId: state.taskId,
    groups: withRequirements.groups,
    sourceImages: await verifySourceImages([...withRequirements.sourceImages]),
    categoryProfile: getCategoryProfile('accessory'),
    requirements,
  }
  const value = understood(withRequirements, 0)
  value.facts.push({ key: 'material', value: '布面', source: 'user', confidence: 'high', evidenceRefs: [], requiresUserConfirmation: false })
  value.facts[1]!.evidenceRefs = ['source:' + state.sourceImages[0]!.id]
  const normalized = normalizeProductUnderstanding(value, context, {})
  const products = productFactsFromUnderstanding(normalized, context)
  assert.equal(products[0]!.facts.find((fact) => fact.key === 'material')?.value, '布面')
  assert.equal(products[0]!.facts.find((fact) => fact.key === 'material')?.source, 'user')

  value.answersRevision = 1
  value.facts[1]!.evidenceRefs = ['answer:material']
  assert.doesNotThrow(() => normalizeProductUnderstanding(value, context, { material: '布面' }))
  value.facts[1]!.value = '棉'
  assert.throws(() => normalizeProductUnderstanding(value, context, { material: '布面' }), /must match the submitted answer/)
})

test('grouping validates duplicates and conflicts without silently excluding images', async () => {
  const first = imageFor('duplicate-a')
  const second = imageFor('duplicate-b')
  const initial = await createAgentTaskState({ sourceImages: [first, second], now, storageKey: key })
  const state = transitionAgentTask(initial, {
    type: 'products-grouped',
    groups: [
      { id: 'group-a', productId: 'product-a', sourceImageIds: [first.id], primaryImageId: first.id, status: 'grouped' },
      { id: 'group-b', productId: 'product-b', sourceImageIds: [second.id], primaryImageId: second.id, status: 'grouped' },
    ],
  }, now, { storageKey: key })
  const requirements = defaultUserRequirements()
  requirements.authorization = { cloudProcessing: true, budgetCny: 1, privacyAcknowledged: true }
  const withRequirements = transitionAgentTask(state, { type: 'requirements-updated', requirements }, now, { storageKey: key })
  const value: ProductUnderstanding = {
    requirements,
    observations: [
      { productId: 'product-a', productType: '发夹', quantity: 1, colors: [], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [], observations: [{ text: '商品图 A', evidenceRefs: ['source:' + first.id] }], uncertainties: [] },
      { productId: 'product-b', productType: '发夹', quantity: 1, colors: [], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [], observations: [{ text: '商品图 B', evidenceRefs: ['source:' + second.id] }], uncertainties: [] },
    ],
    facts: [], grouping: [
      { productId: 'product-a', sourceImageIds: [first.id], primaryImageId: first.id },
      { productId: 'product-b', sourceImageIds: [second.id], primaryImageId: second.id, duplicateOf: 'product-a' },
    ],
    conflicts: [{ code: 'duplicate-ab', message: '两组图片可能重复', sourceImageIds: [first.id, second.id], resolution: 'exclude-duplicate' }],
    questions: [{ code: 'duplicate-ab', kind: 'product-identity', question: '是否排除重复商品组？', required: true }],
    model: 'test-vision', source: 'ai', analyzedSourceHashes: Object.fromEntries([first, second].map((item) => [item.id, item.hash])), answersRevision: 0,
  }
  const context = { taskId: state.taskId, groups: state.groups, sourceImages: state.sourceImages as any, categoryProfile: getCategoryProfile('accessory'), requirements }
  assert.throws(() => normalizeProductUnderstanding(value, context, {}), /Duplicate conflicts must be resolved/)
  const suggestion = structuredClone(value)
  suggestion.grouping[1]!.duplicateOf = undefined
  suggestion.conflicts[0]!.resolution = 'ask-user'
  assert.doesNotThrow(() => normalizeProductUnderstanding(suggestion, context, {}))
  const missingConflict = structuredClone(suggestion)
  missingConflict.conflicts = []
  assert.doesNotThrow(() => normalizeProductUnderstanding(missingConflict, context, {}))
  const unsupportedExclusion = structuredClone(value)
  unsupportedExclusion.grouping[1]!.duplicateOf = undefined
  assert.throws(() => normalizeProductUnderstanding(unsupportedExclusion, context, {}), /explicit regrouping/)
  const missingQuestion = structuredClone(suggestion)
  missingQuestion.questions = []
  assert.throws(() => normalizeProductUnderstanding(missingQuestion, context, {}), /blocking user question/)
})

test('automatic grouping requires authorization and persists a verified complete partition', async () => {
  const initial = await createAgentTaskState({ sourceImages: [imageFor('auto-group-a'), imageFor('auto-group-b')], now, storageKey: key })
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(directory, 'auto-group')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey: key, anchor })
  await store.save(initial)
  const requirements = defaultUserRequirements()
  requirements.authorization = { cloudProcessing: true, budgetCny: 1, privacyAcknowledged: true }
  const tools = createAgentIntakeTools({
    stateDirectory, storageKey: key, anchor, allowedSourceRoots: [directory],
    now: () => now,
    suggestGroups: async (context) => {
      assert.equal(context.requirements.authorization.cloudProcessing, true)
      return { groups: [{ productId: 'product-auto', sourceImageIds: context.sourceImages.map((item) => item.id), primaryImageId: context.sourceImages[0]!.id }] }
    },
  })
  const grouped = await tools.groupAgentImages.execute({ taskId: initial.taskId, expectedRevision: 0, requirements })
  assert.equal(grouped.phase, 'analysis')
  assert.equal(grouped.revision, 2)
  assert.equal(grouped.groups[0]?.sourceImageIds.length, 2)
  assert.equal(grouped.nextAction, 'analyze-product-groups')
  const localInitial = await createAgentTaskState({ sourceImages: [imageFor('auto-group-local')], now, storageKey: key })
  const localDirectory = join(directory, 'auto-group-local')
  const localStore = new FileAgentTaskStateStore({ directory: localDirectory, storageKey: key, anchor })
  await localStore.save(localInitial)
  let groupingCalls = 0
  const localRequirements = defaultUserRequirements()
  localRequirements.authorization.privacyAcknowledged = true
  const localGrouped = await createAgentIntakeTools({ stateDirectory: localDirectory, storageKey: key, anchor, allowedSourceRoots: [directory], suggestGroups: async (context) => {
    groupingCalls += 1
    assert.equal(context.requirements.authorization.cloudProcessing, false)
    return { groups: [{ productId: 'product-auto-local', sourceImageIds: context.sourceImages.map((item) => item.id), primaryImageId: context.sourceImages[0]!.id }] }
  } }).groupAgentImages.execute({ taskId: localInitial.taskId, expectedRevision: 0, requirements: localRequirements })
  assert.equal(groupingCalls, 1)
  assert.equal(localGrouped.phase, 'analysis')
  assert.equal(localGrouped.revision, 2)
  const unacknowledged = defaultUserRequirements()
  const unacknowledgedInitial = await createAgentTaskState({ sourceImages: [imageFor('auto-group-unacknowledged')], now, storageKey: key })
  const unacknowledgedDirectory = join(directory, 'auto-group-unacknowledged')
  const unacknowledgedStore = new FileAgentTaskStateStore({ directory: unacknowledgedDirectory, storageKey: key, anchor })
  await unacknowledgedStore.save(unacknowledgedInitial)
  await assert.rejects(
    createAgentIntakeTools({ stateDirectory: unacknowledgedDirectory, storageKey: key, anchor, allowedSourceRoots: [directory], suggestGroups: async () => { groupingCalls += 1; return { groups: [] } } })
      .groupAgentImages.execute({ taskId: unacknowledgedInitial.taskId, expectedRevision: 0, requirements: unacknowledged }),
    /acknowledged product-image processing choice/,
  )
  assert.equal(groupingCalls, 1)
  assert.equal((await unacknowledgedStore.load(unacknowledgedInitial.taskId)).revision, 0)
})

function imageFor(id: string): AgentSourceImage {
  const path = join(directory, id + '.png')
  writeFileSync(path, png)
  return { id, path, hash: sha256(png), width: 1, height: 1 }
}
