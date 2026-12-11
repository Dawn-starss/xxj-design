import { ImageRuntimeClient, type ImageRuntimeClientOptions } from './client.ts'
import {
  IMAGE_RUNTIME_PROTOCOL_VERSION,
  IMAGE_RUNTIME_SHARP_VERSION,
  type DirectionPixelHashInput,
  type DirectionPixelHashResult,
  type ImageMetadataResult,
  type ImageRuntimeErrorCode,
  type ImageRuntimeRequestOptions,
  type ImageRuntimeBytes,
  type InspectImageBytesInput,
  type InspectImageFileInput,
  type InspectImageResult,
  type JsonObject,
  type JsonValue,
  type NormalizeSeedreamOutputInput,
  type NormalizeSeedreamOutputResult,
  type PackageContactSheetInput,
  type PackageContactSheetResult,
  type RemoveAlphaAndWriteResult,
  type RemoveAlphaBytesInput,
  type RemoveAlphaBytesResult,
  type RemoveAlphaInput,
} from './protocol.ts'
import { defaultImageRuntimeRoot, ensureImageRuntimeInstalled, installImageRuntime, type RuntimeInstallOptions, type RuntimeInstallResult } from './runtime-installer.ts'
import type { AppearanceFingerprint } from '../strategy/appearanceLedger.ts'

export * from './protocol.ts'
export { ImageRuntimeClient, ImageRuntimeError, resolveImageRuntimeChildEntry } from './client.ts'
export type { ImageRuntimeClientOptions } from './client.ts'
export { installImageRuntime, ensureImageRuntimeInstalled, defaultImageRuntimeRoot, imageRuntimeFixtureDirectory } from './runtime-installer.ts'
export type { RuntimeInstallOptions, RuntimeInstallResult } from './runtime-installer.ts'

export interface ImageRuntimeLease {
  readonly client: ImageRuntimeClient
  /** Idempotent; the shared child is disposed after the final lease is released. */
  release(): Promise<void>
}

let defaultClient: ImageRuntimeClient | undefined
let defaultLeases = 0

function getOrCreateDefaultClient(options: ImageRuntimeClientOptions = {}): ImageRuntimeClient {
  if (!defaultClient) defaultClient = new ImageRuntimeClient(options)
  return defaultClient
}

/** Synchronous refcounted lease; installation and child startup remain lazy. */
export function retainImageRuntime(options: ImageRuntimeClientOptions = {}): ImageRuntimeLease {
  const client = getOrCreateDefaultClient(options)
  defaultLeases += 1
  let released = false
  const lease: ImageRuntimeLease = {
    client,
    release: async () => {
      if (released) return
      released = true
      defaultLeases = Math.max(0, defaultLeases - 1)
      if (defaultLeases === 0) {
        const current = defaultClient
        defaultClient = undefined
        await current?.dispose()
      }
    },
  }
  return lease
}

export async function acquireImageRuntime(options: ImageRuntimeClientOptions = {}): Promise<ImageRuntimeLease> {
  const lease = retainImageRuntime(options)
  try {
    await lease.client.request('ping', {}, options.startupTimeoutMs === undefined ? {} : { timeoutMs: options.startupTimeoutMs })
    return lease
  } catch (error) {
    await lease.release()
    throw error
  }
}

export function releaseImageRuntime(lease: ImageRuntimeLease): Promise<void> {
  return lease.release()
}

export function configureImageRuntime(options: ImageRuntimeClientOptions): void {
  if (defaultClient) throw new Error('Dispose the default image runtime before reconfiguring it')
  defaultClient = new ImageRuntimeClient(options)
}

export async function ensureImageRuntime(options: ImageRuntimeClientOptions = {}): Promise<RuntimeInstallResult> {
  const client = defaultClient ?? new ImageRuntimeClient(options)
  return ensureImageRuntimeInstalled({
    runtimeRoot: client.runtimeRoot,
    ...(options.packageManager !== undefined ? { packageManager: options.packageManager } : {}),
    ...(options.installTimeoutMs !== undefined ? { installTimeoutMs: options.installTimeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  })
}

/** Force-closes the default singleton; retained lease releases become harmless no-ops. */
export async function disposeImageRuntime(): Promise<void> {
  const client = defaultClient
  defaultClient = undefined
  defaultLeases = 0
  await client?.dispose()
}

export const closeImageRuntime = disposeImageRuntime

function withOptions<T>(request: Promise<T>, _options: ImageRuntimeRequestOptions | undefined): Promise<T> {
  return request
}

async function invoke<T>(method: string, params: JsonObject, options?: ImageRuntimeRequestOptions): Promise<T> {
  const client = getOrCreateDefaultClient(options)
  return await client.request<T>(method, params, options) as T
}

export function getImageRuntimeClient(options: ImageRuntimeClientOptions = {}): ImageRuntimeClient {
  return getOrCreateDefaultClient(options)
}

export function createImageRuntimeClient(options: ImageRuntimeClientOptions = {}): ImageRuntimeClient {
  return new ImageRuntimeClient(options)
}

export function getImageRuntimeDiagnostics(): { childPid?: number; sharpVersion?: string; runtimeRoot: string; queueLength: number; pending: number; leases: number } {
  const diagnostics = defaultClient?.getDiagnostics() ?? { runtimeRoot: defaultImageRuntimeRoot(), queueLength: 0, pending: 0 }
  return { ...diagnostics, leases: defaultLeases }
}

export function ping(options?: ImageRuntimeRequestOptions): Promise<{ pong: true }> {
  return withOptions(invoke('ping', {}, options), options)
}

export function inspectImageBytes(input: InspectImageBytesInput, options?: ImageRuntimeRequestOptions): Promise<InspectImageResult> {
  return withOptions(invoke('inspectImage', input as unknown as JsonObject, options), options)
}

export function inspectImageFile(input: InspectImageFileInput, options?: ImageRuntimeRequestOptions): Promise<ImageMetadataResult> {
  return withOptions(invoke('inspectImageFile', input as unknown as JsonObject, options), options)
}

export function metadata(input: ({ path: string } | ImageRuntimeBytes), options?: ImageRuntimeRequestOptions) {
  return withOptions(invoke('metadata', input as unknown as JsonObject, options), options)
}

export function removeAlpha(input: RemoveAlphaBytesInput, options?: ImageRuntimeRequestOptions): Promise<RemoveAlphaBytesResult> {
  return withOptions(invoke('removeAlpha', input as unknown as JsonObject, options), options)
}

export function removeAlphaAndWrite(input: RemoveAlphaInput, options?: ImageRuntimeRequestOptions): Promise<RemoveAlphaAndWriteResult> {
  return withOptions(invoke('removeAlphaAndWrite', input as unknown as JsonObject, options), options)
}

export async function sharpVersion(options?: ImageRuntimeRequestOptions): Promise<string> {
  const result = await invoke<{ version: string }>('sharpVersion', {}, options)
  return result.version
}

export function computeDirectionPixelHash(input: DirectionPixelHashInput, options?: ImageRuntimeRequestOptions): Promise<DirectionPixelHashResult> {
  return withOptions(invoke('computeDirectionPixelHash', input as unknown as JsonObject, options), options)
}

/** D5 appearance fingerprint; runs in the Sharp child process like all image work. */
export function computeAppearanceFingerprint(input: { imagePath: string; expectedHash?: string }, options?: ImageRuntimeRequestOptions): Promise<AppearanceFingerprint> {
  return withOptions(invoke<AppearanceFingerprint>('computeAppearanceFingerprint', input as unknown as JsonObject, options), options)
}

export function scoreDirectionSample<T = JsonValue>(input: object, options?: ImageRuntimeRequestOptions): Promise<T> {
  return withOptions(invoke<T>('scoreDirectionSample', input as JsonObject, options), options)
}

export function analyzeProductImage<T = JsonValue>(input: object, options?: ImageRuntimeRequestOptions): Promise<T> {
  return withOptions(invoke<T>('analyzeProductImage', input as JsonObject, options), options)
}

export async function renderAsset(input: object, options?: ImageRuntimeRequestOptions): Promise<void> {
  await invoke('renderAsset', input as JsonObject, options)
}

export function createSceneCanvas<T = JsonValue>(input: object, options?: ImageRuntimeRequestOptions): Promise<T> {
  return withOptions(invoke<T>('createSceneCanvas', input as JsonObject, options), options)
}

export function gradeSceneBackground(input: object, options?: ImageRuntimeRequestOptions): Promise<string> {
  return withOptions(invoke<string>('gradeSceneBackground', input as JsonObject, options), options)
}

export async function compositeProductLayer(input: object, options?: ImageRuntimeRequestOptions): Promise<void> {
  await invoke('compositeProductLayer', input as JsonObject, options)
}

export function composeDetailPage<T = JsonValue>(input: object, options?: ImageRuntimeRequestOptions): Promise<T> {
  return withOptions(invoke<T>('composeDetailPage', input as JsonObject, options), options)
}

export function assessSceneFusion<T = JsonValue>(input: object, options?: ImageRuntimeRequestOptions): Promise<T> {
  return withOptions(invoke<T>('assessSceneFusion', input as JsonObject, options), options)
}

export function reviewAsset(input: { assetSpec: object; outputPath: string }, options?: ImageRuntimeRequestOptions): Promise<JsonValue> {
  return withOptions(invoke('reviewAsset', input as unknown as JsonObject, options), options)
}

export async function buildFidelityContactSheet(input: object, options?: ImageRuntimeRequestOptions): Promise<void> {
  await invoke('buildFidelityContactSheet', input as JsonObject, options)
}

export function buildPackageContactSheet(input: { assets: Array<{ asset: { assetId: string; productId: string; role: string; path: string; hash: string; width: number; height: number }; dataBase64: string }> }, options?: ImageRuntimeRequestOptions): Promise<PackageContactSheetResult> {
  return withOptions(invoke('buildPackageContactSheet', input as unknown as JsonObject, options), options)
}

export async function postProcessComfyOutput(input: object, options?: ImageRuntimeRequestOptions): Promise<void> {
  await invoke('postProcessComfyOutput', input as JsonObject, options)
}

export function normalizeSeedreamOutput(input: NormalizeSeedreamOutputInput, options?: ImageRuntimeRequestOptions): Promise<NormalizeSeedreamOutputResult> {
  return withOptions(invoke('normalizeSeedreamOutput', input as unknown as JsonObject, options), options)
}
