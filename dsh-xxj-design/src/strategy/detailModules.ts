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
  // Registered but intentionally not implemented yet.
  | 'multi-angle'
  | 'scene-atmosphere'
  | 'brand-story'
  | 'size-spec'
  | 'before-after'
  | 'craft-process'
  | 'accessories'
  | 'ingredients'
  | 'after-sales'
  | 'usage-tips'

export type MissingFactPolicy = 'block' | 'degrade'

export interface DetailModuleDefinition {
  readonly id: DetailModuleId
  readonly label: string
  readonly marketingGoal: string
  /** Confirmed fact keys this module needs. Empty means "visual only". */
  readonly requiredFactKeys: readonly string[]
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
    marketingGoal: '展示多 SKU 或成套关系',
    requiredFactKeys: ['color'],
    onMissingFact: 'block',
    defaultLayoutId: 'sku-grid',
    assetRole: 'detail-story',
    reviewPolicy: 'fact-locked',
    implemented: true,
  },
]

const REGISTERED_ONLY: ReadonlyArray<{ id: DetailModuleId; label: string; goal: string }> = [
  { id: 'multi-angle', label: '多角度图', goal: '从多个角度呈现外观' },
  { id: 'scene-atmosphere', label: '场景氛围图', goal: '营造氛围而非演示功能' },
  { id: 'brand-story', label: '品牌故事图', goal: '传达品牌理念' },
  { id: 'size-spec', label: '尺寸/容量图', goal: '展示尺寸与容量' },
  { id: 'before-after', label: '效果对比图', goal: '展示使用前后差异' },
  { id: 'craft-process', label: '工艺制作图', goal: '展示制作过程' },
  { id: 'accessories', label: '配件/赠品图', goal: '明确收货内容' },
  { id: 'ingredients', label: '成分图', goal: '展示材质或成分' },
  { id: 'after-sales', label: '售后保障图', goal: '说明质保退换' },
  { id: 'usage-tips', label: '使用建议图', goal: '说明使用注意事项' },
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
