import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import test from 'node:test'
import type { GenerationRequest, GenerationResult, ImageProvider, ProviderCapabilities, ProviderContext, ProviderHealth } from '../src/core/types.ts'
import { RoutedProvider } from '../src/providers/router.ts'
import { ProviderGenerationError } from '../src/providers/generationError.ts'

const capabilities: ProviderCapabilities = {
  referenceImages: true,
  imageToImage: true,
  maskInpaint: false,
  textRendering: false,
  maxBatch: 1,
  supportedRatios: ['1:1', '3:4'],
  localOnly: true,
}

class StubProvider implements ImageProvider {
  readonly capabilities = capabilities
  calls = 0
  requests: GenerationRequest[] = []
  health: ProviderHealth = { ok: true, detail: 'stub-ok' }

  constructor(readonly id: string, private readonly behavior: 'success' | 'error' | 'health-error' = 'success') {}

  async healthcheck(): Promise<ProviderHealth> {
    if (this.behavior === 'health-error') return { ok: false, detail: 'stub-unavailable' }
    return this.health
  }

  async generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult> {
    this.calls += 1
    this.requests.push(request)
    if (this.behavior === 'error') throw new Error('stub generation failed')
    return {
      assetId: request.assetSpec.id,
      providerId: this.id,
      workflowId: request.workflowId,
      seed: request.seed ?? 1,
      outputPaths: [],
      editableLayers: ['scene', 'text'],
      usage: { attempts: 1, successes: 1, cloudCalls: 0 },
      warnings: [],
      provenance: {
        inputHashes: [],
        promptVersion: 'stub-v1',
        createdAt: (context.now?.() ?? new Date()).toISOString(),
      },
    }
  }
}

function makeRequest(role = 'main-square', maxTotalCalls = 2): GenerationRequest {
  return {
    idempotencyKey: 'route-' + role + '-' + maxTotalCalls,
    assetSpec: {
      id: 'asset-1',
      kind: 'main',
      role,
      salesTask: '展示商品',
      width: 1440,
      height: role === 'main-portrait' ? 1920 : 1440,
      sourceImageId: 'source-1',
      requiredFacts: [],
      priority: 1,
    },
    sourceImages: ['/tmp/source.png'],
    prompt: {
      positivePrompt: 'product on clean background',
      negativePrompt: 'text, watermark, logo, deformed product',
      subjectLocks: [],
      sceneBrief: 'clean studio',
      lightingBrief: 'soft light',
      compositionBrief: 'centered',
      colorBrief: 'neutral',
      controlHints: [],
      textExclusion: ['text', 'watermark', 'logo'],
      uncertaintyFlags: [],
      workflowRoute: 'comfyui-img2img',
      confidence: 0.8,
      reasoningSummary: 'test',
    },
    providerId: 'router',
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls },
    privacy: { allowUpload: false },
  }
}

test('RoutedProvider forwards cancellation to healthcheck and does not fall back while probing', async () => {
  const controller = new AbortController()
  const primary = new StubProvider('comfyui')
  const fallback = new StubProvider('sharp')
  let receivedContext: ProviderContext | undefined
  primary.healthcheck = async (context?: ProviderContext) => {
    receivedContext = context
    return new Promise<ProviderHealth>(() => {})
  }
  const router = new RoutedProvider({ primary, fallback })
  const pending = router.generate(makeRequest(), { signal: controller.signal })
  const cancelled = new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
  })
  controller.abort(new Error('route cancelled'))
  await assert.rejects(Promise.race([pending, cancelled]), /route cancelled/)
  assert.equal(receivedContext?.signal, controller.signal)
  assert.equal(primary.calls, 0)
  assert.equal(fallback.calls, 0)
})

test('RoutedProvider sends non-white assets to the primary provider and preserves local usage', async () => {
  const primary = new StubProvider('comfyui')
  const fallback = new StubProvider('sharp')
  const router = new RoutedProvider({ primary, fallback })
  const result = await router.generate(makeRequest(), {})
  assert.equal(result.providerId, 'comfyui')
  assert.equal(result.workflowId, 'product-fidelity-v1')
  assert.deepEqual(result.usage, { attempts: 1, successes: 1, cloudCalls: 0 })
  assert.equal(primary.calls, 1)
  assert.equal(fallback.calls, 0)
  assert.equal(primary.requests[0]?.providerId, 'comfyui')
  assert.equal(router.getCallCount(), 1)
})

test('RoutedProvider counts a failed primary attempt and falls back to Sharp', async () => {
  const primary = new StubProvider('comfyui', 'error')
  const fallback = new StubProvider('sharp')
  const router = new RoutedProvider({ primary, fallback })
  const result = await router.generate(makeRequest(), {})
  assert.equal(result.providerId, 'sharp')
  assert.equal(result.usage.attempts, 2)
  assert.equal(result.usage.cloudCalls, 0)
  assert.match(result.warnings.join('；'), /fell back to sharp/)
  assert.equal(primary.calls, 1)
  assert.equal(fallback.calls, 1)
  assert.equal(fallback.requests[0]?.providerId, 'sharp')
  assert.equal(router.getCallCount(), 2)
})

test('RoutedProvider falls back when the primary healthcheck fails without counting a generation attempt', async () => {
  const primary = new StubProvider('comfyui', 'health-error')
  const fallback = new StubProvider('sharp')
  const router = new RoutedProvider({ primary, fallback })
  const result = await router.generate(makeRequest(), {})
  assert.equal(result.providerId, 'sharp')
  assert.equal(result.usage.attempts, 1)
  assert.equal(primary.calls, 0)
  assert.equal(fallback.calls, 1)
  assert.equal(router.getCallCount(), 1)
})

test('RoutedProvider always routes white-background assets to the deterministic compositor', async () => {
  const primary = new StubProvider('comfyui')
  const fallback = new StubProvider('sharp')
  const router = new RoutedProvider({ primary, fallback })
  const result = await router.generate(makeRequest('white-background'), {})
  assert.equal(result.providerId, 'sharp')
  assert.equal(primary.calls, 0)
  assert.equal(fallback.calls, 1)
})

test('RoutedProvider refuses fallback when the total-call budget is exhausted', async () => {
  const primary = new StubProvider('comfyui', 'error')
  const fallback = new StubProvider('sharp')
  const router = new RoutedProvider({ primary, fallback })
  await assert.rejects(router.generate(makeRequest('main-square', 1), {}), /Generation budget allows only 1 total call/)
  assert.equal(primary.calls, 1)
  assert.equal(fallback.calls, 0)
})

test('RoutedProvider caches fallback results so repeated runs do not repeat failed attempts', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'dsh-router-'))
  try {
    const output = resolve(dir, 'asset.png')
    await writeFile(output, 'cached')
    const primary = new StubProvider('comfyui', 'error')
    const fallback = new StubProvider('sharp')
    const originalGenerate = fallback.generate.bind(fallback)
    fallback.generate = async (request, context) => ({ ...(await originalGenerate(request, context)), outputPaths: [output] })
    const router = new RoutedProvider({ primary, fallback })
    const request = makeRequest()
    const first = await router.generate(request, {})
    const second = await router.generate(request, {})
    assert.deepEqual(second, first)
    assert.equal(primary.calls, 1)
    assert.equal(fallback.calls, 1)
    assert.equal(router.getCallCount(), 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RoutedProvider preserves both failed attempts when primary and fallback fail', async () => {
  const primary = new StubProvider('comfyui', 'error')
  const fallback = new StubProvider('sharp', 'error')
  const router = new RoutedProvider({ primary, fallback })
  await assert.rejects(router.generate(makeRequest(), {}), (error: unknown) => {
    assert.ok(error instanceof ProviderGenerationError)
    assert.deepEqual(error.usage, { attempts: 2, cloudCalls: 0 })
    assert.match(error.message, /primary provider comfyui failed/)
    assert.match(error.message, /fallback provider sharp failed/)
    return true
  })
  assert.equal(primary.calls, 1)
  assert.equal(fallback.calls, 1)
  assert.equal(router.getCallCount(), 2)
})

test('RoutedProvider preserves a failed attempt when fallback is disabled', async () => {
  const primary = new StubProvider('comfyui', 'error')
  const fallback = new StubProvider('sharp')
  const router = new RoutedProvider({ primary, fallback, fallbackEnabled: false })
  await assert.rejects(router.generate(makeRequest(), {}), (error: unknown) => {
    assert.ok(error instanceof ProviderGenerationError)
    assert.deepEqual(error.usage, { attempts: 1, cloudCalls: 0 })
    return true
  })
  assert.equal(primary.calls, 1)
  assert.equal(fallback.calls, 0)
})

test('RoutedProvider routes a Qwen asset by asset workflowId when request workflowId is missing instead of defaulting to SDXL', async () => {
  const primary = new StubProvider('comfyui')
  const fallback = new StubProvider('sharp')
  const router = new RoutedProvider({ primary, fallback })
  const request = makeRequest()
  request.workflowId = undefined
  request.assetSpec.workflowId = 'qwen-image-2.1-direct-v1'
  const result = await router.generate(request, {})
  assert.equal(primary.calls, 1)
  assert.equal(fallback.calls, 0)
  assert.equal(primary.requests[0]?.workflowId, 'qwen-image-2.1-direct-v1')
  assert.equal(result.workflowId, 'qwen-image-2.1-direct-v1')
})

test('RoutedProvider rejects mismatched request/asset workflow ids before any provider call', async () => {
  for (const [requestWorkflowId, assetWorkflowId] of [
    ['product-fidelity-v1', 'qwen-image-2.1-direct-v1'],
    ['qwen-image-2.1-direct-v1', 'product-fidelity-v1'],
  ] as const) {
    const primary = new StubProvider('comfyui')
    const fallback = new StubProvider('sharp')
    let healthchecks = 0
    primary.healthcheck = async () => { healthchecks += 1; return { ok: true } }
    const router = new RoutedProvider({ primary, fallback })
    const request = makeRequest()
    request.workflowId = requestWorkflowId
    request.assetSpec.workflowId = assetWorkflowId
    await assert.rejects(router.generate(request, {}), /workflowId does not match asset workflowId/)
    assert.equal(healthchecks, 0)
    assert.equal(primary.calls, 0)
    assert.equal(fallback.calls, 0)
  }
})

test('RoutedProvider never falls back a failed Qwen request to another provider', async () => {
  const primary = new StubProvider('comfyui', 'error')
  const fallback = new StubProvider('sharp')
  const router = new RoutedProvider({ primary, fallback })
  const request = makeRequest()
  request.workflowId = undefined
  request.assetSpec.workflowId = 'qwen-image-2.1-direct-v1'
  await assert.rejects(router.generate(request, {}), /Qwen direct workflow cannot fall back/)
  assert.equal(primary.calls, 1)
  assert.equal(fallback.calls, 0)
})

test('RoutedProvider rejects cloud budgets and source uploads', async () => {
  const router = new RoutedProvider({ primary: new StubProvider('comfyui'), fallback: new StubProvider('sharp') })
  const cloudRequest = makeRequest()
  cloudRequest.budget = { allowCloud: true, maxCloudCalls: 1, maxTotalCalls: 2 }
  await assert.rejects(router.generate(cloudRequest, {}), /zero-cloud-call/)
  const uploadRequest = makeRequest()
  uploadRequest.privacy = { allowUpload: true }
  await assert.rejects(router.generate(uploadRequest, {}), /does not permit source image uploads/)
})

test('RoutedProvider keeps explicit direct-reference routes pinned and never falls back', async () => {
  for (const behavior of ['error', 'health-error'] as const) {
    const primary = new StubProvider('comfyui', behavior)
    const fallback = new StubProvider('sharp')
    const router = new RoutedProvider({ primary, fallback })
    const request = makeRequest()
    request.idempotencyKey = 'explicit-direct-' + behavior
    request.workflowId = undefined
    request.assetSpec.workflowId = 'qwen-image-2.1-direct-v1'
    request.assetSpec.processingRoute = 'direct-reference-image'
    await assert.rejects(router.generate(request, {}), /Qwen direct workflow cannot fall back/)
    assert.equal(fallback.calls, 0)
    assert.equal(primary.calls, behavior === 'error' ? 1 : 0)
  }
})

test('RoutedProvider rejects a request workflow that conflicts with an explicit layout route before healthcheck', async () => {
  const primary = new StubProvider('comfyui')
  const fallback = new StubProvider('sharp')
  let healthchecks = 0
  primary.healthcheck = async () => { healthchecks += 1; return { ok: true } }
  const router = new RoutedProvider({ primary, fallback })
  const request = makeRequest()
  request.assetSpec.processingRoute = 'source-preserving-layout'
  request.workflowId = 'qwen-image-2.1-direct-v1'
  await assert.rejects(router.generate(request, {}), /request workflow does not match source-preserving-layout/)
  assert.equal(healthchecks, 0)
  assert.equal(primary.calls, 0)
  assert.equal(fallback.calls, 0)
})

test('RoutedProvider rejects idempotency key reuse across processing routes instead of hitting a stale cache', async () => {
  const primary = new StubProvider('comfyui')
  const fallback = new StubProvider('sharp')
  const router = new RoutedProvider({ primary, fallback })
  const request = makeRequest()
  request.idempotencyKey = 'cross-route-cache'
  const first = await router.generate(request, {})
  assert.equal(first.providerId, 'comfyui')
  const changed = makeRequest()
  changed.idempotencyKey = 'cross-route-cache'
  changed.assetSpec.processingRoute = 'source-preserving-img2img'
  changed.assetSpec.workflowId = 'product-fidelity-v1'
  changed.workflowId = 'product-fidelity-v1'
  await assert.rejects(router.generate(changed, {}), /different request or processing route/)
  assert.equal(primary.calls, 1)
  assert.equal(fallback.calls, 0)
})
