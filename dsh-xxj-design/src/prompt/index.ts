export type {
  PromptBuildInput, PromptBuildOptions, PromptBuildResult, PromptAIAdapter,
  AIStructuredPromptPatch, PromptAuditRecord, PromptValidationResult, PromptValidationIssue,
  PromptFailureAttribution, PromptFailureCategory, RegenerationSuggestion, RegenerationAction,
  DirectionPromptContext,
} from './types.ts'
export { buildPrompt, hashPromptInput, PROMPT_VERSION, ADAPTER_FALLBACK_FLAG } from './engine.ts'
export { validatePromptFacts, validatePromptField } from './validation.ts'
export {
  PRODUCT_PIXEL_LOCK,
  classifyPromptLocks,
  buildHardNegativeLocks,
  isUnconfirmedSensitiveUse,
  type PromptLockLayer,
  type PromptLockLayers,
} from './locks.ts'
export { attributPromptFailure, suggestRegeneration, revisePrompt } from './revision.ts'
export { promptBuildInputSchema, aiStructuredPromptPatchSchema, promptFailureAttributionSchema, regenerationSuggestionSchema } from './schemas.ts'
export { buildStructuredPrompt } from './builder.ts'
