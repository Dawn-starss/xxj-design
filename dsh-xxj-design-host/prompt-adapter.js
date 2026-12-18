import { userContextRequest } from './user-context.js'
import { isQwenImageDirectWorkflow, qwenNaturalPromptIssue } from 'dsh-xxj-design'
import { HostToolError } from './errors.js'
import { readVerifiedImage, resolveSelection } from './vision-understanding.js'

/**
 * Adaptive image-prompt adapter backed by the current DSH session model.
 *
 * The adapter is deliberately narrow: the model may only author descriptive prompt
 * fields. Factual locks, negative constraints and validation stay local — core's
 * `buildPrompt` re-validates whatever this returns and falls back to local rules when
 * the patch is out of schema.
 */

const MAX_PROMPT_TEXT_BYTES = 64 * 1024
const MAX_PROMPT_REQUEST_BYTES = 256 * 1024

const ROUTE_LOCK_RULE = '执行路线、模块、版式和目标工作流由输入蓝图固定，不可由 AI 覆盖或改写；不得在 JSON 中输出 workflowId、processingRoute、workflowRoute、route、moduleId、layoutId 等字段。'

const SYSTEM_INSTRUCTION = [
  '你是电商商品页的视觉提示词撰写者。',
  '只输出一个 JSON 对象，不要 Markdown、不要解释、不要代码块。',
  '字段固定为：positivePrompt, negativePrompt, sceneBrief, lightingBrief, compositionBrief, colorBrief, controlHints, reasoningSummary。',
  'controlHints 是字符串数组，其余为字符串。',
  '硬性约束：',
  '1. 不得新增或改写任何商品事实（材质、尺寸、颜色、工艺、功能、认证）；只使用输入中已确认的事实。',
  '2. 不得要求生成文字、字母、数字、Logo、水印、价格；文字层由本地排版完成。',
  '3. 商品形态、比例、颜色与像素来源是硬锁：不要把它们写成 positivePrompt 里的事实断言，改写进 negativePrompt 的否定句。',
  '4. 正面提示词只写场景、光线、构图、材质氛围等描述；不要重复商品事实清单，也不要把画面写成中性灰。',
  '5. 氛围、光线、构图、色板属于软约束，可以自由发挥；场景层可营造生活感，但不得添加会遮挡、替换或改写商品的元素。',
  '6. 若输入已给出风格、方向、版式或用户明确要求，必须遵守，不得替换。',
  '7. 正负提示词均使用中文自然语言，不写英文标签或关键词堆砌；明确区分不可改变的商品本体与可创作的背景、光线和构图。',
  '8. ' + ROUTE_LOCK_RULE,
].join('\n')

const QWEN_SYSTEM_INSTRUCTION = SYSTEM_INSTRUCTION.replace(
  '7. 正负提示词均使用中文自然语言，不写英文标签或关键词堆砌；明确区分不可改变的商品本体与可创作的背景、光线和构图。',
  '7. 当前工作流是 Qwen-Image-2.1：positivePrompt 与 negativePrompt 必须使用中文自然语言完整句子，禁止英文标签、逗号关键词堆砌和翻译腔。',
) + '\n9. 当前是整图参考直接创作路线：随附的是完整原图，直接以整张原图作为唯一商品视觉参考创作，不使用、不描述也不依赖 RMBG、抠图、背景移除或 alpha 蒙版。直接观察随附的当前素材位原图；正向提示词具体描述适合该素材位的背景、布光、构图和摆放，并要求严格保留原图中可见商品的外形、比例、颜色、结构、配件和细节。不要推断图片不能证实的材质、规格、功能。负向提示词用中文明确列出不得改动商品、不得添减部件、不得出现文字/Logo/水印/额外商品等限制。'

const ROUTE_OVERRIDE_KEYS = new Set(['workflowid', 'processingroute', 'workflowroute', 'workflow', 'route', 'workflowversion', 'moduleid', 'layoutid'])

function adapterError(code, message) {
  return new HostToolError(code, message)
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

function isQwenDirectInput(input) {
  return input.assetSpec?.processingRoute === 'direct-reference-image'
    || isQwenImageDirectWorkflow(input.assetSpec?.workflowId)
    || isQwenImageDirectWorkflow(input.workflowVersion)
}

function assertNoPromptRouteOverride(patch) {
  for (const key of Object.keys(patch)) {
    if (ROUTE_OVERRIDE_KEYS.has(key.toLowerCase())) {
      throw adapterError('INVALID_OUTPUT', 'Prompt model output must not override the blueprint route, module, layout or workflow: ' + key)
    }
  }
  return patch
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
  return assertNoPromptRouteOverride(parsed)
}

/** Builds the model-facing request from the deterministic prompt input. */
export function buildPromptRequest(input) {
  const qwenDirect = isQwenDirectInput(input)
  const assetSpec = input.assetSpec ?? {}
  const confirmedFacts = (input.productFacts.facts ?? [])
    .filter((fact) => fact && fact.value && fact.confidence === 'high'
      && !fact.requiresUserConfirmation
      && fact.source !== 'inferred'
      && fact.source !== 'reference')
  const facts = confirmedFacts
    .filter((fact) => fact.source !== 'image')
    .map((fact) => '- ' + fact.key + ': ' + fact.value)
  const confirmed = confirmedFacts.map((fact) => '- ' + fact.key + ': ' + fact.value)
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
  const request = [
    '请为下面这个商品页资产撰写生图提示词。',
    userContextRequest(input),
    '',
    '资产角色：' + input.assetSpec.role,
    '资产用途：' + (input.assetSpec.salesTask ?? '商品页素材'),
    '尺寸：' + input.assetSpec.width + '×' + input.assetSpec.height,
    '蓝图处理路线：' + (assetSpec.processingRoute ?? '未声明'),
    '蓝图模块：' + (assetSpec.moduleId ?? '未规划'),
    '蓝图版式：' + (assetSpec.layoutId ?? '未规划'),
    '蓝图工作流（本地固定，不可覆盖）：' + (assetSpec.workflowId ?? input.workflowVersion ?? '由任务执行设置决定'),
    '蓝图字段（处理路线、模块、版式、工作流）由任务签名固定，不得在输出中改写或切换。',
    qwenDirect ? '参考方式：整图参考直接创作（使用完整原图作为唯一商品视觉参考，不经过 RMBG、抠图或背景移除）。' : '',
    qwenDirect ? '提示词语言：中文自然语言。请直接观察随附原图，不要只根据事实摘要猜商品外观。' : '',
    input.visualSourceImage ? '当前素材位原图：' + input.visualSourceImage.id + '（已验证的商品视觉参考）' : '',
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
  if (Buffer.byteLength(request, 'utf8') > MAX_PROMPT_REQUEST_BYTES) {
    throw adapterError('INVALID_INPUT', 'Prompt request exceeds the 256 KiB limit without truncation')
  }
  return request
}

/**
 * Creates a prompt adapter bound to one DSH agent/session.
 * Returns undefined when the session model service is unavailable, so the caller
 * keeps the documented local-rules fallback instead of failing production.
 */
export function createSessionPromptAdapter({ ctx, agent, signal, purpose = 'product-page-prompt', taskId, userRequirements, userInput, answers, visionImage, visionAuthorization, allowVisionInput = false } = {}) {
  const llm = ctx?.llm
  if (typeof llm?.prepareCall !== 'function' || typeof llm?.resolveModelInfo !== 'function') return undefined
  return {
    id: 'dsh-current-session-prompt',
    async build(input, context = {}) {
      const callSignal = context.signal ?? signal
      throwIfAborted(callSignal)
      const qwenDirect = isQwenDirectInput(input)
      let verifiedImage
      let imageAttachment
      if (qwenDirect) {
        // All authorization and source checks happen before any model resolution/call.
        if (!allowVisionInput) {
          throw adapterError('AUTHORIZATION_REQUIRED', 'Visual prompt writing requires current-session image processing authorization')
        }
        if (!visionImage || typeof visionImage !== 'object'
          || typeof visionImage.id !== 'string' || !visionImage.id.trim()
          || typeof visionImage.path !== 'string' || !visionImage.path
          || typeof visionImage.hash !== 'string' || !/^[a-f0-9]{64}$/.test(visionImage.hash)) {
          throw adapterError('ATTACHMENT_ERROR', 'The verified source image metadata is missing or invalid for the Qwen prompt request')
        }
        if (typeof taskId === 'string' && taskId.length > 0 && visionImage.taskId !== taskId) {
          throw adapterError('AUTHORIZATION_REQUIRED', 'Vision source is not bound to the current signed task')
        }
        if (visionAuthorization !== undefined) {
          if (!visionAuthorization || visionAuthorization.privacyAcknowledged !== true
            || visionAuthorization.sourceImageId !== visionImage.id
            || visionAuthorization.sourceHash !== visionImage.hash
            || (typeof taskId === 'string' && taskId.length > 0 && visionAuthorization.taskId !== taskId)
            || (visionImage.taskId !== undefined && visionAuthorization.taskId !== visionImage.taskId)) {
            throw adapterError('AUTHORIZATION_REQUIRED', 'Visual prompt authorization is not bound to the same task and source image')
          }
        }
        if (typeof input.assetSpec?.sourceImageId !== 'string' || input.assetSpec.sourceImageId !== visionImage.id) {
          throw adapterError('ATTACHMENT_ERROR', 'Vision source image does not match the selected item source image; no fallback source is allowed')
        }
        if (typeof ctx?.attachments?.saveImage !== 'function') {
          throw adapterError('ATTACHMENT_ERROR', 'The verified source image cannot be attached to the Qwen prompt request')
        }
        try {
          verifiedImage = await readVerifiedImage({ id: visionImage.id, path: visionImage.path, hash: visionImage.hash })
        } catch (error) {
          throw adapterError('ATTACHMENT_ERROR', 'The verified source image failed magic, size or hash verification: ' + (error instanceof Error ? error.message : String(error)))
        }
      }
      const requestText = buildPromptRequest({ ...input, requirements: userRequirements, userInput, answers, ...(qwenDirect ? { visualSourceImage: visionImage } : {}) })
      const selection = await resolveSelection(ctx, agent)
      if (!selection) throw adapterError('MODEL_UNAVAILABLE', 'No current-session language model selection is available')
      let prepared
      try {
        if (qwenDirect) {
          const modelInfo = await llm.resolveModelInfo(selection.provider, selection.model, callSignal)
          if (!modelInfo?.inputModalities?.includes('image')) throw adapterError('UNSUPPORTED_MODEL', 'The selected prompt model does not support image input')
          try {
            imageAttachment = await ctx.attachments.saveImage({ data: verifiedImage.data, mediaType: verifiedImage.mediaType, name: verifiedImage.id })
          } catch (error) {
            if (error instanceof HostToolError) throw error
            if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Prompt generation was cancelled')
            throw adapterError('ATTACHMENT_ERROR', 'The verified source image could not be attached to the Qwen prompt request')
          }
          if (!imageAttachment || typeof imageAttachment !== 'object') {
            throw adapterError('ATTACHMENT_ERROR', 'DSH returned an invalid source-image attachment')
          }
        }
        prepared = await llm.prepareCall({ ...selection }, callSignal)
      } catch (error) {
        if (error instanceof HostToolError) throw error
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Prompt generation was cancelled')
        throw adapterError('MODEL_UNAVAILABLE', 'The current-session language model could not be prepared')
      }
      if (!prepared || typeof prepared.stream !== 'function') {
        throw adapterError('SERVICE_UNAVAILABLE', 'The session model call could not be streamed')
      }
      if (qwenDirect && prepared.inputModalities && !prepared.inputModalities.includes('image')) {
        throw adapterError('UNSUPPORTED_MODEL', 'The prepared prompt model does not support image input')
      }
      const userContent = [{ type: 'text', text: requestText }]
      if (imageAttachment) userContent.push({ type: 'image', attachment: imageAttachment })
      const request = {
        provider: selection.provider,
        model: selection.model,
        messages: [
          { role: 'system', content: [{ type: 'text', text: qwenDirect ? QWEN_SYSTEM_INSTRUCTION : SYSTEM_INSTRUCTION }] },
          { role: 'user', content: userContent },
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
      const patch = parsePromptPatch(text)
      if (qwenDirect) {
        for (const [field, label] of [
          ['positivePrompt', 'Qwen positive prompt'],
          ['negativePrompt', 'Qwen negative prompt'],
        ]) {
          const issue = qwenNaturalPromptIssue(patch[field], label)
          if (issue) throw adapterError('INVALID_OUTPUT', issue)
        }
      }
      return patch
    },
  }
}
