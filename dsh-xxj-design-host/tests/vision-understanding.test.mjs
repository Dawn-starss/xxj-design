import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createDshProductGroupingAdapter, createDshProductUnderstandingAdapter } from '../vision-understanding.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')

function requirements() {
  return {
    platform: 'generic-ecommerce', audience: 'buyers', brandTone: 'clear', scenes: ['product page'],
    priceBand: 'mid', intendedUse: 'listing', restrictions: [],
    authorization: { cloudProcessing: true, budgetCny: 10, privacyAcknowledged: true }, assumptions: [],
  }
}

function understanding(images) {
  return {
    requirements: requirements(),
    observations: [{ productId: 'group-1', productType: 'product', quantity: 1, colors: [], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [], observations: [{ text: 'A product is visible', evidenceRefs: ['source:image-1'] }], uncertainties: [] }],
    facts: [], grouping: [{ productId: 'group-1', sourceImageIds: ['image-1'], primaryImageId: 'image-1' }],
    conflicts: [], questions: [], model: 'test-provider/test-model', source: 'ai',
    analyzedSourceHashes: { 'image-1': createHash('sha256').update(PNG).digest('hex') }, answersRevision: 0,
  }
}

async function fixture(t, data = PNG) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-vision-understanding-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'source.png')
  await writeFile(path, data)
  return {
    image: { id: 'image-1', path, hash: createHash('sha256').update(data).digest('hex'), mimeType: 'image/png' },
    input: { requirements: requirements(), images: [{ id: 'image-1', path, hash: createHash('sha256').update(data).digest('hex'), mimeType: 'image/png' }], answers: {} },
  }
}

function harness(output, options = {}) {
  const calls = { resolved: [], prepared: [], saved: [], streams: [] }
  const prepared = {
    ...(options.preparedModalities ? { inputModalities: options.preparedModalities } : {}),
    async stream(request) {
      calls.streams.push(request)
      if (options.streamError) throw options.streamError
      const chunks = options.chunks ?? [
        { type: 'text-delta', text: output },
        { type: 'finish', reason: { kind: 'stop' } },
        { type: 'metadata', ignored: true },
      ]
      return (async function * () { yield * chunks })()
    },
  }
  const ctx = {
    exec: { agent: {
      model: { current: async () => ({ provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' }) },
      options: { provider: 'options-provider', model: 'options-model' },
      sessionId: 'session-1',
      session: { requestHeader: async () => ({ config: { provider: 'header-provider', model: 'header-model' } }) },
    } },
    llm: {
      async resolveModelInfo(provider, model, signal) {
        calls.resolved.push({ provider, model, signal })
        if (options.resolveError) throw options.resolveError
        return { inputModalities: options.modalities ?? ['text', 'image'] }
      },
      async prepareCall(config, signal) {
        calls.prepared.push({ config, signal })
        return prepared
      },
    },
    attachments: {
      async saveImage(image) {
        calls.saved.push(image)
        return { attachmentId: 'core-attachment', sha256: 'core-rehashed-value' }
      },
    },
  }
  return { adapter: createDshProductUnderstandingAdapter(ctx), ctx, calls }
}

function groupingHarness(output, options = {}) {
  const calls = { resolved: [], prepared: [], saved: [], streams: [] }
  const prepared = {
    ...(options.preparedModalities ? { inputModalities: options.preparedModalities } : {}),
    async stream(request) {
      calls.streams.push(request)
      if (options.streamError) throw options.streamError
      const chunks = options.chunks ?? [
        { type: 'text-delta', text: output },
        { type: 'finish', reason: { kind: 'stop' } },
      ]
      return (async function * () { yield * chunks })()
    },
  }
  const ctx = {
    llm: {
      async resolveModelInfo(provider, model, signal) {
        calls.resolved.push({ provider, model, signal })
        return { inputModalities: options.modalities ?? ['text', 'image'] }
      },
      async prepareCall(config, signal) {
        calls.prepared.push({ config, signal })
        return prepared
      },
    },
    attachments: {
      async saveImage(image) {
        calls.saved.push(image)
        return { attachmentId: 'grouping-attachment' }
      },
    },
  }
  const agent = {
    model: { current: async () => ({ provider: 'test-provider', model: 'test-model' }) },
    sessionId: 'test-session-id',
  }
  return { adapter: createDshProductGroupingAdapter(ctx), agent, ctx, calls }
}

async function assertSanitizedError(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code)
    assert.equal(error.message.includes('raw-provider-secret'), false)
    assert.equal(error.message.includes('malformed-raw-output'), false)
    return true
  })
}

test('success verifies and attaches the image and streams strict JSON with current model controls', async (t) => {
  const expected = understanding()
  const { input, image } = await fixture(t)
  const { adapter, calls } = harness(JSON.stringify(expected))
  const controller = new AbortController()
  assert.equal(adapter.id, 'dsh-current-session-vision')
  assert.deepEqual(await adapter.understand(input, { signal: controller.signal }), expected)
  assert.deepEqual(calls.resolved, [{ provider: 'test-provider', model: 'test-model', signal: controller.signal }])
  assert.deepEqual(calls.prepared, [{ config: { provider: 'test-provider', model: 'test-model', reasoningEffort: 'high' }, signal: controller.signal }])
  assert.equal(calls.saved.length, 1)
  assert.equal(calls.saved[0].name, 'image-1')
  assert.equal(calls.saved[0].mediaType, 'image/png')
  assert.deepEqual(calls.saved[0].data, PNG)
  assert.equal(calls.streams.length, 1)
  const request = calls.streams[0]
  assert.equal(request.provider, 'test-provider')
  assert.equal(request.model, 'test-model')
  assert.equal(request.signal, controller.signal)
  assert.equal(request.sessionId, 'session-1')
  assert.equal(request.purpose, 'product-understanding')
  assert.equal(request.messages[0].content[1].attachment.sha256, 'core-rehashed-value')
  const prompt = request.messages[0].content[0].text
  assert.equal(prompt.includes(image.path), false)
  assert.equal(prompt.includes('source:<id>'), true)
  assert.equal(prompt.includes('ordinary conversation facts'), true)
  assert.equal(prompt.includes('userInput contains current supplemental wording and per-product facts'), true)
  assert.equal(prompt.includes('primaryImageId'), true)
  assert.equal(prompt.includes('not merely the first uploaded image'), true)
  assert.equal(prompt.includes('never invent a view or perspective'), true)
  assert.equal(prompt.includes('partition every input image exactly once'), true)
  assert.equal(prompt.includes('at most 3 questions'), true)
  assert.equal(prompt.includes('Never set duplicateOf and never use resolution "exclude-duplicate"'), true)
  assert.equal(prompt.includes(image.hash), true)
})

test('single json fence is accepted without surrounding prose', async (t) => {
  const expected = understanding()
  const { input } = await fixture(t)
  const { adapter } = harness('```json\n' + JSON.stringify(expected) + '\n```')
  assert.deepEqual(await adapter.understand(input), expected)
})

test('missing authorization fails before model resolution or attachment access', async (t) => {
  const { input } = await fixture(t)
  for (const authorization of [
    { cloudProcessing: true, privacyAcknowledged: false },
    { cloudProcessing: false, privacyAcknowledged: false },
  ]) {
    const { adapter, ctx, calls } = harness('{}')
    input.requirements.authorization = authorization
    let accessed = false
    Object.defineProperty(ctx, 'llm', { get() { accessed = true; throw new Error('must not access') } })
    await assert.rejects(adapter.understand(input), { code: 'AUTHORIZATION_REQUIRED' })
    assert.equal(accessed, false)
    assert.equal(calls.resolved.length, 0)
    assert.equal(calls.saved.length, 0)
    input.requirements.authorization = { cloudProcessing: true, privacyAcknowledged: true }
  }
})

test('local-only authorization permits plugin vision analysis without authorizing cloud generation', async (t) => {
  const expected = understanding()
  expected.requirements.authorization = { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }
  const { input } = await fixture(t)
  input.requirements = expected.requirements
  const { adapter, calls } = harness(JSON.stringify(expected))
  assert.deepEqual(await adapter.understand(input), expected)
  assert.equal(calls.saved.length, 1)
  assert.equal(calls.streams.length, 1)
})

test('text-only model fails closed without attachments or stream calls', async (t) => {
  const { input } = await fixture(t)
  const { adapter, calls } = harness('{}', { modalities: ['text'] })
  await assert.rejects(adapter.understand(input), { code: 'UNSUPPORTED_MODEL' })
  assert.equal(calls.saved.length, 0)
  assert.equal(calls.streams.length, 0)
})

test('prepared text-only modalities also fail closed', async (t) => {
  const { input } = await fixture(t)
  const { adapter, calls } = harness('{}', { preparedModalities: ['text'] })
  await assert.rejects(adapter.understand(input), { code: 'UNSUPPORTED_MODEL' })
  assert.equal(calls.saved.length, 0)
  assert.equal(calls.streams.length, 0)
})

test('non-stop terminal finish rejects partial output without leaking provider failure', async (t) => {
  const { input } = await fixture(t)
  const { adapter } = harness('', { chunks: [
    { type: 'text-delta', text: '{"partial":' },
    { type: 'finish', reason: { kind: 'error', failure: { message: 'raw-provider-secret' } } },
  ] })
  await assertSanitizedError(adapter.understand(input), 'PROVIDER_ERROR')
})

test('multiple terminal finishes are rejected', async (t) => {
  const { input } = await fixture(t)
  const { adapter } = harness('{}', { chunks: [
    { type: 'finish', reason: { kind: 'stop' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ] })
  await assert.rejects(adapter.understand(input), { code: 'INVALID_OUTPUT' })
})

test('malformed JSON is rejected without including raw model output', async (t) => {
  const { input } = await fixture(t)
  const { adapter } = harness('malformed-raw-output')
  await assertSanitizedError(adapter.understand(input), 'INVALID_OUTPUT')
})

test('prose around a fenced JSON block is rejected', async (t) => {
  const { input } = await fixture(t)
  const { adapter } = harness('Here is the result:\n```json\n{}\n```')
  await assert.rejects(adapter.understand(input), { code: 'INVALID_OUTPUT' })
})

test('adapter text larger than 256 KiB is rejected before parsing', async (t) => {
  const { input } = await fixture(t)
  const { adapter } = harness(' '.repeat(256 * 1024 + 1))
  await assert.rejects(adapter.understand(input), { code: 'INVALID_OUTPUT' })
})

test('hash mismatch fails before attachment save', async (t) => {
  const { input } = await fixture(t)
  input.images[0].hash = '0'.repeat(64)
  const { adapter, calls } = harness('{}')
  await assert.rejects(adapter.understand(input), { code: 'INVALID_INPUT' })
  assert.equal(calls.saved.length, 0)
  assert.equal(calls.streams.length, 0)
})

test('synchronous model resolution and attachment service failures fail closed', async (t) => {
  const { input } = await fixture(t)
  const { adapter, ctx } = harness(JSON.stringify(understanding()))
  ctx.exec.agent.model.current = () => ({ provider: 'test-provider', model: 'test-model' })
  assert.deepEqual(await adapter.understand(input), understanding())
  ctx.attachments.saveImage = async () => { throw new Error('sharp native module unavailable') }
  await assert.rejects(adapter.understand(input), { code: 'ATTACHMENT_ERROR' })
})

test('model resolution falls back to header config then options and fails closed when incomplete', async (t) => {
  const { input } = await fixture(t)
  const first = harness(JSON.stringify(understanding()))
  first.ctx.exec.agent.model.current = async () => ({ provider: 'current-only' })
  assert.deepEqual(await first.adapter.understand(input), understanding())
  assert.equal(first.calls.resolved[0].provider, 'header-provider')
  assert.equal(first.calls.resolved[0].model, 'header-model')

  const second = harness(JSON.stringify(understanding()))
  second.ctx.exec.agent.model.current = async () => ({ provider: 'current-only' })
  second.ctx.exec.agent.session.requestHeader = async () => ({ config: { provider: 'header-only' } })
  assert.deepEqual(await second.adapter.understand(input), understanding())
  assert.equal(second.calls.resolved[0].provider, 'options-provider')
  assert.equal(second.calls.resolved[0].model, 'options-model')

  const third = harness('{}')
  third.ctx.exec.agent.model.current = async () => undefined
  third.ctx.exec.agent.session.requestHeader = async () => ({})
  third.ctx.exec.agent.options = { provider: 'provider-only' }
  await assert.rejects(third.adapter.understand(input), { code: 'MODEL_UNAVAILABLE' })
  assert.equal(third.calls.resolved.length, 0)
  assert.equal(third.calls.saved.length, 0)
})

test('current model resolution failure can fall back to header config', async (t) => {
  const { input } = await fixture(t)
  const ctxModel = { provider: 'header-provider', model: 'header-model' }
  let resolvedProvider
  const ctx = {
    exec: { agent: { model: { current: async () => { throw new Error('raw-provider-secret') } }, session: { requestHeader: async () => ({ config: ctxModel }) } } },
    llm: { resolveModelInfo: async (provider) => { resolvedProvider = provider; return { inputModalities: ['image'] } }, prepareCall: async () => ({ stream: async function * () { yield { type: 'text-delta', text: JSON.stringify(understanding()) }; yield { type: 'finish', reason: { kind: 'stop' } } } }) },
    attachments: { saveImage: async () => ({ id: 'attachment' }) },
  }
  assert.deepEqual(await createDshProductUnderstandingAdapter(ctx).understand(input), understanding())
  assert.equal(resolvedProvider, 'header-provider')
})

test('passed agent supplies model selection and sessionId when ctx.exec is unavailable', async (t) => {
  const expected = understanding()
  const { input } = await fixture(t)
  const { adapter, ctx, calls } = harness(JSON.stringify(expected))
  delete ctx.exec
  const agent = {
    model: { current: async () => ({ provider: 'passed-provider', model: 'passed-model', reasoningEffort: 'medium' }) },
    sessionId: 'passed-session-id',
    options: { provider: 'ignored-provider', model: 'ignored-model' },
  }
  assert.deepEqual(await adapter.understand(input, { agent }), expected)
  assert.deepEqual(calls.resolved, [{ provider: 'passed-provider', model: 'passed-model', signal: undefined }])
  assert.deepEqual(calls.prepared, [{ config: { provider: 'passed-provider', model: 'passed-model', reasoningEffort: 'medium' }, signal: undefined }])
  assert.equal(calls.streams[0].provider, 'passed-provider')
  assert.equal(calls.streams[0].model, 'passed-model')
  assert.equal(calls.streams[0].sessionId, 'passed-session-id')
})

test('cancellation is sanitized and prevents image attachment', async (t) => {
  const { input } = await fixture(t)
  const { adapter, calls } = harness('{}')
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(adapter.understand(input, { signal: controller.signal }), { code: 'ABORTED' })
  assert.equal(calls.resolved.length, 0)
  assert.equal(calls.saved.length, 0)
})

test('stream abort errors are sanitized as cancellation', async (t) => {
  const { input } = await fixture(t)
  const controller = new AbortController()
  const { adapter } = harness('{}', { streamError: Object.assign(new Error('raw-provider-secret'), { name: 'AbortError' }) })
  controller.abort()
  await assert.rejects(adapter.understand(input, { signal: controller.signal }), { code: 'ABORTED' })
})

test('unsupported magic bytes fail without attachment or stream calls', async (t) => {
  const { input } = await fixture(t, Buffer.from('not an image'))
  const { adapter, calls } = harness('{}')
  await assert.rejects(adapter.understand(input), { code: 'INVALID_INPUT' })
  assert.equal(calls.saved.length, 0)
  assert.equal(calls.streams.length, 0)
})

test('missing language model and attachment services produce sanitized adapter errors', async (t) => {
  const { input } = await fixture(t)
  await assert.rejects(createDshProductUnderstandingAdapter({}).understand(input), { code: 'SERVICE_UNAVAILABLE' })
  const missingLlm = harness('{}')
  missingLlm.ctx.llm = {}
  await assert.rejects(missingLlm.adapter.understand(input), { code: 'SERVICE_UNAVAILABLE' })
  const missingAttachments = harness('{}')
  missingAttachments.ctx.attachments = {}
  await assert.rejects(missingAttachments.adapter.understand(input), { code: 'SERVICE_UNAVAILABLE' })
})

function groupingInput(source) {
  return {
    authorization: { privacyAcknowledged: true, cloudProcessing: true },
    images: [{ id: 'image-1', path: source.image.path, hash: source.image.hash }],
    answers: { audience: 'buyers' },
  }
}

test('grouping success partitions images and uses the passed current-session agent', async (t) => {
  const source = await fixture(t)
  const input = groupingInput(source)
  const expected = { groups: [{ productId: 'product-1', sourceImageIds: ['image-1'], primaryImageId: 'image-1' }] }
  const { adapter, ctx, calls } = groupingHarness(JSON.stringify(expected))
  const agent = {
    model: { current: async () => ({ provider: 'grouping-provider', model: 'grouping-model', reasoningEffort: 'low' }) },
    sessionId: 'grouping-session-id',
  }
  assert.equal(adapter.id, 'dsh-current-session-vision-grouping')
  assert.deepEqual(await adapter.suggest(input, { agent }), expected)
  assert.deepEqual(calls.resolved, [{ provider: 'grouping-provider', model: 'grouping-model', signal: undefined }])
  assert.deepEqual(calls.prepared, [{ config: { provider: 'grouping-provider', model: 'grouping-model', reasoningEffort: 'low' }, signal: undefined }])
  assert.equal(calls.saved.length, 1)
  assert.deepEqual(calls.saved[0].data, PNG)
  const request = calls.streams[0]
  assert.equal(request.provider, 'grouping-provider')
  assert.equal(request.model, 'grouping-model')
  assert.equal(request.sessionId, 'grouping-session-id')
  assert.equal(request.purpose, 'product-grouping')
  assert.equal(request.messages[0].content[1].attachment.attachmentId, 'grouping-attachment')
  const prompt = request.messages[0].content[0].text
  assert.equal(prompt.includes(source.image.path), false)
  assert.equal(prompt.includes(source.image.hash), true)
  assert.equal(prompt.includes('Every input image must appear exactly once'), true)
  assert.equal(prompt.includes('not automatically the first ID'), true)
  assert.equal(prompt.includes('Keep different views of the same product together'), true)
  assert.equal(prompt.includes('Do not infer a view you cannot see'), true)
  assert.equal(prompt.includes('Do not include duplicateOf, conflicts, questions'), true)
  assert.equal(ctx.exec, undefined)
})

test('grouping authorization is required before service, model, or image access', async (t) => {
  const source = await fixture(t)
  for (const authorization of [
    { privacyAcknowledged: false, cloudProcessing: true },
    { privacyAcknowledged: false, cloudProcessing: false },
  ]) {
    const input = groupingInput(source)
    input.authorization = authorization
    const { adapter, agent, ctx, calls } = groupingHarness('{}')
    let accessed = false
    Object.defineProperty(ctx, 'llm', { get() { accessed = true; throw new Error('must not access') } })
    await assert.rejects(adapter.suggest(input, { agent }), { code: 'AUTHORIZATION_REQUIRED' })
    assert.equal(accessed, false)
    assert.equal(calls.saved.length, 0)
    assert.equal(calls.streams.length, 0)
  }
})

test('local-only authorization permits grouping without authorizing cloud generation', async (t) => {
  const source = await fixture(t)
  const input = groupingInput(source)
  input.authorization = { privacyAcknowledged: true, cloudProcessing: false }
  const expected = { groups: [{ productId: 'product-1', sourceImageIds: ['image-1'], primaryImageId: 'image-1' }] }
  const { adapter, agent, calls } = groupingHarness(JSON.stringify(expected))
  assert.deepEqual(await adapter.suggest(input, { agent }), expected)
  assert.equal(calls.saved.length, 1)
  assert.equal(calls.streams.length, 1)
})

test('grouping text-only model fails closed without attachment or stream calls', async (t) => {
  const input = groupingInput(await fixture(t))
  const { adapter, agent, calls } = groupingHarness('{}', { modalities: ['text'] })
  await assert.rejects(adapter.suggest(input, { agent }), { code: 'UNSUPPORTED_MODEL' })
  assert.equal(calls.saved.length, 0)
  assert.equal(calls.streams.length, 0)
})

test('grouping hash mismatch fails before attachment or stream calls', async (t) => {
  const input = groupingInput(await fixture(t))
  input.images[0].hash = '0'.repeat(64)
  const { adapter, agent, calls } = groupingHarness('{}')
  await assert.rejects(adapter.suggest(input, { agent }), { code: 'INVALID_INPUT' })
  assert.equal(calls.saved.length, 0)
  assert.equal(calls.streams.length, 0)
})

test('grouping cancellation prevents image attachment and model calls', async (t) => {
  const input = groupingInput(await fixture(t))
  const { adapter, agent, calls } = groupingHarness('{}')
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(adapter.suggest(input, { signal: controller.signal, agent }), { code: 'ABORTED' })
  assert.equal(calls.resolved.length, 0)
  assert.equal(calls.saved.length, 0)
  assert.equal(calls.streams.length, 0)
})

test('grouping rejects incomplete and duplicate image coverage', async (t) => {
  const source = await fixture(t)
  const input = groupingInput(source)
  const secondPath = join(source.image.path, '..', 'second.png')
  await writeFile(secondPath, PNG)
  input.images.push({ id: 'image-2', path: secondPath, hash: source.image.hash })
  const incomplete = { groups: [{ productId: 'product-1', sourceImageIds: ['image-1'], primaryImageId: 'image-1' }] }
  const missing = groupingHarness(JSON.stringify(incomplete))
  await assert.rejects(missing.adapter.suggest(input, { agent: missing.agent }), { code: 'INVALID_OUTPUT' })

  const duplicate = { groups: [
    { productId: 'product-1', sourceImageIds: ['image-1', 'image-2'], primaryImageId: 'image-1' },
    { productId: 'product-2', sourceImageIds: ['image-2'], primaryImageId: 'image-2' },
  ] }
  const overlapping = groupingHarness(JSON.stringify(duplicate))
  await assert.rejects(overlapping.adapter.suggest(input, { agent: overlapping.agent }), { code: 'INVALID_OUTPUT' })
})
