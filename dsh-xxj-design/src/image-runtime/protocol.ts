import type { AssetSpec } from '../core/types.ts'

/** The Sharp release installed in the private runtime is intentionally pinned. */
export const IMAGE_RUNTIME_SHARP_VERSION = '0.35.5' as const
export const IMAGE_RUNTIME_PROTOCOL_VERSION = 1 as const
export const IMAGE_RUNTIME_DEFAULT_DATA_ROOT = '.dsh/data/dsh-xxj-design-host/image-runtime' as const
/** Bounds one NDJSON request/result, including base64 image payloads. */
export const IMAGE_RUNTIME_MAX_MESSAGE_BYTES = 64 * 1024 * 1024

export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue | undefined }
export type JsonObject = { [key: string]: JsonValue | undefined }

/** Binary payloads cross the process boundary as standard base64 strings. */
export interface ImageRuntimeBytes {
  dataBase64: string
}

export interface ImageRuntimeRequest {
  protocolVersion: typeof IMAGE_RUNTIME_PROTOCOL_VERSION
  requestId: string
  method: string
  params: JsonObject
}

export interface ImageRuntimeReady {
  type: 'ready'
  protocolVersion: typeof IMAGE_RUNTIME_PROTOCOL_VERSION
  pid: number
  sharpVersion: string
  runtimeRoot: string
}

export interface ImageRuntimeSuccess {
  type: 'result'
  protocolVersion: typeof IMAGE_RUNTIME_PROTOCOL_VERSION
  requestId: string
  result: JsonValue
}

export type ImageRuntimeErrorCode =
  | 'invalid_response'
  | 'unknown_method'
  | 'invalid_params'
  | 'operation_failed'
  | 'runtime_unavailable'
  | 'startup_failed'
  | 'timeout'
  | 'aborted'
  | 'disposed'

export interface ImageRuntimeErrorBody {
  code: ImageRuntimeErrorCode
  message: string
  stack?: string
  retryable?: boolean
}

export interface ImageRuntimeFailure {
  type: 'error'
  protocolVersion: typeof IMAGE_RUNTIME_PROTOCOL_VERSION
  requestId: string
  error: ImageRuntimeErrorBody
}

export type ImageRuntimeResponse = ImageRuntimeSuccess | ImageRuntimeFailure

export type ImageRuntimeRequestOptions = {
  /** Overall deadline for queuing, startup, and execution. Defaults to the client requestTimeoutMs. */
  timeoutMs?: number
  signal?: AbortSignal
}

export interface InspectImageBytesInput extends ImageRuntimeBytes {}
export interface InspectImageFileInput {
  path: string
}

export interface ImageMetadata {
  format: string
  width: number
  height: number
  hasAlpha: boolean
}

export type ImageMetadataResult = ImageMetadata

export interface InspectImageResult extends ImageMetadata {}

export interface SharpMetadataResult extends ImageMetadata {
  /** Optional diagnostic fields; values are always JSON primitives or arrays of primitives. */
  space?: string
  channels?: number
  depth?: string
  orientation?: number
  pages?: number
  pageHeight?: number
  isProgressive?: boolean
  paletteBitDepth?: number
  compression?: string
  resolutionUnit?: string
  density?: number
  hasProfile?: boolean
  hasIccProfile?: boolean
  exif?: string
  iptc?: string
  xmp?: string
}

export interface RemoveAlphaBytesInput extends ImageRuntimeBytes {}
export interface RemoveAlphaBytesResult extends ImageRuntimeBytes {}
export interface RemoveAlphaInput {
  inputPath: string
  outputPath: string
}
export interface RemoveAlphaAndWriteResult {
  removed: boolean
  outputPath: string
}

export interface DirectionPixelHashInput extends ImageRuntimeBytes {
  width: number
  height: number
}
export interface DirectionPixelHashResult {
  hash: string
}

export interface PackageContactSheetAsset {
  asset: AssetSpec & { assetId: string; productId: string; role: string; hash: string; width: number; height: number }
  dataBase64: string
}

export interface PackageContactSheetInput {
  assets: PackageContactSheetAsset[]
}
export interface PackageContactSheetResult extends ImageRuntimeBytes {}

export interface NormalizeSeedreamOutputInput extends ImageRuntimeBytes {
  width: number
  height: number
  extension: '.png' | '.jpg' | '.webp'
}
export interface NormalizeSeedreamOutputResult extends ImageRuntimeBytes {
  resized: boolean
}

export interface RuntimeOperationHandler {
  (params: JsonObject): Promise<JsonValue>
}

export const IMAGE_RUNTIME_METHODS = [
  'ping',
  'inspectImage',
  'inspectImageFile',
  'metadata',
  'removeAlpha',
  'sharpVersion',
  'computeDirectionPixelHash',
  'computeAppearanceFingerprint',
  'scoreDirectionSample',
  'analyzeProductImage',
  'renderAsset',
  'createSceneCanvas',
  'gradeSceneBackground',
  'compositeProductLayer',
  'assessSceneFusion',
  'reviewAsset',
  'buildFidelityContactSheet',
  'buildPackageContactSheet',
  'postProcessComfyOutput',
  'composeDetailPage',
  'normalizeSeedreamOutput',
  'removeAlphaAndWrite',
] as const

export type ImageRuntimeMethod = typeof IMAGE_RUNTIME_METHODS[number]

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function assertJsonObject(value: unknown, label = 'value'): asserts value is JsonObject {
  if (!isJsonObject(value)) throw new TypeError(label + ' must be a JSON object')
}

export function requireString(input: JsonObject, key: string): string {
  const value = input[key]
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(key + ' must be a non-empty string')
  return value
}

export function requireInteger(input: JsonObject, key: string, minimum = 1): number {
  const value = input[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(key + ' must be an integer >= ' + minimum)
  }
  return value
}

export function requireBoolean(input: JsonObject, key: string): boolean {
  const value = input[key]
  if (typeof value !== 'boolean') throw new TypeError(key + ' must be a boolean')
  return value
}

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export function decodeBase64(value: string): Buffer {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 || !BASE64_PATTERN.test(value)) {
    throw new TypeError('dataBase64 must be a non-empty padded base64 string')
  }
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length === 0) throw new TypeError('dataBase64 must not be empty')
  return bytes
}

export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

/** Rejects non-finite numbers, bigint, undefined, and non-JSON objects before IPC. */
export function assertJsonSafe(value: unknown, label = 'value', seen = new Set<object>()): asserts value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(label + ' contains a non-finite number')
    return
  }
  if (typeof value !== 'object') throw new TypeError(label + ' is not JSON-safe')
  if (seen.has(value)) throw new TypeError(label + ' contains a circular reference')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      for (const [index, item] of value.entries()) assertJsonSafe(item, label + '[' + index + ']', seen)
      return
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError(label + ' contains a non-plain object')
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      assertJsonSafe(item, label + '.' + key, seen)
    }
  } finally {
    seen.delete(value)
  }
}
