import assert from 'node:assert/strict'
import test from 'node:test'
import type { GenerationRequest, GenerationResult, ImageProvider } from '../src/core/types.ts'
import { generateBatch } from '../src/providers/batch.ts'

class BatchProvider implements ImageProvider {
  readonly id = 'batch'
  readonly capabilities = { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 4, supportedRatios: ['1:1'], localOnly: true }
  active = 0
  maxActive = 0
  calls: string[] = []
  constructor(private readonly failId?: string) {}
  async healthcheck() { return { ok: true } }
  async generate(request: GenerationRequest): Promise<GenerationResult> {
    this.active += 1
    this.maxActive = Math.max(this.maxActive, this.active)
    this.calls.push(request.idempotencyKey)
    await new Promise((resolve) => setTimeout(resolve, request.idempotencyKey === 'slow' ? 15 : 1))
    this.active -= 1
    if (request.idempotencyKey === this.failId) throw new Error('boom')
    return { assetId: request.assetSpec.id, providerId: this.id, outputPaths: [], editableLayers: [], usage: { attempts: 1, successes: 1, cloudCalls: request.budget.allowCloud ? 1 : 0 }, warnings: [], provenance: { inputHashes: [], promptVersion: 'test', createdAt: new Date(0).toISOString() } }
  }
}

function request(id: string): GenerationRequest {
  return {
    idempotencyKey: id,
    assetSpec: { id: 'asset-' + id, kind: 'main', role: 'main-square', salesTask: 'test', width: 100, height: 100, sourceImageId: 'source', requiredFacts: [], priority: 1 },
    sourceImages: ['source.png'],
    prompt: { positivePrompt: 'p', negativePrompt: 'n', subjectLocks: [], sceneBrief: 's', lightingBrief: 'l', compositionBrief: 'c', colorBrief: 'c', controlHints: [], textExclusion: [], uncertaintyFlags: [], workflowRoute: 'sharp-layout', confidence: 1, reasoningSummary: 'test' },
    providerId: 'batch',
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
    privacy: { allowUpload: false },
  }
}

test('generateBatch bounds concurrency and preserves input order', async () => {
  const provider = new BatchProvider()
  const result = await generateBatch(provider, [request('slow'), request('fast'), request('middle')], { concurrency: 2 })
  assert.equal(result.results.length, 3)
  assert.deepEqual(result.results.map((item) => item.assetId), ['asset-slow', 'asset-fast', 'asset-middle'])
  assert.equal(provider.maxActive, 2)
  assert.deepEqual(result.usage, { attempts: 3, successes: 3, cloudCalls: 0 })
})

test('generateBatch can stop after the first failure and retain partial results', async () => {
  const provider = new BatchProvider('bad')
  const result = await generateBatch(provider, [request('bad'), request('later')], { concurrency: 1, stopOnError: true })
  assert.equal(result.stopped, true)
  assert.equal(result.results.length, 0)
  assert.equal(result.failures.length, 1)
  assert.deepEqual(provider.calls, ['bad'])
  assert.deepEqual(result.usage, { attempts: 1, successes: 0, cloudCalls: 0 })
})

test('batch enforces a cloud budget across requests and counts only actual calls', async () => {
  const provider = new BatchProvider()
  const first = { ...request('a'), budget: { allowCloud: true, maxCloudCalls: 1, maxTotalCalls: 1 } }
  const second = { ...request('b'), budget: { allowCloud: true, maxCloudCalls: 1, maxTotalCalls: 1 } }
  const result = await generateBatch(provider, [first, second], { concurrency: 1, maxCloudCalls: 1 })
  assert.deepEqual(provider.calls, ['a'])
  assert.equal(result.results.length, 1)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0]?.error ?? '', /Batch cloud budget exhausted/)
  assert.deepEqual(result.usage, { attempts: 1, successes: 1, cloudCalls: 1 })
})
