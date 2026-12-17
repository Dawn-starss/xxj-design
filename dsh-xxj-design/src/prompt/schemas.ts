import { z } from 'zod'
import { providerCapabilitiesSchema } from '../core/schemas.ts'

const text = z.string().trim().min(1)
export const promptBuildInputSchema = z.object({
  productFacts: z.object({}).passthrough(),
  categoryProfile: z.object({}).passthrough(),
  assetSpec: z.object({
    id: text, role: text, width: z.number().int().positive(), height: z.number().int().positive(),
    requiredFacts: z.array(z.string()), headline: text.optional(), subline: text.optional(),
  }).passthrough(),
  direction: z.object({
    directionId: text,
    palette: z.array(z.string()),
    composition: text,
    lighting: text,
    backgroundGuidance: text,
    positiveHint: text.optional(),
    negativeHint: text.optional(),
    name: text.optional(),
    rationale: text.optional(),
    styleId: text.optional(),
  }).strict().optional(),
  styleDirection: z.object({ id: text, direction: text, positiveHint: text.optional() }).strict().optional(),
  userCopy: z.object({ headline: text.optional(), subline: text.optional() }).strict().optional(),
  experience: z.object({ summary: text.optional(), rules: z.array(text).optional(), sampleIds: z.array(text).optional() }).strict().optional(),
  provider: z.object({ id: text, capabilities: providerCapabilitiesSchema }).strict(),
  budget: z.object({
    allowCloud: z.boolean(), maxCloudCalls: z.number().int().nonnegative(),
    maxTotalCalls: z.number().int().positive(),
  }).strict(),
  workflowVersion: text.optional(),
  revisionInstructions: z.array(text).optional(),
}).superRefine((value, ctx) => {
  if (!value.budget.allowCloud && value.budget.maxCloudCalls > 0) {
    ctx.addIssue({ code: 'custom', message: 'maxCloudCalls must be zero when cloud is disabled', path: ['budget', 'maxCloudCalls'] })
  }
  if (value.budget.maxCloudCalls > value.budget.maxTotalCalls) {
    ctx.addIssue({ code: 'custom', message: 'maxCloudCalls cannot exceed maxTotalCalls', path: ['budget', 'maxCloudCalls'] })
  }
})

export const aiStructuredPromptPatchSchema = z.object({
  positivePrompt: text,
  negativePrompt: z.string(),
  sceneBrief: text,
  lightingBrief: text,
  compositionBrief: text,
  colorBrief: text,
  controlHints: z.array(z.string()),
  reasoningSummary: text,
}).strict()

/**
 * Qwen keeps the authored prompt strings byte-for-byte (including leading/trailing
 * spaces and punctuation). Natural-language validation is applied separately so
 * the error names the exact prompt field.
 */
export const qwenAiStructuredPromptPatchSchema = z.object({
  positivePrompt: z.string(),
  negativePrompt: z.string(),
  sceneBrief: text,
  lightingBrief: text,
  compositionBrief: text,
  colorBrief: text,
  controlHints: z.array(z.string()),
  reasoningSummary: text,
}).strict()

export const promptFailureAttributionSchema = z.object({
  category: z.enum(['prompt', 'facts', 'provider', 'workflow', 'needs-human']),
  code: text, summary: text, evidence: z.array(z.object({
    severity: z.enum(['info', 'warning', 'error']), code: text, message: text,
    assetId: text.optional(),
  }).strict()),
  confidence: z.number().min(0).max(1),
  promptRelated: z.boolean(),
}).strict()

export const regenerationSuggestionSchema = z.object({
  action: z.enum(['revise-prompt', 'adjust-parameters', 'human-review', 'no-retry']),
  reason: text, instructions: z.array(text), requiresHuman: z.boolean(),
}).strict()
