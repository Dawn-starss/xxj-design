import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'
import { createSkillContext } from './test-skill-context.mjs'
import {
  FileAgentTaskStateAnchor,
  FileAgentTaskStateStore,
  analyzeProductImage,
  buildDirectionCandidates,
  buildSalesStrategy,
  getCategoryProfile,
  toProductFacts,
  sha256,
  agentDeliveryHash,
  verifyAgentPackagePath,
  verifyAgentPackageArtifacts,
} from 'dsh-xxj-design'

const nativeFetch = globalThis.fetch
const comfyPromptRequests = []
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  const method = String(init.method || (typeof input !== 'string' && input?.method) || 'GET').toUpperCase()
  const capture = url === 'http://127.0.0.1:8188/prompt' && method === 'POST'
  const response = await nativeFetch(input, init)
  if (!capture) return response
  const bodyText = typeof init.body === 'string' ? init.body : ''
  let requestBody = null
  try { requestBody = JSON.parse(bodyText) } catch {}
  const record = {
    url,
    method,
    directionIds: expectedDirectionIds.filter((directionId) => bodyText.includes(directionId)),
    bodyText,
    requestBody,
    bodySha256: sha256(bodyText),
    responseStatus: response.status,
    promptId: null,
  }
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
const originalFixturePath = join(libraryRoot, 'fixtures', 'pearl-bracelet-source.jpg')
const workflowPath = join(libraryRoot, 'workflows', 'comfyui', 'product-fidelity-v1.json')
const runRoot = resolve(process.argv[2] || join(hostRoot, '.e2e', new Date().toISOString().replace(/[:.]/g, '-')))
mkdirSync(join(hostRoot, '.e2e'), { recursive: true })
writeFileSync(join(hostRoot, '.e2e', 'latest-path.txt'), runRoot + '\n')
const stateDirectory = join(runRoot, 'state')
const outputDirectory = join(runRoot, 'output')
const packageDirectory = join(runRoot, 'packages')
const storageKey = 'real-comfy-e2e-storage-key-20261203-0001'
const productId = 'pearl-bracelet'
for (const directory of [stateDirectory, outputDirectory, packageDirectory]) mkdirSync(directory, { recursive: true })

assert.ok(existsSync(originalFixturePath), 'real fixture is missing')
assert.ok(existsSync(workflowPath), 'ComfyUI workflow is missing')
assert.equal(sha256(readFileSync(originalFixturePath)), 'ed5d12b03aebeaa97d1b4ac31edc06a9b436bde964ff76f7ea2ba7588a0e0fcd')
assert.equal(sha256(readFileSync(workflowPath)), '6bbc69abd8178a1ba79acb485539c54034947ebcb81f5c23be79aa102d323b7a')
const preparedSource = JSON.parse(execFileSync(process.execPath, [join(hostRoot, '.e2e', 'prepare-normalized-source.mjs')], { encoding: 'utf8' }))
const fixturePath = preparedSource.outputPath
assert.equal(preparedSource.hash, 'c783d5ee9245b2e8a605e88932c904ed213fb19f5009c47bbf56e204e4dd4cd1')
assert.equal(sha256(readFileSync(fixturePath)), preparedSource.hash)

const localAnalysis = await analyzeProductImage({ imagePath: fixturePath, productId })
const localFacts = toProductFacts(localAnalysis, productId)
const expectedCandidates = buildDirectionCandidates(localFacts, getCategoryProfile('general/accessory')).candidates
const expectedDirectionIds = expectedCandidates.map((candidate) => candidate.directionId)

const asked = []
const registered = []
const ctx = {
  ...createSkillContext(),
  tools: {
    register(definition) {
      registered.push(definition)
      return () => {}
    },
  },
  userQuestions: {
    async ask(request) {
      asked.push(request)
      return {
        answers: request.questions.map((question) => {
          const choices = question.options?.map((option) => option.label) ?? question.choices ?? []
          return {
            id: question.id,
            selected: choices.length ? [choices[0]] : [],
            custom: choices.length ? undefined : 'E2E synthetic answer',
          }
        }),
      }
    },
  },
}
const config = {
  stateDirectory,
  outputDirectory,
  packageDirectory,
  storageKey,
  allowedSourceRoots: [join(libraryRoot, 'fixtures'), dirname(fixturePath)],
  workflowPath,
  comfyBaseUrl: 'http://127.0.0.1:8188',
}
const dispose = await apply(ctx, config)
assert.equal(registered.length, 18)
const byName = new Map(registered.map((definition) => [definition.name, definition]))
const requiredTools = [
  'intake_agent_images', 'group_agent_images', 'delete_agent_task', 'analyze_agent_products',
  'sample_agent_directions', 'plan_agent_delivery', 'ask_agent_user_once', 'submit_agent_user_answers',
  'start_agent_production', 'complete_agent_production', 'review_agent_assets',
  'evaluate_agent_publish_readiness', 'package_agent_assets',
]
for (const name of requiredTools) assert.ok(byName.has(name), 'missing host tool: ' + name)

const anchor = new FileAgentTaskStateAnchor({ directory: stateDirectory })
const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
const controller = new AbortController()
const exec = {
  signal: controller.signal,
  deferContext() {},
  concludesTurn: true,
  agent: { sessionId: 'real-comfy-e2e', agentId: 'real-comfy-e2e' },
}
const transcript = []
async function call(name, args) {
  const startedAt = new Date().toISOString()
  console.log('[E2E] start', name, JSON.stringify(args))
  const value = await byName.get(name).execute(args, exec)
  transcript.push({ name, startedAt, finishedAt: new Date().toISOString(), args, value })
  console.log('[E2E] done', name, JSON.stringify(value))
  return value
}
function nextRevision(value, fallback) {
  assert.ok(Number.isInteger(value?.revision), 'tool result must include integer revision')
  assert.ok(value.revision >= fallback, 'revision must be monotonic')
  return value.revision
}

try {
  const intake = await call('intake_agent_images', { images: [{ id: 'source-1', path: fixturePath }] })
  assert.equal(intake.sourceImages.length, 1)
  const sourceId = intake.sourceImages[0].id
  let revision = nextRevision(intake, 0)
  const taskId = intake.taskId

  const grouped = await call('group_agent_images', {
    taskId,
    expectedRevision: revision,
    groups: [{ id: 'group-1', productId, sourceImageIds: [sourceId], primaryImageId: sourceId }],
  })
  revision = nextRevision(grouped, revision)

  const analyzed = await call('analyze_agent_products', { taskId, expectedRevision: revision })
  revision = nextRevision(analyzed, revision)

  const question = {
    id: 'brand-direction-e2e',
    productId,
    code: 'brand_direction',
    kind: 'brand-direction',
    question: '请选择品牌调性（N=1 本机 E2E 合成答复）',
    required: true,
    choices: ['轻奢', '简约', '复古'],
  }
  const askedResult = await call('ask_agent_user_once', { taskId, expectedRevision: revision, questions: [question] })
  revision = nextRevision(askedResult, revision)
  assert.equal(asked.length, 1)
  assert.equal(asked[0].questions[0].id, question.id)

  const submitted = await call('submit_agent_user_answers', {
    taskId,
    expectedRevision: revision,
    answers: { [question.id]: '轻奢' },
  })
  revision = nextRevision(submitted, revision)

  const sampled = await call('sample_agent_directions', { taskId, expectedRevision: revision, productId })
  revision = nextRevision(sampled, revision)

  const sampleRequests = comfyPromptRequests.filter((request) => request.directionIds.length === 1)
  assert.equal(sampleRequests.length, expectedCandidates.length, 'real ComfyUI must receive one request per direction candidate')
  for (const candidate of expectedCandidates) {
    const request = sampleRequests.find((item) => item.directionIds.includes(candidate.directionId))
    assert.ok(request, 'missing real ComfyUI request for direction: ' + candidate.directionId)
    assert.equal(request.responseStatus, 200, 'ComfyUI rejected direction request: ' + candidate.directionId)
    assert.ok(request.promptId, 'ComfyUI did not return prompt_id for direction: ' + candidate.directionId)
    for (const value of [candidate.directionId, ...candidate.palette, candidate.composition, candidate.lighting, candidate.backgroundGuidance, candidate.positiveHint, candidate.negativeHint]) {
      if (value === undefined) continue
      assert.ok(request.bodyText.includes(value), 'real ComfyUI request omitted direction field for ' + candidate.directionId + ': ' + value)
    }
  }

  const deliveryUserFact = { key: 'product_type', value: '发夹', source: 'user', confidence: 'high', evidenceRefs: ['user:real-comfy-e2e'], requiresUserConfirmation: false }
  const selectedTitleCandidateId = buildSalesStrategy({
    ...localFacts,
    facts: [...localFacts.facts, deliveryUserFact],
  }, getCategoryProfile('general/accessory')).titleCandidates[0].id
  const planned = await call('plan_agent_delivery', {
    taskId,
    expectedRevision: revision,
    products: [{
      productId,
      selectedTitleCandidateId,
      userFacts: [deliveryUserFact],
      attributeDecisions: [
        { key: 'material', status: 'confirmed', value: '合金' },
        { key: 'color', status: 'confirmed', value: '黑色' },
        { key: 'audience', status: 'confirmed', value: '通用' },
      ],
      skus: [{ skuId: 'sku-e2e-black', name: '黑色', specs: { 颜色: '黑色' }, imagePath: fixturePath }],
      skuClassificationDecisions: [{ skuId: 'sku-e2e-black', categoryId: 'standard', attributeValues: { color: '黑色', size: '均码' } }],
      logistics: { dispatchTime: '48小时内', dispatchLocation: '杭州', deliveryMethod: '快递', returnService: '七天无理由' },
    }],
  })
  revision = nextRevision(planned, revision)
  assert.equal(planned.deliverySummary.productCount, 1)
  assert.equal(planned.deliverySummary.skuCount, 1)
  assert.ok(planned.delivery.products[0].imagePlan.items.length >= 2)
  assert.ok(planned.delivery.products[0].copy.strategy.titleCandidates.length > 0)

  const started = await call('start_agent_production', { taskId, expectedRevision: revision })
  revision = nextRevision(started, revision)

  const completed = await call('complete_agent_production', { taskId, expectedRevision: revision })
  revision = nextRevision(completed, revision)

  const reviewed = await call('review_agent_assets', { taskId, expectedRevision: revision })
  revision = nextRevision(reviewed, revision)
  assert.equal(reviewed.reviewStatus ?? reviewed.review?.status ?? reviewed.status, 'passed', 'asset review did not pass')

  const readiness = await call('evaluate_agent_publish_readiness', { taskId, expectedRevision: revision })
  revision = nextRevision(readiness, revision)
  assert.equal(readiness.readiness.status, 'publish-ready')

  const packaged = await call('package_agent_assets', { taskId, expectedRevision: revision })
  revision = nextRevision(packaged, revision)

  const finalState = await store.load(taskId)
  assert.equal(finalState.phase, 'completed')
  assert.equal(finalState.assets.length, finalState.delivery.products[0].imagePlan.items.length)
  assert.ok(finalState.packagePath && existsSync(finalState.packagePath), 'package was not written')
  assert.equal(lstatSync(finalState.packagePath).isDirectory(), true, 'final delivery must be an openable folder')
  assert.equal(finalState.packageManifest.packageFormat, 'complete-v1')
  const verifiedPackage = await verifyAgentPackagePath(finalState, finalState.packagePath, finalState.packageManifest.createdAt, undefined, true)
  assert.equal(verifiedPackage.kind, 'directory')
  assert.equal(verifiedPackage.hash, finalState.packageManifest.packageHash)
  await verifyAgentPackageArtifacts(finalState, finalState.packageManifest.artifacts, finalState.packageManifest.createdAt)
  const packageMembers = [...verifiedPackage.memberNames].sort()
  assert.equal(packageMembers.length, finalState.assets.length + (finalState.productionRun?.sourceImages.length ?? 0) + 8, 'folder must contain every planned image, sources, evidence, preview and manifests')
  assert.ok(packageMembers.includes('delivery.json'))
  assert.ok(packageMembers.includes('copy.json'))
  assert.ok(packageMembers.includes('review.json'))
  assert.ok(packageMembers.includes('source-manifest.json'))
  assert.ok(packageMembers.includes('provider-usage.json'))
  assert.ok(packageMembers.includes('preview/contact-sheet.jpg'))
  assert.ok(packageMembers.some((name) => name.startsWith('sources/')))
  assert.deepEqual(JSON.parse(readFileSync(join(finalState.packagePath, 'delivery.json'), 'utf8')), finalState.delivery)
  const packagedContents = JSON.parse(readFileSync(join(finalState.packagePath, 'package-contents.json'), 'utf8'))
  assert.equal(packagedContents.deliveryHash, agentDeliveryHash(finalState.delivery))
  const assetHashes = finalState.assets.map((asset) => ({ id: asset.assetId, path: asset.path, sha256: sha256(readFileSync(asset.path)) }))
  const result = {
    ok: true,
    runRoot,
    taskId,
    sourcePreparation: { originalFixturePath, originalHash: 'ed5d12b03aebeaa97d1b4ac31edc06a9b436bde964ff76f7ea2ba7588a0e0fcd', normalizedPath: fixturePath, normalizedHash: preparedSource.hash },
    finalRevision: finalState.revision,
    phase: finalState.phase,
    selectedDirections: finalState.selectedDirections,
    deliverySummary: planned.deliverySummary,
    delivery: finalState.delivery,
    deliveryHash: agentDeliveryHash(finalState.delivery),
    packageMembers,
    assetHashes,
    packagePath: finalState.packagePath,
    packageSha256: verifiedPackage.hash,
    outputFiles: readdirSync(outputDirectory, { recursive: true }).sort(),
    askedQuestions: asked.map((request) => request.questions.map((item) => item.id)),
    comfyPromptRequests,
    transcript,
  }
  writeFileSync(join(runRoot, 'e2e-result.json'), JSON.stringify(result, null, 2) + '\n')
  writeFileSync(join(hostRoot, '.e2e', 'latest-path.txt'), runRoot + '\n')
  console.log('[E2E] PASS', JSON.stringify({ taskId, packagePath: finalState.packagePath, runRoot }))
} catch (error) {
  const failure = {
    ok: false,
    runRoot,
    error: error instanceof Error ? error.stack || error.message : String(error),
    comfyPromptRequests,
    transcript,
  }
  writeFileSync(join(runRoot, 'e2e-result.json'), JSON.stringify(failure, null, 2) + '\n')
  console.error('[E2E] FAIL', failure.error)
  process.exitCode = 1
} finally {
  controller.abort()
  try {
    await dispose()
  } finally {
    globalThis.fetch = nativeFetch
  }
}
