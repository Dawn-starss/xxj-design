import { z } from 'zod'
import {
  assetSpecSchema,
  attributeCandidateSchema,
  attributeDecisionSchema,
  preflightCheckSchema,
  productFactSchema,
  publishLogisticsSchema,
  skuClassificationDecisionSchema,
  skuClassificationSchema,
  skuMetadataSchema,
} from '../core/schemas.ts'
import { sha256 } from '../core/hash.ts'
import { assertAssetProcessingRoute } from '../core/processingRoute.ts'
import type {
  AssetSpec,
  AttributeCandidate,
  CategoryProfile,
  PreflightCheck,
  ProductFacts,
  PublishLogistics,
  SceneVariant,
  SkuClassification,
  SkuMetadata,
} from '../core/types.ts'
import { buildAttributeCandidates, confirmAttributes } from '../publish/attributes.ts'
import { buildSkuClassifications, getSkuClassificationIssues } from '../publish/skuClassification.ts'
import { skuMatrixSchema, validateSkuPlan, type SkuConflict, type SkuPlan } from '../publish/skuContract.ts'
import { buildSalesStrategy, type SalesCopyPlan, type SalesStrategy } from '../strategy/salesStrategy.ts'
import { planAssetMatrix, type AssetMatrixConfig } from '../strategy/assetMatrix.ts'
import { resolveDetailModule } from '../strategy/detailModules.ts'
import type { ModuleOutlineSlot } from '../strategy/modulePlanning.ts'
import { assertPlatformImageFits, platformSize, type PlatformProfile } from '../strategy/platformProfile.ts'
import { resolveStyle } from '../strategy/styles.ts'
import type { DirectionCandidate } from '../strategy/directionCandidates.ts'
import { canonicalJson } from './stateSigning.ts'

export const AGENT_DELIVERY_CONTRACT_VERSION = 1 as const

/** Module used to render a platform-mandated asset role the slot matrix has no category for. */
const MODULE_FOR_REQUIRED_ROLE: Readonly<Record<string, 'hero' | 'usage-scene' | 'spec-table' | 'product-detail'>> = {
  'main-square': 'hero',
  'detail-story': 'usage-scene',
  'detail-facts': 'spec-table',
  'selling-point': 'hero',
}

const nonEmptyString = z.string().min(1)
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)
const positiveInt = z.number().int().positive()

export const agentDeliveryProductInputSchema = z.object({
  productId: nonEmptyString,
  userFacts: z.array(productFactSchema.refine((fact) => fact.source === 'user' || fact.source === 'reference', {
    message: 'Delivery facts must be explicitly supplied by the user or a user-provided reference',
  }).refine((fact) => !fact.requiresUserConfirmation && fact.confidence !== 'low', {
    message: 'Delivery facts must be confirmed and not low-confidence',
  })).optional(),
  attributeDecisions: z.array(attributeDecisionSchema).optional(),
  skus: z.array(skuMetadataSchema).optional(),
  skuClassificationDecisions: z.array(skuClassificationDecisionSchema).optional(),
  logistics: publishLogisticsSchema.optional(),
  selectedTitleCandidateId: nonEmptyString.optional(),
  selectedSellingPointCandidateIds: z.array(nonEmptyString).optional(),
}).strict()

export const planAgentDeliveryInputSchema = z.object({
  products: z.array(agentDeliveryProductInputSchema),
}).strict()

export type AgentDeliveryProductInput = z.infer<typeof agentDeliveryProductInputSchema>

const plannedImageSchema = z.object({
  ...assetSpecSchema.shape,
  slotId: nonEmptyString,
  sequence: positiveInt,
}).strict().superRefine((item, context) => {
  try {
    assertAssetProcessingRoute(item)
  } catch (error) {
    context.addIssue({ code: 'custom', path: ['processingRoute'], message: error instanceof Error ? error.message : String(error) })
  }
})

export const agentDeliveryProductSchema = z.object({
  productId: nonEmptyString,
  categoryId: nonEmptyString,
  categoryProfileVersion: nonEmptyString,
  directionId: nonEmptyString,
  imagePlan: z.object({
    mainCount: z.number().int().nonnegative(),
    detailCount: z.number().int().nonnegative(),
    items: z.array(plannedImageSchema),
  }).strict().superRefine((plan, context) => {
    const mainCount = plan.items.filter((item) => item.kind === 'main').length
    const detailCount = plan.items.filter((item) => item.kind === 'detail').length
    if (plan.mainCount !== mainCount || plan.detailCount !== detailCount) {
      context.addIssue({ code: 'custom', message: 'Image plan counts must match the planned items' })
    }
    const slots = plan.items.map((item) => item.slotId)
    const ids = plan.items.map((item) => item.id)
    const sequences = plan.items.map((item) => item.sequence)
    if (new Set(slots).size !== slots.length || new Set(ids).size !== ids.length) context.addIssue({ code: 'custom', message: 'Image plan slot IDs and asset IDs must be unique' })
    if (new Set(sequences).size !== sequences.length || plan.items.some((item, index) => item.sequence !== index + 1)) {
      context.addIssue({ code: 'custom', message: 'Image plan sequences must be contiguous and unique' })
    }
  }),
  copy: z.object({
    strategy: z.custom<SalesStrategy>((value) => value !== null && typeof value === 'object'),
    selectedTitleCandidateId: nonEmptyString.optional(),
    selectedSellingPointCandidateIds: z.array(nonEmptyString),
  }).strict().superRefine((copy, context) => {
    const strategy = copy.strategy
    if (copy.selectedTitleCandidateId && !strategy.titleCandidates.some((item) => item.id === copy.selectedTitleCandidateId)) {
      context.addIssue({ code: 'custom', path: ['selectedTitleCandidateId'], message: 'Selected title must reference a generated candidate; candidates: ' + strategy.titleCandidates.map((item) => item.id).join(', ') })
    }
    const sellingPointIds = new Set(strategy.sellingPointCandidates.map((item) => item.id))
    if (new Set(copy.selectedSellingPointCandidateIds).size !== copy.selectedSellingPointCandidateIds.length
      || copy.selectedSellingPointCandidateIds.some((id) => !sellingPointIds.has(id))) {
      context.addIssue({ code: 'custom', path: ['selectedSellingPointCandidateIds'], message: 'Selected selling points must reference unique generated candidates; candidates: ' + strategy.sellingPointCandidates.map((item) => item.id).join(', ') })
    }
  }),
  specifications: z.object({
    attributes: z.array(attributeCandidateSchema),
    skus: z.array(skuMetadataSchema),
    skuClassifications: z.array(skuClassificationSchema),
    skuMatrix: skuMatrixSchema.optional(),
    logistics: publishLogisticsSchema.optional(),
  }).strict(),
  skuSourceMap: z.array(z.object({
    skuId: nonEmptyString,
    sourceImageId: nonEmptyString,
    sourceHash: sha256Hex,
  }).strict()),
  publishChecklist: z.object({
    status: z.enum(['passed', 'needs-human', 'failed']),
    checks: z.array(preflightCheckSchema),
  }).strict(),
  generatedAssetIds: z.array(nonEmptyString),
}).strict().superRefine((product, context) => {
  const skuIds = product.specifications.skus.map((sku) => sku.skuId)
  if (new Set(skuIds).size !== skuIds.length || new Set(product.skuSourceMap.map((item) => item.skuId)).size !== product.skuSourceMap.length
    || !sameStrings(skuIds, product.skuSourceMap.map((item) => item.skuId))) {
    context.addIssue({ code: 'custom', path: ['skuSourceMap'], message: 'SKU source mappings must cover every SKU exactly once' })
  }
  if (new Set(product.generatedAssetIds).size !== product.generatedAssetIds.length
    || product.generatedAssetIds.some((id) => !product.imagePlan.items.some((item) => item.id === id))) {
    context.addIssue({ code: 'custom', path: ['generatedAssetIds'], message: 'Generated assets must reference unique planned asset IDs' })
  }
  const aggregate = aggregateChecks(product.publishChecklist.checks)
  if (product.publishChecklist.status !== aggregate) context.addIssue({ code: 'custom', path: ['publishChecklist', 'status'], message: 'Checklist status must be aggregated from its checks' })
})

export const agentDeliveryContractSchema = z.object({
  contractVersion: z.literal(AGENT_DELIVERY_CONTRACT_VERSION),
  createdAt: nonEmptyString,
  platform: z.object({ platform: nonEmptyString, region: nonEmptyString.optional(), language: nonEmptyString.optional() }).strict().optional(),
  products: z.array(agentDeliveryProductSchema),
}).strict().superRefine((delivery, context) => {
  const productIds = delivery.products.map((product) => product.productId)
  if (new Set(productIds).size !== productIds.length) context.addIssue({ code: 'custom', path: ['products'], message: 'Delivery product IDs must be unique' })
  const assetIds = delivery.products.flatMap((product) => product.imagePlan.items.map((item) => item.id))
  if (new Set(assetIds).size !== assetIds.length) context.addIssue({ code: 'custom', path: ['products'], message: 'Delivery asset IDs must be globally unique' })
})

export type AgentDeliveryImagePlanItem = z.infer<typeof plannedImageSchema>
export type AgentDeliveryProduct = z.infer<typeof agentDeliveryProductSchema>
export type AgentDeliveryContract = z.infer<typeof agentDeliveryContractSchema>

export interface AgentDeliverySummary {
  readonly productCount: number
  readonly mainImageCount: number
  readonly detailImageCount: number
  readonly titleCandidateCount: number
  readonly sellingPointCount: number
  readonly skuCount: number
  readonly checklistStatus: 'passed' | 'needs-human' | 'failed'
}

export function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value))
}

function aggregateChecks(checks: readonly PreflightCheck[]): 'passed' | 'needs-human' | 'failed' {
  if (checks.some((check) => check.status === 'failed')) return 'failed'
  if (checks.some((check) => check.status === 'needs-human')) return 'needs-human'
  return 'passed'
}

/** Names each conflict so the session model can tell the user why delivery is blocked. */
function describeSkuConflicts(conflicts: readonly SkuConflict[]): string {
  return conflicts.length === 0 ? '' : ' (' + conflicts.map((item) => item.code + ': ' + item.message).join('; ') + ')'
}

function assetId(productId: string, slotId: string): string {
  return 'asset_' + sha256(AGENT_DELIVERY_CONTRACT_VERSION + ':' + productId + ':' + slotId).slice(0, 20)
}

/** The two identities every planned asset must carry: style ("feel") and direction ("plan"). */
interface PlannedAssetIdentity {
  readonly directionId: string
  readonly styleId: string
}

function rolePlan(
  productId: string,
  primaryImageId: string,
  sourceImageIds: readonly string[],
  profile: CategoryProfile,
  strategy: SalesStrategy,
  identity: PlannedAssetIdentity,
  platform?: PlatformProfile | undefined,
): AssetSpec[] {
  const groupSourceIds = [...new Set(sourceImageIds)]
  if (groupSourceIds.length === 0 || !groupSourceIds.includes(primaryImageId)) {
    throw new Error('Delivery primary image must belong to its product group: ' + productId)
  }
  // The understood primary image represents the main visual; other verified group views
  // remain available for detail slots instead of being forced into main images.
  const supplementarySourceIds = groupSourceIds.filter((id) => id !== primaryImageId)
  const detailSourceIds = supplementarySourceIds.length > 0 ? supplementarySourceIds : [primaryImageId]
  let detailCursor = 0
  const confirmedKeys = [...new Set(strategy.factsUsed.map((fact) => fact.key))]
  const requiredFacts = confirmedKeys.length > 0 ? confirmedKeys : ['image.width', 'image.height']
  const requiredRoles = new Set(profile.publishSchema.requiredAssetRoles)
  const mainSize = platform
    ? platformSize(platform, platform.mainRatios[0] ?? '1:1', 'high')
    : { width: 1440, height: 1440 }
  const portraitRatio = platform?.mainRatios.find((ratio) => ratio !== '1:1')
  const portraitSize = platform
    ? portraitRatio === undefined ? mainSize : platformSize(platform, portraitRatio, 'high')
    : { width: 1440, height: 1920 }
  const canUsePortrait = platform === undefined || portraitRatio !== undefined
  const detailWidth = platform ? Math.max(1440, platform.detailMinWidth) : 1440
  const detailHeight = Math.max(1920, Math.round(detailWidth * 4 / 3))
  const whiteEdge = platform?.whiteBackgroundSize ?? 800
  const mainRoles: string[] = []
  const addMain = (role: string): void => { if (!mainRoles.includes(role)) mainRoles.push(role) }
  addMain('main-square')
  for (const role of profile.mainImageRoles) {
    if (role.startsWith('detail')) continue
    if (role === 'main-portrait' && (confirmedKeys.length >= 2 || requiredRoles.has(role)) && canUsePortrait) addMain(role)
    if (role === 'selling-point' && strategy.sellingPointCandidates.length > 0) addMain(role)
    if (role === 'white-background') {
      const wantsWhite = requiredRoles.has(role) || profile.platformConstraints.some((item) => item.includes('白底'))
      if (wantsWhite && (platform === undefined || platform.whiteBackgroundSize !== undefined || requiredRoles.has(role))) addMain(role)
    }
  }
  for (const role of requiredRoles) if (!role.startsWith('detail')) addMain(role)
  if (mainRoles.length === 0) addMain('main-square')

  const detailCapacity = Math.max(1, profile.detailNarratives.length)
  const detailCount = Math.min(detailCapacity, Math.max(1, 1 + Math.floor(confirmedKeys.length / 4)))
  const detailRoles = ['detail-story']
  if (detailCount >= 2) detailRoles.push('detail-facts')
  for (let index = 3; index <= detailCount; index += 1) detailRoles.push('detail-narrative-' + index)
  for (const role of requiredRoles) if (role.startsWith('detail') && !detailRoles.includes(role)) detailRoles.push(role)

  const allRoles: Array<{ role: string; kind: 'main' | 'detail'; salesTask: string }> = [
    ...mainRoles.map((role) => ({ role, kind: 'main' as const, salesTask: role === 'white-background' ? '输出平台白底候选图' : role === 'selling-point' ? '展示已确认卖点' : '首屏识别商品主体与核心视觉' })),
    ...detailRoles.map((role, index) => ({ role, kind: 'detail' as const, salesTask: (profile.detailNarratives[index] ?? [role]).join('；') || '组织商品详情叙事' })),
  ]
  const items = allRoles.map((item, index) => {
    const slotId = item.kind + '-' + String(index + 1).padStart(2, '0') + '-' + item.role
    const sceneVariant: SceneVariant | undefined = undefined
    const sourceImageId = item.kind === 'detail'
      ? detailSourceIds[detailCursor++ % detailSourceIds.length]!
      : primaryImageId
    const size = item.role === 'white-background'
      ? { width: whiteEdge, height: whiteEdge }
      : item.kind === 'detail'
        ? { width: detailWidth, height: detailHeight }
        : item.role === 'main-portrait' ? portraitSize : mainSize
    const itemSpec = plannedImageSchema.parse({
      id: assetId(productId, slotId), slotId, sequence: index + 1,
      kind: item.kind, role: item.role, salesTask: item.salesTask, width: size.width, height: size.height, sourceImageId,
      requiredFacts, directionId: identity.directionId, styleDirectionId: identity.styleId, priority: index,
      processingRoute: item.role === 'white-background' ? 'white-background-composite' : 'direct-reference-image',
      ...(item.role !== 'white-background' ? { workflowId: 'qwen-image-2.1-direct-v1' } : {}),
      ...(sceneVariant ? { sceneVariant } : {}),
    })
    if (platform) assertPlatformImageFits(platform, itemSpec)
    return itemSpec
  })
  if (platform) {
    const mainCount = items.filter((item) => item.kind === 'main').length
    const detailCountAfterRequiredRoles = items.filter((item) => item.kind === 'detail').length
    if (platform.mainImageMax > 0 && mainCount > platform.mainImageMax) {
      throw new Error('Planned main image count ' + mainCount + ' exceeds the platform maximum ' + platform.mainImageMax + ' after required roles were added')
    }
    if (platform.detailImageMax > 0 && detailCountAfterRequiredRoles > platform.detailImageMax) {
      throw new Error('Planned detail image count ' + detailCountAfterRequiredRoles + ' exceeds the platform maximum ' + platform.detailImageMax + ' after required roles were added')
    }
  }
  return items
}

/**
 * Asset-matrix planner for delivery. Counts come from the caller; the matrix only
 * assigns responsibility, source image, module and layout to each slot. `rolePlan`
 * stays the fallback when no matrix is supplied.
 */
function matrixPlan(input: {
  productId: string
  profile: CategoryProfile
  strategy: SalesStrategy
  identity: PlannedAssetIdentity
  sources: ReadonlyArray<{ id: string; width: number; height: number }>
  config: AssetMatrixConfig
  platform: PlatformProfile
  confirmedFactKeys: readonly string[]
  seed?: number | undefined
  moduleOutline?: readonly ModuleOutlineSlot[] | undefined
  primaryImageId?: string | undefined
}): AssetSpec[] {
  if (input.config.sellingPoint > input.strategy.sellingPointCandidates.length) {
    throw new Error('Selling-point slots exceed the generated selling-point candidates')
  }
  const matrix = planAssetMatrix({
    config: input.config,
    sources: input.sources,
    platform: input.platform,
    confirmedFactKeys: [...new Set(input.confirmedFactKeys)],
    ...(input.seed === undefined ? {} : { seed: input.seed }),
    ...(input.moduleOutline ? { moduleOutline: input.moduleOutline } : {}),
    ...(input.primaryImageId === undefined ? {} : { primaryImageId: input.primaryImageId }),
  })
  const confirmedKeys = [...new Set(input.strategy.factsUsed.map((fact) => fact.key))]
  const requiredFacts = confirmedKeys.length > 0 ? confirmedKeys : ['image.width', 'image.height']
  const mainSize = platformSize(input.platform, input.platform.mainRatios[0] ?? '1:1', 'high')
  // The matrix has no slot category for every platform-mandated role (a listing needs a
  // main-square image whatever the slot counts are). Without this a matrix plan could never
  // reach publish-ready, because the preflight checks the profile's required roles.
  const covered = new Set(matrix.slots.map((slot) => slot.assetRole))
  const extraRoles = input.profile.publishSchema.requiredAssetRoles.filter((role) => !covered.has(role))
  const extraSlots = extraRoles.length === 0 ? [] : extraRoles.map((role, offset) => ({
    index: matrix.slots.length + offset + 1,
    category: role === 'white-background' ? 'white-background' as const : 'other' as const,
    moduleId: MODULE_FOR_REQUIRED_ROLE[role] ?? 'hero' as const,
    assetRole: role,
    sourceImageId: input.primaryImageId ?? matrix.slots[0]?.sourceImageId ?? '',
    layoutId: resolveDetailModule(MODULE_FOR_REQUIRED_ROLE[role] ?? 'hero').defaultLayoutId,
    rationale: '平台必需素材角色：' + role,
  }))
  const planned = [...matrix.slots, ...extraSlots].map((slot, index) => ({ ...slot, index: index + 1 }))
  const plannedMainCount = planned.filter((slot) => slot.category === 'white-background'
    || slot.category === 'selling-point'
    || slot.assetRole === 'main-square'
    || slot.assetRole === 'main-portrait'
    || slot.assetRole === 'selling-point').length
  const plannedDetailCount = planned.length - plannedMainCount
  if (input.platform.mainImageMax > 0 && plannedMainCount > input.platform.mainImageMax) {
    throw new Error('Planned main image count ' + plannedMainCount + ' exceeds the platform maximum ' + input.platform.mainImageMax + ' after required roles were added')
  }
  if (input.platform.detailImageMax > 0 && plannedDetailCount > input.platform.detailImageMax) {
    throw new Error('Planned detail image count ' + plannedDetailCount + ' exceeds the platform maximum ' + input.platform.detailImageMax + ' after required roles were added')
  }
  const detailWidth = Math.max(1440, input.platform.detailMinWidth)
  const detailHeight = Math.max(1920, Math.round(detailWidth * 4 / 3))
  return planned.map((slot, index) => {
    const kind: 'main' | 'detail' = slot.category === 'white-background' || slot.category === 'selling-point' ? 'main' : slot.assetRole === 'main-square' || slot.assetRole === 'main-portrait' || slot.assetRole === 'selling-point' ? 'main' : 'detail'
    const whiteEdge = input.platform.whiteBackgroundSize ?? 800
    const width = slot.category === 'white-background' ? whiteEdge : kind === 'main' ? mainSize.width : detailWidth
    const height = slot.category === 'white-background' ? whiteEdge : kind === 'main' ? mainSize.height : detailHeight
    const sceneVariant: SceneVariant | undefined = undefined
    const slotId = kind + '-' + String(slot.index).padStart(2, '0') + '-' + slot.assetRole
    const item = plannedImageSchema.parse({
      id: assetId(input.productId, slotId), slotId, sequence: slot.index,
      kind, role: slot.assetRole, salesTask: slot.rationale, width, height, sourceImageId: slot.sourceImageId,
      requiredFacts, directionId: input.identity.directionId, styleDirectionId: input.identity.styleId,
      moduleId: slot.moduleId, layoutId: slot.layoutId, priority: index,
      processingRoute: slot.assetRole === 'white-background' ? 'white-background-composite' : 'direct-reference-image',
      ...(slot.assetRole !== 'white-background' ? { workflowId: 'qwen-image-2.1-direct-v1' } : {}),
      ...(sceneVariant ? { sceneVariant } : {}),
    })
    assertPlatformImageFits(input.platform, item)
    return item
  })
}

export function mergeDeliveryFacts(observed: readonly ProductFacts['facts'][number][], supplied: readonly ProductFacts['facts'][number][]): ProductFacts['facts'] {
  const values = new Map<string, ProductFacts['facts'][number]>()
  for (const fact of [...observed, ...supplied]) {
    const previous = values.get(fact.key)
    if (previous && previous.value !== fact.value) throw new Error('Conflicting delivery facts for key: ' + fact.key)
    values.set(fact.key, fact)
  }
  return [...values.values()]
}

function baseChecks(input: {
  profile: CategoryProfile
  strategy: SalesStrategy
  selectedTitleCandidateId?: string | undefined
  attributes: AttributeCandidate[]
  skus: SkuMetadata[]
  classifications: SkuClassification[]
  logistics?: PublishLogistics | undefined
}): PreflightCheck[] {
  const checks: PreflightCheck[] = []
  checks.push(input.selectedTitleCandidateId
    ? { code: 'title.selected', status: 'passed', message: '标题候选已明确选择', field: 'title' }
    : { code: 'title.selected', status: 'needs-human', message: '标题候选已生成，但发布前仍需人工选择', field: 'title' })
  const confirmed = new Map(input.attributes.filter((item) => item.status === 'confirmed').map((item) => [item.key, item.confirmedValue ?? item.value]))
  // The publish preflight requires every non-deprecated important attribute, so the signed
  // checklist must ask for the same set: a plan signed without one can never become
  // publish-ready, and the signed plan cannot be corrected afterwards.
  for (const definition of input.profile.publishSchema.importantAttributes.filter((item) => !item.deprecated)) {
    const value = confirmed.get(definition.key)
    checks.push(value !== undefined
      ? { code: 'attribute.' + definition.key, status: 'passed', message: definition.label + '已确认', field: definition.key }
      : { code: 'attribute.' + definition.key, status: 'needs-human', message: definition.label + '需要用户确认', field: definition.key })
  }
  if (input.profile.publishSchema.skuClassification.required && input.skus.length === 0) {
    checks.push({ code: 'sku.required', status: 'needs-human', message: '该商品需要 SKU 规格与上传图片映射', field: 'skus' })
  }
  for (const issue of getSkuClassificationIssues(input.profile, input.classifications)) {
    checks.push({ code: 'sku.classification.' + issue.code, status: issue.status, message: issue.message, skuId: issue.skuId })
  }
  for (const field of input.profile.publishSchema.requiredLogisticsFields) {
    const value = input.logistics?.[field as keyof PublishLogistics]
    checks.push(typeof value === 'string' && value.trim().length > 0
      ? { code: 'logistics.' + field, status: 'passed', message: field + '已填写', field }
      : { code: 'logistics.' + field, status: 'needs-human', message: field + '需要用户确认', field })
  }
  for (const role of input.profile.publishSchema.requiredAssetRoles) {
    checks.push({ code: 'asset.role.' + role, status: 'needs-human', message: role + '尚未完成生成与审核', field: 'assets' })
  }
  return checks
}

export interface BuildAgentDeliveryInput {
  readonly createdAt: string
  readonly groups: ReadonlyArray<{ readonly productId: string; readonly sourceImageIds: readonly string[]; readonly primaryImageId: string }>
  readonly sourceImages: ReadonlyArray<{ readonly id: string; readonly path: string; readonly hash: string; readonly width?: number | undefined; readonly height?: number | undefined }>
  readonly productAnalyses: readonly ProductFacts[]
  readonly categoryProfile: CategoryProfile
  readonly selectedDirections: Readonly<Record<string, { readonly candidateId?: string | undefined }>>
  readonly skuPlans?: Readonly<Record<string, SkuPlan>> | undefined
  readonly productInputs?: readonly AgentDeliveryProductInput[]
  /** Explicit user style choice. Wins over the selected direction's style. */
  readonly preferredStyleId?: string | undefined
  /** Per-product direction candidates, used to resolve direction and style identity. */
  readonly directionCandidates?: Readonly<Record<string, readonly DirectionCandidate[]>> | undefined
  /** When supplied, the asset matrix plans slots; otherwise `rolePlan` remains the fallback. */
  readonly assetMatrix?: AssetMatrixConfig | undefined
  readonly platform?: PlatformProfile | undefined
  readonly seed?: number | undefined
  /** Per-product validated copy plans produced by `planSalesCopy`; absent products use the deterministic template. */
  readonly copyPlans?: Readonly<Record<string, SalesCopyPlan>> | undefined
  /** Per-product validated AI module outlines; absent products use the deterministic matrix rotation. */
  readonly modulePlans?: Readonly<Record<string, readonly ModuleOutlineSlot[]>> | undefined
}

export function buildAgentDeliveryContract(input: BuildAgentDeliveryInput): AgentDeliveryContract {
  const inputs = new Map((input.productInputs ?? []).map((item) => [item.productId, item]))
  if (inputs.size !== (input.productInputs ?? []).length) throw new Error('Delivery product inputs must be unique')
  if (input.productInputs && !sameStrings(input.groups.map((group) => group.productId), input.productInputs.map((item) => item.productId))) {
    throw new Error('Delivery product inputs must cover exactly the task product groups')
  }
  const products = input.groups.map((group): AgentDeliveryProduct => {
    const analysis = input.productAnalyses.find((item) => item.productId === group.productId)
    const directionId = input.selectedDirections[group.productId]?.candidateId
    if (!analysis || !directionId) throw new Error('Every delivery product requires analysis and a selected direction: ' + group.productId)
    // The selected ticket id is not a direction id: resolve the candidate to the
    // semantic direction and to the style it draws from. An explicit user style wins.
    const selectedCandidate = input.directionCandidates?.[group.productId]?.find((candidate) => candidate.id === directionId)
    const identity: PlannedAssetIdentity = {
      directionId: selectedCandidate?.directionId ?? directionId,
      styleId: resolveStyle(input.preferredStyleId ?? selectedCandidate?.styleId, { categoryId: input.categoryProfile.categoryId }).id,
    }
    const suppliedInput = inputs.get(group.productId)
    const productInput = suppliedInput ? { ...suppliedInput, selectedSellingPointCandidateIds: suppliedInput.selectedSellingPointCandidateIds ?? [] } : { productId: group.productId, selectedSellingPointCandidateIds: [] }
    const userFacts = productInput.userFacts ?? []
    const facts = mergeDeliveryFacts(analysis.facts, userFacts)
    const groupImages = group.sourceImageIds.map((id) => input.sourceImages.find((image) => image.id === id))
    if (groupImages.some((image) => !image)) throw new Error('Delivery source image does not belong to product group: ' + group.productId)
    if (!group.sourceImageIds.includes(group.primaryImageId)) throw new Error('Delivery primary image does not belong to product group: ' + group.productId)
    const skuPlan = input.skuPlans?.[group.productId]
    let skus: SkuMetadata[]
    let classifications: SkuClassification[]
    let skuSourceMap: Array<{ skuId: string; sourceImageId: string; sourceHash: string }>
    let skuMatrix: SkuPlan['matrix'] | undefined
    if (skuPlan) {
      if ((productInput.skus?.length ?? 0) > 0 || (productInput.skuClassificationDecisions?.length ?? 0) > 0) {
        throw new Error('Delivery cannot bypass confirmed SKU plans with inline SKU input: ' + group.productId)
      }
      const conflicts = validateSkuPlan(skuPlan, input.categoryProfile, groupImages as Array<{ id: string; path: string; hash: string; width: number; height: number }>)
      if (skuPlan.status !== 'confirmed' || conflicts.length > 0) throw new Error('Delivery requires a zero-conflict confirmed SKU plan: ' + group.productId + describeSkuConflicts(conflicts))
      const sourceById = new Map(input.sourceImages.map((image) => [image.id, image]))
      skus = skuPlan.records.map((record) => {
        const source = sourceById.get(record.sourceImageId)
        if (!source) throw new Error('Confirmed SKU source image is missing: ' + record.skuId)
        return { skuId: record.skuId, name: record.name, specs: { ...record.specs }, imagePath: source.path }
      })
      classifications = buildSkuClassifications({
        categoryProfile: input.categoryProfile,
        skuMetadata: skus,
        decisions: skuPlan.records.map((record) => ({
          skuId: record.skuId,
          categoryId: record.categoryId,
          attributeValues: record.attributeValues,
        })),
      })
      skuSourceMap = skuPlan.records.map((record) => ({ skuId: record.skuId, sourceImageId: record.sourceImageId, sourceHash: record.sourceHash }))
      skuMatrix = skuPlan.matrix
    } else {
      skus = productInput.skus ?? []
      classifications = buildSkuClassifications({ categoryProfile: input.categoryProfile, skuMetadata: skus, decisions: productInput.skuClassificationDecisions ?? [] })
      skuSourceMap = skus.map((sku) => {
        const source = groupImages.find((image) => image?.path === sku.imagePath)
        if (!source) throw new Error('SKU image must reference an uploaded image in the same product group: ' + sku.skuId)
        return { skuId: sku.skuId, sourceImageId: source.id, sourceHash: source.hash }
      })
    }
    const mergedAnalysis: ProductFacts = { ...analysis, facts, skuMetadata: skus }
    const strategy = buildSalesStrategy(mergedAnalysis, input.categoryProfile, input.copyPlans?.[group.productId])
    const candidates = buildAttributeCandidates({ categoryProfile: input.categoryProfile, productFacts: mergedAnalysis })
    const attributes = confirmAttributes(candidates, productInput.attributeDecisions ?? [])
    let items: AssetSpec[]
    if (input.assetMatrix) {
      if (!input.platform) throw new Error('Asset matrix planning requires an explicit platform profile')
      const matrixSources = groupImages.map((image) => {
        if (!image || !image.width || !image.height) throw new Error('Asset matrix requires verified source dimensions: ' + group.productId)
        return { id: image.id, width: image.width, height: image.height }
      })
    items = matrixPlan({
      productId: group.productId, profile: input.categoryProfile, strategy, identity,
      sources: matrixSources, config: input.assetMatrix, platform: input.platform,
      confirmedFactKeys: [
        ...strategy.factsUsed.map((fact) => fact.key),
        ...(skus.length > 0 ? ['sku'] : []),
        ...skus.flatMap((sku) => Object.keys(sku.specs)),
      ],
      ...(input.seed === undefined ? {} : { seed: input.seed }),
      ...(input.modulePlans?.[group.productId] ? { moduleOutline: input.modulePlans[group.productId] } : {}),
      primaryImageId: group.primaryImageId,
    })
    } else {
      items = rolePlan(group.productId, group.primaryImageId, group.sourceImageIds, input.categoryProfile, strategy, identity, input.platform)
    }
    const checks = baseChecks({
      profile: input.categoryProfile, strategy, selectedTitleCandidateId: productInput.selectedTitleCandidateId,
      attributes, skus, classifications, logistics: productInput.logistics,
    })
    const checklist = { status: aggregateChecks(checks), checks }
    return agentDeliveryProductSchema.parse({
      productId: group.productId, categoryId: input.categoryProfile.categoryId, categoryProfileVersion: input.categoryProfile.version,
      directionId,
      imagePlan: { mainCount: items.filter((item) => item.kind === 'main').length, detailCount: items.filter((item) => item.kind === 'detail').length, items },
      copy: { strategy, ...(productInput.selectedTitleCandidateId ? { selectedTitleCandidateId: productInput.selectedTitleCandidateId } : {}), selectedSellingPointCandidateIds: productInput.selectedSellingPointCandidateIds },
      specifications: { attributes, skus, skuClassifications: classifications, ...(skuMatrix ? { skuMatrix } : {}), ...(productInput.logistics ? { logistics: productInput.logistics } : {}) },
      skuSourceMap, publishChecklist: checklist, generatedAssetIds: [],
    })
  })
  return agentDeliveryContractSchema.parse({
    contractVersion: AGENT_DELIVERY_CONTRACT_VERSION,
    createdAt: input.createdAt,
    ...(input.platform ? { platform: {
      platform: input.platform.platform,
      region: input.platform.region,
      language: input.platform.language,
    } } : {}),
    products,
  })
}

export function assertAgentDeliveryMatchesState(delivery: AgentDeliveryContract | undefined, input: {
  readonly groups: ReadonlyArray<{ readonly productId: string; readonly sourceImageIds: readonly string[] }>
  readonly sourceImages: ReadonlyArray<{ readonly id: string; readonly path: string; readonly hash: string; readonly width: number; readonly height: number }>
  readonly selectedDirections: Readonly<Record<string, { readonly candidateId?: string | undefined }>>
  readonly categoryProfile?: CategoryProfile | undefined
  readonly skuPlans?: Readonly<Record<string, SkuPlan>> | undefined
}): void {
  if (!delivery) return
  const parsed = agentDeliveryContractSchema.parse(delivery)
  if (!sameStrings(parsed.products.map((item) => item.productId), input.groups.map((item) => item.productId))) throw new Error('Delivery products must match the task groups exactly')
  for (const group of input.groups) {
    const product = parsed.products.find((item) => item.productId === group.productId)!
    if (product.directionId !== input.selectedDirections[group.productId]?.candidateId) throw new Error('Delivery direction must match the selected direction: ' + group.productId)
    for (const item of product.imagePlan.items) {
      if (!group.sourceImageIds.includes(item.sourceImageId)) throw new Error('Delivery planned source image is outside its product group: ' + item.id)
    }
    for (const mapping of product.skuSourceMap) {
      if (!group.sourceImageIds.includes(mapping.sourceImageId)) throw new Error('Delivery SKU source image is outside its product group: ' + mapping.skuId)
      const source = input.sourceImages.find((image) => image.id === mapping.sourceImageId)
      if (!source || source.hash !== mapping.sourceHash) throw new Error('Delivery SKU source hash does not match the task: ' + mapping.skuId)
    }
    const skuPlan = input.skuPlans?.[group.productId]
    if (skuPlan) {
      if (!input.categoryProfile) throw new Error('Delivery SKU validation requires the category profile')
      const sources = input.sourceImages.filter((image) => group.sourceImageIds.includes(image.id))
      const conflicts = validateSkuPlan(skuPlan, input.categoryProfile, sources)
      if (skuPlan.status !== 'confirmed' || conflicts.length > 0) throw new Error('Delivery SKU plan is not confirmed or has conflicts: ' + group.productId + describeSkuConflicts(conflicts))
      const expectedSkus = skuPlan.records.map((record) => {
        const source = sources.find((image) => image.id === record.sourceImageId)
        if (!source) throw new Error('Confirmed SKU source image is missing: ' + record.skuId)
        return { skuId: record.skuId, name: record.name, specs: record.specs, imagePath: source.path }
      })
      if (canonicalJson(product.specifications.skus) !== canonicalJson(expectedSkus)) throw new Error('Delivery SKUs do not match the confirmed plan: ' + group.productId)
      const expectedClassifications = buildSkuClassifications({
        categoryProfile: input.categoryProfile,
        skuMetadata: expectedSkus,
        decisions: skuPlan.records.map((record) => ({ skuId: record.skuId, categoryId: record.categoryId, attributeValues: record.attributeValues })),
      })
      if (canonicalJson(product.specifications.skuClassifications) !== canonicalJson(expectedClassifications)) {
        throw new Error('Delivery SKU classifications do not match the confirmed plan: ' + group.productId)
      }
      if (canonicalJson(product.skuSourceMap) !== canonicalJson(skuPlan.records.map((record) => ({ skuId: record.skuId, sourceImageId: record.sourceImageId, sourceHash: record.sourceHash })))) {
        throw new Error('Delivery SKU source map does not match the confirmed plan: ' + group.productId)
      }
      if (!product.specifications.skuMatrix || canonicalJson(product.specifications.skuMatrix) !== canonicalJson(skuPlan.matrix)) {
        throw new Error('Delivery SKU matrix does not match the confirmed plan: ' + group.productId)
      }
    }
  }
}

export function assertAgentAssetsMatchDelivery(delivery: AgentDeliveryContract | undefined, assets: readonly { readonly assetId: string; readonly productId: string }[]): void {
  if (!delivery) return
  const expected = delivery.products.flatMap((product) => product.imagePlan.items.map((item) => ({ assetId: item.id, productId: product.productId })))
  if (!sameStrings(expected.map((item) => item.assetId), assets.map((item) => item.assetId))) throw new Error('Produced assets must cover the signed delivery image plan exactly')
  for (const asset of assets) if (expected.find((item) => item.assetId === asset.assetId)?.productId !== asset.productId) throw new Error('Produced asset product does not match the delivery plan: ' + asset.assetId)
}

/**
 * Checks a person must settle before the plan is signed. The signed plan is immutable, so
 * these can never be resolved afterwards; asset-role checks are excluded because production
 * and review settle them later.
 */
export function unresolvedProductChecks(product: AgentDeliveryProduct): PreflightCheck[] {
  return product.publishChecklist.checks.filter((check) => check.status !== 'passed' && !check.code.startsWith('asset.role.'))
}

export function unresolvedDeliveryChecks(delivery: AgentDeliveryContract): PreflightCheck[] {
  return delivery.products.flatMap(unresolvedProductChecks)
}

export function bindAgentDeliveryAssets(delivery: AgentDeliveryContract | undefined, assets: readonly { readonly assetId: string; readonly productId: string }[], reviewStatus: 'not-started' | 'passed' | 'failed' | 'needs-human'): AgentDeliveryContract | undefined {
  if (!delivery) return delivery
  const parsed = agentDeliveryContractSchema.parse(delivery)
  return agentDeliveryContractSchema.parse({
    ...parsed,
    products: parsed.products.map((product) => {
      const generatedAssetIds = assets.filter((asset) => asset.productId === product.productId).map((asset) => asset.assetId)
      const checks = product.publishChecklist.checks.flatMap((check): PreflightCheck[] => {
        if (!check.code.startsWith('asset.role.')) return [check]
        const role = check.code.slice('asset.role.'.length)
        if (!product.imagePlan.items.some((item) => item.role === role)) return []
        const covered = product.imagePlan.items.filter((item) => item.role === role).every((item) => generatedAssetIds.includes(item.id))
        if (!covered) return [{ code: check.code, status: 'needs-human', message: role + '尚未完成生成', field: 'assets' }]
        return [{ code: check.code, status: reviewStatus === 'passed' ? 'passed' : reviewStatus === 'failed' ? 'failed' : 'needs-human', message: role + (reviewStatus === 'passed' ? '已生成并通过审核' : reviewStatus === 'failed' ? '审核未通过' : '等待审核'), field: 'assets' }]
      })
      return { ...product, generatedAssetIds, publishChecklist: { status: aggregateChecks(checks), checks } }
    }),
  })
}

export function summarizeAgentDelivery(delivery: AgentDeliveryContract | undefined): AgentDeliverySummary | undefined {
  if (!delivery) return undefined
  const products = delivery.products
  const checks = products.flatMap((product) => product.publishChecklist.checks)
  return {
    productCount: products.length,
    mainImageCount: products.reduce((total, product) => total + product.imagePlan.mainCount, 0),
    detailImageCount: products.reduce((total, product) => total + product.imagePlan.detailCount, 0),
    titleCandidateCount: products.reduce((total, product) => total + product.copy.strategy.titleCandidates.length, 0),
    sellingPointCount: products.reduce((total, product) => total + product.copy.strategy.sellingPointCandidates.length, 0),
    skuCount: products.reduce((total, product) => total + product.specifications.skus.length, 0),
    checklistStatus: aggregateChecks(checks),
  }
}

export function agentDeliveryHash(delivery: AgentDeliveryContract): string {
  return sha256(canonicalJson(delivery))
}
