import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { isConfirmedFact } from '../core/facts.ts'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import { inspectImageBytes } from '../image-runtime/index.ts'
import type { AssetSpec, GenerationRequest, ImageProcessingRoute, ImageProvider, ProviderContext } from '../core/types.ts'
import { assertAssetProcessingRoute, assertProcessingRouteWorkflow } from '../core/processingRoute.ts'
import { buildStructuredPrompt } from '../prompt/builder.ts'
import { validatePromptFacts } from '../prompt/validation.ts'
import { loadComfyWorkflow, type ComfyWorkflowDefinition } from '../providers/comfyWorkflow.ts'
import { buildDirectionCandidates, type DirectionCandidate } from '../strategy/directionCandidates.ts'
import { getSceneVariantForRole } from '../strategy/scenePlan.ts'
import type { LearningStore } from '../learning/store.ts'
import {
  assertTrustedAgentTaskState,
  directionScoresSchema,
  verifyDirectionSampleReviews,
  type AgentSourceImage,
  type AgentTaskState,
  type DirectionSampleReview,
  type VerifiedDirectionSampleReviews,
} from './interaction.ts'
import {
  sampleCandidatesHash,
  verifyAgentDirectionSampleEvidence,
  type VerifiedAgentDirectionSampleEvidence,
} from './directionSampleEvidence.ts'
import { directionSampleScorerMetadataSchema } from './directionSampleScorer.ts'

export interface AgentDirectionSampleReviewInput {
  readonly candidate: DirectionCandidate
  readonly sourceImage: AgentSourceImage
  readonly prompt: ReturnType<typeof buildStructuredPrompt>
  readonly imagePath: string
  readonly imageHash: string
  readonly width: number
  readonly height: number
}

export type AgentDirectionSampleReviewer = (
  input: AgentDirectionSampleReviewInput,
) => Promise<{ scores: z.infer<typeof directionScoresSchema>; issues: string[]; scorer: z.infer<typeof directionSampleScorerMetadataSchema> }> | { scores: z.infer<typeof directionScoresSchema>; issues: string[]; scorer: z.infer<typeof directionSampleScorerMetadataSchema> }

export interface AgentDirectionExecutionSettings {
  readonly workflow?: ComfyWorkflowDefinition | undefined
  readonly workflowPath?: string | undefined
  readonly comfyBaseUrl?: string | undefined
  /** Explicit route/workflow contract when the caller wants route validation instead of legacy inference. */
  readonly processingRoute?: ImageProcessingRoute | undefined
  readonly workflowId?: string | undefined
}

export interface ProduceAgentDirectionSamplesOptions {
  readonly outputDirectory: string
  readonly providerOutputRoot: string
  readonly workflowPath: string | (() => Promise<string> | string)
  /** Explicit route/workflow contract for the generated direction samples. */
  readonly processingRoute?: ImageProcessingRoute | undefined
  readonly workflowId?: string | undefined
  readonly execution?: AgentDirectionExecutionSettings | (() => Promise<AgentDirectionExecutionSettings> | AgentDirectionExecutionSettings) | undefined
  readonly reviewer: AgentDirectionSampleReviewer
  readonly learningContext?: ReturnType<LearningStore['getAgentLearningContext']> | undefined
  /** AI-planned candidates; the deterministic pool is used when absent. */
  readonly candidates?: readonly DirectionCandidate[] | undefined
  /**
   * Explicit group member whose image is sampled. Required when a product group
   * has more than one source image; single-source groups keep the legacy default.
   */
  readonly sourceImageId?: string | undefined
  readonly healthcheckTimeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly now?: (() => string) | undefined
}

export interface VerifiedAgentDirectionSampleSet {
  readonly sampleSetId: string
  readonly candidates: DirectionCandidate[]
  readonly reviews: VerifiedDirectionSampleReviews
  readonly evidence: VerifiedAgentDirectionSampleEvidence
}

const reviewResultSchema = z.object({
  scores: directionScoresSchema,
  issues: z.array(z.string()),
  scorer: directionSampleScorerMetadataSchema,
}).strict()

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

async function resolveProviderOutput(path: string, providerOutputRoot: string): Promise<string> {
  const root = await realpath(providerOutputRoot)
  const candidate = resolve(path)
  const rel = relative(root, candidate)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error('Direction sample provider output is outside the allowed provider root: ' + path)
  }
  const actual = await realpath(candidate)
  const actualRelative = relative(root, actual)
  if (!actualRelative || actualRelative === '..' || actualRelative.startsWith('..' + sep) || isAbsolute(actualRelative)) {
    throw new Error('Direction sample provider output resolves outside the allowed provider root: ' + path)
  }
  if (!(await lstat(actual)).isFile()) throw new Error('Direction sample provider output must be a regular file: ' + path)
  return actual
}

/**
 * Direction samples compare *style*, so the product placement is normalized to the
 * same centered anchor for every candidate; otherwise the deterministic scorer reads
 * the deliberate lower-third/rule-of-thirds placements as bad composition and ranks
 * the candidates on geometry rather than on the direction they are meant to compare.
 * Production composition still comes from the per-role scene plan.
 */
const DIRECTION_SAMPLE_PRODUCT_SCALE = 0.66
/**
 * Direction samples compare palette and mood, so the inpaint must keep the authored
 * scene base instead of repainting it into the model's default grey. A low denoise
 * keeps each direction's own backdrop and makes the comparison reproducible.
 */
const DIRECTION_SAMPLE_DENOISE = 0.5

function sceneVariantForCandidate(candidate: DirectionCandidate): NonNullable<AssetSpec['sceneVariant']> {
  const role = candidate.directionId === 'warm-editorial'
    ? 'main-portrait'
    : candidate.directionId === 'soft-lifestyle' ? 'detail-story' : 'main-square'
  const base = getSceneVariantForRole(role) ?? getSceneVariantForRole('main-square')!
  return {
    key: candidate.directionId,
    sceneId: base.sceneId,
    sceneDirection: candidate.backgroundGuidance,
    lightingDirection: candidate.lighting,
    compositionId: 'center',
    compositionDirection: candidate.composition,
    productScale: DIRECTION_SAMPLE_PRODUCT_SCALE,
    denoise: DIRECTION_SAMPLE_DENOISE,
  }
}

async function verifyFileHash(path: string, expectedHash: string): Promise<Buffer> {
  const bytes = await readFile(path)
  if (sha256(bytes) !== expectedHash) throw new Error('Direction sample source or output hash does not match: ' + path)
  return bytes
}

/**
 * Produces three real local ComfyUI samples without mutating task state. The
 * returned evidence is branded only after source snapshots, outputs and reviews
 * have all been revalidated; callers commit it with a revision-checked store.
 */
export async function produceVerifiedAgentDirectionSampleSet(
  state: AgentTaskState,
  productId: string,
  provider: ImageProvider,
  options: ProduceAgentDirectionSamplesOptions,
): Promise<VerifiedAgentDirectionSampleSet> {
  assertTrustedAgentTaskState(state)
  // A draw where every sample missed the thresholds may be repeated from the selection
  // phase it landed in; any other phase is still refused.
  const blockedRetry = state.phase === 'direction-selection' && state.selectedDirections[productId]?.status === 'blocked'
  if (state.phase !== 'direction-sampling' && !blockedRetry) throw new Error('Direction samples can only be produced during direction sampling')
  const group = state.groups.find((item) => item.productId === productId)
  if (!group) throw new Error('Unknown product group: ' + productId)
  if (group.sourceImageIds.length === 0 || !group.sourceImageIds.includes(group.primaryImageId)) {
    throw new Error('Direction sampling product group has invalid source images')
  }
  if (group.sourceImageIds.length === 1 && group.primaryImageId !== group.sourceImageIds[0]) {
    throw new Error('Direction sampling requires exactly one source image per product group; multi-source groups are not silently reduced')
  }
  if (group.sourceImageIds.length === 1
    && options.sourceImageId !== undefined
    && options.sourceImageId !== group.sourceImageIds[0]) {
    throw new Error('Direction sampling sourceImageId does not belong to the product group source image set: ' + options.sourceImageId)
  }
  if (group.sourceImageIds.length > 1) {
    if (options.sourceImageId === undefined || options.sourceImageId.trim().length === 0) {
      throw new Error('Direction sampling requires an explicit sourceImageId source image selection for multi-source product groups')
    }
    if (!group.sourceImageIds.includes(options.sourceImageId)) {
      throw new Error('Direction sampling sourceImageId does not belong to the product group source image set: ' + options.sourceImageId)
    }
  }
  const selectedSourceImageId = group.sourceImageIds.length === 1
    ? group.sourceImageIds[0]!
    : options.sourceImageId!
  const groupSources = group.sourceImageIds.map((id) => {
    const image = state.sourceImages.find((item) => item.id === id)
    if (!image) throw new Error('Direction sampling source image is missing: ' + id)
    return image
  })
  const source = groupSources.find((image) => image.id === selectedSourceImageId)
  if (!source) throw new Error('Direction sampling source image is missing: ' + selectedSourceImageId)
  const analysis = state.productAnalyses.find((item) => item.productId === productId)
  const profile = state.categoryProfile
  if (!analysis || !profile) throw new Error('Direction sampling requires bound product analysis and category profile')
  const baseCandidates = [...(state.directionCandidates[productId] ?? options.candidates ?? buildDirectionCandidates(analysis, profile).candidates)]
  const preferredStyleDirectionId = options.learningContext?.preferredStyleDirectionId
  const learningSourceEventIds = options.learningContext?.sourceEventIds ?? []
  const candidates = state.directionCandidates[productId]
    ? baseCandidates
    : baseCandidates
      .map((candidate) => candidate.directionId === preferredStyleDirectionId && learningSourceEventIds.length > 0
        ? { ...candidate, learningPreferred: true, learningSourceEventIds }
        : candidate)
      .sort((left, right) => Number(right.directionId === preferredStyleDirectionId) - Number(left.directionId === preferredStyleDirectionId))
  if (candidates.length !== 3) throw new Error('Direction sampling requires exactly three candidates')
  if (provider.id !== 'comfyui' || provider.capabilities.localOnly !== true || provider.capabilities.maxBatch !== 1) {
    throw new Error('Direction samples require the local ComfyUI provider with single-image batches')
  }
  const execution = typeof options.execution === 'function' ? await options.execution() : options.execution
  if (options.processingRoute !== undefined && execution?.processingRoute !== undefined && options.processingRoute !== execution.processingRoute) {
    throw new Error('Direction sample execution route conflicts with the explicit processingRoute contract')
  }
  if (options.workflowId !== undefined && execution?.workflowId !== undefined && options.workflowId !== execution.workflowId) {
    throw new Error('Direction sample execution workflowId conflicts with the explicit workflowId contract')
  }
  const explicitProcessingRoute = options.processingRoute ?? execution?.processingRoute
  const explicitWorkflowId = options.workflowId ?? execution?.workflowId
  const workflowPath = execution?.workflowPath ?? (typeof options.workflowPath === 'function' ? await options.workflowPath() : options.workflowPath)
  const workflow = execution?.workflow ?? await loadComfyWorkflow(workflowPath)
  let processingRoute: NonNullable<AssetSpec['processingRoute']>
  let usesSceneWorkflow = false
  if (explicitProcessingRoute !== undefined || explicitWorkflowId !== undefined) {
    if (explicitProcessingRoute === undefined || explicitWorkflowId === undefined) {
      throw new Error('Direction sample explicit route contract requires both processingRoute and workflowId')
    }
    if (workflow.meta.id !== explicitWorkflowId) {
      throw new Error('Direction sample workflow contract does not match the loaded workflow: ' + explicitWorkflowId + ' vs ' + workflow.meta.id)
    }
    const contractAsset = {
      role: 'direction-sample',
      workflowId: explicitWorkflowId,
      processingRoute: explicitProcessingRoute,
    } as const
    assertAssetProcessingRoute(contractAsset, explicitWorkflowId)
    assertProcessingRouteWorkflow(contractAsset, {
      id: workflow.meta.id,
      family: workflow.meta.family,
      nodeClasses: Object.values(workflow.prompt).map((node) => node.class_type),
    })
    if (explicitProcessingRoute === 'direct-reference-image') {
      if (workflow.meta.family !== 'qwen-image-2.1') throw new Error('direction-sample direct-reference-image requires the validated Qwen image workflow')
      usesSceneWorkflow = false
    } else if (explicitProcessingRoute === 'mask-composite') {
      usesSceneWorkflow = true
    }
    processingRoute = explicitProcessingRoute
  } else {
    usesSceneWorkflow = workflow.meta.id === 'product-scene-variants-v1' || workflow.meta.id === 'product-scene-variants-v2'
    processingRoute = usesSceneWorkflow
      ? 'mask-composite'
      : workflow.meta.family === 'qwen-image-2.1' ? 'direct-reference-image' : 'source-preserving-img2img'
  }
  if (usesSceneWorkflow && workflow.meta.family === 'qwen-image-2.1') {
    throw new Error('Qwen direct workflow cannot be combined with a scene/mask direction sample')
  }
  const workflowHash = sha256(stableJson(workflow))
  const healthcheckTimeoutMs = options.healthcheckTimeoutMs ?? 10_000
  if (!Number.isSafeInteger(healthcheckTimeoutMs) || healthcheckTimeoutMs <= 0) {
    throw new Error('Direction sample provider healthcheck timeout must be a positive safe integer')
  }
  const healthcheckController = new AbortController()
  const abortHealthcheck = () => healthcheckController.abort(options.signal?.reason)
  if (options.signal?.aborted) abortHealthcheck()
  else options.signal?.addEventListener('abort', abortHealthcheck, { once: true })
  let healthcheckTimer: ReturnType<typeof setTimeout> | undefined
  let health
  try {
    health = await Promise.race([
      Promise.resolve().then(() => provider.healthcheck({
        workflow,
        workflowPath,
        comfyBaseUrl: execution?.comfyBaseUrl,
        signal: healthcheckController.signal,
      } satisfies ProviderContext)),
      new Promise<never>((_, reject) => {
        healthcheckTimer = setTimeout(() => {
          const timeoutError = new Error('Direction sample provider healthcheck timed out after ' + healthcheckTimeoutMs + ' ms')
          reject(timeoutError)
          healthcheckController.abort(timeoutError)
        }, healthcheckTimeoutMs)
      }),
    ])
  } catch (error) {
    throw new Error('Direction sample provider healthcheck failed: ' + (error instanceof Error ? error.message : String(error)), { cause: error })
  } finally {
    if (healthcheckTimer) clearTimeout(healthcheckTimer)
    options.signal?.removeEventListener('abort', abortHealthcheck)
  }
  if (!health.ok) throw new Error('Direction sample provider healthcheck failed: ' + (health.detail ?? provider.id))
  const outputDirectory = resolve(options.outputDirectory)
  await mkdir(outputDirectory, { recursive: true })
  const providerOutputRoot = resolve(options.providerOutputRoot)
  await mkdir(providerOutputRoot, { recursive: true })
  const sampleSetId = 'direction_samples_' + sha256(stableJson({
    taskId: state.taskId,
    productId,
    sourceImageId: selectedSourceImageId,
    candidatesHash: sampleCandidatesHash(candidates),
    nonce: randomUUID(),
  })).slice(0, 24)
  const snapshotDirectory = await mkdtemp(join(tmpdir(), 'dsh-direction-source-'))
  const reviews: DirectionSampleReview[] = []
  const executions: Array<{ candidateId: string; executionId: string; requestHash: string; outputHash: string }> = []
  const providerOutputPaths = new Set<string>()
  const createdOutputPaths = new Set<string>()
  let completed = false
  let primaryError: unknown
  let failed = false
  let endpointOrigin: string | undefined
  const createdAt = options.now?.() ?? new Date().toISOString()

  try {
    for (const groupSource of groupSources) await verifyFileHash(groupSource.path, groupSource.hash)
    const sourceBytes = await verifyFileHash(source.path, source.hash)
    const sourceMetadata = await inspectImageBytes({ dataBase64: sourceBytes.toString('base64') })
    if (sourceMetadata.width !== source.width || sourceMetadata.height !== source.height) {
      throw new Error('Direction sampling source image dimensions do not match the verified task')
    }
    const snapshotPath = join(snapshotDirectory, 'source.png')
    await writeFile(snapshotPath, sourceBytes, { flag: 'wx' })
    const snapshotBytes = await readFile(snapshotPath)
    if (sha256(snapshotBytes) !== source.hash) throw new Error('Direction sampling source snapshot hash does not match')

    for (const [index, candidate] of candidates.entries()) {
      const assetSpec: AssetSpec = {
        id: sampleSetId + '-' + (index + 1),
        kind: 'main',
        role: 'direction-sample',
        salesTask: 'Compare three real visual directions without changing the product',
        width: 1024,
        height: 1024,
        sourceImageId: source.id,
        requiredFacts: analysis.facts.filter(isConfirmedFact).map((fact) => fact.key),
        directionId: candidate.directionId,
        styleDirectionId: candidate.styleId ?? candidate.directionId,
        workflowId: workflow.meta.id,
        processingRoute,
        ...(usesSceneWorkflow ? { sceneVariant: sceneVariantForCandidate(candidate) } : {}),
        priority: index + 1,
      }
      assertAssetProcessingRoute(assetSpec, workflow.meta.id)
      const budget = { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 }
      const prompt = buildStructuredPrompt(assetSpec, analysis, profile, {
        directionId: candidate.directionId,
        palette: candidate.palette,
        composition: candidate.composition,
        lighting: candidate.lighting,
        backgroundGuidance: candidate.backgroundGuidance,
        positiveHint: candidate.positiveHint,
        negativeHint: candidate.negativeHint,
      })
      const validation = validatePromptFacts({
        productFacts: analysis,
        categoryProfile: profile,
        assetSpec,
        provider: { id: provider.id, capabilities: provider.capabilities },
        budget,
      }, prompt)
      if (!validation.valid) {
        throw new Error('Direction sample prompt validation failed for ' + candidate.id + ': ' + validation.issues.map((issue) => issue.code + ': ' + issue.message).join('; '))
      }
      const seed = Number.parseInt(sha256(sampleSetId + ':' + candidate.id).slice(0, 8), 16)
      const request: GenerationRequest = {
        idempotencyKey: sampleSetId + ':' + candidate.id,
        assetSpec,
        sourceImages: [snapshotPath],
        prompt,
        providerId: 'comfyui',
        workflowId: workflow.meta.id,
        seed,
        budget,
        privacy: { allowUpload: false },
      }
      await verifyFileHash(source.path, source.hash)
      await verifyFileHash(snapshotPath, source.hash)
      const result = await provider.generate(request, {
        signal: options.signal,
        now: () => new Date(createdAt),
        workflow,
        workflowPath,
        comfyBaseUrl: execution?.comfyBaseUrl,
      })
      await verifyFileHash(snapshotPath, source.hash)
      await verifyFileHash(source.path, source.hash)
      if (result.providerId !== 'comfyui' || result.workflowId !== workflow.meta.id || result.outputPaths.length !== 1) {
        throw new Error('Direction sample provider returned an unexpected execution result')
      }
      if (result.usage.cloudCalls !== 0 || result.usage.successes !== 1 || result.usage.attempts < 1) {
        throw new Error('Direction sample provider must report one successful local execution and zero cloud calls')
      }
      const executionId = result.provenance.executionId
      const requestHash = result.provenance.requestHash
      const expectedRequestHash = sha256(stableJson(request))
      if (!executionId || !requestHash || !/^[a-f0-9]{64}$/.test(requestHash) || requestHash !== expectedRequestHash
        || result.provenance.inputHashes.length !== 1 || result.provenance.inputHashes[0] !== source.hash
        || result.provenance.workflowHash !== workflowHash || !result.provenance.endpointOrigin) {
        throw new Error('Direction sample provider provenance is incomplete or does not match the configured workflow')
      }
      if (endpointOrigin && endpointOrigin !== result.provenance.endpointOrigin) throw new Error('Direction samples must use one consistent ComfyUI endpoint origin')
      endpointOrigin = result.provenance.endpointOrigin
      const providerOutputPath = await resolveProviderOutput(result.outputPaths[0]!, providerOutputRoot)
      providerOutputPaths.add(providerOutputPath)
      const generatedBytes = await readFile(providerOutputPath)
      const generatedMetadata = await inspectImageBytes({ dataBase64: generatedBytes.toString('base64') })
      if (!generatedMetadata.width || !generatedMetadata.height) throw new Error('Direction sample output has no readable dimensions')
      const outputPath = join(outputDirectory, sampleSetId + '-' + (index + 1) + '.png')
      await writeFile(outputPath, generatedBytes, { flag: 'wx' })
      createdOutputPaths.add(outputPath)
      const savedBytes = await verifyFileHash(outputPath, sha256(generatedBytes))
      const savedMetadata = await inspectImageBytes({ dataBase64: savedBytes.toString('base64') })
      if (savedMetadata.width !== generatedMetadata.width || savedMetadata.height !== generatedMetadata.height) {
        throw new Error('Direction sample output dimensions changed while saving')
      }
      const imageHash = sha256(savedBytes)
      const reviewResult = reviewResultSchema.parse(await options.reviewer(deepFreeze({
        candidate,
        sourceImage: source,
        prompt,
        imagePath: outputPath,
        imageHash,
        width: savedMetadata.width,
        height: savedMetadata.height,
      })))
      await verifyFileHash(outputPath, imageHash)
      reviews.push({
        candidateId: candidate.id,
        sampleSetId,
        imagePath: outputPath,
        imageHash,
        width: savedMetadata.width,
        height: savedMetadata.height,
        scores: reviewResult.scores,
        issues: reviewResult.issues,
        scorer: reviewResult.scorer,
      })
      executions.push({ candidateId: candidate.id, executionId, requestHash, outputHash: imageHash })
    }

    for (const groupSource of groupSources) await verifyFileHash(groupSource.path, groupSource.hash)
    const verifiedReviews = await verifyDirectionSampleReviews(reviews, { expectedSampleSetId: sampleSetId, sourceImage: source, candidates })
    const evidence = await verifyAgentDirectionSampleEvidence({
      schemaVersion: 1,
      taskId: state.taskId,
      productId,
      sampleSetId,
      sourceImageIds: [...group.sourceImageIds],
      sourceImageId: source.id,
      sourceImageHashes: Object.fromEntries(groupSources.map((groupSource) => [groupSource.id, groupSource.hash])),
      analysisHash: sha256(stableJson(analysis)),
      categoryProfileHash: sha256(stableJson(profile)),
      candidatesHash: sampleCandidatesHash(candidates),
      providerId: 'comfyui',
      workflowId: workflow.meta.id,
      workflowHash,
      endpointOrigin: endpointOrigin!,
      localOnly: true,
      cloudCalls: 0,
      executions,
      createdAt,
    }, {
      taskId: state.taskId,
      productId,
      sourceImages: groupSources.map((groupSource) => ({ id: groupSource.id, hash: groupSource.hash })),
      analysis,
      categoryProfile: profile,
      candidates,
      reviews: verifiedReviews,
    })
    completed = true
    return deepFreeze({ sampleSetId, candidates: structuredClone(candidates), reviews: verifiedReviews, evidence })
  } catch (error) {
    failed = true
    primaryError = error
    throw error
  } finally {
    const cleanupPaths = [...providerOutputPaths, ...(completed ? [] : createdOutputPaths), snapshotDirectory]
    const results = await Promise.allSettled(cleanupPaths.map((cleanupPath) => rm(cleanupPath, { recursive: true, force: true })))
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    if (failures.length > 0) {
      throw new AggregateError([...(failed ? [primaryError] : []), ...failures.map((failure) => failure.reason)], 'Direction sample cleanup failed')
    }
  }
}
