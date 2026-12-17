import { createHash } from 'node:crypto'
import { assetSpecSchema, categoryProfileSchema, productFactsSchema } from '../core/schemas.ts'
import type { StructuredPrompt } from '../core/types.ts'
import { isConfirmedFact } from '../core/facts.ts'
import { aiStructuredPromptPatchSchema, promptBuildInputSchema, qwenAiStructuredPromptPatchSchema } from './schemas.ts'
import { assertQwenNaturalPrompt, isQwenImageDirectWorkflow } from '../providers/modelProfiles.ts'
import { buildLocalPrompt, unique } from './local.ts'
import { classifyPromptLocks } from './locks.ts'
import { validatePromptFacts, validatePromptField } from './validation.ts'
import type {
  AIStructuredPromptPatch, PromptAuditRecord, PromptBuildInput,
  PromptBuildOptions, PromptBuildResult,
} from './types.ts'

/**
 * v6: D2 four-layer locks, field-level rollback and hard locks moved out of the
 * positive prompt. v5/v4 audits stay readable.
 */
export const PROMPT_VERSION = 'prompt-v6'
export const ADAPTER_FALLBACK_FLAG = 'AI 适配器未配置，使用本地规则模板，提示词表达待确认'
const AI_REJECTED_FLAG = 'AI 输出未通过 Schema 或事实校验，已回退本地规则模板'
const AI_PARTIAL_FALLBACK_FLAG = 'AI 部分字段未通过校验，已局部回退本地规则'
const AI_FIELDS: Array<keyof AIStructuredPromptPatch> = [
  'positivePrompt', 'negativePrompt', 'sceneBrief', 'lightingBrief',
  'compositionBrief', 'colorBrief', 'controlHints', 'reasoningSummary',
]
const VISUAL_AI_FIELDS: ReadonlySet<keyof AIStructuredPromptPatch> = new Set([
  'positivePrompt', 'sceneBrief', 'lightingBrief', 'compositionBrief', 'colorBrief',
])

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

function isNonFallbackControlError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown }
  return candidate.name === 'AbortError' || candidate.name === 'TimeoutError' || candidate.code === 'ABORTED'
}

function throwIfAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted()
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

/** Scene positive = local scene/lighting/composition briefs + AI supplement. */
function mergeScenePositive(base: StructuredPrompt, supplement: string): string {
  if (base.workflowRoute !== 'comfyui-inpaint') return supplement
  const briefs = [base.sceneBrief, base.lightingBrief, base.compositionBrief].filter((brief) => brief.trim().length > 0)
  const missing = briefs.filter((brief) => !supplement.includes(brief))
  return missing.length > 0 ? [...missing, supplement].join(' ') : supplement
}

/** Negative = local hard constraints + AI negative supplement; local hard text is never dropped. */
function mergeNegativePrompt(localNegative: string, supplement: string): string {
  const candidate = supplement.trim()
  if (!candidate) return localNegative
  if (localNegative.includes(candidate)) return localNegative
  if (candidate.includes(localNegative)) return candidate
  return localNegative + ' ' + candidate
}

function applyAIField(base: StructuredPrompt, patch: AIStructuredPromptPatch, field: keyof AIStructuredPromptPatch): StructuredPrompt {
  switch (field) {
    case 'positivePrompt': return { ...base, positivePrompt: mergeScenePositive(base, patch.positivePrompt) }
    case 'negativePrompt': return { ...base, negativePrompt: mergeNegativePrompt(base.negativePrompt, patch.negativePrompt) }
    case 'sceneBrief': return { ...base, sceneBrief: patch.sceneBrief }
    case 'lightingBrief': return { ...base, lightingBrief: patch.lightingBrief }
    case 'compositionBrief': return { ...base, compositionBrief: patch.compositionBrief }
    case 'colorBrief': return { ...base, colorBrief: patch.colorBrief }
    case 'controlHints': return { ...base, controlHints: unique([...base.controlHints, ...patch.controlHints]) }
    case 'reasoningSummary': return { ...base, reasoningSummary: patch.reasoningSummary }
  }
}

/** Local-first entry point. No default adapter exists, so no external API can be called. */
export async function buildPrompt(
  rawInput: PromptBuildInput, options: PromptBuildOptions = {},
): Promise<PromptBuildResult> {
  throwIfAborted(options.signal)
  const input = promptBuildInputSchema.parse({
    ...rawInput,
    productFacts: productFactsSchema.parse(rawInput.productFacts),
    categoryProfile: categoryProfileSchema.parse(rawInput.categoryProfile),
    assetSpec: assetSpecSchema.parse(rawInput.assetSpec),
  }) as unknown as PromptBuildInput
  const now = options.now ?? (() => new Date())
  const warnings: string[] = []
  const local = buildLocalPrompt(input)
  const qwenDirect = isQwenImageDirectWorkflow(input.assetSpec.workflowId) || isQwenImageDirectWorkflow(input.workflowVersion)
  warnings.push(...local.warnings)
  let prompt: StructuredPrompt = local.prompt
  let mode: 'local-rules' | 'ai' = 'local-rules'
  let fallbackReason: string | undefined
  let adapterId: string | undefined
  let rejectedFields: Array<{ field: string; reason: string }> = []
  const adapter = options.adapter
  if (!adapter) {
    if (qwenDirect) {
      throw new Error('Qwen direct workflow requires an AI prompt adapter; local prompt fallback is not allowed')
    }
    fallbackReason = 'AI 适配器未配置'
    prompt = { ...prompt, uncertaintyFlags: unique([...prompt.uncertaintyFlags, ADAPTER_FALLBACK_FLAG]) }
  } else {
    adapterId = adapter.id
    try {
      throwIfAborted(options.signal)
      const response = await adapter.build(adapterSafeInput(input), { now, signal: options.signal })
      throwIfAborted(options.signal)
      if (qwenDirect) {
        const parsedPatch = qwenAiStructuredPromptPatchSchema.safeParse(response)
        if (!parsedPatch.success) throw validationError(parsedPatch.error.issues.map((issue) => issue.path.join('.') + ': ' + issue.message))
        const patch = parsedPatch.data as AIStructuredPromptPatch
        assertQwenNaturalPrompt(patch.positivePrompt, 'Qwen positive prompt')
        assertQwenNaturalPrompt(patch.negativePrompt, 'Qwen negative prompt')
        // Qwen consumes the authored sentences verbatim: never merge local negatives,
        // rewrite punctuation or substitute local prompt text.
        const candidate: StructuredPrompt = {
          ...local.prompt,
          positivePrompt: patch.positivePrompt,
          negativePrompt: patch.negativePrompt,
          sceneBrief: patch.sceneBrief,
          lightingBrief: patch.lightingBrief,
          compositionBrief: patch.compositionBrief,
          colorBrief: patch.colorBrief,
          controlHints: unique([...local.prompt.controlHints, ...patch.controlHints]),
          reasoningSummary: patch.reasoningSummary,
        }
        const candidateValidation = validatePromptFacts(input, candidate, now())
        if (!candidateValidation.valid) throw validationError(candidateValidation.issues.map((issue) => issue.message))
        prompt = candidate
        mode = 'ai'
      } else {
      const parsedPatch = aiStructuredPromptPatchSchema.safeParse(response)
      if (!parsedPatch.success) throw validationError(parsedPatch.error.issues.map((issue) => issue.path.join('.') + ': ' + issue.message))
      const patch = parsedPatch.data as AIStructuredPromptPatch
      rejectedFields = []
      let candidate = local.prompt
      let acceptedVisual = 0
      for (const field of AI_FIELDS) {
        const next = applyAIField(candidate, patch, field)
        if (field === 'reasoningSummary') {
          candidate = next
          continue
        }
        const issues = validatePromptField(input, next, field, now())
        if (issues.length > 0) {
          rejectedFields.push({ field, reason: issues.map((issue) => issue.code + ': ' + issue.message).join('; ') })
          continue
        }
        candidate = next
        if (VISUAL_AI_FIELDS.has(field)) acceptedVisual += 1
      }
      if (acceptedVisual === 0) {
        throw validationError(rejectedFields.length > 0
          ? rejectedFields.map((item) => item.field + ': ' + item.reason)
          : ['AI 输出没有可用的视觉字段'])
      }
      const candidateValidation = validatePromptFacts(input, candidate, now())
      if (!candidateValidation.valid) throw validationError(candidateValidation.issues.map((issue) => issue.message))
      prompt = candidate
      mode = 'ai'
      if (rejectedFields.length > 0) {
        fallbackReason = 'AI 部分字段未通过校验，已局部回退：' + rejectedFields.map((item) => item.field).join(', ')
        prompt = { ...prompt, uncertaintyFlags: unique([...prompt.uncertaintyFlags, AI_PARTIAL_FALLBACK_FLAG]) }
        warnings.push(fallbackReason + '；' + rejectedFields.map((item) => item.field + '：' + item.reason).join(' | '))
      }
      }
    } catch (error) {
      if (options.signal?.aborted || isNonFallbackControlError(error)) throw error
      if (qwenDirect) throw error instanceof Error ? error : new Error(String(error))
      const detail = error instanceof Error ? error.message : String(error)
      fallbackReason = rejectedFields.length > 0
        ? 'AI 输出字段未通过校验，已回退本地规则：' + detail
        : 'AI 适配器失败，已回退本地规则：' + detail
      prompt = { ...local.prompt, uncertaintyFlags: unique([...local.prompt.uncertaintyFlags, AI_REJECTED_FLAG]) }
      warnings.push(fallbackReason)
      if (rejectedFields.length === 0) rejectedFields = [{ field: 'patch', reason: detail }]
    }
  }
  if (qwenDirect && mode !== 'ai') {
    throw new Error('Qwen direct workflow requires accepted AI-authored Chinese prompts; local fallback is not allowed')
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
    ...(rejectedFields.length > 0 ? { rejectedFields } : {}),
    lockLayers: classifyPromptLocks(prompt, input.productFacts),
  }
  return {
    prompt, audit, validation,
    generation: {
      mode, adapterId, fallbackReason,
      ...(rejectedFields.length > 0 ? { rejectedFields } : {}),
      uncertaintyFlags: prompt.uncertaintyFlags,
    },
    warnings,
  }
}
