import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { getCategoryProfile } from '../category/profile.ts'
import { sha256 } from '../core/hash.ts'
import { assertAssetProcessingRoute } from '../core/processingRoute.ts'
import { publishInputFileSchema } from '../core/schemas.ts'
import type { AssetSpec, AttributeCandidate, CategoryProfile, GenerationRequest, GenerationResult, ImageProcessingRoute, ImageProvider, LearningSummary, ProductFacts, PublishInputFile, PublishPreflightReport, ReviewReport, SkuClassification, StructuredPrompt, StylePlanningContext } from '../core/types.ts'
import { openLearningStore, type RecordGenerationAttemptInput } from '../learning/store.ts'
import { getStylePlanningContext, recordDirectionChoice, recordPipelineLearning, recordStyleFeedback } from '../learning/service.ts'
import { attributPromptFailure, buildPrompt, revisePrompt, suggestRegeneration, type PromptAIAdapter, type PromptAuditRecord, type PromptBuildInput } from '../prompt/index.ts'
import { SharpProvider } from '../providers/sharpProvider.ts'
import { ComfyProvider } from '../providers/comfyProvider.ts'
import { RoutedProvider } from '../providers/router.ts'
import { isQwenImageDirectWorkflow } from '../providers/modelProfiles.ts'
import { ProviderGenerationError } from '../providers/generationError.ts'
import { generateBatch } from '../providers/batch.ts'
import { analyzeProductImage, toProductFacts } from '../product/imageAnalysis.ts'
import { reviewAsset } from '../review/rules.ts'
import { buildAttributeCandidates, confirmAttributes } from '../publish/attributes.ts'
import { buildPublishPreflight } from '../publish/preflight.ts'
import { persistPublishPreflight } from '../publish/preflightStore.ts'
import { buildSkuClassifications } from '../publish/skuClassification.ts'
import { planAssets } from '../strategy/assetPlanner.ts'
import { buildSalesStrategy, selectSellingPointCandidate, selectTitleCandidate, type SalesStrategy, type SellingPointCandidate, type TitleCandidate } from '../strategy/salesStrategy.ts'
import { buildDirectionCandidates, selectDirectionCandidate, type DirectionCandidate, type DirectionCandidates } from '../strategy/directionCandidates.ts'

export type ProviderMode = 'sharp' | 'comfyui' | 'seedream' | 'auto'
export type PipelineInteractionMode = 'explore' | 'production' | 'refine'
export type PipelineState = 'awaiting-direction-selection' | 'direction-selected' | 'completed'

/**
 * Resolves the workflow id for a planned asset. A Qwen workflow pinned on the
 * asset must never silently degrade to the SDXL default, and conflicting
 * scene/workflow selections fail before any provider call.
 */
export function planAssetWorkflowId(
  asset: Pick<AssetSpec, 'role' | 'workflowId' | 'sceneVariant' | 'processingRoute'>,
  options: { providerMode: ProviderMode; injectedProvider: boolean },
): string | undefined {
  const explicitWorkflowId = asset.workflowId
  if (asset.processingRoute) assertAssetProcessingRoute(asset, explicitWorkflowId)
  if (asset.processingRoute === 'white-background-composite') return undefined
  if (asset.processingRoute === 'source-preserving-layout') {
    if (options.providerMode !== 'sharp') throw new Error('source-preserving-layout requires providerMode sharp')
    return undefined
  }
  if (asset.processingRoute) {
    if (options.providerMode === 'sharp' || options.providerMode === 'seedream') {
      throw new Error('Explicit image-processing route ' + asset.processingRoute + ' requires its pinned ComfyUI workflow')
    }
    return explicitWorkflowId
  }
  if (options.injectedProvider) return explicitWorkflowId
  if (options.providerMode === 'sharp') {
    if (isQwenImageDirectWorkflow(explicitWorkflowId)) {
      throw new Error('Qwen direct workflow requires a ComfyUI provider; Sharp cannot execute it')
    }
    return undefined
  }
  if (isQwenImageDirectWorkflow(explicitWorkflowId)) {
    if (asset.sceneVariant) throw new Error('Qwen direct workflow cannot be combined with a scene/inpaint variant')
    return explicitWorkflowId
  }
  if (asset.sceneVariant) {
    if (explicitWorkflowId && !explicitWorkflowId.startsWith('product-scene-variants-')) {
      throw new Error('Scene variant conflicts with the asset workflow: ' + explicitWorkflowId)
    }
    return explicitWorkflowId ?? 'product-scene-variants-v2'
  }
  return explicitWorkflowId ?? 'product-fidelity-v1'
}

export interface PipelineModeContract {
  mode: PipelineInteractionMode
  requiresDirectionChoice: boolean
  generatesAssets: boolean
  requiredInputs: string[]
  outputs: string[]
}

/** Minimal stateless interaction contract; callers opt into a mode explicitly. */
export function getPipelineModeContract(mode: PipelineInteractionMode): PipelineModeContract {
  switch (mode) {
    case 'explore':
      return {
        mode,
        requiresDirectionChoice: false,
        generatesAssets: false,
        requiredInputs: ['imagePath', 'outputDir'],
        outputs: ['productFacts', 'salesStrategy', 'directionCandidates'],
      }
    case 'production':
      return {
        mode,
        requiresDirectionChoice: true,
        generatesAssets: true,
        requiredInputs: ['imagePath', 'outputDir', 'directionChoice.selected=true'],
        outputs: ['productFacts', 'salesStrategy', 'directionCandidates', 'assets', 'generations', 'reviews', 'publishPreflight'],
      }
    case 'refine':
      return {
        mode,
        requiresDirectionChoice: true,
        generatesAssets: true,
        requiredInputs: ['imagePath', 'outputDir', 'directionChoice.selected=true', 'refineAssetId'],
        outputs: ['productFacts', 'salesStrategy', 'directionCandidates', 'singleAsset', 'generation', 'review'],
      }
    default:
      throw new Error('mode must be explore, production, or refine')
  }
}

type CountedProvider = ImageProvider & {
  getCallCount(): number
  getPromptSubmitCount?(): number
}

function countProvider(delegate: ImageProvider): CountedProvider {
  let calls = 0
  const delegateWithPromptCount = delegate as ImageProvider & { getPromptSubmitCount?: () => number }
  return {
    id: delegate.id,
    capabilities: delegate.capabilities,
    healthcheck: () => delegate.healthcheck(),
    async generate(request, context) {
      calls += 1
      return delegate.generate(request, context)
    },
    getCallCount: () => calls,
    ...(typeof delegateWithPromptCount.getPromptSubmitCount === 'function'
      ? { getPromptSubmitCount: () => delegateWithPromptCount.getPromptSubmitCount!() }
      : {}),
  }
}

export interface SharpPipelineInput {
  imagePath: string
  outputDir: string
  productId?: string
  categoryId?: string
  headline?: string
  subline?: string
  mainCount?: number
  detailCount?: number
  includeWhiteBackground?: boolean
  providerMode?: ProviderMode | undefined
  processingRoute?: Exclude<ImageProcessingRoute, 'white-background-composite'> | undefined
  /** Defaults to production; production and refine require an explicit selected direction. */
  mode?: PipelineInteractionMode
  /** Required in refine mode; selects exactly one deterministic asset ID to regenerate. */
  refineAssetId?: string
  comfyuiUrl?: string | undefined
  comfyuiWorkflowPath?: string | undefined
  sceneWorkflowPath?: string | undefined
  qwenWorkflowPath?: string | undefined
  sceneVariants?: boolean | undefined
  providerRequestTimeoutMs?: number | undefined
  providerPollIntervalMs?: number | undefined
  providerPollTimeoutMs?: number | undefined
  fallbackToSharp?: boolean | undefined
  /** Explicit programmatic provider injection; no provider is inferred or fetched. */
  provider?: ImageProvider
  allowCloud?: boolean
  maxCloudCalls?: number
  allowUpload?: boolean
  publishInput?: PublishInputFile
  dataDir?: string
  databasePath?: string
  learningEnabled?: boolean
  directionChoice?: {
    candidateId: string
    selected: boolean
    feedback?: string | undefined
  }
  titleCandidateId?: string
  sellingPointCandidateId?: string
  /** @deprecated Compatibility flag; production/refine always require a selected direction. */
  requireDirectionChoice?: boolean
  promptAdapter?: PromptAIAdapter
  promptModel?: string
  promptSeed?: number
  maxPromptRevisions?: number
  /** Opt-in first-pass batching; prompt revisions retain the serial path. */
  batchGeneration?: { concurrency?: number; stopOnError?: boolean }
  styleFeedback?: {
    assetId: string
    styleId: string
    outcome: 'accepted' | 'rejected' | 'needs-work'
    score?: number | undefined
    note?: string | undefined
  }
}

export interface SharpPipelineResult {
  mode: PipelineInteractionMode
  state: PipelineState
  awaitingUserSelection: boolean
  nextActions: string[]
  refineAssetId?: string | undefined
  productFacts: ProductFacts
  categoryProfile: CategoryProfile
  assets: AssetSpec[]
  prompts: StructuredPrompt[]
  promptAudits: PromptAuditRecord[]
  generations: GenerationResult[]
  generationAttempts: GenerationResult[]
  reviews: ReviewReport[]
  attributeCandidates: AttributeCandidate[]
  skuClassifications: SkuClassification[]
  publishPreflight: PublishPreflightReport
  stylePlanningContext: StylePlanningContext
  salesStrategy: SalesStrategy
  directionCandidates: DirectionCandidates
  selectedDirection?: DirectionCandidate | undefined
  selectedTitle?: TitleCandidate | undefined
  selectedSellingPoint?: SellingPointCandidate | undefined
  directionSelectionStatus: 'selected' | 'rejected' | 'not-selected'
  learning: LearningSummary
  outputDir: string
  createdAt: string
  providerMode: ProviderMode
  usage: {
    attempts: number
    successes: number
    cloudCalls: number
    providerCalls: number
    /** Actual POST /prompt attempts reported by a local ComfyUI provider. */
    promptSubmitAttempts?: number | undefined
  }
}

function emptyLearningSummary(): LearningSummary {
  return {
    databasePath: '',
    promptRuns: 0,
    generationRuns: 0,
    preferences: 0,
    appearanceEntries: 0,
    directionChoices: 0,
    styleFeedback: 0,
    events: 0,
  }
}

export async function runSharpPipeline(input: SharpPipelineInput): Promise<SharpPipelineResult> {
  const imagePath = resolve(input.imagePath)
  const outputDir = resolve(input.outputDir)
  const providerMode = input.providerMode ?? 'sharp'
  const mode = input.mode ?? 'production'
  const modeContract = getPipelineModeContract(mode)
  const refineAssetId = input.refineAssetId?.trim()
  const sceneVariants = input.sceneVariants ?? false
  if (mode !== 'explore' && sceneVariants && providerMode === 'sharp') {
    throw new Error('sceneVariants requires providerMode comfyui or auto; Sharp cannot produce scene variants')
  }
  const publishInput = publishInputFileSchema.parse(input.publishInput ?? {})
  const analysis = await analyzeProductImage({
    imagePath,
    ...(input.productId ? { productId: input.productId } : {}),
    ...(publishInput.userFacts ? { userFacts: publishInput.userFacts } : {}),
  })
  const productFacts: ProductFacts = {
    ...toProductFacts(analysis, input.productId),
    skuMetadata: publishInput.skuMetadata ?? [],
  }
  const categoryProfile = getCategoryProfile(input.categoryId)
  const salesStrategy = buildSalesStrategy(productFacts, categoryProfile)
  const directionCandidates = buildDirectionCandidates(productFacts, categoryProfile)
  const selectedDirection = input.directionChoice
    ? selectDirectionCandidate(directionCandidates, input.directionChoice.candidateId)
    : undefined
  const directionSelectionStatus: SharpPipelineResult['directionSelectionStatus'] = input.directionChoice
    ? input.directionChoice.selected ? 'selected' : 'rejected'
    : 'not-selected'
  if ((modeContract.requiresDirectionChoice || input.requireDirectionChoice === true) && directionSelectionStatus !== 'selected') {
    throw new Error('A confirmed direction choice is required before generation')
  }
  if (mode === 'refine' && !refineAssetId) {
    throw new Error('refine mode requires refineAssetId')
  }
  if (mode !== 'refine' && refineAssetId) {
    throw new Error('refineAssetId is only valid in refine mode')
  }
  if (mode === 'refine' && input.batchGeneration) {
    throw new Error('refine mode targets one asset and cannot use batchGeneration')
  }
  const selectedTitle = input.titleCandidateId
    ? selectTitleCandidate(salesStrategy, input.titleCandidateId)
    : undefined
  const selectedSellingPoint = input.sellingPointCandidateId
    ? selectSellingPointCandidate(salesStrategy, input.sellingPointCandidateId)
    : undefined
  const headline = selectedTitle?.text ?? input.headline
  const subline = selectedSellingPoint?.body ?? input.subline
  const createdAt = new Date().toISOString()
  const state: PipelineState = mode === 'explore'
    ? selectedDirection ? 'direction-selected' : 'awaiting-direction-selection'
    : 'completed'
  const awaitingUserSelection = state === 'awaiting-direction-selection'
  const nextActions = mode === 'explore'
    ? selectedDirection ? ['rerun-with-mode-production'] : ['select-direction', 'rerun-with-mode-production']
    : mode === 'refine' ? ['review-refined-asset'] : ['review-assets']

  if (mode === 'explore') {
    const publishPreflight = buildPublishPreflight({
      categoryProfile,
      attributeCandidates: [],
      skuMetadata: [],
      skuClassifications: [],
      assets: [],
      reviews: [],
      ...(selectedTitle?.text ?? publishInput.title ? { title: selectedTitle?.text ?? publishInput.title } : {}),
      ...(publishInput.logistics ? { logistics: publishInput.logistics } : {}),
    })
    const manifest = {
      schemaVersion: 5,
      mode,
      state,
      awaitingUserSelection,
      nextActions,
      providerMode,
      productFacts,
      categoryProfile,
      assets: [],
      prompts: [],
      promptAudits: [],
      generations: [],
      generationAttempts: [],
      reviews: [],
      attributeCandidates: [],
      skuClassifications: [],
      publishPreflight,
      stylePlanningContext: { reasons: [] },
      salesStrategy,
      directionCandidates,
      ...(selectedDirection ? { selectedDirection } : {}),
      ...(selectedTitle ? { selectedTitle } : {}),
      ...(selectedSellingPoint ? { selectedSellingPoint } : {}),
      directionSelectionStatus,
      learning: emptyLearningSummary(),
      usage: { attempts: 0, successes: 0, cloudCalls: 0, providerCalls: 0 },
      sourceImagePath: imagePath,
      outputDir,
      createdAt,
    }
    await mkdir(outputDir, { recursive: true })
    await Promise.all([
      writeFile(resolve(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8'),
      writeFile(resolve(outputDir, 'sales-strategy.json'), JSON.stringify(salesStrategy, null, 2), 'utf8'),
      writeFile(resolve(outputDir, 'direction-candidates.json'), JSON.stringify(directionCandidates, null, 2), 'utf8'),
    ])
    return {
      mode,
      state,
      awaitingUserSelection,
      nextActions,
      productFacts,
      categoryProfile,
      assets: [],
      prompts: [],
      promptAudits: [],
      generations: [],
      generationAttempts: [],
      reviews: [],
      attributeCandidates: [],
      skuClassifications: [],
      publishPreflight,
      stylePlanningContext: { reasons: [] },
      salesStrategy,
      directionCandidates,
      ...(selectedDirection ? { selectedDirection } : {}),
      ...(selectedTitle ? { selectedTitle } : {}),
      ...(selectedSellingPoint ? { selectedSellingPoint } : {}),
      directionSelectionStatus,
      learning: emptyLearningSummary(),
      outputDir,
      createdAt,
      providerMode,
      usage: { attempts: 0, successes: 0, cloudCalls: 0, providerCalls: 0 },
    }
  }

  const pendingAttributeCandidates = buildAttributeCandidates({ categoryProfile, productFacts })
  const attributeCandidates = confirmAttributes(pendingAttributeCandidates, publishInput.attributeDecisions ?? [])
  const skuClassifications = buildSkuClassifications({
    categoryProfile,
    skuMetadata: productFacts.skuMetadata,
    decisions: publishInput.skuClassificationDecisions,
  })
  const learningEnabled = input.learningEnabled ?? true
  const store = learningEnabled
    ? openLearningStore({
        ...(input.dataDir ? { dataDir: input.dataDir } : {}),
        ...(input.databasePath ? { databasePath: input.databasePath } : {}),
      })
    : undefined

  try {
    const stylePlanningContext = store
      ? getStylePlanningContext(store, categoryProfile.categoryId)
      : { reasons: [] }
    const promptedDirection = selectedDirection ?? directionCandidates.candidates.find((candidate) => candidate.directionId === stylePlanningContext.preferredStyleDirectionId)
    const plannedAssets = planAssets(productFacts, categoryProfile, {
      ...(input.mainCount !== undefined ? { mainCount: input.mainCount } : {}),
      ...(input.detailCount !== undefined ? { detailCount: input.detailCount } : {}),
      ...(input.includeWhiteBackground !== undefined ? { includeWhiteBackground: input.includeWhiteBackground } : {}),
      ...(sceneVariants ? { sceneVariants: true } : {}),
      processingRoute: input.processingRoute ?? (sceneVariants
        ? 'mask-composite'
        : providerMode === 'sharp' ? 'source-preserving-layout'
          : providerMode === 'seedream' ? null : 'source-preserving-img2img'),
      ...(headline ? { headline } : {}),
      ...(subline ? { subline } : {}),
      ...(selectedDirection?.directionId
        ? { preferredStyleDirectionId: selectedDirection.directionId }
        : stylePlanningContext.preferredStyleDirectionId
          ? { preferredStyleDirectionId: stylePlanningContext.preferredStyleDirectionId }
          : {}),
    })
    const assets = mode === 'refine'
      ? plannedAssets.filter((asset) => asset.id === refineAssetId)
      : plannedAssets
    if (mode === 'refine' && assets.length !== 1) {
      throw new Error('refineAssetId does not match a planned asset: ' + refineAssetId)
    }
    await mkdir(outputDir, { recursive: true })
    const sharpProvider = new SharpProvider({ outputDir })
    const fallbackEnabled = providerMode === 'seedream' || sceneVariants ? false : input.fallbackToSharp ?? true
    let provider: CountedProvider
    if (input.provider) {
      if (providerMode === 'seedream') {
        const cloudProvider = input.provider
        provider = countProvider({
          id: cloudProvider.id,
          capabilities: cloudProvider.capabilities,
          healthcheck: () => cloudProvider.healthcheck(),
          async generate(request, context) {
            if (request.providerId === 'sharp') return sharpProvider.generate(request, context)
            return cloudProvider.generate(request, context)
          },
        })
      } else {
        provider = countProvider(input.provider)
      }
    } else if (providerMode === 'sharp') {
      provider = sharpProvider
    } else if (providerMode === 'seedream') {
      throw new Error('providerMode seedream requires an explicitly configured provider')
    } else {
      provider = new RoutedProvider({
        primary: new ComfyProvider({
          outputDir,
          ...(input.comfyuiUrl ? { baseUrl: input.comfyuiUrl } : {}),
          ...(input.comfyuiWorkflowPath ? { workflowPath: input.comfyuiWorkflowPath } : {}),
          ...(input.sceneWorkflowPath ? { sceneWorkflowPath: input.sceneWorkflowPath } : {}),
          ...(input.qwenWorkflowPath ? { qwenWorkflowPath: input.qwenWorkflowPath } : {}),
          ...(input.providerRequestTimeoutMs !== undefined ? { requestTimeoutMs: input.providerRequestTimeoutMs } : {}),
          ...(input.providerPollIntervalMs !== undefined ? { pollIntervalMs: input.providerPollIntervalMs } : {}),
          ...(input.providerPollTimeoutMs !== undefined ? { pollTimeoutMs: input.providerPollTimeoutMs } : {}),
        }),
        fallback: sharpProvider,
        fallbackEnabled,
      })
    }
    const prompts: StructuredPrompt[] = []
    const promptAudits: PromptAuditRecord[] = []
    const generations: GenerationResult[] = []
    const generationAttempts: GenerationResult[] = []
    const generationAttemptRecords: RecordGenerationAttemptInput[] = []
    const reviews: Array<ReviewReport & { assetId: string }> = []
    const sourceHash = analysis.sourceImage.hash
    const maxPromptRevisions = Math.max(0, Math.min(2, input.maxPromptRevisions ?? (input.promptAdapter ? 1 : 0)))
    const idempotencyPrefix = providerMode === 'sharp' ? 'sharp_' : providerMode === 'seedream' ? 'seedream_' : 'routed_'

    const prepareAsset = async (asset: AssetSpec) => {
      if (input.provider?.id === 'sharp' && isQwenImageDirectWorkflow(asset.workflowId)) {
        throw new Error('Qwen direct workflow requires a ComfyUI provider; Sharp cannot execute it')
      }
      const localWhiteBackground = providerMode === 'seedream' && asset.role === 'white-background'
      const assetProvider = localWhiteBackground ? sharpProvider : provider
      if (providerMode !== 'sharp' && asset.processingRoute && assetProvider.capabilities.localOnly !== true) {
        throw new Error('Cloud provider cannot execute explicit local image-processing route: ' + asset.processingRoute)
      }
      const workflowId = planAssetWorkflowId(asset, {
        providerMode,
        injectedProvider: Boolean(input.provider),
      })
      const budget: GenerationRequest['budget'] = {
        allowCloud: localWhiteBackground ? false : input.allowCloud ?? false,
        maxCloudCalls: localWhiteBackground ? 0 : input.maxCloudCalls ?? 0,
        maxTotalCalls: localWhiteBackground ? 1 : Math.max(providerMode !== 'sharp' && fallbackEnabled ? 2 : 1, input.maxCloudCalls ?? 0) + Math.max(0, Math.min(2, input.maxPromptRevisions ?? (input.promptAdapter ? 1 : 0))),
      }
      const promptInput: PromptBuildInput = {
        productFacts, categoryProfile, assetSpec: asset,
        ...(promptedDirection ? {
          styleDirection: {
            id: promptedDirection.id,
            direction: promptedDirection.name,
            positiveHint: promptedDirection.positiveHint ?? promptedDirection.backgroundGuidance,
          },
        } : {}),
        ...(headline || subline ? { userCopy: { ...(headline ? { headline } : {}), ...(subline ? { subline } : {}) } } : {}),
        ...(stylePlanningContext.reasons.length ? {
          experience: { summary: stylePlanningContext.reasons.join('；'), rules: stylePlanningContext.reasons },
        } : {}),
        provider: { id: assetProvider.id, capabilities: assetProvider.capabilities },
        budget,
        ...(workflowId ? { workflowVersion: workflowId } : {}),
      }
      const promptOptions = {
        ...(input.promptAdapter ? { adapter: input.promptAdapter } : {}),
        ...(input.promptModel ? { model: input.promptModel } : {}),
        ...(input.promptSeed !== undefined ? { seed: input.promptSeed } : {}),
      }
      let built = await buildPrompt(promptInput, promptOptions)
      let prompt = built.prompt
      promptAudits.push(built.audit)
      if (store) {
        store.recordPromptRun({
          id: built.audit.id, inputHash: built.audit.inputHash, prompt: built.audit.prompt,
          ...(built.audit.model !== undefined ? { model: built.audit.model } : {}),
          version: built.audit.version, createdAt: built.audit.createdAt, updatedAt: built.audit.updatedAt, audit: built.audit,
        })
      }
      if (!built.validation.valid) {
        throw new Error('Prompt validation failed for asset ' + asset.id + ': ' + built.validation.issues.map((issue) => issue.code + ': ' + issue.message).join('; '))
      }
      const request: GenerationRequest = {
        idempotencyKey: idempotencyPrefix + sha256(JSON.stringify({ assetId: asset.id, prompt, sourceHash })).slice(0, 32),
        assetSpec: asset,
        sourceImages: [imagePath],
        prompt,
        providerId: assetProvider.id,
        ...(workflowId ? { workflowId } : {}),
        budget,
        privacy: { allowUpload: localWhiteBackground ? false : input.allowUpload ?? false },
      }
      return { asset, promptInput, promptOptions, built, request }
    }

    const useBatchGeneration = input.batchGeneration !== undefined && maxPromptRevisions === 0 && !input.promptAdapter
    const serialCloudBudgetEnabled = !useBatchGeneration && input.allowCloud === true && !provider.capabilities.localOnly
    let remainingCloudCalls = serialCloudBudgetEnabled ? input.maxCloudCalls ?? 0 : 0
    const requestWithSerialCloudBudget = (request: GenerationRequest): GenerationRequest => {
      if (!serialCloudBudgetEnabled || !request.budget.allowCloud) return request
      if (remainingCloudCalls < 1) {
        throw new ProviderGenerationError('Cloud call budget exhausted', { attempts: 0, cloudCalls: 0 })
      }
      return {
        ...request,
        budget: { ...request.budget, maxCloudCalls: Math.min(request.budget.maxCloudCalls, remainingCloudCalls) },
      }
    }
    const consumeSerialCloudUsage = (cloudCalls: number): void => {
      if (serialCloudBudgetEnabled) remainingCloudCalls = Math.max(0, remainingCloudCalls - cloudCalls)
    }
    if (useBatchGeneration) {
      const prepared = []
      for (const asset of assets) prepared.push(await prepareAsset(asset))
      const failureUsage = new Map<string, { attempts: number; successes: number; cloudCalls: number }>()
      const trackedProvider: ImageProvider = {
        id: provider.id,
        capabilities: provider.capabilities,
        healthcheck: () => provider.healthcheck(),
        async generate(request, context) {
          try {
            return await provider.generate(request, context)
          } catch (error) {
            failureUsage.set(request.idempotencyKey, error instanceof ProviderGenerationError ? { ...error.usage, successes: 0 } : { attempts: 1, successes: 0, cloudCalls: 0 })
            throw error
          }
        },
      }
      const batch = await generateBatch(trackedProvider, prepared.map((item) => item.request), {
        concurrency: input.batchGeneration?.concurrency,
        stopOnError: input.batchGeneration?.stopOnError,
        ...(input.allowCloud ? { maxCloudCalls: input.maxCloudCalls ?? 0 } : {}),
      })
      const successes = new Map(batch.results.map((generation) => [generation.assetId, generation]))
      const failures = new Map(batch.failures.map((failure) => [failure.request.idempotencyKey, failure]))
      const errors: string[] = []
      for (const item of prepared) {
        const { asset, built, request } = item
        prompts.push(built.prompt)
        const failure = failures.get(request.idempotencyKey)
        if (failure) {
          const attempt: RecordGenerationAttemptInput = {
            id: 'attempt_' + sha256(JSON.stringify({ requestId: request.idempotencyKey, promptAuditId: built.audit.id, status: 'failed' })).slice(0, 40),
            productId: productFacts.productId,
            assetId: asset.id,
            providerId: request.providerId,
            promptAuditId: built.audit.id,
            attemptNumber: 1,
            status: 'failed',
            usage: failureUsage.get(request.idempotencyKey) ?? (failure.error === 'Batch cloud budget exhausted' ? { attempts: 0, successes: 0, cloudCalls: 0 } : { attempts: 1, successes: 0, cloudCalls: 0 }),
            error: failure.error,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
          generationAttemptRecords.push(attempt)
          store?.recordGenerationAttempt(attempt)
          errors.push(asset.id + ': ' + failure.error)
          continue
        }
        const generation = successes.get(asset.id)
        if (!generation) continue
        generationAttempts.push(generation)
        const completedAttempt: RecordGenerationAttemptInput = {
          id: 'attempt_' + sha256(JSON.stringify({ requestId: request.idempotencyKey, promptAuditId: built.audit.id, status: 'completed' })).slice(0, 40),
          productId: productFacts.productId,
          assetId: asset.id,
          providerId: generation.providerId,
          promptAuditId: built.audit.id,
          generationId: generation.assetId,
          attemptNumber: 1,
          status: 'completed',
          usage: generation.usage,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
        generationAttemptRecords.push(completedAttempt)
        store?.recordGenerationAttempt(completedAttempt)
        const outputPath = generation.outputPaths[0]
        if (!outputPath) throw new Error('Provider returned no output path for ' + asset.id)
        generations.push(generation)
        reviews.push({ ...await reviewAsset(asset, outputPath), assetId: asset.id })
      }
      if (errors.length > 0) throw new Error('Batch generation failed: ' + errors.join('; '))
      if (generations.length !== assets.length) throw new Error('Batch generation stopped before all assets completed')
    } else {
    for (const asset of assets) {
      const { promptInput, promptOptions, built: initialBuilt, request } = await prepareAsset(asset)
      let built = initialBuilt
      let prompt = built.prompt
      let generation: GenerationResult
      try {
        const budgetedRequest = requestWithSerialCloudBudget(request)
        generation = await provider.generate(budgetedRequest, {})
        consumeSerialCloudUsage(generation.usage.cloudCalls)
      } catch (error) {
        if (error instanceof ProviderGenerationError) consumeSerialCloudUsage(error.usage.cloudCalls)
        const attempt: RecordGenerationAttemptInput = {
          id: 'attempt_' + sha256(JSON.stringify({ requestId: request.idempotencyKey, promptAuditId: built.audit.id, status: 'failed' })).slice(0, 40),
          productId: productFacts.productId,
          assetId: asset.id,
          providerId: request.providerId,
          promptAuditId: built.audit.id,
          attemptNumber: generationAttempts.filter((item) => item.assetId === asset.id).length + 1,
          status: 'failed',
          usage: error instanceof ProviderGenerationError ? { ...error.usage, successes: 0 } : { attempts: 1, successes: 0, cloudCalls: 0 },
          error: error instanceof Error ? error.message : String(error),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
        generationAttemptRecords.push(attempt)
        store?.recordGenerationAttempt(attempt)
        throw error
      }
      generationAttempts.push(generation)
      const completedAttempt: RecordGenerationAttemptInput = {
        id: 'attempt_' + sha256(JSON.stringify({ requestId: request.idempotencyKey, promptAuditId: built.audit.id, status: 'completed' })).slice(0, 40),
        productId: productFacts.productId,
        assetId: asset.id,
        providerId: generation.providerId,
        promptAuditId: built.audit.id,
        generationId: generation.assetId,
        attemptNumber: generationAttempts.filter((item) => item.assetId === asset.id).length,
        status: 'completed',
        usage: generation.usage,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      generationAttemptRecords.push(completedAttempt)
      store?.recordGenerationAttempt(completedAttempt)
      let outputPath = generation.outputPaths[0]
      if (!outputPath) throw new Error('Provider returned no output path for ' + asset.id)
      let review = await reviewAsset(asset, outputPath)
      for (let revision = 0; revision < maxPromptRevisions && review.status === 'failed'; revision++) {
        const attribution = attributPromptFailure(review, prompt)
        const suggestion = suggestRegeneration(attribution)
        Object.assign(built.audit, { attribution, suggestion })
        if (suggestion.action !== 'revise-prompt') break
        const revised = await revisePrompt(promptInput, built.audit, review, promptOptions)
        built = revised
        prompt = revised.prompt
        promptAudits.push(revised.audit)
        if (store) {
          store.recordPromptRun({
            id: revised.audit.id, inputHash: revised.audit.inputHash, prompt: revised.audit.prompt,
            ...(revised.audit.model !== undefined ? { model: revised.audit.model } : {}),
            version: revised.audit.version, createdAt: revised.audit.createdAt, updatedAt: revised.audit.updatedAt, audit: revised.audit,
          })
        }
        if (!revised.validation.valid) {
          throw new Error('Prompt validation failed for asset ' + asset.id + ': ' + revised.validation.issues.map((issue) => issue.code + ': ' + issue.message).join('; '))
        }
        const revisedRequest: GenerationRequest = {
          ...request,
          prompt,
          idempotencyKey: idempotencyPrefix + sha256(JSON.stringify({ assetId: asset.id, prompt, sourceHash, revision: revised.audit.revision })).slice(0, 32),
        }
        try {
          const budgetedRevisedRequest = requestWithSerialCloudBudget(revisedRequest)
          generation = await provider.generate(budgetedRevisedRequest, {})
          consumeSerialCloudUsage(generation.usage.cloudCalls)
        } catch (error) {
          if (error instanceof ProviderGenerationError) consumeSerialCloudUsage(error.usage.cloudCalls)
          const attempt: RecordGenerationAttemptInput = {
            id: 'attempt_' + sha256(JSON.stringify({ requestId: revisedRequest.idempotencyKey, promptAuditId: revised.audit.id, status: 'failed' })).slice(0, 40),
            productId: productFacts.productId,
            assetId: asset.id,
            providerId: revisedRequest.providerId,
            promptAuditId: revised.audit.id,
            attemptNumber: generationAttempts.filter((item) => item.assetId === asset.id).length + 1,
            status: 'failed',
            usage: error instanceof ProviderGenerationError ? { ...error.usage, successes: 0 } : { attempts: 1, successes: 0, cloudCalls: 0 },
            error: error instanceof Error ? error.message : String(error),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }
          generationAttemptRecords.push(attempt)
          store?.recordGenerationAttempt(attempt)
          throw error
        }
        generationAttempts.push(generation)
        const revisedAttempt: RecordGenerationAttemptInput = {
          id: 'attempt_' + sha256(JSON.stringify({ requestId: revisedRequest.idempotencyKey, promptAuditId: revised.audit.id, status: 'completed' })).slice(0, 40),
          productId: productFacts.productId,
          assetId: asset.id,
          providerId: generation.providerId,
          promptAuditId: revised.audit.id,
          generationId: generation.assetId,
          attemptNumber: generationAttempts.filter((item) => item.assetId === asset.id).length,
          status: 'completed',
          usage: generation.usage,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
        generationAttemptRecords.push(revisedAttempt)
        store?.recordGenerationAttempt(revisedAttempt)
        outputPath = generation.outputPaths[0]
        if (!outputPath) throw new Error('Provider returned no output path for ' + asset.id)
        review = await reviewAsset(asset, outputPath)
      }
      prompts.push(prompt)
      generations.push(generation)
      reviews.push({ ...review, assetId: asset.id })
    }
    }

    const providerPromptSubmitAttempts = typeof (provider as CountedProvider).getPromptSubmitCount === 'function'
      ? (provider as CountedProvider).getPromptSubmitCount!()
      : undefined
    const usage = {
      attempts: generationAttemptRecords.reduce((total, item) => total + item.usage.attempts, 0),
      successes: generationAttemptRecords.reduce((total, item) => total + item.usage.successes, 0),
      cloudCalls: generationAttemptRecords.reduce((total, item) => total + item.usage.cloudCalls, 0),
      providerCalls: provider.getCallCount(),
      ...(providerPromptSubmitAttempts !== undefined ? { promptSubmitAttempts: providerPromptSubmitAttempts } : {}),
    }
    const publishPreflight = buildPublishPreflight({
      categoryProfile,
      attributeCandidates,
      skuMetadata: productFacts.skuMetadata,
      skuClassifications,
      assets,
      reviews,
      title: selectedTitle?.text ?? publishInput.title,
      logistics: publishInput.logistics,
    })
    if (store) {
      recordPipelineLearning({
        store,
        productId: productFacts.productId,
        categoryId: categoryProfile.categoryId,
        assets,
        prompts,
        generations,
        generationAttempts: generationAttemptRecords,
        reviews,
        promptAudits,
        sourceHash,
        createdAt,
      })
      if (input.directionChoice) {
        recordDirectionChoice(store, {
          id: 'direction_' + sha256(JSON.stringify({
            productId: productFacts.productId,
            candidateId: input.directionChoice.candidateId,
            selected: input.directionChoice.selected,
            feedback: input.directionChoice.feedback ?? '',
            categoryId: categoryProfile.categoryId,
          })).slice(0, 24),
          productId: productFacts.productId,
          categoryId: categoryProfile.categoryId,
          ...(selectedDirection ? { directionId: selectedDirection.directionId } : {}),
          ...input.directionChoice,
        })
      }
      if (input.styleFeedback) {
        recordStyleFeedback(store, {
          id: 'feedback_' + sha256(JSON.stringify({
            assetId: input.styleFeedback.assetId,
            styleId: input.styleFeedback.styleId,
            outcome: input.styleFeedback.outcome,
            score: input.styleFeedback.score ?? null,
            note: input.styleFeedback.note ?? '',
          })).slice(0, 24),
          categoryId: categoryProfile.categoryId,
          ...input.styleFeedback,
        })
      }
    }
    const learning = store ? store.getLearningSummary() : emptyLearningSummary()
    const manifest = {
      schemaVersion: 5,
      mode,
      state,
      awaitingUserSelection,
      nextActions,
      ...(refineAssetId ? { refineAssetId } : {}),
      providerMode,
      ...(sceneVariants ? { sceneVariants: true } : {}),
      productFacts,
      categoryProfile,
      assets,
      prompts,
      promptAudits,
      generations,
      generationAttempts,
      reviews,
      attributeCandidates,
      skuClassifications,
      publishPreflight,
      stylePlanningContext,
      salesStrategy,
      directionCandidates,
      ...(selectedDirection ? { selectedDirection } : {}),
      ...(selectedTitle ? { selectedTitle } : {}),
      ...(selectedSellingPoint ? { selectedSellingPoint } : {}),
      directionSelectionStatus,
      learning,
      usage,
      sourceImagePath: imagePath,
      outputDir,
      createdAt,
    }
    await Promise.all([
      writeFile(resolve(outputDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8'),
      writeFile(resolve(outputDir, 'prompts.json'), JSON.stringify(assets.map((asset, index) => ({ assetId: asset.id, prompt: prompts[index] })), null, 2), 'utf8'),
      writeFile(resolve(outputDir, 'prompt-audits.json'), JSON.stringify(promptAudits, null, 2), 'utf8'),
      writeFile(resolve(outputDir, 'review.json'), JSON.stringify(reviews, null, 2), 'utf8'),
      persistPublishPreflight(outputDir, publishPreflight, createdAt),
    ])
    return {
      mode,
      state,
      awaitingUserSelection,
      nextActions,
      ...(refineAssetId ? { refineAssetId } : {}),
      productFacts,
      categoryProfile,
      assets,
      prompts,
      promptAudits,
      generations,
      generationAttempts,
      reviews,
      attributeCandidates,
      skuClassifications,
      publishPreflight,
      stylePlanningContext,
      salesStrategy,
      directionCandidates,
      ...(selectedDirection ? { selectedDirection } : {}),
      ...(selectedTitle ? { selectedTitle } : {}),
      ...(selectedSellingPoint ? { selectedSellingPoint } : {}),
      directionSelectionStatus,
      learning,
      outputDir,
      createdAt,
      providerMode,
      usage,
    }
  } finally {
    store?.close()
  }
}
