import { userContextRequest } from './user-context.js'
import { HostToolError } from './errors.js'
import { resolveSelection } from './vision-understanding.js'

/**
 * Adaptive listing-copy planner backed by the current DSH session model.
 *
 * The model proposes four titles and a small set of selling points. Fact locks,
 * platform title limits, prohibited-claim checks and the deterministic fallback
 * stay in core (`planSalesCopy`); whatever this returns is validated there.
 */

const MAX_PLAN_TEXT_BYTES = 64 * 1024

const SYSTEM_INSTRUCTION = [
  '你是商品页文案策划者。',
  '只输出一个 JSON 对象，不要 Markdown、不要解释、不要代码块。',
  '对象形如 {"titles":[{"kind":"search","text":"标题"},{"kind":"conversion","text":"标题"},{"kind":"differentiation","text":"标题"},{"kind":"conservative","text":"标题"}],"sellingPoints":[{"kind":"fact","headline":"事实名称","body":"原样包含已确认事实值","factKeys":["事实键"]}]}。',
  '标题字段必须为 titles 数组，每项只使用 kind 和 text；禁止使用 title 字段或添加其他字段。',
  'titles 必须恰好 4 条，kind 必须分别且仅一次为 search、conversion、differentiation、conservative。',
  'sellingPoints 为 1 到 8 条，每条字段固定为 kind, headline, body, factKeys；factKeys 必须是 1 到 4 个已确认事实键，不得为空。kind 只能是 fact、detail、specification。',
  '硬性约束：',
  '1. 只能使用输入中已确认的商品事实；不得新增或改写事实；不得把未确认项写成事实。',
  '2. 每条卖点的 factKeys 只能取自已确认事实的键，且 headline 或 body 必须原样包含所引用事实的值。',
  '3. 不得包含禁用宣称；不得虚构材质、尺寸、功能、认证、功效、销量、价格或使用效果。',
  '4. 标题不得超出输入给出的平台字数限制；不得使用换行。',
  '5. 不得堆砌关键词，不得使用夸张承诺、绝对化用语或表情符号。',
  '6. 使用中文；风格贴合输入中的品牌调性与已选方向。',
].join('\n')

function adapterError(code, message) {
  return new HostToolError(code, message)
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

/** Extracts the first JSON object from a model reply that may be wrapped in prose or fences. */
export function parseCopyPlan(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw adapterError('INVALID_OUTPUT', 'Copy model returned an empty response')
  }
  const trimmed = text.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw adapterError('INVALID_OUTPUT', 'Copy model response did not contain a JSON object')
  }
  let parsed
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1))
  } catch {
    throw adapterError('INVALID_OUTPUT', 'Copy model response was not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw adapterError('INVALID_OUTPUT', 'Copy model response must be a JSON object')
  }
  return parsed
}

function confirmedFacts(facts) {
  return (facts?.facts ?? []).filter((fact) => fact && fact.value
    && !fact.requiresUserConfirmation
    && fact.confidence === 'high'
    && fact.source !== 'inferred'
    && fact.source !== 'reference')
    .slice(0, 20)
}

function normalizeCopyPlan(plan) {
  const normalized = { ...plan }
  if (Array.isArray(normalized.title)) {
    if (normalized.titles !== undefined) throw adapterError('INVALID_OUTPUT', 'Copy model returned both titles and title fields')
    normalized.titles = normalized.title
    delete normalized.title
  }
  if (Array.isArray(normalized.titles)) {
    normalized.titles = normalized.titles.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item
      const title = { ...item }
      if (typeof title.title === 'string') {
        if (title.text !== undefined) throw adapterError('INVALID_OUTPUT', 'Copy model returned conflicting title and text values')
        title.text = title.title
        delete title.title
      }
      return title
    })
  }
  return normalized
}


/** Builds the model-facing request from confirmed facts, requirements and platform constraints. */
export function buildCopyPlanRequest(input) {
  const facts = confirmedFacts(input.facts)
  const requirements = input.requirements ?? {}
  const direction = input.direction ?? {}
  const prohibited = [...new Set([...(input.facts?.forbiddenClaims ?? []), ...(input.profile?.prohibitedClaims ?? [])])]
  const uncertainties = [
    ...(input.facts?.uncertainties ?? []),
    ...(input.facts?.facts ?? [])
      .filter((fact) => fact && fact.value && (fact.requiresUserConfirmation || fact.confidence !== 'high' || fact.source === 'inferred' || fact.source === 'reference'))
      .map((fact) => fact.key + '：' + fact.value + '（未确认）'),
  ].slice(0, 20)
  const constraints = (input.profile?.platformConstraints ?? []).slice(0, 10)
  return [
    '请为下面这个商品写商品页文案：4 个标题和 1 到 8 条卖点。',
    userContextRequest(input),
    '',
    '平台：' + (requirements.platform ?? '未指定'),
    '品牌调性：' + (requirements.brandTone ?? '未指定'),
    '目标人群：' + (requirements.audience ?? '未指定'),
    '使用场景：' + (Array.isArray(requirements.scenes) ? requirements.scenes.join('、') : '未指定'),
    '素材用途：' + (requirements.intendedUse ?? '未指定'),
    '用户明确风格：' + (requirements.preferredStyleId ?? '未指定'),
    '已选方向：' + (direction.name ?? '未指定'),
    '方向叙述：' + (direction.narrative ?? '未指定'),
    '',
    '已确认的商品事实（只能使用这些，factKeys 也只能用这里的键）：',
    facts.length > 0 ? facts.map((fact) => '- ' + fact.key + ': ' + fact.value).join('\n') : '- （暂无已确认事实）',
    '',
    constraints.length > 0 ? '平台字数与格式约束：' + constraints.join('；') : '平台字数与格式约束：标题保持简短，不得换行',
    prohibited.length > 0 ? '禁用宣称：' + prohibited.join('、') : '',
    uncertainties.length > 0 ? '未确认项（不得写成事实）：' + uncertainties.join('；') : '',
    '',
    '四个标题的意图：search=搜索覆盖，conversion=转化，differentiation=差异点，conservative=保守稳妥。',
    '请只输出 JSON。',
  ].filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n')
}

/**
 * Creates a copy-plan adapter bound to one DSH agent/session.
 * Returns undefined when the session model service is unavailable, so the
 * caller keeps the documented deterministic fallback.
 */
export function createSessionCopyPlanningAdapter({ ctx, agent, signal, purpose = 'product-page-copy-plan' } = {}) {
  const llm = ctx?.llm
  if (typeof llm?.prepareCall !== 'function' || typeof llm?.resolveModelInfo !== 'function') return undefined
  return {
    id: 'dsh-current-session-copy-plan',
    async build(input, context = {}) {
      const callSignal = context.signal ?? signal
      throwIfAborted(callSignal)
      if (confirmedFacts(input.facts).length === 0) {
        throw adapterError('INVALID_INPUT', 'No high-confidence confirmed facts are available for grounded sales copy')
      }
      const selection = await resolveSelection(ctx, agent)
      if (!selection) throw adapterError('MODEL_UNAVAILABLE', 'No current-session language model selection is available')
      let prepared
      try {
        prepared = await llm.prepareCall({ ...selection }, callSignal)
      } catch (error) {
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Copy planning was cancelled')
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
          { role: 'user', content: [{ type: 'text', text: buildCopyPlanRequest(input) }] },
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
              throw adapterError('INVALID_OUTPUT', 'Copy model response exceeds the 64 KiB limit')
            }
          } else if (chunk?.type === 'finish') {
            finish = chunk
          }
        }
      } catch (error) {
        if (error instanceof HostToolError) throw error
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Copy planning was cancelled')
        throw adapterError('PROVIDER_ERROR', 'Copy model request failed')
      }
      if (!finish || finish.reason?.kind !== 'stop') {
        throw adapterError('PROVIDER_ERROR', 'Copy model did not finish successfully')
      }
      return normalizeCopyPlan(parseCopyPlan(text))
    },
  }
}
