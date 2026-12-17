import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import { generationRequestSchema } from '../core/schemas.ts'
import { assertAssetProcessingRoute, assertProcessingRouteWorkflow } from '../core/processingRoute.ts'
import sharp from 'sharp'
import { buildTextOverlay } from '../render/textLayers.ts'
import { postProcessComfyOutput } from '../image-runtime/index.ts'
import { compositeProductLayer, createSceneCanvas, gradeSceneBackground, type SceneCanvasResult } from '../render/sceneCanvas.ts'
import { buildComfyPrompt, generationSize, loadComfyWorkflow, type ComfyWorkflowDefinition, type ComfyWorkflowInput } from './comfyWorkflow.ts'
import { assembleComfyPrompts } from './comfyPromptAssembly.ts'
import { verifyWorkflowAgainstObjectInfo, type ComfyObjectInfo } from './comfyObjectInfo.ts'
import {
  assertQwenNaturalPrompt,
  compilePromptForProfile,
  getModelProfile,
  isQwenImageDirectWorkflow,
  resolveModelProfileForCheckpoint,
} from './modelProfiles.ts'
import type {
  GenerationRequest,
  GenerationResult,
  ImageProvider,
  ProviderCapabilities,
  ProviderContext,
  ProviderHealth,
} from './types.ts'

export interface ComfyProviderOptions {
  baseUrl?: string | undefined
  workflowPath?: string | undefined
  sceneWorkflowPath?: string | undefined
  qwenWorkflowPath?: string | undefined
  outputDir: string
  requestTimeoutMs?: number | undefined
  pollIntervalMs?: number | undefined
  pollTimeoutMs?: number | undefined
  fetchImpl?: typeof fetch | undefined
  workflow?: string | ComfyWorkflowDefinition | undefined
  /** D3: validate node classes and the checkpoint against /object_info before queueing. */
  verifyWorkflowObjects?: boolean | undefined
}

type JsonObject = Record<string, unknown>

type SceneVariantContract = {
  key: string
  sceneId: 'neutral-studio' | 'warm-linen' | 'cool-stone' | 'soft-lifestyle'
  sceneDirection: string
  lightingDirection: string
  compositionId: 'center' | 'lower-third' | 'rule-of-thirds' | 'lower-right'
  compositionDirection: string
  productScale: number
  denoise: number
}

type SceneAssetSpec = import('../core/types.ts').AssetSpec & { sceneVariant?: SceneVariantContract | undefined }

/**
 * Safety suffix appended to every scene prompt. The positive text may be authored
 * locally or by AI, so this constraint must never depend on either. It now lives in
 * `comfyPromptAssembly.ts` together with the D2 hard-lock negative conversion.
 */

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal)
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal)
  return new Promise((resolveDelay, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveDelay()
    }, milliseconds)
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(abortError(signal))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function bundledWorkflowPath(filename: string): string {
  return fileURLToPath(new URL('../../workflows/comfyui/' + filename, import.meta.url))
}

function localBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('ComfyProvider baseUrl must be an absolute HTTP URL')
  }
  const hostname = url.hostname.toLowerCase()
  const loopback = hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
    || /^127(?:\.\d{1,3}){3}$/.test(hostname)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('ComfyProvider baseUrl must use HTTP or HTTPS')
  }
  if (!loopback) throw new Error('ComfyProvider is local-only; baseUrl must point to loopback')
  return url.toString().replace(/\/+$/, '')
}

function positiveTimeout(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback
  if (!Number.isFinite(result) || result <= 0) throw new Error(name + ' must be positive')
  return result
}

function imageType(filename: string): string {
  switch (extname(filename).toLowerCase()) {
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.webp': return 'image/webp'
    default: return 'image/png'
  }
}

function historyOutput(history: JsonObject, promptId: string, outputNodeId: string): { filename: string; subfolder: string; type: string } {
  const entry = object(history[promptId])
  const status = object(entry?.status)
  if (status?.status_str === 'error') {
    throw new Error('ComfyUI generation failed: ' + JSON.stringify(status.messages ?? status))
  }
  const outputs = entry?.outputs
  if (outputs === undefined || outputs === null) throw new Error('COMFY_PENDING')
  const outputNode = object(object(outputs)?.[outputNodeId])
  const images = object(outputNode)?.images
  if (Array.isArray(images)) {
    for (const candidate of images) {
      const image = object(candidate)
      const filename = text(image?.filename)
      if (!filename) continue
      return {
        filename,
        subfolder: text(image?.subfolder) ?? '',
        type: text(image?.type) ?? 'output',
      }
    }
  }
  throw new Error('ComfyUI history contained no output image from node ' + outputNodeId)
}

export class ComfyProvider implements ImageProvider {
  readonly id = 'comfyui'
  readonly capabilities: ProviderCapabilities = {
    referenceImages: true,
    imageToImage: true,
    maskInpaint: true,
    textRendering: false,
    maxBatch: 1,
    supportedRatios: ['1:1', '4:5', '3:4', '16:9', '9:16'],
    localOnly: true,
  }

  private callCount = 0
  private promptSubmitCount = 0
  private readonly sourceMasks = new Map<string, string>()
  private readonly sourceMaskPromises = new Map<string, Promise<string>>()
  private readonly assetQueues = new Map<string, Promise<void>>()
  private readonly baseUrl: string
  private readonly outputDir: string
  private readonly requestTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly pollTimeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly workflowPath: string | undefined
  private readonly sceneWorkflowPath: string | undefined
  private readonly qwenWorkflowPath: string | undefined
  private readonly workflow: string | ComfyWorkflowDefinition | undefined
  private readonly verifyWorkflowObjects: boolean
  private objectInfoPromise: Promise<ComfyObjectInfo> | undefined

  constructor(options: ComfyProviderOptions) {
    this.baseUrl = localBaseUrl(options.baseUrl ?? 'http://127.0.0.1:8188')
    this.outputDir = resolve(options.outputDir)
    this.requestTimeoutMs = positiveTimeout(options.requestTimeoutMs, 30_000, 'requestTimeoutMs')
    this.pollIntervalMs = positiveTimeout(options.pollIntervalMs, 1_000, 'pollIntervalMs')
    this.pollTimeoutMs = positiveTimeout(options.pollTimeoutMs, 120_000, 'pollTimeoutMs')
    this.fetchImpl = options.fetchImpl ?? fetch
    this.workflowPath = options.workflowPath
    this.sceneWorkflowPath = options.sceneWorkflowPath
    this.qwenWorkflowPath = options.qwenWorkflowPath
    this.workflow = options.workflow
    this.verifyWorkflowObjects = options.verifyWorkflowObjects === true
  }

  protected onBeforeRestorePreviousAsset(_backupPath: string): void {}

  private async withRequest<T>(signal: AbortSignal | undefined, operation: (requestSignal: AbortSignal) => Promise<T>): Promise<T> {
    throwIfAborted(signal)
    const controller = new AbortController()
    const onAbort = () => controller.abort(abortError(signal))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => controller.abort(new Error('ComfyUI request timed out after ' + this.requestTimeoutMs + 'ms')), this.requestTimeoutMs)
    try {
      return await operation(controller.signal)
    } catch (error) {
      if (signal?.aborted) throw abortError(signal)
      if (controller.signal.aborted) throw controller.signal.reason
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private async withAssetLock<T>(key: string, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
    throwIfAborted(signal)
    const previous = this.assetQueues.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolveQueue) => { release = resolveQueue })
    this.assetQueues.set(key, current)
    let acquired = false
    const finish = () => {
      release()
      if (this.assetQueues.get(key) === current) this.assetQueues.delete(key)
    }
    try {
      if (signal) {
        let onAbort: (() => void) | undefined
        try {
          await Promise.race([
            previous,
            new Promise<never>((_resolve, reject) => {
              onAbort = () => reject(abortError(signal))
              signal.addEventListener('abort', onAbort, { once: true })
              if (signal.aborted) onAbort()
            }),
          ])
        } finally {
          if (onAbort) signal.removeEventListener('abort', onAbort)
        }
      } else {
        await previous
      }
      throwIfAborted(signal)
      acquired = true
      return await operation()
    } finally {
      if (acquired) {
        finish()
      } else {
        // An aborted waiter must not release later waiters ahead of the operation it was queued behind.
        void previous.then(finish, finish)
      }
    }
  }

  private async responseError(response: Response): Promise<Error> {
    let detail = ''
    try { detail = (await response.text()).slice(0, 300) } catch { /* status remains useful */ }
    return new Error('ComfyUI HTTP ' + response.status + (detail ? ': ' + detail : ''))
  }

  private async requestJson(path: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
    const response = await this.withRequest(signal, (requestSignal) => this.fetchImpl(this.baseUrl + path, { ...init, signal: requestSignal }))
    if (!response.ok) throw await this.responseError(response)
    return await response.json()
  }

  /** Fetches and caches `/object_info`; a failed fetch is retried on the next call. */
  private objectInfo(signal?: AbortSignal): Promise<ComfyObjectInfo> {
    if (!this.objectInfoPromise) {
      this.objectInfoPromise = this.requestJson('/object_info', { method: 'GET' }, signal)
        .then((value) => value as ComfyObjectInfo)
        .catch((error) => {
          this.objectInfoPromise = undefined
          throw error
        })
    }
    return this.objectInfoPromise
  }

  private async workflowDefinition(useSceneWorkflow: boolean, workflowId?: string): Promise<ComfyWorkflowDefinition> {
    if (workflowId === 'qwen-image-2.1-direct-v1') {
      if (useSceneWorkflow) throw new Error('Qwen direct workflow cannot be combined with a scene/inpaint variant')
      if (typeof this.workflow === 'object' && this.workflow.meta?.id === workflowId) {
        if (this.workflow.meta.family !== 'qwen-image-2.1') throw new Error('Qwen direct workflow requires qwen-image-2.1 workflow family metadata')
        return this.workflow
      }
      const path = this.qwenWorkflowPath ?? bundledWorkflowPath('qwen-image-2.1-direct-v1.json')
      const workflow = await loadComfyWorkflow(path)
      if (workflow.meta.id !== workflowId) throw new Error('Configured Qwen workflow id does not match the requested workflow: ' + workflow.meta.id)
      if (workflow.meta.family !== 'qwen-image-2.1') throw new Error('Qwen direct workflow requires qwen-image-2.1 workflow family metadata')
      return workflow
    }
    if (workflowId && workflowId !== 'product-fidelity-v1' && !workflowId.startsWith('product-scene-variants-')) {
      throw new Error('Unsupported ComfyUI workflow selection: ' + workflowId)
    }
    if (useSceneWorkflow) {
      if (workflowId && !workflowId.startsWith('product-scene-variants-')) throw new Error('Scene variant conflicts with the explicitly selected workflow')
      const workflow = await loadComfyWorkflow(this.sceneWorkflowPath ?? bundledWorkflowPath('product-scene-variants-v2.json'))
      if (workflowId && workflow.meta.id !== workflowId) throw new Error('Configured scene workflow id does not match the requested workflow: ' + workflow.meta.id)
      return workflow
    }
    if (typeof this.workflow === 'object') {
      if (workflowId && this.workflow.meta.id !== workflowId) throw new Error('Configured workflow id does not match the requested workflow: ' + this.workflow.meta.id)
      return this.workflow
    }
    const workflow = await loadComfyWorkflow(this.workflow ?? this.workflowPath ?? bundledWorkflowPath('product-fidelity-v1.json'))
    if (workflowId && workflow.meta.id !== workflowId) throw new Error('Configured workflow id does not match the requested workflow: ' + workflow.meta.id)
    return workflow
  }

  /** Sends exactly one POST /prompt attempt and counts it at the actual fetch boundary. */
  private async submitPrompt(prompt: JsonObject, signal?: AbortSignal): Promise<JsonObject> {
    return await this.withRequest(signal, async (requestSignal) => {
      throwIfAborted(requestSignal)
      this.promptSubmitCount += 1
      const response = await this.fetchImpl(this.baseUrl + '/prompt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt }),
        signal: requestSignal,
      })
      if (!response.ok) throw await this.responseError(response)
      return await response.json() as JsonObject
    })
  }

  private async uploadImage(path: string, signal?: AbortSignal): Promise<string> {
    const bytes = await readFile(path)
    const form = new FormData()
    form.append('image', new Blob([bytes], { type: imageType(path) }), basename(path))
    form.append('type', 'input')
    form.append('overwrite', 'true')
    const upload = await this.requestJson('/upload/image', { method: 'POST', body: form }, signal) as JsonObject
    const uploadedName = text(upload.name)
    if (!uploadedName) throw new Error('ComfyUI upload response did not contain an image name')
    const subfolder = text(upload.subfolder) ?? ''
    return subfolder ? subfolder.replace(/\/+$/, '') + '/' + uploadedName : uploadedName
  }

  private async createSourceMask(sourcePath: string, inputHash: string, assetId: string, signal?: AbortSignal): Promise<string> {
    const cached = this.sourceMasks.get(inputHash)
    if (cached) return cached
    const pending = this.sourceMaskPromises.get(inputHash)
    if (pending) return pending
    throwIfAborted(signal)
    const promise = this.computeSourceMask(sourcePath, inputHash, assetId, signal)
    this.sourceMaskPromises.set(inputHash, promise)
    try {
      return await promise
    } finally {
      if (this.sourceMaskPromises.get(inputHash) === promise) this.sourceMaskPromises.delete(inputHash)
    }
  }

  private async computeSourceMask(sourcePath: string, inputHash: string, assetId: string, signal?: AbortSignal): Promise<string> {
    const image = await this.uploadImage(sourcePath, signal)
    const prompt: JsonObject = {
      '1': { class_type: 'LoadImage', inputs: { image } },
      '2': {
        class_type: 'RMBG',
        inputs: {
          image: ['1', 0],
          model: 'RMBG-2.0',
          process_res: 1024,
          sensitivity: 1.0,
          mask_blur: 0,
          mask_offset: 0,
          invert_output: false,
          refine_foreground: false,
          background: 'Alpha',
          background_color: '#222222',
        },
      },
      '3': { class_type: 'SaveImage', inputs: { images: ['2', 2], filename_prefix: 'dsh-product-mask' } },
    }
    const queued = await this.submitPrompt(prompt, signal)
    const promptId = text(queued.prompt_id)
    if (!promptId) throw new Error('ComfyUI mask prompt response did not contain prompt_id')
    const deadline = Date.now() + this.pollTimeoutMs
    let output: { filename: string; subfolder: string; type: string } | undefined
    while (!output) {
      throwIfAborted(signal)
      if (Date.now() >= deadline) throw new Error('ComfyUI mask polling timed out after ' + this.pollTimeoutMs + 'ms')
      let history: JsonObject
      try {
        history = await this.requestJson('/history/' + encodeURIComponent(promptId), { method: 'GET' }, signal) as JsonObject
        output = historyOutput(history, promptId, '3')
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'COMFY_PENDING') throw error
      }
      if (!output) await delay(Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now())), signal)
    }
    const query = new URLSearchParams({ filename: output.filename, subfolder: output.subfolder, type: output.type })
    const maskBytes = await this.withRequest(signal, async (requestSignal) => {
      const response = await this.fetchImpl(this.baseUrl + '/view?' + query.toString(), { method: 'GET', signal: requestSignal })
      if (!response.ok) throw await this.responseError(response)
      return Buffer.from(await response.arrayBuffer())
    })
    const assetsDir = resolve(this.outputDir, 'assets')
    await mkdir(assetsDir, { recursive: true })
    const maskPath = resolve(assetsDir, assetId + '-source-mask.png')
    const temporaryMaskPath = resolve(assetsDir, '.' + assetId + '-source-mask-' + randomUUID() + '.tmp')
    try {
      await writeFile(temporaryMaskPath, maskBytes)
      await rename(temporaryMaskPath, maskPath)
    } catch (error) {
      try {
        await rm(temporaryMaskPath, { force: true })
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'ComfyProvider source mask cleanup failed')
      }
      throw error
    }
    this.sourceMasks.set(inputHash, maskPath)
    return maskPath
  }

  async healthcheck(context?: ProviderContext): Promise<ProviderHealth> {
    try {
      const response = await this.withRequest(context?.signal, (signal) => this.fetchImpl(this.baseUrl + '/system_stats', { method: 'GET', signal }))
      if (!response.ok) throw await this.responseError(response)
      return { ok: true, detail: 'ComfyUI local system_stats reachable' }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  async generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult> {
    const parsed = generationRequestSchema.parse(request)
    throwIfAborted(context.signal)
    if (parsed.providerId !== this.id) throw new Error('ComfyProvider only accepts providerId=comfyui')
    if (parsed.budget.allowCloud || parsed.budget.maxCloudCalls !== 0) {
      throw new Error('ComfyProvider requires a local-only budget: allowCloud=false and maxCloudCalls=0')
    }
    if (parsed.budget.maxTotalCalls < 1) throw new Error('Generation budget allows no total calls')
    if (parsed.sourceImages.length !== 1) throw new Error('ComfyProvider requires exactly one source image')
    if (parsed.assetSpec.role === 'white-background') throw new Error('ComfyProvider does not support white-background assets')
    const sourcePath = parsed.sourceImages[0]!
    const assetId = parsed.assetSpec.id
    if (!/^[A-Za-z0-9_-]+$/.test(assetId)) throw new Error('ComfyProvider asset id must be a safe filename')
    const source = await readFile(sourcePath)
    throwIfAborted(context.signal)
    const inputHash = sha256(source)
    const sceneVariant = (parsed.assetSpec as SceneAssetSpec).sceneVariant
    const assetWorkflowId = parsed.assetSpec.workflowId
    if (assetWorkflowId && parsed.workflowId && assetWorkflowId !== parsed.workflowId) {
      throw new Error('ComfyUI workflowId does not match asset workflowId: ' + parsed.workflowId + ' vs ' + assetWorkflowId)
    }
    const requestedWorkflowId = parsed.workflowId ?? assetWorkflowId
    assertAssetProcessingRoute(parsed.assetSpec, requestedWorkflowId)
    if (isQwenImageDirectWorkflow(requestedWorkflowId) && sceneVariant) {
      throw new Error('Qwen direct workflow cannot be combined with a scene/inpaint variant')
    }
    const useSceneWorkflow = parsed.assetSpec.processingRoute === 'mask-composite'
      || (parsed.assetSpec.processingRoute === undefined && sceneVariant !== undefined)
    if (sceneVariant && !useSceneWorkflow) {
      throw new Error('Scene variant cannot execute on processing route: ' + String(parsed.assetSpec.processingRoute))
    }
    const sceneExecution = useSceneWorkflow ? sceneVariant : undefined
    const workflow = await this.workflowDefinition(useSceneWorkflow, requestedWorkflowId)
    assertProcessingRouteWorkflow(parsed.assetSpec, {
      id: workflow.meta.id,
      family: workflow.meta.family,
      nodeClasses: Object.values(workflow.prompt).map((node) => node.class_type),
    })
    const qwenDirect = workflow.meta.family === 'qwen-image-2.1'
    if (parsed.assetSpec.processingRoute === 'direct-reference-image' && !qwenDirect) {
      throw new Error('direct-reference-image cannot execute on a non-Qwen workflow')
    }
    if (parsed.assetSpec.processingRoute === 'source-preserving-img2img' && qwenDirect) {
      throw new Error('source-preserving-img2img cannot execute on a Qwen direct workflow')
    }
    const rawPositive = request.prompt.positivePrompt
    const rawNegative = request.prompt.negativePrompt
    if (qwenDirect) {
      // Validate before upload/preflight side effects and never trim or rewrite the authored text.
      assertQwenNaturalPrompt(rawPositive, 'Qwen positive prompt')
      assertQwenNaturalPrompt(rawNegative, 'Qwen negative prompt')
    }
    // D3: fail before queueing when the bound workflow references missing nodes or
    // an uninstalled checkpoint. Validation is opt-in so unit tests can keep mocks small;
    // the host production path enables it.
    if (this.verifyWorkflowObjects) verifyWorkflowAgainstObjectInfo(workflow, await this.objectInfo(context.signal))
    const size = generationSize(parsed.assetSpec.width, parsed.assetSpec.height, workflow.meta.maxGenerationPixels, workflow.meta.dimensionAlignment ?? 2)
    const assetsDir = resolve(this.outputDir, 'assets')
    const outputPath = resolve(assetsDir, assetId + '.png')
    const promptSubmitStart = this.promptSubmitCount
    return await this.withAssetLock(outputPath, context.signal, async () => {
    this.callCount += 1
    await mkdir(assetsDir, { recursive: true })
    const attemptDirectory = await mkdtemp(resolve(assetsDir, '.' + assetId + '-'))
    let backupDirectory: string | undefined
    let backupPath: string | undefined
    let backedUp = false
    let published = false
    let sceneCanvas: SceneCanvasResult | undefined
    let promptId = ''
    try {
      backupDirectory = await mkdtemp(resolve(assetsDir, '.' + assetId + '-backup-'))
      backupPath = resolve(backupDirectory, 'previous.png')
      try {
        await rename(outputPath, backupPath)
        backedUp = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      let image: string
      let mask: string | undefined
      if (sceneExecution) {
        const sourceMaskPath = await this.createSourceMask(sourcePath, inputHash, assetId, context.signal)
        sceneCanvas = await createSceneCanvas({
          sourcePath,
          maskPath: sourceMaskPath,
          outputDir: attemptDirectory,
          assetSpec: parsed.assetSpec,
          width: size.width,
          height: size.height,
        })
        throwIfAborted(context.signal)
        image = await this.uploadImage(sceneCanvas.imagePath, context.signal)
        mask = await this.uploadImage(sceneCanvas.maskPath, context.signal)
      } else {
        image = await this.uploadImage(sourcePath, context.signal)
      }

      // Scene mode previously rebuilt the positive prompt from the briefs, which
      // discarded any AI-authored positivePrompt. The prompt is now the source of
      // truth; only the background-only safety suffix is appended. D2 also keeps
      // L1/L2 hard locks out of the positive prompt; assembly converts them into
      // negative phrasing instead.
      // D3: compile the family contract on top of the assembled prompt. This only
      // guarantees required negative tags; authored positive text is never rewritten.
      const checkpointClass = Object.values(workflow.prompt).find((node) => node.class_type === 'CheckpointLoaderSimple')
      const checkpointForProfile = workflow.meta.family === 'qwen-image-2.1'
        ? workflow.meta.checkpoint
        : typeof checkpointClass?.inputs.ckpt_name === 'string' ? checkpointClass.inputs.ckpt_name : undefined
      const assembled = qwenDirect
        ? { positive: rawPositive, negative: rawNegative }
        : assembleComfyPrompts(parsed.prompt, Boolean(sceneExecution))
      const profile = qwenDirect ? getModelProfile('qwen-image-2.1') : resolveModelProfileForCheckpoint(checkpointForProfile)
      if (!profile) throw new Error('Qwen direct workflow requires the qwen-image-2.1 model profile')
      if (qwenDirect && profile.family !== 'qwen-image') throw new Error('Qwen direct workflow requires the qwen-image model profile')
      const compiled = compilePromptForProfile(
        { ...parsed.prompt, positivePrompt: assembled.positive, negativePrompt: assembled.negative },
        profile,
      )
      const positive = compiled.positive
      const negative = compiled.negative
      const input: ComfyWorkflowInput = {
        image,
        positive,
        negative,
        seed: parsed.seed ?? 1,
        width: size.width,
        height: size.height,
        ...(mask === undefined ? {} : { mask }),
        ...(sceneExecution ? { denoise: sceneExecution.denoise } : {}),
      }
      const prompt = buildComfyPrompt(workflow, input)
      const queued = await this.submitPrompt(prompt, context.signal)
      const queuedPromptId = text(queued.prompt_id)
      if (!queuedPromptId) throw new Error('ComfyUI prompt response did not contain prompt_id')
      promptId = queuedPromptId

      const deadline = Date.now() + this.pollTimeoutMs
      let output: { filename: string; subfolder: string; type: string } | undefined
      while (!output) {
        throwIfAborted(context.signal)
        if (Date.now() >= deadline) throw new Error('ComfyUI polling timed out after ' + this.pollTimeoutMs + 'ms')
        let history: JsonObject
        try {
          history = await this.requestJson('/history/' + encodeURIComponent(promptId), { method: 'GET' }, context.signal) as JsonObject
          output = historyOutput(history, promptId, workflow.meta.outputNodeId)
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'COMFY_PENDING') throw error
        }
        if (!output) await delay(Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now())), context.signal)
      }

      const query = new URLSearchParams({ filename: output.filename, subfolder: output.subfolder, type: output.type })
      const scene = await this.withRequest(context.signal, async (requestSignal) => {
        const response = await this.fetchImpl(this.baseUrl + '/view?' + query.toString(), { method: 'GET', signal: requestSignal })
        if (!response.ok) throw await this.responseError(response)
        return Buffer.from(await response.arrayBuffer())
      })
      throwIfAborted(context.signal)
      const scenePath = resolve(attemptDirectory, 'scene.png')
      const stagedOutputPath = resolve(attemptDirectory, 'output.png')
      await writeFile(scenePath, scene)
      let composedPath: string | undefined
      if (qwenDirect) {
        // Keep the full direct-generation composition; only fit it into the signed
        // platform canvas. Do not crop or burn copy into the generated product image.
        await sharp(scenePath)
          .resize(parsed.assetSpec.width, parsed.assetSpec.height, { fit: 'contain', background: '#ffffff' })
          .png()
          .toFile(stagedOutputPath)
      } else {
        const gradedScenePath = sceneExecution ? await gradeSceneBackground({ scenePath, sceneId: sceneExecution.sceneId }) : scenePath
        let textSourcePath = gradedScenePath
        if (sceneCanvas) {
          composedPath = resolve(attemptDirectory, 'composed.png')
          await compositeProductLayer({ scenePath: gradedScenePath, cleanScenePath: sceneCanvas.imagePath, productLayerPath: sceneCanvas.productLayerPath, outputPath: composedPath })
          textSourcePath = composedPath
        }
        const overlay = buildTextOverlay({
          width: parsed.assetSpec.width,
          height: parsed.assetSpec.height,
          role: parsed.assetSpec.role,
          ...(parsed.assetSpec.headline === undefined ? {} : { headline: parsed.assetSpec.headline }),
          ...(parsed.assetSpec.subline === undefined ? {} : { subline: parsed.assetSpec.subline }),
        })
        await postProcessComfyOutput({
          inputPath: textSourcePath,
          outputPath: stagedOutputPath,
          width: parsed.assetSpec.width,
          height: parsed.assetSpec.height,
          overlaySvg: overlay.toString('utf8'),
        })
      }
      throwIfAborted(context.signal)
      await rename(stagedOutputPath, outputPath)
      published = true
      // Review quantifies shadow, edge pollution and scale by aligning the published
      // image against the product layer, so both references must outlive this attempt.
      if (sceneCanvas) {
        await copyFile(sceneCanvas.productLayerPath, resolve(assetsDir, assetId + '-product-layer.png'))
        if (composedPath) await copyFile(composedPath, resolve(assetsDir, assetId + '-composed.png'))
      }
    } catch (error) {
      const cleanupErrors: unknown[] = []
      if (published) {
        try { await rm(outputPath, { force: true }) } catch (cleanupError) { cleanupErrors.push(cleanupError) }
      }
      if (backedUp && backupPath) {
        try {
          this.onBeforeRestorePreviousAsset(backupPath)
          await rename(backupPath, outputPath)
          backedUp = false
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError)
        }
      }
      try { await rm(attemptDirectory, { recursive: true, force: true }) } catch (cleanupError) { cleanupErrors.push(cleanupError) }
      if (backupDirectory && !backedUp) {
        try { await rm(backupDirectory, { recursive: true, force: true }) } catch (cleanupError) { cleanupErrors.push(cleanupError) }
      }
      if (cleanupErrors.length > 0) {
        const retainedBackup = backedUp && backupPath ? '; previous asset retained at ' + backupPath : ''
        throw new AggregateError([error, ...cleanupErrors], 'ComfyProvider generation cleanup failed' + retainedBackup)
      }
      throw error
    }

    const cleanupErrors: unknown[] = []
    try { await rm(attemptDirectory, { recursive: true, force: true }) } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    if (backupDirectory) {
      try { await rm(backupDirectory, { recursive: true, force: true }) } catch (cleanupError) { cleanupErrors.push(cleanupError) }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'ComfyProvider post-publication cleanup failed; published asset retained at ' + outputPath + (backupDirectory ? '; backup retained at ' + backupDirectory : ''))
    }

    const checkpointNode = Object.values(workflow.prompt).find((node) => node.class_type === 'CheckpointLoaderSimple')
    const checkpointName = workflow.meta.family === 'qwen-image-2.1'
      ? workflow.meta.checkpoint
      : typeof checkpointNode?.inputs?.ckpt_name === 'string' ? checkpointNode.inputs.ckpt_name : undefined
    const promptSubmitAttempts = this.promptSubmitCount - promptSubmitStart

    return {
      assetId,
      providerId: this.id,
      workflowId: workflow.meta.id,
      ...(checkpointName ? { model: checkpointName } : {}),
      seed: parsed.seed ?? 1,
      outputPaths: [outputPath],
      editableLayers: ['headline', 'subline'],
      usage: { attempts: 1, successes: 1, cloudCalls: 0, promptSubmitAttempts },
      warnings: qwenDirect
        ? ['Qwen direct reference-image output: one /prompt call for this asset; no background removal or text overlay was run. The full image was contain-fitted to the signed output canvas.']
        : [
          'headline/subline 由本地 Sharp 后处理叠加；ComfyUI 仅生成无字场景图。',
          ...(sceneCanvas ? ['场景蒙版白区覆盖率 ' + (sceneCanvas.maskCoverage * 100).toFixed(2) + '%；商品层已按 RMBG 商品蒙版在本地精确回贴，用干净场景参考清除生成背景中的商品残影，并混合干净场景恢复背景层次，按场景色度与方向光进行本地重打光及边缘羽化。'] : []),
        ],
      provenance: {
        inputHashes: [inputHash],
        promptVersion: workflow.meta.id,
        createdAt: (context.now?.() ?? new Date()).toISOString(),
        executionId: promptId,
        requestHash: sha256(stableJson(parsed)),
        workflowHash: sha256(stableJson(workflow)),
        endpointOrigin: new URL(this.baseUrl).origin,
      },
    }
    })
  }

  getCallCount(): number {
    return this.callCount
  }

  getGenerationAttemptCount(): number {
    return this.callCount
  }

  getPromptSubmitCount(): number {
    return this.promptSubmitCount
  }

  getPromptPostCount(): number {
    return this.promptSubmitCount
  }
}
