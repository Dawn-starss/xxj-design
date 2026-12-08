import test from 'node:test'
import assert from 'node:assert/strict'
import { FakeProvider } from '../src/providers/fakeProvider.ts'
import { createDefaultRegistry, ProviderRegistry } from '../src/providers/registry.ts'
import type { GenerationRequest } from '../src/core/types.ts'

function makeRequest(idempotencyKey: string): GenerationRequest {
  return {
    idempotencyKey,
    assetSpec: {
      id: 'asset_1',
      kind: 'main',
      role: '首图识别',
      salesTask: '让顾客快速识别商品',
      width: 800,
      height: 800,
      sourceImageId: 'img_1',
      requiredFacts: ['color'],
      priority: 1,
    },
    sourceImages: ['/tmp/product.jpg'],
    prompt: {
      positivePrompt: 'Keep the uploaded product unchanged',
      negativePrompt: 'do not redraw the product',
      subjectLocks: ['商品本体不变'],
      sceneBrief: 'clean studio background',
      lightingBrief: 'soft even light',
      compositionBrief: 'centered product',
      colorBrief: 'white background',
      controlHints: [],
      textExclusion: ['价格', 'SKU'],
      uncertaintyFlags: [],
      workflowRoute: 'sharp-layout',
      confidence: 0.9,
      reasoningSummary: 'Fake local generation',
    },
    providerId: 'fake',
    seed: 7,
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 10 },
    privacy: { allowUpload: false },
  }
}

test('FakeProvider healthcheck is local and healthy', async () => {
  const provider = new FakeProvider()
  const health = await provider.healthcheck()
  assert.equal(health.ok, true)
  assert.equal(provider.capabilities.localOnly, true)
})

test('FakeProvider is deterministic and idempotent by request key', async () => {
  const provider = new FakeProvider()
  const context = { now: () => new Date('2026-12-01T00:00:00.000Z') }
  const request = makeRequest('request-1')
  const first = await provider.generate(request, context)
  const second = await provider.generate(request, context)
  assert.deepEqual(first, second)
  assert.equal(provider.getCallCount(), 1)
  assert.equal(first.providerId, 'fake')
  assert.equal(first.usage.cloudCalls, 0)
  assert.equal(first.usage.successes, 1)
  assert.equal(first.provenance.createdAt, '2026-12-01T00:00:00.000Z')
})

test('FakeProvider rejects an idempotency key reused with a different request', async () => {
  const provider = new FakeProvider()
  const context = { now: () => new Date('2026-12-01T00:00:00.000Z') }
  await provider.generate(makeRequest('request-1'), context)
  const changed = { ...makeRequest('request-1'), seed: 8 }
  await assert.rejects(provider.generate(changed, context), /idempotencyKey reused with a different request: request-1/)
  assert.equal(provider.getCallCount(), 1)
})

test('FakeProvider counts distinct requests separately', async () => {
  const provider = new FakeProvider()
  await provider.generate(makeRequest('request-1'), {})
  await provider.generate(makeRequest('request-2'), {})
  assert.equal(provider.getCallCount(), 2)
  provider.clearCache()
  assert.equal(provider.getCallCount(), 0)
})

test('default registry contains only the local FakeProvider', () => {
  const registry = createDefaultRegistry()
  assert.deepEqual(registry.list().map((provider) => provider.id), ['fake'])
  assert.equal(registry.get('fake').capabilities.localOnly, true)
  assert.throws(() => registry.get('cloud'), /Provider not found/)
})

test('registry rejects duplicate provider IDs', () => {
  const registry = new ProviderRegistry([new FakeProvider()])
  assert.throws(() => registry.register(new FakeProvider()), /already registered/)
})
