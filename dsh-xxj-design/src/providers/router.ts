import { stat } from 'node:fs/promises'
import type {
  GenerationRequest,
  GenerationResult,
  ImageProvider,
  ProviderCapabilities,
  ProviderContext,
  ProviderHealth,
} from '../core/types.ts'
import { ProviderGenerationError } from './generationError.ts'

export interface RoutedProviderOptions {
  primary: ImageProvider
  fallback: ImageProvider
  fallbackEnabled?: boolean | undefined
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isCancellation(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown }
  return candidate.name === 'AbortError' || candidate.name === 'TimeoutError' || candidate.code === 'ABORTED'
}

async function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  signal.throwIfAborted()
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export class RoutedProvider implements ImageProvider {
  readonly id = 'router'
  readonly capabilities: ProviderCapabilities
  private readonly cache = new Map<string, GenerationResult>()
  private callCount = 0

  constructor(private readonly options: RoutedProviderOptions) {
    const ratios = new Set([
      ...this.options.primary.capabilities.supportedRatios,
      ...this.options.fallback.capabilities.supportedRatios,
    ])
    this.capabilities = {
      referenceImages: true,
      imageToImage: true,
      maskInpaint: false,
      textRendering: true,
      maxBatch: 1,
      supportedRatios: [...ratios],
      localOnly: true,
    }
  }

  async healthcheck(context?: ProviderContext): Promise<ProviderHealth> {
    context?.signal?.throwIfAborted()
    const check = (provider: ImageProvider) => {
      context?.signal?.throwIfAborted()
      return withAbort(provider.healthcheck(context), context?.signal).catch((error: unknown) => {
        if (isCancellation(error, context?.signal)) throw error
        return { ok: false, detail: errorMessage(error) }
      })
    }
    const [primary, fallback] = await Promise.all([check(this.options.primary), check(this.options.fallback)])
    context?.signal?.throwIfAborted()
    return {
      ok: primary.ok || fallback.ok,
      detail: 'primary=' + (primary.detail ?? (primary.ok ? 'ok' : 'unavailable')) + '; fallback=' + (fallback.detail ?? (fallback.ok ? 'ok' : 'unavailable')),
    }
  }

  private requestFor(provider: ImageProvider, request: GenerationRequest, workflowId?: string): GenerationRequest {
    return {
      ...request,
      providerId: provider.id,
      ...(workflowId !== undefined ? { workflowId } : {}),
    }
  }

  private assertBudget(request: GenerationRequest, nextAttempts: number): void {
    if (request.budget.maxTotalCalls < nextAttempts) {
      throw new Error('Generation budget allows only ' + request.budget.maxTotalCalls + ' total call(s)')
    }
    if (request.budget.allowCloud || request.budget.maxCloudCalls !== 0) {
      throw new Error('RoutedProvider only supports zero-cloud-call local generation budgets')
    }
    if (request.privacy.allowUpload) {
      throw new Error('RoutedProvider does not permit source image uploads')
    }
  }

  private async fallbackResult(
    request: GenerationRequest,
    context: ProviderContext,
    reason: string,
    failedAttempts: number,
  ): Promise<GenerationResult> {
    try {
      this.assertBudget(request, failedAttempts + 1)
    } catch (error) {
      throw new ProviderGenerationError(reason + '; fallback was not attempted: ' + errorMessage(error), {
        attempts: failedAttempts,
        cloudCalls: 0,
      })
    }
    this.callCount += 1
    const fallbackRequest = this.requestFor(this.options.fallback, request)
    let result: GenerationResult
    try {
      result = await this.options.fallback.generate(fallbackRequest, context)
    } catch (error) {
      if (isCancellation(error, context.signal)) throw error
      throw new ProviderGenerationError(reason + '; fallback provider ' + this.options.fallback.id + ' failed: ' + errorMessage(error), {
        attempts: failedAttempts + 1,
        cloudCalls: 0,
      })
    }
    const merged: GenerationResult = {
      ...result,
      usage: {
        ...result.usage,
        attempts: failedAttempts + result.usage.attempts,
        cloudCalls: 0,
      },
      warnings: [...result.warnings, reason + '; fell back to ' + this.options.fallback.id],
    }
    this.cache.set(request.idempotencyKey, structuredClone(merged))
    return merged
  }

  async generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult> {
    context.signal?.throwIfAborted()
    if (request.providerId !== this.id) throw new Error('RoutedProvider only accepts providerId=router')
    if (request.budget.maxTotalCalls < 1) throw new Error('Generation budget allows no total calls')
    const cached = this.cache.get(request.idempotencyKey)
    if (cached) {
      const exists = await Promise.all(cached.outputPaths.map((path) => fileExists(path)))
      if (exists.every(Boolean)) return structuredClone(cached)
      this.cache.delete(request.idempotencyKey)
    }

    if (request.assetSpec.role === 'white-background') {
      return this.fallbackResult(request, context, 'white-background is routed to the deterministic local compositor', 0)
    }

    const health = await withAbort(this.options.primary.healthcheck(context), context.signal).catch((error: unknown) => {
      if (isCancellation(error, context.signal)) throw error
      return { ok: false, detail: errorMessage(error) }
    })
    context.signal?.throwIfAborted()
    if (!health.ok) {
      const reason = 'primary provider ' + this.options.primary.id + ' healthcheck failed: ' + (health.detail ?? 'unavailable')
      if (!(this.options.fallbackEnabled ?? true)) throw new Error(reason)
      return this.fallbackResult(request, context, reason, 0)
    }

    this.assertBudget(request, 1)
    this.callCount += 1
    const primaryRequest = this.requestFor(this.options.primary, request, request.workflowId ?? 'product-fidelity-v1')
    try {
      const result = await this.options.primary.generate(primaryRequest, context)
      context.signal?.throwIfAborted()
      this.cache.set(request.idempotencyKey, structuredClone(result))
      return result
    } catch (error) {
      if (isCancellation(error, context.signal)) throw error
      const reason = 'primary provider ' + this.options.primary.id + ' failed: ' + errorMessage(error)
      if (!(this.options.fallbackEnabled ?? true)) {
        throw new ProviderGenerationError(reason, { attempts: 1, cloudCalls: 0 })
      }
      return this.fallbackResult(request, context, reason, 1)
    }
  }

  getCallCount(): number {
    return this.callCount
  }
}
