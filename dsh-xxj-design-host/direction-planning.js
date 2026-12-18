import { userContextRequest } from './user-context.js'
import { HostToolError } from './errors.js'
import { resolveSelection } from './vision-understanding.js'
import {
  AGENT_DIRECTION_MIN_FIDELITY,
  AGENT_DIRECTION_MIN_SCORE,
  AGENT_DIRECTION_SAMPLE_ROUND_LIMIT,
  appearanceDirectionConstraints,
  getAgentDirectionSampleRoundHistory,
  getDirectionSampleDimensionFailures,
  listStyles,
} from 'dsh-xxj-design'

/**
 * Adaptive direction planner backed by the current DSH session model.
 *
 * The model only proposes descriptive direction candidates. Fact locks, style
 * registry checks, distinctness checks and the deterministic fallback stay in
 * core (`planDirectionCandidates`); whatever this returns is validated there.
 */

const MAX_PLAN_TEXT_BYTES = 64 * 1024

const SYSTEM_INSTRUCTION = [
  '你是商品页视觉方向策划者。',
  '只输出一个 JSON 对象，不要 Markdown、不要解释、不要代码块。',
  '对象形如 {"candidates":[...]}，必须恰好 3 个候选。',
  '每个候选字段固定为：directionId, name, styleId, composition, lighting, backgroundGuidance, palette, narrative, fidelityConstraints, reasoning。',
  '字段类型（不符合会被整份拒绝并回退到固定方向池）：directionId、name、styleId、composition、lighting、backgroundGuidance、narrative、reasoning 均为非空字符串；palette 为 1 到 6 个 "#RRGGBB" 字符串组成的数组；fidelityConstraints 为至少 1 条非空字符串组成的数组（不是单个字符串，也不是对象）。',
  '可选字段：typography, positiveHint, negativeHint。',
  '硬性约束：',
  '1. 三个方向必须视觉上真正不同：styleId、composition、lighting、backgroundGuidance、palette 组合不得重复；不得只改名字。',
  '2. styleId 只能从输入给出的可用风格列表中选择，不得编造。',
  '3. 不得新增或改写任何商品事实；只使用输入中已确认的事实；不得把未确认项写成事实。',
  '4. 不得包含输入中的禁用宣称；不得虚构材质、尺寸、功能、认证、功效或使用效果。',
  '5. palette 使用 #RRGGBB，每项 1 到 6 个颜色。',
  '6. 不得要求生成文字、字母、数字、Logo、水印或价格；文字层由本地排版完成。',
  '7. 描述使用中文；positiveHint 与 negativeHint 也使用中文。',
  '8. 必须避开输入列出的常见 AI 默认外观；三个方向不得落在同一族默认外观里。',
  '9. 若输入包含上一轮失败维度或重采反馈，必须针对失败维度修改构图、光线、背景或配色等方向描述，不得重复上一轮失败的方向组合；仍不得降低商品保真或编造事实。',
].join('\n')

function adapterError(code, message) {
  return new HostToolError(code, message)
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

/** Extracts the first JSON object from a model reply that may be wrapped in prose or fences. */
export function parseDirectionPlan(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw adapterError('INVALID_OUTPUT', 'Direction model returned an empty response')
  }
  const trimmed = text.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw adapterError('INVALID_OUTPUT', 'Direction model response did not contain a JSON object')
  }
  let parsed
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1))
  } catch {
    throw adapterError('INVALID_OUTPUT', 'Direction model response was not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw adapterError('INVALID_OUTPUT', 'Direction model response must be a JSON object')
  }
  return parsed
}

function confirmedFacts(facts) {
  return (facts?.facts ?? []).filter((fact) => fact && fact.value
    && !fact.requiresUserConfirmation
    && fact.confidence !== 'low'
    && fact.source !== 'inferred')
    .slice(0, 20)
}

/** Builds the model-facing request from facts, profile, requirements and the style seed list. */
export function buildDirectionPlanRequest(input) {
  const facts = confirmedFacts(input.facts)
  const styles = listStyles(input.profile ? { categoryId: input.profile.categoryId } : {})
  const requirements = input.requirements ?? {}
  const prohibited = [...new Set([...(input.facts?.forbiddenClaims ?? []), ...(input.profile?.prohibitedClaims ?? [])])]
  const appearance = appearanceDirectionConstraints()
  const uncertainties = [
    ...(input.facts?.uncertainties ?? []),
    ...(input.facts?.facts ?? [])
      .filter((fact) => fact && fact.value && (fact.requiresUserConfirmation || fact.confidence === 'low' || fact.source === 'inferred'))
      .map((fact) => fact.key + '：' + fact.value + '（未确认）'),
  ].slice(0, 20)
  return [
    '请为下面这个商品规划 3 个真正不同的商品页视觉方向。',
    userContextRequest(input),
    '',
    '平台：' + (requirements.platform ?? '未指定'),
    '品牌调性：' + (requirements.brandTone ?? '未指定'),
    '目标人群：' + (requirements.audience ?? '未指定'),
    '使用场景：' + (Array.isArray(requirements.scenes) ? requirements.scenes.join('、') : '未指定'),
    '素材用途：' + (requirements.intendedUse ?? '未指定'),
    '用户明确风格：' + (requirements.preferredStyleId ?? '未指定'),
    '',
    '已确认的商品事实（只能使用这些）：',
    facts.length > 0 ? facts.map((fact) => '- ' + fact.key + ': ' + fact.value).join('\n') : '- （暂无已确认事实）',
    '',
    '可用风格（styleId 只能从这里选）：',
    styles.map((style) => '- ' + style.id + '｜' + style.label + '｜' + style.description + '｜' + style.mood).join('\n'),
    '',
    prohibited.length > 0 ? '禁用宣称：' + prohibited.join('、') : '',
    appearance.length > 0 ? '必须避开的常见 AI 默认外观（三个方向不得落在同一族）：\n' + appearance.map((line) => '- ' + line).join('\n') : '',
    uncertainties.length > 0 ? '未确认项（不得写成事实）：' + uncertainties.join('；') : '',
    ...directionRetryRequestLines(input.directionRetry),
    '',
    '请只输出 JSON。',
  ].filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n')
}

/**
 * Extracts one product's current verified blocked-round evidence for the direction
 * planner. Other products' reviews and uncommitted model text never enter the request.
 */
export function buildDirectionRetryFeedback(state, productId) {
  if (typeof productId !== 'string' || !productId) return undefined
  if (state?.selectedDirections?.[productId]?.status !== 'blocked') return undefined
  const reviews = state.directionReviews?.[productId]
  if (!Array.isArray(reviews) || reviews.length === 0) return undefined
  const candidates = Array.isArray(state.directionCandidates?.[productId])
    ? state.directionCandidates[productId].map((candidate) => ({
        id: candidate.id,
        directionId: candidate.directionId,
        name: candidate.name,
      }))
    : []
  const roundHistory = Array.isArray(state.transitions) && Array.isArray(state.groups)
    ? getAgentDirectionSampleRoundHistory(state, productId)
    : { rounds: 0, legacyAmbiguous: false }
  return {
    round: roundHistory.rounds,
    remainingRounds: Math.max(0, AGENT_DIRECTION_SAMPLE_ROUND_LIMIT - roundHistory.rounds),
    ...(roundHistory.legacyAmbiguous ? { legacyAmbiguous: true } : {}),
    candidates,
    reviews: reviews.map((review) => ({
      candidateId: review.candidateId,
      scores: Object.fromEntries(
        Object.entries(review.scores ?? {}).filter(([, value]) => typeof value === 'number'),
      ),
      issues: Array.isArray(review.issues) ? [...review.issues] : [],
      failedDimensions: getDirectionSampleDimensionFailures(review.scores ?? {}),
    })),
  }
}

function directionRetryRequestLines(retry) {
  if (!retry || !Array.isArray(retry.reviews) || retry.reviews.length === 0) return []
  const candidates = new Map((Array.isArray(retry.candidates) ? retry.candidates : [])
    .map((candidate) => [candidate.id, candidate]))
  const lines = [
    '',
    '上一轮方向样张未通过硬门槛，本次重规划必须针对失败维度调整方向：',
  ]
  if (Number.isInteger(retry.round) && Number.isInteger(retry.remainingRounds)) {
    lines.push('已完成采样轮次：' + retry.round + '/' + AGENT_DIRECTION_SAMPLE_ROUND_LIMIT
      + '；剩余重采轮次：' + retry.remainingRounds + '。')
  }
  for (const review of retry.reviews) {
    const candidate = candidates.get(review.candidateId)
    const label = candidate?.directionId
      ? (candidate.name ? candidate.name + '（' + candidate.directionId + '，' + review.candidateId + '）' : candidate.directionId + '（' + review.candidateId + '）')
      : String(review.candidateId)
    const failures = Array.isArray(review.failedDimensions) && review.failedDimensions.length > 0
      ? review.failedDimensions
      : getDirectionSampleDimensionFailures(review.scores ?? {})
    const failureText = failures.length > 0
      ? failures.map((failure) => failure.dimension + ' ' + failure.score + ' < ' + failure.threshold).join('、')
      : '未列出失败维度'
    const issueText = Array.isArray(review.issues) && review.issues.length > 0 ? review.issues.join('；') : '无'
    lines.push('- ' + label + '：失败维度 ' + failureText + '；评分 issues：' + issueText)
  }
  lines.push('硬门槛：商品保真 ≥ ' + AGENT_DIRECTION_MIN_FIDELITY
    + '，品牌匹配、平台可读性、构图、差异化每项 ≥ ' + AGENT_DIRECTION_MIN_SCORE + '。')
  lines.push('必须针对失败维度修改构图、光线、背景、配色或风格组合，避免重复上一轮同样失败的方向；不得降低商品保真或编造事实。')
  return lines
}

/**
 * Creates a direction-plan adapter bound to one DSH agent/session.
 * Returns undefined when the session model service is unavailable, so the
 * caller keeps the documented deterministic fallback.
 */
export function createSessionDirectionPlanningAdapter({ ctx, agent, signal, purpose = 'product-page-direction-plan' } = {}) {
  const llm = ctx?.llm
  if (typeof llm?.prepareCall !== 'function' || typeof llm?.resolveModelInfo !== 'function') return undefined
  return {
    id: 'dsh-current-session-direction-plan',
    async build(input, context = {}) {
      const callSignal = context.signal ?? signal
      throwIfAborted(callSignal)
      const selection = await resolveSelection(ctx, agent)
      if (!selection) throw adapterError('MODEL_UNAVAILABLE', 'No current-session language model selection is available')
      let prepared
      try {
        prepared = await llm.prepareCall({ ...selection }, callSignal)
      } catch (error) {
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Direction planning was cancelled')
        throw adapterError('MODEL_UNAVAILABLE', 'The current-session language model could not be prepared')
      }
      if (!prepared || typeof prepared.stream !== 'function') {
        throw adapterError('SERVICE_UNAVAILABLE', 'The session model call could not be streamed')
      }
      const request = {
        provider: selection.provider,
        model: selection.model,
        messages: [
          { role: 'system', content: [{ type: 'text', text: SYSTEM_INSTRUCTION }] },
          { role: 'user', content: [{ type: 'text', text: buildDirectionPlanRequest(input) }] },
        ],
        signal: callSignal,
        sessionId: (agent ?? ctx.exec?.agent)?.sessionId,
        purpose,
      }
      let text = ''
      let finish
      try {
        const stream = await prepared.stream(request)
        for await (const chunk of stream) {
          throwIfAborted(callSignal)
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
            text += chunk.text
            if (Buffer.byteLength(text, 'utf8') > MAX_PLAN_TEXT_BYTES) {
              throw adapterError('INVALID_OUTPUT', 'Direction model response exceeds the 64 KiB limit')
            }
          } else if (chunk?.type === 'finish') {
            finish = chunk
          }
        }
      } catch (error) {
        if (error instanceof HostToolError) throw error
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Direction planning was cancelled')
        throw adapterError('PROVIDER_ERROR', 'Direction model request failed')
      }
      if (!finish || finish.reason?.kind !== 'stop') {
        throw adapterError('PROVIDER_ERROR', 'Direction model did not finish successfully')
      }
      return parseDirectionPlan(text)
    },
  }
}
