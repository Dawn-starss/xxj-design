import { HostToolError } from './errors.js'
import { resolveSelection } from './vision-understanding.js'

/**
 * Adaptive image-prompt adapter backed by the current DSH session model.
 *
 * The adapter is deliberately narrow: the model may only author descriptive prompt
 * fields. Factual locks, negative constraints and validation stay local — core's
 * `buildPrompt` re-validates whatever this returns and falls back to local rules when
 * the patch is out of schema.
 */

const MAX_PROMPT_TEXT_BYTES = 64 * 1024

const SYSTEM_INSTRUCTION = [
  '你是电商商品页的视觉提示词撰写者。',
  '只输出一个 JSON 对象，不要 Markdown、不要解释、不要代码块。',
  '字段固定为：positivePrompt, negativePrompt, sceneBrief, lightingBrief, compositionBrief, colorBrief, controlHints, reasoningSummary。',
  'controlHints 是字符串数组，其余为字符串。',
  '硬性约束：',
  '1. 不得新增或改写任何商品事实（材质、尺寸、颜色、工艺、功能、认证）；只使用输入中已确认的事实。',
  '2. 不得要求生成文字、字母、数字、Logo、水印、价格；文字层由本地排版完成。',
  '3. 不得要求改变商品形态、比例或颜色；商品像素必须来自原图。',
  '4. 场景只允许背景、材质与光线，不得添加植物、花瓶、道具、装饰物、额外商品或虚构场景元素。',
  '5. positivePrompt 用英文描述背景、光线、构图与材质氛围；negativePrompt 用英文列出需避免的内容。',
  '6. 若输入已给出风格、方向、版式或用户明确要求，必须遵守，不得替换。',
].join('\n')

function adapterError(code, message) {
  return new HostToolError(code, message)
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

/** Extracts the first JSON object from a model reply that may be wrapped in prose or fences. */
export function parsePromptPatch(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw adapterError('INVALID_OUTPUT', 'Prompt model returned an empty response')
  }
  const trimmed = text.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw adapterError('INVALID_OUTPUT', 'Prompt model response did not contain a JSON object')
  }
  let parsed
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1))
  } catch {
    throw adapterError('INVALID_OUTPUT', 'Prompt model response was not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw adapterError('INVALID_OUTPUT', 'Prompt model response must be a JSON object')
  }
  return parsed
}

/** Builds the model-facing request from the deterministic prompt input. */
export function buildPromptRequest(input) {
  const facts = (input.productFacts.facts ?? [])
    .filter((fact) => fact && fact.value && fact.source !== 'image')
    .slice(0, 20)
    .map((fact) => '- ' + fact.key + ': ' + fact.value)
  const confirmed = (input.productFacts.facts ?? [])
    .filter((fact) => fact && fact.value)
    .slice(0, 20)
    .map((fact) => '- ' + fact.key + ': ' + fact.value)
  const guide = input.styleDirection
    ? '风格：' + input.styleDirection.id + '；方向：' + input.styleDirection.direction
    : '风格：由系统指定'
  const direction = input.direction
    ? [
      '创作方向：' + input.direction.directionId + (input.direction.name ? '（' + input.direction.name + '）' : ''),
      '构图：' + input.direction.composition,
      '光线：' + input.direction.lighting,
      '背景：' + input.direction.backgroundGuidance,
      input.direction.positiveHint ? '方向要点：' + input.direction.positiveHint : '',
    ].filter(Boolean).join('；')
    : ''
  return [
    '请为下面这个商品页资产撰写生图提示词。',
    '',
    '资产角色：' + input.assetSpec.role,
    '资产用途：' + (input.assetSpec.salesTask ?? '商品页素材'),
    '尺寸：' + input.assetSpec.width + '×' + input.assetSpec.height,
    guide,
    direction,
    '',
    '已确认的商品事实：',
    confirmed.length > 0 ? confirmed.join('\n') : '- （暂无已确认事实）',
    '',
    facts.length > 0 ? '用户明确提供的事实：\n' + facts.join('\n') : '',
    '',
    input.revisionInstructions && input.revisionInstructions.length > 0
      ? '修订要求：\n' + input.revisionInstructions.map((item) => '- ' + item).join('\n')
      : '',
    '',
    '请只输出 JSON。',
  ].filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n')
}

/**
 * Creates a prompt adapter bound to one DSH agent/session.
 * Returns undefined when the session model service is unavailable, so the caller
 * keeps the documented local-rules fallback instead of failing production.
 */
export function createSessionPromptAdapter({ ctx, agent, signal, purpose = 'product-page-prompt' } = {}) {
  const llm = ctx?.llm
  if (typeof llm?.prepareCall !== 'function' || typeof llm?.resolveModelInfo !== 'function') return undefined
  return {
    id: 'dsh-current-session-prompt',
    async build(input, context = {}) {
      const callSignal = context.signal ?? signal
      throwIfAborted(callSignal)
      const selection = await resolveSelection(ctx, agent)
      if (!selection) throw adapterError('MODEL_UNAVAILABLE', 'No current-session language model selection is available')
      let prepared
      try {
        prepared = await llm.prepareCall({ ...selection }, callSignal)
      } catch (error) {
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Prompt generation was cancelled')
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
          { role: 'user', content: [{ type: 'text', text: buildPromptRequest(input) }] },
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
            if (Buffer.byteLength(text, 'utf8') > MAX_PROMPT_TEXT_BYTES) {
              throw adapterError('INVALID_OUTPUT', 'Prompt model response exceeds the 64 KiB limit')
            }
          } else if (chunk?.type === 'finish') {
            finish = chunk
          }
        }
      } catch (error) {
        if (error instanceof HostToolError) throw error
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Prompt generation was cancelled')
        throw adapterError('PROVIDER_ERROR', 'Prompt model request failed')
      }
      if (!finish || finish.reason?.kind !== 'stop') {
        throw adapterError('PROVIDER_ERROR', 'Prompt model did not finish successfully')
      }
      return parsePromptPatch(text)
    },
  }
}
