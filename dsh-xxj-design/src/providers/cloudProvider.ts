import { createHash } from 'node:crypto'
import type {
  GenerationRequest,
  GenerationResult,
  ImageProvider,
  ProviderCapabilities,
  ProviderContext,
  ProviderHealth,
} from '../core/types.ts'
import { ProviderGenerationError } from './generationError.ts'
import { isLocalProcessingWorkflowId } from '../core/processingRoute.ts'

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonical(item)]))
  }
  return value
}

function requestFingerprint(request: GenerationRequest, providerId: string, model: string): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical({ providerId, model, request })))
    .digest('hex')
}

function isControlFlowError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown }
  return candidate.name === 'AbortError' || candidate.name === 'TimeoutError' || candidate.code === 'ABORTED'
}

export interface CloudTransport {
  healthcheck?(context?: ProviderContext): Promise<ProviderHealth>
  generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult>
}

export interface CloudProviderOptions {
  id?: string | undefined
  model: string
  transport?: CloudTransport | undefined
  costPerImage?: number | undefined
  costPerImageCny?: number | undefined
  maxBatch?: number | undefined
  supportedRatios?: string[] | undefined
}

/** Provider-neutral cloud contract. Disabled unless a transport is explicitly injected. */
export class CloudProvider implements ImageProvider {
  readonly id: string
  readonly capabilities: ProviderCapabilities
  private callCount = 0
  private readonly cache = new Map<string, { fingerprint: string; result: GenerationResult }>()
  private readonly attemptedKeys = new Map<string, string>()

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
      ...(options.costPerImageCny !== undefined ? { costPerImageCny: options.costPerImageCny } : {}),
    }
  }

  async healthcheck(context?: ProviderContext): Promise<ProviderHealth> {
    context?.signal?.throwIfAborted()
    if (!this.options.transport) {
      return { ok: false, detail: 'Cloud provider is disabled; inject an explicit transport to enable it' }
    }
    if (this.options.transport.healthcheck) return this.options.transport.healthcheck(context)
    return { ok: true, detail: 'Cloud transport is configured' }
  }

  async generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult> {
    context.signal?.throwIfAborted()
    if (request.providerId !== this.id) throw new Error('CloudProvider only accepts providerId=' + this.id)
    if (request.assetSpec.processingRoute !== undefined) {
      throw new Error('CloudProvider cannot execute explicit local image-processing route: ' + request.assetSpec.processingRoute)
    }
    if (request.assetSpec.sceneVariant !== undefined) {
      throw new Error('CloudProvider cannot execute a local scene/mask variant')
    }
    for (const workflowId of [request.workflowId, request.assetSpec.workflowId]) {
      // product-fidelity-v1 is the legacy default workflow label stateless local callers
      // attach even when the request carries no explicit processingRoute.
      if (workflowId === 'product-fidelity-v1') continue
      if (isLocalProcessingWorkflowId(workflowId)) {
        throw new Error('CloudProvider cannot execute a local processing workflow: ' + workflowId)
      }
    }
    if (!request.budget.allowCloud || request.budget.maxCloudCalls < 1) {
      throw new Error('Cloud generation requires allowCloud=true and maxCloudCalls>=1')
    }
    if (request.budget.maxTotalCalls < 1) throw new Error('Generation budget allows no total calls')
    if (!request.privacy.allowUpload) throw new Error('Cloud generation requires explicit source upload permission')
    if (request.sourceImages.length === 0) throw new Error('Cloud generation requires at least one source image')
    const fingerprint = requestFingerprint(request, this.id, this.options.model)
    const previousFingerprint = this.attemptedKeys.get(request.idempotencyKey)
    if (previousFingerprint && previousFingerprint !== fingerprint) {
      throw new Error('CloudProvider idempotency key was reused for a different request')
    }
    const cached = this.cache.get(request.idempotencyKey)
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        throw new Error('CloudProvider idempotency key was reused for a different request')
      }
      const replay = structuredClone(cached.result)
      replay.warnings.push('Idempotent cache hit; no new provider call')
      return replay
    }
    if (!this.options.transport) throw new Error('Cloud provider is disabled; no transport configured')

    const retry = previousFingerprint !== undefined
    context.signal?.throwIfAborted()
    this.attemptedKeys.set(request.idempotencyKey, fingerprint)
    this.callCount += 1
    let generated: GenerationResult
    try {
      generated = await this.options.transport.generate(request, context)
    } catch (error) {
      if (context.signal?.aborted) throw context.signal.reason ?? error
      if (error instanceof ProviderGenerationError || isControlFlowError(error)) throw error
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
    this.cache.set(request.idempotencyKey, { fingerprint, result: structuredClone(result) })
    return result
  }

  getCallCount(): number {
    return this.callCount
  }
}
