import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { isConfirmedFact } from '../core/facts.ts'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import { inspectImageBytes } from '../image-runtime/index.ts'
import { composeDetailPage, type DetailPageSection } from '../render/detailPage.ts'
import { agentDeliveryHash, type AgentDeliveryContract, type AgentDeliveryProduct } from './delivery.ts'
import { moduleForAssetRole, resolveDetailModule, checkModuleReadiness } from '../strategy/detailModules.ts'
import { resolvePlatformProfile, textSafeArea, type PlatformProfile, type PlatformProfileQuery } from '../strategy/platformProfile.ts'
import { resolveStyle } from '../strategy/styles.ts'
import { assertLayoutCoversContent, resolveLayout } from '../strategy/layouts.ts'
import type { AgentAssetReference, AgentTaskState } from './interaction.ts'

const nonEmptyString = z.string().trim().min(1)
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)
const positiveInt = z.number().int().positive()
const nonNegativeInt = z.number().int().nonnegative()

export const detailPageSectionFactSchema = z.object({
  key: nonEmptyString,
  value: nonEmptyString,
  /** Provenance: analysis source (user/image), merged delivery 'user', or 'sku'. */
  source: nonEmptyString,
  evidenceRefs: z.array(nonEmptyString),
}).strict()
export type DetailPageSectionFact = z.infer<typeof detailPageSectionFactSchema>

export const detailPageSlotRectSchema = z.object({
  x: nonNegativeInt,
  y: nonNegativeInt,
  width: positiveInt,
  height: positiveInt,
}).strict()

export const detailPageSectionImageSchema = z.object({
  fit: z.enum(['contain', 'cover']),
  sourceWidth: positiveInt,
  sourceHeight: positiveInt,
  renderedWidth: positiveInt,
  renderedHeight: positiveInt,
  left: nonNegativeInt,
  top: nonNegativeInt,
  slot: detailPageSlotRectSchema,
  crop: detailPageSlotRectSchema.nullable(),
}).strict()
export type DetailPageSectionImageEvidence = z.infer<typeof detailPageSectionImageSchema>

export const detailPageSectionEvidenceSchema = z.object({
  order: positiveInt,
  assetId: nonEmptyString,
  assetHash: sha256Hex,
  role: nonEmptyString,
  moduleId: nonEmptyString,
  layoutId: nonEmptyString,
  height: positiveInt,
  top: nonNegativeInt,
  contentHash: sha256Hex,
  facts: z.array(detailPageSectionFactSchema),
  factHash: sha256Hex,
  image: detailPageSectionImageSchema.optional(),
}).strict()

export const detailPageLayoutEvidenceSchema = z.object({
  margin: nonNegativeInt,
  gap: nonNegativeInt,
  titleFontSize: positiveInt,
  bodyFontSize: positiveInt,
  safeArea: z.object({
    left: nonNegativeInt,
    top: nonNegativeInt,
    right: positiveInt,
    bottom: positiveInt,
  }).strict(),
}).strict()

export const agentDetailPageEvidenceSchema = z.object({
  schemaVersion: z.literal(1),
  taskId: nonEmptyString,
  productId: nonEmptyString,
  productionAttempt: positiveInt,
  sourceRevision: nonNegativeInt,
  sourceStateHash: sha256Hex,
  deliveryHash: sha256Hex,
  platform: nonEmptyString,
  region: nonEmptyString,
  language: nonEmptyString,
  styleId: nonEmptyString,
  styleSource: z.enum(['planned', 'override']),
  format: z.enum(['png', 'jpeg']),
  fileBytes: positiveInt,
  width: positiveInt,
  height: positiveInt,
  outputPath: nonEmptyString,
  outputHash: sha256Hex,
  contentHash: sha256Hex,
  layout: detailPageLayoutEvidenceSchema,
  sections: z.array(detailPageSectionEvidenceSchema).min(1),
  createdAt: nonEmptyString,
}).strict()

export type AgentDetailPageEvidence = z.infer<typeof agentDetailPageEvidenceSchema>

export const detailPageReviewIssueSchema = z.object({
  severity: z.enum(['info', 'warning', 'error']),
  code: nonEmptyString,
  message: nonEmptyString,
  assetId: nonEmptyString.optional(),
}).strict()

export const agentDetailPageReviewReportSchema = z.object({
  productId: nonEmptyString,
  pageHash: sha256Hex,
  status: z.enum(['passed', 'failed', 'needs-human']),
  issues: z.array(detailPageReviewIssueSchema),
  checkedAt: nonEmptyString,
  reviewer: z.enum(['local-rules', 'vision-ai', 'human']),
}).strict().superRefine((report, context) => {
  if (report.status === 'passed' && report.reviewer === 'local-rules') {
    context.addIssue({
      code: 'custom',
      path: ['reviewer'],
      message: 'A passed detail page review requires explicit vision-ai or human visual evidence',
    })
  }
  if (report.status === 'passed' && report.issues.some((issue) => issue.severity === 'error')) {
    context.addIssue({
      code: 'custom',
      path: ['issues'],
      message: 'A passed detail page review cannot contain error issues',
    })
  }
})

export type AgentDetailPageReviewReport = z.infer<typeof agentDetailPageReviewReportSchema>

export interface DetailPageSectionPlan extends DetailPageSection {
  readonly assetId: string
  readonly assetHash: string
  readonly role: string
  readonly moduleId: string
  readonly order: number
  readonly facts: readonly DetailPageSectionFact[]
  readonly factHash: string
  readonly contentHash: string
}

export type DetailPageEvidence = AgentDetailPageEvidence

export interface ComposeAgentDetailPageOptions {
  readonly platform: PlatformProfileQuery
  readonly styleId?: string | undefined
  readonly outputPath: string
  readonly now?: (() => string) | undefined
  /** Optional explicit section order, as asset ids. Unlisted assets are appended in plan order. */
  readonly sectionOrder?: readonly string[] | undefined
  /** Assets produced for the current attempt; defaults to state.assets. */
  readonly assets?: readonly AgentAssetReference[] | undefined
  /** Revision and hash of the state the page evidence is bound to before the transition commits. */
  readonly sourceRevision?: number | undefined
  readonly sourceStateHash?: string | undefined
}

interface DetailPageLocale {
  readonly moduleLabels: Readonly<Record<string, string>>
  readonly kindLabels: Readonly<Record<string, string>>
  readonly factLabels: Readonly<Record<string, string>>
  readonly specNote: string
  readonly skuNote: string
  readonly skuFallback: string
}

const ZH_LOCALE: DetailPageLocale = {
  moduleLabels: { hero: '首屏主视觉', 'selling-points': '核心卖点', 'product-detail': '商品细节', 'usage-scene': '使用场景', 'spec-table': '规格参数', 'sku-showcase': 'SKU 展示', 'scene-atmosphere': '场景氛围', 'brand-story': '品牌故事', 'size-spec': '尺寸规格', 'craft-process': '工艺与结构', accessories: '配件赠品', ingredients: '成分材质', 'after-sales': '售后保障', 'usage-tips': '使用建议', compatibility: '适用与兼容范围' },
  kindLabels: { search: '商品主图', conversion: '商品展示', differentiation: '商品详情', conservative: '商品展示', hero: '商品展示' },
  factLabels: { material: '材质', size: '尺寸', color: '颜色', audience: '适用人群', usage: '用途', product_type: '商品类型', capacity: '容量', weight: '重量', model: '型号', power: '功率', dimensions: '尺寸', width: '宽度', height: '高度', length: '长度', diameter: '直径', volume: '体积', compatibility: '兼容性', compatible_with: '适配对象', supported_models: '适配型号', applicable_scope: '适用范围', packaging: '包装', craft: '工艺', brand: '品牌', style: '风格', origin: '产地', warranty: '质保', included: '包装内含', accessories: '配件', 'sku.name': 'SKU 名称' },
  specNote: '仅展示已确认且可核对的信息',
  skuNote: 'SKU 信息以任务中已确认内容为准',
  skuFallback: '已确认 SKU',
}

const EN_LOCALE: DetailPageLocale = {
  moduleLabels: { hero: 'Hero visual', 'selling-points': 'Key benefit', 'product-detail': 'Product details', 'usage-scene': 'Usage scene', 'spec-table': 'Specifications', 'sku-showcase': 'SKU options', 'scene-atmosphere': 'Scene atmosphere', 'brand-story': 'Brand story', 'size-spec': 'Size & fit', 'craft-process': 'Craft & structure', accessories: 'Accessories', ingredients: 'Ingredients & materials', 'after-sales': 'After-sales care', 'usage-tips': 'Usage tips', compatibility: 'Compatibility' },
  kindLabels: { search: 'Product hero', conversion: 'Product showcase', differentiation: 'Product details', conservative: 'Product showcase', hero: 'Product showcase' },
  factLabels: { material: 'Material', size: 'Size', color: 'Color', audience: 'Suitable for', usage: 'Use', product_type: 'Product type', capacity: 'Capacity', weight: 'Weight', model: 'Model', power: 'Power', dimensions: 'Dimensions', width: 'Width', height: 'Height', length: 'Length', diameter: 'Diameter', volume: 'Volume', compatibility: 'Compatibility', compatible_with: 'Compatible with', supported_models: 'Supported models', applicable_scope: 'Applicable scope', packaging: 'Packaging', craft: 'Craft', brand: 'Brand', style: 'Style', origin: 'Origin', warranty: 'Warranty', included: 'Included', accessories: 'Accessories', 'sku.name': 'SKU' },
  specNote: 'Only confirmed, verifiable details are shown',
  skuNote: 'SKU details follow the confirmed task data',
  skuFallback: 'Confirmed SKU',
}

const JA_LOCALE: DetailPageLocale = {
  moduleLabels: { hero: 'メインビジュアル', 'selling-points': 'おすすめポイント', 'product-detail': '商品詳細', 'usage-scene': '使用シーン', 'spec-table': '仕様', 'sku-showcase': 'SKU 一覧', 'scene-atmosphere': 'シーンの雰囲気', 'brand-story': 'ブランドストーリー', 'size-spec': 'サイズ・仕様', 'craft-process': '製法と構造', accessories: '付属品', ingredients: '成分・素材', 'after-sales': 'アフターサービス', 'usage-tips': '使い方のヒント', compatibility: '適合・互換性' },
  kindLabels: { search: '商品メイン', conversion: '商品紹介', differentiation: '商品詳細', conservative: '商品紹介', hero: '商品紹介' },
  factLabels: { material: '素材', size: 'サイズ', color: 'カラー', audience: '対象', usage: '用途', product_type: '商品タイプ', capacity: '容量', weight: '重量', model: '型番', power: '出力', dimensions: '寸法', width: '幅', height: '高さ', length: '長さ', diameter: '直径', volume: '体積', compatibility: '互換性', compatible_with: '対応対象', supported_models: '対応機種', applicable_scope: '対象範囲', packaging: '梱包', craft: '加工', brand: 'ブランド', style: 'スタイル', origin: '原産地', warranty: '保証', included: '同梱品', accessories: '付属品', 'sku.name': 'SKU 名' },
  specNote: '確認済みの照合可能な情報のみ表示しています',
  skuNote: 'SKU 情報は確認済みのタスク内容に基づきます',
  skuFallback: '確認済み SKU',
}

function localeFor(language: string | undefined): DetailPageLocale {
  const normalized = (language ?? 'zh-CN').toLowerCase()
  if (normalized.startsWith('en')) return EN_LOCALE
  if (normalized.startsWith('ja')) return JA_LOCALE
  return ZH_LOCALE
}

function safeDetailPageComponent(value: string): string {
  const safe = value.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '')
  return safe || 'item'
}

export function detailPageOutputFileName(productId: string): string {
  return safeDetailPageComponent(productId) + '-detail-page.png'
}

/** Fails closed when distinct product IDs sanitize to the same detail page file name. */
export function assertUniqueDetailPageFileNames(productIds: readonly string[], label = 'Detail page'): void {
  const seen = new Map<string, string>()
  for (const productId of productIds) {
    const fileName = detailPageOutputFileName(productId)
    const existing = seen.get(fileName)
    if (existing !== undefined) {
      throw new Error(label + ' file name collision: ' + existing + ' and ' + productId + ' both map to ' + fileName)
    }
    seen.set(fileName, productId)
  }
}

function moduleLabelFor(kind: string, language: string | undefined): string {
  return localeFor(language).kindLabels[kind] ?? localeFor(language).kindLabels['hero']!
}

function moduleLabel(moduleId: string, fallback: string, language: string | undefined): string {
  return localeFor(language).moduleLabels[moduleId] ?? fallback
}

function factLabel(key: string, language: string | undefined): string {
  const locale = localeFor(language)
  return locale.factLabels[key] ?? locale.factLabels[key.toLowerCase()] ?? key
}

function factLine(key: string, value: string, language: string | undefined): string {
  return factLabel(key, language) + (localeFor(language) === ZH_LOCALE ? '：' : ': ') + value
}

const INTERNAL_FACT_PREFIXES = ['image.', 'source.', 'analysis.', 'file.']

function isInternalFactKey(key: string): boolean {
  const lowered = key.toLowerCase()
  return INTERNAL_FACT_PREFIXES.some((prefix) => lowered.startsWith(prefix))
}

function normalizeFacts(facts: readonly DetailPageSectionFact[]): DetailPageSectionFact[] {
  const byId = new Map<string, DetailPageSectionFact>()
  for (const fact of facts) {
    const key = fact.key.trim()
    const value = fact.value.trim()
    const source = fact.source.trim()
    if (!key || !value || !source) continue
    const id = key + '\u0000' + value + '\u0000' + source
    const existing = byId.get(id)
    const refs = [...new Set([...(existing?.evidenceRefs ?? []), ...fact.evidenceRefs.map((ref) => ref.trim()).filter(Boolean)])].sort()
    byId.set(id, { key, value, source, evidenceRefs: refs })
  }
  return [...byId.values()].sort((left, right) => left.key.localeCompare(right.key) || left.value.localeCompare(right.value) || left.source.localeCompare(right.source))
}

function factSignature(key: string, value: string): string {
  return key.trim() + '\u0000' + value.trim()
}

interface SkuSpecAggregate {
  readonly key: string
  readonly values: readonly string[]
  readonly skuIds: readonly string[]
}

function collectDetailPageFacts(
  analysis: AgentTaskState['productAnalyses'][number],
  product: AgentDeliveryProduct,
): DetailPageSectionFact[] {
  const strategy = product.copy?.strategy
  const claims = [...new Set([
    ...(strategy?.prohibitedClaims ?? []),
    ...(analysis.forbiddenClaims ?? []),
  ].map((claim) => claim.trim()).filter(Boolean))]
  const prohibited = (value: string): boolean => {
    const lowered = value.toLowerCase()
    return claims.some((claim) => lowered.includes(claim.toLowerCase()))
  }
  const analysisBySignature = new Map<string, AgentTaskState['productAnalyses'][number]['facts'][number]>()
  for (const fact of analysis.facts) {
    analysisBySignature.set(factSignature(fact.key, fact.value), fact)
  }
  const decisions = strategy?.factDecisions ?? []
  const acceptedDecisions = new Set(decisions.filter((decision) => decision.accepted).map((decision) => factSignature(decision.key, decision.value)))
  const seen = new Set<string>()
  const result: DetailPageSectionFact[] = []
  const add = (key: string, value: string, source: string, evidenceRefs: readonly string[]): void => {
    const trimmedKey = key.trim()
    const trimmedValue = value.trim()
    if (!trimmedKey || !trimmedValue || isInternalFactKey(trimmedKey) || prohibited(trimmedValue)) return
    const signature = factSignature(trimmedKey, trimmedValue)
    if (seen.has(signature)) return
    seen.add(signature)
    result.push({ key: trimmedKey, value: trimmedValue, source: source.trim() || 'confirmed', evidenceRefs: [...new Set(evidenceRefs.map((ref) => ref.trim()).filter(Boolean))].sort() })
  }

  if (strategy) {
    for (const used of strategy.factsUsed ?? []) {
      const signature = factSignature(used.key, used.value)
      if (decisions.length > 0 && !acceptedDecisions.has(signature)) continue
      const analysisFact = analysisBySignature.get(signature)
      add(used.key, used.value, analysisFact?.source ?? 'user', [...(used.evidenceRefs ?? []), ...(analysisFact?.evidenceRefs ?? [])])
    }
    // Defensive compatibility: an accepted decision that is missing from factsUsed is still confirmed.
    for (const decision of decisions) {
      if (!decision.accepted) continue
      const signature = factSignature(decision.key, decision.value)
      if (seen.has(signature)) continue
      const analysisFact = analysisBySignature.get(signature)
      add(decision.key, decision.value, analysisFact?.source ?? 'user', analysisFact?.evidenceRefs ?? [])
    }
  } else {
    // Legacy states without a frozen sales strategy: fall back to confirmed analysis facts.
    for (const fact of analysis.facts) {
      if (!isConfirmedFact(fact)) continue
      add(fact.key, fact.value, fact.source, fact.evidenceRefs)
    }
  }
  return normalizeFacts(result)
}

function collectSkuSpecs(product: AgentDeliveryProduct): SkuSpecAggregate[] {
  const stats = new Map<string, { values: Set<string>; skuIds: Set<string> }>()
  for (const sku of product.specifications.skus ?? []) {
    for (const [key, rawValue] of Object.entries(sku.specs ?? {})) {
      const value = String(rawValue).trim()
      const trimmedKey = key.trim()
      if (!trimmedKey || !value) continue
      const entry = stats.get(trimmedKey) ?? { values: new Set<string>(), skuIds: new Set<string>() }
      entry.values.add(value)
      entry.skuIds.add(sku.skuId)
      stats.set(trimmedKey, entry)
    }
  }
  return [...stats.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, entry]) => ({
    key,
    values: [...entry.values].sort(),
    skuIds: [...entry.skuIds].sort(),
  }))
}

function skuFact(key: string, value: string, skuId: string): DetailPageSectionFact {
  return { key, value, source: 'sku', evidenceRefs: ['sku:' + skuId] }
}

function sectionContentHash(input: {
  moduleId: string
  layoutId: string
  title?: string | undefined
  subtitle?: string | undefined
  bullets?: readonly string[] | undefined
  table?: readonly (readonly [string, string])[] | undefined
  facts: readonly DetailPageSectionFact[]
}): string {
  return sha256(stableJson({
    moduleId: input.moduleId,
    layoutId: input.layoutId,
    title: input.title ?? '',
    subtitle: input.subtitle ?? '',
    bullets: input.bullets ?? [],
    table: (input.table ?? []).map(([label, value]) => [label, value]),
    facts: normalizeFacts(input.facts),
  }))
}

function sectionFactHash(facts: readonly DetailPageSectionFact[]): string {
  return sha256(stableJson(normalizeFacts(facts)))
}

/** Page-level content binding over explicit order, layout identity, visible content and fact provenance. */
export function computeDetailPageContentHash(
  sections: ReadonlyArray<{ readonly order: number; readonly assetId: string; readonly moduleId: string; readonly layoutId: string; readonly contentHash: string; readonly factHash: string }>,
): string {
  return sha256(stableJson(sections.map((section) => ({
    order: section.order,
    assetId: section.assetId,
    moduleId: section.moduleId,
    layoutId: section.layoutId,
    contentHash: section.contentHash,
    factHash: section.factHash,
  }))))
}

/** Verifies an asset still matches the hash recorded in task state. */
async function verifyAsset(asset: AgentAssetReference): Promise<void> {
  const bytes = await readFile(asset.path)
  const actual = sha256(bytes)
  if (actual !== asset.hash) {
    throw new Error('Detail page asset hash does not match task state: ' + asset.assetId)
  }
}

interface DraftTableRow {
  readonly label: string
  readonly value: string
  readonly facts: readonly DetailPageSectionFact[]
}

/**
 * Builds the long-page section plan from a frozen delivery contract and verified assets.
 * Facts come from the frozen sales strategy (which already merges delivery-time user facts)
 * and are filtered again against prohibited claims before any copy is rendered.
 */
export function planDetailPageSections(
  state: AgentTaskState,
  productId: string,
  assetsOverride?: readonly AgentAssetReference[],
  language?: string,
  sectionOrder?: readonly string[],
): DetailPageSectionPlan[] {
  const delivery = state.delivery
  if (!delivery) throw new Error('Detail page composition requires a frozen delivery plan')
  const product = delivery.products.find((item) => item.productId === productId)
  if (!product) throw new Error('Unknown delivery product: ' + productId)
  const analysis = state.productAnalyses.find((item) => item.productId === productId)
  if (!analysis) throw new Error('Missing product analysis for ' + productId)

  const allAssets = assetsOverride ?? state.assets
  const assets = allAssets.filter((asset) => asset.productId === productId)
  if (assets.length === 0) throw new Error('Detail page composition requires produced assets for ' + productId)

  const locale = localeFor(language)
  const strategy = product.copy?.strategy
  const titleCandidates = strategy?.titleCandidates ?? []
  const titleCandidate = product.copy.selectedTitleCandidateId
    ? titleCandidates.find((item) => item.id === product.copy.selectedTitleCandidateId)
    : titleCandidates[0]
  // Neutral placeholders must not become a page headline; fall back to the module label.
  const candidateTitle = titleCandidate?.text?.trim()
  const categoryId = state.categoryProfile?.categoryId
  const categoryLeaf = categoryId?.split('/').filter(Boolean).at(-1)
  const isInternalCategoryTitle = Boolean(candidateTitle && (candidateTitle === categoryId || candidateTitle === categoryLeaf))
  const title = candidateTitle && candidateTitle !== '商品' && !isInternalCategoryTitle
    ? candidateTitle
    : moduleLabelFor(titleCandidate?.kind ?? 'hero', language)

  const selectedPointIds = new Set(product.copy.selectedSellingPointCandidateIds ?? [])
  const sellingPoints = (strategy?.sellingPointCandidates ?? [])
    .filter((item) => selectedPointIds.size === 0 || selectedPointIds.has(item.id))
  const selectedPoints = sellingPoints

  const facts = collectDetailPageFacts(analysis, product)
  const factsByKey = new Map<string, DetailPageSectionFact[]>()
  for (const fact of facts) {
    const list = factsByKey.get(fact.key) ?? []
    list.push(fact)
    factsByKey.set(fact.key, list)
  }
  const factsForKeys = (keys: readonly string[]): DetailPageSectionFact[] => normalizeFacts(
    keys.flatMap((key) => factsByKey.get(key) ?? []),
  )
  const factsFromCandidates = (candidates: ReadonlyArray<{ readonly factKeys: readonly string[] }>): DetailPageSectionFact[] => normalizeFacts(
    candidates.flatMap((candidate) => factsForKeys(candidate.factKeys)),
  )

  const skuSpecs = collectSkuSpecs(product)
  const skuFactsByKey = new Map<string, DetailPageSectionFact[]>()
  for (const spec of skuSpecs) {
    const value = spec.values.join(' / ')
    const fact: DetailPageSectionFact = { key: spec.key, value, source: 'sku', evidenceRefs: spec.skuIds.map((skuId) => 'sku:' + skuId) }
    skuFactsByKey.set(spec.key, [...(skuFactsByKey.get(spec.key) ?? []), fact])
  }
  const specRowsByLabel = new Map<string, DraftTableRow>()
  const specRowOrder: string[] = []
  const upsertSpecRow = (label: string, value: string, rowFacts: readonly DetailPageSectionFact[]): void => {
    const existing = specRowsByLabel.get(label)
    if (!existing) {
      specRowOrder.push(label)
      specRowsByLabel.set(label, { label, value, facts: normalizeFacts(rowFacts) })
      return
    }
    const values = existing.value.split(' / ')
    if (!values.includes(value)) values.push(value)
    specRowsByLabel.set(label, {
      label,
      value: values.join(' / '),
      facts: normalizeFacts([...existing.facts, ...rowFacts]),
    })
  }
  for (const fact of facts) upsertSpecRow(factLabel(fact.key, language), fact.value, [fact])
  for (const spec of skuSpecs) {
    const value = spec.values.join(' / ')
    const evidenceRefs = spec.skuIds.map((skuId) => 'sku:' + skuId)
    upsertSpecRow(factLabel(spec.key, language), value, [{ key: spec.key, value, source: 'sku', evidenceRefs }])
  }
  const specRows: DraftTableRow[] = specRowOrder.map((label) => specRowsByLabel.get(label)!)

  const readinessFactKeys = [...new Set([
    ...facts.map((fact) => fact.key),
    ...skuSpecs.map((spec) => spec.key),
    ...((product.specifications.skus ?? []).length > 0 ? ['sku'] : []),
  ])]
  const items = product.imagePlan.items
  const ordered = items.slice().sort((left, right) => left.sequence - right.sequence)
  const orderedWithSections = (() => {
    if (sectionOrder === undefined || sectionOrder.length === 0) return ordered
    if (new Set(sectionOrder).size !== sectionOrder.length) throw new Error('Detail page sectionOrder must not contain duplicate asset ids')
    const byId = new Map(ordered.map((item) => [item.id, item]))
    for (const assetId of sectionOrder) {
      if (!byId.has(assetId)) throw new Error('sectionOrder references an unknown planned asset: ' + assetId)
    }
    const listed = sectionOrder.map((assetId) => byId.get(assetId)!)
    return [...listed, ...ordered.filter((item) => !sectionOrder.includes(item.id))]
  })()

  const sections: DetailPageSectionPlan[] = []
  let heroUsed = false
  for (const item of orderedWithSections) {
    // A white-background plate is a compliance asset, not a content section.
    if (item.role === 'white-background') continue
    const asset = assets.find((candidate) => candidate.assetId === item.id)
    if (!asset) throw new Error('Planned asset has not been produced: ' + item.id)
    if (asset.hash.length !== 64) throw new Error('Asset hash is malformed: ' + item.id)
    const module = item.moduleId ? resolveDetailModule(item.moduleId) : moduleForAssetRole(item.role)
    if (!module) throw new Error('No implemented detail module is mapped for asset role: ' + item.role)
    const readiness = checkModuleReadiness(module, readinessFactKeys)
    if (readiness.status === 'blocked') throw new Error(module.label + ' 无法生成：' + readiness.reason)
    const moduleId = module.id
    const layout = resolveLayout(item.layoutId, moduleId, module.defaultLayoutId)
    const layoutId = layout.id
    const localizedModuleLabel = moduleLabel(moduleId, module.label, language)
    const slotRegions = new Set(layout.slots.map((slot) => slot.region))

    let sectionTitle = title
    let sectionSubtitle: string | undefined
    let bullets: string[] = []
    let tableRows: DraftTableRow[] = []
    let sectionFacts: DetailPageSectionFact[] = []

    if (moduleId === 'hero') {
      if (heroUsed) {
        sectionTitle = localizedModuleLabel
        bullets = selectedPoints.map((point) => point.headline)
        sectionFacts = factsFromCandidates(selectedPoints)
      } else {
        heroUsed = true
        sectionSubtitle = selectedPoints[0]?.headline
        bullets = selectedPoints.slice(1).map((point) => point.headline)
        sectionFacts = normalizeFacts([
          ...(titleCandidate ? factsForKeys(titleCandidate.factKeys) : []),
          ...factsFromCandidates(selectedPoints),
        ])
      }
    } else if (moduleId === 'selling-points') {
      const point = selectedPoints[sections.filter((entry) => entry.moduleId === 'selling-points').length] ?? selectedPoints[0]
      sectionTitle = point?.headline ?? localizedModuleLabel
      bullets = point ? [point.body] : []
      sectionFacts = point ? factsForKeys(point.factKeys) : []
    } else if (moduleId === 'spec-table') {
      sectionTitle = localizedModuleLabel
      if (specRows.length === 0) throw new Error('规格参数模块没有已确认事实可供排版')
      sectionSubtitle = locale.specNote
      tableRows = specRows
      sectionFacts = normalizeFacts(specRows.flatMap((row) => row.facts))
    } else if (moduleId === 'sku-showcase') {
      sectionTitle = localizedModuleLabel
      const skuRows: DraftTableRow[] = (product.specifications.skus ?? []).map((sku) => {
        const specEntries = Object.entries(sku.specs ?? {})
          .map(([key, value]) => [key.trim(), String(value).trim()] as const)
          .filter(([key, value]) => key.length > 0 && value.length > 0)
        const values = specEntries.map(([key, value]) => factLine(key, value, language)).join(locale === ZH_LOCALE ? '；' : '; ')
        return {
          label: sku.name,
          value: values || locale.skuFallback,
          facts: normalizeFacts([
            skuFact('sku.name', sku.name, sku.skuId),
            ...specEntries.map(([key, value]) => skuFact(key, value, sku.skuId)),
          ]),
        }
      })
      if (skuRows.length === 0) throw new Error('SKU 展示模块没有已确认 SKU 内容可供排版')
      if (slotRegions.has('table')) {
        tableRows = skuRows
      } else {
        bullets = skuRows.map((row) => row.label + (locale === ZH_LOCALE ? '：' : ': ') + row.value)
      }
      sectionSubtitle = locale.skuNote
      sectionFacts = normalizeFacts(skuRows.flatMap((row) => row.facts))
    } else if (moduleId === 'product-detail') {
      sectionTitle = localizedModuleLabel
      if (specRows.length > 0) {
        // detail-callout carries bullets, while table layouts carry rows; keep every fact
        // in the representation the resolved layout can actually render.
        sectionFacts = normalizeFacts(specRows.flatMap((row) => row.facts))
        if (slotRegions.has('table')) {
          tableRows = specRows
        } else {
          bullets = specRows.map((row) => row.label + (locale === ZH_LOCALE ? '：' : ': ') + row.value)
        }
      } else {
        bullets = selectedPoints.map((point) => point.body)
        sectionFacts = factsFromCandidates(selectedPoints)
      }
    } else if (moduleId === 'usage-scene') {
      sectionTitle = localizedModuleLabel
      bullets = selectedPoints.map((point) => point.body)
      sectionFacts = factsFromCandidates(selectedPoints)
    } else {
      // Forward-compatible path for newly implemented modules that reuse existing layouts
      // and the title/subtitle/bullets/table content contract.
      sectionTitle = localizedModuleLabel

      const requiredKeys = module.requiredFactKeys.length > 0
        ? module.requiredFactKeys
        : (module.requiredFactGroups ?? []).flat()
      const requiredFacts = requiredKeys.length > 0
        ? normalizeFacts(requiredKeys.flatMap((key) => [...(factsByKey.get(key) ?? []), ...(skuFactsByKey.get(key) ?? [])]))
        : []
      const moduleFacts = requiredFacts.length > 0 ? requiredFacts : facts
      if (slotRegions.has('table')) {
        const matchingRows = requiredFacts.length > 0
          ? specRows.filter((row) => row.facts.some((fact) => requiredFacts.some((required) => required.key === fact.key && required.value === fact.value)))
          : specRows
        tableRows = matchingRows.length > 0 ? matchingRows : specRows
        if (slotRegions.has('subtitle') || slotRegions.has('footer')) sectionSubtitle = locale.specNote
        sectionFacts = normalizeFacts(tableRows.flatMap((row) => row.facts))
      } else if (slotRegions.has('bullets')) {
        bullets = moduleFacts.length > 0
          ? moduleFacts.map((fact) => factLine(fact.key, fact.value, language))
          : selectedPoints.map((point) => point.body)
        sectionFacts = moduleFacts.length > 0 ? moduleFacts : factsFromCandidates(selectedPoints)
      } else {
        if (slotRegions.has('subtitle') && moduleFacts.length > 0) {
          sectionSubtitle = factLine(moduleFacts[0]!.key, moduleFacts[0]!.value, language)
        }
        sectionFacts = moduleFacts
      }
    }

    const table = tableRows.length > 0 ? tableRows.map((row) => [row.label, row.value] as const) : undefined
    assertLayoutCoversContent(layout, {
      title: sectionTitle,
      ...(sectionSubtitle === undefined ? {} : { subtitle: sectionSubtitle }),
      ...(bullets.length > 0 ? { bullets } : {}),
      ...(table === undefined ? {} : { table }),
    })
    const normalizedFacts = normalizeFacts(sectionFacts)
    const contentHash = sectionContentHash({
      moduleId, layoutId, title: sectionTitle, subtitle: sectionSubtitle, bullets, table, facts: normalizedFacts,
    })
    sections.push({
      assetId: asset.assetId,
      assetHash: asset.hash,
      role: item.role,
      moduleId,
      order: sections.length + 1,
      facts: normalizedFacts,
      factHash: sectionFactHash(normalizedFacts),
      contentHash,
      assetPath: asset.path,
      layoutId,
      title: sectionTitle,
      ...(sectionSubtitle === undefined ? {} : { subtitle: sectionSubtitle }),
      ...(bullets.length > 0 ? { bullets } : {}),
      ...(table === undefined ? {} : { table }),
    })
  }

  if (sections.length === 0) throw new Error('Detail page section plan is empty')
  return sections
}

function detailPageFormatForProfile(profile: PlatformProfile): 'png' | 'jpeg' {
  if (profile.exportFormats.includes('png')) return 'png'
  if (profile.exportFormats.includes('jpg')) return 'jpeg'
  if (profile.exportFormats.includes('webp')) throw new Error('Detail page renderer does not support webp export for platform ' + profile.platform)
  throw new Error('Platform ' + profile.platform + ' has no supported detail page export format')
}

function outputPathForFormat(outputPath: string, format: 'png' | 'jpeg'): string {
  if (format === 'jpeg' && /\.png$/i.test(outputPath)) return outputPath.replace(/\.png$/i, '.jpg')
  if (format === 'png' && /\.jpe?g$/i.test(outputPath)) return outputPath.replace(/\.jpe?g$/i, '.png')
  return outputPath
}

/**
 * Composes the delivered assets into one long detail page and returns verifiable evidence.
 * Fails closed on asset hashes, platform limits, overflow and encoded file-size limits.
 */
export async function composeAgentDetailPage(
  state: AgentTaskState,
  productId: string,
  options: ComposeAgentDetailPageOptions,
): Promise<DetailPageEvidence> {
  const profile = resolvePlatformProfile(options.platform)
  const assets = options.assets ?? state.assets
  const product = state.delivery?.products.find((item) => item.productId === productId)
  if (!product) throw new Error('Unknown delivery product: ' + productId)
  const plannedStyleId = product.imagePlan.items.find((item) => item.styleDirectionId)?.styleDirectionId
  const categoryId = state.categoryProfile?.categoryId
  const plannedStyle = resolveStyle(plannedStyleId, { categoryId })
  const style = options.styleId === undefined ? plannedStyle : resolveStyle(options.styleId, { categoryId })
  const styleSource: 'planned' | 'override' = style.id === plannedStyle.id ? 'planned' : 'override'
  const format = detailPageFormatForProfile(profile)
  const planned = planDetailPageSections(state, productId, assets, profile.language, options.sectionOrder)
  for (const section of planned) {
    const asset = assets.find((candidate) => candidate.assetId === section.assetId)
    if (!asset) throw new Error('Detail page asset is missing from the produced assets: ' + section.assetId)
    await verifyAsset(asset)
  }

  const width = Math.max(profile.detailMinWidth, profile.mainMinEdge)
  const safe = textSafeArea(profile, width, width)
  if (safe.width <= 0) throw new Error('Platform text safe area is empty')
  const outputPath = outputPathForFormat(options.outputPath, format)
  const result = await composeDetailPage({
    outputPath,
    width,
    maxHeight: profile.longPageMaxHeight,
    sections: planned,
    safeMargin: profile.textSafeMargin,
    minTitleFontSize: profile.minTitleFontSize,
    minBodyFontSize: profile.minBodyFontSize,
    accentColor: style.palette[style.palette.length - 1] ?? '#202124',
    textColor: '#1F2328',
    outputFormat: format,
    maxFileBytes: profile.maxFileBytes > 0 ? profile.maxFileBytes : undefined,
  })

  const bytes = await readFile(result.outputPath)
  const outputHash = sha256(bytes)
  const createdAt = options.now?.() ?? new Date().toISOString()
  const deliveryHash = agentDeliveryHash(state.delivery as AgentDeliveryContract)
  const sourceRevision = options.sourceRevision ?? state.revision
  const sourceStateHash = options.sourceStateHash ?? sha256(JSON.stringify(state, null, 2) + '\n')
  const evidenceSections = planned.map((section, index) => {
    const sectionResult = result.sectionResults[index]
    if (!sectionResult) throw new Error('Detail page renderer omitted section geometry: ' + section.assetId)
    return {
      order: index + 1,
      assetId: section.assetId,
      assetHash: section.assetHash,
      role: section.role,
      moduleId: section.moduleId,
      layoutId: section.layoutId,
      height: sectionResult.height,
      top: sectionResult.top,
      contentHash: section.contentHash,
      facts: section.facts,
      factHash: section.factHash,
      ...(sectionResult.image === undefined ? {} : { image: sectionResult.image }),
    }
  })
  return agentDetailPageEvidenceSchema.parse({
    schemaVersion: 1,
    taskId: state.taskId,
    productId,
    productionAttempt: state.productionAttempt,
    sourceRevision,
    sourceStateHash,
    deliveryHash,
    platform: profile.platform,
    region: profile.region,
    language: profile.language,
    styleId: style.id,
    styleSource,
    format: result.format,
    fileBytes: result.fileBytes,
    width: result.width,
    height: result.height,
    outputPath: result.outputPath,
    outputHash,
    contentHash: computeDetailPageContentHash(evidenceSections),
    layout: result.layout,
    sections: evidenceSections,
    createdAt,
  })
}

/** Default detail page path for a task, kept inside the caller-provided root. */
export function defaultDetailPagePath(root: string, productId: string): string {
  return join(root, detailPageOutputFileName(productId))
}

/** Structural verification of page geometry, order, content hashes, fact hashes and contain geometry. */
export function assertDetailPageEvidenceIntegrity(evidence: AgentDetailPageEvidence): void {
  const layout = evidence.layout
  const expectedSafe = {
    left: layout.margin,
    top: layout.margin,
    right: evidence.width - layout.margin,
    bottom: evidence.height - layout.margin,
  }
  if (expectedSafe.left < 0 || expectedSafe.top < 0 || expectedSafe.right <= expectedSafe.left || expectedSafe.bottom <= expectedSafe.top) {
    throw new Error('Detail page layout safe area is invalid: ' + evidence.productId)
  }
  if (layout.safeArea.left !== expectedSafe.left || layout.safeArea.top !== expectedSafe.top
    || layout.safeArea.right !== expectedSafe.right || layout.safeArea.bottom !== expectedSafe.bottom) {
    throw new Error('Detail page layout safe area does not match its dimensions: ' + evidence.productId)
  }
  let cursor = layout.margin
  evidence.sections.forEach((section, index) => {
    if (section.order !== index + 1) {
      throw new Error('Detail page section order is invalid: ' + section.assetId)
    }
    if (section.top !== cursor) throw new Error('Detail page section top does not match layout arithmetic: ' + section.assetId)
    if (section.factHash !== sectionFactHash(section.facts)) throw new Error('Detail page section fact hash does not match its facts: ' + section.assetId)
    const sectionBottom = section.top + section.height
    if (sectionBottom > evidence.height - layout.margin) throw new Error('Detail page section escapes the page safe area: ' + section.assetId)
    const image = section.image
    if (image) {
      if (image.fit !== 'contain' || image.crop !== null) {
        throw new Error('Detail page image geometry must use contain without cropping: ' + section.assetId)
      }
      const slot = image.slot
      if (slot.x < 0 || slot.x + slot.width > evidence.width || slot.y < section.top || slot.y + slot.height > sectionBottom) {
        throw new Error('Detail page image slot escapes its section: ' + section.assetId)
      }
      if (image.renderedWidth > slot.width || image.renderedHeight > slot.height) {
        throw new Error('Detail page rendered image exceeds its slot: ' + section.assetId)
      }
      if (image.left < slot.x || image.left + image.renderedWidth > slot.x + slot.width
        || image.top < slot.y || image.top + image.renderedHeight > slot.y + slot.height) {
        throw new Error('Detail page rendered image escapes its slot: ' + section.assetId)
      }
      const sourceRatio = image.sourceWidth / image.sourceHeight
      const renderedRatio = image.renderedWidth / image.renderedHeight
      if (Math.abs(renderedRatio - sourceRatio) / sourceRatio > 0.04) {
        throw new Error('Detail page contain geometry does not preserve the source aspect ratio: ' + section.assetId)
      }
    }
    cursor = sectionBottom + layout.gap
  })
  if (cursor - layout.gap + layout.margin !== evidence.height) {
    throw new Error('Detail page section heights do not match the page height: ' + evidence.productId)
  }
  if (evidence.contentHash !== computeDetailPageContentHash(evidence.sections)) {
    throw new Error('Detail page content hash does not match its sections: ' + evidence.productId)
  }
}

/**
 * Pure structural binding: evidence must belong to this task, attempt, delivery,
 * platform, style source, order, content and exact planned/reviewed asset set.
 */
export function assertAgentDetailPageEvidence(
  state: AgentTaskState,
  evidence: AgentDetailPageEvidence,
  assetsOverride?: readonly AgentAssetReference[],
): AgentDetailPageEvidence {
  const parsed = agentDetailPageEvidenceSchema.parse(evidence)
  const delivery = state.delivery
  if (!delivery?.platform) throw new Error('Detail page evidence requires a delivery plan with a bound platform')
  if (delivery.products.some((product) => product.imagePlan.items.some((item) => item.workflowId !== undefined))) {
    resolvePlatformProfile(delivery.platform)
  }
  if (parsed.taskId !== state.taskId) throw new Error('Detail page evidence belongs to a different agent task')
  if (parsed.productionAttempt !== state.productionAttempt) throw new Error('Detail page evidence production attempt does not match the current task')
  if (parsed.deliveryHash !== agentDeliveryHash(delivery as AgentDeliveryContract)) {
    throw new Error('Detail page evidence delivery hash does not match the frozen delivery')
  }
  const profile = resolvePlatformProfile(delivery.platform)
  if (parsed.platform !== profile.platform || parsed.region !== profile.region || parsed.language !== profile.language) {
    throw new Error('Detail page evidence platform does not match the frozen delivery platform')
  }
  const expectedWidth = Math.max(profile.detailMinWidth, profile.mainMinEdge)
  if (parsed.width !== expectedWidth || parsed.height > profile.longPageMaxHeight) {
    throw new Error('Detail page evidence dimensions do not match the platform profile')
  }
  const allowedFormats = new Set(profile.exportFormats.map((format) => format === 'jpg' ? 'jpeg' : format))
  if (!allowedFormats.has(parsed.format)) {
    throw new Error('Detail page evidence format is not accepted by the platform profile: ' + parsed.format)
  }
  if (profile.maxFileBytes > 0 && parsed.fileBytes > profile.maxFileBytes) {
    throw new Error('Detail page evidence exceeds the platform maxFileBytes')
  }
  const product = delivery.products.find((item) => item.productId === parsed.productId)
  if (!product) throw new Error('Detail page evidence references an unknown delivery product: ' + parsed.productId)
  const categoryId = state.categoryProfile?.categoryId
  const expectedStyle = resolveStyle(product.imagePlan.items.find((item) => item.styleDirectionId)?.styleDirectionId, { categoryId })
  if (parsed.styleSource === 'planned') {
    if (parsed.styleId !== expectedStyle.id) throw new Error('Detail page evidence style does not match the planned style')
  } else {
    const overrideStyle = resolveStyle(parsed.styleId, { categoryId })
    if (overrideStyle.id === expectedStyle.id) throw new Error('Detail page evidence marks an unchanged style as an override')
  }
  assertDetailPageEvidenceIntegrity(parsed)
  const assets = assetsOverride ?? state.assets
  const plannedItems = product.imagePlan.items.filter((item) => item.role !== 'white-background')
  const sectionsById = new Map(parsed.sections.map((section) => [section.assetId, section]))
  if (sectionsById.size !== parsed.sections.length || parsed.sections.length !== plannedItems.length
    || plannedItems.some((item) => !sectionsById.has(item.id))) {
    throw new Error('Detail page evidence sections do not cover the planned assets exactly')
  }
  for (const item of plannedItems) {
    const actual = sectionsById.get(item.id)!
    const asset = assets.find((candidate) => candidate.assetId === item.id)
    if (!asset || asset.productId !== product.productId || asset.hash !== actual.assetHash) {
      throw new Error('Detail page evidence section does not reference the frozen produced asset: ' + item.id)
    }
    if (actual.role !== item.role) throw new Error('Detail page evidence section role does not match the planned asset: ' + item.id)
    const module = item.moduleId ? resolveDetailModule(item.moduleId) : moduleForAssetRole(item.role)
    if (!module) throw new Error('No implemented detail module is mapped for planned asset role: ' + item.role)
    const expectedModuleId = module.id
    if (actual.moduleId !== expectedModuleId) throw new Error('Detail page evidence section module does not match the planned asset: ' + item.id)
    const plannedLayout = resolveLayout(item.layoutId, expectedModuleId, module.defaultLayoutId)
    if (actual.layoutId !== plannedLayout.id) throw new Error('Detail page evidence section layout does not match the planned asset: ' + item.id)
  }
  const analysis = state.productAnalyses?.find((item) => item.productId === parsed.productId)
  if (analysis && product.copy?.strategy) {
    const expectedSections = planDetailPageSections(state, parsed.productId, assets, profile.language)
    const expectedById = new Map(expectedSections.map((section) => [section.assetId, section]))
    for (const actual of parsed.sections) {
      const expected = expectedById.get(actual.assetId)
      if (!expected) throw new Error('Detail page evidence section is not in the current plan: ' + actual.assetId)
      if (actual.contentHash !== expected.contentHash) {
        throw new Error('Detail page section content hash does not match the current plan: ' + actual.assetId)
      }
      if (actual.factHash !== expected.factHash || stableJson(actual.facts) !== stableJson(expected.facts)) {
        throw new Error('Detail page section facts do not match the current confirmed facts: ' + actual.assetId)
      }
    }
  }
  return parsed
}

/** Re-reads page and source asset files; checks exact bytes, dimensions, format and state binding. */
export async function verifyAgentDetailPageEvidence(
  state: AgentTaskState,
  evidence: AgentDetailPageEvidence,
  assetsOverride?: readonly AgentAssetReference[],
): Promise<AgentDetailPageEvidence> {
  const parsed = assertAgentDetailPageEvidence(state, evidence, assetsOverride)
  const bytes = await readFile(parsed.outputPath)
  if (bytes.length !== parsed.fileBytes || sha256(bytes) !== parsed.outputHash) {
    throw new Error('Detail page output hash does not match its evidence: ' + parsed.productId)
  }
  const metadata = await inspectImageBytes({ dataBase64: bytes.toString('base64') })
  if (metadata.width !== parsed.width || metadata.height !== parsed.height) {
    throw new Error('Detail page dimensions do not match its evidence: ' + parsed.productId)
  }
  if (metadata.format !== parsed.format) {
    throw new Error('Detail page format does not match its evidence: ' + parsed.productId)
  }
  const assets = assetsOverride ?? state.assets
  const checkedAssets = new Map<string, { width: number; height: number }>()
  for (const section of parsed.sections) {
    const asset = assets.find((candidate) => candidate.assetId === section.assetId)
    if (!asset) throw new Error('Detail page source asset is missing: ' + section.assetId)
    let geometry = checkedAssets.get(asset.assetId)
    if (!geometry) {
      const assetBytes = await readFile(asset.path)
      if (sha256(assetBytes) !== asset.hash) {
        throw new Error('Detail page source asset hash does not match task state: ' + asset.assetId)
      }
      const assetMetadata = await inspectImageBytes({ dataBase64: assetBytes.toString('base64') })
      geometry = { width: assetMetadata.width, height: assetMetadata.height }
      checkedAssets.set(asset.assetId, geometry)
    }
    if (section.image && (section.image.sourceWidth !== geometry.width || section.image.sourceHeight !== geometry.height)) {
      throw new Error('Detail page recorded source geometry does not match the source asset: ' + section.assetId)
    }
  }
  return parsed
}

/** Deterministic review of every frozen detail page; hash or file failures are explicit. */
export async function reviewAgentDetailPages(
  state: AgentTaskState,
  options: {
    readonly now?: string | undefined
    readonly reviewer?: 'local-rules' | 'vision-ai' | 'human' | undefined
    /** Explicit visual review reports supplied by an external reviewer; they must bind the exact page hash. */
    readonly reports?: readonly AgentDetailPageReviewReport[] | undefined
  } = {},
): Promise<AgentDetailPageReviewReport[]> {
  if (!state.delivery?.platform) throw new Error('Detail page review requires a delivery plan with a bound platform')
  if (!Array.isArray(state.detailPages)) throw new Error('Detail page review requires frozen detail page evidence')
  const checkedAt = options.now ?? new Date().toISOString()
  const reviewer = options.reviewer ?? 'local-rules'
  assertUniqueDetailPageFileNames(state.delivery.products.map((product) => product.productId), 'Detail page review')
  if (new Set(state.detailPages.map((page) => page.outputPath)).size !== state.detailPages.length) {
    throw new Error('Detail page review output paths must be unique per product')
  }
  const supplied = (options.reports ?? []).map((report) => agentDetailPageReviewReportSchema.parse(report))
  if (new Set(supplied.map((report) => report.productId)).size !== supplied.length) {
    throw new Error('Detail page review reports must be unique per product')
  }
  for (const report of supplied) {
    const page = state.detailPages.find((item) => item.productId === report.productId)
    if (!page) throw new Error('Detail page review report references an unknown product: ' + report.productId)
    if (report.pageHash !== page.outputHash) {
      throw new Error('Detail page review report must bind the exact page hash: ' + report.productId)
    }
  }
  const reports: AgentDetailPageReviewReport[] = []
  for (const product of state.delivery.products) {
    const evidence = state.detailPages.find((item) => item.productId === product.productId)
    if (!evidence) throw new Error('Detail page evidence is missing for product: ' + product.productId)
    try {
      await verifyAgentDetailPageEvidence(state, evidence, state.assets)
      const visual = supplied.find((report) => report.productId === product.productId)
      reports.push(visual ?? {
        productId: product.productId,
        pageHash: evidence.outputHash,
        status: 'needs-human',
        issues: [{
          severity: 'warning',
          code: 'detail-page-visual-review-required',
          message: '详情页结构与哈希校验通过，但需要视觉模型或人工确认版面与文字可读性',
        }],
        checkedAt,
        reviewer,
      })
    } catch (error) {
      reports.push({
        productId: product.productId,
        pageHash: evidence.outputHash,
        status: 'failed',
        issues: [{
          severity: 'error',
          code: 'detail-page-verification-failed',
          message: error instanceof Error ? error.message : String(error),
        }],
        checkedAt,
        reviewer,
      })
    }
  }
  return reports
}
