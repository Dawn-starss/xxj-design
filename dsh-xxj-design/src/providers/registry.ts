import { FakeProvider } from './fakeProvider.ts'
import type { ImageProvider } from './types.ts'

export class ProviderRegistry {
  private readonly providers = new Map<string, ImageProvider>()

  constructor(providers: ImageProvider[] = []) {
    for (const provider of providers) this.register(provider)
  }

  register(provider: ImageProvider): void {
    if (this.providers.has(provider.id)) {
      throw new Error('Provider already registered: ' + provider.id)
    }
    this.providers.set(provider.id, provider)
  }

  get(id: string): ImageProvider {
    const provider = this.providers.get(id)
    if (!provider) throw new Error('Provider not found: ' + id)
    return provider
  }

  list(): ImageProvider[] {
    return [...this.providers.values()]
  }
}

export function createDefaultRegistry(): ProviderRegistry {
  return new ProviderRegistry([new FakeProvider()])
}
