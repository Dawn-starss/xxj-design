import { createHash } from 'node:crypto'
import { assetSpecSchema, categoryProfileSchema, productFactsSchema } from '../core/schemas.ts'
import type { StructuredPrompt } from '../core/types.ts'
import { isConfirmedFact } from '../core/facts.ts'
import { aiStructuredPromptPatchSchema, promptBuildInputSchema } from './schemas.ts'
import { applyAIPatch, buildLocalPrompt, unique } from './local.ts'
import { validatePromptFacts } from './validation.ts'
import type {
  AIStructuredPromptPatch, PromptAuditRecord, PromptBuildInput,
  PromptBuildOptions, PromptBuildResult,
} from './types.ts'

/**
 * v5: the selected direction now participates in prompt construction and hashing,
 * and scene prompts keep the AI-authored positive text. v4 audits stay readable.
 */
export const PROMPT_VERSION = 'prompt-v5'
export const ADAPTER_FALLBACK_FLAG = 'AI 适配器未配置，使用本地规则模板，提示词表达待确认'
const AI_REJECTED_FLAG = 'AI 输出未通过 Schema 或事实校验，已回退本地规则模板'

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonical(item)]))
  }
  return value
}

export function hashPromptInput(input: PromptBuildInput): string {
  return createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex')
}

function validationError(messages: string[]): Error {
  return new Error(messages.join('; '))
}

function adapterSafeInput(input: PromptBuildInput): PromptBuildInput {
  return structuredClone({
    ...input,
    productFacts: {
      ...input.productFacts,
      facts: input.productFacts.facts.filter(isConfirmedFact),
      observedVisuals: [],
    },
  })
}

/** Local-first entry point. No default adapter exists, so no external API can be called. */
export async function buildPrompt(
  rawInput: PromptBuildInput, options: PromptBuildOptions = {},
): Promise<PromptBuildResult> {
  const input = promptBuildInputSchema.parse({
    ...rawInput,
    productFacts: productFactsSchema.parse(rawInput.productFacts),
    categoryProfile: categoryProfileSchema.parse(rawInput.categoryProfile),
    assetSpec: assetSpecSchema.parse(rawInput.assetSpec),
  }) as unknown as PromptBuildInput
  const now = options.now ?? (() => new Date())
  const warnings: string[] = []
  const local = buildLocalPrompt(input)
  warnings.push(...local.warnings)
  let prompt: StructuredPrompt = local.prompt
  let mode: 'local-rules' | 'ai' = 'local-rules'
  let fallbackReason: string | undefined
  let adapterId: string | undefined
  const adapter = options.adapter
  if (!adapter) {
    fallbackReason = 'AI 适配器未配置'
    prompt = { ...prompt, uncertaintyFlags: unique([...prompt.uncertaintyFlags, ADAPTER_FALLBACK_FLAG]) }
  } else {
    adapterId = adapter.id
    try {
      const response = await adapter.build(adapterSafeInput(input), { now, signal: options.signal })
      const parsedPatch = aiStructuredPromptPatchSchema.safeParse(response)
      if (!parsedPatch.success) throw validationError(parsedPatch.error.issues.map((issue) => issue.path.join('.') + ': ' + issue.message))
      const candidate = applyAIPatch(local.prompt, parsedPatch.data as AIStructuredPromptPatch)
      const candidateValidation = validatePromptFacts(input, candidate, now())
      if (!candidateValidation.valid) throw validationError(candidateValidation.issues.map((issue) => issue.message))
      prompt = candidate
      mode = 'ai'
    } catch (error) {
      fallbackReason = error instanceof Error ? error.message : String(error)
      prompt = { ...local.prompt, uncertaintyFlags: unique([...local.prompt.uncertaintyFlags, AI_REJECTED_FLAG]) }
      warnings.push('AI 适配器失败，已回退本地规则：' + fallbackReason)
    }
  }
  const validation = validatePromptFacts(input, prompt, now())
  const createdAt = now().toISOString()
  const inputHash = hashPromptInput(input)
  const promptHash = createHash('sha256').update(JSON.stringify(canonical(prompt))).digest('hex')
  const revision = options.parentRevision ?? 1
  const id = createHash('sha256').update(inputHash + ':' + promptHash + ':' + revision + ':' + (options.parentRunId ?? '')).digest('hex').slice(0, 24)
  const audit: PromptAuditRecord = {
    id, productId: input.productFacts.productId, assetId: input.assetSpec.id,
    categoryId: input.categoryProfile.categoryId, parentRunId: options.parentRunId,
    revision, source: mode, fallbackReason, inputHash, prompt, model: options.model ?? adapterId,
    version: PROMPT_VERSION, createdAt, updatedAt: createdAt, seed: options.seed,
    workflowVersion: input.workflowVersion, validation,
  }
  return {
    prompt, audit, validation,
    generation: { mode, adapterId, fallbackReason, uncertaintyFlags: prompt.uncertaintyFlags },
    warnings,
  }
}
