import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { buildSalesStrategy, getCategoryProfile } from 'dsh-xxj-design'
import { createAgentHostTools } from '../host.js'
import { permissiveObjectInfo } from './comfy-object-info-fixture.mjs'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))

const expectedNames = [
  'intake_agent_images',
  'group_agent_images',
  'delete_agent_task',
  'update_agent_requirements',
  'analyze_agent_products',
  'propose_agent_skus',
  'confirm_agent_skus',
  'sample_agent_directions',
  'plan_agent_delivery',
  'ask_agent_user_once',
  'submit_agent_user_answers',
  'start_agent_production',
  'complete_agent_production',
  'review_agent_assets',
  'evaluate_agent_publish_readiness',
  'package_agent_assets',
]

async function productPng(width, height, background) {
  const productWidth = Math.max(2, Math.round(width / 2))
  const productHeight = Math.max(2, Math.round(height * 0.58))
  const product = await sharp({ create: { width: productWidth, height: productHeight, channels: 3, background: '#202124' } }).png().toBuffer()
  return sharp({ create: { width, height, channels: 3, background } })
    .composite([{ input: product, left: Math.floor((width - productWidth) / 2), top: Math.floor(height * 0.21) }])
    .removeAlpha()
    .png()
    .toBuffer()
}

test('host review-revision E2E archives failed assets, restarts a new attempt, and packages the confirmed matrix', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-sku-e2e-'))
  const value = {
    stateDirectory: join(root, 'state'),
    outputDirectory: join(root, 'output'),
    packageDirectory: join(root, 'packages'),
    storageKey: 'host-sku-e2e-storage-key-with-at-least-32-chars',
    allowedSourceRoots: [join(root, 'fixtures')],
    productUnderstandingMode: 'dsh-llm',
    workflowPath,
  }
  const nativeFetch = globalThis.fetch
  let definitions
  t.after(async () => {
    globalThis.fetch = nativeFetch
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  })

  mkdirSync(value.allowedSourceRoots[0], { recursive: true })
  mkdirSync(value.outputDirectory, { recursive: true })
  const sourcePaths = [join(value.allowedSourceRoots[0], 'source-a.png')]
  const sourceBytes = await Promise.all([productPng(32, 32, '#ffffff')])
  sourcePaths.forEach((path, index) => writeFileSync(path, sourceBytes[index]))

  const executionSettings = {
    mode: 'mixed',
    selectedProvider: 'openai-compat',
    comfyBaseUrl: 'http://127.0.0.1:8188',
    workflowPath,
    workflowId: 'product-fidelity-v1',
    cloudBaseUrl: 'https://cloud.invalid/v1',
    cloudModel: 'image-test-model',
    cloudSecretRef: 'dsh-xxj-design/cloud-api-key',
    cloudGrant: true,
    fallbackPolicy: 'pause',
    features: { cloudEnhancement: true },
  }
  const productionIdempotencyKeys = []
  let cloudGenerationCount = 0
  const guiService = {
    getExecutionSettings: async () => executionSettings,
    createCloudProvider: async (outputDirectory) => ({
      id: 'openai-compat',
      capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: false, costPerImage: 1, costPerImageCny: 1 },
      healthcheck: async () => ({ ok: true }),
      generate: async (request) => {
        const spec = request.assetSpec
        const width = spec.width || 1024
        const height = spec.height || 1024
        const outputPath = join(outputDirectory, 'cloud-' + spec.id + '.png')
        mkdirSync(outputDirectory, { recursive: true })
        cloudGenerationCount += 1
        productionIdempotencyKeys.push(request.idempotencyKey)
        if (cloudGenerationCount === 1) {
          writeFileSync(outputPath, await sharp({ create: { width, height, channels: 3, background: '#ffffff' } }).png().toBuffer())
          return { assetId: spec.id, providerId: 'openai-compat', outputPaths: [outputPath], editableLayers: [], usage: { attempts: 1, successes: 1, cloudCalls: 1 }, warnings: [], model: 'image-test-model' }
        }
        const productWidth = Math.round(width * 0.65)
        const productHeight = Math.round(height * 0.65)
        const left = Math.round((width - productWidth) / 2)
        const top = Math.round(height * 0.08)
        const productPixels = await sharp({ create: { width: productWidth, height: productHeight, channels: 4, background: { r: 34, g: 42, b: 53, alpha: 255 } } }).png().toBuffer()
        const product = await sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
          .composite([{ input: productPixels, left, top }])
          .png().toBuffer()
        const background = spec.role === 'white-background' ? '#ffffff' : '#eef1f6'
        const layers = []
        if (spec.role !== 'white-background') {
          layers.push({ input: await sharp({ create: { width: Math.round(productWidth * 1.4), height: Math.round(productHeight * 0.18), channels: 4, background: '#9aa4b2' } }).png().toBuffer(), left: Math.max(0, left - Math.round(productWidth * 0.2)), top: top + productHeight })
        }
        layers.push({ input: product, left: 0, top: 0 })
        writeFileSync(join(outputDirectory, spec.id + '-product-layer.png'), product)
        writeFileSync(outputPath, await sharp({ create: { width, height, channels: 3, background } }).composite(layers).png().toBuffer())
        return { assetId: spec.id, providerId: 'openai-compat', outputPaths: [outputPath], editableLayers: [], usage: { attempts: 1, successes: 1, cloudCalls: 1 }, warnings: [], model: 'image-test-model' }
      },
    }),
  }
  definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, { ...value, getGuiService: () => guiService })
  assert.deepEqual(definitions.map((definition) => definition.name), expectedNames)
  assert.equal(definitions.length, 16)
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))

  const intake = await byName.get('intake_agent_images').execute({
    images: [{ id: 'source-a', path: sourcePaths[0] }],
  }, {})
  assert.equal(intake.phase, 'intake')
  const grouped = await byName.get('group_agent_images').execute({
    taskId: intake.taskId,
    expectedRevision: intake.revision,
    groups: [{ productId: 'product-1', sourceImageIds: ['source-a'], primaryImageId: 'source-a' }],
  }, {})
  assert.equal(grouped.phase, 'analysis')
  // The user authorizes cloud generation with a budget; without it the host stays local.
  const withRequirements = await byName.get('update_agent_requirements').execute({
    taskId: grouped.taskId,
    expectedRevision: grouped.revision,
    requirements: {
      platform: 'taobao', audience: 'buyers', brandTone: 'clear', scenes: ['product page'],
      priceBand: 'mid', intendedUse: 'listing', restrictions: [],
      authorization: { cloudProcessing: true, budgetCny: 10, privacyAcknowledged: true }, assumptions: [],
    },
  }, {})
  assert.equal(withRequirements.phase, 'analysis')
  const analyzed = await byName.get('analyze_agent_products').execute({
    taskId: withRequirements.taskId,
    expectedRevision: withRequirements.revision,
  }, {})
  assert.equal(analyzed.phase, 'sku-confirmation')
  assert.equal(analyzed.nextAction, 'confirm-product-skus')
  assert.equal(analyzed.productAnalyses.length, 1)

  const proposed = await byName.get('propose_agent_skus').execute({
    taskId: analyzed.taskId,
    expectedRevision: analyzed.revision,
    productId: 'product-1',
  }, {})
  assert.equal(proposed.phase, 'sku-confirmation')
  assert.equal(proposed.plan.status, 'pending')
  assert.equal(proposed.plan.candidates.length, 1)
  assert.ok(proposed.plan.candidates.every((candidate) => candidate.status === 'pending'))

  const categoryProfile = getCategoryProfile('accessory')
  const decisions = proposed.plan.candidates.map((candidate, index) => index === 0
    ? {
        candidateKey: candidate.candidateKey,
        action: 'confirm',
        sourceImageId: candidate.proposedSourceImageIds[0],
        specs: { color: '黑色', size: '均码' },
        categoryId: categoryProfile.publishSchema.skuClassification.categories[0]?.id,
        attributeValues: { color: '黑色', size: '均码' },
      }
    : { candidateKey: candidate.candidateKey, action: 'reject', reason: 'E2E confirms one source-mapped SKU' })
  const confirmed = await byName.get('confirm_agent_skus').execute({
    taskId: proposed.taskId,
    expectedRevision: proposed.revision,
    productId: 'product-1',
    confirmationRevision: 1,
    decisions,
  }, {})
  assert.equal(confirmed.phase, 'direction-sampling')
  assert.equal(confirmed.plan.status, 'confirmed')
  assert.equal(confirmed.plan.confirmationRevision, 1)
  assert.equal(confirmed.plan.records.length, 1)
  assert.equal(confirmed.nextAction, 'generate-three-real-direction-samples')

  // Keep the source geometry while varying only the near-white background so
  // the production scorer sees three distinct, high-fidelity real samples.
  const directionOutputs = await Promise.all(['#ffffff', '#fefefe', '#fdfdfd'].map((background) => productPng(32, 32, background)))
  let directionViewIndex = 0
  let promptIndex = 0
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/system_stats') return Response.json({ system: { comfyui_version: 'test' }, devices: [] })
    if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
    if (url.pathname === '/prompt') {
      promptIndex += 1
      return Response.json({ prompt_id: 'host-sku-e2e-' + promptIndex })
    }
    if (url.pathname.startsWith('/history/host-sku-e2e-')) {
      return Response.json({ [url.pathname.slice('/history/'.length)]: { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'direction.png', subfolder: '', type: 'output' }] } } } })
    }
    if (url.pathname === '/view') {
      const output = directionOutputs[Math.min(directionViewIndex++, directionOutputs.length - 1)]
      return new Response(new Uint8Array(output), { headers: { 'content-type': 'image/png' } })
    }
    throw new Error('Unexpected route: ' + url.pathname)
  }

  const sampled = await byName.get('sample_agent_directions').execute({
    taskId: confirmed.taskId,
    expectedRevision: confirmed.revision,
    productId: 'product-1',
  }, {})
  assert.equal(sampled.phase, 'direction-selection')
  assert.equal(sampled.selectedDirection.status, 'selected')
  assert.equal(sampled.nextAction, 'start-production')

  const deliveryUserFact = { key: 'product_type', value: '发夹', source: 'user', confidence: 'high', evidenceRefs: ['user:e2e'], requiresUserConfirmation: false }
  const selectedTitleCandidateId = buildSalesStrategy({
    ...analyzed.productAnalyses[0],
    facts: [...analyzed.productAnalyses[0].facts, deliveryUserFact],
  }, categoryProfile).titleCandidates[0].id
  const planned = await byName.get('plan_agent_delivery').execute({
    taskId: sampled.taskId,
    expectedRevision: sampled.revision,
    products: [{
      productId: 'product-1',
      selectedTitleCandidateId,
      userFacts: [deliveryUserFact],
      attributeDecisions: [
        { key: 'brand', status: 'confirmed', value: '示例品牌' },
        { key: 'material', status: 'confirmed', value: '合金' },
        { key: 'color', status: 'confirmed', value: '黑色' },
        { key: 'size', status: 'confirmed', value: '均码' },
        { key: 'audience', status: 'confirmed', value: '通用' },
      ],
      logistics: { dispatchTime: '48小时内', dispatchLocation: '杭州', deliveryMethod: '快递', returnService: '七天无理由' },
    }],
  }, {})
  assert.equal(planned.phase, 'direction-selection')
  assert.equal(planned.nextAction, 'start-production')
  assert.equal(planned.deliverySummary.skuCount, 1)
  assert.deepEqual(planned.delivery.products[0].specifications.skuMatrix, confirmed.plan.matrix)

  const started = await byName.get('start_agent_production').execute({
    taskId: planned.taskId,
    expectedRevision: planned.revision,
  }, {})
  assert.equal(started.phase, 'production')
  assert.equal(started.productionAttempt, 1)
  assert.equal(started.deliverySummary.skuCount, 1)
  const completed = await byName.get('complete_agent_production').execute({
    taskId: started.taskId,
    expectedRevision: started.revision,
  }, {})
  assert.equal(completed.phase, 'review')
  assert.equal(completed.productionAttempt, 1)
  assert.equal(completed.deliverySummary.skuCount, 1)
  // D5: delivered assets are appended to the local appearance ledger.
  const ledgerPath = join(value.outputDirectory, 'appearance-ledger.jsonl')
  assert.equal(existsSync(ledgerPath), true, 'completed production must write the appearance ledger')
  const ledgerEntries = readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  assert.ok(ledgerEntries.length >= 1)
  assert.equal(ledgerEntries[0].taskId, completed.taskId)
  assert.ok(Array.isArray(ledgerEntries[0].fingerprint.palette) && ledgerEntries[0].fingerprint.palette.length >= 1)
  const reviewed = await byName.get('review_agent_assets').execute({
    taskId: completed.taskId,
    expectedRevision: completed.revision,
  }, {})
  assert.equal(reviewed.phase, 'failed')
  assert.equal(reviewed.reviewStatus, 'failed')
  const reviewedState = await definitions.taskStore.load(reviewed.taskId)
  assert.equal(reviewedState.failure?.code, 'review-failed')
  assert.equal(reviewed.productionAttempt, 1)
  assert.equal(reviewed.attempts.length, 0)
  const firstAttemptDirectory = join(value.outputDirectory, 'production', planned.taskId, 'assets')
  assert.ok(readdirSync(firstAttemptDirectory).length > 0)

  const restarted = await byName.get('start_agent_production').execute({
    taskId: reviewed.taskId,
    expectedRevision: reviewed.revision,
  }, {})
  assert.equal(restarted.phase, 'production')
  assert.equal(restarted.productionAttempt, 2)
  assert.equal(restarted.attempts.length, 1)
  assert.equal(restarted.attempts[0].productionAttempt, 1)
  assert.equal(restarted.attempts[0].review.status, 'failed')
  const recompleted = await byName.get('complete_agent_production').execute({
    taskId: restarted.taskId,
    expectedRevision: restarted.revision,
  }, {})
  assert.equal(recompleted.phase, 'review')
  assert.equal(recompleted.productionAttempt, 2)
  const rereviewed = await byName.get('review_agent_assets').execute({
    taskId: recompleted.taskId,
    expectedRevision: recompleted.revision,
  }, {})
  assert.equal(rereviewed.phase, 'packaging')
  assert.equal(rereviewed.productionAttempt, 2)
  assert.equal(rereviewed.attempts.length, 1)
  const secondAttemptDirectory = join(value.outputDirectory, 'production', planned.taskId, 'attempts', '2', 'assets')
  assert.ok(readdirSync(secondAttemptDirectory).length > 0)
  assert.ok(readdirSync(firstAttemptDirectory).length > 0, 'restart must preserve the failed attempt assets')
  const plannedItems = planned.delivery.products[0].imagePlan.items
  // White-background assets are rendered locally by Sharp and never reach the
  // ComfyUI provider, so only the generated roles carry production idempotency keys.
  const generatedItems = plannedItems.filter((item) => item.role !== 'white-background')
  const firstAttemptKeys = productionIdempotencyKeys.slice(0, generatedItems.length)
  const secondAttemptKeys = productionIdempotencyKeys.slice(generatedItems.length)
  assert.deepEqual(firstAttemptKeys, generatedItems.map((item) => `agent-production:${planned.taskId}:1:${item.id}`))
  assert.deepEqual(secondAttemptKeys, generatedItems.map((item) => `agent-production:${planned.taskId}:2:${item.id}`))
  assert.equal(new Set(firstAttemptKeys).size, generatedItems.length)
  assert.equal(new Set(secondAttemptKeys).size, generatedItems.length)

  const readiness = await byName.get('evaluate_agent_publish_readiness').execute({
    taskId: rereviewed.taskId,
    expectedRevision: rereviewed.revision,
  }, {})
  assert.equal(readiness.readiness.status, 'publish-ready')
  assert.equal(readiness.productionAttempt, 2)
  const packaged = await byName.get('package_agent_assets').execute({
    taskId: readiness.taskId,
    expectedRevision: readiness.revision,
  }, {})
  assert.equal(packaged.phase, 'completed')
  assert.equal(packaged.nextAction, 'none')
  assert.equal(packaged.packageFormat, 'complete-v1')
  assert.equal(packaged.packageArtifacts.directory.path, packaged.packagePath)
  assert.equal(packaged.packageArtifacts.directory.treeHash, packaged.packageHash)
  assert.ok(existsSync(packaged.packageArtifacts.directory.path))
  assert.equal(existsSync(packaged.packagePath + '.zip'), false)
  assert.equal(packaged.packageArtifacts.previews[0].kind, 'contact-sheet')
  assert.deepEqual(packaged.packageArtifacts.evidence.map((entry) => entry.kind).sort(), ['copy', 'provider-usage', 'review', 'sources'])
  assert.match(packaged.packageContentsHash, /^[a-f0-9]{64}$/)
  assert.equal(packaged.deliverySummary.skuCount, 1)
  assert.deepEqual(packaged.delivery.products[0].specifications.skuMatrix, confirmed.plan.matrix)
  assert.deepEqual(
    JSON.parse(readFileSync(join(packaged.packagePath, 'sku-matrix.json'), 'utf8')),
    { contractVersion: 1, products: [{ productId: 'product-1', matrix: confirmed.plan.matrix }] },
  )

  const completedPeek = await definitions.taskStore.peek(analyzed.taskId)
  assert.equal(completedPeek.phase, 'completed')
  assert.equal(completedPeek.learningReceipt.status, 'applied')

  definitions.close()
  definitions = undefined
  for (const suffix of ['', '-wal', '-shm']) rmSync(join(value.stateDirectory, 'agent-learning.sqlite') + suffix, { force: true })
  definitions = createAgentHostTools({}, value)
  await assert.rejects(
    definitions.taskStore.peek(analyzed.taskId),
    /Completed agent task is missing an applied learning receipt|learning evidence is missing or not applied/,
  )
})

test('host SKU confirmation confirms the first candidate and explicitly rejects the rest', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-sku-reject-'))
  const value = {
    stateDirectory: join(root, 'state'),
    outputDirectory: join(root, 'output'),
    packageDirectory: join(root, 'packages'),
    storageKey: 'host-sku-reject-storage-key-with-at-least-32-chars',
    allowedSourceRoots: [join(root, 'fixtures')],
  }
  let definitions
  t.after(() => {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  })
  mkdirSync(value.allowedSourceRoots[0], { recursive: true })
  mkdirSync(value.outputDirectory, { recursive: true })
  const sourcePaths = ['source-a.png', 'source-b.png'].map((name) => join(value.allowedSourceRoots[0], name))
  const sourceBytes = await Promise.all([productPng(32, 32, '#ffffff'), productPng(32, 32, '#f4f5f6')])
  sourcePaths.forEach((path, index) => writeFileSync(path, sourceBytes[index]))
  definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, value)
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const intake = await byName.get('intake_agent_images').execute({
    images: [
      { id: 'source-a', path: sourcePaths[0] },
      { id: 'source-b', path: sourcePaths[1] },
    ],
  }, {})
  const grouped = await byName.get('group_agent_images').execute({
    taskId: intake.taskId,
    expectedRevision: intake.revision,
    groups: [{ productId: 'product-1', sourceImageIds: ['source-a', 'source-b'], primaryImageId: 'source-a' }],
  }, {})
  const analyzed = await byName.get('analyze_agent_products').execute({ taskId: grouped.taskId, expectedRevision: grouped.revision }, {})
  const proposed = await byName.get('propose_agent_skus').execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'product-1' }, {})
  assert.equal(proposed.plan.status, 'pending')
  assert.equal(proposed.plan.candidates.length, 2)
  const categoryProfile = getCategoryProfile('accessory')
  const decisions = proposed.plan.candidates.map((candidate, index) => index === 0
    ? {
        candidateKey: candidate.candidateKey,
        action: 'confirm',
        sourceImageId: candidate.proposedSourceImageIds[0],
        specs: { color: '黑色', size: '均码' },
        categoryId: categoryProfile.publishSchema.skuClassification.categories[0]?.id,
        attributeValues: { color: '黑色', size: '均码' },
      }
    : { candidateKey: candidate.candidateKey, action: 'reject', reason: 'explicitly rejected by fixture' })
  const confirmed = await byName.get('confirm_agent_skus').execute({
    taskId: proposed.taskId,
    expectedRevision: proposed.revision,
    productId: 'product-1',
    confirmationRevision: 1,
    decisions,
  }, {})
  assert.equal(confirmed.plan.status, 'confirmed')
  assert.deepEqual(confirmed.plan.candidates.map((candidate) => candidate.status), ['confirmed', 'rejected'])
  assert.equal(confirmed.plan.records.length, 1)
  assert.equal(confirmed.plan.records[0].sourceImageId, 'source-a')
})
