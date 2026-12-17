import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import type { GenerationRequest } from '../src/core/types.ts'
import { SharpProvider } from '../src/providers/sharpProvider.ts'

function request(overrides: Partial<GenerationRequest> = {}): GenerationRequest {
  return {
    idempotencyKey: 'sharp-route-1',
    assetSpec: {
      id: 'asset_1', kind: 'main', role: 'main-square', salesTask: 'layout',
      width: 64, height: 64, sourceImageId: 'source-1', requiredFacts: [], priority: 1,
    },
    sourceImages: ['/tmp/does-not-matter.png'],
    prompt: {
      positivePrompt: 'product on clean background', negativePrompt: 'text, watermark',
      subjectLocks: [], sceneBrief: 'clean studio', lightingBrief: 'soft light',
      compositionBrief: 'centered', colorBrief: 'neutral', controlHints: [],
      textExclusion: ['text'], uncertaintyFlags: [], workflowRoute: 'sharp-layout',
      confidence: 0.8, reasoningSummary: 'test',
    },
    providerId: 'sharp',
    budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
    privacy: { allowUpload: false },
    ...overrides,
  }
}

test('SharpProvider rejects explicit non-layout routes and conflicting request workflows', async () => {
  const provider = new SharpProvider({ outputDir: '/tmp/unused' })
  for (const [processingRoute, workflowId] of [
    ['direct-reference-image', 'qwen-image-2.1-direct-v1'],
    ['source-preserving-img2img', 'product-fidelity-v1'],
    ['mask-composite', 'product-scene-variants-v2'],
  ] as const) {
    const value = request()
    value.assetSpec = {
      ...value.assetSpec,
      processingRoute,
      workflowId,
      ...(processingRoute === 'mask-composite'
        ? {
            sceneVariant: {
              key: 'studio', sceneId: 'neutral-studio', sceneDirection: 'studio', lightingDirection: 'soft',
              compositionId: 'center', compositionDirection: 'centered', productScale: 0.6, denoise: 0.5,
            },
          }
        : {}),
    }
    await assert.rejects(provider.generate(value, {}), /SharpProvider cannot execute image-processing route/)
  }
  const conflict = request()
  conflict.assetSpec = { ...conflict.assetSpec, processingRoute: 'source-preserving-layout' }
  conflict.workflowId = 'qwen-image-2.1-direct-v1'
  await assert.rejects(provider.generate(conflict, {}), /request workflow does not match source-preserving-layout/)
})

test('SharpProvider rejects idempotency key reuse across processing routes instead of serving a stale cache entry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-sharp-route-'))
  try {
    const sourcePath = join(directory, 'source.png')
    await sharp({ create: { width: 64, height: 64, channels: 3, background: '#e8ddcf' } }).png().toFile(sourcePath)
    const provider = new SharpProvider({ outputDir: directory })
    const first = request()
    first.sourceImages = [sourcePath]
    first.assetSpec = { ...first.assetSpec, processingRoute: 'source-preserving-layout' }
    await provider.generate(first, {})
    const changed = request()
    changed.sourceImages = [sourcePath]
    changed.assetSpec = {
      ...changed.assetSpec,
      id: 'asset_2',
      role: 'white-background',
      processingRoute: 'white-background-composite',
    }
    await assert.rejects(provider.generate(changed, {}), /different request or processing route/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
