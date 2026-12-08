import type {
  AssetSpec, CategoryProfile, GenerationBudget, ProductFacts, ProviderCapabilities,
  PromptRunRecord, ReviewIssue, StructuredPrompt,
} from '../core/types.ts'

/** All factual and execution inputs for section 8.1. Adapters never receive live clients. */
export interface PromptBuildInput {
  productFacts: ProductFacts
  categoryProfile: CategoryProfile
  assetSpec: AssetSpec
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
    uncertaintyFlags: string[]
  }
  warnings: string[]
}
