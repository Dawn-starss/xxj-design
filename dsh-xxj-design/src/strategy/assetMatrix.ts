/**
 * Asset matrix planner.
 *
 * Turns "generate N images" into "N slots with explicit responsibility". Counts are
 * user-controlled; the planner only decides who fills each slot, which source image it
 * uses, and why. Every slot is traceable; nothing is generated without a slot.
 */

import { checkModuleReadiness, resolveDetailModule, type DetailModuleId } from './detailModules.ts'
import { resolveLayout } from './layouts.ts'
import type { ModuleOutlineSlot } from './modulePlanning.ts'
import type { PlatformProfile } from './platformProfile.ts'

export type AssetCategory = 'white-background' | 'selling-point' | 'scene' | 'other'

export interface AssetMatrixConfig {
  readonly whiteBackground: number
  readonly sellingPoint: number
  readonly scene: number
  /** AI-assigned slots: module type is chosen by the planner and must be justified. */
  readonly other: number
  readonly generateListingCopy: boolean
}

export interface AssetMatrixSource {
  readonly id: string
  readonly width: number
  readonly height: number
}

export interface AssetMatrixSlot {
  readonly index: number
  readonly category: AssetCategory
  readonly moduleId: DetailModuleId
  readonly assetRole: string
  readonly sourceImageId: string
  readonly layoutId: string
  readonly rationale: string
}

export interface AssetMatrixPlan {
  readonly slots: readonly AssetMatrixSlot[]
  readonly total: number
  readonly mainImageCount: number
  readonly detailImageCount: number
  readonly generateListingCopy: boolean
  readonly notes: readonly string[]
}

export interface AssetMatrixInput {
  readonly config: AssetMatrixConfig
  readonly sources: readonly AssetMatrixSource[]
  readonly platform: PlatformProfile
  /** Modules the caller wants represented, in priority order. */
  readonly preferredModuleIds?: readonly DetailModuleId[] | undefined
  readonly confirmedFactKeys?: readonly string[] | undefined
  readonly seed?: number | undefined
  /** Validated AI outline; when present it replaces the deterministic slot assignment. */
  readonly moduleOutline?: readonly ModuleOutlineSlot[] | undefined
  /**
   * Understood primary image id. When supplied, main-visual categories use it while
   * detail categories draw from the other verified views; explicit outline choices win.
   */
  readonly primaryImageId?: string | undefined
}

const DEFAULT_CONFIG: AssetMatrixConfig = {
  whiteBackground: 0,
  sellingPoint: 3,
  scene: 2,
  other: 2,
  generateListingCopy: true,
}

function assertCount(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(label + ' must be a non-negative integer')
  }
  return value as number
}

function assertConfig(config: AssetMatrixConfig): AssetMatrixConfig {
  return {
    whiteBackground: assertCount(config.whiteBackground, 'whiteBackground'),
    sellingPoint: assertCount(config.sellingPoint, 'sellingPoint'),
    scene: assertCount(config.scene, 'scene'),
    other: assertCount(config.other, 'other'),
    generateListingCopy: config.generateListingCopy === true,
  }
}

/** Default "other" rotation: the modules most likely to add information beyond the fixed categories. */
const OTHER_MODULE_ROTATION: readonly DetailModuleId[] = [
  'product-detail',
  'sku-showcase',
  'spec-table',
]

const CATEGORY_MODULE: Readonly<Record<Exclude<AssetCategory, 'other'>, DetailModuleId>> = {
  'white-background': 'hero',
  'selling-point': 'selling-points',
  scene: 'usage-scene',
}

const CATEGORY_ROLE: Readonly<Record<Exclude<AssetCategory, 'other'>, string>> = {
  'white-background': 'white-background',
  'selling-point': 'selling-point',
  scene: 'detail-story',
}

/**
 * Plans every slot. Fails closed on: no sources, blank matrix, exceeding platform
 * image caps, or a slot whose module cannot be resolved.
 */
export function planAssetMatrix(input: AssetMatrixInput): AssetMatrixPlan {
  const config = assertConfig(input.config)
  if (input.sources.length === 0) throw new Error('Asset matrix requires at least one source image')
  const seen = new Set<string>()
  for (const source of input.sources) {
    if (seen.has(source.id)) throw new Error('Duplicate source image id: ' + source.id)
    seen.add(source.id)
    if (!Number.isFinite(source.width) || !Number.isFinite(source.height) || source.width <= 0 || source.height <= 0) {
      throw new Error('Source image ' + source.id + ' has no valid dimensions')
    }
  }

  const total = config.whiteBackground + config.sellingPoint + config.scene + config.other
  if (total === 0) throw new Error('Asset matrix produces no assets; raise at least one count')

  const mainImageCount = config.whiteBackground + config.sellingPoint
  const detailImageCount = config.scene + config.other
  if (input.platform.mainImageMax > 0 && mainImageCount > input.platform.mainImageMax) {
    throw new Error('Main image count ' + mainImageCount + ' exceeds the platform maximum ' + input.platform.mainImageMax)
  }
  if (input.platform.detailImageMax > 0 && detailImageCount > input.platform.detailImageMax) {
    throw new Error('Detail image count ' + detailImageCount + ' exceeds the platform maximum ' + input.platform.detailImageMax)
  }

  const sourceById = new Map(input.sources.map((source) => [source.id, source]))
  let primarySource: AssetMatrixSource | undefined
  if (input.primaryImageId !== undefined) {
    if (typeof input.primaryImageId !== 'string' || input.primaryImageId.trim().length === 0 || input.primaryImageId !== input.primaryImageId.trim()) {
      throw new Error('Asset matrix primaryImageId must be a non-empty verified source image id')
    }
    primarySource = sourceById.get(input.primaryImageId)
    if (!primarySource) throw new Error('Asset matrix primaryImageId references an unknown or foreign source image: ' + input.primaryImageId)
  }
  const supplementarySources = primarySource && input.sources.length > 1
    ? input.sources.filter((source) => source.id !== primarySource.id)
    : []
  const resolveOutlineSource = (sourceImageId: unknown): AssetMatrixSource => {
    if (typeof sourceImageId !== 'string' || sourceImageId.trim().length === 0 || sourceImageId !== sourceImageId.trim()) {
      throw new Error('Module outline sourceImageId must be a non-empty verified source image id')
    }
    const source = sourceById.get(sourceImageId)
    if (!source) throw new Error('Module outline references an unknown or foreign source image: ' + sourceImageId)
    return source
  }

  const notes: string[] = []
  const slots: AssetMatrixSlot[] = []
  let cursor = 0
  const nextSource = (category: AssetCategory): AssetMatrixSource => {
    if (primarySource && input.sources.length > 1) {
      if (category === 'white-background' || category === 'selling-point') return primarySource
      // Other views stay supplementary for detail slots; without them details fall back to primary.
      const detailSources = supplementarySources.length > 0 ? supplementarySources : [primarySource]
      const source = detailSources[cursor % detailSources.length]!
      cursor += 1
      return source
    }
    const source = input.sources[cursor % input.sources.length]!
    cursor += 1
    return source
  }

  const push = (
    category: AssetCategory,
    moduleId: DetailModuleId,
    role: string,
    rationale: string,
    explicitSource?: AssetMatrixSource,
    explicitLayoutId?: string,
  ): void => {
    const module = resolveDetailModule(moduleId)
    if (input.confirmedFactKeys !== undefined) {
      const readiness = checkModuleReadiness(module, input.confirmedFactKeys)
      if (readiness.status === 'blocked') throw new Error('Asset matrix module cannot run: ' + readiness.reason)
    }
    // Absent an explicit AI choice, use the primary view for main visuals and cycle
    // supplementary views through detail slots; legacy callers without a primary keep
    // the exact existing round-robin sequence.
    const source = explicitSource ?? nextSource(category)
    slots.push({
      index: slots.length + 1,
      category,
      moduleId: module.id,
      assetRole: role,
      sourceImageId: source.id,
      layoutId: explicitLayoutId ?? module.defaultLayoutId,
      rationale,
    })
  }

  if (input.moduleOutline) {
    const expected: Record<AssetCategory, number> = {
      'white-background': config.whiteBackground,
      'selling-point': config.sellingPoint,
      scene: config.scene,
      other: config.other,
    }
    const actual: Record<AssetCategory, number> = { 'white-background': 0, 'selling-point': 0, scene: 0, other: 0 }
    for (const slot of input.moduleOutline) actual[slot.category] += 1
    if (input.moduleOutline.length !== total) throw new Error('Module outline must contain exactly ' + total + ' slots')
    for (const category of Object.keys(expected) as AssetCategory[]) {
      if (actual[category] !== expected[category]) throw new Error('Module outline ' + category + ' count does not match the matrix config')
    }
    for (const slot of input.moduleOutline) {
      if (slot.category !== 'other' && slot.moduleId !== CATEGORY_MODULE[slot.category]) {
        throw new Error('Module outline must use ' + CATEGORY_MODULE[slot.category] + ' for ' + slot.category + ' slots')
      }
      if (slot.category === 'other' && ['hero', 'selling-points', 'usage-scene'].includes(slot.moduleId)) {
        throw new Error('Module outline cannot use a fixed category module for an other slot: ' + slot.moduleId)
      }
      const module = resolveDetailModule(slot.moduleId)
      if (input.confirmedFactKeys !== undefined) {
        const readiness = checkModuleReadiness(module, input.confirmedFactKeys)
        if (readiness.status === 'blocked') throw new Error('Module outline selects a module that cannot run: ' + readiness.reason)
      }
      const layout = resolveLayout(slot.layoutId, module.id, module.defaultLayoutId)
      // The category decides the asset role: a white-background slot filled by the hero
      // module must still be a white-background asset, otherwise platform compliance is lost.
      const role = slot.category === 'other' ? module.assetRole : CATEGORY_ROLE[slot.category]
      const explicitSource = slot.sourceImageId === undefined ? undefined : resolveOutlineSource(slot.sourceImageId)
      push(slot.category, module.id, role, slot.rationale, explicitSource, layout.id)
    }
  } else {
    for (let index = 0; index < config.whiteBackground; index += 1) {
      push('white-background', CATEGORY_MODULE['white-background'], CATEGORY_ROLE['white-background'], '平台白底图槽位，用于主图合规')
    }
    for (let index = 0; index < config.sellingPoint; index += 1) {
      push('selling-point', CATEGORY_MODULE['selling-point'], CATEGORY_ROLE['selling-point'], '单点卖点主图，第 ' + (index + 1) + ' 个卖点')
    }
    for (let index = 0; index < config.scene; index += 1) {
      push('scene', CATEGORY_MODULE.scene, CATEGORY_ROLE.scene, '使用场景详情槽位，第 ' + (index + 1) + ' 个场景')
    }

    const rotation = input.preferredModuleIds && input.preferredModuleIds.length > 0
      ? input.preferredModuleIds
      : OTHER_MODULE_ROTATION
    const eligibleRotation = input.confirmedFactKeys === undefined
      ? rotation
      : rotation.filter((moduleId) => checkModuleReadiness(resolveDetailModule(moduleId), input.confirmedFactKeys!).status !== 'blocked')
    if (config.other > 0 && eligibleRotation.length === 0) {
      throw new Error('No supporting detail module has the confirmed facts required by the asset matrix')
    }
    const seed = Number.isSafeInteger(input.seed) ? (input.seed as number) : 0
    for (let index = 0; index < config.other; index += 1) {
      const moduleId = eligibleRotation[((seed + index) % eligibleRotation.length + eligibleRotation.length) % eligibleRotation.length]!
      const module = resolveDetailModule(moduleId)
      push('other', module.id, module.assetRole, 'AI 智能匹配：' + module.marketingGoal)
    }
  }

  const usedSources = new Set(slots.map((slot) => slot.sourceImageId))
  const unused = input.sources.filter((source) => !usedSources.has(source.id))
  if (unused.length > 0) {
    notes.push('未使用的源图：' + unused.map((source) => source.id).join(', ') + '（槽位数少于源图数）')
  }
  if (!config.generateListingCopy) notes.push('上架文案开关关闭，不生成 listing 文案')
  if (config.other > 0) notes.push('“其他”槽位由规划器分配模块，理由已写入每个槽位')

  return {
    slots,
    total,
    mainImageCount,
    detailImageCount,
    generateListingCopy: config.generateListingCopy,
    notes,
  }
}

export function defaultAssetMatrixConfig(): AssetMatrixConfig {
  return { ...DEFAULT_CONFIG }
}
