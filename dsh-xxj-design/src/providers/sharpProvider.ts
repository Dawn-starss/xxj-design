import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import { generationRequestSchema } from '../core/schemas.ts'
import { assertAssetProcessingRoute } from '../core/processingRoute.ts'
import type { GenerationRequest, GenerationResult, ImageProvider, ProviderCapabilities, ProviderContext, ProviderHealth } from '../core/types.ts'
import { renderAsset } from '../render/compositor.ts'
import { sharpVersion } from '../image-runtime/index.ts'

export interface SharpProviderOptions {
  outputDir: string
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

export class SharpProvider implements ImageProvider {
  readonly id = 'sharp'
  readonly capabilities: ProviderCapabilities = {
    referenceImages: true,
    imageToImage: true,
    maskInpaint: false,
    textRendering: true,
    maxBatch: 1,
    supportedRatios: ['1:1', '4:5', '3:4', '16:9', '9:16'],
    localOnly: true,
  }

  private readonly cache = new Map<string, { fingerprint: string; result: GenerationResult }>()
  private readonly requestFingerprints = new Map<string, string>()
  private callCount = 0

  constructor(private readonly options: SharpProviderOptions) {}

  async healthcheck(): Promise<ProviderHealth> {
    return { ok: true, detail: 'sharp ' + await sharpVersion() }
  }

  async generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult> {
    const parsed = generationRequestSchema.parse(request)
    if (parsed.providerId !== this.id) throw new Error('SharpProvider only accepts providerId=sharp')
    if (parsed.budget.maxTotalCalls < 1) throw new Error('Generation budget allows no total calls')
    assertAssetProcessingRoute(parsed.assetSpec, parsed.workflowId)
    if (parsed.assetSpec.processingRoute && !['source-preserving-layout', 'white-background-composite'].includes(parsed.assetSpec.processingRoute)) {
      throw new Error('SharpProvider cannot execute image-processing route: ' + parsed.assetSpec.processingRoute)
    }
    const fingerprint = sha256(stableJson({ request: parsed, resolvedWorkflowId: parsed.workflowId ?? null }))
    const previousFingerprint = this.requestFingerprints.get(parsed.idempotencyKey)
    if (previousFingerprint && previousFingerprint !== fingerprint) {
      throw new Error('SharpProvider idempotency key was reused for a different request or processing route')
    }
    this.requestFingerprints.set(parsed.idempotencyKey, fingerprint)
    const cached = this.cache.get(parsed.idempotencyKey)
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        throw new Error('SharpProvider idempotency key was reused for a different request or processing route')
      }
      const exists = await Promise.all(cached.result.outputPaths.map((path) => fileExists(path)))
      if (exists.every(Boolean)) return structuredClone(cached.result)
      this.cache.delete(parsed.idempotencyKey)
    }
    const sourcePath = parsed.sourceImages[0]
    if (!sourcePath) throw new Error('SharpProvider requires at least one source image path')
    const outputPath = resolve(this.options.outputDir, 'assets', parsed.assetSpec.id + '.png')
    await renderAsset({ assetSpec: parsed.assetSpec, sourceImagePath: sourcePath, outputPath })
    const inputHashes = await Promise.all(parsed.sourceImages.map(async (path) => sha256(await readFile(path))))
    const warnings = parsed.assetSpec.role === 'white-background'
      ? ['白底图已执行边缘连通背景分割；未验证与商品连接的吊卡、包装或遮挡区域，仍需人工复核。']
      : ['未进行商品分割；商品像素来自上传原图。']
    const result: GenerationResult = {
      assetId: parsed.assetSpec.id,
      providerId: this.id,
      model: 'sharp-' + await sharpVersion(),
      seed: parsed.seed ?? 1,
      outputPaths: [outputPath],
      editableLayers: ['source-image', 'background', 'headline', 'subline'],
      usage: { attempts: 1, successes: 1, cloudCalls: 0 },
      warnings,
      provenance: {
        inputHashes,
        promptVersion: 'sharp-layout-v1',
        createdAt: (context.now?.() ?? new Date()).toISOString(),
      },
    }
    this.cache.set(parsed.idempotencyKey, { fingerprint, result: structuredClone(result) })
    this.callCount += 1
    return result
  }

  getCallCount(): number {
    return this.callCount
  }
}
