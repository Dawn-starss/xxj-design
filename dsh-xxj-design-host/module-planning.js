import { HostToolError } from './errors.js'
import { resolveSelection } from './vision-understanding.js'
import { listDetailModules, listSupportingModules } from 'dsh-xxj-design'

/**
 * Adaptive module-outline planner backed by the current DSH session model.
 *
 * The model chooses the supporting modules and their order. Category slots stay
 * fixed, and core (`planModuleOutline`) re-resolves every module against the local
 * registry and fact readiness; any violation falls back to the deterministic
 * matrix rotation with a visible reason.
 */

const MAX_PLAN_TEXT_BYTES = 64 * 1024

const SYSTEM_INSTRUCTION = [
  '你是商品详情页的模块策划者。',
  '只输出一个 JSON 对象，不要 Markdown、不要解释、不要代码块。',
  '对象形如 {"slots":[{"category":"...","moduleId":"...","rationale":"..."}]}。',
  '硬性约束：',
  '1. slots 数量必须等于输入给出的总槽位数，各 category 数量必须与输入完全一致。',
  '2. white-background 槽必须使用 hero；selling-point 槽必须使用 selling-points；scene 槽必须使用 usage-scene。',
  '3. other 槽只能从输入给出的 supportingModules 中选择，不得使用固定槽位的模块。',
  '4. 只能选择其 requiredFactKeys 全部已确认的模块；缺少事实的模块不得选择。',
  '5. 顺序即详情页顺序：把最能降低购买疑虑的模块放在前面；不要连续堆叠同一种模块。',
  '6. rationale 用中文说明该模块为什么适合这个商品，不超过 240 字。',
  '7. 不得新增或改写任何商品事实；不得虚构材质、尺寸、功能、认证或功效。',
].join('\n')

function adapterError(code, message) {
  return new HostToolError(code, message)
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

/** Extracts the first JSON object from a model reply that may be wrapped in prose or fences. */
export function parseModulePlan(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw adapterError('INVALID_OUTPUT', 'Module model returned an empty response')
  }
  const trimmed = text.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw adapterError('INVALID_OUTPUT', 'Module model response did not contain a JSON object')
  }
  let parsed
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1))
  } catch {
    throw adapterError('INVALID_OUTPUT', 'Module model response was not valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw adapterError('INVALID_OUTPUT', 'Module model response must be a JSON object')
  }
  return parsed
}

function confirmedFacts(facts) {
  return (facts?.facts ?? []).filter((fact) => fact && fact.value
    && !fact.requiresUserConfirmation
    && fact.confidence !== 'low'
    && fact.source !== 'inferred')
}

/** Builds the model-facing request from the matrix config, facts and available modules. */
export function buildModulePlanRequest(input) {
  const config = input.config
  const total = config.whiteBackground + config.sellingPoint + config.scene + config.other
  const facts = confirmedFacts(input.facts)
  const supporting = new Set(listSupportingModules())
  const withFacts = new Set(facts.map((fact) => fact.key))
  const modules = listDetailModules({ implementedOnly: true })
    .filter((module) => supporting.has(module.id))
    .map((module) => {
      const missing = module.requiredFactKeys.filter((key) => !withFacts.has(key))
      return '- ' + module.id + '｜' + module.label + '｜' + module.marketingGoal
        + '｜必需事实：' + (module.requiredFactKeys.length > 0 ? module.requiredFactKeys.join('、') : '无')
        + (missing.length > 0 ? '｜当前缺少：' + missing.join('、') + '（不可选）' : '｜可选')
    })
  const direction = input.direction ?? {}
  const requirements = input.requirements ?? {}
  return [
    '请为下面这个商品规划详情页模块顺序。',
    '',
    '总槽位：' + total,
    'white-background：' + config.whiteBackground,
    'selling-point：' + config.sellingPoint,
    'scene：' + config.scene,
    'other：' + config.other,
    '上架文案：' + (config.generateListingCopy ? '需要' : '不需要'),
    '',
    '平台：' + (requirements.platform ?? '未指定'),
    '品牌调性：' + (requirements.brandTone ?? '未指定'),
    '目标人群：' + (requirements.audience ?? '未指定'),
    '素材用途：' + (requirements.intendedUse ?? '未指定'),
    '已选方向：' + (direction.name ?? '未指定'),
    '方向叙述：' + (direction.narrative ?? '未指定'),
    '',
    '已确认的商品事实：',
    facts.length > 0 ? facts.map((fact) => '- ' + fact.key + ': ' + fact.value).join('\n') : '- （暂无已确认事实）',
    '',
    '可选的 supportingModules（other 槽只能从这里选）：',
    modules.length > 0 ? modules.join('\n') : '- （当前没有可安全使用的 supporting module）',
    '',
    '请按最终页面顺序输出全部 ' + total + ' 个槽位，并只输出 JSON。',
  ].filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n')
}

/**
 * Creates a module-plan adapter bound to one DSH agent/session.
 * Returns undefined when the session model service is unavailable, so the
 * caller keeps the deterministic rotation.
 */
export function createSessionModulePlanningAdapter({ ctx, agent, signal, purpose = 'product-page-module-plan' } = {}) {
  const llm = ctx?.llm
  if (typeof llm?.prepareCall !== 'function' || typeof llm?.resolveModelInfo !== 'function') return undefined
  return {
    id: 'dsh-current-session-module-plan',
    async build(input, context = {}) {
      const callSignal = context.signal ?? signal
      throwIfAborted(callSignal)
      const selection = await resolveSelection(ctx, agent)
      if (!selection) throw adapterError('MODEL_UNAVAILABLE', 'No current-session language model selection is available')
      let prepared
      try {
        prepared = await llm.prepareCall({ ...selection }, callSignal)
      } catch (error) {
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Module planning was cancelled')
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
          { role: 'user', content: [{ type: 'text', text: buildModulePlanRequest(input) }] },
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
              throw adapterError('INVALID_OUTPUT', 'Module model response exceeds the 64 KiB limit')
            }
          } else if (chunk?.type === 'finish') {
            finish = chunk
          }
        }
      } catch (error) {
        if (error instanceof HostToolError) throw error
        if (error?.name === 'AbortError' || callSignal?.aborted) throw adapterError('ABORTED', 'Module planning was cancelled')
        throw adapterError('PROVIDER_ERROR', 'Module model request failed')
      }
      if (!finish || finish.reason?.kind !== 'stop') {
        throw adapterError('PROVIDER_ERROR', 'Module model did not finish successfully')
      }
      return parseModulePlan(text)
    },
  }
}
