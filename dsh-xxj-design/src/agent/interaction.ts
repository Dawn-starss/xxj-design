import { randomBytes } from 'node:crypto'
import { agentUserInputSchema, type AgentUserInput } from './taskInputs.ts'
import { canonicalJson, signCanonicalPayload, verifyCanonicalPayloadSignature } from './stateSigning.ts'
import { readFileSync } from 'node:fs'
import { open, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import { inspectImageBytes } from '../image-runtime/index.ts'
import { categoryProfileSchema, productFactsSchema, processingRouteSchema } from '../core/schemas.ts'
import { assertProcessingRouteEvidenceBinding, assertProcessingRouteExecutionSemantics } from '../core/processingRoute.ts'
import type { CategoryProfile, ProductFacts } from '../core/types.ts'
import {
  buildDirectionCandidates,
  directionSampleStateSchema,
  generatedSampleState,
  type DirectionCandidate,
} from '../strategy/directionCandidates.ts'
import { getStyle, listStyles } from '../strategy/styles.ts'
import { normalizeAgentProductAnalyses } from './productAnalysisValidation.ts'
import { blockingQuestionsFromUnderstanding, productFactsFromUnderstanding, productUnderstandingHash, productUnderstandingSchema, userRequirementsSchema, type ProductUnderstanding, type UserRequirements } from './understanding.ts'
import {
  agentPolishRecordSchema,
  requiresHumanAfterPolish,
  type AgentPolishRecord,
} from './polish.ts'
import {
  agentDirectionSampleEvidenceSchema,
  assertVerifiedAgentDirectionSampleEvidence,
  directionCandidatesMatchEvidenceHash,
  sampleCandidatesHash,
  verifyAgentDirectionSampleEvidence,
  type VerifiedAgentDirectionSampleEvidence,
} from './directionSampleEvidence.ts'
import {
  buildAgentPackageArtifactsFromSnapshot,
  readAgentPackageDirectorySnapshot,
  verifyAgentPackageArtifacts,
  verifyAgentPackageArtifactsFromSnapshotAsync,
  verifyAgentPackageArtifactsSync,
  verifyAgentPackagePath,
  verifyAgentPackagePathSync,
  type AgentPackageArtifacts,
  type AgentPackageDirectorySnapshot,
} from './packageArchive.ts'
import {
  agentDeliveryContractSchema,
  agentDeliveryHash,
  assertAgentAssetsMatchDelivery,
  assertAgentDeliveryMatchesState,
  bindAgentDeliveryAssets,
  type AgentDeliveryContract,
} from './delivery.ts'
import {
  agentDetailPageEvidenceSchema,
  agentDetailPageReviewReportSchema,
  assertAgentDetailPageEvidence,
  detailPageOutputFileName,
  verifyAgentDetailPageEvidence,
  type AgentDetailPageEvidence,
  type AgentDetailPageReviewReport,
} from './detailPageComposer.ts'
import { computeAgentDirectionSamplePixelHash, directionSampleScorerMetadataSchema, verifyAgentDirectionSampleScorerMetadata } from './directionSampleScorer.ts'
import { skuPlanSchema, validateSkuPlan, type SkuPlan } from '../publish/skuContract.ts'
import {
  AgentPublishReadinessSchema,
  buildAgentPublishReadiness,
  createLegacyAgentPublishReadiness,
  verifyAgentPublishReadiness,
  type AgentPublishReadiness,
} from './publishReadiness.ts'

export const AGENT_TASK_SCHEMA_VERSION = 14 as const
export const AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION = 13 as const
export const AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION = 12 as const
export const AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION = 11 as const
export const AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION = 10 as const
export const AGENT_SKU_STATE_SCHEMA_VERSION = 9 as const
export const LEGACY_AGENT_TASK_SCHEMA_VERSION = 6 as const
export const PREVIOUS_AGENT_TASK_SCHEMA_VERSION = 7 as const
export const AGENT_LEARNING_RECEIPT_SCHEMA_VERSION = 8 as const
export const AGENT_DIRECTION_SAMPLE_COUNT = 3 as const
/**
 * How many sampling rounds a product gets when every sample misses the thresholds.
 * The first round plus two retries: enough to survive a bad draw, few enough that a product
 * the local workflow cannot render stops early instead of looping.
 */
export const AGENT_DIRECTION_SAMPLE_ROUND_LIMIT = 3 as const
export const AGENT_DIRECTION_MIN_SCORE = 70 as const
export const AGENT_DIRECTION_MIN_FIDELITY = 80 as const

const nonEmptyString = z.string().trim().min(1)
const nonNegativeInt = z.number().int().nonnegative()
const positiveInt = z.number().int().positive()
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)
const agentTaskIdPattern = /^agent_task_[a-f0-9]{24}$/
const trustedTaskStates = new WeakSet<object>()
const verifiedSampleReviews = new WeakSet<object>()
const verifiedSampleReviewBindings = new WeakMap<object, { sourceImageHash?: string; candidateIds: string[] }>()
const verifiedAssetReferences = new WeakSet<object>()
const verifiedProductionRuns = new WeakSet<object>()
const verifiedSourceImages = new WeakSet<object>()
const verifiedPackageManifests = new WeakSet<object>()
const taskStateBrand = Symbol('AgentTaskState')
const verifiedReviewsBrand = Symbol('VerifiedDirectionSampleReviews')
const verifiedAssetsBrand = Symbol('VerifiedAgentAssetReferences')
const verifiedProductionRunBrand = Symbol('VerifiedAgentProductionRun')
const verifiedSourceImagesBrand = Symbol('VerifiedAgentSourceImages')
const verifiedPackageManifestBrand = Symbol('VerifiedAgentPackageManifest')

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

export const agentWorkPhaseSchema = z.enum([
  'intake',
  'analysis',
  'sku-confirmation',
  'direction-sampling',
  'direction-selection',
  'awaiting-user',
  'production',
  'review',
  'packaging',
])
export const agentResumePhaseSchema = z.enum([
  'analysis',
  'sku-confirmation',
  'direction-sampling',
  'direction-selection',
  'review',
])
export const agentTaskPhaseSchema = z.enum([
  ...agentWorkPhaseSchema.options,
  'completed',
  'failed',
])

export const agentSourceImageSchema = z.object({
  id: nonEmptyString,
  path: nonEmptyString,
  hash: sha256Hex,
  width: positiveInt,
  height: positiveInt,
}).strict()

export const productGroupSchema = z.object({
  id: nonEmptyString,
  productId: nonEmptyString,
  sourceImageIds: z.array(nonEmptyString).min(1),
  primaryImageId: nonEmptyString,
  status: z.literal('grouped'),
}).strict()

export const blockingQuestionSchema = z.object({
  id: nonEmptyString,
  productId: nonEmptyString.optional(),
  code: nonEmptyString,
  kind: z.enum(['product-identity', 'product-fact', 'brand-direction', 'platform-requirement', 'budget', 'other']),
  question: nonEmptyString,
  required: z.boolean(),
  choices: z.array(nonEmptyString).optional(),
  answer: nonEmptyString.optional(),
}).strict()

export const directionScoresSchema = z.object({
  productFidelity: z.number().min(0).max(100),
  brandFit: z.number().min(0).max(100),
  platformReadability: z.number().min(0).max(100),
  composition: z.number().min(0).max(100),
  differentiation: z.number().min(0).max(100),
  /** D4.5 realism proxy; absent on legacy v2/v3 reviews. */
  realism: z.number().min(0).max(100).optional(),
}).strict()

export const directionSampleReviewSchema = z.object({
  candidateId: nonEmptyString,
  sampleSetId: nonEmptyString,
  imagePath: nonEmptyString,
  imageHash: sha256Hex,
  width: positiveInt,
  height: positiveInt,
  scores: directionScoresSchema,
  issues: z.array(z.string()),
  scorer: directionSampleScorerMetadataSchema,
}).strict()

export const directionDecisionSchema = z.object({
  status: z.enum(['selected', 'blocked']),
  candidateId: nonEmptyString.optional(),
  selectionMethod: z.enum(['automatic-five-dimension-score', 'automatic-six-dimension-score', 'explicit-user-override']).optional(),
  reason: nonEmptyString,
  totalScore: z.number().min(0).max(600).optional(),
  scores: directionScoresSchema.optional(),
  ranking: z.array(z.object({
    candidateId: nonEmptyString,
    totalScore: z.number().min(0).max(600),
    passed: z.boolean(),
  }).strict()),
}).strict()

export const agentAssetReferenceSchema = z.object({
  assetId: nonEmptyString,
  productId: nonEmptyString,
  role: nonEmptyString,
  path: nonEmptyString,
  hash: sha256Hex,
  width: positiveInt,
  height: positiveInt,
}).strict()

const agentPackageArtifactDescriptorSchema = z.object({
  kind: z.enum(['contact-sheet', 'html', 'copy', 'review', 'sources', 'provider-usage', 'detail-pages']),
  path: nonEmptyString,
  size: z.number().int().nonnegative(),
  hash: sha256Hex,
}).strict()

export const agentPackageArtifactsSchema = z.object({
  directory: z.object({
    path: nonEmptyString,
    treeHash: sha256Hex,
    fileCount: z.number().int().positive(),
  }).strict(),
  previews: z.array(agentPackageArtifactDescriptorSchema).min(1),
  evidence: z.array(agentPackageArtifactDescriptorSchema).min(1),
  contentsHash: sha256Hex,
}).strict()

export const agentPackageManifestSchema = z.object({
  // v8–v12 manifests remain verifiable after their signed task state is migrated.
  schemaVersion: z.union([z.literal(AGENT_TASK_SCHEMA_VERSION), z.literal(AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION), z.literal(AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION), z.literal(AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION), z.literal(AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION), z.literal(AGENT_SKU_STATE_SCHEMA_VERSION), z.literal(AGENT_LEARNING_RECEIPT_SCHEMA_VERSION)]),
  taskId: nonEmptyString,
  baseRevision: positiveInt,
  baseStateHash: sha256Hex,
  packagePath: nonEmptyString,
  packageHash: sha256Hex,
  createdAt: nonEmptyString,
  reviewStatus: z.literal('passed'),
  productIds: z.array(nonEmptyString).min(1),
  assets: z.array(agentAssetReferenceSchema).min(1),
  productionAttempt: positiveInt.optional(),
  warnings: z.array(nonEmptyString).optional(),
  packageFormat: z.literal('complete-v1').optional(),
  deliveryPlatform: nonEmptyString.optional(),
  artifacts: agentPackageArtifactsSchema.optional(),
  contentsHash: sha256Hex.optional(),
}).strict().superRefine((manifest, context) => {
  if (manifest.packageFormat !== 'complete-v1') {
    if (manifest.artifacts !== undefined || manifest.contentsHash !== undefined || manifest.deliveryPlatform !== undefined) {
      context.addIssue({ code: 'custom', path: ['packageFormat'], message: 'Complete package artifacts require packageFormat complete-v1' })
    }
    return
  }
  if (manifest.schemaVersion !== AGENT_TASK_SCHEMA_VERSION) {
    context.addIssue({ code: 'custom', path: ['schemaVersion'], message: 'Complete package manifests require the current task schema' })
  }
  if (manifest.artifacts === undefined) {
    context.addIssue({ code: 'custom', path: ['artifacts'], message: 'Complete package manifests require artifacts' })
  } else {
    if (manifest.artifacts.directory.path !== manifest.packagePath) {
      context.addIssue({ code: 'custom', path: ['artifacts', 'directory', 'path'], message: 'Complete package directory must match the manifest package path' })
    }
    if (manifest.artifacts.directory.treeHash !== manifest.packageHash) {
      context.addIssue({ code: 'custom', path: ['artifacts', 'directory', 'treeHash'], message: 'Complete package directory hash must match the manifest package hash' })
    }
    if (manifest.artifacts.contentsHash !== manifest.contentsHash) {
      context.addIssue({ code: 'custom', path: ['artifacts', 'contentsHash'], message: 'Complete package artifacts contents hash must match the manifest contents hash' })
    }
    const kinds = manifest.artifacts.previews.map((artifact) => artifact.kind)
    if (!kinds.includes('contact-sheet')) {
      context.addIssue({ code: 'custom', path: ['artifacts', 'previews'], message: 'Complete package manifests require a contact-sheet preview' })
    }
    for (const kind of ['copy', 'review', 'sources', 'provider-usage']) {
      if (!manifest.artifacts.evidence.some((artifact) => artifact.kind === kind)) {
        context.addIssue({ code: 'custom', path: ['artifacts', 'evidence'], message: 'Complete package manifests require evidence: ' + kind })
      }
    }
    if (manifest.deliveryPlatform !== undefined
      && !manifest.artifacts.evidence.some((artifact) => artifact.kind === 'detail-pages')) {
      context.addIssue({ code: 'custom', path: ['artifacts', 'evidence'], message: 'Platform-bound complete packages require detail page evidence' })
    }
  }
  if (manifest.contentsHash === undefined) {
    context.addIssue({ code: 'custom', path: ['contentsHash'], message: 'Complete package manifests require a contents hash' })
  }
})

export type AgentPackageManifest = z.infer<typeof agentPackageManifestSchema>
export type VerifiedAgentPackageManifest = AgentPackageManifest & { readonly [verifiedPackageManifestBrand]: true }

export const agentLearningReceiptSchema = z.object({
  status: z.enum(['applied', 'legacy-unverified']),
  eventIds: z.array(nonEmptyString),
  projectionVersion: z.literal(1),
  receiptHash: sha256Hex,
  evidenceHash: sha256Hex.optional(),
  appliedAt: nonEmptyString,
}).strict().superRefine((receipt, context) => {
  if (new Set(receipt.eventIds).size !== receipt.eventIds.length) {
    context.addIssue({ code: 'custom', path: ['eventIds'], message: 'Learning receipt event IDs must be unique' })
  }
  if (receipt.status === 'applied' && receipt.eventIds.length === 0) {
    context.addIssue({ code: 'custom', path: ['eventIds'], message: 'Applied learning receipts require at least one event' })
  }
  if (receipt.status === 'applied' && receipt.evidenceHash === undefined) {
    context.addIssue({ code: 'custom', path: ['evidenceHash'], message: 'Applied learning receipts require an evidence hash' })
  }
  if (receipt.status === 'legacy-unverified' && receipt.evidenceHash !== undefined) {
    context.addIssue({ code: 'custom', path: ['evidenceHash'], message: 'Legacy-unverified learning receipts cannot claim applied evidence' })
  }
  if (receipt.status === 'legacy-unverified' && receipt.eventIds.length !== 0) {
    context.addIssue({ code: 'custom', path: ['eventIds'], message: 'Legacy-unverified learning receipts cannot claim applied events' })
  }
})

export type AgentLearningReceipt = z.infer<typeof agentLearningReceiptSchema>

/** Keyed receipt digest: a schema-valid applied receipt is not trusted without the task storage key. */
export function computeAgentLearningReceiptHash(receipt: AgentLearningReceipt, storageKey: Uint8Array | string): string {
  if (receipt.status !== 'applied') throw new Error('Legacy-unverified learning receipts do not have an applied digest')
  return signCanonicalPayload({
    eventIds: [...receipt.eventIds].sort(),
    evidenceHash: receipt.evidenceHash,
    appliedAt: receipt.appliedAt,
    projectionVersion: 1,
  }, storageKey)
}

export function assertAgentLearningReceipt(receipt: AgentLearningReceipt, storageKey: Uint8Array | string): void {
  const parsed = agentLearningReceiptSchema.parse(receipt)
  if (parsed.status === 'applied' && parsed.receiptHash !== computeAgentLearningReceiptHash(parsed, storageKey)) {
    throw new Error('Agent learning receipt digest is invalid')
  }
}

function assertVerifiedAgentPackageManifest(manifest: AgentPackageManifest): asserts manifest is VerifiedAgentPackageManifest {
  if (!verifiedPackageManifests.has(manifest)) throw new Error('Package manifest must be built and verified against a real package file')
}

async function verifyCompletePackageArtifactsAsync(
  state: AgentTaskState,
  manifest: AgentPackageManifest & { packageFormat: 'complete-v1' },
  binding?: { revision: number; stateHash: string },
): Promise<void> {
  if (!manifest.artifacts || !manifest.contentsHash) throw new Error('Complete package manifest requires artifacts and contentsHash')
  await verifyAgentPackageArtifacts(state, manifest.artifacts, manifest.createdAt, binding)
  if (manifest.artifacts.contentsHash !== manifest.contentsHash) throw new Error('Package contents hash does not match the verified manifest')
}

function verifyCompletePackageArtifactsSync(
  state: AgentTaskState,
  manifest: AgentPackageManifest & { packageFormat: 'complete-v1' },
  binding?: { revision: number; stateHash: string },
): void {
  if (!manifest.artifacts || !manifest.contentsHash) throw new Error('Complete package manifest requires artifacts and contentsHash')
  verifyAgentPackageArtifactsSync(state, manifest.artifacts, manifest.createdAt, binding)
  if (manifest.artifacts.contentsHash !== manifest.contentsHash) throw new Error('Package contents hash does not match the verified manifest')
}

export const agentProductionExecutionSchema = z.object({
  mode: z.enum(['local', 'mixed']),
  primaryProvider: z.enum(['comfyui', 'openai-compat']),
  routes: z.array(z.object({
    assetId: nonEmptyString,
    assetHash: sha256Hex,
    // White-background deliverables are deterministic Sharp composites, never
    // generated images, so they carry their own terminal provider.
    providerId: z.enum(['comfyui', 'openai-compat', 'sharp']),
    attempts: z.array(z.enum(['comfyui', 'openai-compat', 'sharp'])).min(1),
    fallbackUsed: z.boolean(),
    cloudCalls: z.number().int().nonnegative(),
    fallbackReason: nonEmptyString.optional(),
    processingRoute: processingRouteSchema.optional(),
    model: nonEmptyString.optional(),
    // Optional provenance for the write-only recipe observation layer. Old states
    // and providers that cannot report it remain valid; the observation layer skips
    // assets whose provenance is incomplete instead of inventing values.
    workflowId: nonEmptyString.optional(),
    workflowHash: sha256Hex.optional(),
    promptHash: sha256Hex.optional(),
    promptVersion: nonEmptyString.optional(),
    promptSource: z.enum(['ai', 'fallback']).optional(),
    seed: nonNegativeInt.optional(),
  }).strict()).min(1),
}).strict()

export type AgentProductionExecution = z.infer<typeof agentProductionExecutionSchema>

/** Binds every verified production asset to the provider attempts that produced its exact bytes. */
export function verifyAgentProductionExecution(
  execution: AgentProductionExecution,
  assets: readonly AgentAssetReference[],
  delivery?: AgentDeliveryContract | undefined,
): AgentProductionExecution {
  const parsed = agentProductionExecutionSchema.parse(execution)
  if (parsed.mode === 'local' && parsed.primaryProvider !== 'comfyui') throw new Error('Local production must use ComfyUI as its primary provider')
  if (parsed.mode === 'mixed' && parsed.primaryProvider !== 'openai-compat') throw new Error('Mixed production must use the authorized cloud provider as its primary provider')
  if (parsed.routes.length !== assets.length) throw new Error('Production execution routes must cover every asset exactly once')
  const byId = new Map(assets.map((asset) => [asset.assetId, asset]))
  if (byId.size !== assets.length) throw new Error('Production asset IDs must be unique')
  const routeIds = new Set(parsed.routes.map((route) => route.assetId))
  if (routeIds.size !== parsed.routes.length || [...routeIds].some((assetId) => !byId.has(assetId))) {
    throw new Error('Production execution routes must cover every asset exactly once')
  }
  const plannedById = delivery
    ? new Map(delivery.products.flatMap((product) => product.imagePlan.items).map((item) => [item.id, item]))
    : undefined
  if (plannedById && (plannedById.size !== parsed.routes.length || [...plannedById.keys()].some((assetId) => !routeIds.has(assetId)))) {
    throw new Error('Production execution routes must cover every planned delivery asset exactly once')
  }
  const hasCloudGeneration = parsed.routes.some((route) => route.attempts.includes('openai-compat'))
  if ((parsed.mode === 'mixed') !== hasCloudGeneration) {
    throw new Error('Production execution mode must match actual provider attempts')
  }
  for (const route of parsed.routes) {
    const asset = byId.get(route.assetId)
    if (!asset || asset.hash !== route.assetHash) throw new Error('Production execution route does not match the verified asset: ' + route.assetId)
    const planned = plannedById?.get(route.assetId)
    if (plannedById && !planned) throw new Error('Production execution route does not match a planned delivery asset: ' + route.assetId)
    if (new Set(route.attempts).size !== route.attempts.length) throw new Error('Production execution attempts must be unique')
    assertProcessingRouteExecutionSemantics(route)
    if (planned) assertProcessingRouteEvidenceBinding(planned, route)
    if (route.providerId === 'sharp') {
      // Deterministic local renderer: no generation attempt, no cloud call, and only a
      // white-background asset or an explicitly planned local layout route may claim it.
      const layoutRoute = route.processingRoute === 'source-preserving-layout' || planned?.processingRoute === 'source-preserving-layout'
      if (asset.role !== 'white-background' && !layoutRoute) throw new Error('Only white-background assets may be produced by Sharp: ' + route.assetId)
      if (route.attempts.length !== 1 || route.attempts[0] !== 'sharp' || route.fallbackUsed || route.cloudCalls !== 0 || route.fallbackReason) {
        throw new Error('Sharp production evidence must be a single zero-cloud attempt')
      }
      continue
    }
    if ((!route.fallbackReason && route.attempts[0] !== parsed.primaryProvider) || route.attempts.at(-1) !== route.providerId) throw new Error('Production execution route attempts do not match its providers')
    if (route.fallbackUsed !== (route.attempts.length > 1)) throw new Error('Production fallback evidence does not match its attempts')
    const attemptedCloud = route.attempts.includes('openai-compat')
    if (route.cloudCalls < (attemptedCloud ? 1 : 0) || (!attemptedCloud && route.cloudCalls !== 0)) {
      throw new Error('Production cloud call evidence does not match actual cloud generation attempts')
    }
    if (route.fallbackReason && (route.attempts.length !== 1 || route.attempts[0] !== 'comfyui' || route.providerId !== 'comfyui' || route.cloudCalls !== 0)) {
      throw new Error('A provider construction fallback reason must describe a zero-cloud ComfyUI route')
    }
    if (parsed.mode === 'local' && (route.providerId !== 'comfyui' || route.attempts.length !== 1 || route.cloudCalls !== 0)) throw new Error('Local production evidence must contain exactly one zero-cloud ComfyUI attempt')
  }
  if (parsed.mode === 'local' && !parsed.routes.some((route) => route.providerId === 'comfyui')) {
    throw new Error('Local production must contain at least one ComfyUI generation attempt')
  }
  return parsed
}

const agentProductionRunEvidenceSchema = z.object({
  taskId: nonEmptyString,
  attempt: positiveInt,
  productIds: z.array(nonEmptyString).min(1),
  directions: z.record(z.string(), nonEmptyString),
  sourceImages: z.array(agentSourceImageSchema).min(1),
  groups: z.array(productGroupSchema).min(1),
  productAnalyses: z.array(productFactsSchema).min(1),
  categoryProfile: categoryProfileSchema,
  assets: z.array(agentAssetReferenceSchema).min(1),
  execution: agentProductionExecutionSchema.optional(),
  polish: agentPolishRecordSchema.optional(),
}).strict()

export const agentReviewIssueSchema = z.object({
  severity: z.enum(['info', 'warning', 'error']),
  code: nonEmptyString,
  message: nonEmptyString,
  assetId: nonEmptyString.optional(),
}).strict()

export const agentAssetReviewReportSchema = z.object({
  assetId: nonEmptyString,
  status: z.enum(['passed', 'failed', 'needs-human']),
  issues: z.array(agentReviewIssueSchema),
  checkedAt: nonEmptyString,
  reviewer: z.enum(['local-rules', 'vision-ai', 'human']),
}).strict()

export const agentReviewStateSchema = z.object({
  status: z.enum(['not-started', 'passed', 'failed', 'needs-human']),
  assetIds: z.array(nonEmptyString),
  reason: nonEmptyString.optional(),
  attempt: nonNegativeInt.optional(),
  assetReports: z.array(agentAssetReviewReportSchema).optional(),
  pageReports: z.array(agentDetailPageReviewReportSchema).optional(),
  checkedAt: nonEmptyString.optional(),
  reviewer: z.enum(['local-rules', 'vision-ai', 'human']).optional(),
}).strict()

export const agentTaskFailureSchema = z.object({
  code: nonEmptyString,
  message: nonEmptyString,
}).strict()

/** Immutable evidence for one failed production attempt retained across an explicit review restart. */
export const agentProductionAttemptSchema = z.object({
  productionAttempt: positiveInt,
  productionRun: agentProductionRunEvidenceSchema,
  assets: z.array(agentAssetReferenceSchema).min(1),
  review: agentReviewStateSchema,
  failure: agentTaskFailureSchema,
  delivery: agentDeliveryContractSchema.optional(),
  sourceRevision: nonNegativeInt,
  sourceStateHash: sha256Hex,
  archivedAt: nonEmptyString,
  archivedBy: z.enum(['production-restarted', 'inputs-updated']),
  evidenceHash: sha256Hex,
}).strict()

export type AgentProductionAttempt = z.infer<typeof agentProductionAttemptSchema>

export const agentTransitionSchema = z.object({
  from: agentTaskPhaseSchema,
  to: agentTaskPhaseSchema,
  event: nonEmptyString,
  at: nonEmptyString,
  resumePhase: agentResumePhaseSchema.optional(),
  // Added for per-product direction sampling. Missing IDs remain readable in
  // signed historical transitions and are interpreted conservatively below.
  productId: nonEmptyString.optional(),
}).strict()

const directionCandidateSchema = z.object({
  id: nonEmptyString,
  directionId: nonEmptyString,
  name: nonEmptyString,
  status: z.literal('candidate'),
  rationale: z.string(),
  palette: z.array(z.string()),
  typography: z.string(),
  composition: z.string(),
  lighting: z.string(),
  backgroundGuidance: z.string(),
  categoryVocabularyReferences: z.array(z.string()),
  factKeys: z.array(z.string()),
  uncertaintyFlags: z.array(z.string()),
  requiresUserSelection: z.literal(true),
  localOnly: z.literal(true),
  imageGeneration: z.literal('not-performed'),
  positiveHint: z.string().optional(),
  negativeHint: z.string().optional(),
  styleId: z.string().min(1).optional(),
  styleVersion: z.number().int().positive().optional(),
  sampleState: directionSampleStateSchema.optional(),
}).passthrough()

function totalScore(scores: DirectionScores): number {
  return scores.productFidelity + scores.brandFit + scores.platformReadability + scores.composition + scores.differentiation + (scores.realism ?? 0)
}

export type DirectionGateDimension = 'productFidelity' | 'brandFit' | 'platformReadability' | 'composition' | 'differentiation'
export interface DirectionSampleDimensionFailure {
  readonly dimension: DirectionGateDimension
  readonly score: number
  readonly threshold: number
}

const DIRECTION_SAMPLE_GATES: readonly { readonly dimension: DirectionGateDimension; readonly threshold: number }[] = [
  { dimension: 'productFidelity', threshold: AGENT_DIRECTION_MIN_FIDELITY },
  { dimension: 'brandFit', threshold: AGENT_DIRECTION_MIN_SCORE },
  { dimension: 'platformReadability', threshold: AGENT_DIRECTION_MIN_SCORE },
  { dimension: 'composition', threshold: AGENT_DIRECTION_MIN_SCORE },
  { dimension: 'differentiation', threshold: AGENT_DIRECTION_MIN_SCORE },
]

/** Lists every hard-gate dimension a sample missed, with its score and required threshold. */
export function getDirectionSampleDimensionFailures(scores: DirectionScores): DirectionSampleDimensionFailure[] {
  return DIRECTION_SAMPLE_GATES
    .filter((gate) => scores[gate.dimension] < gate.threshold)
    .map((gate) => ({ dimension: gate.dimension, score: scores[gate.dimension], threshold: gate.threshold }))
}

export function formatDirectionSampleDimensionFailures(scores: DirectionScores): string {
  return getDirectionSampleDimensionFailures(scores)
    .map((failure) => failure.dimension + ' ' + failure.score + ' < ' + failure.threshold)
    .join(', ')
}

function directionThresholdSummary(): string {
  return DIRECTION_SAMPLE_GATES.map((gate) => gate.dimension + ' >= ' + gate.threshold).join(', ')
}

/**
 * D4.5 realism is recorded, ranked and surfaced in issues, but it is not yet a hard
 * pass gate: its per-style baselines must be calibrated against real AI samples, and
 * synthetic fixtures must not decide a production threshold. Flip `realism` into the
 * gate once the real-sample baseline is recorded.
 */
function isPassingSample(scores: DirectionScores): boolean {
  return getDirectionSampleDimensionFailures(scores).length === 0
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false
  const sortedRight = [...right].sort()
  return [...left].sort().every((value, index) => value === sortedRight[index])
}

/**
 * Conflict codes raised by `validateCategoryValues` in the SKU contract. They judge the content
 * of required attributes, not whether a signed plan is internally consistent.
 */
const SKU_ATTRIBUTE_POLICY_CONFLICTS: ReadonlySet<string> = new Set([
  'required-attribute-missing',
  'placeholder-attribute-value',
  'invalid-attribute-value',
])

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function agentTaskStateSignaturePayload(state: unknown): unknown {
  const { stateSignature: _stateSignature, ...payload } = state as Record<string, unknown>
  return payload
}

function signAgentTaskState(state: unknown, key: Uint8Array | string): string {
  return signCanonicalPayload(agentTaskStateSignaturePayload(state), key)
}

function verifyAgentTaskStateSignature(state: unknown, signature: string, key: Uint8Array | string): boolean {
  return verifyCanonicalPayloadSignature(agentTaskStateSignaturePayload(state), signature, key)
}

function agentTaskStateHash(state: unknown): string {
  return sha256(JSON.stringify(state, null, 2) + '\n')
}

function agentProductionAttemptEvidencePayload(attempt: Omit<AgentProductionAttempt, 'evidenceHash'>): Omit<AgentProductionAttempt, 'evidenceHash'> {
  const { evidenceHash: _evidenceHash, ...payload } = attempt as AgentProductionAttempt
  return payload
}

export function agentProductionAttemptEvidenceHash(attempt: Omit<AgentProductionAttempt, 'evidenceHash'>): string {
  return sha256(stableJson(agentProductionAttemptEvidencePayload(attempt)))
}

export function verifyAgentProductionAttempt(attempt: AgentProductionAttempt): AgentProductionAttempt {
  const parsed = agentProductionAttemptSchema.parse(attempt)
  if (parsed.evidenceHash !== agentProductionAttemptEvidenceHash(parsed)) {
    throw new Error('Agent production attempt evidenceHash does not match its archived evidence')
  }
  if (parsed.archivedBy === 'production-restarted' && (parsed.review.status !== 'failed' || parsed.failure.code !== 'review-failed')) {
    throw new Error('Only failed review attempts may be archived for production restart')
  }
  if (parsed.archivedBy === 'inputs-updated' && parsed.failure.code !== 'inputs-updated') throw new Error('Superseded attempts must record the input change')
  if (parsed.productionRun.attempt !== parsed.productionAttempt) {
    throw new Error('Agent production attempt does not match its production run attempt')
  }
  if (JSON.stringify(parsed.productionRun.assets) !== JSON.stringify(parsed.assets)) {
    throw new Error('Agent production attempt assets do not match its production run')
  }
  if (parsed.review.status !== 'not-started' && !sameStringSet(parsed.review.assetIds, parsed.assets.map((asset) => asset.assetId))) {
    throw new Error('Agent production attempt review must cover every archived asset')
  }
  assertAgentAssetsMatchDelivery(parsed.delivery, parsed.assets)
  if (parsed.productionRun.execution) {
    verifyAgentProductionExecution(parsed.productionRun.execution, parsed.assets, parsed.delivery)
  } else if (deliveryHasExplicitProcessingRoute(parsed.delivery)) {
    throw new Error('Explicit delivery processing routes require production execution evidence')
  }
  return parsed
}

function verifyAgentAssetBytesSync(assets: readonly AgentAssetReference[]): void {
  if (assets.length === 0) throw new Error('At least one produced asset is required')
  if (new Set(assets.map((asset) => asset.assetId)).size !== assets.length) throw new Error('Asset IDs must be unique')
  if (new Set(assets.map((asset) => asset.path)).size !== assets.length) throw new Error('Asset paths must be unique')
  for (const asset of assets) {
    const bytes = readFileSync(asset.path)
    if (sha256(bytes) !== asset.hash) throw new Error('Asset hash does not match file: ' + asset.path)
  }
}

function requiresLegacySkuVerification(phase: unknown, resumePhase: unknown): boolean {
  const effectivePhase = phase === 'awaiting-user' ? resumePhase : phase
  return ['direction-sampling', 'direction-selection', 'production', 'review', 'packaging', 'completed'].includes(String(effectivePhase))
}

const LEGACY_SKU_VERIFICATION_PHASES = new Set(['direction-sampling', 'direction-selection', 'production', 'review', 'packaging'])

function deliveryHasWorkflowSelection(delivery: AgentDeliveryContract | undefined): boolean {
  return Boolean(delivery?.products.some((product) => product.imagePlan.items.some((item) => item.workflowId !== undefined)))
}

function deliveryHasExplicitProcessingRoute(delivery: AgentDeliveryContract | undefined): boolean {
  return Boolean(delivery?.products.some((product) => product.imagePlan.items.some((item) => item.processingRoute !== undefined || item.workflowId !== undefined)))
}

function assertPlatformBoundForWorkflowDelivery(delivery: AgentDeliveryContract | undefined): void {
  if (delivery && !delivery.platform && deliveryHasWorkflowSelection(delivery)) {
    throw new Error('Delivery with an explicit generation workflow requires an explicit platform before signing')
  }
}

function allowedTransition(from: string, to: string, event: string, resumePhase?: string): boolean {
  if (event === 'schema-migrated-v6-to-v8') return from === to && (['intake', 'analysis'].includes(from) || (from === 'awaiting-user' && resumePhase === 'analysis'))
  if (event === 'schema-migrated-v7-to-v8') return from === to && (['intake', 'analysis', 'direction-sampling'].includes(from) || (from === 'awaiting-user' && ['intake', 'analysis', 'direction-sampling'].includes(resumePhase ?? '')))
  if (event === 'schema-migrated-v8-to-v9') return from === to
  if (event === 'schema-migrated-v9-to-v10') return from === to
  if (event === 'schema-migrated-v10-to-v11') return from === to
  if (event === 'schema-migrated-v11-to-v12') return from === to
  if (event === 'schema-migrated-v12-to-v13') return from === to
  if (event === 'schema-migrated-v13-to-v14') return from === to
  if (event === 'task-inputs-updated') return from !== 'completed' && from !== 'production' && ['intake', 'analysis', 'sku-confirmation', 'direction-sampling', 'direction-selection'].includes(to)
  if (event === 'native-questions-resumed') return from === 'awaiting-user' && Boolean(resumePhase) && to === resumePhase
  if (event === 'failed') return to === 'failed' && from !== 'completed' && from !== 'failed'
  if (event === 'products-grouped') return from === 'intake' && to === 'analysis'
  if (event === 'analysis-completed') return from === 'analysis' && to === 'sku-confirmation'
  if (event === 'skus-proposed') return (from === 'sku-confirmation' && to === 'sku-confirmation')
    || (LEGACY_SKU_VERIFICATION_PHASES.has(from) && to === from)
  if (event === 'skus-confirmed') return (from === 'sku-confirmation' && ['sku-confirmation', 'direction-sampling'].includes(to))
    || (LEGACY_SKU_VERIFICATION_PHASES.has(from) && to === from)
  if (event === 'direction-samples-reviewed') return ['direction-sampling', 'direction-selection'].includes(from)
    && ['direction-sampling', 'direction-selection', 'failed'].includes(to)
  if (event === 'direction-overridden') return ['direction-sampling', 'direction-selection'].includes(from) && ['direction-sampling', 'direction-selection'].includes(to)
  if (event === 'delivery-planned') return from === 'direction-selection' && to === 'direction-selection'
  if (event === 'requirements-updated') return from === to && ['intake', 'analysis'].includes(from)
  if (event === 'understanding-recorded') return from === to && from === 'analysis'
  if (event === 'answers-requested') return ['analysis', 'sku-confirmation', 'direction-sampling', 'direction-selection', 'review'].includes(from) && to === 'awaiting-user'
  if (event === 'answers-submitted') return from === 'awaiting-user' && Boolean(resumePhase) && resumePhase !== 'awaiting-user' && to === resumePhase
  if (event === 'reanalysis-requested') return from === 'analysis' && to === 'analysis'
  if (event === 'production-started') return from === 'direction-selection' && to === 'production'
  if (event === 'production-restarted') return from === 'failed' && to === 'production'
  if (event === 'production-completed') return from === 'production' && to === 'review'
  if (event === 'review-completed') return from === 'review' && ['packaging', 'failed'].includes(to)
  if (event === 'readiness-evaluated') return from === 'packaging' && to === 'packaging'
  if (event === 'package-created') return from === 'packaging' && to === 'completed'
  return false
}

export const agentTaskStateSchema = z.object({
  schemaVersion: z.literal(AGENT_TASK_SCHEMA_VERSION),
  revision: nonNegativeInt,
  previousStateHash: sha256Hex.nullable(),
  taskId: nonEmptyString,
  phase: agentTaskPhaseSchema,
  sourceImages: z.array(agentSourceImageSchema).min(1),
  groups: z.array(productGroupSchema),
  analyzedProductIds: z.array(nonEmptyString),
  productAnalyses: z.array(productFactsSchema),
  requirements: userRequirementsSchema.optional(),
  userInput: agentUserInputSchema.optional(),
  predecessorTaskId: nonEmptyString.optional(),
  inputHistory: z.array(z.object({
    revision: nonNegativeInt,
    reason: nonEmptyString,
    snapshot: nonEmptyString,
    hash: sha256Hex,
  }).strict()).optional(),
  pendingNativeQuestions: z.array(blockingQuestionSchema).optional(),
  understanding: productUnderstandingSchema.optional(),
  understandingHistory: z.array(productUnderstandingSchema).default([]),
  understandingRevision: z.number().int().nonnegative().default(0),
  reanalysisRequestedForRevision: z.number().int().nonnegative().optional(),
  categoryProfile: categoryProfileSchema.optional(),
  skuPlans: z.record(z.string(), skuPlanSchema),
  skuLegacyUnverified: z.boolean().optional(),
  directionCandidates: z.record(z.string(), z.array(directionCandidateSchema)),
  directionReviews: z.record(z.string(), z.array(directionSampleReviewSchema)),
  directionSampleEvidence: z.record(z.string(), agentDirectionSampleEvidenceSchema),
  selectedDirections: z.record(z.string(), directionDecisionSchema),
  blockingQuestions: z.array(blockingQuestionSchema),
  answers: z.record(z.string(), nonEmptyString),
  resumePhase: agentResumePhaseSchema.optional(),
  assets: z.array(agentAssetReferenceSchema),
  productionAttempt: positiveInt,
  attempts: z.array(agentProductionAttemptSchema),
  delivery: agentDeliveryContractSchema.optional(),
  deliveryRequestHash: sha256Hex.optional(),
  productionRun: agentProductionRunEvidenceSchema.optional(),
  detailPages: z.array(agentDetailPageEvidenceSchema).optional(),
  polish: agentPolishRecordSchema.optional(),
  stateSignature: sha256Hex.optional(),
  review: agentReviewStateSchema,
  publishReadiness: AgentPublishReadinessSchema.optional(),
  packagePath: nonEmptyString.optional(),
  packageManifest: agentPackageManifestSchema.optional(),
  learningReceipt: agentLearningReceiptSchema.optional(),
  failure: agentTaskFailureSchema.optional(),
  createdAt: nonEmptyString,
  updatedAt: nonEmptyString,
  transitions: z.array(agentTransitionSchema),
}).strict().superRefine((state, context) => {
  for (const [index, entry] of (state.inputHistory ?? []).entries()) {
    if (sha256(entry.snapshot) !== entry.hash || entry.revision >= state.revision) context.addIssue({ code: 'custom', path: ['inputHistory', index], message: 'Invalid superseded input snapshot' })
  }
  if (state.userInput?.facts.some((fact) => !state.groups.some((group) => group.productId === fact.productId))) context.addIssue({ code: 'custom', path: ['userInput', 'facts'], message: 'User facts must belong to a task product' })
  if (state.revision !== state.transitions.length) {
    context.addIssue({ code: 'custom', path: ['revision'], message: 'State revision must match the transition history length' })
  }
  if (state.understandingHistory.length !== state.understandingRevision) {
    context.addIssue({ code: 'custom', path: ['understandingRevision'], message: 'Understanding revision must match the immutable history length' })
  }
  if (state.understanding && state.understandingRevision > 0 && canonicalJson(state.understandingHistory.at(-1)) !== canonicalJson(state.understanding)) {
    context.addIssue({ code: 'custom', path: ['understanding'], message: 'Current understanding must match the latest history entry' })
  }
  if (state.attempts.length !== state.productionAttempt - 1) {
    context.addIssue({ code: 'custom', path: ['attempts'], message: 'Production attempts must contain every failed attempt before the current attempt' })
  }
  for (const [index, attempt] of state.attempts.entries()) {
    if (attempt.productionAttempt !== index + 1) {
      context.addIssue({ code: 'custom', path: ['attempts', index, 'productionAttempt'], message: 'Archived production attempts must be consecutive and immutable' })
    }
    try {
      verifyAgentProductionAttempt(attempt)
    } catch (error) {
      context.addIssue({ code: 'custom', path: ['attempts', index], message: error instanceof Error ? error.message : String(error) })
    }
  }
  if (state.phase === 'production' && state.assets.length > 0) {
    context.addIssue({ code: 'custom', path: ['assets'], message: 'Restarted production must clear prior assets until the new attempt completes' })
  }
  if (state.phase === 'completed' && !state.learningReceipt) {
    context.addIssue({ code: 'custom', path: ['learningReceipt'], message: 'Completed agent tasks require a learning receipt' })
  }
  if (state.phase !== 'completed' && state.learningReceipt) {
    context.addIssue({ code: 'custom', path: ['learningReceipt'], message: 'Only completed agent tasks may carry a learning receipt' })
  }
  if (state.phase === 'completed' && !state.publishReadiness) {
    context.addIssue({ code: 'custom', path: ['publishReadiness'], message: 'Completed agent tasks require a publish readiness receipt' })
  }
  if (!['packaging', 'completed'].includes(state.phase) && state.publishReadiness) {
    context.addIssue({ code: 'custom', path: ['publishReadiness'], message: 'Only packaging or completed agent tasks may carry publish readiness' })
  }
  if (state.revision === 0 && state.previousStateHash !== null) {
    context.addIssue({ code: 'custom', path: ['previousStateHash'], message: 'Initial agent task state cannot reference a previous state' })
  }
  if (state.revision > 0 && state.previousStateHash === null) {
    context.addIssue({ code: 'custom', path: ['previousStateHash'], message: 'Non-initial agent task state must reference the previous state hash' })
  }
  const sourceIds = state.sourceImages.map((image) => image.id)
  if (new Set(sourceIds).size !== sourceIds.length) {
    context.addIssue({ code: 'custom', path: ['sourceImages'], message: 'Source image IDs must be unique' })
  }
  const sourcePaths = state.sourceImages.map((image) => image.path)
  if (new Set(sourcePaths).size !== sourcePaths.length) {
    context.addIssue({ code: 'custom', path: ['sourceImages'], message: 'Source image paths must be unique' })
  }
  const groupIds = state.groups.map((group) => group.id)
  if (new Set(groupIds).size !== groupIds.length) {
    context.addIssue({ code: 'custom', path: ['groups'], message: 'Product group IDs must be unique' })
  }
  const productIds = state.groups.map((group) => group.productId)
  const effectivePhase = state.phase === 'awaiting-user' ? state.resumePhase ?? 'awaiting-user' : state.phase
  if (new Set(productIds).size !== productIds.length) {
    context.addIssue({ code: 'custom', path: ['groups'], message: 'Product IDs must be unique' })
  }
  if (state.groups.length > 0) {
    const assigned = state.groups.flatMap((group) => group.sourceImageIds)
    if (assigned.length !== sourceIds.length || new Set(assigned).size !== assigned.length || assigned.some((id) => !sourceIds.includes(id))) {
      context.addIssue({ code: 'custom', path: ['groups'], message: 'Product groups must partition every source image exactly once' })
    }
    for (const [index, group] of state.groups.entries()) {
      if (!group.sourceImageIds.includes(group.primaryImageId)) {
        context.addIssue({ code: 'custom', path: ['groups', index, 'primaryImageId'], message: 'Primary image must belong to its product group' })
      }
    }
  } else if (state.phase !== 'intake' && state.phase !== 'failed') {
    context.addIssue({ code: 'custom', path: ['groups'], message: 'Product groups are required after intake' })
  }
  if (new Set(state.analyzedProductIds).size !== state.analyzedProductIds.length) {
    context.addIssue({ code: 'custom', path: ['analyzedProductIds'], message: 'Analyzed product IDs must be unique' })
  }
  const requiresProductAnalyses = ['sku-confirmation', 'direction-sampling', 'direction-selection', 'production', 'review', 'packaging', 'completed'].includes(effectivePhase)
  if (requiresProductAnalyses) {
    if (!sameStringSet(state.analyzedProductIds, productIds)) {
      context.addIssue({ code: 'custom', path: ['analyzedProductIds'], message: 'Analysis must cover every product group exactly once' })
    }
    if (!state.categoryProfile) context.addIssue({ code: 'custom', path: ['categoryProfile'], message: 'Analyzed agent tasks require a bound category profile' })
    if (!sameStringSet(state.productAnalyses.map((analysis) => analysis.productId), productIds)) {
      context.addIssue({ code: 'custom', path: ['productAnalyses'], message: 'Product analyses must cover every product group exactly once' })
    }
  } else if (state.phase !== 'failed' && (state.productAnalyses.length > 0 || state.categoryProfile)) {
    context.addIssue({ code: 'custom', path: ['productAnalyses'], message: 'Product analyses are only allowed after analysis completes' })
  }
  if (state.understanding && state.understandingRevision > 0 && state.understanding.answersRevision > Object.keys(state.answers).length) {
    context.addIssue({ code: 'custom', path: ['understanding', 'answersRevision'], message: 'Understanding cannot reference more answers than the task contains' })
  }
  if (state.categoryProfile || state.productAnalyses.length > 0) {
    if (!state.categoryProfile) {
      context.addIssue({ code: 'custom', path: ['categoryProfile'], message: 'Product analyses require a bound category profile' })
    } else {
      try {
        const normalized = normalizeAgentProductAnalyses(state.groups, state.sourceImages, state.categoryProfile, state.productAnalyses)
        if (canonicalJson(normalized.productAnalyses) !== canonicalJson(state.productAnalyses)) {
          context.addIssue({ code: 'custom', path: ['productAnalyses'], message: 'Product analyses must be normalized against their product groups' })
        }
        if (state.understanding && state.understandingRevision > 0 && canonicalJson(productFactsFromUnderstanding(state.understanding, {
          groups: state.groups,
          sourceImages: state.sourceImages,
          ...(state.userInput ? { userInput: state.userInput } : {}),
        }, [], state.answers)) !== canonicalJson(state.productAnalyses)) {
          context.addIssue({ code: 'custom', path: ['understanding'], message: 'Product analyses must match the committed understanding evidence' })
        }
      } catch (error) {
        context.addIssue({ code: 'custom', path: ['productAnalyses'], message: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  for (const [productId, plan] of Object.entries(state.skuPlans)) {
    const group = state.groups.find((item) => item.productId === productId)
    if (!group) context.addIssue({ code: 'custom', path: ['skuPlans', productId], message: 'SKU plan references an unknown product group' })
    if (plan.productId !== productId) context.addIssue({ code: 'custom', path: ['skuPlans', productId, 'productId'], message: 'SKU plan key must match its productId' })
    if (!state.categoryProfile) {
      context.addIssue({ code: 'custom', path: ['skuPlans', productId], message: 'SKU plans require a bound category profile' })
      continue
    }
    const groupSources = group?.sourceImageIds.flatMap((id) => {
      const source = state.sourceImages.find((image) => image.id === id)
      return source ? [source] : []
    }) ?? []
    try {
      // Attribute content policy is judged when a plan is confirmed and again at delivery. It is
      // not re-judged here: a signed plan that was legitimate under the rules of its time must
      // stay readable when the policy is tightened later. Integrity conflicts still fail.
      const conflicts = validateSkuPlan(plan, state.categoryProfile, groupSources)
        .filter((item) => !SKU_ATTRIBUTE_POLICY_CONFLICTS.has(item.code))
      if (conflicts.length > 0) context.addIssue({ code: 'custom', path: ['skuPlans', productId], message: 'SKU plan conflicts: ' + conflicts.map((conflict) => conflict.code).join(', ') })
      if ((plan.status === 'confirmed' || plan.categoryId.length > 0) && !state.categoryProfile.publishSchema.skuClassification.categories.some((category) => category.id === plan.categoryId)) context.addIssue({ code: 'custom', path: ['skuPlans', productId, 'categoryId'], message: 'SKU plan category profile does not match the current task' })
    } catch (error) {
      context.addIssue({ code: 'custom', path: ['skuPlans', productId], message: error instanceof Error ? error.message : String(error) })
    }
  }
  const requiresConfirmedSkus = ['direction-sampling', 'direction-selection', 'production', 'review', 'packaging', 'completed'].includes(effectivePhase)
  if (requiresConfirmedSkus && !state.skuLegacyUnverified && productIds.some((productId) => state.skuPlans[productId]?.status !== 'confirmed')) {
    context.addIssue({ code: 'custom', path: ['skuPlans'], message: 'Every product group requires a confirmed SKU plan after analysis completes' })
  }
  for (const [index, transition] of state.transitions.entries()) {
    // Signed pre-SKU histories used the former analysis -> direction-sampling edge.
    if (state.skuLegacyUnverified && transition.event === 'analysis-completed' && transition.from === 'analysis' && transition.to === 'direction-sampling'
      && !state.transitions.slice(0, index).some((item) => item.event.startsWith('skus-'))) {
      continue
    }
    if (!allowedTransition(transition.from, transition.to, transition.event, transition.resumePhase)) {
      context.addIssue({ code: 'custom', path: ['transitions', index], message: 'Agent task transition is not allowed' })
    }
  }
  if (effectivePhase === 'direction-selection' && productIds.some((productId) => !state.selectedDirections[productId])) {
    context.addIssue({ code: 'custom', path: ['selectedDirections'], message: 'Every product group requires a direction decision before direction selection completes' })
  }
  for (const productId of Object.keys(state.directionCandidates)) {
    if (!productIds.includes(productId)) context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: 'Direction candidates reference an unknown product group' })
  }
  for (const productId of Object.keys(state.directionReviews)) {
    if (!productIds.includes(productId)) context.addIssue({ code: 'custom', path: ['directionReviews', productId], message: 'Direction review references an unknown product group' })
  }
  for (const productId of Object.keys(state.selectedDirections)) {
    if (!productIds.includes(productId)) context.addIssue({ code: 'custom', path: ['selectedDirections', productId], message: 'Direction decision references an unknown product group' })
  }
  for (const productId of Object.keys(state.directionSampleEvidence)) {
    if (!productIds.includes(productId)) context.addIssue({ code: 'custom', path: ['directionSampleEvidence', productId], message: 'Direction sample evidence references an unknown product group' })
  }
  for (const [productId, candidates] of Object.entries(state.directionCandidates)) {
    if (candidates.length !== AGENT_DIRECTION_SAMPLE_COUNT || new Set(candidates.map((candidate) => candidate.id)).size !== AGENT_DIRECTION_SAMPLE_COUNT) {
      context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: 'Exactly three unique direction candidates are required' })
    }
    const analysis = state.productAnalyses.find((item) => item.productId === productId)
    if (!state.categoryProfile || !analysis) {
      context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: 'Direction candidates require bound product analysis and category profile' })
    } else {
      try {
        const expected = buildDirectionCandidates(analysis, state.categoryProfile).candidates
        // Learning hints and the sample record are derived after planning; the
        // pool comparison covers the candidate's planning content only.
        const comparableCandidates = (items: DirectionCandidate[]) => items
          .map((candidate) => Object.fromEntries(Object.entries(candidate).filter(([key]) => !['learningSourceEventIds', 'learningPreferred', 'sampleState'].includes(key))))
          .sort((left, right) => String(left.id).localeCompare(String(right.id)))
        if (canonicalJson(comparableCandidates(candidates)) !== canonicalJson(comparableCandidates(expected))) {
          // Candidates that are not today's pool are admitted only when they are exactly
          // the set this product's verified sample evidence was generated from. The
          // evidence separately binds them to this analysis, profile and source images,
          // so the rule covers AI-planned candidates and tasks signed before the pool's
          // shape changed, and still rejects any planning text edited after sampling.
          const evidence = state.directionSampleEvidence[productId]
          if (!evidence || !directionCandidatesMatchEvidenceHash(evidence.candidatesHash, candidates)) {
            context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: 'Direction candidates must match the bound product analysis and category profile, or be bound to verified sample evidence' })
          }
        }
      } catch (error) {
        context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  for (const [productId, reviews] of Object.entries(state.directionReviews)) {
    if (reviews.length !== AGENT_DIRECTION_SAMPLE_COUNT || new Set(reviews.map((review) => review.candidateId)).size !== AGENT_DIRECTION_SAMPLE_COUNT) {
      context.addIssue({ code: 'custom', path: ['directionReviews', productId], message: 'Exactly three unique direction sample reviews are required' })
    }
    const candidates = state.directionCandidates[productId] ?? []
    if (!sameStringSet(candidates.map((candidate) => candidate.id), reviews.map((review) => review.candidateId))) {
      context.addIssue({ code: 'custom', path: ['directionReviews', productId], message: 'Direction reviews must cover exactly the declared candidate IDs' })
    }
    if (new Set(reviews.map((review) => review.imagePath)).size !== AGENT_DIRECTION_SAMPLE_COUNT || new Set(reviews.map((review) => review.imageHash)).size !== AGENT_DIRECTION_SAMPLE_COUNT) {
      context.addIssue({ code: 'custom', path: ['directionReviews', productId], message: 'Direction samples must reference three distinct real images' })
    }
    if (new Set(reviews.map((review) => review.sampleSetId)).size !== 1) {
      context.addIssue({ code: 'custom', path: ['directionReviews', productId], message: 'Direction samples must belong to one sample set' })
    }
  }
  for (const [productId, reviews] of Object.entries(state.directionReviews)) {
    const evidence = state.directionSampleEvidence[productId]
    const candidates = state.directionCandidates[productId] ?? []
    const group = state.groups.find((item) => item.productId === productId)
    const analysis = state.productAnalyses.find((item) => item.productId === productId)
    if (!evidence || !group || !analysis || !state.categoryProfile) {
      context.addIssue({ code: 'custom', path: ['directionSampleEvidence', productId], message: 'Direction reviews require trusted provider evidence' })
      continue
    }
    const sourceImages = group.sourceImageIds.map((id) => state.sourceImages.find((image) => image.id === id))
    const selectedSourceImageId = evidence.sourceImageId
      ?? (group.sourceImageIds.length === 1 ? group.sourceImageIds[0] : undefined)
    const selectedSource = sourceImages.find((image) => image?.id === selectedSourceImageId)
    if (!selectedSource || !selectedSourceImageId || !group.sourceImageIds.includes(selectedSourceImageId)) {
      context.addIssue({ code: 'custom', path: ['directionSampleEvidence', productId], message: 'Direction sample evidence requires a selected source image from the product group' })
    }
    if (reviews.some((review) => review.scorer.sourceImageHash !== selectedSource?.hash)) {
      context.addIssue({ code: 'custom', path: ['directionSampleEvidence', productId], message: 'Direction sample reviews must be scored against the selected source image' })
    }
    if (evidence.taskId !== state.taskId || evidence.productId !== productId
      || evidence.sampleSetId !== reviews[0]?.sampleSetId
      || stableJson(evidence.sourceImageIds) !== stableJson(group.sourceImageIds)
      || evidence.analysisHash !== sha256(stableJson(analysis))
      || evidence.categoryProfileHash !== sha256(stableJson(state.categoryProfile))
      || !directionCandidatesMatchEvidenceHash(evidence.candidatesHash, candidates)
      || sourceImages.some((image) => !image || evidence.sourceImageHashes[image.id] !== image.hash)
      || stableJson(evidence.executions.map((item) => item.candidateId)) !== stableJson(reviews.map((item) => item.candidateId))
      || evidence.executions.some((execution) => reviews.find((review) => review.candidateId === execution.candidateId)?.imageHash !== execution.outputHash)) {
      context.addIssue({ code: 'custom', path: ['directionSampleEvidence', productId], message: 'Direction sample evidence must match the task, analysis, profile, sources, candidates and reviews' })
    }
    // `sampleState` sits outside the candidates hash, so it is checked against what
    // was actually sampled: a generated record must quote its verified review, and
    // planning-identity evidence cannot leave a candidate claiming it was never sampled.
    for (const candidate of candidates) {
      if (candidate.sampleState?.status !== 'generated') continue
      const review = reviews.find((item) => item.candidateId === candidate.id)
      if (!review || candidate.sampleState.sampleSetId !== review.sampleSetId || candidate.sampleState.imageHash !== review.imageHash) {
        context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: 'Generated direction sample state must match its verified sample review' })
      }
    }
    if (evidence.candidatesHash === sampleCandidatesHash(candidates) && candidates.some((candidate) => candidate.sampleState?.status === 'not-generated')) {
      context.addIssue({ code: 'custom', path: ['directionCandidates', productId], message: 'Sampled direction candidates must record their generated sample state' })
    }
  }
  for (const [productId, decision] of Object.entries(state.selectedDirections)) {
    const candidates = state.directionCandidates[productId] ?? []
    const reviews = state.directionReviews[productId] ?? []
    if (decision.ranking.length !== AGENT_DIRECTION_SAMPLE_COUNT || !sameStringSet(decision.ranking.map((item) => item.candidateId), reviews.map((review) => review.candidateId))) {
      context.addIssue({ code: 'custom', path: ['selectedDirections', productId, 'ranking'], message: 'Direction decision ranking must cover exactly the reviewed candidates' })
    }
    for (const item of decision.ranking) {
      const review = reviews.find((candidateReview) => candidateReview.candidateId === item.candidateId)
      if (!review || item.totalScore !== totalScore(review.scores) || item.passed !== isPassingSample(review.scores)) {
        context.addIssue({ code: 'custom', path: ['selectedDirections', productId, 'ranking'], message: 'Direction decision ranking must match the verified sample reviews' })
      }
    }
    if (decision.status === 'selected') {
      const review = reviews.find((item) => item.candidateId === decision.candidateId)
      if (!decision.candidateId || !decision.selectionMethod || !decision.scores || decision.totalScore === undefined || !candidates.some((candidate) => candidate.id === decision.candidateId) || !review) {
        context.addIssue({ code: 'custom', path: ['selectedDirections', productId], message: 'Selected direction must reference a reviewed candidate with complete decision evidence' })
      } else if (!isPassingSample(review.scores)) {
        context.addIssue({ code: 'custom', path: ['selectedDirections', productId], message: 'Selected direction sample must pass fidelity and score thresholds' })
      } else if (decision.totalScore !== totalScore(review.scores) || (Object.keys(review.scores) as Array<keyof DirectionScores>).some((key) => decision.scores?.[key] !== review.scores[key])) {
        context.addIssue({ code: 'custom', path: ['selectedDirections', productId], message: 'Selected direction scores must match the verified sample review' })
      } else if (decision.selectionMethod === 'automatic-five-dimension-score' || decision.selectionMethod === 'automatic-six-dimension-score') {
        const expectedWinner = reviews.map((item) => ({ candidateId: item.candidateId, totalScore: totalScore(item.scores), passed: isPassingSample(item.scores) }))
          .filter((item) => item.passed)
          .sort((a, b) => b.totalScore - a.totalScore || compareCodeUnits(a.candidateId, b.candidateId))[0]
        if (!expectedWinner || decision.candidateId !== expectedWinner.candidateId) {
          context.addIssue({ code: 'custom', path: ['selectedDirections', productId, 'candidateId'], message: 'Automatic direction selection must choose the highest-scoring passing sample' })
        }
      }
    }
  }
  for (const [index, asset] of state.assets.entries()) {
    if (!productIds.includes(asset.productId)) context.addIssue({ code: 'custom', path: ['assets', index, 'productId'], message: 'Asset references an unknown product group' })
  }
  const assetIds = state.assets.map((asset) => asset.assetId)
  if (['review', 'packaging', 'completed'].includes(effectivePhase) && !state.productionRun) {
    context.addIssue({ code: 'custom', path: ['productionRun'], message: 'Post-production state requires production run evidence' })
  }
  if (state.productionRun) {
    const run = state.productionRun
    if (!['review', 'packaging', 'completed', 'failed'].includes(effectivePhase) && state.phase !== 'failed') {
      context.addIssue({ code: 'custom', path: ['productionRun'], message: 'Production run evidence is only allowed after production completes' })
    }
    if (run.taskId !== state.taskId) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'taskId'], message: 'Production run evidence must belong to the current task' })
    }
    if (JSON.stringify(run.sourceImages) !== JSON.stringify(state.sourceImages)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'sourceImages'], message: 'Production run evidence source images must match the current task' })
    }
    if (JSON.stringify(run.groups) !== JSON.stringify(state.groups)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'groups'], message: 'Production run evidence groups must match the current task' })
    }
    if (canonicalJson(run.productAnalyses) !== canonicalJson(state.productAnalyses)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'productAnalyses'], message: 'Production run evidence product analyses must match the current task' })
    }
    if (canonicalJson(run.categoryProfile) !== canonicalJson(state.categoryProfile)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'categoryProfile'], message: 'Production run evidence category profile must match the current task' })
    }
    if (!sameStringSet(run.productIds, productIds)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'productIds'], message: 'Production run evidence must cover exactly the current product groups' })
    }
    if (!sameStringSet(Object.keys(run.directions), productIds)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'directions'], message: 'Production run evidence must cover exactly the current product groups' })
    }
    for (const productId of productIds) {
      if (run.directions[productId] !== state.selectedDirections[productId]?.candidateId) {
        context.addIssue({ code: 'custom', path: ['productionRun', 'directions', productId], message: 'Production run evidence direction does not match the selected direction' })
      }
    }
    if (JSON.stringify(run.assets) !== JSON.stringify(state.assets)) {
      context.addIssue({ code: 'custom', path: ['productionRun', 'assets'], message: 'Production run evidence assets must match the produced assets exactly' })
    }
  }
  if (new Set(assetIds).size !== assetIds.length) context.addIssue({ code: 'custom', path: ['assets'], message: 'Asset IDs must be unique' })
  if (new Set(state.review.assetIds).size !== state.review.assetIds.length || state.review.assetIds.some((id) => !assetIds.includes(id))) {
    context.addIssue({ code: 'custom', path: ['review', 'assetIds'], message: 'Review asset IDs must be unique produced assets' })
  }
  if ((state.assets.length > 0 || state.review.status !== 'not-started') && !sameStringSet(state.review.assetIds, assetIds)) {
    context.addIssue({ code: 'custom', path: ['review', 'assetIds'], message: 'Review must cover every produced asset exactly once' })
  }
  const detailPlatformBound = Boolean(state.delivery?.platform)
  if (detailPlatformBound) {
    const requiresDetailPages = state.productionRun !== undefined || ['review', 'packaging', 'completed'].includes(effectivePhase)
    if (requiresDetailPages && (!state.detailPages || state.detailPages.length === 0)) {
      context.addIssue({ code: 'custom', path: ['detailPages'], message: 'Platform-bound production requires detail page evidence for every delivery product' })
    }
    if (state.detailPages && state.detailPages.length > 0) {
      const deliveryProductIds = state.delivery!.products.map((product) => product.productId)
      const pageProductIds = state.detailPages.map((page) => page.productId)
      if (new Set(pageProductIds).size !== pageProductIds.length || !sameStringSet(pageProductIds, deliveryProductIds)) {
        context.addIssue({ code: 'custom', path: ['detailPages'], message: 'Detail page evidence must cover every delivery product exactly once' })
      }
      if (new Set(state.detailPages.map((page) => detailPageOutputFileName(page.productId))).size !== state.detailPages.length) {
        context.addIssue({ code: 'custom', path: ['detailPages'], message: 'Detail page file names must be unique after sanitization' })
      }
      if (new Set(state.detailPages.map((page) => page.outputPath)).size !== state.detailPages.length) {
        context.addIssue({ code: 'custom', path: ['detailPages'], message: 'Detail page output paths must be unique per product' })
      }
      const lastProductionCompletedIndex = state.transitions.reduce((found, transition, index) => transition.event === 'production-completed' ? index : found, -1)
      for (const [index, page] of state.detailPages.entries()) {
        try {
          assertAgentDetailPageEvidence(state as unknown as AgentTaskState, page, state.assets)
        } catch (error) {
          context.addIssue({ code: 'custom', path: ['detailPages', index], message: error instanceof Error ? error.message : String(error) })
        }
        if (state.productionRun && lastProductionCompletedIndex >= 0 && page.sourceRevision !== lastProductionCompletedIndex) {
          context.addIssue({ code: 'custom', path: ['detailPages', index, 'sourceRevision'], message: 'Detail page evidence source revision must match the production completion transition' })
        }
        if (state.transitions.at(-1)?.event === 'production-completed' && page.sourceStateHash !== state.previousStateHash) {
          context.addIssue({ code: 'custom', path: ['detailPages', index, 'sourceStateHash'], message: 'Detail page evidence state hash must match the production completion predecessor' })
        }
      }
      if (state.review.status !== 'not-started') {
        const pageReports = state.review.pageReports
        if (!pageReports || pageReports.length !== state.detailPages.length || new Set(pageReports.map((report) => report.productId)).size !== pageReports.length) {
          context.addIssue({ code: 'custom', path: ['review', 'pageReports'], message: 'Review must cover every detail page exactly once' })
        } else {
          for (const report of pageReports) {
            const page = state.detailPages.find((item) => item.productId === report.productId)
            if (!page || report.pageHash !== page.outputHash) {
              context.addIssue({ code: 'custom', path: ['review', 'pageReports'], message: 'Detail page review report must bind the exact page hash: ' + report.productId })
            }
          }
          if (!state.review.assetReports) {
            context.addIssue({ code: 'custom', path: ['review', 'assetReports'], message: 'Review requires one report for every produced asset' })
          } else {
            const statuses = [...state.review.assetReports.map((report) => report.status), ...pageReports.map((report) => report.status)]
            const aggregate = statuses.includes('failed') ? 'failed' : statuses.includes('needs-human') ? 'needs-human' : 'passed'
            if (aggregate !== state.review.status) {
              context.addIssue({ code: 'custom', path: ['review', 'status'], message: 'Aggregate review status must match all asset reports and detail page reports' })
            }
          }
        }
      } else if (state.review.pageReports && state.review.pageReports.length > 0) {
        context.addIssue({ code: 'custom', path: ['review', 'pageReports'], message: 'Detail page review reports are only allowed after review completes' })
      }
    }
  } else {
    if (state.detailPages !== undefined) {
      context.addIssue({ code: 'custom', path: ['detailPages'], message: 'Detail page evidence requires a bound delivery platform' })
    }
    if (state.review.pageReports !== undefined) {
      context.addIssue({ code: 'custom', path: ['review', 'pageReports'], message: 'Detail page review reports require a bound delivery platform' })
    }
  }
  if (['review', 'packaging', 'completed'].includes(effectivePhase)) {
    for (const productId of productIds) {
      if (!state.assets.some((asset) => asset.productId === productId)) {
        context.addIssue({ code: 'custom', path: ['assets'], message: 'Every product group requires at least one produced asset before review' })
      }
    }
  }
  if (['packaging', 'completed'].includes(effectivePhase) && state.review.status !== 'passed') {
    context.addIssue({ code: 'custom', path: ['review'], message: 'Packaging requires a passed review record' })
  }
  if (state.phase === 'awaiting-user') {
    if (state.blockingQuestions.length === 0 || !state.resumePhase) {
      context.addIssue({ code: 'custom', path: ['blockingQuestions'], message: 'Awaiting-user state requires blocking questions and a resume phase' })
    }
  } else if (state.blockingQuestions.length > 0) {
    context.addIssue({ code: 'custom', path: ['blockingQuestions'], message: 'Blocking questions are only allowed while awaiting user answers' })
  }
  if (state.phase === 'completed' && !state.packagePath) {
    context.addIssue({ code: 'custom', path: ['packagePath'], message: 'Completed state requires a package path' })
  }
  if (state.packageManifest && state.phase !== 'completed') {
    context.addIssue({ code: 'custom', path: ['packageManifest'], message: 'Package manifest is only allowed in completed state' })
  }
  if (state.phase === 'completed') {
    if (!state.packageManifest) {
      context.addIssue({ code: 'custom', path: ['packageManifest'], message: 'Completed state requires a verified package manifest' })
    } else {
      if (state.packageManifest.taskId !== state.taskId) context.addIssue({ code: 'custom', path: ['packageManifest', 'taskId'], message: 'Package manifest must belong to the current task' })
      if (state.packageManifest.packagePath !== state.packagePath) context.addIssue({ code: 'custom', path: ['packageManifest', 'packagePath'], message: 'Package manifest path must match the completed package path' })
      if (!sameStringSet(state.packageManifest.productIds, productIds)) context.addIssue({ code: 'custom', path: ['packageManifest', 'productIds'], message: 'Package manifest must cover exactly the current product groups' })
      if (JSON.stringify(state.packageManifest.assets) !== JSON.stringify(state.assets)) context.addIssue({ code: 'custom', path: ['packageManifest', 'assets'], message: 'Package manifest assets must match the produced assets exactly' })
      if (state.packageManifest.reviewStatus !== state.review.status) context.addIssue({ code: 'custom', path: ['packageManifest', 'reviewStatus'], message: 'Package manifest review status must match the current review' })
    }
  }
  if (state.phase === 'failed' && !state.failure) {
    context.addIssue({ code: 'custom', path: ['failure'], message: 'Failed state requires failure details' })
  }
  if (['production', 'review', 'packaging', 'completed'].includes(effectivePhase)) {
    for (const productId of productIds) {
      if (state.selectedDirections[productId]?.status !== 'selected') {
        context.addIssue({ code: 'custom', path: ['selectedDirections', productId], message: 'Every product group requires a selected direction before production' })
      }
    }
  }
  if (state.transitions.length === 0) {
    if (state.phase !== 'intake') context.addIssue({ code: 'custom', path: ['transitions'], message: 'Non-intake state requires transition history' })
  } else {
    if (state.transitions[0]?.from !== 'intake') context.addIssue({ code: 'custom', path: ['transitions'], message: 'Transition history must start at intake' })
    for (const [index, transition] of state.transitions.entries()) {
      if (index > 0 && transition.from !== state.transitions[index - 1]?.to) {
        context.addIssue({ code: 'custom', path: ['transitions', index], message: 'Transition history must be continuous' })
      }
      // Preserve signed pre-SKU histories when explicitly migrating v9 state.
      if (state.skuLegacyUnverified && transition.event === 'analysis-completed' && transition.from === 'analysis' && transition.to === 'direction-sampling'
        && !state.transitions.slice(0, index).some((item) => item.event.startsWith('skus-'))) {
        continue
      }
      if (!allowedTransition(transition.from, transition.to, transition.event, transition.resumePhase)) {
        context.addIssue({ code: 'custom', path: ['transitions', index], message: 'Transition history contains an invalid phase edge' })
      }
    }
    if (state.transitions[state.transitions.length - 1]?.to !== state.phase) {
      context.addIssue({ code: 'custom', path: ['transitions'], message: 'Current phase must match the last transition' })
    }
  }
})

export type AgentWorkPhase = z.infer<typeof agentWorkPhaseSchema>
export type AgentResumePhase = z.infer<typeof agentResumePhaseSchema>
export type AgentTaskPhase = z.infer<typeof agentTaskPhaseSchema>
export type AgentSourceImage = z.infer<typeof agentSourceImageSchema>
export type VerifiedAgentSourceImages = readonly AgentSourceImage[] & { readonly [verifiedSourceImagesBrand]: true }
export type ProductGroup = z.infer<typeof productGroupSchema>
export type BlockingQuestion = z.infer<typeof blockingQuestionSchema>
export type DirectionScores = z.infer<typeof directionScoresSchema>
export type DirectionSampleReview = z.infer<typeof directionSampleReviewSchema>
export type DirectionDecision = z.infer<typeof directionDecisionSchema>
export type AgentAssetReference = z.infer<typeof agentAssetReferenceSchema>
export type AgentReviewState = z.infer<typeof agentReviewStateSchema>
export type AgentTransition = z.infer<typeof agentTransitionSchema>
export type AgentTaskState = z.infer<typeof agentTaskStateSchema> & { readonly [taskStateBrand]: true }

export interface AgentDirectionSampleRoundHistory {
  readonly rounds: number
  readonly legacyAmbiguous: boolean
}

/** Counts only rounds that can be attributed to a product without guessing. */
export function getAgentDirectionSampleRoundHistory(state: AgentTaskState, productId: string): AgentDirectionSampleRoundHistory {
  const inputBoundary = state.transitions.reduce((last, transition, index) => transition.event === 'task-inputs-updated' && transition.to !== 'direction-selection' ? index : last, -1)
  const sampleTransitions = state.transitions.slice(inputBoundary + 1).filter((transition) => transition.event === 'direction-samples-reviewed')
  const legacyAmbiguous = state.groups.length > 1 && sampleTransitions.some((transition) => transition.productId === undefined)
  const rounds = sampleTransitions.filter((transition) => transition.productId === productId
    || (transition.productId === undefined && state.groups.length === 1 && state.groups[0]?.productId === productId)).length
  return { rounds, legacyAmbiguous }
}

export type VerifiedDirectionSampleReviews = readonly DirectionSampleReview[] & { readonly [verifiedReviewsBrand]: true }
export type VerifiedAgentAssetReferences = readonly AgentAssetReference[] & { readonly [verifiedAssetsBrand]: true }
export type VerifiedAgentProductionRun = Readonly<{
  taskId: string
  attempt: number
  productIds: readonly string[]
  directions: Readonly<Record<string, string>>
  sourceImages: VerifiedAgentSourceImages
  groups: readonly ProductGroup[]
  productAnalyses: readonly ProductFacts[]
  categoryProfile: CategoryProfile
  assets: VerifiedAgentAssetReferences
  execution?: AgentProductionExecution
  polish?: AgentPolishRecord
  [verifiedProductionRunBrand]: true
}>

export interface AgentProductionContext {
  readonly taskId: string
  readonly productionAttempt: number
  readonly sourceImages: VerifiedAgentSourceImages
  readonly groups: readonly ProductGroup[]
  readonly productAnalyses: readonly ProductFacts[]
  readonly categoryProfile: CategoryProfile
  readonly selectedDirections: Readonly<Record<string, DirectionDecision>>
  readonly delivery?: AgentDeliveryContract | undefined
}

export interface AgentProductionOutput {
  readonly assets: readonly AgentAssetReference[]
  readonly execution?: AgentProductionExecution | undefined
  readonly polish?: AgentPolishRecord | undefined
}

export type AgentAssetProducer = (context: AgentProductionContext) => Promise<AgentAssetReference[] | AgentProductionOutput> | AgentAssetReference[] | AgentProductionOutput

export interface CreateAgentTaskInput {
  sourceImages: AgentSourceImage[]
  now?: string | undefined
  storageKey?: Uint8Array | string | undefined
}

export interface CreateAgentTaskFromVerifiedSourceImagesInput {
  sourceImages: VerifiedAgentSourceImages
  now?: string | undefined
  storageKey?: Uint8Array | string | undefined
}

export interface IntakeVerifiedSourceImagesOptions {
  readonly allowedSourceRoots?: readonly string[] | undefined
}

export interface TransitionAgentTaskOptions {
  readonly storageKey?: Uint8Array | string | undefined
  /** Exact custom answers the native host UI returned for the currently asked questions; never sourced from model tool arguments. */
  readonly trustedHostCustomAnswers?: Readonly<Record<string, string>> | undefined
}

export interface RestoreAgentTaskStateOptions {
  readonly storageKey: Uint8Array | string
  readonly minimumRevision: number
}

export interface MigrateAgentTaskStateFromV6Options {
  readonly storageKey: Uint8Array | string
  readonly baseStateHash: string
  readonly now?: string | undefined
}

export interface MigrateAgentTaskStateFromV7Options {
  readonly storageKey: Uint8Array | string
  readonly baseStateHash: string
  readonly now?: string | undefined
}

export function assertTrustedAgentTaskState(state: unknown): asserts state is AgentTaskState {
  if (typeof state !== 'object' || state === null || !trustedTaskStates.has(state)) {
    throw new Error('Agent task state must be created or restored through the trusted API')
  }
}

function assertTrustedTaskState(state: unknown): asserts state is AgentTaskState {
  if (typeof state !== 'object' || state === null || !trustedTaskStates.has(state)) {
    throw new Error('Agent task state must be created or restored through the trusted API')
  }
}

function parseTrustedTaskState(state: unknown): AgentTaskState {
  assertTrustedTaskState(state)
  const parsed = agentTaskStateSchema.parse(state) as AgentTaskState
  verifiedSourceImages.add(parsed.sourceImages)
  return parsed
}

function assertVerifiedDirectionSampleReviews(reviews: unknown): asserts reviews is VerifiedDirectionSampleReviews {
  if (!Array.isArray(reviews) || !verifiedSampleReviews.has(reviews)) {
    throw new Error('Direction samples must be verified against real image files before selection')
  }
}

function assertVerifiedAgentAssetReferences(assets: unknown): asserts assets is VerifiedAgentAssetReferences {
  if (!Array.isArray(assets) || !verifiedAssetReferences.has(assets)) {
    throw new Error('Assets must be verified against real image files before production can complete')
  }
}

function assertVerifiedAgentProductionRun(run: unknown): asserts run is VerifiedAgentProductionRun {
  if (typeof run !== 'object' || run === null || !verifiedProductionRuns.has(run)) {
    throw new Error('Production must complete through a verified agent production run')
  }
}

function assertVerifiedAgentSourceImages(images: unknown): asserts images is VerifiedAgentSourceImages {
  if (!Array.isArray(images) || !verifiedSourceImages.has(images)) {
    throw new Error('Source images must be verified against real image files before task creation')
  }
}

export async function verifySourceImages(sourceImages: AgentSourceImage[]): Promise<VerifiedAgentSourceImages> {
  const parsed = sourceImages.map((image) => agentSourceImageSchema.parse(image))
  if (parsed.length === 0) throw new Error('Agent task requires at least one source image')
  if (new Set(parsed.map((image) => image.id)).size !== parsed.length) throw new Error('Source image IDs must be unique')
  if (new Set(parsed.map((image) => image.path)).size !== parsed.length) throw new Error('Source image paths must be unique')
  await Promise.all(parsed.map(async (image) => {
    const bytes = await readFile(image.path)
    if (sha256(bytes) !== image.hash) throw new Error('Source image hash does not match file: ' + image.path)
    const metadata = await inspectImageBytes({ dataBase64: bytes.toString('base64') })
    if (metadata.width !== image.width || metadata.height !== image.height) throw new Error('Source image dimensions do not match file: ' + image.path)
  }))
  const verified = deepFreeze([...parsed]) as unknown as VerifiedAgentSourceImages
  verifiedSourceImages.add(verified)
  return verified
}

export interface AgentSourceImageInput {
  readonly id: string
  readonly path: string
}

const agentSourceImageInputSchema = z.object({
  id: z.string().trim().min(1),
  path: z.string().min(1).refine((value) => value.trim().length > 0, 'Path must not be blank'),
}).strict()

function assertPathWithinRoots(path: string, roots: readonly string[]): void {
  const allowed = roots.some((root) => {
    const rel = relative(root, path)
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
  })
  if (!allowed) throw new Error('Source image path is outside the allowed source roots: ' + path)
}

/** Reads and brands source images in one root-bounded flow, binding canonical paths to the bytes read. */
export async function intakeVerifiedSourceImages(
  sourceImages: readonly AgentSourceImageInput[],
  options: IntakeVerifiedSourceImagesOptions = {},
): Promise<VerifiedAgentSourceImages> {
  const parsed = z.array(agentSourceImageInputSchema).min(1).parse(sourceImages)
  if (new Set(parsed.map((image) => image.id)).size !== parsed.length) throw new Error('Source image IDs must be unique')
  const roots = options.allowedSourceRoots === undefined
    ? undefined
    : await Promise.all(options.allowedSourceRoots.map((root) => realpath(root)))
  const canonicalPaths = new Set<string>()
  const verified: AgentSourceImage[] = []
  for (const image of parsed) {
    const canonicalPath = await realpath(image.path)
    if (roots !== undefined) assertPathWithinRoots(canonicalPath, roots)
    if (canonicalPaths.has(canonicalPath)) throw new Error('Source image paths must be unique')
    canonicalPaths.add(canonicalPath)
    const handle = await open(canonicalPath, 'r')
    let bytes: Buffer
    try {
      bytes = await handle.readFile()
    } finally {
      await handle.close()
    }
    const canonicalAfterRead = await realpath(image.path)
    const canonicalTargetAfterRead = await realpath(canonicalPath)
    if (canonicalAfterRead !== canonicalPath || canonicalTargetAfterRead !== canonicalPath) {
      throw new Error('Source image path changed while it was being read: ' + image.path)
    }
    if (roots !== undefined) assertPathWithinRoots(canonicalAfterRead, roots)
    const metadata = await inspectImageBytes({ dataBase64: bytes.toString('base64') })
    if (!metadata.width || !metadata.height) throw new Error('Source image dimensions could not be read: ' + canonicalPath)
    verified.push({
      id: image.id,
      path: canonicalPath,
      hash: sha256(bytes),
      width: metadata.width,
      height: metadata.height,
    })
  }
  const branded = deepFreeze(verified) as unknown as VerifiedAgentSourceImages
  verifiedSourceImages.add(branded)
  return branded
}

export async function createAgentTaskState(input: CreateAgentTaskInput): Promise<AgentTaskState> {
  const sourceImages = await verifySourceImages(input.sourceImages)
  return createAgentTaskStateFromVerifiedSourceImages({ ...input, sourceImages })
}

export function createAgentTaskStateFromVerifiedSourceImages(
  input: CreateAgentTaskFromVerifiedSourceImagesInput,
): AgentTaskState {
  assertVerifiedAgentSourceImages(input.sourceImages)
  const sourceImages = input.sourceImages
  if (Object.hasOwn(input as object, 'taskId')) {
    throw new Error('Task ID does not match the verified source image identity: caller-controlled task IDs are not accepted')
  }
  const taskId = createAgentTaskId(sourceImages)
  const createdAt = input.now ?? new Date().toISOString()
  const state = agentTaskStateSchema.parse({
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    revision: 0,
    previousStateHash: null,
    taskId,
    phase: 'intake',
    sourceImages,
    groups: [],
    analyzedProductIds: [],
    productAnalyses: [],
    understandingHistory: [],
    understandingRevision: 0,
    directionCandidates: {},
    directionReviews: {},
    directionSampleEvidence: {},
    skuPlans: {},
    selectedDirections: {},
    blockingQuestions: [],
    answers: {},
    assets: [],
    productionAttempt: 1,
    attempts: [],
    review: { status: 'not-started', assetIds: [] },
    createdAt,
    updatedAt: createdAt,
    transitions: [],
  })
  const trusted = input.storageKey
    ? deepFreeze(agentTaskStateSchema.parse({ ...state, stateSignature: signAgentTaskState(state, input.storageKey) })) as AgentTaskState
    : deepFreeze(state) as AgentTaskState
  verifiedSourceImages.add(trusted.sourceImages)
  trustedTaskStates.add(trusted)
  return trusted
}

export async function verifyDirectionSampleReviews(
  reviews: readonly DirectionSampleReview[],
  options: { expectedSampleSetId?: string | undefined; sourceImage?: AgentSourceImage | undefined; candidates?: readonly DirectionCandidate[] | undefined } = {},
): Promise<VerifiedDirectionSampleReviews> {
  const parsed = reviews.map((review) => directionSampleReviewSchema.parse(review))
  if (!options.sourceImage || !options.candidates) {
    throw new Error('Deterministic direction sample scores require source image and candidate binding')
  }
  if (parsed.length !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Exactly three real direction samples are required')
  if (new Set(parsed.map((review) => review.candidateId)).size !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Direction sample candidate IDs must be unique')
  if (new Set(parsed.map((review) => review.imagePath)).size !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Direction samples must reference three distinct real image paths')
  if (new Set(parsed.map((review) => review.imageHash)).size !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Direction samples must reference three distinct image hashes')
  if (new Set(parsed.map((review) => review.sampleSetId)).size !== 1) throw new Error('Direction samples must belong to one sample set')
  if (options.expectedSampleSetId && parsed[0]!.sampleSetId !== options.expectedSampleSetId) throw new Error('Direction sample set does not match the expected sample set')
  const pixelHashes = await Promise.all(parsed.map(async (review) => {
    const bytes = await readFile(review.imagePath)
    if (sha256(bytes) !== review.imageHash) throw new Error('Direction sample hash does not match file: ' + review.imagePath)
    const metadata = await inspectImageBytes({ dataBase64: bytes.toString('base64') })
    if (metadata.width !== review.width || metadata.height !== review.height) throw new Error('Direction sample dimensions do not match file: ' + review.imagePath)
    {
      const candidate = options.candidates!.find((item) => item.id === review.candidateId)
      if (!candidate) throw new Error('Scored direction sample references an unknown candidate: ' + review.candidateId)
      await verifyAgentDirectionSampleScorerMetadata({ scores: review.scores, issues: review.issues, scorer: review.scorer }, {
        candidate,
        sourceImage: options.sourceImage!,
        imagePath: review.imagePath,
        imageHash: review.imageHash,
        width: review.width,
        height: review.height,
      })
    }
    return computeAgentDirectionSamplePixelHash(bytes, review.width, review.height)
  }))
  if (new Set(pixelHashes).size !== pixelHashes.length) {
    throw new Error('Direction samples must reference three distinct decoded pixel images')
  }
  const verified = deepFreeze([...parsed]) as unknown as VerifiedDirectionSampleReviews
  verifiedSampleReviews.add(verified)
  verifiedSampleReviewBindings.set(verified, {
    ...(options.sourceImage ? { sourceImageHash: options.sourceImage.hash } : {}),
    candidateIds: parsed.map((review) => review.candidateId),
  })
  return verified
}

export async function verifyAgentAssetReferences(assets: readonly AgentAssetReference[]): Promise<VerifiedAgentAssetReferences> {
  const wasVerified = verifiedAssetReferences.has(assets)
  const parsed = assets.map((asset) => agentAssetReferenceSchema.parse(asset))
  if (parsed.length === 0) throw new Error('At least one produced asset is required')
  if (new Set(parsed.map((asset) => asset.assetId)).size !== parsed.length) throw new Error('Asset IDs must be unique')
  if (new Set(parsed.map((asset) => asset.path)).size !== parsed.length) throw new Error('Asset paths must be unique')
  await Promise.all(parsed.map(async (asset) => {
    const bytes = await readFile(asset.path)
    if (sha256(bytes) !== asset.hash) throw new Error('Asset hash does not match file: ' + asset.path)
    const metadata = await inspectImageBytes({ dataBase64: bytes.toString('base64') })
    if (metadata.width !== asset.width || metadata.height !== asset.height) throw new Error('Asset dimensions do not match file: ' + asset.path)
  }))
  if (wasVerified) return assets as unknown as VerifiedAgentAssetReferences
  const verified = deepFreeze([...parsed]) as unknown as VerifiedAgentAssetReferences
  verifiedAssetReferences.add(verified)
  return verified
}

/**
 * Trusted producer boundary for production evidence. The caller injects the real
 * local/ComfyUI/cloud producer; the state machine binds its verified outputs to
 * this task, its product groups and the selected directions before accepting them.
 */
export async function runAgentProduction(
  state: AgentTaskState,
  producer: AgentAssetProducer,
  execution?: AgentProductionExecution,
  discardUnverified?: (
    assets: readonly AgentAssetReference[],
    taskId: string,
    productionAttempt: number,
  ) => Promise<void> | void,
): Promise<VerifiedAgentProductionRun> {
  const current = parseTrustedTaskState(state)
  if (current.phase !== 'production') throw new Error('Production assets can only be produced during the production phase')
  if (current.groups.length === 0 || current.groups.some((group) => current.selectedDirections[group.productId]?.status !== 'selected')) throw new Error('Every product group requires a selected direction before production')
  const context: AgentProductionContext = deepFreeze({
    taskId: current.taskId,
    productionAttempt: current.productionAttempt,
    sourceImages: current.sourceImages as unknown as VerifiedAgentSourceImages,
    groups: current.groups,
    productAnalyses: current.productAnalyses,
    categoryProfile: current.categoryProfile!,
    selectedDirections: current.selectedDirections,
    ...(current.delivery ? { delivery: current.delivery } : {}),
  })
  const produced = await producer(context)
  try {
    const assets = await verifyAgentAssetReferences(Array.isArray(produced) ? produced : produced.assets)
    const polish = Array.isArray(produced) || produced.polish === undefined
      ? undefined
      : agentPolishRecordSchema.parse(produced.polish)
    const productionExecution = Array.isArray(produced) ? execution : produced.execution ?? execution
    if (!productionExecution && deliveryHasExplicitProcessingRoute(current.delivery)) {
      throw new Error('Explicit delivery processing routes require production execution evidence')
    }
    const verifiedExecution = productionExecution ? verifyAgentProductionExecution(productionExecution, assets, current.delivery) : undefined
    assertAgentAssetsMatchDelivery(current.delivery, assets)
    for (const group of current.groups) {
      if (!assets.some((asset) => asset.productId === group.productId)) throw new Error('Production did not produce an asset for product group: ' + group.productId)
    }
    const directions = Object.fromEntries(current.groups.map((group) => [group.productId, current.selectedDirections[group.productId]!.candidateId!]))
    const evidence = {
      taskId: current.taskId,
      attempt: current.productionAttempt,
      productIds: current.groups.map((group) => group.productId),
      directions,
      sourceImages: current.sourceImages as unknown as VerifiedAgentSourceImages,
      groups: current.groups,
      productAnalyses: current.productAnalyses,
      categoryProfile: current.categoryProfile!,
      assets,
      ...(verifiedExecution ? { execution: verifiedExecution } : {}),
      ...(polish ? { polish } : {}),
    }
    const run = deepFreeze(evidence) as unknown as VerifiedAgentProductionRun
    verifiedProductionRuns.add(run)
    return run
  } catch (error) {
    if (discardUnverified) {
      try {
        await discardUnverified(Array.isArray(produced) ? produced : produced.assets, current.taskId, current.productionAttempt)
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Unverified production output cleanup failed')
      }
    }
    throw error
  }
}

export type AutomaticDirectionSelection =
  | { status: 'selected'; decision: DirectionDecision & { status: 'selected'; candidateId: string; totalScore: number; scores: DirectionScores } }
  | { status: 'blocked'; decision: DirectionDecision & { status: 'blocked' } }

/** Selects only from three verified real samples; missing or failed evidence blocks production. */
export function selectDirectionFromRealSamples(candidates: DirectionCandidate[], reviews: VerifiedDirectionSampleReviews): AutomaticDirectionSelection {
  assertVerifiedDirectionSampleReviews(reviews)
  if (candidates.length !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Exactly three complete direction candidates are required')
  const candidateIds = candidates.map((candidate) => candidate.id)
  if (new Set(candidateIds).size !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Direction candidate IDs must be unique')
  if (reviews.length !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Exactly three real direction samples are required')
  const reviewIds = reviews.map((review) => review.candidateId)
  if (new Set(reviewIds).size !== AGENT_DIRECTION_SAMPLE_COUNT || reviewIds.some((id) => !candidateIds.includes(id))) {
    throw new Error('Each complete direction candidate must have exactly one real sample review')
  }
  const ranked = reviews.map((review) => {
    const scores = directionScoresSchema.parse(review.scores)
    return { candidateId: review.candidateId, scores, totalScore: totalScore(scores), passed: isPassingSample(scores) }
  }).sort((a, b) => b.totalScore - a.totalScore || compareCodeUnits(a.candidateId, b.candidateId))
  const winner = ranked.find((item) => item.passed)
  const ranking = ranked.map(({ candidateId, totalScore: score, passed }) => ({ candidateId, totalScore: score, passed }))
  if (!winner) {
    const failureSummary = ranked.map((item) => {
      const candidate = candidates.find((candidate) => candidate.id === item.candidateId)
      const label = candidate && candidate.directionId !== item.candidateId
        ? candidate.directionId + ' (' + item.candidateId + ')'
        : item.candidateId
      return label + ': ' + formatDirectionSampleDimensionFailures(item.scores)
    }).join('; ')
    return {
      status: 'blocked',
      decision: {
        status: 'blocked',
        reason: 'No direction sample passed the dimension thresholds; production is blocked. Failed dimensions: '
          + failureSummary + '. Thresholds: ' + directionThresholdSummary(),
        ranking,
      },
    }
  }
  return {
    status: 'selected',
    decision: {
      status: 'selected',
      candidateId: winner.candidateId,
      selectionMethod: winner.scores.realism === undefined ? 'automatic-five-dimension-score' : 'automatic-six-dimension-score',
      reason: 'Highest total score among samples that passed product-fidelity and all-dimension thresholds',
      totalScore: winner.totalScore,
      scores: winner.scores,
      ranking,
    },
  }
}

export type AgentTaskEvent =
  | { type: 'task-inputs-updated'; requirements?: UserRequirements; userInput?: AgentUserInput; groups?: ProductGroup[]; predecessorTaskId?: string; invalidate: 'analysis' | 'skus' | 'delivery' | 'assets'; reason: string }
  | { type: 'native-questions-resumed' }
  | { type: 'products-grouped'; groups: ProductGroup[] }
  | { type: 'requirements-updated'; requirements: UserRequirements }
  | { type: 'understanding-recorded'; understanding: ProductUnderstanding }
  | { type: 'reanalysis-requested'; expectedUnderstandingHash: string }
  | { type: 'analysis-completed'; categoryProfile: CategoryProfile; productAnalyses: ProductFacts[]; understanding?: ProductUnderstanding; requirements?: UserRequirements }
  | { type: 'skus-proposed'; productId: string; plan: SkuPlan }
  | { type: 'skus-confirmed'; productId: string; plan: SkuPlan }
  | { type: 'direction-samples-reviewed'; productId: string; candidates: DirectionCandidate[]; reviews: VerifiedDirectionSampleReviews; evidence: VerifiedAgentDirectionSampleEvidence }
  | { type: 'direction-overridden'; productId: string; candidateId: string; reason: string }
  | { type: 'delivery-planned'; delivery: AgentDeliveryContract; requestHash?: string }
  | { type: 'answers-requested'; questions: BlockingQuestion[]; resumePhase: AgentResumePhase }
  | { type: 'answers-submitted'; answers: Record<string, string> }
  | { type: 'production-started' }
  | { type: 'production-restarted' }
  | { type: 'production-completed'; productionRun: VerifiedAgentProductionRun; detailPages?: AgentDetailPageEvidence[] }
  | { type: 'review-completed'; status: 'passed' | 'failed' | 'needs-human'; reason?: string; assetReports?: z.infer<typeof agentAssetReviewReportSchema>[]; pageReports?: AgentDetailPageReviewReport[]; checkedAt?: string; reviewer?: 'local-rules' | 'vision-ai' | 'human' }
  | { type: 'readiness-evaluated'; readiness: AgentPublishReadiness }
  | { type: 'package-created'; manifest: VerifiedAgentPackageManifest; learningReceipt: AgentLearningReceipt }
  | { type: 'failed'; code: string; message: string }

function agentPublishReadinessInput(state: AgentTaskState, now: string): Parameters<typeof buildAgentPublishReadiness>[0] {
  if (!state.delivery) throw new Error('Publish readiness requires a frozen delivery plan')
  if (!state.categoryProfile) throw new Error('Publish readiness requires a bound category profile')
  if (state.review.status === 'not-started') throw new Error('Publish readiness requires a completed review')
  return {
    delivery: state.delivery,
    categoryProfile: state.categoryProfile,
    review: {
      status: state.review.status,
      ...(state.review.assetReports ? { assetReports: state.review.assetReports } : {}),
      ...(state.review.pageReports ? { pageReports: state.review.pageReports } : {}),
    },
    productionAttempt: state.productionAttempt,
    assetHashes: Object.fromEntries(state.assets.map((asset) => [asset.assetId, asset.hash])),
    ...(state.detailPages ? { detailPages: state.detailPages } : {}),
    now,
  }
}

export function assertPublishReadyForPackaging(state: AgentTaskState): void {
  if (!state.publishReadiness) throw new Error('Packaging requires an evaluated publish readiness receipt')
  if (state.publishReadiness.status !== 'publish-ready') throw new Error('Packaging requires publish-ready status')
  verifyAgentPublishReadiness(state.publishReadiness, agentPublishReadinessInput(state, state.publishReadiness.evaluatedAt))
}

function assertTransitionAllowed(state: AgentTaskState, event: AgentTaskEvent): void {
  const terminal = state.phase === 'completed' || (state.phase === 'failed' && !['production-restarted', 'task-inputs-updated'].includes(event.type))
  if (terminal) throw new Error('Cannot transition a terminal agent task')
  switch (event.type) {
    case 'task-inputs-updated':
      if (state.phase === 'production') throw new Error('Cannot change inputs while production is active')
      if (event.requirements?.preferredStyleId && !getStyle(event.requirements.preferredStyleId)) throw new Error('Unknown preferred style id: ' + event.requirements.preferredStyleId)
      break
    case 'native-questions-resumed':
      if (state.phase !== 'awaiting-user' || !state.resumePhase) throw new Error('No legacy question wait to resume')
      break
    case 'products-grouped':
      if (state.phase !== 'intake') throw new Error('Products can only be grouped during intake')
      break
    case 'analysis-completed':
      if (state.phase !== 'analysis') throw new Error('Analysis can only complete after product grouping')
      break
    case 'requirements-updated':
      if (!['intake', 'analysis'].includes(state.phase)) throw new Error('Requirements can only be updated before product analysis')
      if (state.understanding) throw new Error('Requirements cannot replace committed understanding evidence')
      if (!event.requirements.authorization.privacyAcknowledged && !event.requirements.authorization.cloudProcessing) {
        throw new Error('Requirements must acknowledge the local-only or authorized cloud processing choice')
      }
      break
    case 'understanding-recorded':
      if (state.phase !== 'analysis') throw new Error('Understanding can only be recorded during analysis')
      if (state.understanding && (state.understanding.answersRevision === Object.keys(state.answers).length
        || state.reanalysisRequestedForRevision !== state.revision)) {
        throw new Error('Understanding replacement requires new answers and explicit current-revision reanalysis')
      }
      if (state.understandingHistory.length > 0 && state.reanalysisRequestedForRevision !== state.revision) {
        throw new Error('Understanding history requires explicit current-revision reanalysis')
      }
      if (state.understandingHistory.length > 1 && state.understandingHistory.at(-1)!.answersRevision <= state.understandingHistory.at(-2)!.answersRevision) {
        throw new Error('Each understanding history entry must follow new explicit answers')
      }
      break
    case 'reanalysis-requested':
      if (state.phase !== 'analysis') throw new Error('Reanalysis can only be requested during analysis')
      if (!state.understanding) throw new Error('Reanalysis requires prior understanding evidence')
      if (state.blockingQuestions.length > 0) throw new Error('Answer blocking questions before requesting reanalysis')
      if (state.understanding.answersRevision === Object.keys(state.answers).length) throw new Error('Reanalysis requires new explicit user answers')
      if (state.reanalysisRequestedForRevision === state.revision) throw new Error('Reanalysis has already been requested for this revision')
      break
    case 'skus-proposed':
    case 'skus-confirmed': {
      const legacyVerification = state.skuLegacyUnverified === true && LEGACY_SKU_VERIFICATION_PHASES.has(state.phase)
      const confirmedProposalReplay = event.type === 'skus-proposed'
        && (state.phase === 'direction-sampling' || legacyVerification)
        && state.skuPlans[event.productId]?.status === 'confirmed'
        && state.skuPlans[event.productId]?.proposedHash === event.plan.proposedHash
      if (state.phase !== 'sku-confirmation' && !confirmedProposalReplay && !legacyVerification) throw new Error('SKU plans can only be proposed or confirmed during SKU confirmation')
      break
    }
    case 'direction-samples-reviewed': {
      assertConfirmedSkuPlans(state)
      // A blocked draw may be repeated: the selection phase it landed in accepts a new set.
      const blockedRetry = state.phase === 'direction-selection' && state.selectedDirections[event.productId]?.status === 'blocked'
      if (state.phase !== 'direction-sampling' && !blockedRetry) throw new Error('Directions can only be selected after real sample generation')
      break
    }
    case 'direction-overridden':
      assertConfirmedSkuPlans(state)
      if (!['direction-sampling', 'direction-selection'].includes(state.phase)) throw new Error('Directions can only be overridden after real sample generation')
      break
    case 'delivery-planned':
      assertConfirmedSkuPlans(state)
      if (state.phase !== 'direction-selection') throw new Error('Delivery can only be planned after direction selection')
      if (state.delivery) throw new Error('A signed delivery plan is immutable')
      if (state.productionRun) throw new Error('Delivery cannot be planned after production has started')
      break
    case 'answers-requested':
      if (state.phase === 'awaiting-user') throw new Error('Blocking questions must be aggregated into one user request')
      if (!['analysis', 'sku-confirmation', 'direction-sampling', 'direction-selection', 'review'].includes(state.phase)) throw new Error('Blocking questions are not allowed in the current phase')
      if (event.resumePhase !== state.phase) throw new Error('Resume phase must match the phase that requested answers')
      break
    case 'answers-submitted':
      if (state.phase !== 'awaiting-user') throw new Error('Answers can only be submitted while awaiting user input')
      break
    case 'production-started':
      if (state.phase !== 'direction-selection') throw new Error('Production can only start after direction selection')
      assertPlatformBoundForWorkflowDelivery(state.delivery)
      assertConfirmedSkuPlans(state)
      break
    case 'production-restarted':
      if (state.phase !== 'failed' || state.failure?.code !== 'review-failed' || state.review.status !== 'failed') {
        throw new Error('Only failed review attempts may restart production')
      }
      if (!state.productionRun || state.assets.length === 0) throw new Error('A failed production attempt with assets is required before restart')
      assertConfirmedSkuPlans(state)
      verifyAgentAssetBytesSync(state.assets)
      break
    case 'production-completed':
      if (state.phase !== 'production') throw new Error('Assets can only complete during production')
      assertPlatformBoundForWorkflowDelivery(state.delivery)
      if (state.delivery?.platform) {
        if (!Array.isArray(event.detailPages) || event.detailPages.length === 0) {
          throw new Error('Production completion requires detail page evidence for every delivery product')
        }
      } else if (event.detailPages !== undefined && event.detailPages.length > 0) {
        throw new Error('Detail page evidence requires a delivery plan with a bound platform')
      }
      break
    case 'review-completed': {
      if (state.phase !== 'review') throw new Error('Review can only complete after production')
      assertPlatformBoundForWorkflowDelivery(state.delivery)
      if (event.assetReports === undefined) throw new Error('Review requires one report for every produced asset')
      const reportIds = event.assetReports.map((report) => report.assetId)
      const assetIds = state.assets.map((asset) => asset.assetId)
      if (new Set(reportIds).size !== reportIds.length || reportIds.length !== assetIds.length
        || assetIds.some((assetId) => !reportIds.includes(assetId))) {
        throw new Error('Review reports must cover every produced asset exactly once')
      }
      if (state.delivery?.platform) {
        if (!state.detailPages || state.detailPages.length === 0) throw new Error('Review requires frozen detail page evidence for every product')
        if (!Array.isArray(event.pageReports)) throw new Error('Review requires one report for every detail page')
        const pageIds = event.pageReports.map((report) => report.productId)
        const detailProductIds = state.delivery.products.map((product) => product.productId)
        if (new Set(pageIds).size !== pageIds.length || pageIds.length !== detailProductIds.length
          || detailProductIds.some((productId) => !pageIds.includes(productId))) {
          throw new Error('Review page reports must cover every detail page exactly once')
        }
        for (const report of event.pageReports) {
          const page = state.detailPages.find((item) => item.productId === report.productId)
          if (!page || report.pageHash !== page.outputHash) {
            throw new Error('Review page report must bind the exact detail page hash: ' + report.productId)
          }
        }
      } else if (event.pageReports !== undefined && event.pageReports.length > 0) {
        throw new Error('Detail page review reports require a delivery plan with a bound platform')
      }
      const statuses = [
        ...event.assetReports.map((report) => report.status),
        ...(state.delivery?.platform ? (event.pageReports ?? []).map((report) => report.status) : []),
      ]
      const aggregateStatus = statuses.includes('failed')
        ? 'failed'
        : statuses.includes('needs-human') ? 'needs-human' : 'passed'
      if (event.status !== aggregateStatus) throw new Error('Aggregate review status must match all asset reports and detail page reports')
      break
    }
    case 'readiness-evaluated':
      if (state.phase !== 'packaging') throw new Error('Publish readiness can only be evaluated during packaging')
      if (!state.delivery) throw new Error('Publish readiness requires a frozen delivery plan')
      if (!state.categoryProfile) throw new Error('Publish readiness requires a bound category profile')
      if (state.review.status !== 'passed') throw new Error('Publish readiness requires a passed review')
      break
    case 'package-created':
      if (state.phase !== 'packaging') throw new Error('Package can only be created after review passes')
      assertConfirmedSkuPlans(state)
      assertPublishReadyForPackaging(state)
      break
    case 'failed':
      break
  }
}

function allSkuPlansConfirmed(state: AgentTaskState): boolean {
  return !state.skuLegacyUnverified && state.groups.length > 0
    && state.groups.every((group) => state.skuPlans[group.productId]?.status === 'confirmed')
}

function assertConfirmedSkuPlans(state: AgentTaskState): void {
  if (!allSkuPlansConfirmed(state)) throw new Error('Every product group requires a confirmed SKU plan')
}

function canStartAgentProductionUnsafe(state: AgentTaskState): boolean {
  return allSkuPlansConfirmed(state)
    && (!state.delivery || state.delivery.products.length > 0)
    && state.phase === 'direction-selection'
    && state.groups.length > 0
    && state.groups.every((group) => {
      const decision = state.selectedDirections[group.productId]
      const review = state.directionReviews[group.productId]?.find((item) => item.candidateId === decision?.candidateId)
      return decision?.status === 'selected' && Boolean(review) && isPassingSample(review!.scores)
    })
}

/**
 * Adopts the model's primary image choice only when its grouping entry describes the
 * exact same verified product-group member set. Group ids, member order, status and all
 * source identities stay untouched; an unknown or foreign primary leaves the group as is.
 */
function withUnderstandingPrimaryImages(
  groups: AgentTaskState['groups'],
  understanding: ProductUnderstanding,
): AgentTaskState['groups'] {
  const groupingByProduct = new Map(understanding.grouping.map((entry) => [entry.productId, entry]))
  let changed = false
  const updated = groups.map((group) => {
    const grouping = groupingByProduct.get(group.productId)
    if (!grouping) return group
    const members = new Set(group.sourceImageIds)
    const proposedMembers = new Set(grouping.sourceImageIds)
    if (proposedMembers.size !== members.size || [...proposedMembers].some((id) => !members.has(id))) return group
    if (!members.has(grouping.primaryImageId) || grouping.primaryImageId === group.primaryImageId) return group
    changed = true
    return { ...group, primaryImageId: grouping.primaryImageId }
  })
  return changed ? updated : groups
}

export function transitionAgentTask(state: AgentTaskState, event: AgentTaskEvent, now = new Date().toISOString(), options: TransitionAgentTaskOptions = {}): AgentTaskState {
  const current = parseTrustedTaskState(state)
  if (['schema-migrated-v6-to-v7', 'schema-migrated-v6-to-v8', 'schema-migrated-v7-to-v8'].includes((event as { type: string }).type)) {
    throw new Error('Schema migration requires the explicit legacy migration API')
  }
  if (current.stateSignature && !options.storageKey) throw new Error('Transitioning a signed agent task state requires a storage key')
  if (current.stateSignature && options.storageKey && !verifyAgentTaskStateSignature(current, current.stateSignature, options.storageKey)) {
    throw new Error('Agent task state signature is invalid')
  }
  assertTransitionAllowed(current, event)
  const next: AgentTaskState = {
    ...current,
    revision: current.revision + 1,
    previousStateHash: sha256(JSON.stringify(current, null, 2) + '\n'),
    updatedAt: now,
    transitions: [...current.transitions],
  } as AgentTaskState
  switch (event.type) {
    case 'native-questions-resumed':
      next.phase = current.resumePhase!
      next.pendingNativeQuestions = [...(current.pendingNativeQuestions ?? []), ...current.blockingQuestions]
      next.blockingQuestions = []
      delete next.resumePhase
      break
    case 'task-inputs-updated': {
      const { inputHistory: _history, ...snapshotState } = current
      const snapshot = JSON.stringify(snapshotState)
      next.inputHistory = [...(current.inputHistory ?? []), { revision: current.revision, reason: event.reason, snapshot, hash: sha256(snapshot) }]
      if (current.productionRun) {
        const archived = {
          productionAttempt: current.productionAttempt,
          productionRun: structuredClone(current.productionRun),
          assets: structuredClone(current.assets),
          review: structuredClone(current.review),
          failure: { code: 'inputs-updated', message: event.reason },
          ...(current.delivery ? { delivery: structuredClone(current.delivery) } : {}),
          sourceRevision: current.revision,
          sourceStateHash: agentTaskStateHash(current),
          archivedAt: now,
          archivedBy: 'inputs-updated' as const,
        }
        const attempt = verifyAgentProductionAttempt({ ...archived, evidenceHash: agentProductionAttemptEvidenceHash(archived) })
        next.attempts = [...current.attempts, attempt]
        next.productionAttempt = current.productionAttempt + 1
      }
      if (event.requirements) next.requirements = userRequirementsSchema.parse(event.requirements)
      if (event.predecessorTaskId) next.predecessorTaskId = event.predecessorTaskId
      if (event.userInput) next.userInput = agentUserInputSchema.parse(event.userInput)
      if (event.groups) next.groups = event.groups.map((group) => productGroupSchema.parse(group))
      next.assets = []
      next.review = { status: 'not-started', assetIds: [] }
      next.blockingQuestions = []
      delete next.resumePhase
      delete next.productionRun
      delete next.detailPages
      delete next.polish
      delete next.publishReadiness
      delete next.packagePath
      delete next.packageManifest
      delete next.failure
      if (event.invalidate === 'assets' && next.delivery) next.delivery = bindAgentDeliveryAssets(next.delivery, [], 'not-started')
      else {
        delete next.delivery
        delete next.deliveryRequestHash
      }
      if (event.invalidate === 'analysis' || event.invalidate === 'skus') {
        next.directionCandidates = {}
        next.directionReviews = {}
        next.directionSampleEvidence = {}
        next.selectedDirections = {}
      }
      if (event.invalidate === 'analysis') {
        next.analyzedProductIds = []
        next.productAnalyses = []
        next.skuPlans = {}
        delete next.skuLegacyUnverified
        delete next.categoryProfile
        delete next.understanding
        next.understandingHistory = []
        next.understandingRevision = 0
        delete next.reanalysisRequestedForRevision
        next.phase = next.groups.length > 0 ? 'analysis' : 'intake'
      } else {
        next.phase = event.invalidate === 'skus' ? 'sku-confirmation' : 'direction-selection'
      }
      break
    }
    case 'products-grouped': {
      if (event.groups.length === 0) throw new Error('At least one product group is required')
      next.phase = 'analysis'
      next.groups = event.groups.map((group) => productGroupSchema.parse(group))
      break
    }
    case 'requirements-updated': {
      const requirements = userRequirementsSchema.parse(event.requirements)
      if (!requirements.authorization.privacyAcknowledged && !requirements.authorization.cloudProcessing) {
        throw new Error('Requirements must acknowledge the local-only or authorized cloud processing choice')
      }
      // Requirements can no longer be changed once analysis completes, so an unknown style
      // must be refused here while it is still correctable, not at delivery planning.
      if (requirements.preferredStyleId !== undefined && !getStyle(requirements.preferredStyleId)) {
        throw new Error('Unknown preferred style id: ' + requirements.preferredStyleId + '. Known style ids: ' + listStyles().map((style) => style.id).join(', '))
      }
      next.requirements = requirements
      break
    }
    case 'reanalysis-requested': {
      if (!next.understanding || productUnderstandingHash(next.understanding) !== event.expectedUnderstandingHash) {
        throw new Error('Reanalysis must reference the current understanding hash')
      }
      next.reanalysisRequestedForRevision = next.revision
      break
    }
    case 'understanding-recorded': {
      const understanding = productUnderstandingSchema.parse(event.understanding)
      if (next.requirements && canonicalJson(understanding.requirements) !== canonicalJson(next.requirements)) {
        throw new Error('Product understanding requirements do not match the task requirements')
      }
      if (understanding.answersRevision !== Object.keys(next.answers).length) {
        throw new Error('Product understanding is stale relative to task answers')
      }
      next.requirements = understanding.requirements
      next.understanding = understanding
      next.understandingHistory = [...next.understandingHistory, understanding]
      next.understandingRevision = next.understandingHistory.length
      next.groups = withUnderstandingPrimaryImages(next.groups, understanding)
      if (next.understandingHistory.length > 1 && understanding.answersRevision <= next.understandingHistory.at(-2)!.answersRevision) {
        throw new Error('Each understanding history entry must follow new explicit answers')
      }
      delete next.reanalysisRequestedForRevision
      break
    }
    case 'analysis-completed': {
      const normalized = normalizeAgentProductAnalyses(next.groups, next.sourceImages, event.categoryProfile, event.productAnalyses)
      if (next.understanding && event.understanding && next.reanalysisRequestedForRevision !== state.revision) {
        throw new Error('Understanding replacement requires explicit current-revision reanalysis')
      }
      if (event.understanding) {
        const understanding = productUnderstandingSchema.parse(event.understanding)
        if (event.requirements && canonicalJson(understanding.requirements) !== canonicalJson(event.requirements)) {
          throw new Error('Product analysis requirements do not match the understanding evidence')
        }
        if (understanding.answersRevision !== Object.keys(next.answers).length) {
          throw new Error('Product understanding is stale relative to task answers')
        }
        next.requirements = understanding.requirements
        next.understanding = understanding
        next.understandingHistory = [...next.understandingHistory, understanding]
        next.understandingRevision = next.understandingHistory.length
        next.groups = withUnderstandingPrimaryImages(next.groups, understanding)
        if (next.understandingHistory.length > 1 && understanding.answersRevision <= next.understandingHistory.at(-2)!.answersRevision) {
          throw new Error('Each understanding history entry must follow new explicit answers')
        }
        delete next.reanalysisRequestedForRevision
      }
      next.phase = 'sku-confirmation'
      next.analyzedProductIds = normalized.productAnalyses.map((analysis) => analysis.productId)
      next.productAnalyses = normalized.productAnalyses
      next.categoryProfile = normalized.categoryProfile
      break
    }
    case 'skus-proposed':
    case 'skus-confirmed': {
      const group = next.groups.find((item) => item.productId === event.productId)
      if (!group) throw new Error('Unknown product group: ' + event.productId)
      const plan = skuPlanSchema.parse(event.plan)
      if (plan.productId !== event.productId) throw new Error('SKU plan productId does not match the event product')
      if (!next.categoryProfile) throw new Error('SKU plans require a bound category profile')
      if ((plan.status === 'confirmed' || plan.categoryId.length > 0) && !next.categoryProfile.publishSchema.skuClassification.categories.some((category) => category.id === plan.categoryId)) throw new Error('SKU plan category profile does not match the current task')
      const sources = group.sourceImageIds.map((id) => next.sourceImages.find((image) => image.id === id)).filter((image): image is AgentSourceImage => Boolean(image))
      if (sources.length !== group.sourceImageIds.length) throw new Error('SKU plan source images do not belong to its product group')
      const conflicts = validateSkuPlan(plan, next.categoryProfile, sources)
      // The codes alone do not tell the session model which field to fix.
      if (conflicts.length > 0) throw new Error('SKU plan has conflicts: ' + conflicts.map((conflict) => conflict.code + ': ' + conflict.message).join('; '))
      const previousPlan = next.skuPlans[event.productId]
      if (event.type === 'skus-proposed') {
        if (previousPlan?.status === 'confirmed') {
          if (previousPlan.proposedHash !== plan.proposedHash) throw new Error('A proposed SKU plan cannot overwrite a confirmed plan with a different proposedHash')
        } else if (previousPlan && previousPlan.proposedHash !== plan.proposedHash) {
          throw new Error('A proposed SKU plan cannot replace a different proposal; confirm or fail it first')
        }
        if (plan.status !== 'pending' && plan.status !== 'failed') throw new Error('Proposed SKU plans must be pending or failed')
        // A retried proposal for an already confirmed snapshot is a true no-op:
        // validate it above, but never downgrade the confirmation or advance revision.
        if (previousPlan?.status === 'confirmed') return state
      } else {
        if (plan.status !== 'confirmed') throw new Error('Confirmed SKU events require a confirmed plan')
        if (previousPlan?.status === 'confirmed' && (plan.confirmationRevision === undefined || plan.confirmationRevision <= (previousPlan.confirmationRevision ?? 0))) {
          throw new Error('Correcting a confirmed SKU plan requires a strictly greater confirmationRevision')
        }
      }
      next.skuPlans = { ...next.skuPlans, [event.productId]: plan }
      const allConfirmed = next.groups.every((item) => next.skuPlans[item.productId]?.status === 'confirmed')
      if (state.skuLegacyUnverified) {
        next.phase = state.phase
        if (allConfirmed) delete next.skuLegacyUnverified
      } else {
        next.phase = allConfirmed ? 'direction-sampling' : 'sku-confirmation'
      }
      break
    }
    case 'direction-samples-reviewed': {
      if (!next.groups.some((group) => group.productId === event.productId)) throw new Error('Unknown product group: ' + event.productId)
      // Committed evidence is immutable except when the previous draw was blocked: that
      // attempt produced nothing usable, so a new round replaces it.
      const retryingBlockedDraw = next.selectedDirections[event.productId]?.status === 'blocked'
      const roundHistory = getAgentDirectionSampleRoundHistory(current, event.productId)
      if (retryingBlockedDraw && roundHistory.legacyAmbiguous) {
        throw new Error('Legacy multi-product direction sample history is ambiguous; this product cannot be resampled safely')
      }
      const completedRounds = roundHistory.rounds + 1
      if (retryingBlockedDraw && completedRounds > AGENT_DIRECTION_SAMPLE_ROUND_LIMIT) {
        throw new Error('Direction sampling already used its ' + AGENT_DIRECTION_SAMPLE_ROUND_LIMIT + ' rounds for product: ' + event.productId)
      }
      if (next.directionSampleEvidence[event.productId] && !retryingBlockedDraw
        && canonicalJson(next.directionSampleEvidence[event.productId]) !== canonicalJson(event.evidence)) {
        throw new Error('Direction samples cannot replace committed evidence for product: ' + event.productId)
      }
      if (next.analyzedProductIds.length !== next.groups.length) throw new Error('All products must be analyzed before direction sampling')
      const candidates = event.candidates.map((candidate) => directionCandidateSchema.parse(candidate) as DirectionCandidate)
      const reviews = event.reviews.map((review) => directionSampleReviewSchema.parse(review))
      assertVerifiedDirectionSampleReviews(event.reviews)
      {
        const group = next.groups.find((item) => item.productId === event.productId)!
        const selectedSourceImageId = event.evidence.sourceImageId
          ?? (group.sourceImageIds.length === 1 ? group.sourceImageIds[0] : undefined)
        if (!selectedSourceImageId) {
          throw new Error('Direction sample evidence requires a selected source image for multi-source product groups')
        }
        if (!group.sourceImageIds.includes(selectedSourceImageId)) {
          throw new Error('Direction sample selected source image does not belong to the product group: ' + selectedSourceImageId)
        }
        const source = next.sourceImages.find((item) => item.id === selectedSourceImageId)
        const binding = verifiedSampleReviewBindings.get(event.reviews)
        if (!source || !binding || binding.sourceImageHash !== source.hash
          || binding.candidateIds.length !== candidates.length
          || binding.candidateIds.some((id) => !candidates.some((candidate) => candidate.id === id))) {
          throw new Error('Direction sample scores are not bound to the current source image and candidates')
        }
      }
      const selection = selectDirectionFromRealSamples(candidates, event.reviews)
      // The samples now exist, so the planning-time "not generated" record is stale.
      // The replacement quotes the verified review; it never comes from model output.
      const sampledCandidates = candidates.map((candidate) => {
        const review = event.reviews.find((item) => item.candidateId === candidate.id)
        if (!review) throw new Error('Sampled direction candidate is missing its verified review: ' + candidate.id)
        return { ...candidate, sampleState: generatedSampleState(review) }
      })
      next.directionCandidates = { ...next.directionCandidates, [event.productId]: sampledCandidates }
      next.directionReviews = { ...next.directionReviews, [event.productId]: reviews }
      assertVerifiedAgentDirectionSampleEvidence(event.evidence)
      next.directionSampleEvidence = { ...next.directionSampleEvidence, [event.productId]: event.evidence }
      // A draw where every sample misses the thresholds can be repeated with new samples,
      // but only a bounded number of times: after that the task fails with a reason instead
      // of sitting in a state nobody can advance. The blocked decision quotes the failed
      // dimensions and remaining rounds so the model can see the recovery state directly.
      const remainingRounds = Math.max(0, AGENT_DIRECTION_SAMPLE_ROUND_LIMIT - completedRounds)
      const decision = selection.status === 'blocked'
        ? {
            ...selection.decision,
            reason: selection.decision.reason + ' Sampling round ' + completedRounds + '/' + AGENT_DIRECTION_SAMPLE_ROUND_LIMIT
              + ' for product ' + event.productId + '; '
              + (remainingRounds > 0
                ? remainingRounds + ' resampling round(s) remain. nextAction=resample-direction-samples: revise the direction plan for the failed dimensions before calling sample_agent_directions again.'
                : 'no resampling rounds remain. Production stays blocked and the task fails with direction-blocked; start a new task with a revised direction plan or improved source image.'),
          }
        : selection.decision
      next.selectedDirections = { ...next.selectedDirections, [event.productId]: decision }
      if (selection.status === 'blocked' && remainingRounds === 0) {
        next.phase = 'failed'
        next.failure = {
          code: 'direction-blocked',
          message: 'No direction sample passed the dimension thresholds after ' + AGENT_DIRECTION_SAMPLE_ROUND_LIMIT
            + ' sampling rounds for product ' + event.productId + '. ' + selection.decision.reason
            + ' Start a new task with a revised direction plan or improved source image.',
        }
      } else {
        next.phase = next.groups.every((group) => next.selectedDirections[group.productId]) ? 'direction-selection' : 'direction-sampling'
      }
      break
    }
    case 'direction-overridden': {
      if (!next.groups.some((group) => group.productId === event.productId)) throw new Error('Unknown product group: ' + event.productId)
      const candidates = next.directionCandidates[event.productId] ?? []
      const reviews = next.directionReviews[event.productId] ?? []
      if (candidates.length !== AGENT_DIRECTION_SAMPLE_COUNT || reviews.length !== AGENT_DIRECTION_SAMPLE_COUNT) throw new Error('Direction override requires three real sample reviews')
      const candidate = candidates.find((item) => item.id === event.candidateId)
      const review = reviews.find((item) => item.candidateId === event.candidateId)
      if (!candidate || !review) throw new Error('Direction override must select an already reviewed candidate: ' + event.candidateId)
      if (!isPassingSample(review.scores)) throw new Error('Direction override cannot select a sample that fails fidelity or score thresholds')
      next.selectedDirections = {
        ...next.selectedDirections,
        [event.productId]: {
          status: 'selected',
          candidateId: candidate.id,
          selectionMethod: 'explicit-user-override',
          reason: event.reason.trim() || 'Explicit user override',
          totalScore: totalScore(review.scores),
          scores: review.scores,
          ranking: reviews.map((item) => ({ candidateId: item.candidateId, totalScore: totalScore(item.scores), passed: isPassingSample(item.scores) })),
        },
      }
      next.phase = next.groups.every((group) => next.selectedDirections[group.productId]) ? 'direction-selection' : 'direction-sampling'
      break
    }
    case 'delivery-planned': {
      // Zod preserves explicitly present optional keys whose value is undefined; JSON state does not.
      // Normalize through JSON before signing so canonical HMAC input and restored bytes agree.
      const delivery = agentDeliveryContractSchema.parse(JSON.parse(JSON.stringify(agentDeliveryContractSchema.parse(event.delivery))) as unknown)
      if (!delivery.platform && delivery.products.some((product) => product.imagePlan.items.some((item) => item.workflowId !== undefined))) {
        throw new Error('Delivery with an explicit generation workflow requires an explicit platform before signing')
      }
      assertAgentDeliveryMatchesState(delivery, {
        groups: next.groups,
        sourceImages: next.sourceImages,
        selectedDirections: next.selectedDirections,
        categoryProfile: next.categoryProfile!,
        skuPlans: next.skuPlans,
      })
      if (!next.categoryProfile) throw new Error('Delivery requires a bound category profile')
      for (const product of delivery.products) {
        if (product.categoryProfileVersion !== next.categoryProfile.version || product.categoryId !== next.categoryProfile.categoryId) {
          throw new Error('Delivery product category profile does not match the current task: ' + product.productId)
        }
      }
      next.delivery = delivery
      if (event.requestHash) next.deliveryRequestHash = event.requestHash
      break
    }
    case 'answers-requested': {
      const questions = event.questions.map((question) => blockingQuestionSchema.parse(question))
      if (questions.length === 0) throw new Error('At least one blocking question is required')
      const ids = questions.map((question) => question.id)
      if (new Set(ids).size !== ids.length) throw new Error('Blocking question IDs must be unique')
      next.phase = 'awaiting-user'
      next.resumePhase = event.resumePhase
      next.blockingQuestions = questions
      break
    }
    case 'answers-submitted': {
      const questionIds = new Set(next.blockingQuestions.map((question) => question.id))
      for (const answerId of Object.keys(event.answers)) {
        if (!questionIds.has(answerId)) throw new Error('Answer references an unknown blocking question: ' + answerId)
      }
      for (const question of next.blockingQuestions) {
        const rawAnswer = Object.hasOwn(event.answers, question.id) ? event.answers[question.id] : undefined
        const answer = typeof rawAnswer === 'string' ? rawAnswer.trim() : undefined
        if (question.required && !answer) throw new Error('A required blocking question was not answered: ' + question.id)
        if (question.choices && answer && !question.choices.includes(answer)) {
          const trusted = options.trustedHostCustomAnswers && Object.hasOwn(options.trustedHostCustomAnswers, question.id)
            ? options.trustedHostCustomAnswers[question.id]
            : undefined
          if (typeof trusted !== 'string' || trusted.trim() !== answer) throw new Error('Answer is not an allowed choice: ' + question.id)
        }
      }
      for (const [answerId, answer] of Object.entries(event.answers)) {
        if (Object.hasOwn(next.answers, answerId) && next.answers[answerId] !== answer) {
          throw new Error('A submitted answer cannot overwrite prior explicit evidence: ' + answerId)
        }
      }
      if (next.understanding?.answersRevision !== undefined && next.understanding.answersRevision >= Object.keys(next.answers).length + Object.keys(event.answers).filter((id) => !Object.hasOwn(next.answers, id)).length) {
        throw new Error('Repeated answers cannot trigger another reanalysis')
      }
      next.answers = { ...next.answers, ...event.answers }
      next.blockingQuestions = []
      next.phase = next.resumePhase ?? 'analysis'
      delete next.resumePhase
      break
    }
    case 'production-started':
      if (next.delivery) {
        if (!next.delivery.products.length) throw new Error('Production requires a non-empty delivery plan when delivery is planned')
        assertAgentDeliveryMatchesState(next.delivery, {
          groups: next.groups,
          sourceImages: next.sourceImages,
          selectedDirections: next.selectedDirections,
          categoryProfile: next.categoryProfile!,
          skuPlans: next.skuPlans,
        })
      }
      if (!canStartAgentProductionUnsafe(next)) throw new Error('Every product group requires confirmed SKUs, a selected direction, and a non-empty delivery plan when delivery is planned before production')
      next.phase = 'production'
      next.assets = []
      delete next.productionRun
      next.review = { status: 'not-started', assetIds: [] }
      delete next.publishReadiness
      delete next.failure
      delete next.detailPages
      if (next.delivery) next.delivery = bindAgentDeliveryAssets(next.delivery, [], 'not-started')
      break
    case 'production-restarted': {
      const archived = {
        productionAttempt: state.productionAttempt,
        productionRun: structuredClone(state.productionRun!),
        assets: structuredClone(state.assets),
        review: structuredClone(state.review),
        failure: structuredClone(state.failure!),
        ...(state.delivery ? { delivery: structuredClone(state.delivery) } : {}),
        sourceRevision: state.revision,
        sourceStateHash: agentTaskStateHash(state),
        archivedAt: now,
        archivedBy: 'production-restarted' as const,
      }
      const attempt = verifyAgentProductionAttempt({
        ...archived,
        evidenceHash: agentProductionAttemptEvidenceHash(archived),
      })
      next.phase = 'production'
      next.productionAttempt = state.productionAttempt + 1
      next.attempts = [...state.attempts, attempt]
      next.assets = []
      delete next.productionRun
      next.review = { status: 'not-started', assetIds: [] }
      delete next.publishReadiness
      delete next.failure
      delete next.detailPages
      if (next.delivery) next.delivery = bindAgentDeliveryAssets(next.delivery, [], 'not-started')
      break
    }
    case 'production-completed': {
      assertVerifiedAgentProductionRun(event.productionRun)
      const run = event.productionRun
      if (run.taskId !== next.taskId) throw new Error('Production run belongs to a different agent task')
      if (run.attempt !== next.productionAttempt) throw new Error('Production run attempt does not match the current production attempt')
      if (JSON.stringify(run.sourceImages) !== JSON.stringify(next.sourceImages)) throw new Error('Production run source images do not match the current task')
      if (JSON.stringify(run.groups) !== JSON.stringify(next.groups)) throw new Error('Production run groups do not match the current task')
      if (canonicalJson(run.productAnalyses) !== canonicalJson(next.productAnalyses)) throw new Error('Production run product analyses do not match the current task')
      if (canonicalJson(run.categoryProfile) !== canonicalJson(next.categoryProfile)) throw new Error('Production run category profile does not match the current task')
      if (!sameStringSet([...run.productIds], next.groups.map((group) => group.productId))) throw new Error('Production run must cover exactly the current product groups')
      for (const group of next.groups) {
        const selected = next.selectedDirections[group.productId]
        if (selected?.status !== 'selected' || run.directions[group.productId] !== selected.candidateId) throw new Error('Production run direction does not match the selected direction: ' + group.productId)
      }
      assertVerifiedAgentAssetReferences(run.assets)
      assertAgentAssetsMatchDelivery(next.delivery, run.assets)
      const assets = run.assets.map((asset) => agentAssetReferenceSchema.parse(asset))
      if (assets.length === 0) throw new Error('Production must return at least one asset')
      for (const group of next.groups) {
        if (!assets.some((asset) => asset.productId === group.productId)) throw new Error('Production did not produce an asset for product group: ' + group.productId)
      }
      next.phase = 'review'
      next.assets = assets
      next.productionRun = {
        taskId: run.taskId,
        attempt: run.attempt,
        productIds: [...run.productIds],
        directions: { ...run.directions },
        sourceImages: next.sourceImages,
        groups: next.groups,
        productAnalyses: next.productAnalyses,
        categoryProfile: next.categoryProfile!,
        assets,
        ...(run.execution ? { execution: run.execution } : {}),
        ...(run.polish ? { polish: run.polish } : {}),
      }
      if (run.polish) next.polish = run.polish
      next.review = { status: 'not-started', assetIds: assets.map((asset) => asset.assetId) }
      if (next.delivery) next.delivery = bindAgentDeliveryAssets(next.delivery, assets, 'not-started')
      if (next.delivery?.platform) {
        const rawDetailPages = (event.detailPages ?? []).map((page) => agentDetailPageEvidenceSchema.parse(page))
        const deliveryProductIds = next.delivery.products.map((product) => product.productId)
        if (new Set(rawDetailPages.map((page) => page.productId)).size !== rawDetailPages.length
          || !sameStringSet(rawDetailPages.map((page) => page.productId), deliveryProductIds)) {
          throw new Error('Detail page evidence must cover every delivery product exactly once')
        }
        const sourceStateHash = agentTaskStateHash(current)
        const productionDeliveryHash = agentDeliveryHash(current.delivery as AgentDeliveryContract)
        const boundDeliveryHash = agentDeliveryHash(next.delivery)
        const detailPages = rawDetailPages.map((page) => {
          if (page.taskId !== next.taskId) throw new Error('Detail page evidence belongs to a different agent task')
          if (page.productionAttempt !== next.productionAttempt) throw new Error('Detail page evidence production attempt does not match the current task')
          if (page.sourceRevision !== current.revision) throw new Error('Detail page evidence source revision must match the production completion revision')
          if (page.sourceStateHash !== sourceStateHash) throw new Error('Detail page evidence state hash does not match the production completion predecessor')
          const normalized = page.deliveryHash === boundDeliveryHash
            ? page
            : page.deliveryHash === productionDeliveryHash ? { ...page, deliveryHash: boundDeliveryHash } : undefined
          if (!normalized) throw new Error('Detail page evidence delivery hash does not match the production delivery')
          assertAgentDetailPageEvidence(next as unknown as AgentTaskState, normalized, assets)
          return normalized
        })
        next.detailPages = detailPages
      } else {
        if (event.detailPages !== undefined && event.detailPages.length > 0) {
          throw new Error('Detail page evidence requires a delivery plan with a bound platform')
        }
        delete next.detailPages
      }
      break
    }
    case 'review-completed':
      if (next.assets.length === 0) throw new Error('Review requires produced assets')
      if (event.status === 'passed' && requiresHumanAfterPolish(next.polish)) {
        throw new Error('Review cannot pass while visual polish findings remain; mark the task needs-human')
      }
      {
        const pageReports = event.pageReports === undefined ? undefined : event.pageReports.map((report) => agentDetailPageReviewReportSchema.parse(report))
        if (next.delivery?.platform) {
          if (!pageReports || !next.detailPages) throw new Error('Review requires detail page evidence and reports')
          const pageIds = pageReports.map((report) => report.productId)
          const detailIds = next.delivery.products.map((product) => product.productId)
          if (new Set(pageIds).size !== pageIds.length || pageIds.length !== detailIds.length || detailIds.some((id) => !pageIds.includes(id))) {
            throw new Error('Review page reports must cover every detail page exactly once')
          }
          for (const report of pageReports) {
            const page = next.detailPages.find((item) => item.productId === report.productId)
            if (!page || report.pageHash !== page.outputHash) throw new Error('Review page report must bind the exact detail page hash: ' + report.productId)
          }
          if (event.status === 'passed' && pageReports.some((report) => report.status !== 'passed')) {
            throw new Error('Aggregate review status must match all asset reports and detail page reports')
          }
        } else if (pageReports !== undefined && pageReports.length > 0) {
          throw new Error('Detail page review reports require a delivery plan with a bound platform')
        }
        if (event.status === 'passed') {
          next.phase = 'packaging'
          next.review = {
            status: 'passed',
            assetIds: next.assets.map((asset) => asset.assetId),
            attempt: next.productionAttempt,
            ...(event.assetReports ? { assetReports: event.assetReports } : {}),
            ...(pageReports ? { pageReports } : {}),
            ...(event.checkedAt ? { checkedAt: event.checkedAt } : {}),
            ...(event.reviewer ? { reviewer: event.reviewer } : {}),
          }
        } else {
          next.phase = 'failed'
          next.review = {
            status: event.status,
            assetIds: next.assets.map((asset) => asset.assetId),
            reason: event.reason ?? 'Asset review failed; packaging is blocked',
            attempt: next.productionAttempt,
            ...(event.assetReports ? { assetReports: event.assetReports } : {}),
            ...(pageReports ? { pageReports } : {}),
            ...(event.checkedAt ? { checkedAt: event.checkedAt } : {}),
            ...(event.reviewer ? { reviewer: event.reviewer } : {}),
          }
          next.failure = { code: event.status === 'needs-human' ? 'review-needs-human' : 'review-failed', message: event.reason ?? 'Asset review failed; packaging is blocked' }
        }
      }
      if (next.delivery) {
        next.delivery = bindAgentDeliveryAssets(next.delivery, next.assets, event.status)
        if (next.delivery?.platform && next.detailPages) {
          const deliveryHash = agentDeliveryHash(next.delivery)
          next.detailPages = next.detailPages.map((page) => ({ ...page, deliveryHash }))
        }
      }
      break
    case 'readiness-evaluated': {
      const readiness = AgentPublishReadinessSchema.parse(event.readiness)
      verifyAgentPublishReadiness(readiness, agentPublishReadinessInput(current, readiness.evaluatedAt))
      next.publishReadiness = readiness
      break
    }
    case 'package-created': {
      assertVerifiedAgentPackageManifest(event.manifest)
      assertAgentLearningReceipt(event.learningReceipt, options.storageKey!)
      if (event.learningReceipt.status !== 'applied') throw new Error('Package creation requires an applied learning receipt')
      const manifest = event.manifest
      if (manifest.taskId !== next.taskId) throw new Error('Package manifest belongs to a different agent task')
      if (!sameStringSet(manifest.productIds, next.groups.map((group) => group.productId))) throw new Error('Package manifest must cover exactly the current product groups')
      if (JSON.stringify(manifest.assets) !== JSON.stringify(next.assets)) throw new Error('Package manifest assets do not match the produced assets')
      if (manifest.reviewStatus !== next.review.status) throw new Error('Package manifest review status does not match the current review')
      if (manifest.productionAttempt !== undefined && manifest.productionAttempt !== next.productionAttempt) throw new Error('Package manifest production attempt does not match the current attempt')
      if (next.productionAttempt > 1 && manifest.productionAttempt !== next.productionAttempt) throw new Error('Package manifest requires a production attempt binding')
      if (manifest.baseRevision !== current.revision || manifest.baseStateHash !== sha256(JSON.stringify(current, null, 2) + '\n')) {
        throw new Error('Package manifest is not bound to the current packaging state')
      }
      let verifiedPackage: ReturnType<typeof verifyAgentPackagePathSync>
      try {
        verifiedPackage = verifyAgentPackagePathSync(current, manifest.packagePath, manifest.createdAt, undefined, manifest.packageFormat === 'complete-v1')
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new Error('Package path does not exist or cannot be read')
        throw error
      }
      if (verifiedPackage.hash !== manifest.packageHash) throw new Error('Package hash does not match the verified manifest')
      if (manifest.packageFormat === 'complete-v1') {
        const completeManifest = manifest as VerifiedAgentPackageManifest & { packageFormat: 'complete-v1' }
        verifyCompletePackageArtifactsSync(current, completeManifest, {
          revision: manifest.baseRevision,
          stateHash: manifest.baseStateHash,
        })
      }
      next.phase = 'completed'
      next.packagePath = manifest.packagePath
      next.packageManifest = manifest
      next.learningReceipt = event.learningReceipt
      break
    }
    case 'failed':
      next.phase = 'failed'
      next.failure = { code: event.code, message: event.message }
      break
  }
  next.transitions.push({
    from: current.phase,
    to: next.phase,
    event: event.type,
    at: now,
    ...(event.type === 'answers-submitted' || event.type === 'native-questions-resumed' ? { resumePhase: current.resumePhase } : {}),
    ...(event.type === 'direction-samples-reviewed' ? { productId: event.productId } : {}),
  })
  const parsed = deepFreeze(agentTaskStateSchema.parse(next)) as AgentTaskState
  const trusted = current.stateSignature || options.storageKey
    ? deepFreeze(agentTaskStateSchema.parse({ ...parsed, stateSignature: signAgentTaskState(parsed, options.storageKey!) })) as AgentTaskState
    : parsed
  trustedTaskStates.add(trusted)
  return trusted
}

export function canStartAgentProduction(state: AgentTaskState): boolean {
  return canStartAgentProductionUnsafe(parseTrustedTaskState(state))
}

export function getNextAgentTaskAction(state: AgentTaskState, requireDelivery = false): string {
  const current = parseTrustedTaskState(state)
  if (current.skuLegacyUnverified && current.phase !== 'completed' && current.phase !== 'failed') return 'confirm-product-skus'
  switch (current.phase) {
    case 'intake': return 'group-source-images'
    case 'analysis': {
      if (!current.requirements) return 'update-agent-requirements'
      if (!current.understanding) return 'analyze-product-groups'
      if (current.understanding.answersRevision !== Object.keys(current.answers).length) {
        return current.reanalysisRequestedForRevision === current.revision ? 'analyze-product-groups' : 'reanalyze-product-groups'
      }
      if (blockingQuestionsFromUnderstanding(current.understanding).length > 0) return 'ask-agent-user-once'
      return 'confirm-product-skus'
    }
    case 'sku-confirmation': return 'confirm-product-skus'
    case 'direction-sampling': return 'generate-three-real-direction-samples'
    case 'direction-selection': {
      const blockedProducts = Object.entries(current.selectedDirections).filter(([, decision]) => decision.status === 'blocked')
      if (blockedProducts.length > 0) {
        const retryable = blockedProducts.every(([productId]) => {
          const history = getAgentDirectionSampleRoundHistory(current, productId)
          return !history.legacyAmbiguous && history.rounds < AGENT_DIRECTION_SAMPLE_ROUND_LIMIT
        })
        return retryable ? 'resample-direction-samples' : 'resolve-blocked-directions'
      }
      if (requireDelivery && !current.delivery) return 'plan-agent-delivery'
      return canStartAgentProductionUnsafe(current) ? 'start-production' : 'resolve-blocked-directions'
    }
    case 'awaiting-user': return 'wait-for-user-answers'
    case 'production': return 'generate-assets'
    case 'review': return 'review-assets'
    case 'packaging':
      if (!current.publishReadiness || current.publishReadiness.status === 'legacy-unverified') return 'evaluate-publish-readiness'
      return current.publishReadiness.status === 'publish-ready' ? 'create-package-directory' : 'resolve-publish-blockers'
    case 'completed': return 'none'
    case 'failed':
      if (current.failure?.code === 'review-failed' && current.productionRun && current.assets.length > 0) return 'restart-production'
      if (current.failure?.code === 'direction-blocked') return 'direction-samples-exhausted'
      return 'inspect-failure'
  }
}

export function askUserOnce(state: AgentTaskState, questions: BlockingQuestion[], now?: string, options: TransitionAgentTaskOptions = {}): AgentTaskState {
  const current = parseTrustedTaskState(state)
  if (current.phase === 'awaiting-user') throw new Error('Blocking questions must be aggregated into one user request')
  if (current.blockingQuestions.length > 0) throw new Error('Blocking questions are already pending')
  return transitionAgentTask(state, { type: 'answers-requested', questions, resumePhase: current.phase as AgentResumePhase }, now, options)
}

export function submitUserAnswers(state: AgentTaskState, answers: Record<string, string>, now?: string, options: TransitionAgentTaskOptions = {}): AgentTaskState {
  return transitionAgentTask(state, { type: 'answers-submitted', answers }, now, options)
}

export async function buildAgentPackageManifest(state: AgentTaskState, packagePath: string, now = new Date().toISOString(), warnings: readonly string[] = [], complete = false, contentsSchemaVersion?: number): Promise<VerifiedAgentPackageManifest> {
  const current = parseTrustedTaskState(state)
  if (current.phase !== 'packaging') throw new Error('Package manifest can only be built after review passes')
  if (current.review.status !== 'passed') throw new Error('Package manifest requires a passed review record')
  assertPublishReadyForPackaging(current)
  if (current.assets.length === 0) throw new Error('Package manifest requires at least one asset')
  for (const group of current.groups) {
    if (!current.assets.some((asset) => asset.productId === group.productId)) throw new Error('Package manifest is missing an asset for product group: ' + group.productId)
  }
  const binding = { revision: current.revision, stateHash: sha256(JSON.stringify(current, null, 2) + '\n') }
  const normalizedPath = await realpath(resolve(packagePath.trim()))
  let packageHash: string
  let completeFields: { packageFormat: 'complete-v1'; artifacts: AgentPackageArtifacts; contentsHash: string } | Record<string, never> = {}
  if (complete) {
    const snapshot = await readAgentPackageDirectorySnapshot(normalizedPath)
    const artifacts = buildAgentPackageArtifactsFromSnapshot(current, snapshot)
    await verifyAgentPackageArtifactsFromSnapshotAsync(current, artifacts, snapshot, now, binding, contentsSchemaVersion)
    packageHash = artifacts.directory.treeHash
    completeFields = { packageFormat: 'complete-v1', artifacts, contentsHash: artifacts.contentsHash }
  } else {
    const verifiedPackage = await verifyAgentPackagePath(current, normalizedPath, now, undefined, false, contentsSchemaVersion)
    packageHash = verifiedPackage.hash
  }
  const manifest = deepFreeze(agentPackageManifestSchema.parse({
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: current.taskId,
    baseRevision: binding.revision,
    baseStateHash: binding.stateHash,
    packagePath: normalizedPath,
    packageHash,
    createdAt: now,
    reviewStatus: current.review.status,
    productIds: current.groups.map((group) => group.productId),
    assets: current.assets,
    productionAttempt: current.productionAttempt,
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
    ...completeFields,
  })) as VerifiedAgentPackageManifest
  verifiedPackageManifests.add(manifest)
  return manifest
}

/**
 * Build a complete-v1 manifest only after the directory, previews, evidence
 * artifacts and the canonical contents hash have been verified.
 */
export async function buildAgentCompletePackageManifest(
  state: AgentTaskState,
  directoryPath: string,
  now = new Date().toISOString(),
  warnings: readonly string[] = [],
  artifacts: AgentPackageArtifacts,
  contentsHash?: string,
  verifiedDirectory?: AgentPackageDirectorySnapshot,
  contentsSchemaVersion?: number,
): Promise<VerifiedAgentPackageManifest> {
  const current = parseTrustedTaskState(state)
  if (current.phase !== 'packaging') throw new Error('Package manifest can only be built after review passes')
  if (current.review.status !== 'passed') throw new Error('Package manifest requires a passed review record')
  assertPublishReadyForPackaging(current)
  if (current.assets.length === 0) throw new Error('Package manifest requires at least one asset')
  for (const group of current.groups) {
    if (!current.assets.some((asset) => asset.productId === group.productId)) throw new Error('Package manifest is missing an asset for product group: ' + group.productId)
  }
  const binding = { revision: current.revision, stateHash: sha256(JSON.stringify(current, null, 2) + '\n') }
  const parsedArtifacts = agentPackageArtifactsSchema.parse(artifacts)
  const normalizedPath = await realpath(resolve(directoryPath.trim()))
  if (normalizedPath !== parsedArtifacts.directory.path) throw new Error('Complete package artifacts must bind the requested package directory')
  if (verifiedDirectory !== undefined) {
    if (verifiedDirectory.path !== normalizedPath || verifiedDirectory.treeHash !== parsedArtifacts.directory.treeHash) {
      throw new Error('Complete package artifacts must bind the verified directory snapshot')
    }
    await verifyAgentPackageArtifactsFromSnapshotAsync(current, parsedArtifacts, verifiedDirectory, now, binding, contentsSchemaVersion)
  } else {
    await verifyAgentPackageArtifacts(current, parsedArtifacts, now, binding, contentsSchemaVersion)
  }
  const verifiedContentsHash = parsedArtifacts.contentsHash
  if (contentsHash !== undefined && contentsHash !== verifiedContentsHash) throw new Error('Package contents hash does not match the verified complete package')
  const manifest = deepFreeze(agentPackageManifestSchema.parse({
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: current.taskId,
    baseRevision: current.revision,
    baseStateHash: binding.stateHash,
    packagePath: normalizedPath,
    packageHash: parsedArtifacts.directory.treeHash,
    createdAt: now,
    reviewStatus: current.review.status,
    productIds: current.groups.map((group) => group.productId),
    assets: current.assets,
    productionAttempt: current.productionAttempt,
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
    packageFormat: 'complete-v1',
    ...(current.delivery?.platform ? { deliveryPlatform: current.delivery.platform.platform } : {}),
    artifacts: parsedArtifacts,
    contentsHash: verifiedContentsHash,
  })) as VerifiedAgentPackageManifest & { packageFormat: 'complete-v1' }
  // The manifest is not a package member, so bind its predecessor and all
  // artifacts before making it eligible for the package-created transition.
  await verifyCompletePackageArtifactsAsync(current, manifest, binding)
  verifiedPackageManifests.add(manifest)
  return manifest
}

/**
 * Explicit host-driven migration for pre-analysis v6 states. The caller must
 * supply the trusted v6 high-water hash; ordinary load/restore never migrate.
 */
export async function migrateAgentTaskStateFromV6(input: unknown, options: MigrateAgentTaskStateFromV6Options): Promise<AgentTaskState> {
  if (!/^[a-f0-9]{64}$/.test(options.baseStateHash)) throw new Error('Legacy agent task base state hash is invalid')
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Legacy agent task state must be an object')
  const legacy = input as Record<string, unknown>
  if (legacy.schemaVersion !== LEGACY_AGENT_TASK_SCHEMA_VERSION) throw new Error('Legacy agent task state must use schema version 6')
  if (Object.hasOwn(legacy, 'productAnalyses') || Object.hasOwn(legacy, 'categoryProfile')) {
    throw new Error('Legacy agent task state must not contain product analysis data')
  }
  if (typeof legacy.stateSignature !== 'string' || !/^[a-f0-9]{64}$/.test(legacy.stateSignature)
    || !verifyAgentTaskStateSignature(legacy, legacy.stateSignature, options.storageKey)) {
    throw new Error('Legacy agent task state signature is invalid')
  }
  if (!['intake', 'analysis'].includes(String(legacy.phase))
    && !(legacy.phase === 'awaiting-user' && legacy.resumePhase === 'analysis')) {
    throw new Error('Only pre-analysis legacy agent task states can be migrated')
  }
  // Every v6 field is a v7 field; adding the empty v7 analysis collection lets
  // the current strict schema enforce all legacy structural invariants.
  const parsed = agentTaskStateSchema.parse({ ...legacy, schemaVersion: AGENT_TASK_SCHEMA_VERSION, productionAttempt: 1, attempts: [], productAnalyses: [], directionSampleEvidence: {}, skuPlans: {} }) as AgentTaskState
  if (!['intake', 'analysis'].includes(parsed.phase)
    && !(parsed.phase === 'awaiting-user' && parsed.resumePhase === 'analysis')) {
    throw new Error('Only pre-analysis legacy agent task states can be migrated')
  }
  const sourceImages = await verifySourceImages(parsed.sourceImages)
  assertLegacyAgentTaskIdentity(parsed.taskId, sourceImages)
  parsed.sourceImages = sourceImages as unknown as AgentSourceImage[]
  const next = agentTaskStateSchema.parse({
    ...parsed,
    revision: parsed.revision + 1,
    previousStateHash: options.baseStateHash,
    transitions: [...parsed.transitions, {
      from: parsed.phase,
      to: parsed.phase,
      event: 'schema-migrated-v6-to-v8',
      at: options.now ?? new Date().toISOString(),
      ...(parsed.phase === 'awaiting-user' ? { resumePhase: parsed.resumePhase } : {}),
    }],
    stateSignature: undefined,
  }) as AgentTaskState
  const signed = deepFreeze(agentTaskStateSchema.parse({
    ...next,
    stateSignature: signAgentTaskState(next, options.storageKey),
  })) as AgentTaskState
  const trusted = deepFreeze(signed) as AgentTaskState
  verifiedSourceImages.add(trusted.sourceImages)
  trustedTaskStates.add(trusted)
  return trusted
}

/**
 * Explicit host-driven migration for v7 states that have not recorded direction
 * samples. Existing sample decisions cannot be upgraded into trusted evidence.
 */
export async function migrateAgentTaskStateFromV7(input: unknown, options: MigrateAgentTaskStateFromV7Options): Promise<AgentTaskState> {
  if (!/^[a-f0-9]{64}$/.test(options.baseStateHash)) throw new Error('Previous agent task base state hash is invalid')
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Previous agent task state must be an object')
  const previous = input as Record<string, unknown>
  if (previous.schemaVersion !== PREVIOUS_AGENT_TASK_SCHEMA_VERSION) throw new Error('Previous agent task state must use schema version 7')
  if (Object.hasOwn(previous, 'directionSampleEvidence')) throw new Error('Previous agent task state must not contain direction sample evidence')
  if (typeof previous.stateSignature !== 'string' || !/^[a-f0-9]{64}$/.test(previous.stateSignature)
    || !verifyAgentTaskStateSignature(previous, previous.stateSignature, options.storageKey)) {
    throw new Error('Previous agent task state signature is invalid')
  }
  const legacySkuUnverified = requiresLegacySkuVerification(previous.phase, previous.resumePhase)
  const parsed = agentTaskStateSchema.parse({
    ...previous,
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    productionAttempt: 1,
    attempts: [],
    directionSampleEvidence: {},
    skuPlans: {},
    ...(legacySkuUnverified ? { skuLegacyUnverified: true } : {}),
  }) as AgentTaskState
  if (Object.keys(parsed.directionCandidates).length || Object.keys(parsed.directionReviews).length || Object.keys(parsed.selectedDirections).length) {
    throw new Error('Only v7 states without direction sample decisions can be migrated')
  }
  if (!['intake', 'analysis', 'direction-sampling'].includes(parsed.phase)
    && !(parsed.phase === 'awaiting-user' && parsed.resumePhase && ['intake', 'analysis', 'direction-sampling'].includes(parsed.resumePhase))) {
    throw new Error('Only v7 states before direction sample review can be migrated')
  }
  const sourceImages = await verifySourceImages(parsed.sourceImages)
  assertLegacyAgentTaskIdentity(parsed.taskId, sourceImages)
  parsed.sourceImages = sourceImages as unknown as AgentSourceImage[]
  const next = agentTaskStateSchema.parse({
    ...parsed,
    revision: parsed.revision + 1,
    previousStateHash: options.baseStateHash,
    transitions: [...parsed.transitions, {
      from: parsed.phase,
      to: parsed.phase,
      event: 'schema-migrated-v7-to-v8',
      at: options.now ?? new Date().toISOString(),
      ...(parsed.phase === 'awaiting-user' ? { resumePhase: parsed.resumePhase } : {}),
    }],
    stateSignature: undefined,
  }) as AgentTaskState
  const signed = deepFreeze(agentTaskStateSchema.parse({
    ...next,
    stateSignature: signAgentTaskState(next, options.storageKey),
  })) as AgentTaskState
  const trusted = deepFreeze(signed) as AgentTaskState
  verifiedSourceImages.add(trusted.sourceImages)
  trustedTaskStates.add(trusted)
  return trusted
}

/**
 * Explicitly migrate signed v8 states. Historical completions retain their
 * verified package but are marked legacy-unverified instead of fabricating a
 * learning projection that never ran.
 */
export async function migrateAgentTaskStateFromV8(input: unknown, options: MigrateAgentTaskStateFromV7Options): Promise<AgentTaskState> {
  if (!/^[a-f0-9]{64}$/.test(options.baseStateHash)) throw new Error('Previous agent task base state hash is invalid')
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Previous agent task state must be an object')
  const previous = input as Record<string, unknown>
  if (previous.schemaVersion !== AGENT_LEARNING_RECEIPT_SCHEMA_VERSION) throw new Error('Previous agent task state must use schema version 8')
  if (Object.hasOwn(previous, 'learningReceipt')) throw new Error('Previous agent task state must not contain a learning receipt')
  if (typeof previous.stateSignature !== 'string' || !/^[a-f0-9]{64}$/.test(previous.stateSignature)
    || !verifyAgentTaskStateSignature(previous, previous.stateSignature, options.storageKey)) {
    throw new Error('Previous agent task state signature is invalid')
  }
  const now = options.now ?? new Date().toISOString()
  const legacyReceipt = previous.phase === 'completed' ? {
    status: 'legacy-unverified' as const,
    eventIds: [],
    projectionVersion: 1 as const,
    receiptHash: sha256(stableJson({ taskId: previous.taskId, schemaVersion: previous.schemaVersion, stateSignature: previous.stateSignature })),
    appliedAt: now,
  } : undefined
  const legacySkuUnverified = requiresLegacySkuVerification(previous.phase, previous.resumePhase)
  const legacyReadiness = ['packaging', 'completed'].includes(String(previous.phase)) ? createLegacyAgentPublishReadiness(now) : undefined
  const parsed = agentTaskStateSchema.parse({
    ...previous,
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    productionAttempt: 1,
    attempts: [],
    skuPlans: {},
    ...(legacySkuUnverified ? { skuLegacyUnverified: true } : {}),
    ...(legacyReceipt ? { learningReceipt: legacyReceipt } : {}),
    ...(legacyReadiness ? { publishReadiness: legacyReadiness } : {}),
  }) as AgentTaskState
  const sourceImages = await verifySourceImages(parsed.sourceImages)
  assertLegacyAgentTaskIdentity(parsed.taskId, sourceImages)
  parsed.sourceImages = sourceImages as unknown as AgentSourceImage[]
  // Keep the completed predecessor binding intact: v8 package contents bind
  // baseRevision=R-1 and baseStateHash to the signed predecessor of revision R.
  // The anchor hash still advances, so restoring the old v8 bytes fails closed.
  const next = agentTaskStateSchema.parse({
    ...parsed,
    stateSignature: undefined,
  }) as AgentTaskState
  const signed = agentTaskStateSchema.parse({
    ...next,
    stateSignature: signAgentTaskState(next, options.storageKey),
  }) as AgentTaskState
  return restoreAgentTaskState(signed, { storageKey: options.storageKey, minimumRevision: signed.revision })
}

/** Explicitly migrate signed pre-SKU v9 states without rewriting their history or predecessor bindings. */
export async function migrateAgentTaskStateFromV9(input: unknown, options: MigrateAgentTaskStateFromV7Options): Promise<AgentTaskState> {
  if (!/^[a-f0-9]{64}$/.test(options.baseStateHash)) throw new Error('Previous agent task base state hash is invalid')
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Previous agent task state must be an object')
  const previous = input as Record<string, unknown>
  if (previous.schemaVersion !== AGENT_SKU_STATE_SCHEMA_VERSION) throw new Error('Previous agent task state must use schema version 9')
  if (Object.hasOwn(previous, 'skuPlans') || Object.hasOwn(previous, 'skuLegacyUnverified')) throw new Error('Previous agent task state must not contain SKU state data')
  if (typeof previous.stateSignature !== 'string' || !/^[a-f0-9]{64}$/.test(previous.stateSignature)
    || !verifyAgentTaskStateSignature(previous, previous.stateSignature, options.storageKey)) {
    throw new Error('Previous agent task state signature is invalid')
  }
  const legacySkuUnverified = requiresLegacySkuVerification(previous.phase, previous.resumePhase)
  const legacyReadiness = ['packaging', 'completed'].includes(String(previous.phase))
    ? createLegacyAgentPublishReadiness(options.now ?? new Date().toISOString())
    : undefined
  const parsed = agentTaskStateSchema.parse({
    ...previous,
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    productionAttempt: 1,
    attempts: [],
    skuPlans: {},
    ...(legacySkuUnverified ? { skuLegacyUnverified: true } : {}),
    ...(legacyReadiness ? { publishReadiness: legacyReadiness } : {}),
  }) as AgentTaskState
  const sourceImages = await verifySourceImages(parsed.sourceImages)
  assertLegacyAgentTaskIdentity(parsed.taskId, sourceImages)
  parsed.sourceImages = sourceImages as unknown as AgentSourceImage[]
  // Revision, previousStateHash and transition history deliberately stay unchanged:
  // completed package manifests bind their predecessor, not this migrated snapshot.
  const signed = agentTaskStateSchema.parse({
    ...parsed,
    stateSignature: signAgentTaskState(parsed, options.storageKey),
  }) as AgentTaskState
  return restoreAgentTaskState(signed, { storageKey: options.storageKey, minimumRevision: signed.revision })
}

/** Explicitly migrate signed pre-readiness v10 states without rewriting their history or predecessor bindings. */
export async function migrateAgentTaskStateFromV10(input: unknown, options: MigrateAgentTaskStateFromV7Options): Promise<AgentTaskState> {
  if (!/^[a-f0-9]{64}$/.test(options.baseStateHash)) throw new Error('Previous agent task base state hash is invalid')
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Previous agent task state must be an object')
  const previous = input as Record<string, unknown>
  if (previous.schemaVersion !== AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION) throw new Error('Previous agent task state must use schema version 10')
  if (Object.hasOwn(previous, 'publishReadiness')) throw new Error('Previous agent task state must not contain publish readiness data')
  if (typeof previous.stateSignature !== 'string' || !/^[a-f0-9]{64}$/.test(previous.stateSignature)
    || !verifyAgentTaskStateSignature(previous, previous.stateSignature, options.storageKey)) {
    throw new Error('Previous agent task state signature is invalid')
  }
  const legacyReadiness = ['packaging', 'completed'].includes(String(previous.phase))
    ? createLegacyAgentPublishReadiness(options.now ?? new Date().toISOString())
    : undefined
  const parsed = agentTaskStateSchema.parse({
    ...previous,
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    productionAttempt: 1,
    attempts: [],
    ...(legacyReadiness ? { publishReadiness: legacyReadiness } : {}),
  }) as AgentTaskState
  const sourceImages = await verifySourceImages(parsed.sourceImages)
  assertLegacyAgentTaskIdentity(parsed.taskId, sourceImages)
  parsed.sourceImages = sourceImages as unknown as AgentSourceImage[]
  const signed = agentTaskStateSchema.parse({
    ...parsed,
    stateSignature: signAgentTaskState(parsed, options.storageKey),
  }) as AgentTaskState
  return restoreAgentTaskState(signed, { storageKey: options.storageKey, minimumRevision: signed.revision })
}

/** Explicitly migrate signed v11 states into the immutable production-attempt schema without rewriting history. */
export async function migrateAgentTaskStateFromV11(input: unknown, options: MigrateAgentTaskStateFromV7Options): Promise<AgentTaskState> {
  if (!/^[a-f0-9]{64}$/.test(options.baseStateHash)) throw new Error('Previous agent task base state hash is invalid')
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Previous agent task state must be an object')
  const previous = input as Record<string, unknown>
  if (previous.schemaVersion !== AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION) throw new Error('Previous agent task state must use schema version 11')
  if (Object.hasOwn(previous, 'productionAttempt') || Object.hasOwn(previous, 'attempts')) {
    throw new Error('Previous agent task state must not contain production attempt data')
  }
  if (previous.productionRun && typeof previous.productionRun === 'object' && !Array.isArray(previous.productionRun)
    && Object.hasOwn(previous.productionRun, 'attempt')) {
    throw new Error('Previous agent task state must not contain production attempt data')
  }
  if (previous.publishReadiness && typeof previous.publishReadiness === 'object' && !Array.isArray(previous.publishReadiness)
    && (Object.hasOwn(previous.publishReadiness, 'productionAttempt') || Object.hasOwn(previous.publishReadiness, 'assetHashes'))) {
    throw new Error('Previous agent task state must not contain production attempt data')
  }
  if (previous.packageManifest && typeof previous.packageManifest === 'object' && !Array.isArray(previous.packageManifest)
    && Object.hasOwn(previous.packageManifest, 'productionAttempt')) {
    throw new Error('Previous agent task state must not contain production attempt data')
  }
  if (typeof previous.stateSignature !== 'string' || !/^[a-f0-9]{64}$/.test(previous.stateSignature)
    || !verifyAgentTaskStateSignature(previous, previous.stateSignature, options.storageKey)) {
    throw new Error('Previous agent task state signature is invalid')
  }
  const productionRun = previous.productionRun && typeof previous.productionRun === 'object' && !Array.isArray(previous.productionRun)
    ? { ...(previous.productionRun as Record<string, unknown>), attempt: 1 }
    : previous.productionRun
  const parsed = agentTaskStateSchema.parse({
    ...previous,
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    productionAttempt: 1,
    attempts: [],
    ...(productionRun ? { productionRun } : {}),
  }) as AgentTaskState
  const sourceImages = await verifySourceImages(parsed.sourceImages)
  assertLegacyAgentTaskIdentity(parsed.taskId, sourceImages)
  parsed.sourceImages = sourceImages as unknown as AgentSourceImage[]
  // Revision, previousStateHash and transition history deliberately stay unchanged:
  // completed package manifests bind their predecessor, not this migrated snapshot.
  const signed = agentTaskStateSchema.parse({
    ...parsed,
    stateSignature: signAgentTaskState(parsed, options.storageKey),
  }) as AgentTaskState
  return restoreAgentTaskState(signed, { storageKey: options.storageKey, minimumRevision: signed.revision })
}

/** Explicitly migrate signed v12 states into complete-delivery schema 13 without inventing complete artifacts. */
export async function migrateAgentTaskStateFromV12(input: unknown, options: MigrateAgentTaskStateFromV7Options): Promise<AgentTaskState> {
  if (!/^[a-f0-9]{64}$/.test(options.baseStateHash)) throw new Error('Previous agent task base state hash is invalid')
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Previous agent task state must be an object')
  const previous = input as Record<string, unknown>
  if (previous.schemaVersion !== AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION) throw new Error('Previous agent task state must use schema version 12')
  if (Object.hasOwn(previous, 'packageFormat') || Object.hasOwn(previous, 'artifacts') || Object.hasOwn(previous, 'contentsHash')) {
    throw new Error('Previous agent task state must not contain complete package data')
  }
  if (previous.packageManifest && typeof previous.packageManifest === 'object' && !Array.isArray(previous.packageManifest)
    && (Object.hasOwn(previous.packageManifest, 'packageFormat') || Object.hasOwn(previous.packageManifest, 'artifacts') || Object.hasOwn(previous.packageManifest, 'contentsHash'))) {
    throw new Error('Previous agent task state must not contain complete package data')
  }
  if (typeof previous.stateSignature !== 'string' || !/^[a-f0-9]{64}$/.test(previous.stateSignature)
    || !verifyAgentTaskStateSignature(previous, previous.stateSignature, options.storageKey)) {
    throw new Error('Previous agent task state signature is invalid')
  }
  if (sha256(JSON.stringify(previous, null, 2) + '\n') !== options.baseStateHash) {
    throw new Error('Previous agent task base state hash does not match the signed v12 state')
  }
  // A v13 snapshot does not change revision, predecessor bindings, history or
  // legacy package/learning/readiness semantics. In particular, a completed v12
  // task keeps its legacy manifest and is not relabeled complete-v1.
  const parsed = agentTaskStateSchema.parse({ ...previous, schemaVersion: AGENT_TASK_SCHEMA_VERSION }) as AgentTaskState
  if (parsed.phase !== 'completed') {
    const sourceImages = await verifySourceImages(parsed.sourceImages)
    assertLegacyAgentTaskIdentity(parsed.taskId, sourceImages)
    parsed.sourceImages = sourceImages as unknown as AgentSourceImage[]
  } else {
    assertLegacyAgentTaskIdentity(parsed.taskId, parsed.sourceImages)
  }
  const signed = agentTaskStateSchema.parse({
    ...parsed,
    stateSignature: signAgentTaskState(parsed, options.storageKey),
  }) as AgentTaskState
  return restoreAgentTaskState(signed, { storageKey: options.storageKey, minimumRevision: signed.revision })
}

/** Explicitly migrate signed v13 states into the evidence-backed understanding schema without rewriting history. */
export async function migrateAgentTaskStateFromV13(input: unknown, options: MigrateAgentTaskStateFromV7Options): Promise<AgentTaskState> {
  if (!/^[a-f0-9]{64}$/.test(options.baseStateHash)) throw new Error('Previous agent task base state hash is invalid')
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new Error('Previous agent task state must be an object')
  const previous = input as Record<string, unknown>
  if (previous.schemaVersion !== AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION) throw new Error('Previous agent task state must use schema version 13')
  if (['requirements', 'understanding', 'understandingHistory', 'understandingRevision'].some((key) => Object.hasOwn(previous, key))) {
    throw new Error('Previous agent task state must not contain understanding data')
  }
  if (typeof previous.stateSignature !== 'string' || !/^[a-f0-9]{64}$/.test(previous.stateSignature)
    || !verifyAgentTaskStateSignature(previous, previous.stateSignature, options.storageKey)) {
    throw new Error('Previous agent task state signature is invalid')
  }
  if (sha256(JSON.stringify(previous, null, 2) + '\n') !== options.baseStateHash) {
    throw new Error('Previous agent task base state hash does not match the signed v13 state')
  }
  const parsed = agentTaskStateSchema.parse({
    ...previous,
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    understandingHistory: [],
    understandingRevision: 0,
  }) as AgentTaskState
  if (parsed.phase !== 'completed') {
    const sourceImages = await verifySourceImages(parsed.sourceImages)
    assertLegacyAgentTaskIdentity(parsed.taskId, sourceImages)
    parsed.sourceImages = sourceImages as unknown as AgentSourceImage[]
  } else {
    assertLegacyAgentTaskIdentity(parsed.taskId, parsed.sourceImages)
  }
  const signed = agentTaskStateSchema.parse({
    ...parsed,
    stateSignature: signAgentTaskState(parsed, options.storageKey),
  }) as AgentTaskState
  return restoreAgentTaskState(signed, { storageKey: options.storageKey, minimumRevision: signed.revision })
}

export async function restoreAgentTaskState(input: unknown, options: RestoreAgentTaskStateOptions): Promise<AgentTaskState> {
  if (!Number.isInteger(options.minimumRevision) || options.minimumRevision < 0) throw new Error('Minimum agent task revision must be a non-negative integer')
  const state = agentTaskStateSchema.parse(input) as AgentTaskState
  if (!state.stateSignature) throw new Error('Restoring an agent task state requires a state signature')
  if (!verifyAgentTaskStateSignature(state, state.stateSignature, options.storageKey)) {
    throw new Error('Agent task state signature is invalid')
  }
  if (state.learningReceipt?.status === 'applied') assertAgentLearningReceipt(state.learningReceipt, options.storageKey)
  if (state.revision < options.minimumRevision) throw new Error('Agent task state revision is older than the persisted high-water mark')

  // A completed state is a portable deliverable. Validate the package and its
  // member bytes before any original source, sample or output path is read.
  // Live states continue to revalidate their working files on every restore.
  if (state.phase === 'completed') {
    const manifest = state.packageManifest
    if (!manifest) throw new Error('Completed agent task state requires a package manifest')
    let verifiedPackage: Awaited<ReturnType<typeof verifyAgentPackagePath>>
    try {
      verifiedPackage = await verifyAgentPackagePath(
        state,
        manifest.packagePath,
        manifest.createdAt,
        { revision: manifest.baseRevision, stateHash: manifest.baseStateHash },
        manifest.packageFormat === 'complete-v1',
        manifest.schemaVersion,
      )
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new Error('Package path does not exist or cannot be read')
      throw error
    }
    if (verifiedPackage.hash !== manifest.packageHash) throw new Error('Package hash does not match the verified manifest')
    if (manifest.packageFormat === 'complete-v1') {
      const completeManifest = manifest as AgentPackageManifest & { packageFormat: 'complete-v1' }
      await verifyCompletePackageArtifactsAsync(state, completeManifest, {
        revision: manifest.baseRevision,
        stateHash: manifest.baseStateHash,
      })
    }
    if (manifest.baseRevision !== state.revision - 1 || manifest.baseStateHash !== state.previousStateHash) {
      throw new Error('Package manifest is not bound to the completed task predecessor state')
    }
    if (manifest.productionAttempt !== undefined && manifest.productionAttempt !== state.productionAttempt) {
      throw new Error('Package manifest production attempt does not match the completed task')
    }
    if (state.productionAttempt > 1 && manifest.productionAttempt !== state.productionAttempt) {
      throw new Error('Completed task requires a production attempt binding in its package manifest')
    }
    assertAgentTaskIdentity(state.taskId, state.sourceImages)
  } else {
  const sourceImages = await verifySourceImages(state.sourceImages)
  assertAgentTaskIdentity(state.taskId, sourceImages)
  state.sourceImages = sourceImages as unknown as AgentSourceImage[]
  assertAgentDeliveryMatchesState(state.delivery, {
    groups: state.groups,
    sourceImages: state.sourceImages,
    selectedDirections: state.selectedDirections,
    categoryProfile: state.categoryProfile,
    skuPlans: state.skuPlans,
  })
  if (state.publishReadiness && state.publishReadiness.status !== 'legacy-unverified') {
    verifyAgentPublishReadiness(state.publishReadiness, agentPublishReadinessInput(state, state.publishReadiness.evaluatedAt))
  }
  state.directionReviews = Object.fromEntries(await Promise.all(
    Object.entries(state.directionReviews).map(async ([productId, reviews]) => {
      const group = state.groups.find((item) => item.productId === productId)
      if (!group) throw new Error('Direction sample reviews reference an unknown product group')
      const sourceImages = group.sourceImageIds.map((id) => {
        const image = state.sourceImages.find((item) => item.id === id)
        if (!image) throw new Error('Direction sample reviews reference an unknown source image')
        return image
      })
      const evidence = state.directionSampleEvidence[productId]
      const selectedSourceImageId = evidence?.sourceImageId
        ?? (sourceImages.length === 1 ? sourceImages[0]!.id : undefined)
      const selectedSource = selectedSourceImageId
        ? sourceImages.find((image) => image.id === selectedSourceImageId)
        : undefined
      if (!selectedSource) {
        throw new Error('Direction sample reviews require a selected source image for multi-source product groups')
      }
      return [productId, await verifyDirectionSampleReviews(reviews, {
        sourceImage: selectedSource,
        candidates: state.directionCandidates[productId] ?? [],
      })]
    }),
  )) as unknown as AgentTaskState['directionReviews']
  for (const [productId, evidence] of Object.entries(state.directionSampleEvidence)) {
    const group = state.groups.find((item) => item.productId === productId)
    const analysis = state.productAnalyses.find((item) => item.productId === productId)
    if (!group || !analysis || !state.categoryProfile) throw new Error('Direction sample evidence is missing its product analysis context')
    const verified = await verifyAgentDirectionSampleEvidence(evidence, {
      taskId: state.taskId,
      productId,
      sourceImages: group.sourceImageIds.map((id) => {
        const image = state.sourceImages.find((item) => item.id === id)
        if (!image) throw new Error('Direction sample evidence references an unknown source image')
        return { id: image.id, hash: image.hash }
      }),
      analysis,
      categoryProfile: state.categoryProfile,
      candidates: state.directionCandidates[productId] ?? [],
      reviews: state.directionReviews[productId] ?? [],
    })
    state.directionSampleEvidence[productId] = verified
  }
  if (state.assets.length > 0) state.assets = await verifyAgentAssetReferences(state.assets) as unknown as AgentAssetReference[]
  for (const attempt of state.attempts) {
    await verifyAgentAssetReferences(attempt.assets)
  }
  if (state.detailPages && state.detailPages.length > 0) {
    for (const page of state.detailPages) {
      await verifyAgentDetailPageEvidence(state, page, state.assets)
    }
  }
  }
  const trusted = deepFreeze(state) as AgentTaskState
  verifiedSourceImages.add(trusted.sourceImages)
  trustedTaskStates.add(trusted)
  return trusted
}

export function createAgentTaskId(sourceImages: VerifiedAgentSourceImages): string {
  assertVerifiedAgentSourceImages(sourceImages)
  return 'agent_task_' + randomBytes(12).toString('hex')
}

/**
 * Current-schema restoration accepts historical deterministic IDs and new
 * random per-creation instance IDs. The latter cannot be recomputed from
 * source files, so their authenticity is bound by the signed state.
 */
function assertAgentTaskIdentity(taskId: string, sourceImages: readonly AgentSourceImage[]): void {
  if (taskId === legacyAgentTaskIdFromSourceIdentity(sourceImages) || agentTaskIdPattern.test(taskId)) return
  throw new Error('Task ID does not match the verified source image identity')
}

/** Old schema versions always used the deterministic source-image identity; never relax this to format-only. */
function assertLegacyAgentTaskIdentity(taskId: string, sourceImages: readonly AgentSourceImage[]): void {
  if (taskId === legacyAgentTaskIdFromSourceIdentity(sourceImages)) return
  throw new Error('Task ID does not match the verified source image identity')
}

/** Kept for legacy fixtures and audit tooling; never used for new task IDs. */
export function legacyAgentTaskIdFromSourceIdentity(sourceImages: readonly AgentSourceImage[]): string {
  const identity = sourceImages.map((image) => ({ id: image.id, hash: image.hash })).sort((a, b) => compareCodeUnits(a.id, b.id))
  return 'agent_task_' + sha256(JSON.stringify(identity)).slice(0, 24)
}
