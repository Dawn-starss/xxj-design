import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import { DatabaseSync } from 'node:sqlite'
import { runSharpPipeline, type SharpPipelineInput } from '../src/agent/orchestrator.ts'
import { directionChoiceFor } from './helpers/pipeline.ts'
import { SharpProvider } from '../src/providers/sharpProvider.ts'
import { ProviderGenerationError } from '../src/providers/generationError.ts'
import type { GenerationRequest, GenerationResult, ImageProvider, ProviderCapabilities, ProviderContext, ProviderHealth } from '../src/core/types.ts'

async function createFixture(path: string): Promise<void> {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="#e8ddcf"/><path d="M250 470 L650 470 L700 980 L200 980 Z" fill="#8b5e3c"/><path d="M330 470 C330 220 570 220 570 470" fill="none" stroke="#5d4037" stroke-width="28"/></svg>'
  await sharp(Buffer.from(svg)).png().toFile(path)
}

async function withFixture(run: (directory: string, imagePath: string, directionChoice: NonNullable<SharpPipelineInput['directionChoice']>) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-xxj-provider-pipeline-'))
  try {
    const imagePath = join(directory, 'bag.png')
    await createFixture(imagePath)
    const directionChoice = await directionChoiceFor(imagePath, 'bag')
    await run(directory, imagePath, directionChoice)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('default pipeline stays on Sharp and writes manifest v5', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    const outputDir = join(directory, 'sharp-out')
    const result = await runSharpPipeline({
      imagePath,
      outputDir,
      categoryId: 'bag',
      directionChoice,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
    })
    assert.equal(result.providerMode, 'sharp')
    assert.ok(result.generations.length > 0)
    assert.ok(result.generations.every((generation) => generation.providerId === 'sharp'))
    assert.equal(result.usage.cloudCalls, 0)
    assert.equal(result.usage.providerCalls, result.generations.length)
    const manifest = JSON.parse(await readFile(join(outputDir, 'manifest.json'), 'utf8'))
    assert.equal(manifest.schemaVersion, 5)
    assert.equal(manifest.providerMode, 'sharp')
  })
})

test('ComfyUI explicit route fails closed instead of silently falling back to Sharp', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    await assert.rejects(runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'fallback-out'),
      categoryId: 'bag',
      directionChoice,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
      providerMode: 'comfyui',
      comfyuiUrl: 'http://127.0.0.1:1',
      providerRequestTimeoutMs: 500,
      fallbackToSharp: true,
    }), /healthcheck failed/)
  })
})

test('injected provider receives explicit cloud and upload authorization', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    const requests: GenerationRequest[] = []
    const delegate = new SharpProvider({ outputDir: join(directory, 'injected-out') })
    const provider: ImageProvider & { getCallCount(): number } = {
      id: 'recording-provider',
      capabilities: delegate.capabilities,
      healthcheck: async (): Promise<ProviderHealth> => ({ ok: true }),
      generate: async (request: GenerationRequest, context: ProviderContext): Promise<GenerationResult> => {
        requests.push(structuredClone(request))
        const result = await delegate.generate({ ...request, providerId: 'sharp' }, context)
        return { ...result, providerId: 'recording-provider' }
      },
      getCallCount: () => requests.length,
    }
    const result = await runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'injected-out'),
      categoryId: 'bag',
      directionChoice,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
      provider,
      allowCloud: true,
      maxCloudCalls: 2,
      allowUpload: true,
    })
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0]?.budget, { allowCloud: true, maxCloudCalls: 2, maxTotalCalls: 2 })
    assert.deepEqual(requests[0]?.privacy, { allowUpload: true })
    assert.equal(result.generations[0]?.providerId, 'recording-provider')
    assert.equal(result.usage.providerCalls, 1)
  })
})

test('invalid prompt validation stops before provider generation', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    let calls = 0
    const provider: ImageProvider = {
      id: 'must-not-run',
      capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true },
      healthcheck: async (): Promise<ProviderHealth> => ({ ok: true }),
      generate: async (): Promise<GenerationResult> => {
        calls += 1
        throw new Error('provider must not be called')
      },
    }
    await assert.rejects(runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'invalid-prompt-out'),
      categoryId: 'bag',
      directionChoice,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
      headline: '长度42cm',
      provider,
    }), /Prompt validation failed/)
    assert.equal(calls, 0)
  })
})

test('unconfirmed English material and craft claims stop before provider generation', async () => {
  for (const headline of ['pure silver necklace', 'hand-made necklace', 'hand-crafted necklace', 'hand_made necklace', 'hand_crafted necklace']) {
    await withFixture(async (directory, imagePath, directionChoice) => {
      let calls = 0
      const provider: ImageProvider = {
        id: 'must-not-run-english-claim',
        capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true },
        healthcheck: async (): Promise<ProviderHealth> => ({ ok: true }),
        generate: async (): Promise<GenerationResult> => {
          calls += 1
          throw new Error('provider must not receive an unconfirmed English claim')
        },
      }
      await assert.rejects(runSharpPipeline({
        imagePath,
        outputDir: join(directory, 'invalid-english-prompt-out'),
        categoryId: 'bag',
        directionChoice,
        mainCount: 1,
        detailCount: 0,
        includeWhiteBackground: false,
        learningEnabled: false,
        headline,
        provider,
      }), /Prompt validation failed/)
      assert.equal(calls, 0)
    })
  }
})

test('provider failure persists a usage-bearing failed attempt', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    const databasePath = join(directory, 'failed-attempt.db')
    const capabilities: ProviderCapabilities = {
      referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false,
      maxBatch: 1, supportedRatios: ['1:1'], localOnly: false, costPerImage: 0.1,
    }
    let calls = 0
    let seenRequest: GenerationRequest | undefined
    const provider: ImageProvider & { getCallCount(): number } = {
      id: 'failing-provider',
      capabilities,
      healthcheck: async (): Promise<ProviderHealth> => ({ ok: true }),
      generate: async (request: GenerationRequest): Promise<GenerationResult> => {
        calls += 1
        seenRequest = request
        throw new ProviderGenerationError('simulated provider failure', { attempts: 1, cloudCalls: 1 })
      },
      getCallCount: () => calls,
    }
    await assert.rejects(runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'failed-out'),
      categoryId: 'bag',
      directionChoice,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      databasePath,
      providerMode: 'seedream',
      provider,
      allowCloud: true,
      maxCloudCalls: 1,
      allowUpload: true,
    }), /simulated provider failure/)
    assert.equal(seenRequest?.assetSpec.processingRoute, undefined)
    assert.equal(seenRequest?.assetSpec.workflowId, undefined)
    const database = new DatabaseSync(databasePath)
    try {
      const attempt = database.prepare('SELECT status, usage_json, error_json FROM generation_attempts').get() as { status: string; usage_json: string; error_json: string }
      assert.equal(attempt.status, 'failed')
      assert.deepEqual(JSON.parse(attempt.usage_json), { attempts: 1, successes: 0, cloudCalls: 1 })
      assert.match(attempt.error_json, /simulated provider failure/)
      const promptCount = database.prepare('SELECT COUNT(*) AS count FROM prompt_runs').get() as { count: number }
      assert.equal(promptCount.count, 1)
    } finally {
      database.close()
    }
  })
})

test('ComfyUI no-fallback mode rejects an unavailable service', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    await assert.rejects(runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'no-fallback-out'),
      categoryId: 'bag',
      directionChoice,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
      providerMode: 'auto',
      comfyuiUrl: 'http://127.0.0.1:1',
      providerRequestTimeoutMs: 500,
      fallbackToSharp: false,
    }), /healthcheck failed/)
  })
})

test('cloud provider refuses explicit local image-processing routes before prompting or calling the transport', async () => {
  await withFixture(async (directory, imagePath, directionChoice) => {
    let calls = 0
    const provider: ImageProvider = {
      id: 'cloud-provider',
      capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: false },
      healthcheck: async (): Promise<ProviderHealth> => ({ ok: true }),
      generate: async (): Promise<GenerationResult> => {
        calls += 1
        throw new Error('cloud provider must not be called for a local explicit route')
      },
    }
    await assert.rejects(runSharpPipeline({
      imagePath,
      outputDir: join(directory, 'cloud-local-route-out'),
      categoryId: 'bag',
      directionChoice,
      mainCount: 1,
      detailCount: 0,
      includeWhiteBackground: false,
      learningEnabled: false,
      providerMode: 'seedream',
      provider,
      processingRoute: 'direct-reference-image',
      allowCloud: true,
      maxCloudCalls: 1,
      allowUpload: true,
    }), /Cloud provider cannot execute explicit local image-processing route/)
    assert.equal(calls, 0)
  })
})
