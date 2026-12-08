import type { ReviewReport, StructuredPrompt } from '../core/types.ts'
import type {
  PromptAuditRecord, PromptBuildInput, PromptBuildOptions, PromptBuildResult,
  PromptFailureAttribution, RegenerationSuggestion,
} from './types.ts'
import { buildPrompt } from './engine.ts'

const codeCategory: Record<string, PromptFailureAttribution['category']> = {
  PROMPT_SCHEMA_INVALID: 'prompt', FORBIDDEN_CLAIM_IN_PROMPT: 'prompt',
  REQUIRED_FACT_MISSING: 'facts', REQUIRED_FACT_UNCONFIRMED: 'facts', FACT_LOCK_MISSING: 'facts',
  UNSUPPORTED_SUBJECT_LOCK: 'facts', TEXT_INCORRECT: 'prompt', TEXT_UNREADABLE: 'prompt',
  LOW_RESOLUTION: 'provider', PROVIDER_ERROR: 'provider', TIMEOUT: 'provider',
  WORKFLOW_ERROR: 'workflow', PRODUCT_FIDELITY: 'workflow', EXTRA_OBJECT: 'workflow',
  NEEDS_HUMAN: 'needs-human',
}

/** Pure, explainable attribution; never claims visual certainty from a text review. */
export function attributPromptFailure(report: ReviewReport, previousPrompt?: StructuredPrompt): PromptFailureAttribution {
  const errors = report.issues.filter((issue) => issue.severity === 'error')
  const evidence = errors.length ? errors : report.issues
  const first = evidence[0]
  const category = first ? codeCategory[first.code] ?? (report.status === 'needs-human' ? 'needs-human' : 'workflow')
    : report.status === 'passed' ? 'workflow' : 'needs-human'
  const promptRelated = category === 'prompt' || (category === 'facts' && !!previousPrompt)
  const confidence = category === 'needs-human' ? 0.4 : errors.length ? 0.85 : 0.6
  const summary = first?.message ?? (report.status === 'passed' ? '审查通过，无需失败归因' : '无具体错误，需人工复核')
  return { category, code: first?.code ?? 'UNSPECIFIED', summary, evidence, confidence, promptRelated }
}

export function suggestRegeneration(attribution: PromptFailureAttribution): RegenerationSuggestion {
  if (attribution.category === 'facts') return {
    action: 'no-retry', reason: '事实来源不足或未确认，不能靠提示词修订解决',
    instructions: ['先补齐或确认商品事实，再重新构建提示词'], requiresHuman: true,
  }
  if (attribution.category === 'needs-human') return {
    action: 'human-review', reason: '自动规则无法可靠归因', instructions: ['人工确认问题类型'], requiresHuman: true,
  }
  if (attribution.category === 'provider') return {
    action: 'adjust-parameters', reason: 'Provider 能力或执行参数问题',
    instructions: ['检查 Provider 能力、尺寸、超时与预算，不盲目重复同一请求'], requiresHuman: false,
  }
  if (attribution.category === 'workflow') return {
    action: 'adjust-parameters', reason: '工作流或参数问题优先于提示词',
    instructions: ['检查工作流版本、denoise、商品保护层与输出规格'], requiresHuman: false,
  }
  const instructions = attribution.evidence.map((issue) => '修正 ' + issue.code + '：' + issue.message)
  return { action: 'revise-prompt', reason: '问题可归因到提示词表达', instructions, requiresHuman: false }
}

/** Builds a child prompt run linked to its parent; attribution/suggestion remain on the parent audit. */
export async function revisePrompt(
  input: PromptBuildInput, previous: PromptAuditRecord, report: ReviewReport,
  options: PromptBuildOptions = {},
): Promise<PromptBuildResult> {
  if (!report.issues.length && report.status === 'passed') throw new Error('Cannot revise a passed review without an explicit failure')
  const attribution = attributPromptFailure(report, previous.prompt)
  const suggestion = suggestRegeneration(attribution)
  if (suggestion.action === 'no-retry') {
    const unchanged = await buildPrompt(input, { ...options, parentRunId: previous.id, parentRevision: previous.revision + 1 })
    unchanged.audit = { ...unchanged.audit, parentRunId: previous.id, attribution, suggestion }
    return unchanged
  }
  const revisedInput: PromptBuildInput = {
    ...input,
    revisionInstructions: [...(input.revisionInstructions ?? []), ...suggestion.instructions],
  }
  const result = await buildPrompt(revisedInput, {
    ...options, parentRunId: previous.id, parentRevision: previous.revision + 1,
  })
  result.audit = { ...result.audit, parentRunId: previous.id, attribution, suggestion }
  if (result.prompt.reasoningSummary === previous.prompt.reasoningSummary && suggestion.requiresHuman) {
    result.warnings.push('修订需人工介入，当前提示词未发生语义变化')
  }
  return result
}
