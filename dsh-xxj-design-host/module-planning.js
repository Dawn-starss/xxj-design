import { userContextRequest } from './user-context.js'
import { HostToolError } from './errors.js'
import { resolveSelection } from './vision-understanding.js'
import {
  checkModuleReadiness,
  listDetailModules,
  listLayouts,
  listSupportingModules,
} from 'dsh-xxj-design'

/**
 * Adaptive module-outline planner backed by the current DSH session model.
 *
 * The model chooses the supporting modules, their layouts, order and optionally the
 * source image for each slot. Category slots stay fixed, and core (`planModuleOutline`)
 * re-resolves every module against the local registry and fact readiness; any
 * violation falls back to the deterministic matrix rotation with a visible reason.
 */

const MAX_PLAN_TEXT_BYTES = 64 * 1024

const SYSTEM_INSTRUCTION = [
  '你是商品详情页的模块策划者。',
  '只输出一个 JSON 对象，不要 Markdown、不要解释、不要代码块。',
  '对象形如 {"slots":[{"category":"...","moduleId":"...","rationale":"...","layoutId":"...","sourceImageId":"..."}]}；layoutId 与 sourceImageId 是可选字段。',
  '硬性约束：',
  '1. slots 数量必须等于输入给出的总槽位数，各 category 数量必须与输入完全一致。',
  '2. white-background 槽必须使用 hero；selling-point 槽必须使用 selling-points；scene 槽必须使用 usage-scene。',
  '3. other 槽只能从输入给出的 supportingModules 中选择，不得使用固定槽位的模块。',
  '4. 只能选择就绪的模块：requiredFactKeys 必须全部已确认，且每个 requiredFactGroups 至少有一项已确认；输入标记为不可选的模块不得选择。SKU 只有在输入明确给出实际 SKU 标记时才算已确认。',
  '5. 顺序即详情页顺序：把最能降低购买疑虑的模块放在前面；不要连续堆叠同一种模块。',
  '6. rationale 用中文说明该模块为什么适合这个商品，不超过 240 字。',
  '7. 不得新增或改写任何商品事实；不得虚构材质、尺寸、功能、认证或功效。',
  '8. 可选字段 sourceImageId：只能从输入列出的已校验源图 ID 中选择使用该源图的槽位，不得编造或引用列表外的 ID；主视觉/白底等槽位优先使用输入标记的推荐主图；其他已校验源图仅在逐图观察明确支持时用于适合的细节/场景槽位，不得仅凭上传顺序或数组位置臆测正面/背面/结构；省略时该槽位由本地矩阵按主视觉优先、补充视角用于细节的角色规则分配源图，未知视角保持未知。',
  '9. 可选字段 layoutId：只能从输入为对应模块列出的可选版式 ID 中选择；不得编造版式 ID，省略时使用该模块默认版式。',
  '10. 执行路线与工作流由任务签署的交付计划和本地执行设置固定，不可由 AI 覆盖；不得输出或修改 workflowId、processingRoute、workflowRoute 等字段，也不得新增 slots 之外的字段。',
].join('\n')

const ROUTE_OVERRIDE_KEYS = new Set(['workflowid', 'processingroute', 'workflowroute', 'workflow', 'route', 'workflowversion'])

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
  return assertNoRouteOverride(parsed)
}

function assertNoRouteOverride(plan) {
  const check = (object, label) => {
    for (const key of Object.keys(object)) {
      if (ROUTE_OVERRIDE_KEYS.has(key.toLowerCase())) {
        throw adapterError('INVALID_OUTPUT', 'Module model output must not override the execution route or workflow (' + label + '): ' + key)
      }
    }
  }
  check(plan, 'plan')
  if (Array.isArray(plan.slots)) {
    for (const slot of plan.slots) {
      if (slot && typeof slot === 'object' && !Array.isArray(slot)) check(slot, 'slot')
    }
  }
  return plan
}

/**
 * Confirmed fact keys visible to the planner, aligned with core's readiness rules:
 * ordinary confirmed facts plus the actual SKU marker derived only from skuMetadata.
 */
function confirmedEvidence(facts) {
  const confirmed = (facts?.facts ?? []).filter((fact) => fact && fact.value
    && fact.confidence === 'high'
    && !fact.requiresUserConfirmation
    && fact.source !== 'inferred'
    && fact.source !== 'reference')
  const keys = new Set(confirmed.filter((fact) => typeof fact.key === 'string' && fact.key.trim()).map((fact) => fact.key))
  const skus = Array.isArray(facts?.skuMetadata) ? facts.skuMetadata.filter((sku) => sku && typeof sku === 'object') : []
  const specKeys = new Set()
  if (skus.length > 0) keys.add('sku')
  for (const sku of skus) {
    if (sku.specs && typeof sku.specs === 'object') {
      for (const key of Object.keys(sku.specs)) {
        if (key.trim()) {
          keys.add(key)
          specKeys.add(key)
        }
      }
    }
  }
  return { facts: confirmed, keys, skuCount: skus.length, skuSpecKeys: [...specKeys].sort() }
}

function missingReadiness(module, confirmedKeys) {
  const missing = module.requiredFactKeys.filter((key) => !confirmedKeys.has(key))
  for (const group of module.requiredFactGroups ?? []) {
    if (!group.some((key) => confirmedKeys.has(key))) {
      missing.push('其中一项：' + group.join(' / '))
    }
  }
  return missing
}

function layoutOptionsFor(module, layouts) {
  return layouts.filter((layout) => layout.id === module.defaultLayoutId
    || layout.supportedModuleIds.length === 0
    || layout.supportedModuleIds.includes(module.id))
}

function describeModule(module, confirmedKeys, layouts) {
  const missing = missingReadiness(module, confirmedKeys)
  const readiness = checkModuleReadiness(module, confirmedKeys).status
  const layoutIds = layoutOptionsFor(module, layouts)
    .map((layout) => layout.id + (layout.id === module.defaultLayoutId ? '（默认）' : ''))
  const readinessText = readiness === 'ready'
    ? '可选'
    : readiness === 'blocked'
      ? '当前缺少：' + missing.join('、') + '（不可选）'
      : '当前缺少：' + missing.join('、') + '（可选但会降级）'
  const groups = (module.requiredFactGroups ?? []).map((group) => '其中一项：' + group.join(' / '))
  return '- ' + module.id + '｜' + module.label + '｜' + module.marketingGoal
    + '｜必需事实：' + (module.requiredFactKeys.length > 0 ? module.requiredFactKeys.join('、') : '无')
    + (groups.length > 0 ? '｜必需事实组：' + groups.join('；') : '')
    + '｜可选版式：' + (layoutIds.length > 0 ? layoutIds.join('、') : module.defaultLayoutId)
    + '｜' + readinessText
}

/** Verified source descriptors visible at the host planning boundary. */
function verifiedSourceDescriptors(input) {
  const candidates = Array.isArray(input.sourceImages)
    ? input.sourceImages
    : Array.isArray(input.sources)
      ? input.sources
      : Array.isArray(input.facts?.sourceImages)
        ? input.facts.sourceImages
        : []
  const seen = new Set()
  const descriptors = []
  for (const source of candidates) {
    if (!source || typeof source !== 'object') continue
    if (typeof source.id !== 'string' || source.id.trim().length === 0) continue
    if (seen.has(source.id)) continue
    seen.add(source.id)
    descriptors.push({
      id: source.id,
      width: typeof source.width === 'number' && Number.isFinite(source.width) && source.width > 0 ? source.width : undefined,
      height: typeof source.height === 'number' && Number.isFinite(source.height) && source.height > 0 ? source.height : undefined,
    })
  }
  return descriptors
}

/** Committed per-image observations (from task understanding evidence or flat input). */
function committedPerImageObservations(input) {
  const entries = []
  const seen = new Set()
  const add = (sourceImageId, text) => {
    if (typeof sourceImageId !== 'string' || sourceImageId.trim().length === 0) return
    if (typeof text !== 'string' || text.trim().length === 0) return
    const key = sourceImageId + '\u0000' + text.trim()
    if (seen.has(key)) return
    seen.add(key)
    entries.push({ sourceImageId, text: text.trim() })
  }
  const wantedProductId = typeof input.facts?.productId === 'string' ? input.facts.productId : input.productId
  const visit = (item) => {
    if (!item || typeof item !== 'object') return
    if (Array.isArray(item.observations)) {
      if (typeof item.productId === 'string' && typeof wantedProductId === 'string' && item.productId !== wantedProductId) return
      for (const nested of item.observations) visit(nested)
      return
    }
    if (typeof item.sourceImageId === 'string' && typeof item.text === 'string') {
      add(item.sourceImageId, item.text)
      return
    }
    if (typeof item.text === 'string' && Array.isArray(item.evidenceRefs)) {
      for (const ref of item.evidenceRefs) {
        const match = typeof ref === 'string' ? /^source:(.+)$/.exec(ref) : null
        if (match) add(match[1], item.text)
      }
    }
  }
  const sources = []
  if (Array.isArray(input.observations)) sources.push(...input.observations)
  if (Array.isArray(input.understanding?.observations)) sources.push(...input.understanding.observations)
  for (const item of sources) visit(item)
  return entries
}

function observedVisuals(input) {
  const visuals = input.facts?.observedVisuals
  if (!Array.isArray(visuals)) return []
  return visuals
    .filter((text) => typeof text === 'string' && text.trim().length > 0)
    .map((text) => text.trim())
}

/** Builds the model-facing request from the matrix config, facts and available modules. */
export function buildModulePlanRequest(input) {
  const config = input.config
  const total = config.whiteBackground + config.sellingPoint + config.scene + config.other
  const evidence = confirmedEvidence(input.facts)
  const facts = evidence.facts
  const sources = verifiedSourceDescriptors(input)
  const primaryImageId = typeof input.primaryImageId === 'string'
    && sources.some((source) => source.id === input.primaryImageId)
    ? input.primaryImageId
    : undefined
  const observations = committedPerImageObservations(input)
  const visuals = observations.length > 0 ? [] : observedVisuals(input)
  const supporting = new Set(listSupportingModules())
  const layouts = listLayouts()
  const implemented = listDetailModules({ implementedOnly: true })
  const moduleById = new Map(implemented.map((module) => [module.id, module]))
  const modules = implemented
    .filter((module) => supporting.has(module.id))
    .map((module) => describeModule(module, evidence.keys, layouts))
  const fixedModules = ['hero', 'selling-points', 'usage-scene']
    .map((id) => moduleById.get(id))
    .filter(Boolean)
    .map((module) => describeModule(module, evidence.keys, layouts))
  const direction = input.direction ?? {}
  const requirements = input.requirements ?? {}
  const request = [
    '请为下面这个商品规划详情页模块顺序。',
    userContextRequest(input),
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
    '执行路线与工作流：由签名交付计划与本地执行设置固定，不可由你输出、覆盖或修改。',
    '',
    '已确认的商品事实：',
    facts.length > 0 ? facts.map((fact) => '- ' + fact.key + ': ' + fact.value).join('\n') : '- （暂无已确认事实）',
    '',
    '实际 SKU 标记：' + (evidence.skuCount > 0
      ? '已确认 sku（来源：' + evidence.skuCount + ' 条 SKU 元数据；规格键：' + (evidence.skuSpecKeys.length > 0 ? evidence.skuSpecKeys.join('、') : '无') + '）'
      : '未确认（没有 skuMetadata；不得把 sku 或任一规格键当作已确认事实）'),
    '',
    sources.length > 0 ? [
      '已校验的源图（sourceImageId 只能从这里选；省略则按本地主视觉/细节角色规则分配）：',
      ...sources.map((source) => '- ' + source.id
        + (source.width !== undefined && source.height !== undefined ? '｜' + source.width + '×' + source.height : '')
        + (source.id === primaryImageId ? '｜推荐主图' : '')),
      primaryImageId !== undefined
        ? '推荐主图：' + primaryImageId + '（主视觉/白底等主图槽位优先使用该图；其他源图只作为补充视角，按逐图观察用于适合的细节/场景槽位；不得仅凭位置臆测视角，未知视角保持未知）'
        : '未确认推荐主图：不得仅凭上传顺序或数组位置臆测正面/背面/结构；省略 sourceImageId 时由本地角色规则分配。',
    ].join('\n') : '',
    observations.length > 0 ? [
      '已提交的逐图观察（只用于理解画面，不得写成未确认事实）：',
      ...observations.map((item) => '- ' + item.sourceImageId + '：' + item.text),
    ].join('\n') : visuals.length > 0 ? [
      '已提交的视觉观察（只用于理解画面，不得写成未确认事实）：',
      ...visuals.map((text) => '- ' + text),
    ].join('\n') : '',
    '',
    '固定槽位模块与可选版式（按槽位类别固定 moduleId，layoutId 只能从这里选）：',
    fixedModules.length > 0 ? fixedModules.join('\n') : '- （当前没有可用的固定槽位模块）',
    '',
    '可选的 supportingModules（other 槽只能从这里选；layoutId 只能从对应模块的可选版式里选）：',
    modules.length > 0 ? modules.join('\n') : '- （当前没有可安全使用的 supporting module）',
    '',
    '请按最终页面顺序输出全部 ' + total + ' 个槽位，并只输出 JSON。',
  ].filter((line, index, all) => !(line === '' && all[index - 1] === '')).join('\n')
  if (Buffer.byteLength(request, 'utf8') > 256 * 1024) {
    throw adapterError('INVALID_INPUT', 'Module planning request exceeds the 256 KiB limit without truncation')
  }
  return request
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
