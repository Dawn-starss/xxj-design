export interface ProviderFailureUsage {
  attempts: number
  cloudCalls: number
  retry?: boolean | undefined
}

/** Structured provider failure so batch runners can account for failed attempts. */
export class ProviderGenerationError extends Error {
  readonly usage: ProviderFailureUsage

  constructor(message: string, usage: ProviderFailureUsage) {
    super(message)
    this.name = 'ProviderGenerationError'
    this.usage = usage
  }
}
