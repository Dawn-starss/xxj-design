import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { getCategoryProfile, sha256 } from 'dsh-xxj-design'
import { createAgentHostBackend } from '../host.js'
import { createAgentBusinessTools } from '../agent-business-tools.js'
import { permissiveObjectInfo } from './comfy-object-info-fixture.mjs'
import { createSkillContext } from './test-skill-context.mjs'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
const qwenWorkflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/qwen-image-2.1-direct-v1.json', import.meta.url))

const QWEN_POSITIVE = '  以原图为唯一参考，保留商品  细节不变，在 柔和 自然光 下构图。 '
const QWEN_NEGATIVE = '  不要改变商品；不要添加文字、水印  或额外商品！ '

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

function createModelContext({ understanding, detailReview = '{"verdict":"clear","findings":[]}' }) {
  const calls = {
    resolved: 0,
    prepared: 0,
    purposes: [],
    promptStreams: 0,
    promptRequests: [],
    polishStreams: 0,
    detailReviewStreams: 0,
    detailReviewRequests: [],
    copyPlanStreams: 0,
    directionPlanFallbacks: 0,
    saved: [],
  }
  const copyPlan = {
    titles: [
      { kind: 'search', text: '发夹 日常发饰' },
      { kind: 'conversion', text: '发夹 百搭发饰' },
      { kind: 'differentiation', text: '发夹 细节清晰' },
      { kind: 'conservative', text: '发夹 商品' },
    ],
    sellingPoints: [{ kind: 'fact', headline: '商品类型', body: '发夹', factKeys: ['product_type'] }],
  }
  const qwenPromptPatch = {
    positivePrompt: QWEN_POSITIVE,
    negativePrompt: QWEN_NEGATIVE,
    sceneBrief: '干净柔和的浅色摄影台与自然光氛围',
    lightingBrief: '左上方柔和自然光与轻阴影',
    compositionBrief: '商品完整居中并保留安全留白',
    colorBrief: '中性浅色干净背景',
    controlHints: [],
    reasoningSummary: '中文自然语言视觉提示词',
  }
  const textStream = (text) => (async function * () {
    yield { type: 'text-delta', text }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const agent = {
    sessionId: 'host-sku-e2e-session',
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
        return {
          inputModalities: ['text', 'image'],
          async stream(request) {
            calls.purposes.push(request.purpose)
            if (request.purpose === 'product-understanding') {
              return textStream(JSON.stringify(understanding))
            }
            if (request.purpose === 'product-page-direction-plan') {
              // This fixture keeps the deterministic direction pool for stable sample geometry.
              calls.directionPlanFallbacks += 1
              throw new Error('fixture uses the deterministic direction pool')
            }
            if (request.purpose === 'product-page-copy-plan') {
              calls.copyPlanStreams += 1
              return textStream(JSON.stringify(copyPlan))
            }
            if (request.purpose === 'qwen-image-2.1-visual-prompt') {
              calls.promptStreams += 1
              calls.promptRequests.push(request)
              return textStream(JSON.stringify(qwenPromptPatch))
            }
            if (request.purpose === 'product-page-polish-review') {
              calls.polishStreams += 1
              return textStream(JSON.stringify({ findings: [] }))
            }
            if (request.purpose === 'detail-page-visual-review') {
              calls.detailReviewStreams += 1
              calls.detailReviewRequests.push(request)
              return textStream(detailReview)
            }
            throw new Error('Unexpected model purpose: ' + request.purpose)
          },
        }
      },
    },
    attachments: {
      saveImage: async (image) => {
        calls.saved.push(image)
        return { attachmentId: 'host-sku-e2e-attachment-' + calls.saved.length }
      },
    },
    tools: { register: () => () => {} },
    userQuestions: { ask: async () => ({ answers: [] }) },
    get: () => undefined,
  }
  return { ctx, calls, agent }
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
    qwenWorkflowPath,
  }
  const nativeFetch = globalThis.fetch
  let definitions
  t.after(async () => {
    globalThis.fetch = nativeFetch
    definitions?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  mkdirSync(value.allowedSourceRoots[0], { recursive: true })
  mkdirSync(value.outputDirectory, { recursive: true })
  const sourcePaths = [join(value.allowedSourceRoots[0], 'source-a.png')]
  const sourceBytes = await Promise.all([productPng(32, 32, '#ffffff')])
  sourcePaths.forEach((path, index) => writeFileSync(path, sourceBytes[index]))

  const requirements = {
    platform: 'taobao', audience: 'buyers', brandTone: 'clear', scenes: ['product page'],
    priceBand: 'mid', intendedUse: 'listing', restrictions: [],
    authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }, assumptions: [],
  }
  const understanding = {
    requirements,
    observations: [{
      productId: 'product-1',
      productType: '发夹',
      quantity: 1,
      colors: [],
      materialClues: [],
      structuralFeatures: [],
      accessories: [],
      packaging: [],
      skuRelations: [],
      observations: [{ text: '正面可见发夹主体与夹扣', evidenceRefs: ['source:source-a'] }],
      uncertainties: [],
    }],
    facts: [{
      key: 'product_type', value: '发夹', source: 'image', confidence: 'high',
      evidenceRefs: ['source:source-a'], requiresUserConfirmation: false,
    }],
    grouping: [{ productId: 'product-1', sourceImageIds: ['source-a'], primaryImageId: 'source-a' }],
    conflicts: [],
    questions: [],
    model: 'test/vision',
    source: 'ai',
    analyzedSourceHashes: { 'source-a': sha256(sourceBytes[0]) },
    answersRevision: 0,
  }
  const model = createModelContext({ understanding })
  const exec = { agent: model.agent }

  const executionSettings = {
    mode: 'local',
    comfyBaseUrl: 'http://127.0.0.1:8188',
    workflowPath,
    workflowId: 'product-fidelity-v1',
  }
  const guiService = {
    getExecutionSettings: async () => executionSettings,
  }
  definitions = createAgentHostBackend(model.ctx, { ...value, getGuiService: () => guiService })
  assert.deepEqual(definitions.map((definition) => definition.name), expectedNames)
  assert.equal(definitions.length, expectedNames.length)
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))

  const intake = await byName.get('intake_agent_images').execute({
    images: [{ id: 'source-a', path: sourcePaths[0] }],
  }, exec)
  assert.equal(intake.phase, 'intake')
  const grouped = await byName.get('group_agent_images').execute({
    taskId: intake.taskId,
    expectedRevision: intake.revision,
    groups: [{ productId: 'product-1', sourceImageIds: ['source-a'], primaryImageId: 'source-a' }],
  }, exec)
  assert.equal(grouped.phase, 'analysis')
  const withRequirements = await byName.get('update_agent_requirements').execute({
    taskId: grouped.taskId,
    expectedRevision: grouped.revision,
    requirements,
  }, exec)
  assert.equal(withRequirements.phase, 'analysis')
  const analyzed = await byName.get('analyze_agent_products').execute({
    taskId: withRequirements.taskId,
    expectedRevision: withRequirements.revision,
  }, exec)
  assert.equal(analyzed.phase, 'sku-confirmation')
  assert.equal(analyzed.nextAction, 'confirm-product-skus')
  assert.equal(analyzed.productAnalyses.length, 1)
  assert.equal(model.calls.purposes.includes('product-understanding'), true)
  assert.equal(model.calls.saved.some((image) => image.name === 'source-a' && image.mediaType === 'image/png'), true)

  const proposed = await byName.get('propose_agent_skus').execute({
    taskId: analyzed.taskId,
    expectedRevision: analyzed.revision,
    productId: 'product-1',
  }, exec)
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
  }, exec)
  assert.equal(confirmed.phase, 'direction-sampling')
  assert.equal(confirmed.plan.status, 'confirmed')
  assert.equal(confirmed.plan.confirmationRevision, 1)
  assert.equal(confirmed.plan.records.length, 1)
  assert.equal(confirmed.nextAction, 'generate-three-real-direction-samples')

  // Keep the source geometry while varying only the near-white background so
  // the production scorer sees three distinct, high-fidelity real samples.
  const directionOutputs = await Promise.all(['#ffffff', '#fefefe', '#fdfdfd'].map((background) => productPng(32, 32, background)))
  const qwenSceneOutput = await productPng(64, 64, '#eef1f6')
  const qwenBlankOutput = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).png().toBuffer()
  const fetchCalls = {
    requests: [],
    qwenPrompts: [],
    qwenViews: 0,
    directionViews: 0,
    uploads: 0,
    objectInfo: 0,
    histories: 0,
  }
  const promptInfo = new Map()
  let promptIndex = 0
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'http://127.0.0.1:8188', 'tests must never contact a non-loopback service')
    fetchCalls.requests.push({ method: init?.method ?? 'GET', path: url.pathname })
    if (url.pathname === '/system_stats') return Response.json({ system: { comfyui_version: 'test' }, devices: [] })
    if (url.pathname === '/upload/image') {
      fetchCalls.uploads += 1
      return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
    }
    if (url.pathname === '/object_info') {
      fetchCalls.objectInfo += 1
      return Response.json(permissiveObjectInfo())
    }
    if (url.pathname === '/prompt') {
      const body = JSON.parse(String(init?.body))
      promptIndex += 1
      const promptId = 'host-sku-e2e-' + promptIndex
      const isQwen = Object.values(body.prompt).some((node) => node?.class_type === 'TextEncodeQwenImage21')
      promptInfo.set(promptId, { isQwen })
      if (isQwen && fetchCalls.directionViews >= directionOutputs.length) fetchCalls.qwenPrompts.push(body)
      return Response.json({ prompt_id: promptId })
    }
    if (url.pathname.startsWith('/history/')) {
      fetchCalls.histories += 1
      const promptId = decodeURIComponent(url.pathname.slice('/history/'.length))
      const info = promptInfo.get(promptId) ?? { isQwen: false }
      const outputNodeId = info.isQwen ? '10' : '7'
      return Response.json({
        [promptId]: {
          status: { status_str: 'success' },
          outputs: { [outputNodeId]: { images: [{ filename: promptId + '.png', subfolder: '', type: 'output' }] } },
        },
      })
    }
    if (url.pathname === '/view') {
      const filename = url.searchParams.get('filename') ?? ''
      const promptId = filename.replace(/\.png$/, '')
      const info = promptInfo.get(promptId) ?? { isQwen: false }
      if (fetchCalls.directionViews < directionOutputs.length) {
        const output = directionOutputs[fetchCalls.directionViews++]
        return new Response(new Uint8Array(output), { headers: { 'content-type': 'image/png' } })
      }
      if (info.isQwen) {
        fetchCalls.qwenViews += 1
        // The first real production asset is intentionally blank so the local
        // review fails attempt 1 and the restart path is exercised end-to-end.
        const output = fetchCalls.qwenViews === 1 ? qwenBlankOutput : qwenSceneOutput
        return new Response(new Uint8Array(output), { headers: { 'content-type': 'image/png' } })
      }
      const output = directionOutputs[Math.min(fetchCalls.directionViews++, directionOutputs.length - 1)]
      return new Response(new Uint8Array(output), { headers: { 'content-type': 'image/png' } })
    }
    throw new Error('Unexpected route: ' + url.pathname)
  }

  const sampled = await byName.get('sample_agent_directions').execute({
    taskId: confirmed.taskId,
    expectedRevision: confirmed.revision,
    productId: 'product-1',
  }, exec)
  assert.equal(sampled.phase, 'direction-selection')
  assert.equal(sampled.selectedDirection.status, 'selected')
  assert.equal(sampled.nextAction, 'start-production')

  const deliveryUserFact = { key: 'product_type', value: '发夹', source: 'user', confidence: 'high', evidenceRefs: ['user:e2e'], requiresUserConfirmation: false }
  const preview = await byName.get('plan_agent_delivery').execute({
    taskId: sampled.taskId,
    expectedRevision: sampled.revision,
    preview: true,
    products: [{
      productId: 'product-1',
      userFacts: [deliveryUserFact],
    }],
  }, exec)
  assert.equal(preview.preview, true)
  assert.equal(preview.revision, sampled.revision)
  assert.equal(preview.copySources['product-1'].source, 'ai')
  const selectedTitleCandidateId = preview.products[0].titleCandidates[0].id
  const deliveryAttributes = [
    { key: 'brand', status: 'confirmed', value: '示例品牌' },
    { key: 'material', status: 'confirmed', value: '合金' },
    { key: 'color', status: 'confirmed', value: '黑色' },
    { key: 'size', status: 'confirmed', value: '均码' },
    { key: 'audience', status: 'confirmed', value: '通用' },
  ]
  const planned = await byName.get('plan_agent_delivery').execute({
    taskId: sampled.taskId,
    expectedRevision: sampled.revision,
    products: [{
      productId: 'product-1',
      selectedTitleCandidateId,
      userFacts: [deliveryUserFact],
      attributeDecisions: deliveryAttributes,
      logistics: { dispatchTime: '48小时内', dispatchLocation: '杭州', deliveryMethod: '快递', returnService: '七天无理由' },
    }],
  }, exec)
  assert.equal(planned.phase, 'direction-selection')
  assert.equal(planned.nextAction, 'start-production')
  assert.equal(planned.deliverySummary.skuCount, 1)
  assert.equal(planned.copySources['product-1'].source, 'ai')
  assert.equal(model.calls.copyPlanStreams, 1, 'preview pins the AI copy plan for signing')
  assert.deepEqual(planned.delivery.products[0].specifications.skuMatrix, confirmed.plan.matrix)
  const plannedItems = planned.delivery.products[0].imagePlan.items
  assert.ok(plannedItems.some((item) => item.role === 'white-background' && !item.workflowId))
  assert.ok(plannedItems.every((item) => item.role === 'white-background' || item.workflowId === 'qwen-image-2.1-direct-v1'))
  const generatedItems = plannedItems.filter((item) => item.role !== 'white-background')
  assert.ok(generatedItems.length >= 1)

  const started = await byName.get('start_agent_production').execute({
    taskId: planned.taskId,
    expectedRevision: planned.revision,
  }, exec)
  assert.equal(started.phase, 'production')
  assert.equal(started.productionAttempt, 1)
  assert.equal(started.deliverySummary.skuCount, 1)
  const completed = await byName.get('complete_agent_production').execute({
    taskId: started.taskId,
    expectedRevision: started.revision,
  }, exec)
  assert.equal(completed.phase, 'review')
  assert.equal(completed.productionAttempt, 1)
  assert.equal(completed.deliverySummary.skuCount, 1)
  assert.equal(model.calls.promptStreams, generatedItems.length)
  assert.equal(fetchCalls.qwenPrompts.length, generatedItems.length, 'one loopback POST /prompt per Qwen item')
  for (const queued of fetchCalls.qwenPrompts) {
    assert.equal(queued.prompt['24'].class_type, 'TextEncodeQwenImage21')
    assert.equal(queued.prompt['24'].inputs.prompt, QWEN_POSITIVE)
    assert.equal(queued.prompt['24'].inputs.negative_prompt, QWEN_NEGATIVE)
    assert.equal(queued.prompt['10'].class_type, 'SaveImage')
    assert.equal(queued.prompt['9'].class_type, 'VAEDecode')
    assert.equal(Object.values(queued.prompt).some((node) => node.class_type === 'CheckpointLoaderSimple'), false)
  }
  assert.equal(model.calls.promptRequests.every((request) => request.messages[1]?.content?.some((part) => part.type === 'image')), true)
  assert.equal(model.calls.saved.filter((image) => image.name === 'source-a').every((image) => image.mediaType === 'image/png' && Buffer.compare(image.data, sourceBytes[0]) === 0), true)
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
  }, exec)
  assert.equal(reviewed.phase, 'failed')
  assert.equal(reviewed.reviewStatus, 'failed')
  const reviewedState = await definitions.taskStore.load(reviewed.taskId)
  assert.equal(reviewedState.failure?.code, 'review-failed')
  assert.equal(reviewed.productionAttempt, 1)
  assert.equal(reviewed.attempts.length, 0)
  const failedAssetReport = reviewedState.review.assetReports?.find((report) => report.status === 'failed')
  assert.ok(failedAssetReport)
  assert.ok(failedAssetReport.issues.some((issue) => issue.code === 'blank-image'))
  assert.equal(reviewedState.review.pageReports?.length, 1)
  assert.equal(reviewedState.review.pageReports[0].status, 'passed')
  assert.equal(reviewedState.review.pageReports[0].reviewer, 'vision-ai')
  assert.equal(model.calls.detailReviewStreams, 1)
  const firstAttemptDirectory = join(value.outputDirectory, 'production', planned.taskId, 'assets')
  assert.ok(readdirSync(firstAttemptDirectory).length > 0)

  const restarted = await byName.get('start_agent_production').execute({
    taskId: reviewed.taskId,
    expectedRevision: reviewed.revision,
  }, exec)
  assert.equal(restarted.phase, 'production')
  assert.equal(restarted.productionAttempt, 2)
  assert.equal(restarted.attempts.length, 1)
  assert.equal(restarted.attempts[0].productionAttempt, 1)
  assert.equal(restarted.attempts[0].review.status, 'failed')
  const recompleted = await byName.get('complete_agent_production').execute({
    taskId: restarted.taskId,
    expectedRevision: restarted.revision,
  }, exec)
  assert.equal(recompleted.phase, 'review')
  assert.equal(recompleted.productionAttempt, 2)
  assert.equal(model.calls.promptStreams, generatedItems.length * 2)
  assert.equal(fetchCalls.qwenPrompts.length, generatedItems.length * 2)
  assert.equal(model.calls.promptRequests.every((request) => request.messages[1]?.content?.some((part) => part.type === 'image')), true)
  const rereviewed = await byName.get('review_agent_assets').execute({
    taskId: recompleted.taskId,
    expectedRevision: recompleted.revision,
  }, exec)
  assert.equal(rereviewed.phase, 'packaging')
  assert.equal(rereviewed.productionAttempt, 2)
  assert.equal(rereviewed.attempts.length, 1)
  assert.equal(model.calls.detailReviewStreams, 2)
  const rereviewedState = await definitions.taskStore.load(rereviewed.taskId)
  assert.equal(rereviewedState.review.pageReports?.length, 1)
  assert.equal(rereviewedState.review.pageReports[0].status, 'passed')
  assert.equal(rereviewedState.review.pageReports[0].reviewer, 'vision-ai')
  assert.equal(rereviewedState.detailPages[0].productionAttempt, 2)
  const qwenRoutes = rereviewedState.productionRun.execution.routes.filter((route) => route.workflowId === 'qwen-image-2.1-direct-v1')
  assert.equal(qwenRoutes.length, generatedItems.length)
  assert.equal(qwenRoutes.every((route) => route.promptSource === 'ai' && route.providerId === 'comfyui'), true)
  assert.equal(rereviewedState.productionRun.execution.mode, 'local')
  const secondAttemptDirectory = join(value.outputDirectory, 'production', planned.taskId, 'attempts', '2', 'assets')
  assert.ok(readdirSync(secondAttemptDirectory).length > 0)
  assert.ok(readdirSync(firstAttemptDirectory).length > 0, 'restart must preserve the failed attempt assets')

  const readiness = await byName.get('evaluate_agent_publish_readiness').execute({
    taskId: rereviewed.taskId,
    expectedRevision: rereviewed.revision,
  }, exec)
  assert.equal(readiness.readiness.status, 'publish-ready')
  assert.equal(readiness.readiness.productionAttempt, 2)
  assert.deepEqual(readiness.readiness.blockers, [])
  assert.ok(readiness.readiness.detailPageHashes?.['product-1'])
  const packaged = await byName.get('package_agent_assets').execute({
    taskId: readiness.taskId,
    expectedRevision: readiness.revision,
  }, exec)
  assert.equal(packaged.phase, 'completed')
  assert.equal(packaged.nextAction, 'none')
  assert.equal(packaged.packageFormat, 'complete-v1')
  assert.equal(packaged.packageArtifacts.directory.path, packaged.packagePath)
  assert.equal(packaged.packageArtifacts.directory.treeHash, packaged.packageHash)
  assert.ok(existsSync(packaged.packageArtifacts.directory.path))
  assert.equal(existsSync(packaged.packagePath + '.zip'), false)
  assert.equal(packaged.packageArtifacts.previews[0].kind, 'contact-sheet')
  assert.deepEqual(packaged.packageArtifacts.evidence.map((entry) => entry.kind).sort(), ['copy', 'detail-pages', 'detail-pages', 'provider-usage', 'review', 'sources'])
  assert.ok(existsSync(join(packaged.packagePath, 'detail-pages.json')))
  assert.ok(existsSync(join(packaged.packagePath, 'detail-pages', 'product-1-detail-page.png')))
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

  const business = createAgentBusinessTools({ operations: definitions, store: definitions.taskStore, storageKey: value.storageKey, ctx: model.ctx, stateDirectory: value.stateDirectory, loadTask: definitions.loadTaskForTool })
  const call = (name, args) => business.find((tool) => tool.name === name).execute(args, exec)
  const original = await definitions.taskStore.load(analyzed.taskId)
  const manifestBytes = readFileSync(join(original.packagePath, 'package-contents.json'))
  const requestCount = fetchCalls.qwenPrompts.length
  assert.equal((await call('generate_agent_assets', { taskId: original.taskId })).revision, original.revision)
  assert.equal((await call('package_agent_assets', { taskId: original.taskId })).revision, original.revision)
  assert.equal(fetchCalls.qwenPrompts.length, requestCount)
  const stateFiles = () => readdirSync(value.stateDirectory).filter((name) => /^agent_task_[a-f0-9]{24}\.json$/.test(name)).sort()
  const beforeInvalidUpdate = stateFiles()
  await assert.rejects(call('update_agent_task', { taskId: original.taskId, userInput: { facts: [{ productId: 'unknown', key: 'material', value: '棉' }] } }), /User facts/)
  assert.deepEqual(stateFiles(), beforeInvalidUpdate, 'invalid successor input must not create an orphan task')
  const updated = await call('update_agent_task', { taskId: original.taskId, requirements: { audience: '新的礼赠人群' }, userInput: { notes: ['保留原图，不加配件。'] } })
  assert.notEqual(updated.taskId, original.taskId)
  assert.equal(updated.predecessorTaskId, original.taskId)
  assert.equal(updated.phase, 'analysis')
  assert.equal(updated.requirements.audience, '新的礼赠人群')
  assert.deepEqual(updated.sourceImages, original.sourceImages)
  assert.deepEqual(updated.groups, original.groups)
  assert.deepEqual(updated.assets, [])
  assert.equal(updated.packagePath, undefined)
  assert.deepEqual(await definitions.taskStore.load(original.taskId), original)
  assert.deepEqual(readFileSync(join(original.packagePath, 'package-contents.json')), manifestBytes)

  definitions.close()
  definitions = undefined
  for (const suffix of ['', '-wal', '-shm']) rmSync(join(value.stateDirectory, 'agent-learning.sqlite') + suffix, { force: true })
  definitions = createAgentHostBackend({}, value)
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
  definitions = createAgentHostBackend({ userQuestions: { ask: async () => ({ answers: [] }) } }, value)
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
