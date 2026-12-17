import type { CollectionStore, FreshnessResult, CachedProduct, ProductSnapshotInput, IngestSnapshotResult, CollectionQueueRecord } from '../collection/index.ts'
import type { LearningStore, RecordLearningEventInput, RecordStyleFeedbackInput } from '../learning/store.ts'
import type { LearningEvent, StyleFeedback, StylePlanningContext, AssetSpec, ProductFacts, CategoryProfile, StructuredPrompt, AttributeCandidate, AttributeDecision, SkuClassification, PublishPreflightReport, ReviewReport } from '../core/types.ts'
import type { AnalyzeProductImageInput, LocalImageAnalysis } from '../product/imageAnalysis.ts'
import type { PlanAssetsOptions } from '../strategy/assetPlanner.ts'
import type { BuildAttributeCandidatesInput } from '../publish/attributes.ts'
import type { BuildSkuClassificationsInput } from '../publish/skuClassification.ts'
import type { BuildPublishPreflightInput } from '../publish/preflight.ts'
import { analyzeProductImage, toProductFacts } from '../product/imageAnalysis.ts'
import { planAssets } from '../strategy/assetPlanner.ts'
import { buildStructuredPrompt } from '../prompt/builder.ts'
import { buildPrompt as buildPromptWithEngine } from '../prompt/engine.ts'
import type { PromptBuildInput, PromptBuildOptions, PromptBuildResult } from '../prompt/types.ts'
import { buildAttributeCandidates, confirmAttributes } from '../publish/attributes.ts'
import { buildSkuClassifications } from '../publish/skuClassification.ts'
import { buildPublishPreflight } from '../publish/preflight.ts'
import { reviewAsset } from '../review/rules.ts'

export type ToolName =
  | 'analyze_product' | 'plan_assets' | 'build_prompt' | 'read_learning_context'
  | 'select_workflow' | 'run_generation' | 'review_output' | 'build_attribute_candidates'
  | 'confirm_attributes' | 'classify_skus' | 'publish_preflight' | 'record_feedback' | 'collect_taobao'
  | 'intake_agent_images' | 'group_agent_images' | 'update_agent_requirements' | 'analyze_agent_products' | 'propose_agent_skus' | 'confirm_agent_skus' | 'sample_agent_directions'
  | 'plan_agent_delivery' | 'ask_agent_user_once' | 'submit_agent_user_answers'
  | 'start_agent_production' | 'complete_agent_production' | 'review_agent_assets' | 'package_agent_assets'
  | 'evaluate_agent_publish_readiness'

export interface ToolExecutionContext {
  readonly signal?: AbortSignal | undefined
  /** Host execution identity; provider-neutral tools may ignore it. */
  readonly agent?: unknown
  /** Host-only exact custom answers returned by the native question UI; never sourced from model tool arguments. */
  readonly trustedHostCustomAnswers?: Readonly<Record<string, string>> | undefined
}

export interface ToolDefinition<I = unknown, O = unknown> {
  readonly name: ToolName
  readonly description: string
  readonly sideEffects: 'none' | 'local-read' | 'local-write' | 'injected-side-effect'
  readonly execute: (input: I, context?: ToolExecutionContext) => O | Promise<O>
}

export interface AnalyzeProductToolInput extends AnalyzeProductImageInput {
  store?: CollectionStore | undefined
  platform?: string | undefined
  platformProductId?: string | undefined
  now?: string | undefined
  ttlSeconds?: number | undefined
}
export type AnalyzeProductToolResult =
  | { status: 'cache-hit'; cache: CachedProduct; freshness: FreshnessResult; analysis?: never; facts?: never }
  | { status: 'analyzed'; analysis: LocalImageAnalysis; facts: ProductFacts; cache?: CachedProduct | undefined; freshness?: FreshnessResult | undefined }

/** Local image analysis only. A supplied collection store may satisfy the call from fresh cache. */
export async function analyze_product(input: AnalyzeProductToolInput): Promise<AnalyzeProductToolResult> {
  let cache: CachedProduct | undefined
  let freshness: FreshnessResult | undefined
  if (input.store && input.platform && input.platformProductId) {
    freshness = input.store.getFreshness({ platform: input.platform, platformProductId: input.platformProductId, ttlSeconds: input.ttlSeconds ?? 86400, ...(input.now !== undefined ? { now: input.now } : {}) })
    if (freshness.status === 'fresh') {
      const hit = input.store.getCachedProduct({ platform: input.platform, platformProductId: input.platformProductId })
      if (hit) return { status: 'cache-hit', cache: hit, freshness }
    }
    cache = input.store.getCachedProduct({ platform: input.platform, platformProductId: input.platformProductId })
  }
  if (!input.imagePath) throw new Error('imagePath is required when no fresh cached product is available')
  const analysis = await analyzeProductImage({ imagePath: input.imagePath, ...(input.productId !== undefined ? { productId: input.productId } : {}), ...(input.userFacts !== undefined ? { userFacts: input.userFacts } : {}), ...(input.forbiddenClaims !== undefined ? { forbiddenClaims: input.forbiddenClaims } : {}) })
  const facts = toProductFacts(analysis, input.productId)
  return cache && freshness
    ? { status: 'analyzed', analysis, facts, cache, freshness }
    : { status: 'analyzed', analysis, facts }
}

export function plan_assets(facts: ProductFacts, profile: CategoryProfile, options: PlanAssetsOptions = {}): AssetSpec[] {
  return planAssets(facts, profile, options)
}

export interface BuildPromptToolOptions extends PromptBuildOptions {
  /** Optional local audit sink. The legacy three-argument entry remains a pure function. */
  store?: LearningStore | undefined
}

async function buildAndRecordPrompt(input: PromptBuildInput, options: BuildPromptToolOptions): Promise<PromptBuildResult> {
  const { store, ...promptOptions } = options
  const built = await buildPromptWithEngine(input, promptOptions)
  if (store) {
    store.recordPromptRun({
      id: built.audit.id, inputHash: built.audit.inputHash, prompt: built.audit.prompt,
      ...(built.audit.model !== undefined ? { model: built.audit.model } : {}),
      version: built.audit.version, createdAt: built.audit.createdAt, updatedAt: built.audit.updatedAt, audit: built.audit,
    })
  }
  return built
}

export function build_prompt(assetSpec: AssetSpec, facts: ProductFacts, profile: CategoryProfile): StructuredPrompt
export function build_prompt(input: PromptBuildInput, options?: BuildPromptToolOptions): Promise<PromptBuildResult>
export function build_prompt(
  inputOrAssetSpec: PromptBuildInput | AssetSpec,
  factsOrOptions?: ProductFacts | BuildPromptToolOptions,
  profile?: CategoryProfile,
): StructuredPrompt | Promise<PromptBuildResult> {
  if ('productFacts' in inputOrAssetSpec) {
    return buildAndRecordPrompt(inputOrAssetSpec, (factsOrOptions ?? {}) as BuildPromptToolOptions)
  }
  if (!factsOrOptions || !profile) throw new Error('Legacy build_prompt requires assetSpec, facts, and profile')
  return buildStructuredPrompt(inputOrAssetSpec, factsOrOptions as ProductFacts, profile)
}

export function read_learning_context(store: LearningStore, categoryId?: string): StylePlanningContext {
  return store.getStylePlanningContext(categoryId)
}

export interface WorkflowSelection {
  route: StructuredPrompt['workflowRoute']
  provider: 'sharp' | 'comfyui'
  workflow?: string | undefined
  ready: boolean
  reason: string
}
export interface SelectWorkflowInput {
  assetSpec: AssetSpec
  facts: ProductFacts
  profile: CategoryProfile
  prompt?: StructuredPrompt | undefined
  workflow?: string | undefined
}

/** Pure route selection; it neither probes ComfyUI nor chooses a remote fallback. */
export function select_workflow(input: SelectWorkflowInput): WorkflowSelection {
  const prompt = input.prompt ?? buildStructuredPrompt(input.assetSpec, input.facts, input.profile)
  if (prompt.workflowRoute === 'sharp-layout') {
    return { route: prompt.workflowRoute, provider: 'sharp', ready: true, reason: 'Local deterministic layout route' }
  }
  if (!input.workflow) {
    return { route: prompt.workflowRoute, provider: 'comfyui', ready: false, reason: 'An explicit ComfyUI workflow is required; no automatic fallback' }
  }
  return { route: prompt.workflowRoute, provider: 'comfyui', workflow: input.workflow, ready: true, reason: 'Explicit ComfyUI workflow selected; runtime health remains a separate preflight' }
}

export interface GenerationRequest {
  assetId: string
  route: StructuredPrompt['workflowRoute']
  prompt: StructuredPrompt
  sourceImagePath: string
  outputPath: string
  workflow?: string | undefined
}
export type GenerationRunner = (request: GenerationRequest) => Promise<{ outputPath: string; provider?: string | undefined; model?: string | undefined }>
export interface RunGenerationInput {
  workflow: WorkflowSelection
  facts: ProductFacts
  assetSpec: AssetSpec
  prompt: StructuredPrompt
  outputPath: string
  runner?: GenerationRunner | undefined
}
export type RunGenerationResult =
  | { status: 'succeeded'; outputPath: string; provider?: string | undefined; model?: string | undefined }
  | { status: 'blocked'; reason: string }
  | { status: 'failed'; reason: string }

/** No provider is imported or called. The caller must inject the runner explicitly. */
export async function run_generation(input: RunGenerationInput): Promise<RunGenerationResult> {
  if (!input.workflow.ready) return { status: 'blocked', reason: input.workflow.reason }
  if (!input.runner) return { status: 'blocked', reason: 'No generation runner injected; offline contract refuses provider calls' }
  const source = input.facts.sourceImages.find((image) => image.id === input.assetSpec.sourceImageId) ?? input.facts.sourceImages[0]
  if (!source) return { status: 'blocked', reason: 'No source image available' }
  const request: GenerationRequest = {
    assetId: input.assetSpec.id,
    route: input.workflow.route,
    prompt: input.prompt,
    sourceImagePath: source.path,
    outputPath: input.outputPath,
    workflow: input.workflow.workflow,
  }
  try {
    const output = await input.runner(request)
    return { status: 'succeeded', ...output }
  } catch (error) {
    return { status: 'failed', reason: error instanceof Error ? error.message : String(error) }
  }
}

export function review_output(assetSpec: AssetSpec, outputPath: string): Promise<ReviewReport> {
  return reviewAsset(assetSpec, outputPath)
}

export function build_attribute_candidates(input: BuildAttributeCandidatesInput): AttributeCandidate[] {
  return buildAttributeCandidates(input)
}

export function confirm_attributes(candidates: AttributeCandidate[], decisions: AttributeDecision[] = []): AttributeCandidate[] {
  return confirmAttributes(candidates, decisions)
}

export function classify_skus(input: BuildSkuClassificationsInput): SkuClassification[] {
  return buildSkuClassifications(input)
}

export function publish_preflight(input: BuildPublishPreflightInput): PublishPreflightReport {
  return buildPublishPreflight(input)
}

export function record_feedback_event(store: LearningStore, input: RecordLearningEventInput): LearningEvent {
  return store.recordLearningEvent(input)
}
export function record_feedback_style(store: LearningStore, input: RecordStyleFeedbackInput): StyleFeedback {
  return store.recordStyleFeedback(input)
}
export type RecordFeedbackResult = LearningEvent | StyleFeedback
export type RecordFeedbackInput =
  | { kind: 'event'; store: LearningStore; event: RecordLearningEventInput }
  | { kind: 'style'; store: LearningStore; style: RecordStyleFeedbackInput }

export function record_feedback(input: RecordFeedbackInput): RecordFeedbackResult {
  return input.kind === 'event'
    ? record_feedback_event(input.store, input.event)
    : record_feedback_style(input.store, input.style)
}

export interface CollectTaobaoInput {
  store: CollectionStore
  platformProductId: string
  platform?: string | undefined
  ttlSeconds?: number | undefined
  now?: string | undefined
  /** Offline imported snapshot only; this function contains no HTTP or browser collector. */
  offlineSnapshot?: Omit<ProductSnapshotInput, 'platform' | 'platformProductId'> | undefined
}
export type CollectTaobaoResult =
  | { status: 'cache-hit'; cache: CachedProduct; freshness: FreshnessResult }
  | { status: 'ingested'; result: IngestSnapshotResult; freshness: FreshnessResult }
  | { status: 'blocked'; reason: string; freshness: FreshnessResult; queue: CollectionQueueRecord }

/**
 * Cache-first, offline-only Taobao collection contract. A stale/missing item is queued,
 * never fetched. Captcha/login walls must be reported to the queue state machine by a
 * separately authorized collector; this function cannot encounter or bypass them.
 */
export function collect_taobao(input: CollectTaobaoInput): CollectTaobaoResult {
  const platform = input.platform ?? 'taobao'
  const now = input.now ?? new Date().toISOString()
  const ttlSeconds = input.ttlSeconds ?? 86400
  const freshness = input.store.getFreshness({ platform, platformProductId: input.platformProductId, now, ttlSeconds })
  if (freshness.status === 'fresh') {
    const cache = input.store.getCachedProduct({ platform, platformProductId: input.platformProductId })
    if (cache) return { status: 'cache-hit', cache, freshness }
  }
  if (input.offlineSnapshot) {
    const result = input.store.ingestProductSnapshot({ ...input.offlineSnapshot, platform, platformProductId: input.platformProductId })
    return {
      status: 'ingested', result,
      freshness: input.store.getFreshness({ platform, platformProductId: input.platformProductId, now, ttlSeconds }),
    }
  }
  const cached = input.store.getCachedProduct({ platform, platformProductId: input.platformProductId })
  const queue = input.store.enqueueCollection({
    taskType: 'product_refresh',
    productId: cached?.product.id,
    platform,
    platformProductId: input.platformProductId,
    dateWindow: now.slice(0, 10),
    payload: { platform, platformProductId: input.platformProductId, reason: freshness.status === 'stale' ? 'cache-stale' : 'cache-missing', offlineOnly: true },
    now,
  })
  return { status: 'blocked', reason: 'Offline cache is not fresh and no offline snapshot was supplied; refresh queued without network access', freshness, queue }
}

const definitions: ToolDefinition[] = [
  { name: 'analyze_product', description: 'Analyze a local product image or use a fresh SQLite cache entry', sideEffects: 'local-read', execute: analyze_product as unknown as ToolDefinition['execute'] },
  { name: 'plan_assets', description: 'Plan main/detail assets from locked product facts', sideEffects: 'none', execute: plan_assets as unknown as ToolDefinition['execute'] },
  { name: 'build_prompt', description: 'Build a structured prompt; advanced calls may persist audit versions to an injected store', sideEffects: 'local-write', execute: build_prompt as unknown as ToolDefinition['execute'] },
  { name: 'read_learning_context', description: 'Read local weighted style planning context', sideEffects: 'local-read', execute: read_learning_context as unknown as ToolDefinition['execute'] },
  { name: 'select_workflow', description: 'Select an explicit local or ComfyUI route without probing', sideEffects: 'none', execute: select_workflow as unknown as ToolDefinition['execute'] },
  { name: 'run_generation', description: 'Run only an explicitly injected generation runner', sideEffects: 'injected-side-effect', execute: run_generation as unknown as ToolDefinition['execute'] },
  { name: 'review_output', description: 'Review a generated local image', sideEffects: 'local-read', execute: review_output as unknown as ToolDefinition['execute'] },
  { name: 'build_attribute_candidates', description: 'Build pending attribute candidates', sideEffects: 'none', execute: build_attribute_candidates as unknown as ToolDefinition['execute'] },
  { name: 'confirm_attributes', description: 'Apply explicit attribute decisions', sideEffects: 'none', execute: confirm_attributes as unknown as ToolDefinition['execute'] },
  { name: 'classify_skus', description: 'Build SKU classification candidates', sideEffects: 'none', execute: classify_skus as unknown as ToolDefinition['execute'] },
  { name: 'publish_preflight', description: 'Build the local publish preflight report', sideEffects: 'none', execute: publish_preflight as unknown as ToolDefinition['execute'] },
  { name: 'record_feedback', description: 'Write a learning event or style feedback to the existing learning store', sideEffects: 'local-write', execute: record_feedback as unknown as ToolDefinition['execute'] },
  { name: 'collect_taobao', description: 'Use fresh cache, ingest an offline snapshot, or queue an offline-blocked refresh', sideEffects: 'local-write', execute: collect_taobao as unknown as ToolDefinition['execute'] },
]

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = definitions
export const TOOL_NAMES = Object.freeze(definitions.map((definition) => definition.name))

export * from './agentIntake.ts'
export * from './agentAnalysis.ts'
export * from './agentRequirements.ts'
export * from './agentDirectionSamples.ts'
export * from './agentDelivery.ts'
export * from './agentQuestions.ts'
export * from './agentProduction.ts'
export * from './agentReadiness.ts'
export * from './agentSku.ts'
export type { RecordLearningEventInput, RecordStyleFeedbackInput }
