import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parsePromptPatch, buildPromptRequest, createSessionPromptAdapter } from '../prompt-adapter.js'

const PATCH = {
  positivePrompt: 'soft warm studio backdrop, gentle side light, product centered',
  negativePrompt: 'text, letters, logo, watermark, extra objects',
  sceneBrief: 'warm beige studio tabletop',
  lightingBrief: 'soft key light from upper left',
  compositionBrief: 'product centered with title space above',
  colorBrief: 'warm neutral palette',
  controlHints: ['keep product colors', 'no props'],
  reasoningSummary: 'matches the warm editorial direction',
}

test('parsePromptPatch accepts bare JSON, fenced JSON and JSON embedded in prose', () => {
  assert.deepEqual(parsePromptPatch(JSON.stringify(PATCH)), PATCH)
  assert.deepEqual(parsePromptPatch('```json\n' + JSON.stringify(PATCH) + '\n```'), PATCH)
  assert.deepEqual(parsePromptPatch('好的，结果如下：\n' + JSON.stringify(PATCH) + '\n以上。'), PATCH)
})

test('parsePromptPatch fails closed on empty, non-JSON and non-object output', () => {
  assert.throws(() => parsePromptPatch(''), /empty response/)
  assert.throws(() => parsePromptPatch('no json here'), /did not contain a JSON object/)
  assert.throws(() => parsePromptPatch('{"broken": }'), /not valid JSON/)
  assert.throws(() => parsePromptPatch('{"unterminated": 1'), /did not contain a JSON object/)
  assert.throws(() => parsePromptPatch('[1,2,3]'), /did not contain a JSON object/)
})

test('buildPromptRequest carries role, confirmed facts and style guidance', () => {
  const request = buildPromptRequest({
    assetSpec: { role: 'main-square', salesTask: '首屏识别商品主体', width: 1440, height: 1440 },
    productFacts: {
      productId: 'p1',
      facts: [
        { key: 'material', value: '布面与金属配件', source: 'user', confidence: 'high' },
        { key: 'size', value: '约 6 cm', source: 'user', confidence: 'high' },
      ],
      observedVisuals: [],
      uncertainties: [],
      forbiddenClaims: [],
    },
    categoryProfile: { categoryId: 'accessory' },
    styleDirection: { id: 'warm-editorial', direction: '暖调编辑陈列风' },
    direction: {
      directionId: 'warm-editorial',
      name: '暖调编辑陈列风',
      composition: '非对称留白，商品完整置于稳定基座',
      lighting: '柔和暖色侧光',
      backgroundGuidance: '暖色渐变摄影台',
      positiveHint: '保持商品轮廓与材质',
    },
  })
  assert.match(request, /资产角色：main-square/)
  assert.match(request, /约 6 cm/)
  assert.match(request, /布面与金属配件/)
  assert.match(request, /warm-editorial/)
  assert.match(request, /创作方向：warm-editorial/)
  assert.match(request, /非对称留白/)
  assert.match(request, /只输出 JSON/)
})

test('buildPromptRequest includes every confirmed fact and excludes unconfirmed facts', () => {
  const facts = Array.from({ length: 24 }, (_, index) => ({
    key: 'fact_' + index,
    value: 'confirmed-value-' + index,
    source: 'user',
    confidence: 'high',
    requiresUserConfirmation: false,
  }))
  facts.push(
    { key: 'pending', value: 'pending-value', source: 'user', confidence: 'medium', requiresUserConfirmation: false },
    { key: 'reference', value: 'reference-value', source: 'reference', confidence: 'high', requiresUserConfirmation: false },
  )
  const request = buildPromptRequest({
    assetSpec: { role: 'detail-facts', width: 100, height: 100 },
    productFacts: { productId: 'p1', facts, observedVisuals: [], uncertainties: [], forbiddenClaims: [] },
    categoryProfile: { categoryId: 'general/unclassified' },
  })
  assert.match(request, /confirmed-value-23/)
  assert.doesNotMatch(request, /pending-value|reference-value/)
})

test('buildPromptRequest rejects oversized requests without truncating facts', () => {
  assert.throws(() => buildPromptRequest({
    assetSpec: { role: 'detail-facts', width: 100, height: 100 },
    productFacts: {
      productId: 'p1',
      facts: [{ key: 'material', value: '完整事实'.repeat(24000), source: 'user', confidence: 'high' }],
      observedVisuals: [], uncertainties: [], forbiddenClaims: [],
    },
    categoryProfile: { categoryId: 'general/unclassified' },
  }), (error) => error.code === 'INVALID_INPUT' && /256 KiB/.test(error.message))
})

test('buildPromptRequest carries the fixed blueprint route, module, layout and workflow', () => {
  const request = buildPromptRequest({
    assetSpec: {
      role: 'detail-facts',
      salesTask: '规格参数展示',
      width: 1440,
      height: 1440,
      moduleId: 'spec-table',
      layoutId: 'spec-table-two-column',
      processingRoute: 'direct-reference-image',
      workflowId: 'qwen-image-2.1-direct-v1',
    },
    workflowVersion: 'qwen-image-2.1-direct-v1',
    productFacts: {
      productId: 'p1',
      facts: [{ key: 'material', value: '金属', source: 'user', confidence: 'high' }],
      observedVisuals: [],
      uncertainties: [],
      forbiddenClaims: [],
    },
    categoryProfile: { categoryId: 'general/unclassified' },
  })
  assert.match(request, /蓝图处理路线：direct-reference-image/)
  assert.match(request, /蓝图模块：spec-table/)
  assert.match(request, /蓝图版式：spec-table-two-column/)
  assert.match(request, /蓝图工作流（本地固定，不可覆盖）：qwen-image-2\.1-direct-v1/)
  assert.match(request, /不得在输出中改写或切换/)
  assert.match(request, /整图参考直接创作/)
  assert.match(request, /完整原图作为唯一商品视觉参考/)
  assert.match(request, /不经过 RMBG、抠图或背景移除/)
  assert.match(request, /提示词语言：中文自然语言/)
})

test('adapter is absent when the session model service is unavailable', () => {
  assert.equal(createSessionPromptAdapter({ ctx: {} }), undefined)
  assert.equal(createSessionPromptAdapter({ ctx: { llm: { prepareCall: () => {} } } }), undefined)
  const adapter = createSessionPromptAdapter({
    ctx: { llm: { prepareCall: async () => ({}), resolveModelInfo: async () => ({}) } },
  })
  assert.equal(typeof adapter?.build, 'function')
})

test('adapter streams text and returns a parsed patch', async () => {
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: JSON.stringify(PATCH).slice(0, 20) }
            yield { type: 'text-delta', text: JSON.stringify(PATCH).slice(20) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }),
    },
  }
  const adapter = createSessionPromptAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  const patch = await adapter.build({
    assetSpec: { role: 'main-square', width: 100, height: 100 },
    productFacts: { productId: 'p1', facts: [], observedVisuals: [], uncertainties: [], forbiddenClaims: [] },
    categoryProfile: { categoryId: 'accessory' },
    provider: { id: 'comfyui', capabilities: {} },
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
  }, {})
  assert.deepEqual(patch, PATCH)
})

const QWEN_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')

function qwenPatch(overrides = {}) {
  return {
    ...PATCH,
    positivePrompt: '  以原图为唯一参考，保留商品  细节不变，在 柔和 自然光 下构图。 ',
    negativePrompt: '  不要改变商品；不要添加文字、水印  或额外商品！ ',
    ...overrides,
  }
}

function qwenCtx(overrides = {}) {
  const calls = { resolved: 0, prepared: 0, saved: [], streamed: 0 }
  const output = overrides.output ?? qwenPatch()
  const ctx = {
    attachments: {
      saveImage: async (image) => {
        calls.saved.push(image)
        if (overrides.saveError) throw overrides.saveError
        return { attachmentId: 'qwen-attachment' }
      },
    },
    llm: {
      resolveModelInfo: async () => {
        calls.resolved += 1
        if (overrides.resolveError) throw overrides.resolveError
        return { inputModalities: overrides.modalities ?? ['text', 'image'] }
      },
      prepareCall: async () => {
        calls.prepared += 1
        if (overrides.prepareError) throw overrides.prepareError
        return {
          ...(overrides.preparedModalities ? { inputModalities: overrides.preparedModalities } : {}),
          async stream(request) {
            calls.streamed += 1
            calls.request = request
            if (overrides.streamError) throw overrides.streamError
            return (async function * () {
              yield { type: 'text-delta', text: typeof output === 'string' ? output : JSON.stringify(output) }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }
      },
    },
  }
  return { ctx, calls }
}

function qwenInput(overrides = {}) {
  return {
    assetSpec: { id: 'asset-1', role: 'main-square', width: 100, height: 100, sourceImageId: 'image-1', workflowId: 'qwen-image-2.1-direct-v1' },
    productFacts: { productId: 'p1', facts: [], observedVisuals: [], uncertainties: [], forbiddenClaims: [] },
    categoryProfile: { categoryId: 'accessory' },
    provider: { id: 'comfyui', capabilities: {} },
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
    ...overrides,
  }
}

async function qwenFixture(t, bytes = QWEN_PNG) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-qwen-prompt-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const imagePath = join(directory, 'source.png')
  await writeFile(imagePath, bytes)
  const hash = createHash('sha256').update(bytes).digest('hex')
  return {
    directory,
    image: { taskId: 'task-qwen', id: 'image-1', path: imagePath, hash },
    authorization: { taskId: 'task-qwen', sourceImageId: 'image-1', sourceHash: hash, privacyAcknowledged: true },
  }
}

test('Qwen prompt adapter verifies and attaches the source image and preserves authored Chinese punctuation', async (t) => {
  const { image, authorization } = await qwenFixture(t)
  const { ctx, calls } = qwenCtx()
  const adapter = createSessionPromptAdapter({
    ctx,
    agent: { model: { current: async () => ({ provider: 'session-provider', model: 'vision-model' }) } },
    taskId: 'task-qwen',
    visionImage: image,
    visionAuthorization: authorization,
    allowVisionInput: true,
  })
  const patch = await adapter.build(qwenInput(), {})
  assert.equal(patch.positivePrompt, qwenPatch().positivePrompt)
  assert.equal(patch.negativePrompt, qwenPatch().negativePrompt)
  assert.equal(calls.saved.length, 1)
  assert.equal(calls.saved[0].name, 'image-1')
  assert.equal(calls.saved[0].mediaType, 'image/png')
  assert.deepEqual(calls.saved[0].data, QWEN_PNG)
  const request = calls.request
  assert.match(request.messages[0].content[0].text, /必须使用中文自然语言/)
  assert.match(request.messages[0].content[0].text, /整图参考直接创作/)
  assert.match(request.messages[0].content[0].text, /RMBG/)
  assert.match(request.messages[1].content[0].text, /直接观察随附原图/)
  assert.match(request.messages[1].content[0].text, /当前素材位原图：image-1/)
  assert.match(request.messages[1].content[0].text, /整图参考直接创作/)
  assert.match(request.messages[1].content[0].text, /蓝图工作流（本地固定，不可覆盖）：qwen-image-2\.1-direct-v1/)
  assert.equal(request.messages[1].content[1].type, 'image')
  assert.equal(request.messages[1].content[1].attachment.attachmentId, 'qwen-attachment')
  assert.equal(request.purpose, 'product-page-prompt')
})

test('Qwen prompt adapter blocks missing or mismatched authorization before any model call', async (t) => {
  const { image, authorization } = await qwenFixture(t)
  for (const options of [
    { allowVisionInput: false, visionImage: image, visionAuthorization: authorization },
    { allowVisionInput: true, visionImage: image, visionAuthorization: { ...authorization, taskId: 'other-task' } },
    { allowVisionInput: true, visionImage: image, visionAuthorization: { ...authorization, sourceImageId: 'other-image' } },
    { allowVisionInput: true, visionImage: { ...image, taskId: 'other-task' }, visionAuthorization: authorization },
  ]) {
    const { ctx, calls } = qwenCtx()
    const adapter = createSessionPromptAdapter({
      ctx,
      agent: { model: { current: async () => ({ provider: 'session-provider', model: 'vision-model' }) } },
      taskId: 'task-qwen',
      ...options,
    })
    await assert.rejects(adapter.build(qwenInput(), {}), { code: 'AUTHORIZATION_REQUIRED' })
    assert.equal(calls.resolved, 0)
    assert.equal(calls.prepared, 0)
    assert.equal(calls.streamed, 0)
    assert.equal(calls.saved.length, 0)
  }
})

test('Qwen prompt adapter fails attachment checks on source mismatch/hash/magic without fallback or model calls', async (t) => {
  const { image, authorization } = await qwenFixture(t)
  const cases = [
    { input: qwenInput({ assetSpec: { ...qwenInput().assetSpec, sourceImageId: 'other-source' } }) },
    { image: { ...image, hash: createHash('sha256').update('other-bytes').digest('hex') } },
    { image: { ...image, hash: 'not-a-sha256' } },
  ]
  for (const item of cases) {
    const { ctx, calls } = qwenCtx()
    const chosenImage = item.image ?? image
    const adapter = createSessionPromptAdapter({
      ctx,
      agent: { model: { current: async () => ({ provider: 'session-provider', model: 'vision-model' }) } },
      taskId: 'task-qwen',
      visionImage: chosenImage,
      visionAuthorization: { ...authorization, sourceHash: chosenImage.hash },
      allowVisionInput: true,
    })
    await assert.rejects(adapter.build(item.input ?? qwenInput(), {}), { code: 'ATTACHMENT_ERROR' })
    assert.equal(calls.resolved, 0)
    assert.equal(calls.prepared, 0)
    assert.equal(calls.streamed, 0)
    assert.equal(calls.saved.length, 0)
  }
  const directory = await mkdtemp(join(tmpdir(), 'dsh-qwen-prompt-nonimage-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const badPath = join(directory, 'source.png')
  const badBytes = Buffer.from('not an image at all')
  await writeFile(badPath, badBytes)
  const badHash = createHash('sha256').update(badBytes).digest('hex')
  const { ctx, calls } = qwenCtx()
  const adapter = createSessionPromptAdapter({
    ctx,
    agent: { model: { current: async () => ({ provider: 'session-provider', model: 'vision-model' }) } },
    taskId: 'task-qwen',
    visionImage: { taskId: 'task-qwen', id: 'image-1', path: badPath, hash: badHash },
    visionAuthorization: { taskId: 'task-qwen', sourceImageId: 'image-1', sourceHash: badHash, privacyAcknowledged: true },
    allowVisionInput: true,
  })
  await assert.rejects(adapter.build(qwenInput(), {}), { code: 'ATTACHMENT_ERROR' })
  assert.equal(calls.resolved, 0)
  assert.equal(calls.saved.length, 0)
})

test('Qwen prompt adapter fails closed on rejected model output, unsupported models and attachment save errors', async (t) => {
  const { image, authorization } = await qwenFixture(t)
  const buildAdapter = (options) => {
    const harness = qwenCtx(options)
    const adapter = createSessionPromptAdapter({
      ctx: harness.ctx,
      agent: { model: { current: async () => ({ provider: 'session-provider', model: 'vision-model' }) } },
      taskId: 'task-qwen',
      visionImage: image,
      visionAuthorization: authorization,
      allowVisionInput: true,
    })
    return { adapter, calls: harness.calls }
  }
  const rejectedOutputs = [
    qwenPatch({ positivePrompt: 'clean studio background, soft light' }),
    qwenPatch({ negativePrompt: '   ' }),
    qwenPatch({ negativePrompt: '文字，水印，模糊' }),
  ]
  for (const output of rejectedOutputs) {
    const { adapter } = buildAdapter({ output })
    await assert.rejects(adapter.build(qwenInput(), {}), { code: 'INVALID_OUTPUT' })
  }
  const textOnly = buildAdapter({ modalities: ['text'] })
  await assert.rejects(textOnly.adapter.build(qwenInput(), {}), { code: 'UNSUPPORTED_MODEL' })
  assert.equal(textOnly.calls.prepared, 0)
  assert.equal(textOnly.calls.streamed, 0)
  const saveFailure = buildAdapter({ saveError: new Error('attachment store offline') })
  await assert.rejects(saveFailure.adapter.build(qwenInput(), {}), { code: 'ATTACHMENT_ERROR' })
  assert.equal(saveFailure.calls.prepared, 0)
  assert.equal(saveFailure.calls.streamed, 0)
  const prepareFailure = buildAdapter({ prepareError: new Error('model offline') })
  await assert.rejects(prepareFailure.adapter.build(qwenInput(), {}), { code: 'MODEL_UNAVAILABLE' })
  assert.equal(prepareFailure.calls.streamed, 0)
})

test('adapter rejects a model patch that tries to override the blueprint route, module, layout or workflow', async () => {
  for (const extra of [
    { workflowRoute: 'sharp-layout' },
    { processingRoute: 'source-preserving-layout' },
    { workflowId: 'product-fidelity-v1' },
    { moduleId: 'hero' },
    { layoutId: 'hero-centered' },
  ]) {
    const ctx = {
      llm: {
        resolveModelInfo: async () => ({ inputModalities: ['text'] }),
        prepareCall: async () => ({
          async stream() {
            return (async function * () {
              yield { type: 'text-delta', text: JSON.stringify({ ...PATCH, ...extra }) }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }),
      },
    }
    const adapter = createSessionPromptAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
    await assert.rejects(adapter.build({
      assetSpec: { role: 'main-square', width: 100, height: 100 },
      productFacts: { productId: 'p1', facts: [], observedVisuals: [], uncertainties: [], forbiddenClaims: [] },
      categoryProfile: { categoryId: 'accessory' },
      provider: { id: 'comfyui', capabilities: {} },
      budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
    }, {}), { code: 'INVALID_OUTPUT' })
  }
})

test('adapter rejects a stream that never finishes', async () => {
  const ctx = {
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'] }),
      prepareCall: async () => ({
        async stream() {
          return (async function * () {
            yield { type: 'text-delta', text: '{"positivePrompt":"x"' }
          })()
        },
      }),
    },
  }
  const adapter = createSessionPromptAdapter({ ctx, agent: { model: { current: async () => ({ provider: 'p', model: 'm' }) } } })
  await assert.rejects(adapter.build({
    assetSpec: { role: 'main-square', width: 100, height: 100 },
    productFacts: { productId: 'p1', facts: [], observedVisuals: [], uncertainties: [], forbiddenClaims: [] },
    categoryProfile: { categoryId: 'accessory' },
    provider: { id: 'comfyui', capabilities: {} },
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
  }, {}), /did not finish successfully/)
})
