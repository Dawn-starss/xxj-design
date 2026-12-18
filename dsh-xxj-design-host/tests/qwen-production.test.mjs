import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import {
  FileAgentTaskStateAnchor,
  FileAgentTaskStateStore,
  buildAgentDeliveryContract,
  createAgentTaskState,
  getCategoryProfile,
  loadComfyWorkflow,
  productFactsFromUnderstanding,
  resolvePlatformProfile,
  sha256,
  stableJson,
  tools as agentTools,
  transitionAgentTask,
} from 'dsh-xxj-design'
import { createAgentHostBackend } from '../host.js'
import { permissiveObjectInfo } from './comfy-object-info-fixture.mjs'
import { createSkillContext } from './test-skill-context.mjs'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
const now = '2026-12-17T00:00:00.000Z'
const fidelityWorkflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
const qwenWorkflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/qwen-image-2.1-direct-v1.json', import.meta.url))
const sceneWorkflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-scene-variants-v2.json', import.meta.url))

const QWEN_POSITIVE = '  以原图为唯一参考，保留商品  细节不变，在 柔和 自然光 下构图。 '
const QWEN_NEGATIVE = '  不要改变商品；不要添加文字、水印  或额外商品！ '

function qwenPromptPatch(overrides = {}) {
  return {
    positivePrompt: QWEN_POSITIVE,
    negativePrompt: QWEN_NEGATIVE,
    sceneBrief: '干净柔和的浅色摄影台与自然光氛围',
    lightingBrief: '左上方柔和自然光与轻阴影',
    compositionBrief: '商品完整居中并保留安全留白',
    colorBrief: '中性浅色干净背景',
    controlHints: [],
    reasoningSummary: '中文自然语言视觉提示词',
    ...overrides,
  }
}

async function productPng(width, height, background) {
  const productWidth = Math.max(2, Math.round(width * 0.5))
  const productHeight = Math.max(2, Math.round(height * 0.58))
  const product = await sharp({ create: { width: productWidth, height: productHeight, channels: 3, background: '#202124' } }).png().toBuffer()
  return sharp({ create: { width, height, channels: 3, background } })
    .composite([{ input: product, left: Math.floor((width - productWidth) / 2), top: Math.floor(height * 0.21) }])
    .removeAlpha().png().toBuffer()
}

function makeModelContext({ promptOutput = () => qwenPromptPatch(), promptError, reviewError, reviewOutput = '{"findings":[]}', prepareError } = {}) {
  const calls = { resolved: 0, prepared: 0, promptStreams: 0, reviewStreams: 0, saved: [] }
  const agent = {
    sessionId: 'qwen-production-session',
    model: { current: async () => ({ provider: 'test', model: 'vision' }) },
  }
  const ctx = {
    ...createSkillContext(),
    agent,
    llm: {
      resolveModelInfo: async () => {
        calls.resolved += 1
        return { inputModalities: ['text', 'image'] }
      },
      prepareCall: async () => {
        calls.prepared += 1
        if (prepareError) throw prepareError
        return {
          inputModalities: ['text', 'image'],
          async stream(request) {
            if (request.purpose === 'qwen-image-2.1-visual-prompt') {
              calls.promptStreams += 1
              if (promptError) throw promptError
              const output = typeof promptOutput === 'function' ? promptOutput(request) : promptOutput
              return (async function * () {
                yield { type: 'text-delta', text: typeof output === 'string' ? output : JSON.stringify(output) }
                yield { type: 'finish', reason: { kind: 'stop' } }
              })()
            }
            if (request.purpose === 'product-page-polish-review') {
              calls.reviewStreams += 1
              if (reviewError) throw reviewError
              return (async function * () {
                yield { type: 'text-delta', text: reviewOutput }
                yield { type: 'finish', reason: { kind: 'stop' } }
              })()
            }
            throw new Error('Unexpected model purpose: ' + request.purpose)
          },
        }
      },
    },
    attachments: {
      saveImage: async (image) => {
        calls.saved.push(image)
        return { attachmentId: 'qwen-attachment-' + calls.saved.length }
      },
    },
    tools: { register: () => () => {} },
    userQuestions: { ask: async () => ({ answers: [] }) },
    get: () => undefined,
  }
  return { ctx, calls, agent }
}

async function seedQwenTask(t, { authorization = { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }, understanding, deliver = true, sampleDirections = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-qwen-production-'))
  const value = {
    stateDirectory: join(root, 'state'),
    outputDirectory: join(root, 'output'),
    packageDirectory: join(root, 'packages'),
    storageKey: 'qwen-production-storage-key-with-at-least-32-chars',
    allowedSourceRoots: [join(root, 'fixtures')],
    workflowPath: fidelityWorkflowPath,
    qwenWorkflowPath,
  }
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  mkdirSync(value.allowedSourceRoots[0], { recursive: true })
  mkdirSync(value.outputDirectory, { recursive: true })
  const sourcePath = join(value.allowedSourceRoots[0], 'source.png')
  const sourceBytes = await productPng(32, 32, '#ffffff')
  writeFileSync(sourcePath, sourceBytes)
  const source = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
  const requirements = {
    platform: 'taobao', audience: 'buyers', brandTone: 'clear', scenes: ['product page'],
    priceBand: 'mid', intendedUse: 'listing', restrictions: [], authorization, assumptions: [],
  }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey: value.storageKey })
  const grouped = transitionAgentTask(initial, {
    type: 'products-grouped',
    groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }],
  }, now, { storageKey: value.storageKey })
  const authorized = transitionAgentTask(grouped, { type: 'requirements-updated', requirements }, now, { storageKey: value.storageKey })
  const resolvedUnderstanding = typeof understanding === 'function'
    ? understanding({ source, grouped, requirements })
    : understanding
  const productAnalyses = resolvedUnderstanding
    ? productFactsFromUnderstanding(resolvedUnderstanding, { groups: grouped.groups, sourceImages: grouped.sourceImages })
    : [{
      productId: 'product-1',
      sourceImages: [source],
      facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }],
      observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [],
    }]
  const analyzed = transitionAgentTask(authorized, {
    type: 'analysis-completed',
    categoryProfile: getCategoryProfile('accessory'),
    productAnalyses,
    ...(resolvedUnderstanding ? { understanding: resolvedUnderstanding } : {}),
  }, now, { storageKey: value.storageKey })
  const anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
  const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
  await store.save(initial)
  await store.save(grouped)
  await store.save(authorized)
  await store.save(analyzed)

  const workflow = await loadComfyWorkflow(fidelityWorkflowPath)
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
        provenance: {
          inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))),
          promptVersion: workflow.meta.id,
          createdAt: now,
          executionId: 'qwen-sample-' + sequence,
          requestHash: sha256(stableJson(request)),
          workflowHash,
          endpointOrigin: 'http://127.0.0.1:8188',
        },
      }
    },
  }
  const sampleTools = agentTools.createAgentDirectionSampleTools({
    stateDirectory: value.stateDirectory,
    storageKey: value.storageKey,
    anchor,
    provider: sampleProvider,
    workflowPath: fidelityWorkflowPath,
    outputDirectory: join(value.outputDirectory, 'samples'),
    providerOutputRoot: join(value.outputDirectory, 'samples'),
    now: () => now,
  })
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
  if (!sampleDirections) {
    return { root, value, anchor, store, taskId: analyzed.taskId, sourcePath, sourceBytes, source, confirmed }
  }
  await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: confirmed.revision, productId: 'product-1' })
  const sampled = await store.load(analyzed.taskId)
  if (!deliver) {
    return { root, value, anchor, store, taskId: analyzed.taskId, sourcePath, sourceBytes, source, sampled }
  }
  const delivery = buildAgentDeliveryContract({
    createdAt: now,
    groups: sampled.groups,
    sourceImages: sampled.sourceImages,
    productAnalyses: sampled.productAnalyses,
    categoryProfile: sampled.categoryProfile,
    selectedDirections: sampled.selectedDirections,
    skuPlans: sampled.skuPlans,
    directionCandidates: sampled.directionCandidates,
    platform: resolvePlatformProfile({ platform: requirements.platform }),
  })
  const delivered = transitionAgentTask(sampled, { type: 'delivery-planned', delivery }, now, { storageKey: value.storageKey })
  await store.save(delivered)
  return { root, value, anchor, store, taskId: analyzed.taskId, sourcePath, sourceBytes, source, delivered }
}

function installComfyFetch(t, { onPrompt } = {}) {
  const nativeFetch = globalThis.fetch
  const calls = { requests: [], prompts: [], uploads: 0, uploadedImages: [], objectInfo: 0, histories: 0, views: 0 }
  let promptSequence = 0
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'http://127.0.0.1:8188', 'tests must never submit to a non-loopback or external service')
    calls.requests.push({ method: init?.method ?? 'GET', path: url.pathname })
    if (url.pathname === '/system_stats') return Response.json({ devices: [] })
    if (url.pathname === '/object_info') {
      calls.objectInfo += 1
      return Response.json(permissiveObjectInfo())
    }
    if (url.pathname === '/upload/image') {
      const form = init?.body
      const uploaded = form instanceof FormData ? form.get('image') : undefined
      calls.uploads += 1
      if (uploaded && typeof uploaded.arrayBuffer === 'function') {
        calls.uploadedImages.push({ name: uploaded.name, bytes: Buffer.from(await uploaded.arrayBuffer()) })
      }
      return Response.json({ name: 'qwen-upload-' + calls.uploads + '.png', subfolder: '', type: 'input' })
    }
    if (url.pathname === '/prompt') {
      const body = JSON.parse(String(init?.body))
      promptSequence += 1
      calls.prompts.push(body)
      const custom = onPrompt ? onPrompt(body, promptSequence) : undefined
      if (custom) return custom
      return Response.json({ prompt_id: 'qwen-prod-' + promptSequence })
    }
    if (url.pathname.startsWith('/history/qwen-prod-')) {
      calls.histories += 1
      const promptId = url.pathname.slice('/history/'.length)
      return Response.json({
        [promptId]: { status: { status_str: 'success' }, outputs: { '10': { images: [{ filename: promptId + '.png', subfolder: '', type: 'output' }] } } },
      })
    }
    if (url.pathname === '/view') {
      calls.views += 1
      const backgrounds = ['#b8c4d8', '#d8c3a5', '#c7d3cc']
      const scene = await sharp({ create: { width: 64, height: 64, channels: 3, background: backgrounds[(calls.views - 1) % backgrounds.length] } }).png().toBuffer()
      return new Response(new Uint8Array(scene), { headers: { 'content-type': 'image/png' } })
    }
    throw new Error('Unexpected route during mocked ComfyUI test: ' + url.pathname)
  }
  t.after(() => { globalThis.fetch = nativeFetch })
  return { calls, restore: () => { globalThis.fetch = nativeFetch } }
}

async function startHostProduction(seeded, model, options = {}) {
  const config = {
    ...seeded.value,
    requireDelivery: true,
    ...(options.guiService ? { getGuiService: () => options.guiService } : {}),
  }
  const definitions = createAgentHostBackend(model.ctx, config)
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const exec = { agent: model.agent }
  const started = await byName.get('start_agent_production').execute({
    taskId: seeded.taskId,
    expectedRevision: seeded.delivered.revision,
  }, exec)
  return { definitions, byName, exec, started }
}

test('host Qwen production sends exact spaced Chinese positive/negative to node 24 and counts one /prompt POST per generated item', async (t) => {
  const seeded = await seedQwenTask(t)
  const qwenItems = seeded.delivered.delivery.products[0].imagePlan.items.filter((item) => item.workflowId === 'qwen-image-2.1-direct-v1')
  assert.ok(qwenItems.length >= 1)
  assert.ok(seeded.delivered.delivery.products[0].imagePlan.items.some((item) => item.role === 'white-background' && !item.workflowId))
  const model = makeModelContext()
  const fetch = installComfyFetch(t)
  const guiService = {
    getExecutionSettings: async () => ({
      mode: 'local',
      comfyBaseUrl: 'http://127.0.0.1:8188',
      workflowPath: fidelityWorkflowPath,
      workflowId: 'product-fidelity-v1',
    }),
  }
  const { definitions, byName, exec, started } = await startHostProduction(seeded, model, { guiService })
  try {
    const completed = await byName.get('complete_agent_production').execute({
      taskId: seeded.taskId,
      expectedRevision: started.revision,
    }, exec)
    assert.equal(completed.phase, 'review')
    assert.equal(fetch.calls.prompts.length, qwenItems.length, 'one actual POST /prompt per Qwen item')
    for (const queued of fetch.calls.prompts) {
      assert.equal(queued.prompt['24'].class_type, 'TextEncodeQwenImage21')
      assert.equal(queued.prompt['24'].inputs.prompt, QWEN_POSITIVE)
      assert.equal(queued.prompt['24'].inputs.negative_prompt, QWEN_NEGATIVE)
      assert.equal(queued.prompt['24'].inputs.negative_prompt.includes('不要改变商品形态'), false)
      assert.equal(Object.values(queued.prompt).some((node) => node.class_type === 'CheckpointLoaderSimple'), false, 'execution workflow default must not route the Qwen item to SDXL')
    }
    assert.equal(model.calls.promptStreams, qwenItems.length)
    const sourceAttachments = model.calls.saved.filter((image) => image.name === 'source-1')
    assert.equal(sourceAttachments.length, qwenItems.length)
    assert.equal(sourceAttachments.every((image) => image.mediaType === 'image/png' && Buffer.compare(image.data, seeded.sourceBytes) === 0), true)
    const saved = await seeded.store.load(seeded.taskId)
    assert.equal(saved.phase, 'review')
    assert.equal(saved.assets.length, seeded.delivered.delivery.products[0].imagePlan.items.length)
    const qwenRoutes = saved.productionRun.execution.routes.filter((route) => route.workflowId === 'qwen-image-2.1-direct-v1')
    assert.equal(qwenRoutes.length, qwenItems.length)
    assert.equal(qwenRoutes.every((route) => route.promptSource === 'ai' && route.providerId === 'comfyui'), true)
  } finally {
    definitions.close()
    seeded.anchor.close()
  }
})

test('host direction samples stay on Qwen direct when GUI execution settings select a scene-mask workflow', async (t) => {
  const seeded = await seedQwenTask(t, { deliver: false, sampleDirections: false })
  const model = makeModelContext()
  const fetch = installComfyFetch(t)
  const guiService = {
    getExecutionSettings: async () => ({
      mode: 'local',
      comfyBaseUrl: 'http://127.0.0.1:8188',
      workflowPath: sceneWorkflowPath,
      workflow: await loadComfyWorkflow(sceneWorkflowPath),
      workflowId: 'product-scene-variants-v2',
    }),
  }
  const definitions = createAgentHostBackend(model.ctx, {
    ...seeded.value,
    requireDelivery: true,
    getGuiService: () => guiService,
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const exec = { agent: model.agent }
  try {
    const result = await byName.get('sample_agent_directions').execute({
      taskId: seeded.taskId,
      expectedRevision: seeded.confirmed.revision,
      productId: 'product-1',
      sourceImageId: 'source-1',
    }, exec)
    assert.equal(result.reviews.length, 3)
    assert.equal(fetch.calls.prompts.length, 3, 'the registered host tool must submit exactly three direct Qwen prompts')
    assert.equal(fetch.calls.uploads, 3, 'direct samples upload only the selected original image once per candidate')
    assert.equal(fetch.calls.uploadedImages.every((image) => Buffer.compare(image.bytes, seeded.sourceBytes) === 0), true)
    for (const queued of fetch.calls.prompts) {
      assert.equal(queued.prompt['24'].class_type, 'TextEncodeQwenImage21')
      assert.equal(Object.values(queued.prompt).some((node) => /RMBG|Mask|Inpaint|ImageComposite/i.test(node.class_type)), false, 'direct route must not submit a mask or inpaint graph')
      assert.equal(Object.values(queued.prompt).some((node) => node.class_type === 'CheckpointLoaderSimple'), false)
    }
    assert.equal(fetch.calls.histories, 3)
    const evidence = (await seeded.store.load(seeded.taskId)).directionSampleEvidence['product-1']
    assert.equal(evidence?.workflowId, 'qwen-image-2.1-direct-v1')
    assert.equal(evidence?.sourceImageId, 'source-1')
    assert.equal(evidence?.endpointOrigin, 'http://127.0.0.1:8188')
  } finally {
    definitions.close()
    seeded.anchor.close()
  }
})


test('host Qwen production fails closed on missing authorization before any model or ComfyUI call', async (t) => {
  const seeded = await seedQwenTask(t, {
    authorization: { cloudProcessing: true, budgetCny: 0, privacyAcknowledged: false },
  })
  const model = makeModelContext()
  const fetch = installComfyFetch(t)
  const { definitions, byName, exec, started } = await startHostProduction(seeded, model)
  try {
    await assert.rejects(byName.get('complete_agent_production').execute({
      taskId: seeded.taskId,
      expectedRevision: started.revision,
    }, exec), { code: 'AUTHORIZATION_REQUIRED' })
    assert.equal(fetch.calls.requests.length, 0)
    assert.equal(model.calls.resolved, 0)
    assert.equal(model.calls.prepared, 0)
    assert.equal(model.calls.promptStreams, 0)
    assert.equal(model.calls.saved.length, 0)
    assert.equal((await seeded.store.load(seeded.taskId)).phase, 'production')
  } finally {
    definitions.close()
    seeded.anchor.close()
  }
})

test('host Qwen production rejects a tampered vision source with no fallback source/model call', async (t) => {
  const seeded = await seedQwenTask(t)
  const model = makeModelContext()
  const fetch = installComfyFetch(t)
  const { definitions, byName, exec, started } = await startHostProduction(seeded, model)
  try {
    const replacement = await productPng(32, 32, '#000000')
    writeFileSync(seeded.sourcePath, replacement)
    await assert.rejects(byName.get('complete_agent_production').execute({
      taskId: seeded.taskId,
      expectedRevision: started.revision,
    }, exec), (error) => {
      assert.match(error.message, /Source image hash does not match file/)
      return true
    })
    assert.equal(fetch.calls.requests.length, 0)
    assert.equal(model.calls.resolved, 0)
    assert.equal(model.calls.prepared, 0)
    assert.equal(model.calls.saved.length, 0)
  } finally {
    definitions.close()
    seeded.anchor.close()
  }
})

test('host Qwen production rejects English model prompts without local fallback or ComfyUI submission', async (t) => {
  const seeded = await seedQwenTask(t)
  const model = makeModelContext({ promptOutput: qwenPromptPatch({ positivePrompt: 'clean studio background, soft light' }) })
  const fetch = installComfyFetch(t)
  const { definitions, byName, exec, started } = await startHostProduction(seeded, model)
  try {
    await assert.rejects(byName.get('complete_agent_production').execute({
      taskId: seeded.taskId,
      expectedRevision: started.revision,
    }, exec), (error) => {
      assert.equal(error.code, 'INVALID_OUTPUT')
      assert.match(error.message, /Qwen positive prompt|Chinese natural language/)
      return true
    })
    assert.equal(fetch.calls.prompts.length, 0)
    assert.equal(fetch.calls.requests.length, 0)
    assert.equal(model.calls.promptStreams, 1)
    assert.equal((await seeded.store.load(seeded.taskId)).phase, 'production')
  } finally {
    definitions.close()
    seeded.anchor.close()
  }
})

test('host module planning prompt receives verified group sources and committed per-image observations', async (t) => {
  const requirements = {
    platform: 'taobao', audience: 'buyers', brandTone: 'clear', scenes: ['product page'],
    priceBand: 'mid', intendedUse: 'listing', restrictions: [],
    authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }, assumptions: [],
  }
  const seeded = await seedQwenTask(t, {
    deliver: false,
    understanding: ({ source }) => ({
      requirements,
      observations: [{
        productId: 'product-1', productType: '发夹', quantity: 1, colors: [], materialClues: [],
        structuralFeatures: [], accessories: [], packaging: [], skuRelations: [],
        observations: [
          { text: '正面可见发夹主体与夹扣', evidenceRefs: ['source:source-1'] },
        ],
        uncertainties: ['材质为猜测，未确认'],
      }],
      facts: [{
        key: 'product_type', value: '发夹', source: 'image', confidence: 'high',
        evidenceRefs: ['source:source-1'], requiresUserConfirmation: false,
      }],
      grouping: [{ productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1' }],
      conflicts: [], questions: [], model: 'test/vision', source: 'ai',
      analyzedSourceHashes: { 'source-1': source.hash }, answersRevision: 0,
    }),
  })
  const copyPlan = {
    titles: [
      { kind: 'search', text: '发夹 日常发饰' },
      { kind: 'conversion', text: '发夹 百搭发饰' },
      { kind: 'differentiation', text: '发夹 细节清晰' },
      { kind: 'conservative', text: '发夹 商品' },
    ],
    sellingPoints: [{ kind: 'fact', headline: '商品类型', body: '发夹', factKeys: ['product_type'] }],
  }
  let modulePrompt = ''
  let moduleCalls = 0
  const agent = { sessionId: 'module-observation-session', model: { current: async () => ({ provider: 'test', model: 'planner' }) } }
  const ctx = {
    ...createSkillContext(),
    agent,
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream(request) {
          let text
          if (request.purpose === 'product-page-copy-plan') text = JSON.stringify(copyPlan)
          else if (request.purpose === 'product-page-module-plan') {
            moduleCalls += 1
            modulePrompt = request.messages[1].content[0].text
            text = JSON.stringify({ slots: [{ category: 'scene', moduleId: 'usage-scene', rationale: '展示使用场景' }] })
          } else throw new Error('Unexpected model purpose: ' + request.purpose)
          return (async function * () {
            yield { type: 'text-delta', text }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }),
    },
    attachments: { saveImage: async () => ({ attachmentId: 'unused' }) },
    tools: { register: () => () => {} },
    userQuestions: { ask: async () => ({ answers: [] }) },
    get: () => undefined,
  }
  const definitions = createAgentHostBackend(ctx, { ...seeded.value, requireDelivery: true })
  try {
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const preview = await byName.get('plan_agent_delivery').execute({
      taskId: seeded.taskId,
      expectedRevision: seeded.sampled.revision,
      preview: true,
      assetMatrix: { whiteBackground: 0, sellingPoint: 0, scene: 1, other: 0, generateListingCopy: false },
      products: [{ productId: 'product-1' }],
    }, { agent })
    assert.equal(preview.preview, true)
    assert.equal(moduleCalls, 1)
    assert.match(modulePrompt, /已校验的源图/)
    assert.match(modulePrompt, /source-1｜32×32/)
    assert.match(modulePrompt, /已提交的逐图观察/)
    assert.match(modulePrompt, /source-1：正面可见发夹主体与夹扣/)
    assert.doesNotMatch(modulePrompt, /材质为猜测|\.png|fixtures/i)
  } finally {
    definitions.close()
    seeded.anchor.close()
  }
})

test('host Qwen production reports a clear model error before any ComfyUI submission', async (t) => {
  const seeded = await seedQwenTask(t)
  const model = makeModelContext({ prepareError: new Error('model backend offline') })
  const fetch = installComfyFetch(t)
  const { definitions, byName, exec, started } = await startHostProduction(seeded, model)
  try {
    await assert.rejects(byName.get('complete_agent_production').execute({
      taskId: seeded.taskId,
      expectedRevision: started.revision,
    }, exec), { code: 'MODEL_UNAVAILABLE' })
    assert.equal(fetch.calls.requests.length, 0)
    assert.equal(fetch.calls.prompts.length, 0)
    assert.equal(model.calls.promptStreams, 0)
    assert.equal((await seeded.store.load(seeded.taskId)).phase, 'production')
  } finally {
    definitions.close()
    seeded.anchor.close()
  }
})

test('sample_agent_directions wrapper exposes optional sourceImageId for explicit source selection', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-sample-source-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const definitions = createAgentHostBackend({ userQuestions: { ask: async () => ({ answers: [] }) } }, {
    stateDirectory: join(root, 'state'),
    outputDirectory: join(root, 'output'),
    packageDirectory: join(root, 'packages'),
    storageKey: 'sample-source-wrapper-storage-key-at-least-32-chars',
    allowedSourceRoots: [root],
  })
  try {
    const tool = definitions.find((definition) => definition.name === 'sample_agent_directions')
    assert.equal(tool.parameters.properties.sourceImageId.type, 'string')
    assert.equal(tool.parameters.required.includes('sourceImageId'), false)
    assert.equal(tool.parameters.additionalProperties, false)
  } finally {
    definitions.close()
  }
})

test('host Qwen production counts a failed /prompt POST once and does not retry or fall back', async (t) => {
  const seeded = await seedQwenTask(t)
  const model = makeModelContext()
  const fetch = installComfyFetch(t, {
    onPrompt: () => Response.json({ error: 'busy' }, { status: 500 }),
  })
  const { definitions, byName, exec, started } = await startHostProduction(seeded, model)
  try {
    await assert.rejects(byName.get('complete_agent_production').execute({
      taskId: seeded.taskId,
      expectedRevision: started.revision,
    }, exec), /HTTP 500/)
    assert.equal(fetch.calls.prompts.length, 1, 'one failed POST /prompt attempt must not be retried')
    assert.equal(model.calls.promptStreams, 1)
    assert.equal(fetch.calls.histories, 0)
    assert.equal(fetch.calls.views, 0)
    const state = await seeded.store.load(seeded.taskId)
    assert.equal(state.phase, 'production')
    assert.deepEqual(readdirSync(seeded.value.outputDirectory), ['samples'], 'failed production must clean staging and publish no assets')
  } finally {
    definitions.close()
    seeded.anchor.close()
  }
})
