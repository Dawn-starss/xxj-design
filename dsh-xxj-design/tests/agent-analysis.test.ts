import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import { getCategoryProfile } from '../src/category/profile.ts'
import { buildDirectionCandidates } from '../src/strategy/directionCandidates.ts'
import { isConfirmedFact } from '../src/core/facts.ts'
import { sha256 } from '../src/core/hash.ts'
import type { ProductFacts } from '../src/core/types.ts'
import {
  AgentProductAnalysisError,
  analyzeAgentProductGroups,
  type AgentProductAnalysisContext,
} from '../src/agent/productAnalysis.ts'
import {
  agentTaskStateSchema,
  createAgentTaskState,
  transitionAgentTask,
  type AgentSourceImage,
  type AgentTaskState,
  type ProductGroup,
} from '../src/agent/interaction.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { createAgentIntakeTools } from '../src/tools/agentIntake.ts'
import { createAgentAnalysisTools } from '../src/tools/agentAnalysis.ts'

const now = '2026-12-02T12:00:00.000Z'
const storageKey = 'analysis-test-storage-key-at-least-32-chars'
const profile = getCategoryProfile('accessory')
const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-agent-analysis-'))
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
after(() => rmSync(fixtureDir, { recursive: true, force: true }))

function image(id: string): AgentSourceImage {
  const path = join(fixtureDir, id + '.png')
  writeFileSync(path, png)
  return { id, path, hash: sha256(png), width: 1, height: 1 }
}

function groupFor(source: AgentSourceImage, productId = 'product-1'): ProductGroup {
  return { id: 'group-' + productId, productId, sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }
}

function factsFor(context: AgentProductAnalysisContext, productId = 'product-1'): ProductFacts {
  const group = context.groups.find((item) => item.productId === productId)!
  const sources = context.sourceImages.filter((source) => group.sourceImageIds.includes(source.id))
  return {
    productId,
    sourceImages: sources.map((source) => ({ ...source })),
    facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + sources[0]!.id], requiresUserConfirmation: false }],
    observedVisuals: ['一对发夹'],
    uncertainties: [],
    forbiddenClaims: [],
    skuMetadata: [],
  }
}

async function groupedState(source: AgentSourceImage): Promise<AgentTaskState> {
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  return transitionAgentTask(initial, { type: 'products-grouped', groups: [groupFor(source)] }, now, { storageKey })
}

test('semantic analysis binds normalized facts and a frozen profile snapshot to signed state', async () => {
  const source = image('analysis-success')
  const grouped = await groupedState(source)
  const analyzed = await analyzeAgentProductGroups(grouped, (context) => {
    assert.equal(Object.isFrozen(context), true)
    assert.equal(Object.isFrozen(context.categoryProfile), true)
    assert.equal(Object.isFrozen(context.sourceImages), true)
    assert.deepEqual(Object.keys(context).sort(), ['categoryProfile', 'groups', 'sourceImages', 'taskId'])
    return [factsFor(context)]
  }, profile, now, { storageKey })

  assert.equal(analyzed.phase, 'sku-confirmation')
  assert.equal(analyzed.revision, 2)
  assert.deepEqual(analyzed.analyzedProductIds, ['product-1'])
  assert.equal(analyzed.productAnalyses[0]?.facts[0]?.evidenceRefs[0], 'source:analysis-success')
  assert.equal(analyzed.categoryProfile?.categoryId, profile.categoryId)
  assert.ok(analyzed.stateSignature)
})

test('analysis rejects unbranded state and wrong phases before invoking the analyzer', async () => {
  const source = image('analysis-state')
  const grouped = await groupedState(source)
  let calls = 0
  const analyzer = () => { calls += 1; return [] }
  await assert.rejects(
    analyzeAgentProductGroups(JSON.parse(JSON.stringify(grouped)) as AgentTaskState, analyzer, profile, now),
    (error: unknown) => error instanceof AgentProductAnalysisError && error.code === 'invalid-state',
  )
  assert.equal(calls, 0)

  const analyzed = await analyzeAgentProductGroups(grouped, (context) => [factsFor(context)], profile, now, { storageKey })
  await assert.rejects(
    analyzeAgentProductGroups(analyzed, analyzer, profile, now, { storageKey }),
    (error: unknown) => error instanceof AgentProductAnalysisError && error.code === 'invalid-phase',
  )
  assert.equal(calls, 0)
})

test('analysis rejects an invalid category profile before invoking the analyzer', async () => {
  const source = image('analysis-invalid-profile')
  const grouped = await groupedState(source)
  let calls = 0
  await assert.rejects(
    analyzeAgentProductGroups(grouped, () => {
      calls += 1
      return []
    }, { ...profile, version: '' } as any, now, { storageKey }),
    (error: unknown) => error instanceof AgentProductAnalysisError
      && error.code === 'invalid-analyzer-output'
      && error.message === 'Invalid category profile',
  )
  assert.equal(calls, 0)
})

test('analysis output must use same-group evidence and cannot invent confirmed claims or SKUs', async () => {
  const source = image('analysis-invalid')
  const other = image('analysis-other')
  const grouped = await groupedState(source)
  const base = factsFor({ taskId: grouped.taskId, groups: grouped.groups, sourceImages: grouped.sourceImages as any, categoryProfile: profile })
  const cases: ProductFacts[] = [
    { ...base, productId: 'other-product' },
    { ...base, facts: [{ ...base.facts[0]!, evidenceRefs: ['source:analysis-other'] }] },
    { ...base, facts: [{ ...base.facts[0]!, evidenceRefs: ['analysis-invalid'] }] },
    { ...base, facts: [{ ...base.facts[0]!, source: 'user', requiresUserConfirmation: true }] },
    { ...base, facts: [{ key: 'material', value: '纯银', source: 'image', confidence: 'high', evidenceRefs: ['source:analysis-invalid'], requiresUserConfirmation: false }] },
    { ...base, skuMetadata: [{ skuId: 'sku-1', name: '默认', specs: {}, imagePath: other.path }] },
    { ...base, facts: [base.facts[0]!, base.facts[0]!] },
  ]
  for (const output of cases) {
    await assert.rejects(
      analyzeAgentProductGroups(grouped, () => [output], profile, now, { storageKey }),
      (error: unknown) => error instanceof AgentProductAnalysisError && error.code === 'invalid-analyzer-output',
    )
  }
  assert.equal(grouped.phase, 'analysis')
  assert.equal(grouped.revision, 1)
})

test('analysis reads immutable snapshots even when the original changes and is restored', async () => {
  const source = image('analysis-snapshot-toctou')
  const grouped = await groupedState(source)
  let snapshotDirectory = ''
  const analyzed = await analyzeAgentProductGroups(grouped, (context) => {
    const snapshot = context.sourceImages[0]!
    assert.notEqual(snapshot.path, source.path)
    snapshotDirectory = dirname(snapshot.path)
    writeFileSync(source.path, Buffer.from('changed-during-analysis'))
    assert.deepEqual(readFileSync(snapshot.path), png)
    writeFileSync(source.path, png)
    return [factsFor(context)]
  }, profile, now, { storageKey })
  assert.equal(analyzed.productAnalyses[0]?.sourceImages[0]?.path, source.path)
  assert.equal(existsSync(snapshotDirectory), false)
})

test('analysis rejects snapshots modified by the analyzer before accepting its output', async () => {
  const source = image('analysis-snapshot-tamper')
  const grouped = await groupedState(source)
  let snapshotDirectory = ''
  await assert.rejects(
    analyzeAgentProductGroups(grouped, (context) => {
      const snapshot = context.sourceImages[0]!
      snapshotDirectory = dirname(snapshot.path)
      writeFileSync(snapshot.path, Buffer.from('tampered-snapshot'))
      return [factsFor(context)]
    }, profile, now, { storageKey }),
    (error: unknown) => error instanceof AgentProductAnalysisError
      && error.code === 'source-changed'
      && error.message === 'Analysis snapshots changed during product analysis',
  )
  assert.equal(grouped.phase, 'analysis')
  assert.equal(existsSync(snapshotDirectory), false)
})

test('analysis rechecks source files after the async analyzer and fails closed on changes', async () => {
  const source = image('analysis-toctou')
  const grouped = await groupedState(source)
  await assert.rejects(
    analyzeAgentProductGroups(grouped, () => {
      writeFileSync(source.path, Buffer.from('changed'))
      return [factsFor({ taskId: grouped.taskId, groups: grouped.groups, sourceImages: grouped.sourceImages as any, categoryProfile: profile })]
    }, profile, now, { storageKey }),
    (error: unknown) => error instanceof AgentProductAnalysisError && error.code === 'source-changed',
  )
  assert.equal(grouped.phase, 'analysis')
})

test('direction candidates and production evidence stay bound to analyzed facts and profile', async () => {
  const source = image('analysis-binding')
  const grouped = await groupedState(source)
  const analyzed = await analyzeAgentProductGroups(grouped, (context) => [factsFor(context)], profile, now, { storageKey })
  const forged = JSON.parse(JSON.stringify(analyzed))
  forged.directionCandidates['product-1'] = buildDirectionCandidates(analyzed.productAnalyses[0]!, profile).candidates
  forged.directionCandidates['product-1'][0].rationale = 'forged candidate unrelated to bound facts'
  assert.throws(() => agentTaskStateSchema.parse(forged), /Direction candidates must match the bound product analysis and category profile/)

  const forgedProfile = JSON.parse(JSON.stringify(analyzed))
  forgedProfile.directionCandidates['product-1'] = buildDirectionCandidates(analyzed.productAnalyses[0]!, profile).candidates
  forgedProfile.categoryProfile.version = 'forged-profile-version'
  assert.throws(() => agentTaskStateSchema.parse(forgedProfile), /Direction candidates must match the bound product analysis and category profile/)
})

test('confirmed-fact predicate is shared by prompt-facing consumers', () => {
  const confirmed = { key: 'product_type', value: '发夹', source: 'image' as const, confidence: 'high' as const, evidenceRefs: ['source:x'], requiresUserConfirmation: false }
  const pending = { ...confirmed, requiresUserConfirmation: true }
  const inferred = { ...confirmed, source: 'inferred' as const, confidence: 'low' as const, requiresUserConfirmation: true }
  assert.equal(isConfirmedFact(confirmed), true)
  assert.equal(isConfirmedFact(pending), false)
  assert.equal(isConfirmedFact(inferred), false)
})

test('host analysis tool persists revision two and supports cold load and strict inputs', async (t) => {
  const source = image('analysis-tool')
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, 'analysis-tool-state')
  const intake = createAgentIntakeTools({ stateDirectory, storageKey, anchor, allowedSourceRoots: [fixtureDir], now: () => now })
  const created = await intake.intakeAgentImages.execute({ images: [{ id: source.id, path: source.path }] })
  const grouped = await intake.groupAgentImages.execute({
    taskId: created.taskId,
    expectedRevision: created.revision,
    groups: [{ id: 'group-product-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id }],
  })
  const analysis = createAgentAnalysisTools({
    stateDirectory,
    storageKey,
    anchor,
    categoryProfile: profile,
    now: () => '2026-12-02T12:00:01.000Z',
    analyzer: (context) => [factsFor(context)],
  })
  assert.equal(analysis.analyzeAgentProducts.name, 'analyze_agent_products')
  assert.equal(analysis.analyzeAgentProducts.sideEffects, 'local-write')
  const result = await analysis.analyzeAgentProducts.execute({ taskId: grouped.taskId, expectedRevision: grouped.revision })
  assert.equal(result.phase, 'sku-confirmation')
  assert.equal(result.revision, 2)
  assert.equal(result.nextAction, 'confirm-product-skus')

  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  const restored = await store.load(created.taskId)
  assert.deepEqual(restored.productAnalyses, result.productAnalyses)
  assert.equal(restored.updatedAt, '2026-12-02T12:00:01.000Z')
  await assert.rejects(analysis.analyzeAgentProducts.execute({ taskId: created.taskId, expectedRevision: 1 }), /revision conflict: expected 1, found 2/)
  await assert.rejects(analysis.analyzeAgentProducts.execute({ taskId: created.taskId, expectedRevision: 2, storageKey } as any), /Unrecognized key/)
})
