import assert from 'node:assert/strict'
import test from 'node:test'
import type { GenerationRequest, GenerationResult } from '../src/core/types.ts'
import { CloudProvider } from '../src/providers/cloudProvider.ts'
import { ProviderGenerationError } from '../src/providers/generationError.ts'

function request(): GenerationRequest {
  return {
    idempotencyKey: 'cloud-1',
    assetSpec: { id: 'asset-1', kind: 'main', role: 'main-square', salesTask: 'test', width: 100, height: 100, sourceImageId: 'source', requiredFacts: [], priority: 1 },
    sourceImages: ['source.png'],
    prompt: { positivePrompt: 'p', negativePrompt: 'n', subjectLocks: [], sceneBrief: 's', lightingBrief: 'l', compositionBrief: 'c', colorBrief: 'c', controlHints: [], textExclusion: [], uncertaintyFlags: [], workflowRoute: 'cloud-explore', confidence: 1, reasoningSummary: 'test' },
    providerId: 'seedream',
    budget: { allowCloud: true, maxCloudCalls: 1, maxTotalCalls: 1 },
    privacy: { allowUpload: true },
  }
}

const generated: GenerationResult = {
  assetId: 'asset-1', providerId: 'transport', model: 'transport-model', outputPaths: ['cloud://one.png'], editableLayers: [],
  usage: { attempts: 1, successes: 1, cloudCalls: 0 }, warnings: [],
  provenance: { inputHashes: [], promptVersion: 'cloud-v1', createdAt: new Date(0).toISOString() },
}

test('CloudProvider forwards cancellation context to the transport healthcheck', async () => {
  const controller = new AbortController()
  let receivedSignal: AbortSignal | undefined
  const provider = new CloudProvider({ id: 'seedream', model: 'seedream-test', transport: {
    healthcheck: async (context) => {
      receivedSignal = context?.signal
      return { ok: true }
    },
    generate: async () => generated,
  } })
  await provider.healthcheck({ signal: controller.signal })
  assert.equal(receivedSignal, controller.signal)
})

test('CloudProvider is disabled by default and never performs implicit network calls', async () => {
  const provider = new CloudProvider({ id: 'seedream', model: 'seedream-test' })
  assert.equal((await provider.healthcheck()).ok, false)
  await assert.rejects(provider.generate(request(), {}), /disabled/)
})

test('CloudProvider forwards a trusted CNY call-cost upper bound without reinterpreting legacy cost', () => {
  const provider = new CloudProvider({
    id: 'seedream', model: 'seedream-test', costPerImage: 0.25, costPerImageCny: 1.5,
  })
  assert.equal(provider.capabilities.costPerImage, 0.25)
  assert.equal(provider.capabilities.costPerImageCny, 1.5)
  const legacyProvider = new CloudProvider({ id: 'legacy', model: 'legacy-model', costPerImage: 0.25 })
  assert.equal(legacyProvider.capabilities.costPerImageCny, undefined)
})

test('CloudProvider enforces cloud budget and upload permission before transport', async () => {
  let calls = 0
  const provider = new CloudProvider({ id: 'seedream', model: 'seedream-test', transport: { generate: async () => { calls += 1; return generated } } })
  const noCloud = request(); noCloud.budget = { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 }
  await assert.rejects(provider.generate(noCloud, {}), /allowCloud=true/)
  const noUpload = request(); noUpload.privacy = { allowUpload: false }
  await assert.rejects(provider.generate(noUpload, {}), /upload permission/)
  assert.equal(calls, 0)
})

test('CloudProvider cancellation before transport records no attempt or call', async () => {
  const controller = new AbortController()
  controller.abort(new Error('cancel before request'))
  let calls = 0
  const provider = new CloudProvider({ id: 'seedream', model: 'seedream-test', transport: {
    generate: async () => { calls += 1; return generated },
  } })
  await assert.rejects(provider.generate(request(), { signal: controller.signal }), /cancel before request/)
  assert.equal(calls, 0)
  assert.equal(provider.getCallCount(), 0)
})

test('CloudProvider preserves structured usage for failed and retried transport calls', async () => {
  let calls = 0
  const provider = new CloudProvider({ id: 'seedream', model: 'test-model', transport: { async generate() { calls += 1; throw new Error('boom') } } })
  await assert.rejects(provider.generate(request(), {}), (error: unknown) => {
    assert.ok(error instanceof ProviderGenerationError)
    assert.deepEqual(error.usage, { attempts: 1, cloudCalls: 1, retry: false })
    return true
  })
  await assert.rejects(provider.generate(request(), {}), (error: unknown) => {
    assert.ok(error instanceof ProviderGenerationError)
    assert.deepEqual(error.usage, { attempts: 1, cloudCalls: 1, retry: true })
    return true
  })
  assert.equal(calls, 2)
  assert.equal(provider.getCallCount(), 2)
})

test('CloudProvider propagates AbortError from an in-flight transport without fallback wrapping', async () => {
  const abortError = new DOMException('transport cancelled', 'AbortError')
  const provider = new CloudProvider({ id: 'seedream', model: 'seedream-test', transport: {
    generate: async () => { throw abortError },
  } })
  await assert.rejects(provider.generate(request(), {}), (error: unknown) => error === abortError)
  assert.equal(provider.getCallCount(), 1)
})

test('CloudProvider rejects a reused idempotency key when request inputs change', async () => {
  let calls = 0
  const provider = new CloudProvider({ id: 'seedream', model: 'seedream-test', transport: {
    generate: async () => { calls += 1; return generated },
  } })
  await provider.generate(request(), {})
  for (const mutate of [
    (value: GenerationRequest) => { value.prompt = { ...value.prompt, positivePrompt: 'different prompt' } },
    (value: GenerationRequest) => { value.sourceImages = ['other.png'] },
    (value: GenerationRequest) => { value.assetSpec = { ...value.assetSpec, width: 200 } },
    (value: GenerationRequest) => { value.budget = { ...value.budget, maxTotalCalls: 2 } },
  ]) {
    const changed = request()
    mutate(changed)
    await assert.rejects(provider.generate(changed, {}), /idempotency key.*different request/i)
  }
  assert.equal(calls, 1)
})

test('CloudProvider counts cloud usage and caches by idempotency key', async () => {
  let calls = 0
  const provider = new CloudProvider({ id: 'seedream', model: 'seedream-test', transport: { generate: async () => { calls += 1; return generated } } })
  const first = await provider.generate(request(), {})
  const second = await provider.generate(request(), {})
  assert.equal(first.model, 'transport-model')
  assert.equal(first.usage.cloudCalls, 1)
  assert.deepEqual(second.outputPaths, first.outputPaths)
  assert.match(second.warnings.join(' '), /Idempotent cache hit/)
  assert.equal(calls, 1)
  assert.equal(provider.getCallCount(), 1)
})

test('CloudProvider rejects explicit local processing routes and local workflow pins before transport', async () => {
  let calls = 0
  const provider = new CloudProvider({ id: 'seedream', model: 'seedream-test', transport: { generate: async () => { calls += 1; return generated } } })
  const explicit = request()
  explicit.assetSpec = { ...explicit.assetSpec, processingRoute: 'direct-reference-image', workflowId: 'qwen-image-2.1-direct-v1' }
  await assert.rejects(provider.generate(explicit, {}), /explicit local image-processing route/)
  const qwen = request()
  qwen.workflowId = 'qwen-image-2.1-direct-v1'
  await assert.rejects(provider.generate(qwen, {}), /local processing workflow/)
  const scene = request()
  scene.assetSpec = {
    ...scene.assetSpec,
    sceneVariant: {
      key: 'studio', sceneId: 'neutral-studio', sceneDirection: 'studio', lightingDirection: 'soft',
      compositionId: 'center', compositionDirection: 'centered', productScale: 0.6, denoise: 0.5,
    },
  }
  await assert.rejects(provider.generate(scene, {}), /local scene\/mask variant/)
  assert.equal(calls, 0)
  const legacy = request()
  legacy.workflowId = 'product-fidelity-v1'
  legacy.assetSpec = { ...legacy.assetSpec, workflowId: 'product-fidelity-v1' }
  await provider.generate(legacy, {})
  assert.equal(calls, 1)
})
