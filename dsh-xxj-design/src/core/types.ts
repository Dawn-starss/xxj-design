import type { ComfyWorkflowDefinition } from '../providers/comfyWorkflow.ts'

export type AssetKind = 'main' | 'detail'

export type FactSource = 'user' | 'image' | 'reference' | 'inferred'

export type Confidence = 'high' | 'medium' | 'low'

export interface ProductFact {
  key: string
  value: string
  source: FactSource
  confidence: Confidence
  evidenceRefs: string[]
  requiresUserConfirmation: boolean
}

export interface ProductSourceImage {
  id: string
  path: string
  hash: string
  width: number
  height: number
}

export interface SkuMetadata {
  skuId: string
  name: string
  specs: Record<string, string>
  imagePath: string
}

export interface ProductFacts {
  productId: string
  sourceImages: ProductSourceImage[]
  facts: ProductFact[]
  observedVisuals: string[]
  uncertainties: string[]
  forbiddenClaims: string[]
  skuMetadata: SkuMetadata[]
}

export type AttributeScope = 'product' | 'sku'

export interface PublishAttributeDefinition {
  key: string
  label: string
  scope: AttributeScope
  required: boolean
  important: boolean
  deprecated?: boolean | undefined
  allowedValues?: string[] | undefined
}

export interface SkuClassificationCategory {
  id: string
  label: string
  requiredAttributes: string[]
}

export interface CategoryPublishSchema {
  version: string
  importantAttributes: PublishAttributeDefinition[]
  deprecatedAttributes: string[]
  requiredProductFields: string[]
  requiredAssetRoles: string[]
  requiredLogisticsFields: string[]
  skuClassification: {
    required: boolean
    categories: SkuClassificationCategory[]
  }
}

export interface CategoryProfile {
  categoryId: string
  parentId?: string | undefined
  attributeDictionary: string[]
  materialTerms: string[]
  craftTerms: string[]
  sceneTerms: string[]
  audienceTerms: string[]
  priceBands: Array<{ min: number; max: number; currency: string }>
  mainImageRoles: string[]
  detailNarratives: string[][]
  platformConstraints: string[]
  prohibitedClaims: string[]
  publishSchema: CategoryPublishSchema
  version: string
}

export type AttributeCandidateStatus = 'pending' | 'confirmed' | 'rejected'

export interface AttributeCandidate {
  key: string
  value: string
  scope: AttributeScope
  source: FactSource
  confidence: Confidence
  evidenceRefs: string[]
  status: AttributeCandidateStatus
  confirmedValue?: string | undefined
}

export interface AttributeDecision {
  key: string
  status: 'confirmed' | 'rejected'
  value?: string | undefined
}

export type SkuClassificationStatus = 'pending' | 'confirmed' | 'rejected'

export interface SkuClassification {
  skuId: string
  categoryId: string
  attributeValues: Record<string, string>
  status: SkuClassificationStatus
}

export interface SkuClassificationDecision {
  skuId: string
  categoryId: string
  attributeValues: Record<string, string>
}

export interface PublishInputFile {
  userFacts?: ProductFact[] | undefined
  attributeDecisions?: AttributeDecision[] | undefined
  skuMetadata?: SkuMetadata[] | undefined
  skuClassificationDecisions?: SkuClassificationDecision[] | undefined
  title?: string | undefined
  logistics?: PublishLogistics | undefined
}

export interface PublishLogistics {
  dispatchTime?: string | undefined
  dispatchLocation?: string | undefined
  deliveryMethod?: string | undefined
  returnService?: string | undefined
}

export interface PreflightCheck {
  code: string
  status: 'passed' | 'needs-human' | 'failed'
  message: string
  field?: string | undefined
  skuId?: string | undefined
}

export interface PublishPreflightReport {
  status: 'passed' | 'needs-human' | 'failed'
  checkedAt: string
  categoryId: string
  canAutoPublish: boolean
  importantAttributeChecks: PreflightCheck[]
  skuClassificationChecks: PreflightCheck[]
  requiredFieldChecks: PreflightCheck[]
  assetChecks: PreflightCheck[]
  logisticsChecks: PreflightCheck[]
}

export interface SceneVariant {
  key: string
  sceneId: 'neutral-studio' | 'warm-linen' | 'cool-stone' | 'soft-lifestyle'
  sceneDirection: string
  lightingDirection: string
  compositionId: 'center' | 'lower-third' | 'rule-of-thirds' | 'lower-right'
  compositionDirection: string
  productScale: number
  denoise: number
}

export type ImageProcessingRoute =
  | 'direct-reference-image'
  | 'source-preserving-img2img'
  | 'source-preserving-layout'
  | 'mask-composite'
  | 'white-background-composite'

export interface AssetSpec {
  id: string
  kind: AssetKind
  role: string
  salesTask: string
  width: number
  height: number
  sourceImageId: string
  headline?: string | undefined
  subline?: string | undefined
  requiredFacts: string[]
  /** Style profile id from the style registry ("what it feels like"). */
  styleDirectionId?: string | undefined
  /** Concrete direction the asset was planned from ("how this shot is built"). */
  directionId?: string | undefined
  /** Detail module and layout chosen by the asset matrix, when one planned the slot. */
  moduleId?: string | undefined
  layoutId?: string | undefined
  /** Explicit local workflow selection pinned into the frozen delivery plan. */
  workflowId?: string | undefined
  /** Explicit image-processing semantics pinned into a new delivery plan. */
  processingRoute?: ImageProcessingRoute | undefined
  sceneVariant?: SceneVariant | undefined
  priority: number
}

export type WorkflowRoute =
  | 'sharp-layout'
  | 'comfyui-img2img'
  | 'comfyui-inpaint'
  | 'cloud-explore'

export interface StructuredPrompt {
  positivePrompt: string
  negativePrompt: string
  subjectLocks: string[]
  sceneBrief: string
  lightingBrief: string
  compositionBrief: string
  colorBrief: string
  controlHints: string[]
  textExclusion: string[]
  uncertaintyFlags: string[]
  workflowRoute: WorkflowRoute
  confidence: number
  reasoningSummary: string
}

export interface ProviderCapabilities {
  referenceImages: boolean
  imageToImage: boolean
  maskInpaint: boolean
  textRendering: boolean
  maxBatch: number
  supportedRatios: string[]
  localOnly: boolean
  costPerImage?: number | undefined
  /** Trusted upper bound in CNY for one generate call. */
  costPerImageCny?: number | undefined
}

export interface GenerationBudget {
  allowCloud: boolean
  maxCloudCalls: number
  maxTotalCalls: number
}

export interface GenerationPrivacy {
  allowUpload: boolean
}

export interface GenerationRequest {
  idempotencyKey: string
  assetSpec: AssetSpec
  sourceImages: string[]
  prompt: StructuredPrompt
  providerId: string
  workflowId?: string | undefined
  seed?: number | undefined
  budget: GenerationBudget
  privacy: GenerationPrivacy
}

export interface GenerationResult {
  assetId: string
  providerId: string
  model?: string | undefined
  workflowId?: string | undefined
  seed?: number | undefined
  outputPaths: string[]
  editableLayers: string[]
  usage: {
    attempts: number
    successes: number
    cloudCalls: number
    /** Actual POST /prompt submission attempts made by a local ComfyUI provider. */
    promptSubmitAttempts?: number | undefined
    /** Verified CNY charge supplied by the transport, when available. */
    actualCostCny?: number | undefined
    tokens?: number | undefined
  }
  warnings: string[]
  provenance: {
    inputHashes: string[]
    promptVersion: string
    createdAt: string
    executionId?: string | undefined
    requestHash?: string | undefined
    workflowHash?: string | undefined
    endpointOrigin?: string | undefined
  }
}

export type ReviewStatus = 'passed' | 'failed' | 'needs-human'

export interface ReviewIssue {
  severity: 'info' | 'warning' | 'error'
  code: string
  message: string
  assetId?: string | undefined
}

export interface ReviewReport {
  status: ReviewStatus
  issues: ReviewIssue[]
  checkedAt: string
  reviewer: 'local-rules' | 'vision-ai' | 'human'
}

export type LearningEventType =
  | 'direction-choice'
  | 'generation'
  | 'review'
  | 'feedback'
  | 'edit'
  | 'sku-confirmed'
  | 'sku-corrected'

export interface LearningEvent {
  id: string
  productId: string
  assetId?: string | undefined
  eventType: LearningEventType
  payload: Record<string, unknown>
  createdAt: string
}

export interface PromptRunRecord {
  id: string
  inputHash: string
  prompt: StructuredPrompt
  model?: string | undefined
  version: string
  createdAt: string
  updatedAt: string
  /** Optional persistence-ready prompt engineering audit payload. */
  audit?: unknown
}

export interface GenerationRunRecord {
  id: string
  productId: string
  assetId: string
  providerId: string
  promptRunId?: string | undefined
  seed?: number | undefined
  status: 'completed' | 'failed'
  usage: GenerationResult['usage']
  createdAt: string
  updatedAt: string
}

export interface DesignPreference {
  id: string
  scope: string
  key: string
  value: string
  weight: number
  createdAt: string
  updatedAt: string
}

export interface AppearanceLedgerEntry {
  id: string
  productId: string
  directionId: string
  choice: 'selected' | 'rejected' | 'shortlisted'
  reason: string
  createdAt: string
  updatedAt: string
}

export interface DirectionChoice {
  id: string
  productId: string
  candidateId: string
  directionId?: string | undefined
  selected: boolean
  feedback?: string | undefined
  createdAt: string
  updatedAt: string
}

export interface StyleFeedback {
  id: string
  assetId: string
  styleId: string
  outcome: 'accepted' | 'rejected' | 'needs-work'
  score?: number | undefined
  note?: string | undefined
  createdAt: string
  updatedAt: string
}

export interface StylePlanningContext {
  preferredStyleDirectionId?: string | undefined
  reasons: string[]
}

export interface LearningSummary {
  databasePath: string
  promptRuns: number
  generationRuns: number
  preferences: number
  appearanceEntries: number
  directionChoices: number
  styleFeedback: number
  events: number
}

export interface ProviderHealth {
  ok: boolean
  detail?: string | undefined
}

export interface ProviderContext {
  signal?: AbortSignal | undefined
  now?: (() => Date) | undefined
  workflow?: ComfyWorkflowDefinition | undefined
  workflowPath?: string | undefined
  comfyBaseUrl?: string | undefined
}

export interface ImageProvider {
  readonly id: string
  readonly capabilities: ProviderCapabilities
  healthcheck(context?: ProviderContext): Promise<ProviderHealth>
  generate(request: GenerationRequest, context: ProviderContext): Promise<GenerationResult>
}
