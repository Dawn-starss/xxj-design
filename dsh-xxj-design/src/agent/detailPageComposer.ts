import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import { composeDetailPage, type DetailPageSection } from '../render/detailPage.ts'
import { agentDeliveryHash, type AgentDeliveryContract } from './delivery.ts'
import { moduleForAssetRole, resolveDetailModule } from '../strategy/detailModules.ts'
import { resolvePlatformProfile, textSafeArea, type PlatformProfile, type PlatformProfileQuery } from '../strategy/platformProfile.ts'
import { resolveStyle } from '../strategy/styles.ts'
import { getLayout } from '../strategy/layouts.ts'
import type { AgentAssetReference, AgentTaskState } from './interaction.ts'

export interface DetailPageSectionPlan extends DetailPageSection {
  readonly assetId: string
  readonly assetHash: string
  readonly role: string
  readonly moduleId: string
}

export interface DetailPageEvidence {
  readonly schemaVersion: 1
  readonly taskId: string
  readonly productId: string
  readonly deliveryHash: string
  readonly platform: PlatformProfile['platform']
  readonly region: PlatformProfile['region']
  readonly language: PlatformProfile['language']
  readonly styleId: string
  readonly width: number
  readonly height: number
  readonly outputPath: string
  readonly outputHash: string
  readonly sections: readonly {
    readonly assetId: string
    readonly assetHash: string
    readonly role: string
    readonly moduleId: string
    readonly layoutId: string
    readonly height: number
  }[]
  readonly createdAt: string
}

export interface ComposeAgentDetailPageOptions {
  readonly platform: PlatformProfileQuery
  readonly styleId?: string | undefined
  readonly outputPath: string
  readonly now?: (() => string) | undefined
  /** Optional explicit section order, as asset ids. Unlisted assets are appended in plan order. */
  readonly sectionOrder?: readonly string[] | undefined
}

const ROLE_LAYOUT: Readonly<Record<string, string>> = {
  'main-square': 'hero-centered',
  'main-portrait': 'hero-centered',
  'selling-point': 'point-left-copy',
  'detail-story': 'scene-full-bleed',
  'detail-facts': 'detail-callout',
}

function layoutForRole(role: string): string {
  if (ROLE_LAYOUT[role]) return ROLE_LAYOUT[role]!
  if (role.startsWith('detail-narrative')) return 'detail-callout'
  return 'scene-full-bleed'
}

function moduleLabelFor(kind: string): string {
  const labels: Record<string, string> = { search: '商品主图', conversion: '商品展示', differentiation: '商品详情', conservative: '商品展示' }
  return labels[kind] ?? '商品展示'
}

function truncate(value: string, max: number): string {
  const chars = [...value]
  return chars.length <= max ? value : chars.slice(0, max).join('') + '…'
}

function factLine(key: string, value: string): string {
  const labels: Record<string, string> = {
    material: '材质',
    size: '尺寸',
    color: '颜色',
    audience: '适用人群',
    usage: '用途',
    product_type: '商品类型',
  }
  return (labels[key] ?? key) + '：' + value
}

/** Verifies an asset still matches the hash recorded in task state. */
async function verifyAsset(asset: AgentAssetReference): Promise<void> {
  const bytes = await readFile(asset.path)
  const actual = sha256(bytes)
  if (actual !== asset.hash) {
    throw new Error('Detail page asset hash does not match task state: ' + asset.assetId)
  }
}

/**
 * Builds the long-page section plan from a frozen delivery contract and verified assets.
 * Every section maps back to one reviewed asset and one registered detail module.
 */
export function planDetailPageSections(state: AgentTaskState, productId: string): DetailPageSectionPlan[] {
  if (state.review.status !== 'passed') throw new Error('Detail page composition requires a passed review')
  const delivery = state.delivery
  if (!delivery) throw new Error('Detail page composition requires a frozen delivery plan')
  const product = delivery.products.find((item) => item.productId === productId)
  if (!product) throw new Error('Unknown delivery product: ' + productId)
  const analysis = state.productAnalyses.find((item) => item.productId === productId)
  if (!analysis) throw new Error('Missing product analysis for ' + productId)

  const assets = state.assets.filter((asset) => asset.productId === productId)
  if (assets.length === 0) throw new Error('Detail page composition requires produced assets for ' + productId)

  const strategy = product.copy.strategy
  const titleCandidate = product.copy.selectedTitleCandidateId
    ? strategy.titleCandidates.find((item) => item.id === product.copy.selectedTitleCandidateId)
    : strategy.titleCandidates[0]
  // Neutral placeholders must not become a page headline; fall back to the module label.
  const candidateTitle = titleCandidate?.text?.trim()
  // A frozen delivery may predate the sales-strategy fix and still contain an internal
  // category id as its title. The composer must never surface that identifier.
  const categoryId = state.categoryProfile?.categoryId
  const categoryLeaf = categoryId?.split('/').filter(Boolean).at(-1)
  const isInternalCategoryTitle = Boolean(candidateTitle && (candidateTitle === categoryId || candidateTitle === categoryLeaf))
  const title = candidateTitle && candidateTitle !== '商品' && !isInternalCategoryTitle
    ? truncate(candidateTitle, 34)
    : truncate(moduleLabelFor(titleCandidate?.kind ?? 'hero'), 24)
  const selectedPointIds = new Set(product.copy.selectedSellingPointCandidateIds)
  const sellingPoints = strategy.sellingPointCandidates
    .filter((item) => selectedPointIds.size === 0 || selectedPointIds.has(item.id))
    .slice(0, 4)
  const confirmedFacts = analysis.facts.filter((fact) => fact.source !== 'image' || fact.confidence === 'high')

  const specTable: Array<[string, string]> = []
  for (const fact of confirmedFacts) {
    if (['material', 'size', 'color', 'audience', 'usage'].includes(fact.key) && fact.value.trim().length > 0) {
      specTable.push([factLine(fact.key, '').replace('：', ''), truncate(fact.value, 40)])
    }
  }
  for (const sku of product.specifications.skus ?? []) {
    for (const [key, value] of Object.entries(sku.specs ?? {})) {
      if (!specTable.some(([label]) => label === key)) specTable.push([key, truncate(String(value), 40)])
    }
  }

  const items = product.imagePlan.items
  const ordered = items.slice().sort((left, right) => left.sequence - right.sequence)
  const sections: DetailPageSectionPlan[] = []
  let heroUsed = false

  for (const item of ordered) {
    // A white-background plate is a compliance asset, not a content section.
    if (item.role === 'white-background') continue
    const asset = assets.find((candidate) => candidate.assetId === item.id)
    if (!asset) throw new Error('Planned asset has not been produced: ' + item.id)
    if (asset.hash.length !== 64) throw new Error('Asset hash is malformed: ' + item.id)
    // Planned assets may carry an explicit module and layout from the asset matrix;
    // fall back to role-derived planning for legacy deliveries without them.
    const module = item.moduleId ? resolveDetailModule(item.moduleId) : moduleForAssetRole(item.role)
    const moduleId = module?.id ?? 'hero'
    // Only implemented modules may render; unknown detail roles fail closed.
    if (item.role !== 'white-background') resolveDetailModule(moduleId)

    let layoutId = item.layoutId && getLayout(item.layoutId) ? item.layoutId : layoutForRole(item.role)
    if (item.role === 'detail-facts' && specTable.length >= 3) layoutId = 'spec-table-two-column'
    if (!getLayout(layoutId)) throw new Error('Missing layout template: ' + layoutId)

    let sectionTitle = title
    let sectionSubtitle: string | undefined
    let bullets: string[] = []

    if (item.role === 'main-square' || item.role === 'main-portrait') {
      if (heroUsed) {
        sectionTitle = truncate(module?.label ?? '商品展示', 24)
        bullets = sellingPoints.slice(0, 2).map((point) => point.headline)
      } else {
        heroUsed = true
        sectionSubtitle = sellingPoints[0]?.headline
        bullets = sellingPoints.slice(1, 3).map((point) => point.headline)
      }
    } else if (item.role === 'selling-point') {
      const point = sellingPoints[sections.filter((entry) => entry.role === 'selling-point').length] ?? sellingPoints[0]
      sectionTitle = truncate(point?.headline ?? module?.label ?? '核心卖点', 26)
      bullets = point ? [truncate(point.body, 60)] : []
      sectionSubtitle = undefined
    } else if (item.role === 'detail-facts') {
      sectionTitle = truncate(module?.label ?? '商品细节', 20)
      bullets = specTable.length >= 3 ? [] : sellingPoints.slice(0, 2).map((point) => truncate(point.body, 50))
      sectionSubtitle = specTable.length >= 3 ? undefined : undefined
    } else {
      sectionTitle = truncate(module?.label ?? '使用场景', 20)
      bullets = sellingPoints.slice(0, 2).map((point) => truncate(point.body, 50))
    }

    sections.push({
      assetId: asset.assetId,
      assetHash: asset.hash,
      role: item.role,
      moduleId,
      assetPath: asset.path,
      layoutId,
      title: sectionTitle,
      ...(sectionSubtitle === undefined ? {} : { subtitle: sectionSubtitle }),
      ...(bullets.length > 0 ? { bullets } : {}),
      ...(layoutId === 'spec-table-two-column' && specTable.length > 0 ? { table: specTable, heightRatio: 0.95 } : {}),
    })
  }

  if (sections.length === 0) throw new Error('Detail page section plan is empty')
  return sections
}

/**
 * Composes the delivered assets into one long detail page and returns verifiable evidence.
 * Fails closed on review status, asset hashes, platform limits and total height.
 */
export async function composeAgentDetailPage(
  state: AgentTaskState,
  productId: string,
  options: ComposeAgentDetailPageOptions,
): Promise<DetailPageEvidence> {
  const profile = resolvePlatformProfile(options.platform)
  const style = resolveStyle(options.styleId)
  const planned = planDetailPageSections(state, productId)
  for (const section of planned) {
    await verifyAsset({ assetId: section.assetId, productId, role: section.role, path: section.assetPath, hash: section.assetHash, width: 0, height: 0 })
  }

  const order = options.sectionOrder
  const sections = order === undefined || order.length === 0
    ? planned
    : [
      ...order.map((assetId) => {
        const found = planned.find((entry) => entry.assetId === assetId)
        if (!found) throw new Error('sectionOrder references an unknown asset: ' + assetId)
        return found
      }),
      ...planned.filter((entry) => !order.includes(entry.assetId)),
    ]

  const width = Math.max(profile.detailMinWidth, profile.mainMinEdge)
  const safe = textSafeArea(profile, width, width)
  const result = await composeDetailPage({
    outputPath: options.outputPath,
    width,
    maxHeight: profile.longPageMaxHeight,
    sections,
    safeMargin: profile.textSafeMargin,
    minTitleFontSize: profile.minTitleFontSize,
    minBodyFontSize: profile.minBodyFontSize,
    accentColor: style.palette[style.palette.length - 1] ?? '#202124',
    textColor: '#1F2328',
  })
  if (safe.width <= 0) throw new Error('Platform text safe area is empty')

  const bytes = await readFile(result.outputPath)
  const outputHash = sha256(bytes)
  const createdAt = options.now?.() ?? new Date().toISOString()
  const stateBytes = Buffer.from(stableJson({
    taskId: state.taskId,
    productId,
    deliveryHash: agentDeliveryHash(state.delivery as AgentDeliveryContract),
    sections: sections.map((section) => ({ assetId: section.assetId, assetHash: section.assetHash, layoutId: section.layoutId })),
    width: result.width,
    height: result.height,
    outputHash,
    createdAt,
  }), 'utf8')
  if (stateBytes.length === 0) throw new Error('Detail page evidence is empty')

  return {
    schemaVersion: 1,
    taskId: state.taskId,
    productId,
    deliveryHash: agentDeliveryHash(state.delivery as AgentDeliveryContract),
    platform: profile.platform,
    region: profile.region,
    language: profile.language,
    styleId: style.id,
    width: result.width,
    height: result.height,
    outputPath: result.outputPath,
    outputHash,
    sections: sections.map((section, index) => ({
      assetId: section.assetId,
      assetHash: section.assetHash,
      role: section.role,
      moduleId: section.moduleId,
      layoutId: section.layoutId,
      height: result.sectionHeights[index] ?? 0,
    })),
    createdAt,
  }
}

/** Default detail page path for a task, kept inside the caller-provided root. */
export function defaultDetailPagePath(root: string, productId: string): string {
  return join(root, productId + '-detail-page.png')
}
