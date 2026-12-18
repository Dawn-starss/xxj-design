import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import sharp from 'sharp'
import { createAgentZipPackage } from '../src/agent/packageZip.ts'
import { buildStoredZip, packageAssetEntryName, parseStoredZip } from '../src/agent/packageArchive.ts'
import {
  AGENT_DIRECTION_MIN_FIDELITY,
  AGENT_DIRECTION_MIN_SCORE,
  AGENT_DIRECTION_SAMPLE_COUNT,
  AGENT_TASK_SCHEMA_VERSION,
  agentTaskStateSchema,
  askUserOnce,
  buildAgentPackageManifest,
  canStartAgentProduction,
  computeAgentLearningReceiptHash,
  createAgentTaskId,
  createAgentTaskState,
  formatDirectionSampleDimensionFailures,
  getDirectionSampleDimensionFailures,
  legacyAgentTaskIdFromSourceIdentity,
  getNextAgentTaskAction,
  restoreAgentTaskState,
  runAgentProduction,
  selectDirectionFromRealSamples,
  submitUserAnswers,
  transitionAgentTask,
  verifyAgentAssetReferences,
  verifyAgentProductionAttempt,
  verifyDirectionSampleReviews,
  type AgentProductionAttempt,
  type AgentTaskEvent,
  verifySourceImages,
  type AgentAssetReference,
  type AgentSourceImage,
  type AgentTaskState,
  type DirectionSampleReview,
  type ProductGroup,
  type VerifiedDirectionSampleReviews,
} from '../src/agent/interaction.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor, type AgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'
import { signCanonicalPayload } from '../src/agent/stateSigning.ts'
import { buildDirectionCandidates } from '../src/strategy/directionCandidates.ts'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sha256 } from '../src/core/hash.ts'
import { stableJson } from '../src/core/ids.ts'
import { sampleCandidatesHash, verifyAgentDirectionSampleEvidence } from '../src/agent/directionSampleEvidence.ts'
import { scoreAgentDirectionSample } from '../src/agent/directionSampleScorer.ts'
import type { ProductFacts } from '../src/core/types.ts'
import { proposeSkuPlan, confirmSkuPlan } from '../src/publish/skuContract.ts'
import { agentDeliveryContractSchema, buildAgentDeliveryContract } from '../src/agent/delivery.ts'
import { evaluateReadinessForTest, passedAssetReportsForTest, planPublishReadyDeliveryForTest } from './agentSkuFixture.ts'

const now = '2026-12-02T08:00:00.000Z'
function testLearningReceipt(storageKey: Uint8Array | string = 'test-storage-key-with-at-least-32-chars') {
  const receipt = {
    status: 'applied' as const,
    eventIds: ['test-learning-event'],
    projectionVersion: 1 as const,
    receiptHash: '',
    evidenceHash: sha256('test-learning-evidence'),
    appliedAt: now,
  }
  receipt.receiptHash = computeAgentLearningReceiptHash(receipt, storageKey)
  return receipt
}
const sourceFixtureDir = mkdtempSync(join(tmpdir(), 'dsh-agent-source-'))
const sourcePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAsTAAALEwEAmpwYAAAARElEQVR4nGP4SmPAMGoBITAaRIM4iBQUVUhCX0ctUBwNInQwmopgYDSjKYwWFYpDtzSlFmCgmkk4wKgFBMFoEH0lFEQAW3ECiKvpOVwAAAAASUVORK5CYII=', 'base64')
after(() => rmSync(sourceFixtureDir, { recursive: true, force: true }))

function image(id: string): AgentSourceImage {
  const path = join(sourceFixtureDir, id + '.png')
  writeFileSync(path, sourcePng)
  return { id, path, hash: sha256(sourcePng), width: 32, height: 32 }
}

async function createTask(sourceImages: AgentSourceImage[], at = now, storageKey?: Uint8Array | string) {
  return createAgentTaskState({ sourceImages, now: at, storageKey })
}

async function waitForChildReady(
  child: ReturnType<typeof spawn>,
  childExit: Promise<readonly unknown[]>,
  readStderr: () => string,
  label: string,
) {
  const stdout = child.stdout
  if (!stdout) throw new Error(label + ' stdout unavailable')
  let timer: ReturnType<typeof setTimeout> | undefined
  let onData: (() => void) | undefined
  let onError: ((error: Error) => void) | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      onData = () => resolve()
      onError = (error) => reject(error)
      timer = setTimeout(() => reject(new Error(label + ' ready timeout after 30s')), 30_000)
      stdout.once('data', onData)
      child.once('error', onError)
      childExit.then(([code]) => reject(new Error(label + ' exited early: ' + code + ' ' + readStderr())), reject)
    })
  } finally {
    if (timer) clearTimeout(timer)
    if (onData) stdout.off('data', onData)
    if (onError) child.off('error', onError)
  }
}

function facts(sourceImages: AgentSourceImage[], productId = 'product-1'): ProductFacts {
  return {
    productId,
    sourceImages,
    facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + (sourceImages[0]?.id ?? '')], requiresUserConfirmation: false }],
    observedVisuals: ['一对发夹'],
    uncertainties: [],
    forbiddenClaims: [],
    skuMetadata: [],
  }
}

function analysisCompleted(state: AgentTaskState) {
  return {
    type: 'analysis-completed' as const,
    categoryProfile: getCategoryProfile('accessory'),
    productAnalyses: state.groups.map((group) => facts(group.sourceImageIds.map((id) => state.sourceImages.find((source) => source.id === id)!), group.productId)),
  }
}

function confirmAgentSkus(state: AgentTaskState, storageKey?: Uint8Array | string) {
  let current = state
  for (const group of current.groups) {
    const sourceImages = group.sourceImageIds.map((id) => current.sourceImages.find((source) => source.id === id)!)
    const proposed = proposeSkuPlan({
      productId: group.productId,
      categoryProfile: current.categoryProfile!,
      sourceImages,
    })
    current = transitionAgentTask(current, { type: 'skus-proposed', productId: group.productId, plan: proposed }, now, storageKey ? { storageKey } : undefined)
    const plan = confirmSkuPlan({
      plan: current.skuPlans[group.productId]!,
      categoryProfile: current.categoryProfile!,
      sourceImages,
      decisions: proposed.candidates.map((candidate, index) => index === 0
        ? {
            candidateKey: candidate.candidateKey,
            action: 'confirm' as const,
            sourceImageId: candidate.proposedSourceImageIds[0]!,
            name: candidate.name,
            categoryId: 'standard',
            specs: { color: '黑色', size: '均码' },
            attributeValues: { color: '黑色', size: '均码' },
          }
        : { candidateKey: candidate.candidateKey, action: 'reject' as const }),
      confirmationRevision: 1,
    })
    current = transitionAgentTask(current, { type: 'skus-confirmed', productId: group.productId, plan }, now, storageKey ? { storageKey } : undefined)
  }
  return current
}

function planPassedDelivery(state: AgentTaskState) {
  return planPublishReadyDeliveryForTest(state, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
}

function candidatesFor(sourceImages: AgentSourceImage[], productId = 'product-1') {
  return buildDirectionCandidates(facts(sourceImages, productId), getCategoryProfile('accessory')).candidates
}

async function reviewsFor(candidates: ReturnType<typeof candidatesFor>, prefix: string, dir: string, productColor: string | readonly string[] = '#202124'): Promise<VerifiedDirectionSampleReviews> {
  const sourcePath = join(dir, prefix + '-source.png')
  // Reuse the exact task source bytes so this binding test stays independent of PNG encoder changes.
  writeFileSync(sourcePath, sourcePng)
  const sourceImage: AgentSourceImage = { id: 'scorer-source-' + prefix, path: sourcePath, hash: sha256(sourcePng), width: 32, height: 32 }
  const reviews: DirectionSampleReview[] = []
  for (const [index, candidate] of candidates.entries()) {
    const imagePath = join(dir, prefix + '-' + index + '.png')
    const color = index === 0 ? '#d8c3a5' : index === 1 ? '#e8d9c8' : '#c7d3cc'
    const fill = typeof productColor === 'string' ? productColor : productColor[index]!
    await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="' + color + '"/><circle cx="5" cy="6" r="3" fill="#ffffff" opacity="0.7"/><path d="M2 28 L30 24" stroke="#202124" stroke-width="2"/><rect x="8" y="8" width="16" height="16" fill="' + fill + '"/></svg>')).removeAlpha().png().toFile(imagePath)
    const imageHash = sha256(await readFile(imagePath))
    const scored = await scoreAgentDirectionSample({ candidate, sourceImage, imagePath, imageHash, width: 32, height: 32 })
    reviews.push({
      candidateId: candidate.id,
      sampleSetId: prefix,
      imagePath,
      imageHash,
      width: 32,
      height: 32,
      scores: scored.scores,




      scorer: scored.scorer,

      issues: scored.issues,
    })
  }
  return verifyDirectionSampleReviews(reviews, { sourceImage, candidates })
}

async function directionSourceImage(prefix: string, dir: string): Promise<AgentSourceImage> {
  const path = join(dir, prefix + '-source.png')
  return { id: 'scorer-source-' + prefix, path, hash: sha256(await readFile(path)), width: 32, height: 32 }
}

async function directionSamplesReviewed(
  state: AgentTaskState,
  productId: string,
  candidates: ReturnType<typeof candidatesFor>,
  reviews: VerifiedDirectionSampleReviews,
): Promise<AgentTaskEvent> {
  const group = state.groups.find((item) => item.productId === productId)
  const analysis = state.productAnalyses.find((item) => item.productId === productId)
  const profile = state.categoryProfile
  if (!group || !analysis || !profile) throw new Error('Missing bound analysis for test direction samples')
  const sourceImages = group.sourceImageIds.map((id) => state.sourceImages.find((source) => source.id === id)!)
  const evidence = await verifyAgentDirectionSampleEvidence({
    schemaVersion: 1,
    taskId: state.taskId,
    productId,
    sampleSetId: reviews[0]!.sampleSetId,
    sourceImageIds: sourceImages.map((source) => source.id),
    sourceImageHashes: Object.fromEntries(sourceImages.map((source) => [source.id, source.hash])),
    analysisHash: sha256(stableJson(analysis)),
    categoryProfileHash: sha256(stableJson(profile)),
    candidatesHash: sampleCandidatesHash(candidates),
    providerId: 'comfyui',
    workflowId: 'test-workflow',
    workflowHash: sha256('test-workflow'),
    endpointOrigin: 'http://127.0.0.1:8188',
    localOnly: true,
    cloudCalls: 0,
    executions: candidates.map((candidate, index) => {
      const review = reviews.find((item) => item.candidateId === candidate.id)!
      return {
        candidateId: candidate.id,
        executionId: reviews[0]!.sampleSetId + '-execution-' + index,
        requestHash: sha256(stableJson({ taskId: state.taskId, productId, candidateId: candidate.id, sampleSetId: reviews[0]!.sampleSetId })),
        outputHash: review.imageHash,
      }
    }),
    createdAt: now,
  }, {
    taskId: state.taskId,
    productId,
    sourceImages,
    analysis,
    categoryProfile: profile,
    candidates,
    reviews,
  })
  return { type: 'direction-samples-reviewed', productId, candidates, reviews, evidence }
}

async function assetsFor(groups: ProductGroup[], dir: string) {
  const assets: AgentAssetReference[] = []
  for (const [index, group] of groups.entries()) {
    const imagePath = join(dir, 'asset-' + index + '.png')
    await sharp({ create: { width: 16, height: 16, channels: 3, background: '#dddddd' } }).png().toFile(imagePath)
    assets.push({
      assetId: 'asset-' + index,
      productId: group.productId,
      role: 'main-square',
      path: imagePath,
      hash: sha256(await readFile(imagePath)),
      width: 16,
      height: 16,
    })
  }
  return assets
}

async function assetsForDelivery(state: AgentTaskState, dir: string): Promise<AgentAssetReference[]> {
  const assets: AgentAssetReference[] = []
  for (const product of state.delivery?.products ?? []) {
    for (const item of product.imagePlan.items) {
      const imagePath = join(dir, `${item.id}.png`)
      await sharp({ create: { width: item.width, height: item.height, channels: 3, background: '#cccccc' } }).png().toFile(imagePath)
      assets.push({
        assetId: item.id,
        productId: product.productId,
        role: item.role,
        path: imagePath,
        hash: sha256(await readFile(imagePath)),
        width: item.width,
        height: item.height,
      })
    }
  }
  return assets
}

async function groupedState(count = 1, storageKey?: Uint8Array | string) {
  const images = Array.from({ length: count }, (_, index) => image('img-' + (index + 1)))
  let state = await createTask(images, now, storageKey)
  const groups: ProductGroup[] = images.map((source, index) => ({
    id: 'group-' + (index + 1),
    productId: 'product-' + (index + 1),
    sourceImageIds: [source.id],
    primaryImageId: source.id,
    status: 'grouped',
  }))
  state = transitionAgentTask(state, { type: 'products-grouped', groups }, now, storageKey ? { storageKey } : undefined)
  return { state, images, groups }
}

async function failedReviewState(prefix: string, dir: string, status: 'failed' | 'needs-human' = 'failed') {
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const { state: grouped, images } = await groupedState(1, storageKey)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now, { storageKey }), storageKey)
  const candidates = candidatesFor([images[0]!])
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', candidates, await reviewsFor(candidates, prefix, dir)), now, { storageKey })
  state = planPassedDelivery(state)
  state = transitionAgentTask(state, { type: 'production-started' }, now, { storageKey })
  const productionRun = await runAgentProduction(state, async () => assetsForDelivery(state, dir))
  state = transitionAgentTask(state, { type: 'production-completed', productionRun }, now, { storageKey })
  state = transitionAgentTask(state, { type: 'review-completed', status, assetReports: passedAssetReportsForTest(state, now).map((report) => ({ ...report, status })), reason: status === 'failed' ? 'revise assets' : 'human review required' }, now, { storageKey })
  return { state, storageKey, candidates }
}

test('agent task intake verifies real source files and rejects empty or duplicate identities', async () => {
  const one = await createTask([image('a')])
  assert.equal(one.phase, 'intake')
  await assert.rejects(() => createTask([]), /at least one source image/)
  await assert.rejects(() => createTask([image('a'), image('a')]), /Source image IDs must be unique/)
  const first = image('a')
  const second = image('b')
  await assert.rejects(() => createTask([first, { ...second, path: first.path }]), /Source image paths must be unique/)
  await assert.rejects(() => createTask([{ ...first, path: join(sourceFixtureDir, 'missing.png') }]), /ENOENT/)
  await assert.rejects(() => createTask([{ ...first, hash: sha256('wrong') }]), /Source image hash does not match/)
  await assert.rejects(() => createTask([{ ...first, width: 2 }]), /Source image dimensions do not match/)
  const verified = await verifySourceImages([image('b'), image('a')])
  const generatedId = createAgentTaskId(verified)
  assert.match(generatedId, /^agent_task_[a-f0-9]{24}$/)
  assert.notEqual(createAgentTaskId(verified), generatedId)
  assert.throws(() => createAgentTaskId([image('a')] as never), /must be verified/)
  const derivedA = await createTask([image('a')])
  const derivedAAgain = await createTask([image('a')])
  assert.notEqual(derivedA.taskId, derivedAAgain.taskId)
  assert.deepEqual(derivedA.sourceImages, derivedAAgain.sourceImages)
  await assert.rejects(() => createAgentTaskState({ taskId: 'caller-controlled', sourceImages: [image('a')], now } as never), /caller-controlled|Task ID does not match/)
  const callerSuppliedId = createAgentTaskId(await verifySourceImages([image('a')]))
  await assert.rejects(() => createAgentTaskState({ taskId: callerSuppliedId, sourceImages: [image('a')], now } as never), /caller-controlled|Task ID does not match/)
  const derivedB = await createTask([image('b')])
  assert.notEqual(derivedA.taskId, derivedB.taskId)
  const tamperedTask = JSON.parse(JSON.stringify(derivedA))
  tamperedTask.taskId = 'another-task'
  await assert.rejects(() => restoreAgentTaskState(tamperedTask, { storageKey: 'test-storage-key-with-at-least-32-chars', minimumRevision: 0 }), /requires a state signature/)
})

test('historical deterministic task IDs remain readable and signature-bound', async () => {
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const source = image('legacy-identity')
  const verified = await verifySourceImages([source])
  const legacyTaskId = legacyAgentTaskIdFromSourceIdentity(verified)
  assert.match(legacyTaskId, /^agent_task_[a-f0-9]{24}$/)
  const created = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const historical = JSON.parse(JSON.stringify(created)) as Record<string, unknown>
  historical.taskId = legacyTaskId
  delete historical.stateSignature
  historical.stateSignature = signCanonicalPayload(historical, storageKey)
  const state = await restoreAgentTaskState(historical, { storageKey, minimumRevision: 0 })
  assert.equal(state.taskId, legacyTaskId)
  assert.equal(state.sourceImages[0]?.hash, sha256(sourcePng))

  const restored = await restoreAgentTaskState(JSON.parse(JSON.stringify(state)), { storageKey, minimumRevision: 0 })
  assert.equal(restored.taskId, legacyTaskId)
  const grouped = transitionAgentTask(restored, {
    type: 'products-grouped',
    groups: [{ id: 'legacy-group', productId: 'product-1', sourceImageIds: ['legacy-identity'], primaryImageId: 'legacy-identity', status: 'grouped' }],
  }, now, { storageKey })
  assert.equal(grouped.taskId, legacyTaskId)
  assert.ok(grouped.stateSignature)

  const tamperedTask = JSON.parse(JSON.stringify(grouped))
  tamperedTask.taskId = 'agent_task_' + 'f'.repeat(24)
  await assert.rejects(
    () => restoreAgentTaskState(tamperedTask, { storageKey, minimumRevision: grouped.revision }),
    /signature is invalid/,
  )

  const malformedTask = JSON.parse(JSON.stringify(state))
  malformedTask.taskId = 'not-an-agent-task-id'
  delete malformedTask.stateSignature
  malformedTask.stateSignature = signCanonicalPayload(malformedTask, storageKey)
  await assert.rejects(
    () => restoreAgentTaskState(malformedTask, { storageKey, minimumRevision: 0 }),
    /Task ID does not match/,
  )
})

test('product grouping must partition every source image exactly once and cannot be empty', async () => {
  const state = await createTask([image('img-1'), image('img-2')])
  assert.throws(() => transitionAgentTask(state, {
    type: 'products-grouped',
    groups: [{ id: 'bad', productId: 'bad', sourceImageIds: ['img-1', 'img-1'], primaryImageId: 'img-1', status: 'grouped' }],
  }, now), /partition every source image exactly once/)
  assert.throws(() => transitionAgentTask(state, { type: 'products-grouped', groups: [] }, now), /At least one product group/)
})

test('asset verification rechecks branded files before preserving verified identity', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-asset-reverify-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const group: ProductGroup = { id: 'asset-group', productId: 'asset-product', sourceImageIds: ['source'], primaryImageId: 'source', status: 'grouped' }
  const raw = await assetsFor([group], dir)
  const verified = await verifyAgentAssetReferences(raw)
  assert.equal(await verifyAgentAssetReferences(verified), verified)
  writeFileSync(raw[0]!.path, Buffer.from('tampered-asset'))
  await assert.rejects(() => verifyAgentAssetReferences(verified), /Asset hash does not match/)
  rmSync(raw[0]!.path)
  await assert.rejects(() => verifyAgentAssetReferences(verified), /ENOENT/)
})

test('direction selection rejects unverified samples and verifies real files, hashes and dimensions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-samples-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const candidates = candidatesFor([image('a')])
  const verified = await reviewsFor(candidates, 'good', dir)
  const selected = selectDirectionFromRealSamples(candidates, verified)
  assert.equal(selected.status, 'selected')
  assert.equal(selected.decision.candidateId, candidates[0]!.id)
  assert.equal(selected.decision.selectionMethod, 'automatic-six-dimension-score')
  assert.throws(() => selectDirectionFromRealSamples(candidates, [...verified] as unknown as VerifiedDirectionSampleReviews), /must be verified/)
  const raw = [...verified]
  raw[1] = { ...raw[1]!, imagePath: raw[0]!.imagePath }
  await assert.rejects(async () => verifyDirectionSampleReviews(raw, { sourceImage: await directionSourceImage('good', dir), candidates }), /three distinct real image paths/)
  raw[1] = { ...verified[1]!, imageHash: sha256('wrong') }
  await assert.rejects(async () => verifyDirectionSampleReviews(raw, { sourceImage: await directionSourceImage('good', dir), candidates }), /hash does not match/)
  raw[1] = { ...verified[1]!, width: 33 }
  await assert.rejects(async () => verifyDirectionSampleReviews(raw, { sourceImage: await directionSourceImage('good', dir), candidates }), /dimensions do not match/)
})

test('public direction gates reject missing or forged scorer metadata', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-scorer-gates-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state: grouped, images } = await groupedState(1)
  const state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now))
  const candidates = candidatesFor([images[0]!])
  const reviews = await reviewsFor(candidates, 'scorer-gates', dir)
  const missingScorer = reviews.map((review, index) => {
    if (index !== 1) return review
    const { scorer: _scorer, ...rest } = review
    return rest
  }) as unknown as DirectionSampleReview[]
  await assert.rejects(async () => verifyDirectionSampleReviews(missingScorer, { sourceImage: await directionSourceImage('scorer-gates', dir), candidates }), /scorer|Required/)
  const forgedScorer = reviews.map((review, index) => index === 1 ? { ...review, scorer: { ...review.scorer, name: 'forged' } } : review) as unknown as DirectionSampleReview[]
  await assert.rejects(async () => verifyDirectionSampleReviews(forgedScorer, { sourceImage: await directionSourceImage('scorer-gates', dir), candidates }), /scorer/)
  const event = await directionSamplesReviewed(state, 'product-1', candidates, reviews)
  assert.throws(() => transitionAgentTask(state, { ...event, reviews: missingScorer } as unknown as AgentTaskEvent, now), /scorer|Required/)
  const reviewed = transitionAgentTask(state, event, now)
  const tampered = JSON.parse(JSON.stringify(reviewed)) as AgentTaskState
  Reflect.deleteProperty(tampered.directionReviews['product-1']![0]!, 'scorer')
  const { stateSignature: _missingScorerSignature, ...missingScorerPayload } = tampered
  tampered.stateSignature = signCanonicalPayload(missingScorerPayload, 'test-storage-key-with-at-least-32-chars')
  await assert.rejects(() => restoreAgentTaskState(tampered, { storageKey: 'test-storage-key-with-at-least-32-chars', minimumRevision: reviewed.revision }), /scorer|Required/)
})

test('public direction gates reject every forged scorer field across verification, transition and restore', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-scorer-matrix-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state: grouped, images } = await groupedState(1)
  const state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now))
  const candidates = candidatesFor([images[0]!])
  const reviews = await reviewsFor(candidates, 'scorer-matrix', dir)
  const event = await directionSamplesReviewed(state, 'product-1', candidates, reviews)
  const reviewed = transitionAgentTask(state, event, now)
  const sourceImage = await directionSourceImage('scorer-matrix', dir)
  const mutations: Array<{ name: string; mutate: (review: DirectionSampleReview) => DirectionSampleReview }> = [
    { name: 'version', mutate: (review) => ({ ...review, scorer: { ...review.scorer, version: 1 } }) as unknown as DirectionSampleReview },
    { name: 'issues', mutate: (review) => ({ ...review, issues: ['forged'] }) },
    { name: 'scores', mutate: (review) => ({ ...review, scores: { ...review.scores, productFidelity: 0 } }) },
    { name: 'metrics', mutate: (review) => ({ ...review, scorer: { ...review.scorer, metrics: { ...review.scorer.metrics, contrast: review.scorer.metrics.contrast + 1 } } }) },
    { name: 'metricsHash', mutate: (review) => ({ ...review, scorer: { ...review.scorer, metricsHash: '0'.repeat(64) } }) },
    { name: 'rawMetrics', mutate: (review) => ({ ...review, scorer: { ...review.scorer, rawMetrics: { ...review.scorer.rawMetrics, contrast: review.scorer.rawMetrics.contrast + 0.000001 } } }) },
  ]
  for (const { name, mutate } of mutations) {
    const mutated = reviews.map((review, index) => index === 1 ? mutate(review) : review) as unknown as DirectionSampleReview[]
    await assert.rejects(() => verifyDirectionSampleReviews(mutated, { sourceImage, candidates }), /./, name + ' verifier gate')
    assert.throws(() => transitionAgentTask(state, { ...event, reviews: mutated } as unknown as AgentTaskEvent, now), /./, name + ' transition gate')
    const tampered = JSON.parse(JSON.stringify(reviewed)) as AgentTaskState
    tampered.directionReviews['product-1']![1] = mutate(tampered.directionReviews['product-1']![1]!)
    const { stateSignature: _forgedScorerSignature, ...forgedScorerPayload } = tampered
    tampered.stateSignature = signCanonicalPayload(forgedScorerPayload, 'test-storage-key-with-at-least-32-chars')
    await assert.rejects(() => restoreAgentTaskState(tampered, { storageKey: 'test-storage-key-with-at-least-32-chars', minimumRevision: reviewed.revision }), /./, name + ' restore gate')
  }
})

test('direction auto-selection enforces fidelity and all-dimension thresholds', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-thresholds-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const candidates = candidatesFor([image('a')])
  const verified = await reviewsFor(candidates, 'threshold', dir, ['#202124', '#ffffff', '#202124'])
  const selected = selectDirectionFromRealSamples(candidates, verified)
  assert.equal(selected.status, 'selected')
  assert.equal(selected.decision.candidateId, candidates[0]!.id)
  const blockedReviews = await reviewsFor(candidates, 'threshold-blocked', dir, '#ffffff')
  const blocked = selectDirectionFromRealSamples(candidates, blockedReviews)
  assert.equal(blocked.status, 'blocked')
})

test('direction failure guidance names the failed dimension without lowering hard gates', () => {
  assert.equal(AGENT_DIRECTION_MIN_FIDELITY, 80)
  assert.equal(AGENT_DIRECTION_MIN_SCORE, 70)
  const userCase = {
    productFidelity: 88.7,
    brandFit: 84,
    platformReadability: 82,
    composition: 68.3,
    differentiation: 76,
    realism: 74,
  }
  assert.deepEqual(getDirectionSampleDimensionFailures(userCase), [
    { dimension: 'composition', score: 68.3, threshold: 70 },
  ])
  assert.equal(formatDirectionSampleDimensionFailures(userCase), 'composition 68.3 < 70')
  const boundary = { productFidelity: 80, brandFit: 70, platformReadability: 70, composition: 70, differentiation: 70 }
  assert.deepEqual(getDirectionSampleDimensionFailures(boundary), [])
})

test('blocked direction draws retry from a signed state and fail clearly after the round limit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-direction-recovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const { state: grouped, images } = await groupedState(1, storageKey)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now, { storageKey }), storageKey)
  const candidates = candidatesFor([images[0]!])
  const blockedEvent = async (current: AgentTaskState, round: number) => {
    const reviews = await reviewsFor(candidates, 'blocked-recovery-' + round, dir, '#ffffff')
    return await directionSamplesReviewed(current, 'product-1', candidates, reviews)
  }

  state = transitionAgentTask(state, await blockedEvent(state, 1), now, { storageKey })
  assert.equal(state.phase, 'direction-selection')
  assert.equal(state.selectedDirections['product-1']?.status, 'blocked')
  assert.equal(getNextAgentTaskAction(state), 'resample-direction-samples')
  assert.equal(getNextAgentTaskAction(state, true), 'resample-direction-samples')
  assert.equal(canStartAgentProduction(state), false)
  const firstReason = state.selectedDirections['product-1']?.reason ?? ''
  assert.match(firstReason, /Failed dimensions: .+ < (?:70|80)/)
  assert.match(firstReason, /Thresholds: productFidelity >= 80, brandFit >= 70, platformReadability >= 70, composition >= 70, differentiation >= 70/)
  assert.match(firstReason, /Sampling round 1\/3 for product product-1; 2 resampling round\(s\) remain/)
  assert.match(firstReason, /nextAction=resample-direction-samples/)

  // A signed blocked task is recoverable under the existing retry contract, without editing state.
  state = await restoreAgentTaskState(JSON.parse(JSON.stringify(state)), { storageKey, minimumRevision: state.revision })
  assert.equal(getNextAgentTaskAction(state), 'resample-direction-samples')
  state = transitionAgentTask(state, await blockedEvent(state, 2), now, { storageKey })
  assert.equal(state.phase, 'direction-selection')
  assert.equal(getNextAgentTaskAction(state), 'resample-direction-samples')
  assert.match(state.selectedDirections['product-1']?.reason ?? '', /Sampling round 2\/3 for product product-1; 1 resampling round\(s\) remain/)

  state = transitionAgentTask(state, await blockedEvent(state, 3), now, { storageKey })
  assert.equal(state.phase, 'failed')
  assert.equal(state.failure?.code, 'direction-blocked')
  assert.match(state.failure?.message ?? '', /after 3 sampling rounds for product product-1/)
  assert.match(state.failure?.message ?? '', /Failed dimensions:/)
  assert.match(state.failure?.message ?? '', /Start a new task/)
  assert.match(state.selectedDirections['product-1']?.reason ?? '', /Sampling round 3\/3 for product product-1; no resampling rounds remain/)
  assert.equal(getNextAgentTaskAction(state), 'direction-samples-exhausted')
  assert.equal(canStartAgentProduction(state), false)
  assert.throws(() => transitionAgentTask(state, { type: 'production-started' }, now, { storageKey }), /terminal agent task/)
  const fourthEvent = await blockedEvent(state, 4)
  assert.throws(() => transitionAgentTask(state, fourthEvent, now, { storageKey }), /terminal agent task/)
})

test('multi-product flow samples every group before production and creates a package manifest', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-flow-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state: grouped, images, groups } = await groupedState(2)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now))
  assert.equal(state.phase, 'direction-sampling')
  const firstCandidates = candidatesFor([images[0]!], 'product-1')
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', firstCandidates, await reviewsFor(firstCandidates, 'p1', dir)), now)
  assert.equal(state.phase, 'direction-sampling')
  const secondCandidates = candidatesFor([images[1]!], 'product-2')
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-2', secondCandidates, await reviewsFor(secondCandidates, 'p2', dir)), now)
  assert.equal(state.phase, 'direction-selection')
  state = planPassedDelivery(state)
  assert.equal(canStartAgentProduction(state), true)
  assert.equal(getNextAgentTaskAction(state), 'start-production')
  state = transitionAgentTask(state, { type: 'production-started' }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  const productionRun = await runAgentProduction(state, async () => assetsForDelivery(state, dir))
  state = transitionAgentTask(state, { type: 'production-completed', productionRun }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  state = transitionAgentTask(state, { type: 'review-completed', status: 'passed', assetReports: passedAssetReportsForTest(state, now) }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  state = evaluateReadinessForTest(state, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  const packagePath = join(dir, 'package.zip')
  await assert.rejects(() => buildAgentPackageManifest(state, packagePath, now), /ENOENT/)
  const malformedPath = join(dir, 'malformed.zip')
  await writeFile(malformedPath, Buffer.from('PK\u0003\u0004verified-package'))
  await assert.rejects(() => buildAgentPackageManifest(state, malformedPath, now), /ZIP|end record|too short/i)
  const manifest = await createAgentZipPackage(state, packagePath, now)
  const packageBytes = await readFile(packagePath)
  assert.equal(manifest.assets.length, state.assets.length)
  assert.deepEqual(manifest.productIds, ['product-1', 'product-2'])
  assert.throws(() => transitionAgentTask(state, { type: 'package-created', manifest: { ...manifest } as never, learningReceipt: testLearningReceipt() }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' }), /must be built and verified/)
  const badCrc = Buffer.from(packageBytes)
  const firstNameLength = badCrc.readUInt16LE(26)
  const firstExtraLength = badCrc.readUInt16LE(28)
  badCrc[30 + firstNameLength + firstExtraLength] = badCrc[30 + firstNameLength + firstExtraLength]! ^ 1
  const badCrcPath = join(dir, 'bad-crc.zip')
  await writeFile(badCrcPath, badCrc)
  await assert.rejects(() => buildAgentPackageManifest(state, badCrcPath, now), /CRC/)
  const firstAssetName = packageAssetEntryName(0, state.assets[0]!)
  const wrongAssetBytes = buildStoredZip(parseStoredZip(packageBytes).map((entry) => entry.name === firstAssetName ? { ...entry, data: Buffer.from('wrong asset bytes') } : entry), now)
  const wrongAssetPath = join(dir, 'wrong-asset.zip')
  await writeFile(wrongAssetPath, wrongAssetBytes)
  await assert.rejects(() => buildAgentPackageManifest(state, wrongAssetPath, now), /asset bytes/)
  await writeFile(packagePath, Buffer.from('tampered-package'))
  assert.throws(() => transitionAgentTask(state, { type: 'package-created', manifest, learningReceipt: testLearningReceipt() }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' }), /ZIP|zip|entries|hash/i)
  await writeFile(packagePath, packageBytes)
  state = transitionAgentTask(state, { type: 'package-created', manifest, learningReceipt: testLearningReceipt() }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  assert.equal(state.phase, 'completed')
  assert.equal(state.packagePath, packagePath)
  assert.throws(() => transitionAgentTask(state, { type: 'production-started' }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' }), /terminal agent task/)
})

test('review-failed production restart archives immutable attempts and supports repeated restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-restart-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let { state, storageKey } = await failedReviewState('restart', dir)
  assert.equal(state.phase, 'failed')
  assert.equal(state.failure?.code, 'review-failed')
  assert.equal(state.productionAttempt, 1)
  assert.deepEqual(state.attempts, [])

  const firstFailed = state
  state = transitionAgentTask(state, { type: 'production-restarted' }, now, { storageKey })
  assert.equal(state.phase, 'production')
  assert.equal(state.productionAttempt, 2)
  assert.equal(state.attempts.length, 1)
  const archived = state.attempts[0]!
  assert.equal(archived.productionAttempt, 1)
  assert.equal(archived.productionRun.attempt, 1)
  assert.equal(archived.archivedAt, now)
  assert.equal(archived.archivedBy, 'production-restarted')
  assert.deepEqual(archived.productionRun, firstFailed.productionRun)
  assert.deepEqual(archived.assets, firstFailed.assets)
  assert.deepEqual(archived.review, firstFailed.review)
  assert.deepEqual(archived.failure, firstFailed.failure)
  assert.deepEqual(archived.delivery, firstFailed.delivery)
  assert.equal(archived.sourceRevision, firstFailed.revision)
  assert.equal(archived.sourceStateHash, sha256(JSON.stringify(firstFailed, null, 2) + '\n'))
  assert.equal(verifyAgentProductionAttempt(archived).evidenceHash, archived.evidenceHash)
  assert.equal(state.productionRun, undefined)
  assert.deepEqual(state.assets, [])
  assert.equal(state.review.status, 'not-started')
  assert.equal(state.publishReadiness, undefined)
  assert.equal(state.failure, undefined)
  assert.deepEqual(state.delivery?.products[0]?.generatedAssetIds, [])

  const secondRun = await runAgentProduction(state, async () => assetsForDelivery(state, dir))
  assert.equal(secondRun.attempt, 2)
  state = transitionAgentTask(state, { type: 'production-completed', productionRun: secondRun }, now, { storageKey })
  state = transitionAgentTask(state, { type: 'review-completed', status: 'failed', assetReports: passedAssetReportsForTest(state, now).map((report) => ({ ...report, status: 'failed' as const })), reason: 'revise again' }, now, { storageKey })
  state = transitionAgentTask(state, { type: 'production-restarted' }, now, { storageKey })
  assert.equal(state.productionAttempt, 3)
  assert.throws(() => transitionAgentTask(state, { type: 'production-completed', productionRun: secondRun }, now, { storageKey }), /attempt does not match/)
  assert.deepEqual(state.attempts.map((attempt) => attempt.productionAttempt), [1, 2])
  assert.equal(state.attempts[1]?.review.attempt, 2)
  assert.equal(state.attempts[1]?.failure.code, 'review-failed')
})

test('review-failed restart rejects tampered archived evidence and asset bytes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-restart-tamper-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state: failed, storageKey } = await failedReviewState('restart-tamper', dir)
  const restarted = transitionAgentTask(failed, { type: 'production-restarted' }, now, { storageKey })
  const archived = restarted.attempts[0]!
  const mutations: Array<(attempt: AgentProductionAttempt) => void> = [
    (attempt) => { attempt.productionRun.taskId = 'forged-task' },
    (attempt) => { attempt.productionRun.attempt = 99 },
    (attempt) => { attempt.assets[0]!.hash = 'f'.repeat(64) },
    (attempt) => { attempt.review.reason = 'tampered review' },
    (attempt) => { attempt.failure.message = 'tampered failure' },
    (attempt) => { attempt.delivery = undefined },
    (attempt) => { attempt.evidenceHash = '0'.repeat(64) },
  ]
  for (const mutate of mutations) {
    const tampered = structuredClone(archived)
    mutate(tampered)
    assert.throws(() => verifyAgentProductionAttempt(tampered))
  }
  const missingArchive = { ...restarted, attempts: [] } as unknown as AgentTaskState
  assert.equal(agentTaskStateSchema.safeParse(missingArchive).success, false)
  await restoreAgentTaskState(restarted, { storageKey, minimumRevision: restarted.revision })
  await writeFile(failed.assets[0]!.path, Buffer.from('tampered asset bytes'))
  await assert.rejects(() => restoreAgentTaskState(restarted, { storageKey, minimumRevision: restarted.revision }), /Asset hash does not match file/)
  assert.throws(() => transitionAgentTask(failed, { type: 'production-restarted' }, now, { storageKey }), /Asset hash does not match file/)
})

test('needs-human and generic failed states remain terminal', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-restart-terminal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state: needsHuman, storageKey } = await failedReviewState('restart-needs-human', dir, 'needs-human')
  assert.equal(needsHuman.failure?.code, 'review-needs-human')
  assert.throws(() => transitionAgentTask(needsHuman, { type: 'production-restarted' }, now, { storageKey }), /Only failed review attempts may restart production/)
  const { state: reviewFailed } = await failedReviewState('restart-generic', dir)
  const production = transitionAgentTask(reviewFailed, { type: 'production-restarted' }, now, { storageKey })
  const genericFailed = transitionAgentTask(production, { type: 'failed', code: 'test-terminal', message: 'do not restart' }, now, { storageKey })
  assert.throws(() => transitionAgentTask(genericFailed, { type: 'production-restarted' }, now, { storageKey }), /Only failed review attempts may restart production/)
})

test('restarted readiness and package manifest bind the current production attempt', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-restart-package-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let { state, storageKey } = await failedReviewState('restart-package', dir)
  state = transitionAgentTask(state, { type: 'production-restarted' }, now, { storageKey })
  const secondRun = await runAgentProduction(state, async () => assetsForDelivery(state, dir))
  state = transitionAgentTask(state, { type: 'production-completed', productionRun: secondRun }, now, { storageKey })
  state = transitionAgentTask(state, { type: 'review-completed', status: 'passed', assetReports: passedAssetReportsForTest(state, now) }, now, { storageKey })
  state = evaluateReadinessForTest(state, now, { storageKey })
  assert.equal(state.publishReadiness?.productionAttempt, 2)
  assert.deepEqual(Object.keys(state.publishReadiness?.assetHashes ?? {}).sort(), state.assets.map((asset) => asset.assetId).sort())
  const packagePath = join(dir, 'package.zip')
  const manifest = await createAgentZipPackage(state, packagePath, now)
  assert.equal(manifest.productionAttempt, 2)
})

test('blocking questions are aggregated once and required answers gate resumption', async () => {
  const { state: grouped, groups } = await groupedState(1)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now))
  state = askUserOnce(state, [
    { id: 'q1', productId: 'product-1', code: 'identity', kind: 'product-identity', question: '商品数量是一只还是两只？', required: true, choices: ['一只', '两只'] },
    { id: 'q2', productId: 'product-1', code: 'material', kind: 'product-fact', question: '请确认材质', required: false },
  ], now)
  assert.equal(state.phase, 'awaiting-user')
  assert.equal(getNextAgentTaskAction(state), 'wait-for-user-answers')
  assert.throws(() => askUserOnce(state, [], now), /aggregated into one user request/)
  assert.throws(() => submitUserAnswers(state, {}, now), /required blocking question was not answered/)
  assert.throws(() => submitUserAnswers(state, { q1: '三只' }, now), /not an allowed choice/)
  assert.throws(() => submitUserAnswers(state, { q1: '两只', unknown: 'x' }, now), /unknown blocking question/)
  state = submitUserAnswers(state, { q1: '两只', q2: '合金' }, now)
  assert.equal(state.phase, 'direction-sampling')
  assert.equal(state.answers.q1, '两只')
  assert.equal(state.blockingQuestions.length, 0)
})

test('blocked direction evidence cannot start production', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-blocked-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state: grouped, images, groups } = await groupedState(1)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now))
  const candidates = candidatesFor([images[0]!], 'product-1')
  const reviews = await reviewsFor(candidates, 'blocked', dir, '#ffffff')
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', candidates, await verifyDirectionSampleReviews(reviews, { sourceImage: await directionSourceImage('blocked', dir), candidates })), now)
  assert.equal(state.phase, 'direction-selection')
  assert.equal(canStartAgentProduction(state), false)
  assert.throws(() => transitionAgentTask(state, { type: 'production-started' }, now), /requires confirmed SKUs, a selected direction/)
  assert.equal(AGENT_DIRECTION_SAMPLE_COUNT, 3)
})

test('forged parsed states and incomplete review evidence cannot bypass trusted transitions or packaging', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-forgery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const { state: grouped, images, groups } = await groupedState(1, storageKey)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now, { storageKey }), storageKey)
  const candidates = candidatesFor([images[0]!], 'product-1')
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', candidates, await reviewsFor(candidates, 'forgery', dir)), now, { storageKey })
  state = planPassedDelivery(state)
  state = transitionAgentTask(state, { type: 'production-started' }, now, { storageKey })
  const arbitraryAssets = await verifyAgentAssetReferences(await assetsFor(groups, dir))
  assert.throws(() => transitionAgentTask(state, { type: 'production-completed', productionRun: { taskId: state.taskId, productIds: ['product-1'], directions: { 'product-1': candidates[0]!.id }, assets: arbitraryAssets } as never }, now, { storageKey }), /verified agent production run/)
  const productionRun = await runAgentProduction(state, async () => assetsForDelivery(state, dir))
  state = transitionAgentTask(state, { type: 'production-completed', productionRun }, now, { storageKey })
  state = transitionAgentTask(state, { type: 'review-completed', status: 'passed', assetReports: passedAssetReportsForTest(state, now) }, now, { storageKey })
  const parsed = agentTaskStateSchema.parse(JSON.parse(JSON.stringify(state)))
  assert.throws(() => transitionAgentTask(parsed as never, { type: 'package-created', manifest: {} as never, learningReceipt: testLearningReceipt() }, now, { storageKey }), /trusted API/)
  await assert.rejects(() => buildAgentPackageManifest(parsed as never, 'C:/out/package.zip', now), /trusted API/)
  const tamperedScores = JSON.parse(JSON.stringify(state))
  tamperedScores.selectedDirections['product-1'].scores.productFidelity = 0
  assert.equal(agentTaskStateSchema.safeParse(tamperedScores).success, false)
  const incompleteReview = JSON.parse(JSON.stringify(state))
  incompleteReview.review.assetIds = []
  assert.equal(agentTaskStateSchema.safeParse(incompleteReview).success, false)
  const brokenAsset = JSON.parse(JSON.stringify(state))
  brokenAsset.assets[0].hash = sha256('broken-asset')
  await assert.rejects(() => restoreAgentTaskState(brokenAsset, { storageKey, minimumRevision: state.revision }), /Production run evidence assets must match/)
  const forged = {
    ...JSON.parse(JSON.stringify(state)),
    directionReviews: {},
    selectedDirections: { 'product-1': { status: 'selected', candidateId: candidates[0]!.id, reason: 'forged', ranking: [] } },
    transitions: [],
  }
  assert.equal(agentTaskStateSchema.safeParse(forged).success, false)
})

test('direction override cannot introduce an unreviewed candidate', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-override-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state: grouped, images, groups } = await groupedState(1)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now))
  const candidates = candidatesFor([images[0]!], 'product-1')
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', candidates, await reviewsFor(candidates, 'override', dir)), now)
  assert.throws(() => transitionAgentTask(state, { type: 'direction-overridden', productId: 'product-1', candidateId: 'never-reviewed', reason: 'forged' }, now), /already reviewed candidate/)
  state = transitionAgentTask(state, { type: 'direction-overridden', productId: 'product-1', candidateId: candidates[1]!.id, reason: '用户明确选择第二方向' }, now)
  assert.equal(state.selectedDirections['product-1']?.candidateId, candidates[1]!.id)
})

test('duplicate product review keeps phase and transition log consistent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-duplicate-review-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state: grouped, images, groups } = await groupedState(2)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now))
  const candidates = candidatesFor([images[0]!], 'product-1')
  const reviews = await reviewsFor(candidates, 'duplicate', dir)
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', candidates, reviews), now)
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', candidates, reviews), now)
  assert.equal(state.phase, 'direction-sampling')
  assert.equal(state.transitions.at(-1)?.to, 'direction-sampling')
})

test('trusted task states and verified evidence are deeply immutable', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-immutable-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state } = await groupedState(1)
  assert.ok(Object.isFrozen(state))
  assert.ok(Object.isFrozen(state.sourceImages))
  assert.equal(Reflect.set(state, 'phase', 'production'), false)
  const candidates = candidatesFor([image('a')])
  const verified = await reviewsFor(candidates, 'immutable', dir)
  assert.ok(Object.isFrozen(verified))
  assert.ok(Object.isFrozen(verified[0]))
  assert.ok(Object.isFrozen(verified[0]!.scores))
  assert.ok(Object.isFrozen(verified[0]!.issues))
  assert.equal(Reflect.set(verified[0]!.scores, 'productFidelity', 99), false)
})

test('multi-product partial override stays in sampling and can complete the full flow', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-partial-override-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state: grouped, images, groups } = await groupedState(2)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now))
  const firstCandidates = candidatesFor([images[0]!], 'product-1')
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', firstCandidates, await reviewsFor(firstCandidates, 'partial-p1', dir)), now)
  state = transitionAgentTask(state, { type: 'direction-overridden', productId: 'product-1', candidateId: firstCandidates[1]!.id, reason: '用户明确选择第二方向' }, now)
  assert.equal(state.phase, 'direction-sampling')
  assert.equal(state.transitions.at(-1)?.to, 'direction-sampling')
  const secondCandidates = candidatesFor([images[1]!], 'product-2')
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-2', secondCandidates, await reviewsFor(secondCandidates, 'partial-p2', dir)), now)
  assert.equal(state.phase, 'direction-selection')
  state = planPassedDelivery(state)
  state = transitionAgentTask(state, { type: 'production-started' }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  assert.throws(() => transitionAgentTask(state, { type: 'production-completed', productionRun: { assets: [] } as never }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' }), /verified agent production run/)
  const productionRun = await runAgentProduction(state, async () => assetsForDelivery(state, dir))
  state = transitionAgentTask(state, { type: 'production-completed', productionRun }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  state = transitionAgentTask(state, { type: 'review-completed', status: 'passed', assetReports: passedAssetReportsForTest(state, now) }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  state = evaluateReadinessForTest(state, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  const packagePath = join(dir, 'package.zip')
  const manifest = await createAgentZipPackage(state, packagePath, now)
  assert.deepEqual(manifest.productIds, ['product-1', 'product-2'])
  state = transitionAgentTask(state, { type: 'package-created', manifest, learningReceipt: testLearningReceipt() }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  assert.equal(state.phase, 'completed')
})

test('direction candidate and review ID sets must match exactly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-id-set-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state: grouped, images, groups } = await groupedState(1)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now))
  const candidates = candidatesFor([images[0]!], 'product-1')
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', candidates, await reviewsFor(candidates, 'id-set', dir)), now)
  const forged = JSON.parse(JSON.stringify(state))
  forged.directionReviews['product-1'][1].candidateId = 'never-declared'
  assert.equal(agentTaskStateSchema.safeParse(forged).success, false)
})

test('restore revalidates serialized states and real sample files before trusting them', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-restore-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const { state: grouped, images, groups } = await groupedState(1, storageKey)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now, { storageKey }), storageKey)
  const candidates = candidatesFor([images[0]!], 'product-1')
  const reviews = await reviewsFor(candidates, 'restore', dir)
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', candidates, reviews), now, { storageKey })
  state = planPassedDelivery(state)
  const restored = await restoreAgentTaskState(JSON.parse(JSON.stringify(state)), { storageKey, minimumRevision: state.revision })
  assert.equal(getNextAgentTaskAction(restored), 'start-production')
  assert.equal(selectDirectionFromRealSamples(candidates, restored.directionReviews['product-1'] as unknown as VerifiedDirectionSampleReviews).decision.candidateId, restored.selectedDirections['product-1']!.candidateId)
  const unsigned = JSON.parse(JSON.stringify(state))
  delete unsigned.stateSignature
  await assert.rejects(() => restoreAgentTaskState(unsigned, { storageKey, minimumRevision: state.revision }), /requires a state signature/)
  const broken = JSON.parse(JSON.stringify(state))
  broken.directionReviews['product-1'][0].imageHash = sha256('broken')
  await assert.rejects(() => restoreAgentTaskState(broken, { storageKey, minimumRevision: state.revision }), /signature is invalid|Direction sample evidence must match/)
  await writeFile(reviews[0]!.imagePath, Buffer.from('tampered-sample'))
  await assert.rejects(() => restoreAgentTaskState(JSON.parse(JSON.stringify(state)), { storageKey, minimumRevision: state.revision }), /hash does not match/)
  const nonTop = JSON.parse(JSON.stringify(state))
  const lowerPassing = nonTop.directionReviews['product-1'].find((review: { candidateId: string }) => review.candidateId === candidates[1]!.id)
  nonTop.selectedDirections['product-1'] = {
    ...nonTop.selectedDirections['product-1'],
    candidateId: lowerPassing.candidateId,
    totalScore: Object.values(lowerPassing.scores).reduce((sum: number, value) => sum + Number(value), 0),
    scores: lowerPassing.scores,
  }
  assert.equal(agentTaskStateSchema.safeParse(nonTop).success, false)
  await assert.rejects(() => restoreAgentTaskState(nonTop, { storageKey, minimumRevision: state.revision }), /highest-scoring passing sample/)
})

test('restore requires signed production evidence and rejects revision rollback', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-restore-production-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const { state: grouped, images, groups } = await groupedState(1, storageKey)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now, { storageKey }), storageKey)
  const candidates = candidatesFor([images[0]!], 'product-1')
  const reviews = await reviewsFor(candidates, 'restore-production', dir)
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', candidates, reviews), now, { storageKey })
  state = planPassedDelivery(state)
  state = transitionAgentTask(state, { type: 'production-started' }, now, { storageKey })
  const productionRun = await runAgentProduction(state, async () => assetsForDelivery(state, dir))
  state = transitionAgentTask(state, { type: 'production-completed', productionRun }, now, { storageKey })
  assert.ok(state.productionRun)

  const serialized = JSON.parse(JSON.stringify(state))
  const unsigned = JSON.parse(JSON.stringify(serialized))
  delete unsigned.stateSignature
  await assert.rejects(() => restoreAgentTaskState(unsigned, { storageKey, minimumRevision: state.revision }), /requires a state signature/)
  const restored = await restoreAgentTaskState(serialized, { storageKey, minimumRevision: state.revision })
  assert.equal(restored.phase, 'review')
  assert.equal(await verifyAgentAssetReferences(restored.assets), restored.assets)
  assert.throws(() => transitionAgentTask(restored, { type: 'review-completed', status: 'passed' }, now, { storageKey: 'wrong-storage-key-with-at-least-32-chars' }), /signature is invalid/)
  let reviewed = transitionAgentTask(restored, { type: 'review-completed', status: 'passed', assetReports: passedAssetReportsForTest(restored, now) }, now, { storageKey })
  await assert.rejects(() => restoreAgentTaskState(serialized, { storageKey, minimumRevision: reviewed.revision }), /older than the persisted high-water mark/)
  reviewed = evaluateReadinessForTest(reviewed, now, { storageKey })
  const packagePath = join(dir, 'package.zip')
  const manifest = await createAgentZipPackage(reviewed, packagePath, now)
  reviewed = transitionAgentTask(reviewed, { type: 'package-created', manifest, learningReceipt: testLearningReceipt(storageKey) }, now, { storageKey })
  assert.equal(reviewed.phase, 'completed')

  const missingEvidence = JSON.parse(JSON.stringify(state))
  delete missingEvidence.productionRun
  assert.equal(agentTaskStateSchema.safeParse(missingEvidence).success, false)

  const wrongTask = JSON.parse(JSON.stringify(state))
  wrongTask.productionRun.taskId = 'another-task'
  assert.equal(agentTaskStateSchema.safeParse(wrongTask).success, false)

  const wrongDirection = JSON.parse(JSON.stringify(state))
  wrongDirection.productionRun.directions['product-1'] = 'another-direction'
  assert.equal(agentTaskStateSchema.safeParse(wrongDirection).success, false)

  const wrongAssets = JSON.parse(JSON.stringify(state))
  wrongAssets.productionRun.assets[0].hash = sha256('tampered-production-evidence')
  assert.equal(agentTaskStateSchema.safeParse(wrongAssets).success, false)
})

test('signed full task state supports cold restore and rejects review, transition or rollback tampering', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-signed-restore-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const { state: grouped, images, groups } = await groupedState(1, storageKey)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now, { storageKey }), storageKey)
  const candidates = candidatesFor([images[0]!], 'product-1')
  const reviews = await reviewsFor(candidates, 'signed-restore', dir)
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', candidates, reviews), now, { storageKey })
  state = planPassedDelivery(state)
  state = transitionAgentTask(state, { type: 'production-started' }, now, { storageKey })
  const productionRun = await runAgentProduction(state, async () => assetsForDelivery(state, dir))
  state = transitionAgentTask(state, { type: 'production-completed', productionRun }, now, { storageKey })
  assert.match(state.stateSignature!, /^[a-f0-9]{64}$/)
  assert.throws(() => transitionAgentTask(state, { type: 'review-completed', status: 'passed' }, now), /requires a storage key/)

  const serialized = JSON.parse(JSON.stringify(state))
  const unsigned = JSON.parse(JSON.stringify(serialized))
  delete unsigned.stateSignature
  await assert.rejects(() => restoreAgentTaskState(unsigned, { storageKey, minimumRevision: state.revision }), /requires a state signature/)
  await assert.rejects(() => restoreAgentTaskState(serialized, { storageKey: 'wrong-storage-key-with-at-least-32-chars', minimumRevision: state.revision }), /signature is invalid/)
  const tamperedSignature = JSON.parse(JSON.stringify(serialized))
  tamperedSignature.stateSignature = '0'.repeat(64)
  await assert.rejects(() => restoreAgentTaskState(tamperedSignature, { storageKey, minimumRevision: state.revision }), /signature is invalid/)

  const tamperedReview = JSON.parse(JSON.stringify(serialized))
  tamperedReview.phase = 'packaging'
  tamperedReview.review.status = 'passed'
  tamperedReview.revision += 1
  tamperedReview.transitions.push({ from: 'review', to: 'packaging', event: 'review-completed', at: now })
  await assert.rejects(() => restoreAgentTaskState(tamperedReview, { storageKey, minimumRevision: state.revision }), /signature is invalid/)

  const restored = await restoreAgentTaskState(serialized, { storageKey, minimumRevision: state.revision })
  assert.equal(restored.phase, 'review')
  assert.throws(() => transitionAgentTask(restored, { type: 'review-completed', status: 'passed' }, now, { storageKey: 'wrong-storage-key-with-at-least-32-chars' }), /signature is invalid/)
  let reviewed = transitionAgentTask(restored, { type: 'review-completed', status: 'passed', assetReports: passedAssetReportsForTest(restored, now) }, now, { storageKey })
  await assert.rejects(() => restoreAgentTaskState(serialized, { storageKey, minimumRevision: reviewed.revision }), /older than the persisted high-water mark/)
  reviewed = evaluateReadinessForTest(reviewed, now, { storageKey })
  const packagePath = join(dir, 'package.zip')
  const manifest = await createAgentZipPackage(reviewed, packagePath, now)
  reviewed = transitionAgentTask(reviewed, { type: 'package-created', manifest, learningReceipt: testLearningReceipt(storageKey) }, now, { storageKey })
  assert.equal(reviewed.phase, 'completed')
  const completedSerialized = JSON.parse(JSON.stringify(reviewed))
  assert.equal((await restoreAgentTaskState(completedSerialized, { storageKey, minimumRevision: reviewed.revision })).phase, 'completed')
  rmSync(packagePath)
  await assert.rejects(() => restoreAgentTaskState(completedSerialized, { storageKey, minimumRevision: reviewed.revision }), /Package path does not exist/)
  writeFileSync(packagePath, Buffer.from('tampered-package'))
  await assert.rejects(() => restoreAgentTaskState(completedSerialized, { storageKey, minimumRevision: reviewed.revision }), /ZIP|zip/i)
})

test('file state store rejects rollback and tampering across cold loads', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('store-a')], now, storageKey)
  await store.save(initial)
  assert.equal((await store.load(initial.taskId)).revision, 0)
  assert.equal(await store.latestRevision(initial.taskId), 0)
  const groups: ProductGroup[] = [{ id: 'store-group', productId: 'store-product', sourceImageIds: ['store-a'], primaryImageId: 'store-a', status: 'grouped' }]
  const newer = transitionAgentTask(initial, { type: 'products-grouped', groups }, now, { storageKey })
  await store.save(newer)
  assert.equal((await store.load(initial.taskId)).revision, 1)
  assert.equal(await store.latestRevision(initial.taskId), 1)
  await assert.rejects(() => store.save(initial), /older than the trusted high-water mark/)
  const wrongKeyStore = new FileAgentTaskStateStore({ directory: dir, storageKey: 'wrong-storage-key-with-at-least-32-chars', anchor })
  await assert.rejects(() => wrongKeyStore.load(initial.taskId), /signature is invalid/)
  const rolledBackSerialized = JSON.stringify(initial, null, 2) + '\n'
  writeFileSync(join(dir, initial.taskId + '.json'), rolledBackSerialized)
  writeFileSync(join(dir, initial.taskId + '.head.json'), JSON.stringify({
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: initial.taskId,
    revision: 0,
    stateHash: sha256(rolledBackSerialized),
  }, null, 2) + '\n')
  await assert.rejects(() => store.load(initial.taskId), /does not match its trusted high-water anchor/)
})

test('file state store serializes multiple instances and prevents silent rollback', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-concurrency-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  let releasePause!: () => void
  let markEntered!: () => void
  const pauseGate = new Promise<void>((resolve) => { releasePause = resolve })
  const entered = new Promise<void>((resolve) => { markEntered = resolve })
  class PausingAnchor extends MemoryAgentTaskStateAnchor {
    private paused = false
    override async advance(taskId: string, record: Parameters<MemoryAgentTaskStateAnchor['advance']>[1]): Promise<void> {
      if (!this.paused && record.revision === 1) {
        this.paused = true
        markEntered()
        await pauseGate
      }
      await super.advance(taskId, record)
    }
  }
  const anchor = new PausingAnchor()
  const storeA = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const storeB = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('concurrent-store')], now, storageKey)
  await storeA.save(initial)
  const groups: ProductGroup[] = [{ id: 'concurrent-group', productId: 'product-1', sourceImageIds: ['concurrent-store'], primaryImageId: 'concurrent-store', status: 'grouped' }]
  const revision1 = transitionAgentTask(initial, { type: 'products-grouped', groups }, now, { storageKey })
  const revision2 = transitionAgentTask(revision1, analysisCompleted(revision1), now, { storageKey })
  const saveB = storeB.save(revision1)
  await entered
  let storeAFinished = false
  const saveA = storeA.save(revision2).then(() => { storeAFinished = true })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(storeAFinished, false)
  releasePause()
  await Promise.all([saveB, saveA])
  assert.equal((await storeA.load(initial.taskId)).revision, 2)
  assert.equal((await storeB.load(initial.taskId)).revision, 2)
  assert.equal(await storeA.latestRevision(initial.taskId), 2)
})

test('memory agent task state anchor returns immutable copies', async () => {
  const anchor = new MemoryAgentTaskStateAnchor()
  const taskId = 'agent_task_' + 'a'.repeat(24)
  await anchor.advance(taskId, {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId,
    revision: 0,
    stateHash: sha256('immutable-anchor'),
  })
  const first = await anchor.get(taskId)
  assert.ok(first)
  assert.ok(Object.isFrozen(first))
  assert.throws(() => { first.revision = 99 }, TypeError)
  assert.equal((await anchor.get(taskId))?.revision, 0)
})

test('file state store recovers an intent after anchor advance fails', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-intent-anchor-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  class FailOnceAnchor extends MemoryAgentTaskStateAnchor {
    private failed = false
    override async advance(taskId: string, record: Parameters<MemoryAgentTaskStateAnchor['advance']>[1]): Promise<void> {
      if (record.revision === 1 && !this.failed) {
        this.failed = true
        throw new Error('anchor unavailable')
      }
      await super.advance(taskId, record)
    }
  }
  const anchor = new FailOnceAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('intent-anchor')], now, storageKey)
  await store.save(initial)
  const groups: ProductGroup[] = [{ id: 'intent-group', productId: 'product-1', sourceImageIds: ['intent-anchor'], primaryImageId: 'intent-anchor', status: 'grouped' }]
  const newer = transitionAgentTask(initial, { type: 'products-grouped', groups }, now, { storageKey })
  await assert.rejects(() => store.save(newer), /anchor unavailable/)
  const intent = join(dir, initial.taskId + '.intent.json')
  assert.equal(existsSync(intent), true)
  assert.equal((await store.load(initial.taskId)).revision, 1)
  assert.equal(existsSync(intent), false)
  assert.equal(await store.latestRevision(initial.taskId), 1)
})

test('file state store recovers an intent after state file persistence fails', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-intent-file-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('intent-state')], now, storageKey)
  await store.save(initial)
  const groups: ProductGroup[] = [{ id: 'intent-group', productId: 'product-1', sourceImageIds: ['intent-state'], primaryImageId: 'intent-state', status: 'grouped' }]
  const newer = transitionAgentTask(initial, { type: 'products-grouped', groups }, now, { storageKey })
  const stateFile = join(dir, initial.taskId + '.json')
  rmSync(stateFile)
  mkdirSync(stateFile)
  await assert.rejects(() => store.save(newer))
  rmSync(stateFile, { recursive: true, force: true })
  assert.equal((await store.load(initial.taskId)).revision, 1)
})

test('file state store recovers an intent after head persistence fails', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-intent-head-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('intent-head')], now, storageKey)
  await store.save(initial)
  const groups: ProductGroup[] = [{ id: 'intent-group', productId: 'product-1', sourceImageIds: ['intent-head'], primaryImageId: 'intent-head', status: 'grouped' }]
  const newer = transitionAgentTask(initial, { type: 'products-grouped', groups }, now, { storageKey })
  const headFile = join(dir, initial.taskId + '.head.json')
  rmSync(headFile)
  mkdirSync(headFile)
  await assert.rejects(() => store.save(newer))
  rmSync(headFile, { recursive: true, force: true })
  assert.equal((await store.load(initial.taskId)).revision, 1)
})

test('file state store fails closed on a stale live-PID SQLite lease and reclaims a dead-PID lease', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-live-lease-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor, lockTimeoutMs: 3_000, lockStaleMs: 1_000 })
  const initial = await createTask([image('live-lease')], now, storageKey)
  await store.save(initial)
  const database = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  database.prepare('UPDATE task_state_locks SET token = ?, pid = ?, heartbeat_at = 0, active = 1, fence = fence + 1 WHERE task_id = ?')
    .run('stale-live-owner', process.pid, initial.taskId)
  const staleLease = database.prepare('SELECT fence FROM task_state_locks WHERE task_id = ?').get(initial.taskId) as { fence: number }
  database.close()
  const groups: ProductGroup[] = [{ id: 'live-group', productId: 'product-1', sourceImageIds: ['live-lease'], primaryImageId: 'live-lease', status: 'grouped' }]
  const newer = transitionAgentTask(initial, { type: 'products-grouped', groups }, now, { storageKey })
  await assert.rejects(() => store.save(newer), /live process .*expired heartbeat.*refusing to reclaim/i)
  assert.equal((await anchor.get(initial.taskId))?.revision, 0)
  const preserved = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  try {
    const row = preserved.prepare('SELECT token, pid, heartbeat_at, fence, active FROM task_state_locks WHERE task_id = ?').get(initial.taskId) as { token: string; pid: number; heartbeat_at: number; fence: number; active: number }
    assert.equal(row.token, 'stale-live-owner')
    assert.equal(row.pid, process.pid)
    assert.equal(row.heartbeat_at, 0)
    assert.equal(row.fence, staleLease.fence)
    assert.equal(row.active, 1)
    // Simulate the owner dying so a replacement may recover the lease.
    preserved.prepare('UPDATE task_state_locks SET pid = ? WHERE task_id = ?').run(999_999_999, initial.taskId)
  } finally {
    preserved.close()
  }
  await store.save(newer)
  const recovered = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  try {
    const row = recovered.prepare('SELECT token, fence, active FROM task_state_locks WHERE task_id = ?').get(initial.taskId) as { token: string; fence: number; active: number }
    assert.notEqual(row.token, 'stale-live-owner')
    assert.equal(row.fence, staleLease.fence + 1)
    assert.equal(row.active, 0)
  } finally {
    recovered.close()
  }
  assert.equal((await store.load(initial.taskId)).revision, 1)
})

test('file state store serializes concurrent takeover of a dead SQLite lease', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-dead-lease-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const storeA = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor, lockTimeoutMs: 3_000, lockStaleMs: 60_000 })
  const storeB = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor, lockTimeoutMs: 3_000, lockStaleMs: 60_000 })
  const initial = await createTask([image('dead-lease')], now, storageKey)
  await storeA.save(initial)
  const database = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  database.prepare('UPDATE task_state_locks SET token = ?, pid = ?, heartbeat_at = 0, active = 1, fence = fence + 1 WHERE task_id = ?')
    .run('dead-owner', 999_999_999, initial.taskId)
  database.close()
  const groups: ProductGroup[] = [{ id: 'dead-group', productId: 'product-1', sourceImageIds: ['dead-lease'], primaryImageId: 'dead-lease', status: 'grouped' }]
  const newer = transitionAgentTask(initial, { type: 'products-grouped', groups }, now, { storageKey })
  const results = await Promise.allSettled([storeA.save(newer), storeB.save(newer)])
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'fulfilled'], JSON.stringify(results.map((result) => result.status === 'rejected' ? String(result.reason) : 'fulfilled')))
  assert.equal((await storeA.load(initial.taskId)).revision, 1)
})

test('file state store fails closed when ownership is corrupted after writing the intent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-corrupt-lease-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const initial = await createTask([image('corrupt-lease')], now, storageKey)
  class CorruptLeaseStore extends FileAgentTaskStateStore {
    protected override onCommitFileWritten(path: string): void {
      if (path.endsWith('.intent.json')) this.invalidateActiveLease()
    }
  }
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new CorruptLeaseStore({ directory: dir, storageKey, anchor })
  await assert.rejects(() => store.save(initial), /ownership was lost/)
  assert.equal(await anchor.get(initial.taskId), undefined)
  assert.equal(existsSync(join(dir, initial.taskId + '.json')), false)
  assert.equal(existsSync(join(dir, initial.taskId + '.head.json')), false)
  assert.equal(existsSync(join(dir, initial.taskId + '.intent.json')), true)
})

test('file state store fails closed when lock heartbeats can no longer be persisted', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-heartbeat-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const initial = await createTask([image('heartbeat-failure')], now, storageKey)
  class FailHeartbeatStore extends FileAgentTaskStateStore {
    protected override async beforeCommitRecord(): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    protected override onHeartbeat(): void {
      throw new Error('injected heartbeat persistence failure')
    }
  }
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FailHeartbeatStore({ directory: dir, storageKey, anchor, lockHeartbeatMs: 10, lockStaleMs: 60_000 })
  await assert.rejects(() => store.save(initial), /ownership was lost/)
  assert.equal(await anchor.get(initial.taskId), undefined)
  assert.equal(existsSync(join(dir, initial.taskId + '.json')), false)
  assert.equal(existsSync(join(dir, initial.taskId + '.head.json')), false)
  assert.equal(existsSync(join(dir, initial.taskId + '.intent.json')), false)
})

test('file state store cannot delete a replacement intent after losing ownership', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-replacement-intent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const initial = await createTask([image('replacement-intent')], now, storageKey)
  const memory = new MemoryAgentTaskStateAnchor()
  let replacementIntent = ''
  const anchor: AgentTaskStateAnchor = {
    get: (taskId) => memory.get(taskId),
    advance: async (taskId, record) => {
      await memory.advance(taskId, record)
      const database = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
      try {
        database.prepare("UPDATE task_state_locks SET token = 'replacement-owner', heartbeat_at = 0, fence = fence + 1 WHERE task_id = ?")
          .run(taskId)
      } finally {
        database.close()
      }
      const path = join(dir, taskId + '.intent.json')
      replacementIntent = readFileSync(path, 'utf8') + '\n'
      writeFileSync(path, replacementIntent)
    },
  }
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  await assert.rejects(() => store.save(initial), /ownership was lost/)
  assert.equal((await memory.get(initial.taskId))?.revision, 0)
  assert.equal(readFileSync(join(dir, initial.taskId + '.intent.json'), 'utf8'), replacementIntent)

  const recoveryStore = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor: memory, lockTimeoutMs: 3_000, lockStaleMs: 10 })
  await assert.rejects(() => recoveryStore.load(initial.taskId), /live process .*expired heartbeat.*refusing to reclaim/i)
  assert.equal((await memory.get(initial.taskId))?.revision, 0)
  assert.equal(readFileSync(join(dir, initial.taskId + '.intent.json'), 'utf8'), replacementIntent)
  const lockDatabase = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  let replacementFence: number
  try {
    const row = lockDatabase.prepare('SELECT token, pid, fence, active FROM task_state_locks WHERE task_id = ?').get(initial.taskId) as { token: string; pid: number; fence: number; active: number }
    assert.equal(row.token, 'replacement-owner')
    assert.equal(row.pid, process.pid)
    assert.equal(row.active, 1)
    replacementFence = row.fence
    lockDatabase.prepare('UPDATE task_state_locks SET pid = ? WHERE task_id = ?').run(999_999_999, initial.taskId)
  } finally {
    lockDatabase.close()
  }
  assert.equal((await recoveryStore.load(initial.taskId)).revision, 0)
  assert.equal(existsSync(join(dir, initial.taskId + '.intent.json')), false)
  const recovered = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  try {
    const row = recovered.prepare('SELECT token, fence, active FROM task_state_locks WHERE task_id = ?').get(initial.taskId) as { token: string; fence: number; active: number }
    assert.notEqual(row.token, 'replacement-owner')
    assert.equal(row.fence, replacementFence + 1)
    assert.equal(row.active, 0)
  } finally {
    recovered.close()
  }
})

test('file state store releases the SQLite writer while anchor advance is pending', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-writer-release-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const blockedTask = await createTask([image('writer-blocked')], now, storageKey)
  const otherTask = await createTask([image('writer-other')], now, storageKey)
  const memory = new MemoryAgentTaskStateAnchor()
  await new FileAgentTaskStateStore({ directory: dir, storageKey, anchor: memory }).save(otherTask)
  let markEntered = () => {}
  let releaseAdvance = () => {}
  const entered = new Promise<void>((resolve) => { markEntered = resolve })
  const advanceGate = new Promise<void>((resolve) => { releaseAdvance = resolve })
  const anchor: AgentTaskStateAnchor = {
    get: (taskId) => memory.get(taskId),
    advance: async (taskId, record) => {
      if (taskId === blockedTask.taskId) {
        markEntered()
        await advanceGate
      }
      await memory.advance(taskId, record)
    },
  }
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const saving = store.save(blockedTask)
  await entered
  const moduleUrl = pathToFileURL(join(process.cwd(), 'src/agent/taskStateStore.ts')).href
  const childScript = [
    "import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from " + JSON.stringify(moduleUrl) + ";",
    "const store = new FileAgentTaskStateStore({ directory: process.argv[1], storageKey: 'test-storage-key-with-at-least-32-chars', anchor: new MemoryAgentTaskStateAnchor(), lockTimeoutMs: 1_000, lockStaleMs: 60_000 });",
    "await store.latestRevision(process.argv[2]);",
    "console.log('writer-free');",
  ].join('\n')
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript, dir, otherTask.taskId], { stdio: ['ignore', 'pipe', 'pipe'] })
  const childExit = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await childExit.catch(() => undefined)
    }
  })
  let timeout: NodeJS.Timeout | undefined
  try {
    const outcome = await Promise.race([
      childExit.then(([code, signal]) => ({ timedOut: false as const, code, signal })),
      new Promise<{ timedOut: true }>((resolve) => {
        timeout = setTimeout(() => resolve({ timedOut: true }), 30_000)
      }),
    ])
    assert.equal(outcome.timedOut, false, 'Timed out waiting for writer-free child after 30000ms' + (stderr ? '\n' + stderr : ''))
    if (!outcome.timedOut) {
      assert.equal(outcome.signal, null, stderr)
      assert.equal(outcome.code, 0, stderr)
    }
  } finally {
    if (timeout) clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await childExit.catch(() => undefined)
    }
    releaseAdvance()
    await saving.catch(() => undefined)
  }
  assert.equal((await store.load(blockedTask.taskId)).revision, 0)
})

test('file state store sustains heartbeat and contender pressure for sixty seconds', { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-pressure-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const initial = await createTask([image('pressure-lease')], now, storageKey)
  const anchor = new MemoryAgentTaskStateAnchor()
  await new FileAgentTaskStateStore({ directory: dir, storageKey, anchor }).save(initial)
  let markEntered = () => {}
  let releaseHold = () => {}
  const entered = new Promise<void>((resolve) => { markEntered = resolve })
  const hold = new Promise<void>((resolve) => { releaseHold = resolve })
  class HoldCommitStore extends FileAgentTaskStateStore {
    protected override async beforeCommitRecord(): Promise<void> {
      markEntered()
      await hold
    }
  }
  const store = new HoldCommitStore({ directory: dir, storageKey, anchor, lockHeartbeatMs: 50, lockStaleMs: 10_000 })
  const saving = store.save(initial)
  await entered
  const moduleUrl = pathToFileURL(join(process.cwd(), 'src/agent/taskStateStore.ts')).href
  const childScript = [
    "import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from " + JSON.stringify(moduleUrl) + ";",
    "const store = new FileAgentTaskStateStore({ directory: process.argv[1], storageKey: 'test-storage-key-with-at-least-32-chars', anchor: new MemoryAgentTaskStateAnchor(), lockTimeoutMs: 100, lockStaleMs: 10_000, lockHeartbeatMs: 50 });",
    "console.log('ready');",
    "let attempts = 0;",
    "while (true) {",
    "  attempts += 1;",
    "  try {",
    "    await store.latestRevision(process.argv[2]);",
    "    console.log(JSON.stringify({ attempts }));",
    "    break;",
    "  } catch (error) {",
    "    if (!String(error).includes('Timed out waiting for agent task state lock')) throw error;",
    "  }",
    "}",
  ].join('\n')
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childScript, dir, initial.taskId], { stdio: ['ignore', 'pipe', 'pipe'] })
  const childExit = once(child, 'exit')
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += String(chunk) })
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await childExit.catch(() => undefined)
    }
  })
  await waitForChildReady(child, childExit, () => stderr, 'pressure child')
  const startedAt = Date.now()
  let heldForMs = Date.now() - startedAt
  while (heldForMs < 60_000) {
    await delay(60_000 - heldForMs)
    heldForMs = Date.now() - startedAt
  }
  releaseHold()
  await saving
  const [code, signal] = await childExit
  assert.equal(signal, null, stderr)
  assert.equal(code, 0, stderr)
  const summary = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}') as { attempts?: number }
  assert.ok(heldForMs >= 60_000)
  assert.ok((summary.attempts ?? 0) > 50, JSON.stringify(summary))
  assert.equal((await store.load(initial.taskId)).revision, 0)
})

test('file state store respects a real child-process SQLite lease until its owner dies', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-child-lease-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor, lockTimeoutMs: 300, lockStaleMs: 60_000 })
  const initial = await createTask([image('child-lease')], now, storageKey)
  const childScript = [
    "import { DatabaseSync } from 'node:sqlite';",
    "import { join } from 'node:path';",
    "const directory = process.argv[1];",
    "const taskId = process.argv[2];",
    "const database = new DatabaseSync(join(directory, 'task-state-locks.sqlite'), { timeout: 1000 });",
    "database.exec('PRAGMA journal_mode = WAL; PRAGMA user_version = 1; CREATE TABLE IF NOT EXISTS task_state_locks (task_id TEXT PRIMARY KEY, token TEXT NOT NULL, pid INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, fence INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1)');",
    "database.prepare('INSERT OR REPLACE INTO task_state_locks (task_id, token, pid, heartbeat_at, fence, active) VALUES (?, ?, ?, ?, 1, 1)').run(taskId, 'child-lease', process.pid, Date.now());",
    "console.log('ready');",
    "setInterval(() => { try { database.prepare('UPDATE task_state_locks SET heartbeat_at = ? WHERE task_id = ?').run(Date.now(), taskId) } catch (error) { if (!String(error).includes('locked')) throw error } }, 5);",
    "setInterval(() => {}, 1000);",
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript, dir, initial.taskId], { stdio: ['ignore', 'pipe', 'pipe'] })
  const childExit = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  let childExited = false
  t.after(async () => {
    if (!childExited) {
      child.kill()
      await childExit.catch(() => undefined)
      childExited = true
    }
  })
  await waitForChildReady(child, childExit, () => stderr, 'lease child')
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(child.exitCode, null)
  assert.equal(child.signalCode, null)
  const observedLease = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  try {
    const row = observedLease.prepare('SELECT token, pid, heartbeat_at, fence, active FROM task_state_locks WHERE task_id = ?').get(initial.taskId) as { token: string; pid: number; heartbeat_at: number; fence: number; active: number }
    assert.equal(row.token, 'child-lease')
    assert.equal(row.pid, child.pid)
    assert.doesNotThrow(() => process.kill(child.pid!, 0))
    assert.equal(row.active, 1)
    assert.equal(Date.now() - row.heartbeat_at < 5_000, true)
  } finally {
    observedLease.close()
  }
  await assert.rejects(() => store.save(initial), /Timed out waiting for agent task state lock/)
  child.kill()
  await childExit
  childExited = true
  const childPid = child.pid!
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { process.kill(childPid, 0) } catch { break }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const recoveryStore = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor, lockTimeoutMs: 3_000, lockStaleMs: 1_000 })
  await recoveryStore.save(initial)
  assert.equal((await recoveryStore.load(initial.taskId)).revision, 0)
})

test('file state store rejects legacy filesystem locks without deleting them', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-legacy-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('legacy-lock')], now, storageKey)
  const lock = join(dir, initial.taskId + '.lock')
  const reaper = lock + '.reaper.lock'
  mkdirSync(lock)
  mkdirSync(reaper)
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ token: 'legacy-owner', pid: process.pid, createdAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }))
  await assert.rejects(() => store.save(initial), /Legacy filesystem agent task state lock/)
  assert.equal(existsSync(lock), true)
  assert.equal(existsSync(reaper), true)
  assert.equal(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).token, 'legacy-owner')
})

test('file state store preserves a recoverable lease when release fails', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-release-failure-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  class FailReleaseStore extends FileAgentTaskStateStore {
    protected override onReleaseLease(): void {
      throw new Error('simulated lease release failure')
    }
  }
  const failingStore = new FailReleaseStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('release-failure')], now, storageKey)
  await assert.rejects(() => failingStore.save(initial), /simulated lease release failure/)
  failingStore.close()
  const database = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  database.exec('UPDATE task_state_locks SET heartbeat_at = 0')
  const staleLease = database.prepare('SELECT token, fence FROM task_state_locks LIMIT 1').get() as { token: string; fence: number }
  database.close()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor, lockTimeoutMs: 3_000, lockStaleMs: 1_000 })
  await assert.rejects(() => store.save(initial), /live process .*expired heartbeat.*refusing to reclaim/i)
  const preserved = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  try {
    const row = preserved.prepare('SELECT token, pid, fence, active FROM task_state_locks LIMIT 1').get() as { token: string; pid: number; fence: number; active: number }
    assert.equal(row.token, staleLease.token)
    assert.equal(row.pid, process.pid)
    assert.equal(row.fence, staleLease.fence)
    assert.equal(row.active, 1)
    preserved.prepare('UPDATE task_state_locks SET pid = ?').run(999_999_999)
  } finally {
    preserved.close()
  }
  await store.save(initial)
  const recovered = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  try {
    const row = recovered.prepare('SELECT token, fence, active FROM task_state_locks LIMIT 1').get() as { token: string; fence: number; active: number }
    assert.notEqual(row.token, staleLease.token)
    assert.equal(row.fence, staleLease.fence + 1)
    assert.equal(row.active, 0)
  } finally {
    recovered.close()
  }
  assert.equal((await store.load(initial.taskId)).revision, 0)
  store.close()
})

test('file state store rejects intent revision jumps and non-initial bootstrap intents', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-intent-progression-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('intent-jump')], now, storageKey)
  await store.save(initial)
  const groups: ProductGroup[] = [{ id: 'intent-jump-group', productId: 'product-1', sourceImageIds: ['intent-jump'], primaryImageId: 'intent-jump', status: 'grouped' }]
  const revisionOne = transitionAgentTask(initial, { type: 'products-grouped', groups }, now, { storageKey })
  const revisionTwo = transitionAgentTask(revisionOne, analysisCompleted(revisionOne), now, { storageKey })
  const serialized = JSON.stringify(revisionTwo, null, 2) + '\n'
  const baseHash = sha256(readFileSync(join(dir, initial.taskId + '.json'), 'utf8'))
  const unsignedIntent = {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: initial.taskId,
    revision: 2,
    stateHash: sha256(serialized),
    baseRevision: 0,
    baseStateHash: baseHash,
    serializedState: serialized,
  }
  writeFileSync(join(dir, initial.taskId + '.intent.json'), JSON.stringify({
    ...unsignedIntent,
    signature: signCanonicalPayload(unsignedIntent, storageKey),
  }))
  await assert.rejects(() => store.load(initial.taskId), /exactly one newer than its base anchor/)

  const otherDir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-intent-bootstrap-'))
  t.after(() => rmSync(otherDir, { recursive: true, force: true }))
  const otherAnchor = new MemoryAgentTaskStateAnchor()
  const otherStore = new FileAgentTaskStateStore({ directory: otherDir, storageKey, anchor: otherAnchor })
  const otherInitial = await createTask([image('intent-bootstrap')], now, storageKey)
  const otherGroups: ProductGroup[] = [{ id: 'intent-bootstrap-group', productId: 'product-1', sourceImageIds: ['intent-bootstrap'], primaryImageId: 'intent-bootstrap', status: 'grouped' }]
  const otherRevisionOne = transitionAgentTask(otherInitial, { type: 'products-grouped', groups: otherGroups }, now, { storageKey })
  const otherSerialized = JSON.stringify(otherRevisionOne, null, 2) + '\n'
  const otherUnsignedIntent = {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: otherInitial.taskId,
    revision: 1,
    stateHash: sha256(otherSerialized),
    baseRevision: null,
    baseStateHash: null,
    serializedState: otherSerialized,
  }
  writeFileSync(join(otherDir, otherInitial.taskId + '.intent.json'), JSON.stringify({
    ...otherUnsignedIntent,
    signature: signCanonicalPayload(otherUnsignedIntent, storageKey),
  }))
  await assert.rejects(() => otherStore.load(otherInitial.taskId), /cannot bootstrap a non-initial revision/)
})

test('file state store rejects a signed alternate-branch intent that does not extend its base anchor', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-intent-branch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('intent-branch')], now, storageKey)
  await store.save(initial)
  const groupsA: ProductGroup[] = [{ id: 'branch-a', productId: 'product-1', sourceImageIds: ['intent-branch'], primaryImageId: 'intent-branch', status: 'grouped' }]
  const groupsB: ProductGroup[] = [{ id: 'branch-b', productId: 'product-1', sourceImageIds: ['intent-branch'], primaryImageId: 'intent-branch', status: 'grouped' }]
  const revisionOneA = transitionAgentTask(initial, { type: 'products-grouped', groups: groupsA }, now, { storageKey })
  await store.save(revisionOneA)
  const revisionOneB = transitionAgentTask(initial, { type: 'products-grouped', groups: groupsB }, now, { storageKey })
  const revisionTwoB = transitionAgentTask(revisionOneB, analysisCompleted(revisionOneB), now, { storageKey })
  const serialized = JSON.stringify(revisionTwoB, null, 2) + '\n'
  const unsignedIntent = {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: initial.taskId,
    revision: 2,
    stateHash: sha256(serialized),
    baseRevision: 1,
    baseStateHash: sha256(readFileSync(join(dir, initial.taskId + '.json'), 'utf8')),
    serializedState: serialized,
  }
  writeFileSync(join(dir, initial.taskId + '.intent.json'), JSON.stringify({
    ...unsignedIntent,
    signature: signCanonicalPayload(unsignedIntent, storageKey),
  }))
  await assert.rejects(() => store.load(initial.taskId), /does not extend its base anchor/)
  assert.equal(existsSync(join(dir, initial.taskId + '.intent.json')), true)
})

test('file state store preserves an intent with a tampered signature for the correct storage key', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-intent-signature-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('intent-signature')], now, storageKey)
  await store.save(initial)
  const groups: ProductGroup[] = [{ id: 'signature-group', productId: 'product-1', sourceImageIds: ['intent-signature'], primaryImageId: 'intent-signature', status: 'grouped' }]
  const revisionOne = transitionAgentTask(initial, { type: 'products-grouped', groups }, now, { storageKey })
  const serialized = JSON.stringify(revisionOne, null, 2) + '\n'
  const unsignedIntent = {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: initial.taskId,
    revision: 1,
    stateHash: sha256(serialized),
    baseRevision: 0,
    baseStateHash: sha256(readFileSync(join(dir, initial.taskId + '.json'), 'utf8')),
    serializedState: serialized,
  }
  const tampered = { ...unsignedIntent, baseRevision: 1, signature: signCanonicalPayload(unsignedIntent, storageKey) }
  const intent = join(dir, initial.taskId + '.intent.json')
  writeFileSync(intent, JSON.stringify(tampered))
  await assert.rejects(() => store.load(initial.taskId), /signature is invalid/)
  assert.equal(existsSync(intent), true)
  assert.equal(readdirSync(dir).some((name) => name.includes('.intent.json.corrupt.')), false)
})

test('file state store quarantines corrupt embedded state only when persisted state is consistent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-intent-embedded-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('intent-embedded')], now, storageKey)
  await store.save(initial)
  const serialized = 'not-json'
  const unsignedIntent = {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: initial.taskId,
    revision: 1,
    stateHash: sha256(serialized),
    baseRevision: 0,
    baseStateHash: sha256(readFileSync(join(dir, initial.taskId + '.json'), 'utf8')),
    serializedState: serialized,
  }
  const signedIntent = JSON.stringify({ ...unsignedIntent, signature: signCanonicalPayload(unsignedIntent, storageKey) })
  const intent = join(dir, initial.taskId + '.intent.json')
  writeFileSync(intent, signedIntent)
  assert.equal((await store.load(initial.taskId)).revision, 0)
  assert.equal(existsSync(intent), false)
  assert.equal(readdirSync(dir).some((name) => name.includes('.intent.json.corrupt.')), true)

  writeFileSync(join(dir, initial.taskId + '.json'), 'not-json')
  writeFileSync(intent, signedIntent)
  await assert.rejects(() => store.load(initial.taskId), /intent is corrupt and persisted state is inconsistent/)
})

test('file state store cannot quarantine a replacement intent after losing ownership', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-corrupt-takeover-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const initial = await createTask([image('corrupt-takeover')], now, storageKey)
  const intent = join(dir, initial.taskId + '.intent.json')
  let replacementIntent = ''
  class TakeoverDuringQuarantineStore extends FileAgentTaskStateStore {
    protected override onBeforeQuarantineCorruptIntent(taskId: string): void {
      const database = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
      try {
        database.prepare("UPDATE task_state_locks SET token = ?, pid = ?, heartbeat_at = ?, fence = fence + 1 WHERE task_id = ?")
          .run('replacement-owner', process.pid, Date.now(), taskId)
      } finally {
        database.close()
      }
      writeFileSync(intent, replacementIntent)
    }
  }
  const store = new TakeoverDuringQuarantineStore({ directory: dir, storageKey, anchor })
  await store.save(initial)
  const groups: ProductGroup[] = [{ id: 'corrupt-takeover-group', productId: 'product-1', sourceImageIds: ['corrupt-takeover'], primaryImageId: 'corrupt-takeover', status: 'grouped' }]
  const revisionOne = transitionAgentTask(initial, { type: 'products-grouped', groups }, now, { storageKey })
  const serialized = JSON.stringify(revisionOne, null, 2) + '\n'
  const unsignedIntent = {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: initial.taskId,
    revision: 1,
    stateHash: sha256(serialized),
    baseRevision: 0,
    baseStateHash: sha256(readFileSync(join(dir, initial.taskId + '.json'), 'utf8')),
    serializedState: serialized,
  }
  replacementIntent = JSON.stringify({ ...unsignedIntent, signature: signCanonicalPayload(unsignedIntent, storageKey) }, null, 2) + '\n'
  writeFileSync(intent, '{not-json')
  await assert.rejects(() => store.load(initial.taskId), /ownership was lost/)
  assert.equal(readFileSync(intent, 'utf8'), replacementIntent)
  assert.equal(readdirSync(dir).some((name) => name.includes('.intent.json.corrupt.')), false)

  const database = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  database.prepare('UPDATE task_state_locks SET heartbeat_at = 0 WHERE task_id = ?').run(initial.taskId)
  const staleLease = database.prepare('SELECT token, fence FROM task_state_locks WHERE task_id = ?').get(initial.taskId) as { token: string; fence: number }
  database.close()
  const recoveryStore = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor, lockTimeoutMs: 3_000, lockStaleMs: 10 })
  await assert.rejects(() => recoveryStore.load(initial.taskId), /live process .*expired heartbeat.*refusing to reclaim/i)
  assert.equal(readFileSync(intent, 'utf8'), replacementIntent)
  assert.equal(readdirSync(dir).some((name) => name.includes('.intent.json.corrupt.')), false)
  const preserved = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  try {
    const row = preserved.prepare('SELECT token, pid, fence, active FROM task_state_locks WHERE task_id = ?').get(initial.taskId) as { token: string; pid: number; fence: number; active: number }
    assert.equal(row.token, staleLease.token)
    assert.equal(row.pid, process.pid)
    assert.equal(row.fence, staleLease.fence)
    assert.equal(row.active, 1)
    preserved.prepare('UPDATE task_state_locks SET pid = ? WHERE task_id = ?').run(999_999_999, initial.taskId)
  } finally {
    preserved.close()
  }
  assert.equal((await recoveryStore.load(initial.taskId)).revision, 1)
  assert.equal(existsSync(intent), false)
  const recovered = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  try {
    const row = recovered.prepare('SELECT token, fence, active FROM task_state_locks WHERE task_id = ?').get(initial.taskId) as { token: string; fence: number; active: number }
    assert.notEqual(row.token, staleLease.token)
    assert.equal(row.fence, staleLease.fence + 1)
    assert.equal(row.active, 0)
  } finally {
    recovered.close()
  }
})

test('file state store fails closed on unsupported SQLite lease schema versions', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-lock-schema-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('lock-schema')], now, storageKey)
  const database = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  database.exec('PRAGMA user_version = 2')
  database.close()
  await assert.rejects(() => store.save(initial), /Unsupported agent task state lock schema version: 2/)
  assert.equal(await anchor.get(initial.taskId), undefined)
})

test('file state store reinitializes a deleted SQLite lease database without losing trusted state', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-lock-db-recreate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const initial = await createTask([image('lock-db-recreate')], now, storageKey)
  await new FileAgentTaskStateStore({ directory: dir, storageKey, anchor }).save(initial)
  for (const suffix of ['', '-wal', '-shm']) rmSync(join(dir, 'task-state-locks.sqlite' + suffix), { force: true })
  const coldStore = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const restored = await coldStore.load(initial.taskId)
  assert.equal(restored.revision, 0)
  assert.equal(restored.stateSignature, initial.stateSignature)
  const database = new DatabaseSync(join(dir, 'task-state-locks.sqlite'))
  try {
    assert.equal((database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 1)
    assert.ok(database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_state_locks'").get())
  } finally {
    database.close()
  }
})

test('file state store surfaces directory sync failures and retains the intent for recovery', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-sync-failure-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  class FailStateSyncStore extends FileAgentTaskStateStore {
    protected override syncDirectorySync(path: string): void {
      if (path.endsWith('.json') && !path.endsWith('.intent.json')) {
        throw Object.assign(new Error('simulated directory sync failure'), { code: 'EIO' })
      }
      super.syncDirectorySync(path)
    }
  }
  const failingStore = new FailStateSyncStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('sync-failure')], now, storageKey)
  await assert.rejects(() => failingStore.save(initial), /simulated directory sync failure/)
  assert.equal(existsSync(join(dir, initial.taskId + '.intent.json')), true)
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  assert.equal((await store.load(initial.taskId)).revision, 0)
  assert.equal(existsSync(join(dir, initial.taskId + '.intent.json')), false)
})

test('file state store quarantines foreign-task intents only when persisted state is consistent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-foreign-intent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const target = await createTask([image('foreign-intent-target')], now, storageKey)
  const foreign = await createTask([image('foreign-intent-source')], now, storageKey)
  await store.save(target)
  const serialized = JSON.stringify(foreign, null, 2) + '\n'
  const unsignedIntent = {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: foreign.taskId,
    revision: foreign.revision,
    stateHash: sha256(serialized),
    baseRevision: null,
    baseStateHash: null,
    serializedState: serialized,
  }
  const foreignIntent = JSON.stringify({ ...unsignedIntent, signature: '0'.repeat(64) })
  const intent = join(dir, target.taskId + '.intent.json')
  writeFileSync(intent, foreignIntent)
  assert.equal((await store.load(target.taskId)).revision, 0)
  assert.equal(existsSync(intent), false)
  assert.equal(readdirSync(dir).some((name) => name.includes('.intent.json.corrupt.')), true)

  writeFileSync(join(dir, target.taskId + '.json'), 'not-json')
  writeFileSync(intent, foreignIntent)
  await assert.rejects(() => store.load(target.taskId), /intent is corrupt and persisted state is inconsistent/)
})

test('file state store quarantines a corrupt intent only when persisted state is consistent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-state-corrupt-intent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storageKey = 'test-storage-key-with-at-least-32-chars'
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: dir, storageKey, anchor })
  const initial = await createTask([image('corrupt-intent')], now, storageKey)
  await store.save(initial)
  const intent = join(dir, initial.taskId + '.intent.json')
  writeFileSync(intent, '{"schemaVersion":')
  assert.equal((await store.load(initial.taskId)).revision, 0)
  assert.equal(existsSync(intent), false)
  assert.equal(readdirSync(dir).some((name) => name.includes('.intent.json.corrupt.')), true)

  const stateFile = join(dir, initial.taskId + '.json')
  writeFileSync(stateFile, 'not-json')
  writeFileSync(intent, '{"schemaVersion":')
  await assert.rejects(() => store.load(initial.taskId), /intent is corrupt and persisted state is inconsistent/)
})

test('production runs are bound to the current task and producer context', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-agent-production-run-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state: grouped, images, groups } = await groupedState(1)
  let state = confirmAgentSkus(transitionAgentTask(grouped, analysisCompleted(grouped), now))
  const candidates = candidatesFor([images[0]!], 'product-1')
  const reviews = await reviewsFor(candidates, 'production-run', dir)
  state = transitionAgentTask(state, await directionSamplesReviewed(state, 'product-1', candidates, reviews), now)
  state = planPassedDelivery(state)
  state = transitionAgentTask(state, { type: 'production-started' }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  const run = await runAgentProduction(state, async (context) => {
    assert.equal(context.taskId, state.taskId)
    assert.equal(context.productionAttempt, 1)
    assert.deepEqual(context.groups.map((group) => group.productId), ['product-1'])
    assert.equal(context.selectedDirections['product-1']?.candidateId, candidates[0]!.id)
    return assetsForDelivery(state, dir)
  })
  assert.ok(Object.isFrozen(run))
  assert.ok(Object.isFrozen(run.assets))
  let discardedUnverifiedOutput = false
  await assert.rejects(() => runAgentProduction(state, async () => [], undefined, (_assets, taskId, attempt) => {
    discardedUnverifiedOutput = true
    assert.equal(taskId, state.taskId)
    assert.equal(attempt, state.productionAttempt)
  }), /At least one produced asset/)
  assert.equal(discardedUnverifiedOutput, true)

  const otherImages = [image('other')]
  const otherGroups: ProductGroup[] = [{ ...groups[0]!, sourceImageIds: ['other'], primaryImageId: 'other' }]
  let other = await createTask(otherImages)
  other = transitionAgentTask(other, { type: 'products-grouped', groups: otherGroups }, now)
  other = confirmAgentSkus(transitionAgentTask(other, analysisCompleted(other), now))
  other = transitionAgentTask(other, await directionSamplesReviewed(other, 'product-1', candidates, reviews), now)
  other = planPassedDelivery(other)
  other = transitionAgentTask(other, { type: 'production-started' }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' })
  const otherRun = await runAgentProduction(other, async () => assetsForDelivery(other, dir))
  assert.throws(() => transitionAgentTask(state, { type: 'production-completed', productionRun: otherRun }, now, { storageKey: 'test-storage-key-with-at-least-32-chars' }), /different agent task/)
})
