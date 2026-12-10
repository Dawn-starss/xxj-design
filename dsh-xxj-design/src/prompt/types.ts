import type {
  AssetSpec, CategoryProfile, GenerationBudget, ProductFacts, ProviderCapabilities,
  PromptRunRecord, ReviewIssue, StructuredPrompt,
} from '../core/types.ts'
import type { PromptLockLayers } from './locks.ts'

/** Direction context derived from the selected direction candidate. */
export interface DirectionPromptContext {
  readonly directionId: string
  readonly palette: readonly string[]
  readonly composition: string
  readonly lighting: string
  readonly backgroundGuidance: string
  readonly positiveHint?: string | undefined
  readonly negativeHint?: string | undefined
  /** Human-readable direction name, used for AI guidance and audit. */
  readonly name?: string | undefined
  /** Why this direction was chosen; descriptive only, never a fact source. */
  readonly rationale?: string | undefined
  /** Style profile this direction draws from. */
  readonly styleId?: string | undefined
}

/** All factual and execution inputs for section 8.1. Adapters never receive live clients. */
export interface PromptBuildInput {
  productFacts: ProductFacts
  categoryProfile: CategoryProfile
  assetSpec: AssetSpec
  /** Selected direction; when present it drives scene/lighting/composition briefs. */
  direction?: DirectionPromptContext | undefined
  styleDirection?: { id: string; direction: string; positiveHint?: string } | undefined
  userCopy?: { headline?: string; subline?: string } | undefined
  experience?: { summary?: string; rules?: string[]; sampleIds?: string[] } | undefined
  provider: { id: string; capabilities: ProviderCapabilities }
  budget: GenerationBudget
  workflowVersion?: string | undefined
  revisionInstructions?: string[] | undefined
}

export interface PromptBuildOptions {
  adapter?: PromptAIAdapter | undefined
  model?: string | undefined
  seed?: number | undefined
  now?: (() => Date) | undefined
  parentRunId?: string | undefined
  parentRevision?: number | undefined
  signal?: AbortSignal | undefined
}

/** Injectable boundary. Implementations are responsible for their own networking policy. */
export interface PromptAIAdapter {
  readonly id: string
  build(input: PromptBuildInput, context: { signal?: AbortSignal | undefined; now?: (() => Date) | undefined }): Promise<unknown>
}

/** AI may only author descriptive fields; factual locks remain locally authoritative. */
export type AIStructuredPromptPatch = Pick<StructuredPrompt,
  'positivePrompt' | 'negativePrompt' | 'sceneBrief' | 'lightingBrief' |
  'compositionBrief' | 'colorBrief' | 'controlHints' | 'reasoningSummary'>

export type PromptValidationIssue = ReviewIssue & { field?: string | undefined }
export interface PromptValidationResult {
  valid: boolean
  issues: PromptValidationIssue[]
  checkedFactKeys: string[]
  checkedAt: string
}

export type PromptFailureCategory = 'prompt' | 'facts' | 'provider' | 'workflow' | 'needs-human'
export interface PromptFailureAttribution {
  category: PromptFailureCategory
  code: string
  summary: string
  evidence: ReviewIssue[]
  confidence: number
  promptRelated: boolean
}

export type RegenerationAction = 'revise-prompt' | 'adjust-parameters' | 'human-review' | 'no-retry'
export interface RegenerationSuggestion {
  action: RegenerationAction
  reason: string
  instructions: string[]
  requiresHuman: boolean
}

/** Persistence-ready extension of PromptRunRecord for section 8.4 audit requirements. */
export interface PromptAuditRecord extends PromptRunRecord {
  productId: string
  assetId: string
  categoryId: string
  parentRunId?: string | undefined
  revision: number
  source: 'local-rules' | 'ai'
  fallbackReason?: string | undefined
  /** D2 field-level rollback evidence. */
  rejectedFields?: Array<{ field: string; reason: string }> | undefined
  /** D2 four-layer lock audit: L1 product / L2 fact / L3 scene / L4 style. */
  lockLayers?: PromptLockLayers | undefined
  seed?: number | undefined
  workflowVersion?: string | undefined
  validation: PromptValidationResult
  attribution?: PromptFailureAttribution | undefined
  suggestion?: RegenerationSuggestion | undefined
  rating?: number | undefined
  humanChoice?: 'selected' | 'rejected' | 'shortlisted' | undefined
}

export interface PromptBuildResult {
  prompt: StructuredPrompt
  audit: PromptAuditRecord
  validation: PromptValidationResult
  generation: {
    mode: 'local-rules' | 'ai'
    adapterId?: string | undefined
    fallbackReason?: string | undefined
    rejectedFields?: Array<{ field: string; reason: string }> | undefined
    uncertaintyFlags: string[]
  }
  warnings: string[]
}
