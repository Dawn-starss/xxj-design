import { userContextRequest } from './user-context.js'
import { HostToolError } from './errors.js'
import { collectResponse, readVerifiedImage, resolveSelection } from './vision-understanding.js'
import { appearanceDirectionConstraints } from 'dsh-xxj-design'

/**
 * D4 visual polish reviewer backed by the current DSH session vision model.
 *
 * The model may only name the most damaging visual issues and a revision instruction.
 * It cannot change facts, approve assets, or replace deterministic review gates.
 */

const MAX_REVIEW_TEXT_BYTES = 64 * 1024

const SYSTEM_INSTRUCTION = [
  '你是商品页生成图的视觉审图者。',
  '只输出一个 JSON 对象，不要 Markdown、不要解释、不要代码块。',
  '对象形如 {"findings":[{"assetId":"...","issue":"...","instruction":"..."}]}。',
  '最多 3 条，按对商品页转化的伤害从高到低排序；没有问题就返回空数组。',
  '只评可被重新生成修正的视觉问题：商品变形/变色/材质错误、商品细节被吃掉、背景或道具干扰商品、明显 AI 伪影、构图压字或裁切。',
  '不要评主观审美偏好；不要要求添加文字、价格、Logo、认证或促销；文字层由本地排版完成。',
  '不得新增或改写商品事实；不得建议改变商品本身的形态、颜色或材质。',
  'issue 用中文写清楚问题；instruction 用英文写成可直接追加到下一轮生图提示词的修正指令。',
  '以下是常见 AI 默认外观；若画面明显落入这些默认外观，可作为问题提出，但只作为参考，不要生硬套用：',
  ...appearanceDirectionConstraints().map((line) => '- ' + line),
].join('\n')

function adapterError(code, message) {
  return new HostToolError(code, message)
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

function extractJsonObject(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw adapterError('INVALID_OUTPUT', 'Polish review returned an empty response')
  }
  const trimmed = text.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) throw adapterError('INVALID_OUTPUT', 'Polish review did not contain a JSON object')
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw adapterError('INVALID_OUTPUT', 'Polish review must be a JSON object')
    }
    return parsed
  } catch (error) {
    if (error instanceof HostToolError) throw error
    throw adapterError('INVALID_OUTPUT', 'Polish review was not valid JSON')
  }
}

/** Parses and validates at most three findings for one asset. */
export function parsePolishReview(text, assetIds) {
  const allowed = new Set(assetIds)
  const parsed = extractJsonObject(text)
  if (!Array.isArray(parsed.findings)) throw adapterError('INVALID_OUTPUT', 'Polish review findings must be an array')
  if (parsed.findings.length > 3) throw adapterError('INVALID_OUTPUT', 'Polish review returns at most three findings')
  const seen = new Set()
  return parsed.findings.map((finding) => {
    if (finding === null || typeof finding !== 'object' || Array.isArray(finding)) {
      throw adapterError('INVALID_OUTPUT', 'Polish review finding must be an object')
    }
    const assetId = typeof finding.assetId === 'string' ? finding.assetId.trim() : ''
    const issue = typeof finding.issue === 'string' ? finding.issue.trim() : ''
    const instruction = typeof finding.instruction === 'string' ? finding.instruction.trim() : ''
    if (!assetId || !issue || !instruction) throw adapterError('INVALID_OUTPUT', 'Polish review fields must be non-empty')
    if (!allowed.has(assetId)) throw adapterError('INVALID_OUTPUT', 'Polish review references an unknown asset')
    const key = assetId + '\u0000' + issue
    if (seen.has(key)) throw adapterError('INVALID_OUTPUT', 'Polish review findings must be distinct')
    seen.add(key)
    return { assetId, issue, instruction }
  })
}

function confirmedFacts(facts) {
  return (facts?.facts ?? []).filter((fact) => fact && fact.value
    && !fact.requiresUserConfirmation
    && fact.confidence === 'high'
    && fact.source !== 'inferred'
    && fact.source !== 'reference')
    .slice(0, 20)
}

/** Builds the model-facing review request from one generated asset. */
export function buildPolishReviewRequest(input) {
  const facts = confirmedFacts(input.facts)
  const direction = input.direction ?? {}
  return [
    '请审这张商品页生成图，最多给出 3 个最伤的问题。',
    userContextRequest(input),
    '',
    '资产：' + input.asset.assetId,
    '角色：' + input.assetSpec.role,
    '用途：' + (input.assetSpec.salesTask ?? '商品页素材'),
    '尺寸：' + input.assetSpec.width + '×' + input.assetSpec.height,
    '已选方向：' + (direction.name ?? '未指定'),
    '方向叙述：' + (direction.narrative ?? '未指定'),
    '',
    '已确认的商品事实（不得改写或新增）：',
    facts.length > 0 ? facts.map((fact) => '- ' + fact.key + ': ' + fact.value).join('\n') : '- （暂无已确认事实）',
    '',
    '请只输出 JSON。',
  ].filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n')
}

/**
 * Creates a polish reviewer bound to one DSH agent/session.
 * Returns undefined when the session model or attachment service is unavailable.
 */
export function createSessionPolishReviewAdapter({ ctx, agent, signal, purpose = 'product-page-polish-review' } = {}) {
  const llm = ctx?.llm
  const attachments = ctx?.attachments
  if (typeof llm?.prepareCall !== 'function' || typeof llm?.resolveModelInfo !== 'function') return undefined
  if (typeof attachments?.saveImage !== 'function') return undefined
  return {
    id: 'dsh-current-session-polish-review',
    async build(input, context = {}) {
      const callSignal = context.signal ?? signal
      throwIfAborted(callSignal)
      if (!input?.asset || !input?.assetSpec) throw adapterError('INVALID_INPUT', 'Polish review requires an asset and its plan')
      const selection = await resolveSelection(ctx, agent)
      if (!selection) throw adapterError('MODEL_UNAVAILABLE', 'No current-session language model selection is available')
      let modelInfo
      try {
        modelInfo = await llm.resolveModelInfo(selection.provider, selection.model, callSignal)
      } catch (error) {
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Polish review was cancelled')
        throw adapterError('MODEL_UNAVAILABLE', 'The current-session language model could not be resolved')
      }
      if (!modelInfo?.inputModalities?.includes('image')) throw adapterError('UNSUPPORTED_MODEL', 'The selected language model does not support image input')
      let prepared
      try {
        prepared = await llm.prepareCall({ ...selection }, callSignal)
      } catch (error) {
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Polish review was cancelled')
        throw adapterError('MODEL_UNAVAILABLE', 'The current-session language model could not be prepared')
      }
      if (!prepared || typeof prepared.stream !== 'function') throw adapterError('SERVICE_UNAVAILABLE', 'The session model call could not be streamed')
      const image = await readVerifiedImage({
        id: input.asset.assetId,
        path: input.asset.path,
        hash: input.asset.hash,
      })
      let attachment
      try {
        attachment = await attachments.saveImage({ data: image.data, mediaType: image.mediaType, name: image.id })
      } catch (error) {
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Polish review was cancelled')
        throw adapterError('ATTACHMENT_ERROR', 'Polish image could not be attached')
      }
      if (!attachment || typeof attachment !== 'object') throw adapterError('ATTACHMENT_ERROR', 'DSH returned an invalid image attachment')
      const text = await collectResponse(prepared, {
        provider: selection.provider,
        model: selection.model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: SYSTEM_INSTRUCTION + '\n\n' + buildPolishReviewRequest(input) },
            { type: 'image', attachment },
          ],
        }],
        signal: callSignal,
        sessionId: (agent ?? ctx.exec?.agent)?.sessionId,
        purpose,
      }, callSignal)
      if (Buffer.byteLength(text, 'utf8') > MAX_REVIEW_TEXT_BYTES) throw adapterError('INVALID_OUTPUT', 'Polish review response exceeds the 64 KiB limit')
      return { findings: parsePolishReview(text, [input.asset.assetId]) }
    },
  }
}
