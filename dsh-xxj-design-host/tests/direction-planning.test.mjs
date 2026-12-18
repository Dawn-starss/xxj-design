import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getCategoryProfile } from 'dsh-xxj-design'
import { createAgentHostBackend } from '../host.js'
import {
  buildDirectionPlanRequest,
  buildDirectionRetryFeedback,
  createSessionDirectionPlanningAdapter,
  parseDirectionPlan,
} from '../direction-planning.js'
import { permissiveObjectInfo } from './comfy-object-info-fixture.mjs'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')

const PLAN = { candidates: [{ directionId: 'ai-warm', name: 'AI 暖调' }] }

const INPUT = {
  facts: {
    productId: 'p1',
    facts: [
      { key: 'material', value: '布面与金属配件', source: 'user', confidence: 'high', requiresUserConfirmation: false },
      { key: 'size', value: '约 6 cm', source: 'inferred', confidence: 'low', requiresUserConfirmation: true },
    ],
    forbiddenClaims: ['防水'],
    uncertainties: ['尺寸未确认'],
    observedVisuals: [],
  },
  profile: {
    categoryId: 'general/accessory',
    prohibitedClaims: ['防水'],
    sceneTerms: [],
    audienceTerms: [],
    materialTerms: [],
    craftTerms: [],
  },
  requirements: {
    platform: 'taobao',
    brandTone: '干净可信',
    audience: '成人通用',
    scenes: ['商品主图'],
    intendedUse: '商品页素材',
    preferredStyleId: 'bright-commerce',
  },
}

test('parseDirectionPlan accepts bare JSON, fenced JSON and JSON embedded in prose', () => {
  assert.deepEqual(parseDirectionPlan(JSON.stringify(PLAN)), PLAN)
  assert.deepEqual(parseDirectionPlan('```json\n' + JSON.stringify(PLAN) + '\n```'), PLAN)
  assert.deepEqual(parseDirectionPlan('好的，结果如下：\n' + JSON.stringify(PLAN) + '\n以上。'), PLAN)
})

test('parseDirectionPlan fails closed on empty, non-JSON and non-object output', () => {
  assert.throws(() => parseDirectionPlan(''), /empty response/)
  assert.throws(() => parseDirectionPlan('no json here'), /did not contain a JSON object/)
  assert.throws(() => parseDirectionPlan('{"broken": }'), /not valid JSON/)
  assert.throws(() => parseDirectionPlan('[1,2,3]'), /did not contain a JSON object/)
})

test('buildDirectionPlanRequest carries styles, confirmed facts and requirements only', () => {
  const request = buildDirectionPlanRequest(INPUT)
  assert.match(request, /通用风格|sharp-clean-editorial|bright-commerce/)
  assert.match(request, /sharp-clean-editorial/)
  assert.match(request, /布面与金属配件/)
  assert.match(request, /干净可信/)
  assert.match(request, /禁用宣称：防水/)
  const confirmedBlock = request.split('已确认的商品事实（只能使用这些）：')[1]?.split('可用风格')[0] ?? ''
  assert.doesNotMatch(confirmedBlock, /约 6 cm/)
  assert.match(request, /未确认项（不得写成事实）：/)
  assert.match(request, /必须避开的常见 AI 默认外观/)
  assert.match(request, /完美渐变背景/)
  assert.match(request, /只输出 JSON/)
})

test('adapter is absent without a session model and streams a parsed plan with one', async () => {
  assert.equal(createSessionDirectionPlanningAdapter({ ctx: {} }), undefined)
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: JSON.stringify(PLAN).slice(0, 12) }
            yield { type: 'text-delta', text: JSON.stringify(PLAN).slice(12) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }),
    },
  }
  const adapter = createSessionDirectionPlanningAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  const plan = await adapter.build(INPUT, {})
  assert.deepEqual(plan, PLAN)
})

test('adapter rejects a stream that never finishes', async () => {
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: '{"candidates":[' }
          })()
        },
      }),
    },
  }
  const adapter = createSessionDirectionPlanningAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  await assert.rejects(adapter.build(INPUT, {}), /did not finish successfully/)
})

test('buildDirectionPlanRequest includes the current product failed dimensions and retry budget', () => {
  const request = buildDirectionPlanRequest({
    ...INPUT,
    directionRetry: {
      round: 1,
      remainingRounds: 2,
      candidates: [{ id: 'c1', directionId: 'sharp-clean-editorial', name: '清晰编辑' }],
      reviews: [{
        candidateId: 'c1',
        scores: { productFidelity: 88.7, brandFit: 84, platformReadability: 82, composition: 68.3, differentiation: 76 },
        issues: ['composition is below 70'],
        failedDimensions: [{ dimension: 'composition', score: 68.3, threshold: 70 }],
      }],
    },
  })
  assert.match(request, /上一轮方向样张未通过硬门槛/)
  assert.match(request, /已完成采样轮次：1\/3；剩余重采轮次：2/)
  assert.match(request, /sharp-clean-editorial/)
  assert.match(request, /composition 68\.3 < 70/)
  assert.match(request, /composition is below 70/)
  assert.match(request, /商品保真 ≥ 80/)
  assert.match(request, /避免重复上一轮同样失败的方向/)
})

test('buildDirectionRetryFeedback keeps only the current product verified reviews and round history', () => {
  const state = {
    groups: [{ productId: 'product-1' }, { productId: 'product-2' }],
    selectedDirections: {
      'product-1': { status: 'blocked', reason: 'product-1 blocked' },
      'product-2': { status: 'blocked', reason: 'product-2 blocked' },
    },
    directionReviews: {
      'product-1': [{
        candidateId: 'p1-c1',
        scores: { productFidelity: 91, brandFit: 92, platformReadability: 93, composition: 94, differentiation: 95 },
        issues: ['product-1 issue'],
      }],
      'product-2': [{
        candidateId: 'p2-c1',
        scores: { productFidelity: 88.7, brandFit: 84, platformReadability: 82, composition: 68.3, differentiation: 76 },
        issues: ['composition is below 70'],
      }],
    },
    directionCandidates: {
      'product-1': [{ id: 'p1-c1', directionId: 'product-one-direction', name: '商品一方向' }],
      'product-2': [{ id: 'p2-c1', directionId: 'sharp-clean-editorial', name: '清晰编辑' }],
    },
    transitions: [
      { event: 'direction-samples-reviewed', productId: 'product-1' },
      { event: 'direction-samples-reviewed', productId: 'product-2' },
    ],
  }
  const feedback = buildDirectionRetryFeedback(state, 'product-2')
  assert.equal(feedback.round, 1)
  assert.equal(feedback.remainingRounds, 2)
  assert.deepEqual(feedback.reviews.map((review) => review.candidateId), ['p2-c1'])
  assert.equal(feedback.reviews[0].scores.composition, 68.3)
  assert.deepEqual(feedback.reviews[0].issues, ['composition is below 70'])
  assert.deepEqual(feedback.reviews[0].failedDimensions, [{ dimension: 'composition', score: 68.3, threshold: 70 }])
  assert.deepEqual(feedback.candidates, [{ id: 'p2-c1', directionId: 'sharp-clean-editorial', name: '清晰编辑' }])
  assert.equal(JSON.stringify(feedback).includes('product-1'), false)
  assert.equal(JSON.stringify(feedback).includes('product-one-direction'), false)
  assert.equal(JSON.stringify(feedback).includes('91'), false)

  const exhaustedState = {
    ...state,
    phase: 'failed',
    failure: { code: 'direction-blocked', message: 'exhausted' },
    transitions: [
      ...state.transitions,
      { event: 'direction-samples-reviewed', productId: 'product-2' },
      { event: 'direction-samples-reviewed', productId: 'product-2' },
    ],
  }
  const exhausted = buildDirectionRetryFeedback(exhaustedState, 'product-2')
  assert.equal(exhausted.round, 3)
  assert.equal(exhausted.remainingRounds, 0)

  const selectedState = {
    ...state,
    selectedDirections: { ...state.selectedDirections, 'product-2': { status: 'selected', reason: 'selected' } },
  }
  assert.equal(buildDirectionRetryFeedback(selectedState, 'product-2'), undefined)
})

test('host sample_agent_directions injects current verified failure feedback on retries and reports exhaustion', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-direction-retry-host-'))
  const stateDirectory = join(root, 'state')
  const outputDirectory = join(root, 'output')
  const packageDirectory = join(root, 'packages')
  const allowedRoot = join(root, 'fixtures')
  mkdirSync(stateDirectory, { recursive: true })
  mkdirSync(outputDirectory, { recursive: true })
  mkdirSync(packageDirectory, { recursive: true })
  mkdirSync(allowedRoot, { recursive: true })
  const storageKey = 'host-direction-retry-storage-key-at-least-32-chars'
  const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
  const sourcePath = join(allowedRoot, 'source-a.png')
  writeFileSync(sourcePath, await sharp({ create: { width: 32, height: 32, channels: 3, background: '#c8a97e' } }).png().toBuffer())

  const plan = {
    candidates: [
      {
        directionId: 'ai-sharp', name: 'AI 清晰编辑', styleId: 'sharp-clean-editorial',
        composition: '商品完整居中，保留标题安全区', lighting: '柔和均匀光，保留商品原始颜色',
        backgroundGuidance: '中性浅色摄影台，不添加道具', palette: ['#FFFFFF', '#202124'],
        narrative: '中性浅色与稳定留白突出商品本体', fidelityConstraints: ['不得改变商品轮廓、颜色与材质'],
        reasoning: '首屏识别效率优先',
      },
      {
        directionId: 'ai-warm', name: 'AI 暖调陈列', styleId: 'warm-editorial',
        composition: '非对称留白，商品置于稳定基座', lighting: '柔和暖色侧光',
        backgroundGuidance: '暖色渐变摄影台', palette: ['#F5EFE6', '#5B4636'],
        narrative: '暖色与编辑式留白建立质感', fidelityConstraints: ['不得改变商品轮廓、颜色与材质'],
        reasoning: '与清晰基线形成温度差异',
      },
      {
        directionId: 'ai-soft', name: 'AI 轻生活', styleId: 'soft-lifestyle',
        composition: '商品偏居一侧，留出呼吸空间', lighting: '自然窗光，低对比',
        backgroundGuidance: '低对比浅色生活背景', palette: ['#FBF8F3', '#B9A98F'],
        narrative: '自然光感与负空间支持叙事', fidelityConstraints: ['不得改变商品轮廓、颜色与材质'],
        reasoning: '补充轻生活语义',
      },
    ],
  }
  const requests = []
  const agent = { sessionId: 'direction-retry-host-session', model: { current: async () => ({ provider: 'test', model: 'text' }) } }
  const exec = { agent }
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        inputModalities: ['text'],
        async stream(request) {
          requests.push(request)
          return (async function * () {
            yield { type: 'text-delta', text: JSON.stringify(plan) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }),
    },
    userQuestions: { ask: async () => ({ answers: [] }) },
  }
  const blockingOutputs = await Promise.all(Array.from({ length: 12 }, async (_, index) => {
    const shade = ['#1c1c1c', '#3a3a3a', '#565656'][index % 3]
    return sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${shade}"/><circle cx="${4 + (index % 5) * 5}" cy="${5 + (index % 4) * 6}" r="1" fill="#ffffff"/></svg>`)).removeAlpha().png().toBuffer()
  }))
  const nativeFetch = globalThis.fetch
  let directionViews = 0
  let promptIndex = 0
  const promptInfo = new Map()
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'http://127.0.0.1:8188', 'direction samples must stay on the local ComfyUI origin')
    if (url.pathname === '/system_stats') return Response.json({ system: { comfyui_version: 'test' }, devices: [] })
    if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
    if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
    if (url.pathname === '/prompt') {
      const body = JSON.parse(String(init?.body))
      promptIndex += 1
      const promptId = 'direction-retry-' + promptIndex
      promptInfo.set(promptId, body)
      return Response.json({ prompt_id: promptId })
    }
    if (url.pathname.startsWith('/history/')) {
      const promptId = decodeURIComponent(url.pathname.slice('/history/'.length))
      const info = promptInfo.get(promptId)
      const isQwen = Object.values(info?.prompt ?? {}).some((node) => node?.class_type === 'TextEncodeQwenImage21')
      const outputNodeId = isQwen ? '10' : '7'
      return Response.json({
        [promptId]: {
          status: { status_str: 'success' },
          outputs: { [outputNodeId]: { images: [{ filename: promptId + '.png', subfolder: '', type: 'output' }] } },
        },
      })
    }
    if (url.pathname === '/view') {
      const output = blockingOutputs[directionViews % blockingOutputs.length]
      directionViews += 1
      return new Response(new Uint8Array(output), { headers: { 'content-type': 'image/png' } })
    }
    throw new Error('Unexpected route: ' + url.pathname)
  }
  let definitions
  t.after(async () => {
    globalThis.fetch = nativeFetch
    await definitions?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  definitions = createAgentHostBackend(ctx, {
    stateDirectory,
    outputDirectory,
    packageDirectory,
    storageKey,
    allowedSourceRoots: [allowedRoot],
    workflowPath,
    getGuiService: () => ({
      getExecutionSettings: async () => ({ mode: 'local', comfyBaseUrl: 'http://127.0.0.1:8188', workflowPath, workflowId: 'product-fidelity-v1' }),
    }),
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const requestText = (request) => request.messages
    .map((message) => Array.isArray(message.content) ? message.content.map((part) => part.text ?? '').join('') : String(message.content ?? ''))
    .join('\n')
  const requirements = {
    platform: 'taobao', audience: 'buyers', brandTone: 'clear', scenes: ['product page'],
    priceBand: 'mid', intendedUse: 'listing', restrictions: [],
    authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }, assumptions: [],
  }
  const intake = await byName.get('intake_agent_images').execute({ images: [{ id: 'source-a', path: sourcePath }] }, exec)
  const grouped = await byName.get('group_agent_images').execute({
    taskId: intake.taskId,
    expectedRevision: intake.revision,
    groups: [{ productId: 'product-1', sourceImageIds: ['source-a'], primaryImageId: 'source-a' }],
  }, exec)
  const withRequirements = await byName.get('update_agent_requirements').execute({
    taskId: grouped.taskId,
    expectedRevision: grouped.revision,
    requirements,
  }, exec)
  const analyzed = await byName.get('analyze_agent_products').execute({
    taskId: withRequirements.taskId,
    expectedRevision: withRequirements.revision,
    candidate: {
      observations: [{
        productId: 'product-1', productType: '发夹', quantity: 1, colors: [], materialClues: [],
        structuralFeatures: [], accessories: [], packaging: [], skuRelations: [],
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
    },
  }, exec)
  assert.equal(analyzed.phase, 'sku-confirmation')
  const proposed = await byName.get('propose_agent_skus').execute({
    taskId: analyzed.taskId,
    expectedRevision: analyzed.revision,
    productId: 'product-1',
  }, exec)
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
    : { candidateKey: candidate.candidateKey, action: 'reject', reason: 'test confirms one source-mapped SKU' })
  const confirmed = await byName.get('confirm_agent_skus').execute({
    taskId: proposed.taskId,
    expectedRevision: proposed.revision,
    productId: 'product-1',
    confirmationRevision: 1,
    decisions,
  }, exec)
  assert.equal(confirmed.phase, 'direction-sampling')

  const first = await byName.get('sample_agent_directions').execute({
    taskId: confirmed.taskId,
    expectedRevision: confirmed.revision,
    productId: 'product-1',
  }, exec)
  assert.equal(first.phase, 'direction-selection')
  assert.equal(first.selectedDirection.status, 'blocked')
  assert.equal(first.nextAction, 'resample-direction-samples')
  assert.match(first.selectedDirection.reason, /Failed dimensions:/)
  assert.match(first.selectedDirection.reason, /Sampling round 1\/3 for product product-1; 2 resampling round\(s\) remain/)
  assert.equal(requests.length, 1)
  assert.doesNotMatch(requestText(requests[0]), /上一轮方向样张未通过硬门槛/)

  const second = await byName.get('sample_agent_directions').execute({
    taskId: confirmed.taskId,
    expectedRevision: first.revision,
    productId: 'product-1',
  }, exec)
  assert.equal(second.phase, 'direction-selection')
  assert.equal(second.selectedDirection.status, 'blocked')
  assert.equal(second.nextAction, 'resample-direction-samples')
  assert.equal(requests.length, 2)
  const retryText = requestText(requests[1])
  assert.match(retryText, /上一轮方向样张未通过硬门槛/)
  assert.match(retryText, /已完成采样轮次：1\/3；剩余重采轮次：2/)
  assert.match(retryText, /失败维度 /)
  const failedReason = first.selectedDirection.reason
  const failedMatch = failedReason.match(/(productFidelity|brandFit|platformReadability|composition|differentiation) ([0-9.]+) < (70|80)/)
  assert.ok(failedMatch, 'the first blocked decision must name the failed dimension and threshold')
  assert.ok(retryText.includes(failedMatch[1] + ' ' + failedMatch[2] + ' < ' + failedMatch[3]), 'host retry request carries the verified failed dimension and score')
  const firstIssue = first.reviews.flatMap((review) => review.issues).find((issue) => typeof issue === 'string' && issue.length > 0)
  assert.ok(firstIssue, 'the blocked sample must report verified scorer issues')
  assert.ok(retryText.includes(firstIssue), 'host retry request carries the verified scorer issues')

  const third = await byName.get('sample_agent_directions').execute({
    taskId: confirmed.taskId,
    expectedRevision: second.revision,
    productId: 'product-1',
  }, exec)
  assert.equal(third.phase, 'failed')
  assert.equal(third.nextAction, 'direction-samples-exhausted')
  assert.equal(third.selectedDirection.status, 'blocked')
  assert.match(third.selectedDirection.reason, /no resampling rounds remain/)
  const exhaustedState = await definitions.taskStore.peek(confirmed.taskId)
  assert.equal(exhaustedState.phase, 'failed')
  assert.equal(exhaustedState.failure?.code, 'direction-blocked')
  assert.equal(requests.length, 3)
  assert.match(requestText(requests[2]), /已完成采样轮次：2\/3；剩余重采轮次：1/)
})
