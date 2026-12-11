import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { createRequire, registerHooks } from 'node:module'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  assertJsonObject,
  assertJsonSafe,
  IMAGE_RUNTIME_MAX_MESSAGE_BYTES,
  IMAGE_RUNTIME_PROTOCOL_VERSION,
  type ImageRuntimeErrorBody,
  type ImageRuntimeFailure,
  type ImageRuntimeReady,
  type ImageRuntimeRequest,
  type ImageRuntimeResponse,
  type JsonObject,
  type JsonValue,
  type RuntimeOperationHandler,
} from './protocol.ts'

type OperationHandler = (params: JsonObject) => Promise<JsonValue>

const handlers = new Map<string, OperationHandler>()

function ensurePrivateSharpHook(runtimeRoot: string): void {
  const packageEntry = join(runtimeRoot, 'node_modules', 'sharp', 'dist', 'index.cjs')
  if (typeof registerHooks === 'function') {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === 'sharp') return { url: pathToFileURL(packageEntry).href, shortCircuit: true }
        return nextResolve(specifier, context)
      },
    })
  }
  // Older Electron Node builds may not expose module hooks. createRequire is
  // available there and provides the same private-root isolation for CJS loads.
  Object.assign(globalThis, { __DSH_PRIVATE_SHARP_REQUIRE__: createRequire(join(runtimeRoot, 'package.json')) })
}

async function getHandler(method: string): Promise<OperationHandler> {
  const direct = handlers.get(method)
  if (direct) return direct
  switch (method) {
    case 'ping':
      return async () => ({ pong: true })
    case 'sharpVersion': {
      const module = await import('sharp') as { default?: { versions?: { sharp?: string } } }
      const version = module.default?.versions?.sharp
      return async () => ({ version: version ?? 'unknown' })
    }
    case 'inspectImage': {
      const module = await import('./operations/metadata.js')
      return async (params) => await module.inspectImageBytes(params) as unknown as JsonValue
    }
    case 'inspectImageFile': {
      const module = await import('./operations/metadata.js')
      return async (params) => await module.inspectImageFile(params) as unknown as JsonValue
    }
    case 'metadata': {
      const module = await import('./operations/metadata.js')
      return async (params) => await module.metadata(params) as unknown as JsonValue
    }
    case 'removeAlpha': {
      const module = await import('./operations/metadata.js')
      return async (params) => await module.removeAlphaBytes(params) as unknown as JsonValue
    }
    case 'removeAlphaAndWrite': {
      const module = await import('./operations/providerPostprocess.js')
      return async (params) => {
        return await module.removeAlphaAndWrite(params as never) as unknown as JsonValue
      }
    }
    case 'computeDirectionPixelHash':
      return dynamicHandler('direction', 'computeDirectionPixelHashRpc')
    case 'computeAppearanceFingerprint':
      return dynamicHandler('appearance', 'computeAppearanceFingerprint')
    case 'scoreDirectionSample':
      return dynamicHandler('direction', 'scoreDirectionSampleRpc')
    case 'analyzeProductImage':
      return dynamicHandler('analyzeProductImage', 'analyzeProductImage')
    case 'renderAsset':
      return dynamicHandler('renderAsset', 'renderAsset')
    case 'createSceneCanvas':
      return dynamicHandler('sceneCanvas', 'createSceneCanvas')
    case 'gradeSceneBackground':
      return dynamicHandler('sceneCanvas', 'gradeSceneBackground')
    case 'compositeProductLayer':
      return dynamicHandler('sceneCanvas', 'compositeProductLayer')
    case 'assessSceneFusion':
      return dynamicHandler('reviewAsset', 'assessSceneFusion')
    case 'reviewAsset':
      return dynamicHandler('reviewAsset', 'reviewAsset')
    case 'buildFidelityContactSheet':
      return dynamicHandler('buildFidelityContactSheet', 'buildFidelityContactSheet')
    case 'buildPackageContactSheet':
      return dynamicHandler('contactSheet', 'buildPackageContactSheet')
    case 'composeDetailPage':
      return dynamicHandler('detailPageComposer', 'composeDetailPage')
    case 'postProcessComfyOutput':
      return dynamicHandler('providerPostprocess', 'postProcessComfyOutput')
    case 'normalizeSeedreamOutput':
      return dynamicHandler('providerPostprocess', 'normalizeSeedreamOutput')
    default:
      throw Object.assign(new Error('Unknown image runtime method: ' + method), { code: 'unknown_method' as const })
  }
}

function errorBody(error: unknown): ImageRuntimeErrorBody {
  if (error instanceof TypeError && /^[A-Za-z][A-Za-z0-9]* must be/.test(error.message)) {
    return { code: 'invalid_params', message: error.message, retryable: false }
  }
  return {
    code: 'operation_failed',
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
    retryable: false,
  }
}

function success(requestId: string, result: JsonValue): ImageRuntimeResponse {
  return { type: 'result', protocolVersion: IMAGE_RUNTIME_PROTOCOL_VERSION, requestId, result }
}

function failure(requestId: string, error: ImageRuntimeErrorBody): ImageRuntimeFailure {
  return { type: 'error', protocolVersion: IMAGE_RUNTIME_PROTOCOL_VERSION, requestId, error }
}

async function dynamicHandler(filename: string, exportName: string): Promise<OperationHandler> {
  // New operation files become available as they land; the parent protocol stays unchanged.
  const module = await import('./operations/' + filename + '.js') as Record<string, unknown>
  const candidate = module[exportName]
  if (typeof candidate !== 'function') throw new Error('Operation export is missing: ' + filename + ':' + exportName)
  return candidate as RuntimeOperationHandler
}

async function dispatch(request: ImageRuntimeRequest): Promise<JsonValue> {
  const handler = await getHandler(request.method)
  if (request.method === 'reviewAsset') {
    const asset = request.params['assetSpec']
    const outputPath = request.params['outputPath']
    assertJsonObject(asset, 'assetSpec')
    if (typeof outputPath !== 'string' || !outputPath) throw new TypeError('outputPath must be a non-empty string')
    const module = await import('./operations/reviewAsset.js')
    return await module.reviewAsset(asset as never, outputPath) as unknown as JsonValue
  }
  const result = await handler(request.params)
  if (result === undefined) return null
  assertJsonSafe(result, request.method + ' result')
  return result
}

function send(message: ImageRuntimeReady | ImageRuntimeResponse): void {
  if (process.stdout.writableEnded) return
  const line = JSON.stringify(message) + '\n'
  if (Buffer.byteLength(line, 'utf8') > IMAGE_RUNTIME_MAX_MESSAGE_BYTES) {
    if ('requestId' in message) {
      process.stdout.write(JSON.stringify(failure(message.requestId, { code: 'invalid_response', message: 'Image runtime result exceeds the 64 MiB message limit', retryable: false })) + '\n')
    }
    return
  }
  process.stdout.write(line)
}

async function main(): Promise<void> {
  const runtimeRoot = process.env['DSH_XXJ_IMAGE_RUNTIME_ROOT']
  if (!runtimeRoot) {
    send(failure('startup', { code: 'startup_failed', message: 'DSH_XXJ_IMAGE_RUNTIME_ROOT is required', retryable: false }))
    process.exitCode = 2
    return
  }
  ensurePrivateSharpHook(runtimeRoot)
  try {
    const module = await import('sharp') as { default?: { versions?: { sharp?: string } } }
    const version = module.default?.versions?.sharp
    if (!version) throw new Error('Sharp did not report a version')
    mkdirSync(runtimeRoot, { recursive: true })
    const ready: ImageRuntimeReady = {
      type: 'ready',
      protocolVersion: IMAGE_RUNTIME_PROTOCOL_VERSION,
      pid: process.pid,
      sharpVersion: version,
      runtimeRoot,
    }
    send(ready)
  } catch (error) {
    send(failure('startup', errorBody(error)))
    process.exitCode = 2
    return
  }

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let chain: Promise<void> = Promise.resolve()
  lines.on('line', (line) => {
    if (Buffer.byteLength(line, 'utf8') > IMAGE_RUNTIME_MAX_MESSAGE_BYTES) {
      send(failure('invalid', { code: 'invalid_params', message: 'Image runtime request exceeds the 64 MiB message limit', retryable: false }))
      return
    }
    chain = chain.then(async () => {
      let requestId = 'invalid'
      try {
        const parsed: unknown = JSON.parse(line)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('request must be an object')
        const envelope = parsed as Record<string, unknown>
        if (typeof envelope['requestId'] === 'string' && envelope['requestId']) requestId = envelope['requestId']
        if (envelope['protocolVersion'] !== IMAGE_RUNTIME_PROTOCOL_VERSION) throw new TypeError('Unsupported image runtime protocol version')
        if (typeof envelope['method'] !== 'string' || !envelope['method']) throw new TypeError('method must be a non-empty string')
        assertJsonObject(envelope['params'], 'params')
        const request: ImageRuntimeRequest = {
          protocolVersion: IMAGE_RUNTIME_PROTOCOL_VERSION,
          requestId,
          method: envelope['method'],
          params: envelope['params'],
        }
        const result = await dispatch(request)
        send(success(requestId, result))
      } catch (error) {
        const body = errorBody(error)
        const objectError = error as { code?: unknown }
        if (objectError.code === 'unknown_method') body.code = 'unknown_method'
        send(failure(requestId, body))
      }
    })
  })
  lines.on('close', () => {
    // stdin EOF is the parent's shutdown signal.
    setTimeout(() => process.exit(0), 20).unref()
  })
}

void main()
