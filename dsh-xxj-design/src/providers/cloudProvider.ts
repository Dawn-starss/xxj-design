import type {
  GenerationRequest,
  GenerationResult,
  ImageProvider,
  ProviderCapabilities,
  ProviderContext,
  ProviderHealth,
} from '../core/types.ts'
import { ProviderGenerationError } from './generationError.ts'

export interface CloudTransport {
  healthcheck?(): Promise<ProviderHealth>
  generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult>
}

export interface CloudProviderOptions {
  id?: string | undefined
  model: string
  transport?: CloudTransport | undefined
  costPerImage?: number | undefined
  maxBatch?: number | undefined
  supportedRatios?: string[] | undefined
}

/** Provider-neutral cloud contract. Disabled unless a transport is explicitly injected. */
export class CloudProvider implements ImageProvider {
  readonly id: string
  readonly capabilities: ProviderCapabilities
  private callCount = 0
  private readonly cache = new Map<string, GenerationResult>()
  private readonly attemptedKeys = new Set<string>()

  constructor(private readonly options: CloudProviderOptions) {
    this.id = options.id ?? 'cloud'
    this.capabilities = {
      referenceImages: true,
      imageToImage: true,
      maskInpaint: false,
      textRendering: false,
      maxBatch: options.maxBatch ?? 4,
      supportedRatios: options.supportedRatios ?? ['1:1', '4:5', '3:4', '16:9', '9:16'],
      localOnly: false,
      ...(options.costPerImage !== undefined ? { costPerImage: options.costPerImage } : {}),
    }
  }

  async healthcheck(): Promise<ProviderHealth> {
    if (!this.options.transport) {
      return { ok: false, detail: 'Cloud provider is disabled; inject an explicit transport to enable it' }
    }
    if (this.options.transport.healthcheck) return this.options.transport.healthcheck()
    return { ok: true, detail: 'Cloud transport is configured' }
  }

  async generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult> {
    if (request.providerId !== this.id) throw new Error('CloudProvider only accepts providerId=' + this.id)
    if (!request.budget.allowCloud || request.budget.maxCloudCalls < 1) {
      throw new Error('Cloud generation requires allowCloud=true and maxCloudCalls>=1')
    }
    if (request.budget.maxTotalCalls < 1) throw new Error('Generation budget allows no total calls')
    if (!request.privacy.allowUpload) throw new Error('Cloud generation requires explicit source upload permission')
    if (request.sourceImages.length === 0) throw new Error('Cloud generation requires at least one source image')
    const cached = this.cache.get(request.idempotencyKey)
    if (cached) {
      const replay = structuredClone(cached)
      replay.warnings.push('Idempotent cache hit; no new provider call')
      return replay
    }
    if (!this.options.transport) throw new Error('Cloud provider is disabled; no transport configured')

    const retry = this.attemptedKeys.has(request.idempotencyKey)
    this.attemptedKeys.add(request.idempotencyKey)
    this.callCount += 1
    let generated: GenerationResult
    try {
      generated = await this.options.transport.generate(request, context)
    } catch (error) {
      if (error instanceof ProviderGenerationError) throw error
      throw new ProviderGenerationError(error instanceof Error ? error.message : String(error), { attempts: 1, cloudCalls: 1, retry })
    }
    const result: GenerationResult = {
      ...generated,
      providerId: this.id,
      model: generated.model ?? this.options.model,
      usage: {
        ...generated.usage,
        cloudCalls: Math.max(1, generated.usage.cloudCalls),
      },
    }
    this.cache.set(request.idempotencyKey, structuredClone(result))
    return result
  }

  getCallCount(): number {
    return this.callCount
  }
}
