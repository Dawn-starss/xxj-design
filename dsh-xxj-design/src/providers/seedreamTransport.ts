import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import type {
  GenerationRequest,
  GenerationResult,
  ProviderContext,
  ProviderHealth,
  StructuredPrompt,
} from '../core/types.ts'
import type { CloudTransport } from './cloudProvider.ts'
import { ProviderGenerationError } from './generationError.ts'
import { normalizeSeedreamOutput } from '../image-runtime/index.ts'

export const SEEDREAM_MIN_PIXELS = 921_600
export const SEEDREAM_MAX_PIXELS = 16_777_216
export const SEEDREAM_MIN_RATIO = 1 / 16
export const SEEDREAM_MAX_RATIO = 16
export const SEEDREAM_PROMPT_CHAR_LIMIT = 300

const round8 = (value: number): number => Math.max(8, Math.round(value / 8) * 8)
const ceil8 = (value: number): number => Math.max(8, Math.ceil(value / 8) * 8)

export interface SeedreamUsage {
  generated_images?: number | undefined
  input_images?: number | undefined
  output_tokens?: number | undefined
  total_tokens?: number | undefined
}

export interface SeedreamRequestMetadata {
  model: string
  size: string
  referenceCount: number
  extras: string[]
  promptChars: number
}

export interface SeedreamImageResult {
  bytes: Buffer
  model: string
  size: string
  usage?: SeedreamUsage | undefined
  request: SeedreamRequestMetadata
}

export interface SeedreamImagesTransportOptions {
  baseUrl: string
  apiKey: string
  model: string
  outputDirectory: string
  requestTimeoutMs?: number | undefined
  fetchImpl?: typeof fetch | undefined
  now?: (() => Date) | undefined
}

interface SeedreamImageItem {
  b64_json?: string | undefined
  url?: string | undefined
  error?: { code?: string | undefined; message?: string | undefined } | undefined
}

interface SeedreamResponse {
  data?: SeedreamImageItem[] | undefined
  error?: { code?: string | undefined; message?: string | undefined } | undefined
  usage?: SeedreamUsage | undefined
}

export function isSeedream4Model(model: string): boolean {
  return /seedream[-_.]?4(?:[-_.]0)?/i.test(model)
}

/** Match the existing listing-studio request sizing contract for Seedream 4.0. */
export function requestSeedreamImageSize(width: number, height: number): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('Seedream image dimensions must be positive finite numbers')
  }
  let w = round8(Math.max(16, width))
  let h = round8(Math.max(16, height))
  if (w / h > SEEDREAM_MAX_RATIO) h = ceil8(w / SEEDREAM_MAX_RATIO)
  else if (w / h < SEEDREAM_MIN_RATIO) w = ceil8(h * SEEDREAM_MIN_RATIO)
  if (w * h < SEEDREAM_MIN_PIXELS) {
    const scale = Math.sqrt(SEEDREAM_MIN_PIXELS / (w * h)) * 1.06
    w = round8(w * scale)
    h = round8(h * scale)
    while (w * h < SEEDREAM_MIN_PIXELS) {
      w += 8
      h += 8
    }
  }
  if (w * h > SEEDREAM_MAX_PIXELS) {
    const scale = Math.sqrt(SEEDREAM_MAX_PIXELS / (w * h)) * 0.98
    w = round8(w * scale)
    h = round8(h * scale)
    while (w * h > SEEDREAM_MAX_PIXELS) {
      w = Math.max(8, w - 8)
      h = Math.max(8, h - 8)
    }
  }
  return w + 'x' + h
}

function compactPromptText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * Render a concise natural-language Seedream prompt while keeping product facts
 * and the edit boundary explicit. The 4.0 endpoint used by the existing app
 * limits prompts to 300 characters.
 */
export function renderSeedreamPrompt(prompt: StructuredPrompt, subject = '商品'): string {
  const fit = (value: string, maxChars: number): string => value.length <= maxChars ? value : value.slice(0, Math.max(0, maxChars - 1)) + '…'
  const safeSubject = fit(compactPromptText(subject) || '商品', 24)
  const details = fit([
    prompt.sceneBrief,
    prompt.lightingBrief,
    prompt.compositionBrief,
    prompt.colorBrief,
  ].map(compactPromptText).filter(Boolean).join('；'), 120)
  const locks = fit([...new Set(prompt.subjectLocks.map(compactPromptText).filter(Boolean))].join('、'), 50)
  const sections = [
    '严格保留参考图中商品的真实外形、配色、材质、结构与数量，只调整背景、构图与光影，商品本身保持不变。',
    '不要添加或改写商品，不要添加文字、水印或标志。',
    '主体：' + safeSubject + '。',
    ...(details ? ['场景：' + details + '。'] : []),
    ...(locks ? ['保留：' + locks + '。'] : []),
  ]
  const rendered = compactPromptText(sections.join(''))
  return rendered.length <= SEEDREAM_PROMPT_CHAR_LIMIT ? rendered : rendered.slice(0, SEEDREAM_PROMPT_CHAR_LIMIT)
}

function referenceMime(imagePath: string): string {
  const extension = extname(imagePath).toLowerCase()
  if (extension === '.png') return 'image/png'
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg'
  if (extension === '.webp') return 'image/webp'
  throw new Error('Unsupported Seedream reference image type: ' + (extension || 'unknown'))
}

function outputExtension(bytes: Buffer): '.png' | '.jpg' | '.webp' {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp'
  throw new Error('Seedream returned an unsupported image payload')
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function errorDetail(error: { code?: string | undefined; message?: string | undefined } | undefined): string {
  return [error?.code, error?.message].filter((value): value is string => Boolean(value)).join(' ').trim()
}

async function responseError(response: Response, action: string): Promise<never> {
  let detail = ''
  try {
    detail = (await response.text()).replace(/\s+/g, ' ').slice(0, 400)
  } catch {
    // The status remains actionable when the response body cannot be read.
  }
  throw new Error(action + ' failed (HTTP ' + response.status + ')' + (detail ? ': ' + detail : ''))
}

function requestSignal(context: ProviderContext, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return context.signal ? AbortSignal.any([context.signal, timeout]) : timeout
}

async function requestSeedreamImage(input: {
  baseUrl: string
  apiKey: string
  model: string
  prompt: string
  width: number
  height: number
  imagePath: string
  requestTimeoutMs: number
  fetchImpl: typeof fetch
  signal?: AbortSignal | undefined
}): Promise<SeedreamImageResult> {
  if (!isSeedream4Model(input.model)) {
    throw new Error('SeedreamImagesTransport currently requires a Seedream 4.0 model')
  }
  if (!input.apiKey) throw new Error('Seedream API key is required')
  const prompt = compactPromptText(input.prompt)
  if (!prompt) throw new Error('Seedream prompt is required')
  if (prompt.length > SEEDREAM_PROMPT_CHAR_LIMIT) {
    throw new Error('Seedream prompt exceeds 300 characters (' + prompt.length + ')')
  }
  const imageBytes = await readFile(input.imagePath)
  const mime = referenceMime(input.imagePath)
  const size = requestSeedreamImageSize(input.width, input.height)
  const extras = { watermark: false, sequential_image_generation: 'disabled' }
  const body = {
    prompt,
    model: input.model,
    size,
    response_format: 'b64_json',
    ...extras,
    image: 'data:' + mime + ';base64,' + imageBytes.toString('base64'),
  }
  const baseUrl = input.baseUrl.replace(/\/+$/, '')
  const response = await input.fetchImpl(baseUrl + '/images/generations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + input.apiKey },
    body: JSON.stringify(body),
    signal: input.signal ?? null,
  })
  if (!response.ok) return responseError(response, 'Seedream image generation')
  const payload = await response.json() as SeedreamResponse
  if (payload.error) throw new Error('Seedream image API error: ' + errorDetail(payload.error))
  const items = payload.data ?? []
  if (items.length === 0) throw new Error('Seedream image API returned no image data')
  if (items.length > 1) throw new Error('Seedream returned multiple images for a single-image request')
  const first = items[0]
  if (!first) throw new Error('Seedream image API returned no image data')
  if (first.error) throw new Error('Seedream image generation failed: ' + errorDetail(first.error))
  let bytes: Buffer
  if (first.b64_json) {
    bytes = Buffer.from(first.b64_json, 'base64')
  } else if (first.url) {
    const download = await input.fetchImpl(first.url, { signal: input.signal ?? null })
    if (!download.ok) return responseError(download, 'Seedream image download')
    bytes = Buffer.from(await download.arrayBuffer())
  } else {
    throw new Error('Seedream image API returned no image data')
  }
  if (bytes.length === 0) throw new Error('Seedream image API returned empty image data')
  return {
    bytes,
    model: input.model,
    size,
    ...(payload.usage ? { usage: payload.usage } : {}),
    request: {
      model: input.model,
      size,
      referenceCount: 1,
      extras: Object.keys(extras),
      promptChars: prompt.length,
    },
  }
}

/** Explicit, single-reference HTTP transport for the Seedream 4.0 images API. */
export class SeedreamImagesTransport implements CloudTransport {
  private readonly fetchImpl: typeof fetch
  private readonly requestTimeoutMs: number
  private readonly now: () => Date

  constructor(private readonly options: SeedreamImagesTransportOptions) {
    if (!isSeedream4Model(options.model)) {
      throw new Error('SeedreamImagesTransport currently requires a Seedream 4.0 model')
    }
    if (!options.baseUrl) throw new Error('Seedream base URL is required')
    if (!options.apiKey) throw new Error('Seedream API key is required')
    if (!options.outputDirectory) throw new Error('Seedream output directory is required')
    this.fetchImpl = options.fetchImpl ?? fetch
    this.requestTimeoutMs = options.requestTimeoutMs ?? 180_000
    this.now = options.now ?? (() => new Date())
  }

  async healthcheck(): Promise<ProviderHealth> {
    return { ok: true, detail: 'Seedream 4.0 transport configured; no network health probe performed' }
  }

  async generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult> {
    if (request.sourceImages.length !== 1) {
      throw new ProviderGenerationError('SeedreamImagesTransport requires exactly one source image', { attempts: 0, cloudCalls: 0 })
    }
    const sourceImage = request.sourceImages[0]
    if (!sourceImage) throw new ProviderGenerationError('Seedream source image is required', { attempts: 0, cloudCalls: 0 })
    const prompt = renderSeedreamPrompt(request.prompt)
    const signal = requestSignal(context, this.requestTimeoutMs)
    try {
      const generated = await requestSeedreamImage({
        baseUrl: this.options.baseUrl,
        apiKey: this.options.apiKey,
        model: this.options.model,
        prompt,
        width: request.assetSpec.width,
        height: request.assetSpec.height,
        imagePath: sourceImage,
        requestTimeoutMs: this.requestTimeoutMs,
        fetchImpl: this.fetchImpl,
        signal,
      })
      const extension = outputExtension(generated.bytes)
      const normalized = await normalizeSeedreamOutput({
        dataBase64: generated.bytes.toString('base64'),
        width: request.assetSpec.width,
        height: request.assetSpec.height,
        extension,
      })
      const outputBytes = Buffer.from(normalized.dataBase64, 'base64')
      const safeAssetId = request.assetSpec.id.replace(/[^A-Za-z0-9_-]/g, '_') || 'asset'
      const outputPath = resolve(this.options.outputDirectory, safeAssetId + '-seedream' + extension)
      await mkdir(this.options.outputDirectory, { recursive: true })
      await writeFile(outputPath, outputBytes)
      const sourceBytes = await readFile(sourceImage)
      const usage = generated.usage?.total_tokens
      return {
        assetId: request.assetSpec.id,
        providerId: request.providerId,
        model: generated.model,
        outputPaths: [outputPath],
        editableLayers: [],
        usage: {
          attempts: 1,
          successes: 1,
          cloudCalls: 0,
          ...(usage !== undefined ? { tokens: usage } : {}),
        },
        warnings: [
          'Seedream 4.0 single-image edit; product fidelity requires human visual review',
          ...(normalized.resized ? ['Seedream output resized to the requested asset dimensions'] : []),
        ],
        provenance: {
          inputHashes: [sha256(sourceBytes)],
          promptVersion: 'seedream-4.0-natural-language-v1',
          createdAt: this.now().toISOString(),
        },
      }
    } catch (error) {
      if (error instanceof ProviderGenerationError) throw error
      throw new ProviderGenerationError(error instanceof Error ? error.message : String(error), { attempts: 1, cloudCalls: 1, retry: false })
    }
  }
}
