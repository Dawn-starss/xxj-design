import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import {
  FileAgentTaskStateAnchor,
  FileAgentTaskStateStore,
  ProviderGenerationError,
  buildAgentDeliveryContract,
  createAgentTaskState,
  getCategoryProfile,
  loadComfyWorkflow,
  sha256,
  stableJson,
  tools as agentTools,
  transitionAgentTask,
} from 'dsh-xxj-design'
import { createAgentHostBackend } from '../host.js'
import { permissiveObjectInfo } from './comfy-object-info-fixture.mjs'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
const now = '2026-12-04T00:00:00.000Z'

function config() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-mixed-production-'))
  return {
    root,
    value: {
      stateDirectory: join(root, 'state'),
      outputDirectory: join(root, 'output'),
      packageDirectory: join(root, 'packages'),
      storageKey: 'mixed-production-storage-key-with-at-least-32-chars',
      allowedSourceRoots: [join(root, 'fixtures')],
    },
  }
}

async function seedSampledTask(value, options = {}) {
  const authorization = options.authorization ?? { cloudProcessing: true, budgetCny: 10, privacyAcknowledged: true }
  mkdirSync(value.allowedSourceRoots[0], { recursive: true })
  mkdirSync(value.outputDirectory, { recursive: true })
  const sourcePath = join(value.allowedSourceRoots[0], 'source.png')
  const sourceBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } })
    .composite([{ input: await sharp({ create: { width: 16, height: 20, channels: 3, background: '#202124' } }).png().toBuffer(), left: 8, top: 6 }])
    .removeAlpha().png().toBuffer()
  writeFileSync(sourcePath, sourceBytes)
  const source = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey: value.storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }] }, now, { storageKey: value.storageKey })
  // Mixed production may only reach the cloud when the user's own requirements authorize it.
  const authorized = transitionAgentTask(grouped, { type: 'requirements-updated', requirements: { platform: 'taobao', audience: 'buyers', brandTone: 'clear', scenes: ['product page'], priceBand: 'mid', intendedUse: 'listing', restrictions: [], authorization, assumptions: [] } }, now, { storageKey: value.storageKey })
  const analyzed = transitionAgentTask(authorized, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey: value.storageKey })
  const anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
  const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await store.save(authorized)
  await store.save(analyzed)
  const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
  const workflow = await loadComfyWorkflow(workflowPath)
  const workflowHash = sha256(stableJson(workflow))
  let sequence = 0
  const sampleProvider = {
    id: 'comfyui',
    capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
    healthcheck: async () => ({ ok: true }),
    generate: async (request) => {
      sequence += 1
      mkdirSync(join(value.outputDirectory, 'samples'), { recursive: true })
      const outputPath = join(value.outputDirectory, 'samples', 'raw-sample-' + sequence + '.png')
      const background = sequence === 1 ? '#d8c3a5' : sequence === 2 ? '#eeeeee' : '#c7d3cc'
      writeFileSync(outputPath, await sharp({ create: { width: 48, height: 48, channels: 3, background } })
        .composite([{ input: await sharp({ create: { width: 24, height: 28, channels: 3, background: '#202124' } }).png().toBuffer(), left: 12, top: 10 }])
        .removeAlpha().png().toBuffer())
      return {
        assetId: request.assetSpec.id,
        providerId: 'comfyui',
        workflowId: workflow.meta.id,
        seed: request.seed,
        outputPaths: [outputPath],
        editableLayers: [],
        usage: { attempts: 1, successes: 1, cloudCalls: 0 },
        warnings: [],
        provenance: { inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))), promptVersion: workflow.meta.id, createdAt: now, executionId: 'sample-' + sequence, requestHash: sha256(stableJson(request)), workflowHash, endpointOrigin: 'http://127.0.0.1:8188' },
      }
    },
  }
  const sampleTools = agentTools.createAgentDirectionSampleTools({ stateDirectory: value.stateDirectory, storageKey: value.storageKey, anchor, provider: sampleProvider, workflowPath, outputDirectory: join(value.outputDirectory, 'samples'), providerOutputRoot: join(value.outputDirectory, 'samples'), now: () => now })
  const skuTools = agentTools.createAgentSkuTools({ stateDirectory: value.stateDirectory, storageKey: value.storageKey, anchor, now: () => now })
  const proposed = await skuTools.proposeAgentSkus.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'product-1' })
  const candidate = proposed.plan.candidates[0]
  const categoryProfile = getCategoryProfile('accessory')
  const confirmed = await skuTools.confirmAgentSkus.execute({
    taskId: analyzed.taskId,
    expectedRevision: proposed.revision,
    productId: 'product-1',
    confirmationRevision: 1,
    decisions: [{
      candidateKey: candidate.candidateKey,
      action: 'confirm',
      sourceImageId: candidate.proposedSourceImageIds[0],
      specs: { color: '黑色', size: '均码' },
      categoryId: categoryProfile.publishSchema.skuClassification.categories[0]?.id,
      attributeValues: { color: '黑色', size: '均码' },
    }],
  })
  const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: confirmed.revision, productId: 'product-1' })
  try {
    const current = await store.load(analyzed.taskId)
    // Exercise cloud-budget compatibility for a signed pre-Qwen task contract.
    const legacyDelivery = buildAgentDeliveryContract({
      createdAt: now,
      groups: current.groups,
      sourceImages: current.sourceImages,
      productAnalyses: current.productAnalyses,
      categoryProfile: current.categoryProfile,
      selectedDirections: current.selectedDirections,
      skuPlans: current.skuPlans,
      productInputs: [{ productId: 'product-1' }],
      directionCandidates: current.directionCandidates,
    })
    for (const product of legacyDelivery.products) {
      for (const item of product.imagePlan.items) {
        if (item.processingRoute === 'direct-reference-image') {
          delete item.processingRoute
          delete item.workflowId
        }
      }
    }
    const legacy = transitionAgentTask(current, { type: 'delivery-planned', delivery: legacyDelivery }, now, { storageKey: value.storageKey })
    await store.save(legacy)
    return { anchor, store, sampled: legacy, taskId: analyzed.taskId, workflow, workflowPath }
  } catch (error) {
    anchor.close()
    throw error
  }
}

function executionSettings(workflow, workflowPath, fallbackPolicy) {
  return {
    mode: 'mixed',
    selectedProvider: 'openai-compat',
    comfyBaseUrl: 'http://127.0.0.1:8188',
    workflowPath,
    workflow,
    workflowId: workflow.meta.id,
    cloudBaseUrl: 'https://cloud.invalid/v1',
    cloudModel: 'image-test-model',
    cloudSecretRef: 'dsh-xxj-design/cloud-api-key',
    cloudGrant: true,
    fallbackPolicy,
    features: { cloudEnhancement: true },
  }
}

async function completeWithCloud({ value, seeded, fallbackPolicy, cloudFails, cloudPreflightFails = false, cloudConstructionFails = false, costPerImageCny = 1, actualCostCny, cancelDuringPrompt = false, polish = false }) {
  const nativeFetch = globalThis.fetch
  let localCalls = 0
  let cloudCalls = 0
  let cloudConstructionCalls = 0
  let requestedDimensions
  let promptIndex = 0
  let polishReviewCalls = 0
  let polishReviewRequestText = ''
  let definitions
  const controller = new AbortController()
  try {
    const settings = executionSettings(seeded.workflow, seeded.workflowPath, fallbackPolicy)
    const guiService = {
      getExecutionSettings: async () => settings,
      createCloudProvider: async (outputDirectory) => {
        cloudConstructionCalls += 1
        if (cloudConstructionFails) throw new Error('injected-cloud-construction-failure')
        return {
          id: 'openai-compat',
          capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: false, costPerImage: 1, ...(costPerImageCny === null ? {} : { costPerImageCny }) },
          healthcheck: async () => ({ ok: true }),
          generate: async (request) => {
            if (cloudPreflightFails) throw new ProviderGenerationError('injected-cloud-preflight-failure', { attempts: 0, cloudCalls: 0 })
            cloudCalls += 1
            assert.equal(request.providerId, 'openai-compat')
            assert.equal(request.budget.allowCloud, true)
            assert.equal(request.budget.maxCloudCalls, 1)
            assert.equal(request.privacy.allowUpload, true)
            requestedDimensions = { width: request.assetSpec.width, height: request.assetSpec.height }
            if (cloudFails) throw new Error('injected-cloud-failure')
            const outputPath = join(outputDirectory, request.assetSpec.id + '.png')
            mkdirSync(outputDirectory, { recursive: true })
            writeFileSync(outputPath, await sharp({ create: { width: request.assetSpec.width, height: request.assetSpec.height, channels: 3, background: '#b8c4d8' } }).png().toBuffer())
            return { assetId: request.assetSpec.id, providerId: 'openai-compat', outputPaths: [outputPath], editableLayers: [], usage: { attempts: 1, successes: 1, cloudCalls: 1, ...(actualCostCny === undefined ? {} : { actualCostCny }) }, warnings: [], model: 'image-test-model' }
          },
        }
      },
    }
    globalThis.fetch = async (input) => {
      localCalls += 1
      const url = new URL(String(input))
      if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
      if (url.pathname === '/prompt') return Response.json({ prompt_id: 'production-prompt-' + (++promptIndex) })
      if (url.pathname.startsWith('/history/production-prompt-')) {
        const promptId = url.pathname.slice('/history/'.length)
        return Response.json({ [promptId]: { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: promptId + '.png', subfolder: '', type: 'output' }] } } } })
      }
      if (url.pathname === '/view') return new Response(new Uint8Array(await sharp({ create: { width: requestedDimensions?.width || 1024, height: requestedDimensions?.height || 1024, channels: 3, background: '#b8c4d8' } }).png().toBuffer()), { headers: { 'content-type': 'image/png' } })
      throw new Error('Unexpected route: ' + url.pathname)
    }
    const ctx = {
      userQuestions: { ask: async () => ({ answers: [] }) },
      attachments: { saveImage: async () => ({ attachmentId: 'mixed-source-attachment' }) },
      llm: {
        resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
        prepareCall: async () => ({
          inputModalities: ['text', 'image'],
          async *stream(request) {
            yield { type: 'text-delta', text: JSON.stringify({
              positivePrompt: '中文自然语言描述柔和光线与稳定构图。',
              negativePrompt: '不得改变商品外形、比例、颜色、结构、配件和细节，不得添加文字、Logo、水印或额外商品。',
              sceneBrief: '简洁商品页场景', lightingBrief: '柔和自然光', compositionBrief: '商品主体完整居中',
              colorBrief: '保持原图颜色', controlHints: [], reasoningSummary: '保持商品真实性',
            }) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      },
    }
    if (cancelDuringPrompt) {
      ctx.llm = {
        resolveModelInfo: async () => ({ inputModalities: ['text'] }),
        prepareCall: async () => {
          controller.abort(new DOMException('injected-prompt-cancellation', 'AbortError'))
          throw controller.signal.reason
        },
      }
    }
    if (polish) {
      ctx.attachments = { saveImage: async () => ({ attachmentId: 'polish-image' }) }
      ctx.llm = {
        resolveModelInfo: async () => ({ inputModalities: ['image', 'text'] }),
        prepareCall: async () => ({
          inputModalities: ['image', 'text'],
          async stream(request) {
            let reply
            if (request.purpose === 'qwen-image-2.1-visual-prompt') {
              reply = {
                positivePrompt: '中文自然语言描述柔和光线与稳定构图。',
                negativePrompt: '不得改变商品外形、比例、颜色、结构、配件和细节，不得添加文字、Logo、水印或额外商品。',
                sceneBrief: '简洁商品页场景', lightingBrief: '柔和自然光', compositionBrief: '商品主体完整居中',
                colorBrief: '保持原图颜色', controlHints: [], reasoningSummary: '保持商品真实性',
              }
            } else {
              reply = {}
              const reviewText = request.messages[0].content.find((part) => part.type === 'text').text
              if (reviewText.includes('请审这张商品页生成图')) {
                polishReviewCalls += 1
                polishReviewRequestText = reviewText
                const assetId = reviewText.match(/^资产：([^\r\n]+)$/m)?.[1]?.trim() ?? 'missing-asset-id'
                reply = { findings: polishReviewCalls === 1 ? [{ assetId, issue: '背景干扰', instruction: 'clean the background' }] : [] }
              }
            }
            return (async function * () {
              yield { type: 'text-delta', text: JSON.stringify(reply) }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }),
      }
    }
    definitions = createAgentHostBackend(ctx, { ...value, workflowPath: seeded.workflowPath, getGuiService: () => guiService })
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const current = await seeded.store.load(seeded.taskId)
    const started = current.phase === 'production' ? current : await byName.get('start_agent_production').execute({ taskId: seeded.taskId, expectedRevision: current.revision }, {})
    let result
    let error
    const exec = { signal: controller.signal, agent: { sessionId: 'mixed-test', model: { current: async () => ({ provider: 'test', model: 'test' }) } } }
    try { result = await byName.get('complete_agent_production').execute({ taskId: seeded.taskId, expectedRevision: started.revision }, exec) }
    catch (caught) { error = caught }
    const state = await seeded.store.load(seeded.taskId)
    return { result, error, state, localCalls, cloudCalls, cloudConstructionCalls, polishReviewCalls, polishReviewRequestText }
  } finally {
    globalThis.fetch = nativeFetch
    await definitions?.close()
  }
}

test('mixed production records cloud success and exact asset route evidence', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value)
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'pause', cloudFails: false })
    assert.equal(outcome.error, undefined)
    assert.equal(outcome.result.phase, 'review')
    const execution = outcome.state.productionRun.execution
    const cloudRoutes = execution.routes.filter((route) => route.attempts.includes('openai-compat'))
    assert.equal(outcome.cloudCalls, cloudRoutes.length)
    assert.ok(outcome.cloudCalls > 0)
    assert.equal(outcome.localCalls, 0)
    assert.equal(execution.mode, 'mixed')
    assert.equal(execution.primaryProvider, 'openai-compat')
    assert.equal(execution.routes.length, outcome.state.productionRun.assets.length)
    for (const route of cloudRoutes) {
      assert.deepEqual(route.attempts, ['openai-compat'])
      assert.equal(route.providerId, 'openai-compat')
      assert.equal(route.fallbackUsed, false)
      assert.equal(route.cloudCalls, 1)
      assert.equal(route.assetHash, outcome.state.productionRun.assets.find((asset) => asset.assetId === route.assetId).hash)
    }
    assert.equal(readdirSync(value.outputDirectory).some((name) => name.startsWith('.agent-production-staging-')), false)
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('mixed settings never call the cloud without the user authorizing it', async () => {
  const { root, value } = config()
  let seeded
  try {
    // The user said local-only in the requirements even though the execution settings ask
    // for mixed: the requirements win and no cloud provider is even constructed.
    seeded = await seedSampledTask(value, { authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true } })
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'pause', cloudFails: false })
    assert.equal(outcome.error, undefined)
    assert.equal(outcome.cloudCalls, 0)
    assert.equal(outcome.cloudConstructionCalls, 0, 'an unauthorized task must not construct a cloud provider')
    assert.equal(outcome.state.productionRun.execution.mode, 'local')
    assert.equal(outcome.state.productionRun.execution.primaryProvider, 'comfyui')
    assert.equal(outcome.state.productionRun.execution.routes.length, outcome.state.productionRun.assets.length)
    for (const route of outcome.state.productionRun.execution.routes) {
      assert.deepEqual(route.attempts, [route.providerId])
      assert.ok(['comfyui', 'sharp'].includes(route.providerId))
      assert.equal(route.cloudCalls, 0)
      assert.equal(route.assetHash, outcome.state.productionRun.assets.find((asset) => asset.assetId === route.assetId).hash)
    }
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('mixed production pauses without local fallback when cloud generation fails', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value)
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'pause', cloudFails: true })
    assert.match(String(outcome.error), /injected-cloud-failure/)
    assert.equal(outcome.cloudCalls, 1)
    assert.equal(outcome.localCalls, 0)
    assert.equal(outcome.state.phase, 'production')
    assert.equal(outcome.state.assets.length, 0)
    assert.equal(readdirSync(value.outputDirectory).some((name) => name.startsWith('.agent-production-staging-')), false)
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('mixed production records an authorized local fallback after cloud failure', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value)
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'local', cloudFails: true })
    assert.equal(outcome.error, undefined)
    assert.equal(outcome.result.phase, 'review')
    assert.ok(outcome.localCalls > 0)
    const execution = outcome.state.productionRun.execution
    const cloudRoutes = execution.routes.filter((route) => route.attempts.includes('openai-compat'))
    assert.equal(outcome.cloudCalls, cloudRoutes.length)
    assert.ok(cloudRoutes.length > 0)
    assert.ok(outcome.localCalls > 0)
    assert.equal(execution.routes.length, outcome.state.productionRun.assets.length)
    for (const route of execution.routes) {
      const asset = outcome.state.productionRun.assets.find((item) => item.assetId === route.assetId)
      assert.ok(asset)
      assert.equal(route.assetHash, asset.hash)
      if (route.providerId === 'sharp') {
        assert.deepEqual(route.attempts, ['sharp'])
        assert.equal(route.cloudCalls, 0)
        assert.equal(route.fallbackUsed, false)
        continue
      }
      assert.deepEqual(route.attempts, ['openai-compat', 'comfyui'])
      assert.equal(route.providerId, 'comfyui')
      assert.equal(route.fallbackUsed, true)
      assert.equal(route.cloudCalls, 1)
    }
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('mixed production uses authorized local fallback when cloud provider construction fails', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value)
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'local', cloudConstructionFails: true })
    assert.equal(outcome.error, undefined)
    assert.equal(outcome.result.phase, 'review')
    assert.equal(outcome.cloudConstructionCalls, 1)
    assert.equal(outcome.cloudCalls, 0)
    assert.ok(outcome.localCalls > 0)
    const execution = outcome.state.productionRun.execution
    const route = execution.routes[0]
    assert.equal(execution.mode, 'local')
    assert.equal(execution.primaryProvider, 'comfyui')
    assert.deepEqual(route.attempts, ['comfyui'])
    assert.equal(route.providerId, 'comfyui')
    assert.equal(route.fallbackUsed, false)
    assert.match(route.fallbackReason, /construction failed/)
    assert.equal(route.cloudCalls, 0)
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('mixed production blocks an unknown CNY price before any cloud request', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value)
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'pause', costPerImageCny: null })
    assert.match(String(outcome.error), /price|cost|CNY|人民币/i)
    assert.equal(outcome.cloudCalls, 0)
    assert.equal(outcome.localCalls, 0)
    assert.equal(outcome.state.phase, 'production')
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a cloud request cannot reserve more than the task CNY budget', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value, { authorization: { cloudProcessing: true, budgetCny: 0.01, privacyAcknowledged: true } })
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'pause', costPerImageCny: 1 })
    assert.match(String(outcome.error), /budget|预算/i)
    assert.equal(outcome.cloudCalls, 0)
    assert.equal(outcome.localCalls, 0)
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('budget exhaustion after a failed request survives a new Host instance', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value, { authorization: { cloudProcessing: true, budgetCny: 1, privacyAcknowledged: true } })
    const first = await completeWithCloud({ value, seeded, fallbackPolicy: 'pause', cloudFails: true })
    assert.match(String(first.error), /injected-cloud-failure/)
    assert.equal(first.cloudCalls, 1)
    const second = await completeWithCloud({ value, seeded, fallbackPolicy: 'pause', cloudFails: false })
    assert.match(String(second.error), /budget|预算/i)
    assert.equal(second.cloudCalls, 0)
    assert.equal(second.localCalls, 0)
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('unknown CNY pricing uses an authorized local fallback with zero cloud calls', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value)
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'local', costPerImageCny: null })
    assert.equal(outcome.error, undefined)
    assert.equal(outcome.cloudCalls, 0)
    assert.ok(outcome.localCalls > 0)
    assert.equal(outcome.state.productionRun.execution.mode, 'local')
    const route = outcome.state.productionRun.execution.routes[0]
    assert.deepEqual(route.attempts, ['comfyui'])
    assert.equal(route.cloudCalls, 0)
    assert.match(route.fallbackReason, /budget/)
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('polish regeneration shares the base task budget and recomputes final execution mode', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value, { authorization: { cloudProcessing: true, budgetCny: 1, privacyAcknowledged: true } })
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'local', polish: true })
    assert.equal(outcome.error, undefined)
    assert.equal(outcome.cloudCalls, 1, 'the base request consumed the whole cloud allowance')
    assert.ok(outcome.localCalls > 0, 'regeneration uses the authorized local fallback')
    assert.ok(outcome.polishReviewCalls > 0, 'the session vision adapter should review produced assets')
    assert.ok(outcome.state.polish, 'the polish loop should persist visual review evidence; review text: ' + outcome.polishReviewRequestText)
    assert.equal(outcome.state.polish.polishRounds, 2)
    assert.equal(outcome.state.polish.polishAccepted, true)
    assert.equal(outcome.state.productionRun.execution.mode, 'local')
    assert.equal(outcome.state.productionRun.execution.primaryProvider, 'comfyui')
    assert.deepEqual(outcome.state.productionRun.execution.routes[0].attempts, ['comfyui'])
    assert.equal(outcome.state.productionRun.execution.routes[0].cloudCalls, 0)
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('verified failure before a cloud request releases its reservation and records a local route', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value)
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'local', cloudPreflightFails: true })
    assert.equal(outcome.error, undefined)
    assert.equal(outcome.cloudCalls, 0)
    assert.ok(outcome.localCalls > 0)
    assert.equal(outcome.state.productionRun.execution.mode, 'local')
    assert.deepEqual(outcome.state.productionRun.execution.routes[0].attempts, ['comfyui'])
    const routes = outcome.state.productionRun.execution.routes
    const preflightFallbackRoutes = routes.filter((route) => route.fallbackReason === 'Cloud provider failed before any generation request')
    assert.ok(preflightFallbackRoutes.length > 0)
    const ledgerName = readdirSync(value.stateDirectory).find((name) => name.startsWith('cloud-budget-'))
    const ledger = JSON.parse(readFileSync(join(value.stateDirectory, ledgerName), 'utf8')).payload
    assert.equal(ledger.reservations.length, preflightFallbackRoutes.length)
    assert.ok(ledger.reservations.every((entry) => entry.status === 'settled' && entry.chargedMicros === '0'))
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('polish regeneration uses reconciled actual CNY costs from the task ledger', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value, { authorization: { cloudProcessing: true, budgetCny: 2.5, privacyAcknowledged: true } })
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'pause', actualCostCny: 0.4, polish: true })
    assert.equal(outcome.error, undefined)
    assert.equal(outcome.cloudCalls, 3, 'two base asset requests and one targeted polish request should reconcile at actual cost')
    assert.equal(outcome.localCalls, 0)
    assert.equal(outcome.state.polish.polishRounds, 2)
    const ledgerName = readdirSync(value.stateDirectory).find((name) => name.startsWith('cloud-budget-'))
    const ledger = JSON.parse(readFileSync(join(value.stateDirectory, ledgerName), 'utf8')).payload
    assert.equal(ledger.reservations.length, outcome.cloudCalls)
    assert.ok(ledger.reservations.every((entry) => entry.status === 'settled' && entry.chargedMicros === '400000'))
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('cancelling the prompt adapter starts neither cloud nor local generation', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value)
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'local', cancelDuringPrompt: true })
    assert.ok(outcome.error)
    assert.match(String(outcome.error), /cancel|abort/i)
    assert.equal(outcome.cloudCalls, 0)
    assert.equal(outcome.localCalls, 0)
    assert.equal(outcome.state.phase, 'production')
    assert.equal(outcome.state.assets.length, 0)
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('mixed production pauses when cloud provider construction fails without local fallback', async () => {
  const { root, value } = config()
  let seeded
  try {
    seeded = await seedSampledTask(value)
    const outcome = await completeWithCloud({ value, seeded, fallbackPolicy: 'pause', cloudConstructionFails: true })
    assert.match(String(outcome.error), /injected-cloud-construction-failure/)
    assert.equal(outcome.cloudConstructionCalls, 1)
    assert.equal(outcome.cloudCalls, 0)
    assert.equal(outcome.localCalls, 0)
    assert.equal(outcome.state.phase, 'production')
    assert.equal(outcome.state.assets.length, 0)
    assert.equal(readdirSync(value.outputDirectory).some((name) => name.startsWith('.agent-production-staging-')), false)
  } finally {
    seeded?.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})
