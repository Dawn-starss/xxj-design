import assert from 'node:assert/strict'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readFileSync as read, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { createSkillContext } from './test-skill-context.mjs'
import {
  FileAgentTaskStateAnchor,
  FileAgentTaskStateStore,
  agentDeliveryHash,
  buildDirectionCandidates,
  buildSalesStrategy,
  getCategoryProfile,
  sha256,
  toProductFacts,
  analyzeProductImage,
  verifyAgentPackageArtifacts,
  verifyAgentPackagePath,
} from 'dsh-xxj-design'

/**
 * Real demo run on the user's product photo with the locally authored ComfyUI scene
 * workflow: SKU confirmation with the real facts, three real direction samples,
 * delivery plan, local production, review, publish readiness and a complete folder.
 */
const nativeFetch = globalThis.fetch
const comfyPromptRequests = []
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const method = String(init.method || (typeof input !== 'string' && input?.method) || 'GET').toUpperCase()
  const capture = url === 'http://127.0.0.1:8188/prompt' && method === 'POST'
  const response = await nativeFetch(input, init)
  if (!capture) return response
  const bodyText = typeof init.body === 'string' ? init.body : ''
  const record = { url, method, bodyText, responseStatus: response.status, promptId: null }
  try {
    const data = await response.clone().json()
    record.promptId = data.prompt_id ?? null
  } catch {}
  comfyPromptRequests.push(record)
  return response
}

const here = dirname(fileURLToPath(import.meta.url))
const hostRoot = resolve(here, '..')
const libraryRoot = resolve(hostRoot, '..', 'dsh-xxj-design')
const runRoot = resolve(process.argv[2] || join(hostRoot, '.e2e', 'demo-' + new Date().toISOString().replace(/[:.]/g, '-')))
const stateDirectory = join(runRoot, 'state')
const outputDirectory = join(runRoot, 'output')
const packageDirectory = join(runRoot, 'packages')
const storageKey = 'demo-real-run-storage-key-at-least-32-characters'
const sourcePath = process.argv[3]
if (!sourcePath) {
  throw new Error('Usage: node tests/demo-real-run.mjs [run-root] <source-image-path>')
}
const workflowPath = join(libraryRoot, 'workflows', 'comfyui', 'xxj-authored-scene-20261208.json')
const productId = 'houndstooth-crystal-clips'
const categoryId = 'standard'

for (const directory of [stateDirectory, outputDirectory, packageDirectory]) mkdirSync(directory, { recursive: true })
assert.ok(existsSync(sourcePath), 'demo source image is missing: ' + sourcePath)
assert.ok(existsSync(workflowPath), 'authored scene workflow is missing: ' + workflowPath)
const sourceHash = sha256(readFileSync(sourcePath))
const fixturePath = join(runRoot, 'source.jpg')
copyFileSync(sourcePath, fixturePath)

const registered = []
const asked = []
const ctx = {
  ...createSkillContext(),
  tools: { register(definition) { registered.push(definition); return () => {} } },
  userQuestions: {
    async ask(request) {
      asked.push(request)
      return { answers: request.questions.map((question) => ({ id: question.id, selected: [], custom: '布面与金属配件' })) }
    },
  },
  get: () => undefined,
}
const config = {
  stateDirectory,
  outputDirectory,
  packageDirectory,
  storageKey,
  allowedSourceRoots: [dirname(fixturePath)],
  workflowPath,
  sceneWorkflowPath: workflowPath,
  comfyBaseUrl: 'http://127.0.0.1:8188',
  guiEnabled: false,
}
const dispose = await apply(ctx, config)
const byName = new Map(registered.map((definition) => [definition.name, definition]))
const anchor = new FileAgentTaskStateAnchor({ directory: stateDirectory })
const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
const controller = new AbortController()
const exec = { signal: controller.signal, deferContext() {}, concludesTurn: true, agent: { sessionId: 'demo-real-run', agentId: 'demo-real-run' } }
const transcript = []
async function call(name, args) {
  const startedAt = new Date().toISOString()
  console.log('[DEMO] start', name)
  const value = await byName.get(name).execute(args, exec)
  transcript.push({ name, startedAt, finishedAt: new Date().toISOString(), args, value })
  console.log('[DEMO] done', name, JSON.stringify(value).slice(0, 300))
  return value
}
const revisionOf = (value, fallback) => {
  assert.ok(Number.isInteger(value?.revision), 'tool result must include integer revision')
  assert.ok(value.revision >= fallback, 'revision must be monotonic')
  return value.revision
}

try {
  const intake = await call('intake_agent_images', { images: [{ id: 'source-demo', path: fixturePath }] })
  let revision = revisionOf(intake, 0)
  const taskId = intake.taskId

  const requirements = {
    platform: 'taobao',
    preferredStyleId: 'bright-commerce',
    audience: '成人通用',
    brandTone: '干净可信',
    scenes: ['商品主图', '细节展示'],
    priceBand: '中端',
    intendedUse: '商品页素材',
    restrictions: ['不编造材质、尺寸、认证、功效'],
    authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true },
    assumptions: [],
  }
  const withRequirements = await call('update_agent_requirements', { taskId, expectedRevision: revision, requirements })
  revision = revisionOf(withRequirements, revision)

  const grouped = await call('group_agent_images', {
    taskId,
    expectedRevision: revision,
    groups: [{ id: 'group-demo', productId, sourceImageIds: ['source-demo'], primaryImageId: 'source-demo' }],
  })
  revision = revisionOf(grouped, revision)

  const analyzed = await call('analyze_agent_products', { taskId, expectedRevision: revision })
  revision = revisionOf(analyzed, revision)

  const proposed = await call('propose_agent_skus', { taskId, expectedRevision: revision, productId })
  revision = revisionOf(proposed, revision)

  const candidate = proposed.plan.candidates[0]
  assert.ok(candidate, 'propose_agent_skus returned no candidate')
  const confirmed = await call('confirm_agent_skus', {
    taskId,
    expectedRevision: revision,
    productId,
    // First confirmation for this task is always revision 1.
    confirmationRevision: 1,
    decisions: [{
      candidateKey: candidate.candidateKey,
      action: 'confirm',
      sourceImageId: candidate.proposedSourceImageIds[0],
      specs: { color: '棕黑千鸟格，黑色蝴蝶结，紫色透明晶石', size: '约 6 cm' },
      categoryId,
      attributeValues: {
        color: '棕黑千鸟格，黑色蝴蝶结，紫色透明晶石',
        size: '约 6 cm',
        material: '布面与金属配件',
        audience: '成人通用',
      },
    }],
  })
  revision = revisionOf(confirmed, revision)

  const sampled = await call('sample_agent_directions', { taskId, expectedRevision: revision, productId })
  revision = revisionOf(sampled, revision)

  const afterSample = await store.load(taskId)
  const decision = afterSample.selectedDirections[productId]
  assert.equal(decision?.status, 'selected', 'direction sampling did not select a passing sample: ' + JSON.stringify(decision))

  const facts = toProductFacts(await analyzeProductImage({ imagePath: fixturePath, productId }), productId)
  const strategy = buildSalesStrategy(facts, getCategoryProfile('accessory'))
  const planned = await call('plan_agent_delivery', {
    taskId,
    expectedRevision: revision,
    products: [{
      productId,
      selectedTitleCandidateId: strategy.titleCandidates[0].id,
      attributeDecisions: [
        { key: 'material', status: 'confirmed', value: '布面与金属配件' },
        { key: 'color', status: 'confirmed', value: '棕黑千鸟格' },
        { key: 'audience', status: 'confirmed', value: '成人通用' },
      ],
      // SKUs come from the confirmed SKU plan; inline SKU input would bypass it.
      logistics: { dispatchTime: '48小时内', dispatchLocation: '杭州', deliveryMethod: '快递', returnService: '七天无理由' },
    }],
  })
  revision = revisionOf(planned, revision)

  // D7: the delivery must keep direction and style separate, and the explicit user
  // style must win over the style derived from the selected direction.
  const plannedState = await store.load(taskId)
  const selectedCandidate = plannedState.directionCandidates[productId].find((item) => item.id === decision.candidateId)
  assert.ok(selectedCandidate, 'selected direction candidate must exist in task state')
  const plannedItems = plannedState.delivery.products[0].imagePlan.items
  assert.ok(plannedItems.length > 0, 'delivery plan must contain planned assets')
  for (const item of plannedItems) {
    assert.equal(item.directionId, selectedCandidate.directionId, 'asset direction must match the selected direction: ' + item.id)
    assert.equal(item.styleDirectionId, 'bright-commerce', 'explicit user style must override the direction style: ' + item.id)
  }

  const started = await call('start_agent_production', { taskId, expectedRevision: revision })
  revision = revisionOf(started, revision)

  const completed = await call('complete_agent_production', { taskId, expectedRevision: revision })
  revision = revisionOf(completed, revision)

  const reviewed = await call('review_agent_assets', { taskId, expectedRevision: revision })
  revision = revisionOf(reviewed, revision)
  const afterReview = await store.load(taskId)
  if (afterReview.phase === 'failed') {
    throw new Error('Asset review did not pass: ' + JSON.stringify(afterReview.failure))
  }

  const readiness = await call('evaluate_agent_publish_readiness', { taskId, expectedRevision: revision })
  revision = revisionOf(readiness, revision)

  const packaged = await call('package_agent_assets', { taskId, expectedRevision: revision })
  revision = revisionOf(packaged, revision)

  // The long detail page is composed after packaging commits; a failure here must be
  // reported, not hidden, but it must not invalidate the verified package.
  assert.ok(packaged.detailPage, 'packaging must report detail page status')
  assert.equal(packaged.detailPage.status, 'composed', 'detail page composition failed: ' + JSON.stringify(packaged.detailPage))
  assert.ok(existsSync(packaged.detailPage.outputPath), 'detail page file is missing')
  assert.ok(packaged.detailPage.height > 0 && packaged.detailPage.width > 0)
  assert.ok(packaged.detailPage.sections.length >= 2, 'detail page must contain multiple sections')

  const finalState = await store.load(taskId)
  assert.equal(finalState.phase, 'completed')
  assert.ok(finalState.packagePath && existsSync(finalState.packagePath), 'package was not written')
  assert.equal(lstatSync(finalState.packagePath).isDirectory(), true, 'delivery must be an openable folder')
  assert.equal(finalState.packageManifest.packageFormat, 'complete-v1')
  // Step 1.5: a terminal task must write at least one write-only recipe observation.
  const learningDb = new DatabaseSync(join(stateDirectory, 'agent-learning.sqlite'))
  try {
    const recipeRow = learningDb.prepare('SELECT COUNT(*) AS count FROM recipe_observations').get()
    assert.ok(Number(recipeRow.count) >= 1, 'completed task must record at least one recipe observation')
  } finally {
    learningDb.close()
  }
  // The manifest binds contents to the revision/state hash that existed at packaging
  // time; verification must use that same binding, not the post-package state.
  const packageBinding = {
    revision: finalState.packageManifest.baseRevision,
    stateHash: finalState.packageManifest.baseStateHash,
  }
  const verifiedPackage = await verifyAgentPackagePath(
    finalState, finalState.packagePath, finalState.packageManifest.createdAt,
    packageBinding, true, finalState.packageManifest.schemaVersion,
  )
  await verifyAgentPackageArtifacts(
    finalState, finalState.packageManifest.artifacts, finalState.packageManifest.createdAt,
    packageBinding, finalState.packageManifest.schemaVersion,
  )

  const result = {
    ok: true,
    runRoot,
    taskId,
    sourceHash,
    workflowId: finalState.directionSampleEvidence[productId]?.workflowId,
    finalRevision: finalState.revision,
    phase: finalState.phase,
    directionDecision: finalState.selectedDirections[productId],
    directionReviews: finalState.directionReviews[productId]?.map((review) => ({ candidateId: review.candidateId, scores: review.scores, issues: review.issues })),
    deliverySummary: planned.deliverySummary,
    readiness: readiness.readiness?.status,
    reviewStatus: finalState.review.status,
    packagePath: finalState.packagePath,
    packageHash: verifiedPackage.hash,
    packageMembers: [...verifiedPackage.memberNames].sort(),
    assetHashes: finalState.assets.map((asset) => ({ id: asset.assetId, path: asset.path, sha256: sha256(readFileSync(asset.path)) })),
    askedQuestions: asked.map((request) => request.questions.map((item) => item.id)),
    comfyPromptRequests,
    transcript,
  }
  writeFileSync(join(runRoot, 'demo-result.json'), JSON.stringify(result, null, 2) + '\n')
  console.log('[DEMO] PASS', JSON.stringify({ taskId, phase: finalState.phase, packagePath: finalState.packagePath }, null, 1))
} catch (error) {
  const failure = {
    ok: false,
    runRoot,
    error: error instanceof Error ? error.stack || error.message : String(error),
    comfyPromptRequests,
    transcript,
  }
  writeFileSync(join(runRoot, 'demo-result.json'), JSON.stringify(failure, null, 2) + '\n')
  console.error('[DEMO] FAIL', failure.error)
  process.exitCode = 1
} finally {
  controller.abort()
  try {
    await dispose()
  } finally {
    globalThis.fetch = nativeFetch
  }
}