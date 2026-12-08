import type { GenerationRequest, GenerationResult, ImageProvider, ProviderContext } from '../core/types.ts'
import { ProviderGenerationError } from './generationError.ts'

export interface BatchGenerateOptions {
  concurrency?: number | undefined
  stopOnError?: boolean | undefined
  /** Maximum cloud calls across the whole batch, including failed transport attempts. */
  maxCloudCalls?: number | undefined
}

export interface BatchGenerationFailure {
  index: number
  request: GenerationRequest
  error: string
}

export interface BatchGenerationResult {
  results: GenerationResult[]
  failures: BatchGenerationFailure[]
  stopped: boolean
  usage: {
    attempts: number
    successes: number
    cloudCalls: number
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Generate independent requests with bounded concurrency while preserving input order. */
export async function generateBatch(
  provider: ImageProvider,
  requests: GenerationRequest[],
  options: BatchGenerateOptions = {},
  context: ProviderContext = {},
): Promise<BatchGenerationResult> {
  if (provider.capabilities.maxBatch < 1) throw new Error('Provider maxBatch must be at least 1')
  if (options.maxCloudCalls !== undefined && (!Number.isInteger(options.maxCloudCalls) || options.maxCloudCalls < 0)) throw new Error('Batch maxCloudCalls must be a non-negative integer')
  if (options.concurrency !== undefined && (!Number.isInteger(options.concurrency) || options.concurrency < 1)) throw new Error('Batch concurrency must be a positive integer')
  if (requests.length === 0) return { results: [], failures: [], stopped: false, usage: { attempts: 0, successes: 0, cloudCalls: 0 } }
  const concurrency = Math.max(1, Math.min(options.concurrency ?? Math.min(4, provider.capabilities.maxBatch), requests.length))
  const results: Array<GenerationResult | undefined> = new Array(requests.length)
  const failures: BatchGenerationFailure[] = []
  let nextIndex = 0
  let stopped = false
  let failedAttempts = 0
  let failedCloudCalls = 0
  let cloudCallsUsed = 0

  const worker = async (): Promise<void> => {
    while (!stopped) {
      const index = nextIndex
      nextIndex += 1
      if (index >= requests.length) return
      const request = requests[index]
      if (!request) return
      const reservesCloudCall = request.budget.allowCloud && request.budget.maxCloudCalls > 0
      try {
        if (reservesCloudCall) {
          if (options.maxCloudCalls !== undefined && cloudCallsUsed >= options.maxCloudCalls) {
            throw new ProviderGenerationError('Batch cloud budget exhausted', { attempts: 0, cloudCalls: 0 })
          }
          cloudCallsUsed += 1
        }
        const result = await provider.generate(request, context)
        if (reservesCloudCall) cloudCallsUsed += result.usage.cloudCalls - 1
        results[index] = result
      } catch (error) {
        const failureUsage = error instanceof ProviderGenerationError ? error.usage : { attempts: 1, cloudCalls: 0 }
        failedAttempts += failureUsage.attempts
        failedCloudCalls += failureUsage.cloudCalls
        if (reservesCloudCall) cloudCallsUsed += failureUsage.cloudCalls - 1
        failures.push({ index, request, error: errorMessage(error) })
        if (options.stopOnError ?? false) {
          stopped = true
          return
        }
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  failures.sort((left, right) => left.index - right.index)
  const orderedResults = results.filter((item): item is GenerationResult => item !== undefined)
  return {
    results: orderedResults,
    failures,
    stopped,
    usage: {
      attempts: orderedResults.reduce((total, item) => total + item.usage.attempts, 0) + failedAttempts,
      successes: orderedResults.reduce((total, item) => total + item.usage.successes, 0),
      cloudCalls: orderedResults.reduce((total, item) => total + item.usage.cloudCalls, 0) + failedCloudCalls,
    },
  }
}
