import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import {
  agentTaskStateSchema,
  canStartAgentProduction,
  createAgentTaskState,
  getNextAgentTaskAction,
  restoreAgentTaskState,
  runAgentProduction,
  transitionAgentTask,
  verifyDirectionSampleReviews,
  type AgentSourceImage,
  type AgentTaskEvent,
  type AgentTaskState,
  type DirectionSampleReview,
  type ProductGroup,
  type VerifiedDirectionSampleReviews,
} from '../src/agent/interaction.ts'
import { signCanonicalPayload } from '../src/agent/stateSigning.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import { getCategoryProfile } from '../src/category/profile.ts'
import { buildDirectionCandidates } from '../src/strategy/directionCandidates.ts'
import { scoreAgentDirectionSample } from '../src/agent/directionSampleScorer.ts'
import { sampleCandidatesHash, verifyAgentDirectionSampleEvidence } from '../src/agent/directionSampleEvidence.ts'
import { confirmSkuPlan, proposeSkuPlan, type SkuPlan } from '../src/publish/skuContract.ts'
import { agentDeliveryContractSchema, buildAgentDeliveryContract } from '../src/agent/delivery.ts'
import { passedAssetReportsForTest } from './agentSkuFixture.ts'

const now = '2026-12-02T08:00:00.000Z'
const storageKey = 'test-storage-key-with-at-least-32-chars'
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#f5f5f5"/><rect x="8" y="8" width="16" height="16" fill="#202124"/></svg>')

async function image(dir: string, id: string): Promise<AgentSourceImage> {
  const path = join(dir, id + '.png')
  await sharp(svg).removeAlpha().png().toFile(path)
  return { id, path, hash: sha256(readFileSync(path)), width: 32, height: 32 }
}

function facts(sources: AgentSourceImage[], productId: string) {
  return {
    productId,
    sourceImages: sources,
    facts: [{ key: 'product_type', value: '发夹', source: 'image' as const, confidence: 'high' as const, evidenceRefs: ['source:' + sources[0]!.id], requiresUserConfirmation: false }],
    observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [],
  }
}

async function fixture(count: number) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-sku-state-'))
  const sourceImages = await Promise.all(Array.from({ length: count }, (_, index) => image(dir, 'source-' + (index + 1))))
  const groups: ProductGroup[] = sourceImages.map((source, index) => ({
    id: 'group-' + (index + 1), productId: 'product-' + (index + 1), sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' as const,
  }))
  let state = await createAgentTaskState({ sourceImages, now, storageKey })
  state = transitionAgentTask(state, { type: 'products-grouped', groups }, now, { storageKey })
  state = transitionAgentTask(state, {
    type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'),
    productAnalyses: groups.map((group) => facts(sourceImages.filter((source) => group.sourceImageIds.includes(source.id)), group.productId)),
  }, now, { storageKey })
  return { dir, sourceImages, groups, state }
}

function sourcesFor(state: AgentTaskState, productId: string) {
  const group = state.groups.find((item) => item.productId === productId)
  assert.ok(group)
  return group.sourceImageIds.map((id) => state.sourceImages.find((source) => source.id === id)!)
}

function propose(state: AgentTaskState, productId: string) {
  return proposeSkuPlan({ productId, categoryProfile: state.categoryProfile!, sourceImages: sourcesFor(state, productId) })
}

function proposed(state: AgentTaskState, productId: string) {
  return transitionAgentTask(state, { type: 'skus-proposed', productId, plan: propose(state, productId) }, now, { storageKey })
}

function confirmedPlan(state: AgentTaskState, productId: string, revision = 1, base = state.skuPlans[productId]!) {
  const sourceImages = sourcesFor(state, productId)
  return confirmSkuPlan({
    plan: base,
    categoryProfile: state.categoryProfile!,
    sourceImages,
    decisions: base.candidates.map((candidate) => ({
      candidateKey: candidate.candidateKey, action: 'confirm' as const,
      sourceImageId: candidate.proposedSourceImageIds[0]!, name: candidate.name,
      categoryId: 'standard', specs: { color: '黑色', size: '均码' }, attributeValues: { color: '黑色', size: '均码' },
    })),
    confirmationRevision: revision,
  })
}

function confirmed(state: AgentTaskState, productId: string, revision = 1) {
  const plan = confirmedPlan(state, productId, revision)
  return transitionAgentTask(state, { type: 'skus-confirmed', productId, plan }, now, { storageKey })
}

function completeAll(state: AgentTaskState) {
  for (const group of state.groups) {
    if (state.skuPlans[group.productId]?.status === 'confirmed') continue
    state = confirmed(proposed(state, group.productId), group.productId)
  }
  return state
}

function candidatesFor(state: AgentTaskState, productId: string) {
  return buildDirectionCandidates(facts(sourcesFor(state, productId), productId), state.categoryProfile!).candidates
}

async function directionEvent(state: AgentTaskState, productId: string, prefix: string, dir: string): Promise<AgentTaskEvent> {
  const candidates = candidatesFor(state, productId)
  const reviews: DirectionSampleReview[] = []
  for (const [index, candidate] of candidates.entries()) {
    const imagePath = join(dir, prefix + '-' + index + '.png')
    await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#ffffff"/><circle cx="' + (4 + index) + '" cy="6" r="3" fill="#ffffff" opacity="0.7"/><path d="M2 28 L30 24" stroke="#202124" stroke-width="2"/><rect x="' + (8 + index * 2) + '" y="8" width="16" height="16" fill="#202124"/></svg>')).removeAlpha().png().toFile(imagePath)
    const imageHash = sha256(readFileSync(imagePath))
    const scored = await scoreAgentDirectionSample({ candidate, sourceImage: sourcesFor(state, productId)[0]!, imagePath, imageHash, width: 32, height: 32 })
    reviews.push({ candidateId: candidate.id, sampleSetId: prefix, imagePath, imageHash, width: 32, height: 32, scores: scored.scores, scorer: scored.scorer, issues: scored.issues })
  }
  const verified: VerifiedDirectionSampleReviews = await verifyDirectionSampleReviews(reviews, { sourceImage: sourcesFor(state, productId)[0]!, candidates })
  const group = state.groups.find((item) => item.productId === productId)!
  const evidence = await verifyAgentDirectionSampleEvidence({
    schemaVersion: 1, taskId: state.taskId, productId,
    sampleSetId: prefix, sourceImageIds: group.sourceImageIds,
    sourceImageHashes: Object.fromEntries(sourcesFor(state, productId).map((source) => [source.id, source.hash])),
    analysisHash: sha256(stableJson(state.productAnalyses.find((analysis) => analysis.productId === productId))),
    categoryProfileHash: sha256(stableJson(state.categoryProfile)),
    candidatesHash: sampleCandidatesHash(candidates),
    providerId: 'comfyui', workflowId: 'test-workflow', workflowHash: sha256('test-workflow'),
    endpointOrigin: 'http://127.0.0.1:8188', localOnly: true, cloudCalls: 0, createdAt: now,
    executions: verified.map((review, index) => ({ candidateId: review.candidateId, executionId: prefix + '-' + index, requestHash: sha256(prefix + index), outputHash: review.imageHash })),
  }, {
    taskId: state.taskId, productId,
    sourceImages: sourcesFor(state, productId),
    analysis: state.productAnalyses.find((analysis) => analysis.productId === productId)!,
    categoryProfile: state.categoryProfile!, candidates, reviews: verified,
  })
  return { type: 'direction-samples-reviewed', productId, candidates, reviews: verified, evidence }
}

function deliveryFor(state: AgentTaskState, status: 'passed' | 'needs-human') {
  const delivery = buildAgentDeliveryContract({
    createdAt: now, groups: state.groups, sourceImages: state.sourceImages,
    productAnalyses: state.productAnalyses, categoryProfile: state.categoryProfile!,
    selectedDirections: state.selectedDirections,
    productInputs: state.groups.map((group) => ({ productId: group.productId })), skuPlans: state.skuPlans,
  })
  return agentDeliveryContractSchema.parse({
    ...delivery,
    products: delivery.products.map((product) => ({
      ...product,
      imagePlan: {
        ...product.imagePlan,
        items: product.imagePlan.items.map((item) => {
          const { workflowId: _workflowId, processingRoute: _processingRoute, ...legacyItem } = item
          return legacyItem
        }),
      },
      publishChecklist: status === 'passed' ? { status, checks: [] } : { status, checks: [{ code: 'manual-check', status, message: '需要人工确认' }] },
    })),
  })
}

function resign(state: AgentTaskState): AgentTaskState {
  const { stateSignature: _signature, ...payload } = state
  return { ...state, stateSignature: signCanonicalPayload(payload, storageKey) }
}

test('analysis enters SKU confirmation; pending proposals and partial confirmation stay until every group confirms', async (t) => {
  const f = await fixture(2)
  t.after(() => rmSync(f.dir, { recursive: true, force: true }))
  assert.equal(f.state.phase, 'sku-confirmation')
  assert.equal(getNextAgentTaskAction(f.state), 'confirm-product-skus')
  const pending = proposed(f.state, 'product-1')
  assert.equal(pending.phase, 'sku-confirmation')
  assert.equal(pending.skuPlans['product-1']?.status, 'pending')
  const partial = confirmed(pending, 'product-1')
  assert.equal(partial.phase, 'sku-confirmation')
  assert.throws(() => transitionAgentTask(partial, { type: 'production-started' }, now, { storageKey }), /confirmed SKU plan|transition|direction selection/i)
  const complete = completeAll(partial)
  assert.equal(complete.phase, 'direction-sampling')
  assert.equal(complete.skuLegacyUnverified, undefined)
  assert.ok(complete.skuPlans['product-2']?.records.length)
})

test('proposal replay is idempotent, different hashes fail, and confirmed corrections require a higher revision', async (t) => {
  const f = await fixture(2)
  t.after(() => rmSync(f.dir, { recursive: true, force: true }))
  const pending = proposed(f.state, 'product-1')
  const replay = transitionAgentTask(pending, { type: 'skus-proposed', productId: 'product-1', plan: pending.skuPlans['product-1']! }, now, { storageKey })
  assert.deepEqual(replay.skuPlans['product-1'], pending.skuPlans['product-1'])
  assert.throws(() => transitionAgentTask(pending, { type: 'skus-proposed', productId: 'product-1', plan: { ...pending.skuPlans['product-1']!, proposedHash: 'f'.repeat(64) } }, now, { storageKey }), /conflict|hash/i)
  const partial = confirmed(pending, 'product-1')
  const oldPlan = partial.skuPlans['product-1']!
  assert.throws(() => transitionAgentTask(partial, { type: 'skus-confirmed', productId: 'product-1', plan: confirmedPlan(partial, 'product-1', 1, oldPlan) }, now, { storageKey }), /confirmationRevision/)
  assert.throws(() => transitionAgentTask(partial, { type: 'skus-proposed', productId: 'product-1', plan: { ...propose(partial, 'product-1'), proposedHash: 'e'.repeat(64) } }, now, { storageKey }), /conflict|confirmed/i)
  const corrected = transitionAgentTask(partial, { type: 'skus-confirmed', productId: 'product-1', plan: confirmedPlan(partial, 'product-1', 2, oldPlan) }, now, { storageKey })
  assert.equal(corrected.skuPlans['product-1']?.confirmationRevision, 2)
  const complete = completeAll(f.state)
  const confirmedSnapshot = complete.skuPlans['product-1']!
  const confirmedReplay = transitionAgentTask(complete, { type: 'skus-proposed', productId: 'product-1', plan: propose(complete, 'product-1') }, now, { storageKey })
  assert.equal(confirmedReplay, complete)
  assert.equal(confirmedReplay.revision, complete.revision)
  assert.deepEqual(confirmedReplay.skuPlans['product-1'], confirmedSnapshot)
  assert.equal(confirmedReplay.phase, 'direction-sampling')
})

test('legacy direction-sampling tasks confirm SKUs without leaving their phase', async (t) => {
  const f = await fixture(1)
  t.after(() => rmSync(f.dir, { recursive: true, force: true }))
  const complete = completeAll(f.state)
  const legacy = resign({ ...complete, skuPlans: {}, skuLegacyUnverified: true })
  const restored = await restoreAgentTaskState(legacy, { storageKey, minimumRevision: complete.revision })
  assert.equal(restored.phase, 'direction-sampling')
  const pending = proposed(restored, 'product-1')
  assert.equal(pending.phase, 'direction-sampling')
  assert.equal(pending.skuLegacyUnverified, true)
  const done = confirmed(pending, 'product-1')
  assert.equal(done.phase, 'direction-sampling')
  assert.equal(done.skuLegacyUnverified, undefined)
  assert.ok(done.skuPlans['product-1']?.records.length)
  const reviewed = transitionAgentTask(done, await directionEvent(done, 'product-1', 'legacy-recovered', f.dir), now, { storageKey })
  assert.equal(reviewed.phase, 'direction-selection')
})

test('legacy production tasks confirm SKUs without leaving their phase', async (t) => {
  const f = await fixture(1)
  t.after(() => rmSync(f.dir, { recursive: true, force: true }))
  const complete = completeAll(f.state)
  const reviewed = transitionAgentTask(complete, await directionEvent(complete, 'product-1', 'legacy-production', f.dir), now, { storageKey })
  const planned = transitionAgentTask(reviewed, { type: 'delivery-planned', delivery: deliveryFor(reviewed, 'passed') }, now, { storageKey })
  const production = transitionAgentTask(planned, { type: 'production-started' }, now, { storageKey })
  const legacy = resign({ ...production, skuPlans: {}, skuLegacyUnverified: true })
  const restored = await restoreAgentTaskState(legacy, { storageKey, minimumRevision: production.revision })
  assert.equal(restored.phase, 'production')
  const pending = proposed(restored, 'product-1')
  assert.equal(pending.phase, 'production')
  assert.equal(pending.skuLegacyUnverified, true)
  const done = confirmed(pending, 'product-1')
  assert.equal(done.phase, 'production')
  assert.equal(done.skuLegacyUnverified, undefined)
  assert.equal(getNextAgentTaskAction(done), 'generate-assets')
})

test('confirmed delivery classifications merge SKU specs even when attributeValues omit them', async (t) => {
  const f = await fixture(1)
  t.after(() => rmSync(f.dir, { recursive: true, force: true }))
  const pending = proposed(f.state, 'product-1')
  const base = pending.skuPlans['product-1']!
  const plan = confirmSkuPlan({
    plan: base,
    categoryProfile: pending.categoryProfile!,
    sourceImages: sourcesFor(pending, 'product-1'),
    decisions: base.candidates.map((candidate) => ({
      candidateKey: candidate.candidateKey,
      action: 'confirm' as const,
      sourceImageId: candidate.proposedSourceImageIds[0]!,
      name: candidate.name,
      categoryId: 'standard',
      specs: { color: '黑色', size: '均码' },
      attributeValues: {},
    })),
    confirmationRevision: 1,
  })
  const confirmedState = transitionAgentTask(pending, { type: 'skus-confirmed', productId: 'product-1', plan }, now, { storageKey })
  const reviewed = transitionAgentTask(confirmedState, await directionEvent(confirmedState, 'product-1', 'sku-spec-merge', f.dir), now, { storageKey })
  const delivery = deliveryFor(reviewed, 'passed')
  assert.deepEqual(delivery.products[0]?.specifications.skuClassifications[0]?.attributeValues, { color: '黑色', size: '均码' })
  const planned = transitionAgentTask(reviewed, { type: 'delivery-planned', delivery }, now, { storageKey })
  assert.equal(planned.phase, 'direction-selection')
})

test('SKU transitions reject unknown products, mismatched product IDs, and cross-group sources', async (t) => {
  const f = await fixture(2)
  t.after(() => rmSync(f.dir, { recursive: true, force: true }))
  assert.throws(() => transitionAgentTask(f.state, { type: 'skus-proposed', productId: 'missing', plan: propose(f.state, 'product-1') }, now, { storageKey }), /unknown product/i)
  const plan = propose(f.state, 'product-1')
  assert.throws(() => transitionAgentTask(f.state, { type: 'skus-proposed', productId: 'product-1', plan: { ...plan, productId: 'product-2' } }, now, { storageKey }), /productId/)
  const crossSource = { ...plan, candidates: plan.candidates.map((candidate) => ({ ...candidate, proposedSourceImageIds: ['source-2'] })) }
  assert.throws(() => transitionAgentTask(f.state, { type: 'skus-proposed', productId: 'product-1', plan: crossSource }, now, { storageKey }), /source|conflict/i)
})

test('unconfirmed and legacy-unverified SKUs block direction review, production, and delivery', async (t) => {
  const f = await fixture(1)
  t.after(() => rmSync(f.dir, { recursive: true, force: true }))
  const event = await directionEvent(f.state, 'product-1', 'unconfirmed', f.dir)
  assert.throws(() => transitionAgentTask(f.state, event, now, { storageKey }), /confirmed SKU plan/i)
  const complete = completeAll(f.state)
  const legacy = resign({ ...complete, skuPlans: {}, skuLegacyUnverified: true })
  const restored = await restoreAgentTaskState(legacy, { storageKey, minimumRevision: complete.revision })
  const legacyDirectionEvent = await directionEvent(restored, 'product-1', 'legacy', f.dir)
  assert.throws(() => transitionAgentTask(restored, legacyDirectionEvent, now, { storageKey }), /confirmed SKU plan/i)
  const reviewed = transitionAgentTask(complete, await directionEvent(complete, 'product-1', 'reviewed', f.dir), now, { storageKey })
  const legacyReviewed = resign({ ...reviewed, skuPlans: {}, skuLegacyUnverified: true })
  const restoredReviewed = await restoreAgentTaskState(legacyReviewed, { storageKey, minimumRevision: reviewed.revision })
  assert.equal(canStartAgentProduction(restoredReviewed), false)
  assert.throws(() => transitionAgentTask(restoredReviewed, { type: 'production-started' }, now, { storageKey }), /confirmed SKU plan/i)
  assert.throws(() => transitionAgentTask(restoredReviewed, { type: 'delivery-planned', delivery: {} as never }, now, { storageKey }), /confirmed SKU plan/i)
  const planned = transitionAgentTask(reviewed, { type: 'delivery-planned', delivery: deliveryFor(reviewed, 'passed') }, now, { storageKey })
  const production = transitionAgentTask(planned, { type: 'production-started' }, now, { storageKey })
  const assets = await Promise.all(planned.delivery!.products.flatMap((product) => product.imagePlan.items.map(async (item) => {
    const path = join(f.dir, item.id + '.png')
    await sharp(svg).removeAlpha().png().toFile(path)
    return { assetId: item.id, productId: product.productId, role: item.role, path, hash: sha256(readFileSync(path)), width: 32, height: 32 }
  })))
  const productionRun = await runAgentProduction(production, async () => assets)
  const produced = transitionAgentTask(production, { type: 'production-completed', productionRun }, now, { storageKey })
  const packaged = transitionAgentTask(produced, { type: 'review-completed', status: 'passed', assetReports: passedAssetReportsForTest(produced, now) }, now, { storageKey })
  assert.equal(packaged.phase, 'packaging')
  const legacyPackaging = resign({ ...packaged, skuPlans: {}, skuLegacyUnverified: true })
  const restoredPackaging = await restoreAgentTaskState(legacyPackaging, { storageKey, minimumRevision: packaged.revision })
  assert.throws(() => transitionAgentTask(restoredPackaging, { type: 'package-created', manifest: {} as never, learningReceipt: {} as never }, now, { storageKey }), /confirmed SKU plan/i)
})

test('production uses confirmed SKUs and selected directions while publish readiness remains a later gate', async (t) => {
  const f = await fixture(1)
  t.after(() => rmSync(f.dir, { recursive: true, force: true }))
  let state = completeAll(f.state)
  state = transitionAgentTask(state, await directionEvent(state, 'product-1', 'checklist', f.dir), now, { storageKey })
  const planned = transitionAgentTask(state, { type: 'delivery-planned', delivery: deliveryFor(state, 'needs-human') }, now, { storageKey })
  assert.equal(canStartAgentProduction(planned), true)
  assert.equal(transitionAgentTask(planned, { type: 'production-started' }, now, { storageKey }).phase, 'production')
  const passed = transitionAgentTask(state, { type: 'delivery-planned', delivery: deliveryFor(state, 'passed') }, now, { storageKey })
  assert.equal(canStartAgentProduction(passed), true)
  assert.equal(transitionAgentTask(passed, { type: 'production-started' }, now, { storageKey }).phase, 'production')
})

test('restore revalidates SKU ownership, category, conflicts, and confirmed matrix completeness', async (t) => {
  const f = await fixture(2)
  t.after(() => rmSync(f.dir, { recursive: true, force: true }))
  const complete = completeAll(f.state)
  const mutations: Array<(state: AgentTaskState) => void> = [
    (state) => { state.skuPlans['product-1']!.productId = 'product-2' },
    (state) => { state.skuPlans['product-1']!.candidates[0]!.proposedSourceImageIds = ['source-2'] },
    (state) => { state.skuPlans['product-1']!.categoryId = 'forged-category' },
    (state) => { state.skuPlans['product-1']!.conflicts = [{ code: 'forged', message: 'forged' }] },
    (state) => { state.skuPlans['product-1']!.matrix.rows = [] },
  ]
  for (const mutate of mutations) {
    const tampered = JSON.parse(JSON.stringify(complete)) as AgentTaskState
    mutate(tampered)
    await assert.rejects(() => restoreAgentTaskState(resign(tampered), { storageKey, minimumRevision: complete.revision }))
  }
  const unsigned = JSON.parse(JSON.stringify(complete)) as AgentTaskState
  delete unsigned.stateSignature
  await assert.rejects(() => restoreAgentTaskState(unsigned, { storageKey, minimumRevision: complete.revision }), /requires a state signature/)
})

test('attribute policy tightened after confirmation keeps a signed task readable but still blocks delivery', async (t) => {
  const f = await fixture(1)
  t.after(() => rmSync(f.dir, { recursive: true, force: true }))
  // Confirming a placeholder required attribute is refused under the current rules.
  const base = proposed(f.state, 'product-1')
  const proposal = base.skuPlans['product-1']!
  const placeholderPlan = confirmSkuPlan({
    plan: proposal, categoryProfile: base.categoryProfile!, sourceImages: sourcesFor(base, 'product-1'),
    decisions: proposal.candidates.map((candidate) => ({
      candidateKey: candidate.candidateKey, action: 'confirm' as const, sourceImageId: candidate.proposedSourceImageIds[0]!, name: candidate.name,
      categoryId: 'standard', specs: { color: '黑色', size: '未知' }, attributeValues: { color: '黑色', size: '未知' },
    })),
    confirmationRevision: 1,
  })
  assert.equal(placeholderPlan.status, 'failed')
  assert.ok(placeholderPlan.conflicts.some((item) => item.code === 'placeholder-attribute-value' && item.field === 'size'))
  assert.throws(() => transitionAgentTask(base, { type: 'skus-confirmed', productId: 'product-1', plan: placeholderPlan }, now, { storageKey }), /SKU plan has conflicts: placeholder-attribute-value/)

  // A plan legitimately confirmed before the rule existed is a signed fact: the task stays
  // readable and its phase is unchanged.
  const reviewed = transitionAgentTask(completeAll(f.state), await directionEvent(completeAll(f.state), 'product-1', 'policy', f.dir), now, { storageKey })
  const earlier = JSON.parse(JSON.stringify(reviewed)) as AgentTaskState
  earlier.skuPlans['product-1']!.records[0]!.attributeValues.size = '未知'
  assert.equal(agentTaskStateSchema.safeParse(earlier).success, true)
  const restored = await restoreAgentTaskState(resign(earlier), { storageKey, minimumRevision: reviewed.revision })
  assert.equal(restored.phase, reviewed.phase)
  assert.ok(['plan-agent-delivery', 'start-production', 'resolve-blocked-directions'].includes(getNextAgentTaskAction(restored)))

  // The placeholder never reaches a delivery plan, and the block says why.
  assert.throws(() => deliveryFor(restored, 'passed'), /zero-conflict confirmed SKU plan: product-1 \(placeholder-attribute-value: SKU 必填属性不能使用未知占位值：size\)/)

  // Integrity conflicts are still refused when the state is read.
  const tampered = JSON.parse(JSON.stringify(reviewed)) as AgentTaskState
  tampered.skuPlans['product-1']!.records[0]!.sourceHash = '0'.repeat(64)
  await assert.rejects(() => restoreAgentTaskState(resign(tampered), { storageKey, minimumRevision: reviewed.revision }), /source-hash-mismatch/)
})
