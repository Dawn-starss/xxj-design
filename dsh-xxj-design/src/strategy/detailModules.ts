/**
 * Detail-page module registry.
 *
 * A module is a *content* unit ("what this section is for"), not a generation call.
 * Each module declares the marketing goal, the confirmed facts it needs, what happens
 * when those facts are missing, and which asset role renders it. Unknown or
 * not-yet-implemented modules fail closed instead of silently degrading into another
 * section.
 */

export type DetailModuleId =
  | 'hero'
  | 'selling-points'
  | 'product-detail'
  | 'usage-scene'
  | 'spec-table'
  | 'sku-showcase'
  | 'scene-atmosphere'
  | 'brand-story'
  | 'size-spec'
  | 'craft-process'
  | 'accessories'
  | 'ingredients'
  | 'after-sales'
  | 'usage-tips'
  | 'compatibility'
  // Registered but intentionally not implemented yet.
  | 'multi-angle'
  | 'before-after'

export type MissingFactPolicy = 'block' | 'degrade'

export interface DetailModuleDefinition {
  readonly id: DetailModuleId
  readonly label: string
  readonly marketingGoal: string
  /** Confirmed fact keys this module needs. Empty means "visual only". */
  readonly requiredFactKeys: readonly string[]
  /** Each group requires at least one of its confirmed fact keys. */
  readonly requiredFactGroups?: readonly (readonly string[])[] | undefined
  /** What to do when a required fact is missing. */
  readonly onMissingFact: MissingFactPolicy
  /** Preferred layout template id; resolved by the layout registry. */
  readonly defaultLayoutId: string
  /** Asset role this module renders into. */
  readonly assetRole: string
  /** Review strictness for this module. */
  readonly reviewPolicy: 'fact-locked' | 'visual-only'
  readonly implemented: boolean
}

const IMPLEMENTED_MODULES: readonly DetailModuleDefinition[] = [
  {
    id: 'hero',
    label: '首屏主视觉',
    marketingGoal: '在首屏建立商品识别与核心价值',
    requiredFactKeys: [],
    onMissingFact: 'degrade',
    defaultLayoutId: 'hero-centered',
    assetRole: 'main-square',
    reviewPolicy: 'visual-only',
    implemented: true,
  },
  {
    id: 'selling-points',
    label: '核心卖点',
    marketingGoal: '用一个卖点回答“为什么买它”',
    requiredFactKeys: ['product_type'],
    onMissingFact: 'block',
    defaultLayoutId: 'point-left-copy',
    assetRole: 'selling-point',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
  {
    id: 'product-detail',
    label: '商品细节',
    marketingGoal: '放大材质、结构与工艺细节',
    requiredFactKeys: ['product_type'],
    onMissingFact: 'degrade',
    defaultLayoutId: 'detail-callout',
    assetRole: 'detail-facts',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
  {
    id: 'usage-scene',
    label: '使用场景',
    marketingGoal: '呈现真实使用情境',
    requiredFactKeys: [],
    onMissingFact: 'degrade',
    defaultLayoutId: 'scene-full-bleed',
    assetRole: 'detail-story',
    reviewPolicy: 'visual-only',
    implemented: true,
  },
  {
    id: 'spec-table',
    label: '规格参数',
    marketingGoal: '用表格给出可核对规格',
    requiredFactKeys: ['size'],
    onMissingFact: 'block',
    defaultLayoutId: 'spec-table-two-column',
    assetRole: 'detail-facts',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
  {
    id: 'sku-showcase',
    label: 'SKU 展示',
    marketingGoal: '展示已确认的规格选项与成套关系',
    requiredFactKeys: [],
    requiredFactGroups: [['sku']],
    onMissingFact: 'block',
    defaultLayoutId: 'sku-grid',
    assetRole: 'detail-story',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
  {
    id: 'scene-atmosphere',
    label: '场景氛围',
    marketingGoal: '以克制的情境建立视觉氛围，不暗示未经证实的使用效果',
    requiredFactKeys: [],
    onMissingFact: 'degrade',
    defaultLayoutId: 'scene-full-bleed',
    assetRole: 'detail-story',
    reviewPolicy: 'visual-only',
    implemented: true,
  },
  {
    id: 'brand-story',
    label: '品牌故事',
    marketingGoal: '呈现用户确认的品牌背景，不补写品牌历史或资质',
    requiredFactKeys: ['brand_story'],
    onMissingFact: 'block',
    defaultLayoutId: 'hero-centered',
    assetRole: 'detail-story',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
  {
    id: 'size-spec',
    label: '尺寸与规格',
    marketingGoal: '集中展示可核对的尺寸、容量或其他规格',
    requiredFactKeys: [],
    requiredFactGroups: [['size', 'dimensions', 'length', 'width', 'height', 'diameter', 'capacity', 'weight', 'volume', 'power', 'model']],
    onMissingFact: 'block',
    defaultLayoutId: 'spec-table-two-column',
    assetRole: 'detail-facts',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
  {
    id: 'craft-process',
    label: '工艺与结构',
    marketingGoal: '说明已确认的工艺、结构或制造信息',
    requiredFactKeys: [],
    requiredFactGroups: [['craft', 'process', 'manufacturing_process', 'structure']],
    onMissingFact: 'block',
    defaultLayoutId: 'detail-callout',
    assetRole: 'detail-facts',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
  {
    id: 'accessories',
    label: '配件与包装清单',
    marketingGoal: '准确列出已确认的随附物品与包装内容',
    requiredFactKeys: [],
    requiredFactGroups: [['included', 'included_items', 'accessories', 'contents', 'packaging']],
    onMissingFact: 'block',
    defaultLayoutId: 'spec-table-two-column',
    assetRole: 'detail-facts',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
  {
    id: 'ingredients',
    label: '材质与成分',
    marketingGoal: '展示已确认的材质或成分信息，不推断功效与安全性',
    requiredFactKeys: [],
    requiredFactGroups: [['material', 'ingredients', 'composition', 'formula']],
    onMissingFact: 'block',
    defaultLayoutId: 'spec-table-two-column',
    assetRole: 'detail-facts',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
  {
    id: 'after-sales',
    label: '售后与服务',
    marketingGoal: '仅呈现已确认的售后政策与服务范围',
    requiredFactKeys: [],
    requiredFactGroups: [['warranty', 'return_policy', 'after_sales', 'service']],
    onMissingFact: 'block',
    defaultLayoutId: 'detail-callout',
    assetRole: 'detail-facts',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
  {
    id: 'usage-tips',
    label: '使用与维护',
    marketingGoal: '提供已确认的使用、保养或维护说明',
    requiredFactKeys: [],
    requiredFactGroups: [['usage', 'usage_tips', 'care_instructions', 'maintenance']],
    onMissingFact: 'block',
    defaultLayoutId: 'detail-callout',
    assetRole: 'detail-facts',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
  {
    id: 'compatibility',
    label: '适用与兼容范围',
    marketingGoal: '清楚说明已确认的适配对象或兼容范围，不推断适配性',
    requiredFactKeys: [],
    requiredFactGroups: [['compatibility', 'compatible_with', 'supported_models', 'fitment', 'applicable_scope']],
    onMissingFact: 'block',
    defaultLayoutId: 'spec-table-two-column',
    assetRole: 'detail-facts',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
]

const REGISTERED_ONLY: ReadonlyArray<{ id: DetailModuleId; label: string; goal: string }> = [
  { id: 'multi-angle', label: '多角度图', goal: '从多个角度呈现外观' },
  { id: 'before-after', label: '效果对比图', goal: '展示使用前后差异' },
]

const ALL_MODULES: readonly DetailModuleDefinition[] = [
  ...IMPLEMENTED_MODULES,
  ...REGISTERED_ONLY.map((entry): DetailModuleDefinition => ({
    id: entry.id,
    label: entry.label,
    marketingGoal: entry.goal,
    requiredFactKeys: [],
    onMissingFact: 'block',
    defaultLayoutId: 'unsupported',
    assetRole: 'unsupported',
    reviewPolicy: 'fact-locked',
    implemented: false,
  })),
]

const MODULE_BY_ID = new Map(ALL_MODULES.map((module) => [module.id, module]))

export class UnsupportedDetailModuleError extends Error {
  constructor(readonly moduleId: string) {
    super('Detail module is registered but not implemented yet: ' + moduleId)
    this.name = 'UnsupportedDetailModuleError'
  }
}

/** Resolves a module. Registered-but-unimplemented modules throw instead of degrading. */
export function resolveDetailModule(id: DetailModuleId | string): DetailModuleDefinition {
  const module = MODULE_BY_ID.get(id as DetailModuleId)
  if (!module) throw new Error('Unknown detail module: ' + String(id))
  if (!module.implemented) throw new UnsupportedDetailModuleError(module.id)
  return module
}

export function listDetailModules(options: { implementedOnly?: boolean } = {}): DetailModuleDefinition[] {
  return ALL_MODULES.filter((module) => options.implementedOnly === true ? module.implemented : true)
}

/** Module classification for an already-planned asset role, used when planning is role-driven. */
export function moduleForAssetRole(role: string): DetailModuleDefinition | undefined {
  if (role === 'white-background') return undefined
  if (role === 'main-square' || role === 'main-portrait') return MODULE_BY_ID.get('hero')
  if (role === 'selling-point') return MODULE_BY_ID.get('selling-points')
  if (role === 'detail-story') return MODULE_BY_ID.get('usage-scene')
  if (role === 'detail-facts') return MODULE_BY_ID.get('product-detail')
  if (role.startsWith('detail-narrative')) return MODULE_BY_ID.get('product-detail')
  return undefined
}

export type ModuleReadiness =
  | { readonly moduleId: DetailModuleId; readonly status: 'ready' }
  | { readonly moduleId: DetailModuleId; readonly status: 'degraded'; readonly reason: string }
  | { readonly moduleId: DetailModuleId; readonly status: 'blocked'; readonly reason: string }

/**
 * Checks a module against the confirmed fact keys available for the product.
 * `block` with a missing fact is a hard stop; `degrade` reports why the section
 * will render with less information, so the planner can record it.
 */
export function checkModuleReadiness(
  module: DetailModuleDefinition,
  confirmedFactKeys: Iterable<string>,
): ModuleReadiness {
  const available = new Set(confirmedFactKeys)
  const missing = module.requiredFactKeys.filter((key) => !available.has(key))
  for (const group of module.requiredFactGroups ?? []) {
    if (!group.some((key) => available.has(key))) missing.push('其中一项：' + group.join(' / '))
  }
  if (missing.length === 0) return { moduleId: module.id, status: 'ready' }
  const reason = '缺少必需事实：' + missing.join(', ')
  return module.onMissingFact === 'block'
    ? { moduleId: module.id, status: 'blocked', reason }
    : { moduleId: module.id, status: 'degraded', reason }
}

/** Throws when any module in the plan is blocked; returns the degraded notes otherwise. */
export function assertModulePlanReady(
  modules: readonly DetailModuleDefinition[],
  confirmedFactKeys: Iterable<string>,
): string[] {
  const notes: string[] = []
  for (const module of modules) {
    const readiness = checkModuleReadiness(module, confirmedFactKeys)
    if (readiness.status === 'blocked') throw new Error(module.label + ' 无法生成：' + readiness.reason)
    if (readiness.status === 'degraded') notes.push(module.label + '：' + readiness.reason)
  }
  return notes
}
