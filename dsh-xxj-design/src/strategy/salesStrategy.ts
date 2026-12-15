import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import type { CategoryProfile, ProductFact, ProductFacts } from '../core/types.ts'

export const SALES_STRATEGY_SCHEMA_VERSION = 1

const factEvidenceSchema = z.object({
  key: z.string(),
  value: z.string(),
  evidenceRefs: z.array(z.string()),
})

const factDecisionSchema = z.object({
  key: z.string(),
  value: z.string(),
  accepted: z.boolean(),
  reason: z.enum(['confirmed', 'low-confidence', 'medium-confidence', 'inferred', 'reference-source', 'requires-confirmation', 'forbidden-claim']),
})

const aiTitleSchema = z.object({
  kind: z.enum(['search', 'conversion', 'differentiation', 'conservative']),
  text: z.string().trim().min(1),
}).strict()

const aiSellingPointSchema = z.object({
  kind: z.enum(['fact', 'detail', 'specification']),
  headline: z.string().trim().min(1),
  body: z.string().trim().min(1),
  factKeys: z.array(z.string().trim().min(1)).min(1).max(4),
}).strict()

/** AI copy plan: four titles with the fixed intent kinds and one to eight fact-locked selling points. */
export const aiSalesCopyPlanSchema = z.object({
  titles: z.array(aiTitleSchema).length(4),
  sellingPoints: z.array(aiSellingPointSchema).min(1).max(8),
}).strict()

export type AiSalesCopyPlan = z.infer<typeof aiSalesCopyPlanSchema>

const titleCandidateSchema = z.object({
  id: z.string(),
  kind: z.enum(['search', 'conversion', 'differentiation', 'conservative']),
  text: z.string(),
  characterCount: z.number().int(),
  factKeys: z.array(z.string()),
  requiresUserSelection: z.literal(true),
})

const sellingPointSchema = z.object({
  id: z.string(),
  kind: z.enum(['fact', 'detail', 'specification']),
  headline: z.string(),
  body: z.string(),
  factKeys: z.array(z.string()),
  requiresUserSelection: z.literal(true),
})

export const salesStrategySchema = z.object({
  schemaVersion: z.literal(SALES_STRATEGY_SCHEMA_VERSION),
  id: z.string(),
  productId: z.string(),
  categoryId: z.string(),
  categoryProfileVersion: z.string(),
  positioning: z.string(),
  targetAudienceHypotheses: z.array(z.string()),
  priceBandReferences: z.array(z.object({ min: z.number(), max: z.number(), currency: z.string() })),
  priceGuidance: z.string(),
  narrativeOrder: z.array(z.string()),
  factsUsed: z.array(factEvidenceSchema),
  factDecisions: z.array(factDecisionSchema),
  uncertainties: z.array(z.string()),
  prohibitedClaims: z.array(z.string()),
  titleCandidates: z.array(titleCandidateSchema).length(4),
  sellingPointCandidates: z.array(sellingPointSchema),
  selectionRequired: z.literal(true),
  localOnly: z.literal(true),
  /** Copy provenance; absent for strategies built directly from the deterministic template. */
  copySource: z.enum(['ai', 'fallback']).optional(),
  copyFallbackReason: z.string().optional(),
})

export type SalesStrategy = z.infer<typeof salesStrategySchema>
export type TitleCandidate = z.infer<typeof titleCandidateSchema>
export type SellingPointCandidate = z.infer<typeof sellingPointSchema>

const factLabels: Record<string, string> = {
  category: '类别', product_type: '商品类型', product_type_name: '商品类型', type: '商品类型',
  product_name: '商品名称', name: '商品名称', title: '商品名称', brand: '品牌',
  material: '材质', color: '颜色', colour: '颜色', style: '风格', size: '尺寸',
  dimensions: '尺寸', craft: '工艺', feature: '特点', function: '功能', packaging: '包装',
  audience: '适用人群', audience_gender: '适用人群', scene: '使用场景', usage: '使用方式',
  included: '包装内含', accessories: '配件', weight: '重量', length: '长度', width: '宽度', height: '高度',
}

const internalFactPrefixes = ['image.', 'source.', 'analysis.', 'file.']
const sellingPointPriority = ['material', 'craft', 'feature', 'function', 'color', 'style', 'size', 'dimensions', 'packaging', 'included', 'accessories', 'weight', 'length', 'width', 'height', 'brand', 'audience']

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function canonicalFacts(facts: ProductFact[]): ProductFact[] {
  return facts
    .map((fact) => ({ ...fact, key: fact.key.trim(), value: fact.value.trim(), evidenceRefs: unique(fact.evidenceRefs).sort() }))
    .sort((a, b) => a.key.localeCompare(b.key) || a.value.localeCompare(b.value))
}

function isInternalFact(fact: ProductFact): boolean {
  return internalFactPrefixes.some((prefix) => fact.key.toLowerCase().startsWith(prefix))
}

function decisionFor(fact: ProductFact, facts: ProductFacts, profile: CategoryProfile): z.infer<typeof factDecisionSchema> {
  const base = { key: fact.key, value: fact.value }
  const prohibited = unique([...facts.forbiddenClaims, ...profile.prohibitedClaims])
  if (prohibited.some((claim) => fact.value.toLowerCase().includes(claim.toLowerCase()))) {
    return { ...base, accepted: false, reason: 'forbidden-claim' }
  }
  if (fact.confidence === 'low') return { ...base, accepted: false, reason: 'low-confidence' }
  if (fact.source === 'inferred') return { ...base, accepted: false, reason: 'inferred' }
  if (fact.source === 'reference') return { ...base, accepted: false, reason: 'reference-source' }
  if (fact.confidence === 'medium') return { ...base, accepted: false, reason: 'medium-confidence' }
  if (fact.requiresUserConfirmation) return { ...base, accepted: false, reason: 'requires-confirmation' }
  return { ...base, accepted: true, reason: 'confirmed' }
}

function factLabel(fact: ProductFact): string {
  const normalized = fact.key.trim().toLowerCase()
  return factLabels[normalized] ?? fact.key.trim()
}

function pickFact(confirmed: ProductFact[], aliases: string[]): ProductFact | undefined {
  for (const alias of aliases) {
    const match = confirmed.find((fact) => fact.key.toLowerCase() === alias)
    if (match) return match
  }
  return undefined
}

/**
 * Category ids are internal identifiers ("accessory", "general/accessory") and must
 * never surface as a product title. Only an already human-readable (CJK) leaf is
 * usable; otherwise fall back to a neutral label and let the uncertainty note stand.
 */
function categoryName(profile: CategoryProfile): string {
  const leaf = profile.categoryId.split('/').filter(Boolean).at(-1) ?? ''
  return /^[㐀-鿿]/.test(leaf) ? leaf : '商品'
}

function stableId(prefix: string, identity: unknown): string {
  return prefix + '_' + sha256(JSON.stringify(identity)).slice(0, 20)
}

function titleLimit(profile: CategoryProfile): number {
  const rule = profile.platformConstraints.find((item) => item.includes('宝贝标题'))
  const match = rule?.match(/最多\s*(\d+)\s*个汉字/)
  return match?.[1] ? Number(match[1]) : 60
}

function joinTitle(parts: Array<string | undefined>, limit: number): string {
  let title = ''
  for (const part of unique(parts.filter((part): part is string => Boolean(part)))) {
    const next = title ? title + ' ' + part : part
    if ([...next].length <= limit) {
      title = next
      continue
    }
    if (!title) title = [...part].slice(0, limit).join('')
    break
  }
  return title
}

export interface SalesCopyPlan {
  readonly titleCandidates: TitleCandidate[]
  readonly sellingPointCandidates: SellingPointCandidate[]
  readonly source?: 'ai' | 'fallback'
  readonly fallbackReason?: string
}

interface SalesFactsContext {
  readonly confirmed: ProductFact[]
  readonly decisions: Array<z.infer<typeof factDecisionSchema>>
  readonly uncertainties: string[]
  readonly productType: string
  readonly limit: number
}

function resolveSalesFactsContext(facts: ProductFacts, profile: CategoryProfile): SalesFactsContext {
  const candidateFacts = canonicalFacts(facts.facts).filter((fact) => !isInternalFact(fact))
  const decisions = candidateFacts.map((fact) => decisionFor(fact, facts, profile))
  const confirmed = candidateFacts.filter((_, index) => decisions[index]?.accepted === true)
  const uncertainties = unique([
    ...facts.uncertainties,
    ...decisions.filter((decision) => !decision.accepted).map((decision) => decision.key + '：' + decision.value + '（' + decision.reason + '，未用于文案）'),
  ])
  const productType = pickFact(confirmed, ['product_type', 'product_type_name', 'type', 'product_name', 'name', 'title', 'category'])?.value ?? categoryName(profile)
  if (!pickFact(confirmed, ['category', 'product_type', 'product_type_name', 'type', 'product_name', 'name', 'title'])) {
    uncertainties.push('商品类型未确认；标题使用中性占位名称，需人工确认后再发布。')
  }
  return { confirmed, decisions, uncertainties, productType, limit: titleLimit(profile) }
}

/** Deterministic fallback copy; the only source when no AI plan is supplied or the plan is rejected. */
export function buildDeterministicCopy(context: SalesFactsContext, productId: string): SalesCopyPlan {
  const { confirmed, productType, limit } = context
  const brand = pickFact(confirmed, ['brand'])?.value
  const material = pickFact(confirmed, ['material'])?.value
  const color = pickFact(confirmed, ['color', 'colour'])?.value
  const style = pickFact(confirmed, ['style'])?.value
  const size = pickFact(confirmed, ['size', 'dimensions'])?.value
  const craft = pickFact(confirmed, ['craft'])?.value
  const feature = pickFact(confirmed, ['feature', 'function'])?.value

  const titleSpecs: Array<{ kind: TitleCandidate['kind']; parts: Array<string | undefined>; factKeys: string[] }> = [
    { kind: 'search', parts: [productType, brand, material, color], factKeys: ['product_type', 'brand', 'material', 'color'] },
    { kind: 'conversion', parts: [productType, color, style, size], factKeys: ['product_type', 'color', 'style', 'size'] },
    { kind: 'differentiation', parts: [productType, craft, feature, color, brand], factKeys: ['product_type', 'craft', 'feature', 'color', 'brand'] },
    { kind: 'conservative', parts: [productType, color], factKeys: ['product_type', 'color'] },
  ]
  const titleCandidates = titleSpecs.map((spec) => {
    const text = joinTitle(spec.parts, limit)
    return titleCandidateSchema.parse({
      id: stableId('title', { productId, kind: spec.kind, text }),
      kind: spec.kind,
      text,
      characterCount: [...text].length,
      factKeys: unique(spec.parts.flatMap((part) => confirmed.filter((fact) => fact.value === part).map((fact) => fact.key))),
      requiresUserSelection: true,
    })
  })

  const pointOrder = new Map(sellingPointPriority.map((key, index) => [key, index]))
  const pointFacts = [...confirmed]
    .filter((fact) => fact.key !== 'category' && fact.value !== productType)
    .sort((a, b) => (pointOrder.get(a.key.toLowerCase()) ?? 99) - (pointOrder.get(b.key.toLowerCase()) ?? 99) || a.key.localeCompare(b.key))
    .slice(0, 8)
  const sellingPointCandidates = pointFacts.map((fact, index) => sellingPointSchema.parse({
    id: stableId('selling_point', { productId, factKey: fact.key, value: fact.value }),
    kind: ['size', 'dimensions', 'weight', 'length', 'width', 'height', 'included', 'accessories'].includes(fact.key.toLowerCase()) ? 'specification' : index === 0 ? 'fact' : 'detail',
    headline: factLabel(fact),
    body: factLabel(fact) + '：' + fact.value,
    factKeys: [fact.key],
    requiresUserSelection: true,
  }))
  return { titleCandidates, sellingPointCandidates }
}

function titleFactKeys(text: string, confirmed: ProductFact[]): string[] {
  return unique(confirmed.filter((fact) => text.includes(fact.value)).map((fact) => fact.key))
}

function validateAiCopy(plan: AiSalesCopyPlan, context: SalesFactsContext, facts: ProductFacts, profile: CategoryProfile): void {
  const kinds = plan.titles.map((title) => title.kind)
  if (new Set(kinds).size !== plan.titles.length) throw new Error('AI copy must use each title intent kind exactly once')
  const titles = plan.titles.map((title) => title.text)
  if (new Set(titles).size !== titles.length) throw new Error('AI copy titles must be distinct, not relabelled duplicates')
  for (const title of plan.titles) {
    const length = [...title.text].length
    if (length > context.limit) throw new Error('AI copy title exceeds the platform limit of ' + context.limit + ' characters')
  }
  const confirmedByKey = new Map(context.confirmed.map((fact) => [fact.key, fact]))
  const prohibited = unique([...facts.forbiddenClaims, ...profile.prohibitedClaims]).filter((claim) => claim.length > 0)
  const unconfirmedValues = unique(
    facts.facts
      .filter((fact) => !decisionFor(fact, facts, profile).accepted)
      .map((fact) => fact.value)
      .filter((value) => value.length >= 2),
  )
  const text = [
    ...titles,
    ...plan.sellingPoints.flatMap((point) => [point.headline, point.body]),
  ].join(' ')
  const lowered = text.toLowerCase()
  for (const claim of prohibited) {
    if (lowered.includes(claim.toLowerCase())) throw new Error('AI copy contains a prohibited claim: ' + claim)
  }
  for (const value of unconfirmedValues) {
    if (lowered.includes(value.toLowerCase())) throw new Error('AI copy uses an unconfirmed fact value: ' + value)
  }
  const headlines = plan.sellingPoints.map((point) => point.headline)
  if (new Set(headlines).size !== headlines.length) throw new Error('AI copy selling-point headlines must be distinct')
  for (const point of plan.sellingPoints) {
    const unknown = point.factKeys.filter((key) => !confirmedByKey.has(key))
    if (unknown.length > 0) throw new Error('AI copy references unconfirmed fact keys: ' + unknown.join(', '))
    const grounded = point.factKeys.some((key) => (point.headline + ' ' + point.body).includes(confirmedByKey.get(key)!.value))
    if (!grounded) throw new Error('AI copy selling point does not ground any referenced confirmed fact')
  }
}

function toAiCopy(plan: AiSalesCopyPlan, context: SalesFactsContext, productId: string): SalesCopyPlan {
  const titleCandidates = plan.titles.map((title) => titleCandidateSchema.parse({
    id: stableId('title', { productId, kind: title.kind, text: title.text }),
    kind: title.kind,
    text: title.text,
    characterCount: [...title.text].length,
    factKeys: titleFactKeys(title.text, context.confirmed),
    requiresUserSelection: true,
  }))
  const sellingPointCandidates = plan.sellingPoints.map((point) => sellingPointSchema.parse({
    id: stableId('selling_point', { productId, headline: point.headline, body: point.body }),
    kind: point.kind,
    headline: point.headline,
    body: point.body,
    factKeys: unique(point.factKeys),
    requiresUserSelection: true,
  }))
  return { titleCandidates, sellingPointCandidates }
}

export interface SalesCopyPlanningInput {
  readonly facts: ProductFacts
  readonly profile: CategoryProfile
  /** Raw AI copy plan; unknown because it crosses the model boundary. */
  readonly plan?: unknown
  /** Adapter failure to preserve when no usable model plan was returned. */
  readonly fallbackReason?: string | undefined
}

export interface SalesCopyPlanningResult extends SalesCopyPlan {
  readonly source: 'ai' | 'fallback'
  readonly fallbackReason?: string
}

/** Plans titles and selling points. Missing/invalid AI plans fall back to the deterministic template with a visible reason. */
export function planSalesCopy(input: SalesCopyPlanningInput): SalesCopyPlanningResult {
  const context = resolveSalesFactsContext(input.facts, input.profile)
  const fallback = (reason: string): SalesCopyPlanningResult => ({
    ...buildDeterministicCopy(context, input.facts.productId),
    source: 'fallback',
    fallbackReason: reason,
  })
  if (input.plan === undefined) return fallback(input.fallbackReason ?? 'AI sales copy plan was not supplied')
  try {
    const plan = aiSalesCopyPlanSchema.parse(input.plan)
    validateAiCopy(plan, context, input.facts, input.profile)
    return { ...toAiCopy(plan, context, input.facts.productId), source: 'ai' }
  } catch (error) {
    return fallback(error instanceof Error ? error.message : String(error))
  }
}

/**
 * Deterministic, local-only sales copy. Category dictionaries are vocabulary,
 * never product facts; inferred, low-confidence, pending and forbidden claims
 * are excluded from every candidate and surfaced as uncertainties.
 *
 * When `plannedCopy` is supplied it must come from `planSalesCopy`; the strategy
 * schema re-validates it, so an unvalidated payload still fails closed.
 */
export function buildSalesStrategy(facts: ProductFacts, profile: CategoryProfile, plannedCopy?: SalesCopyPlan): SalesStrategy {
  const context = resolveSalesFactsContext(facts, profile)
  const copy = plannedCopy ?? buildDeterministicCopy(context, facts.productId)
  const { confirmed, decisions, uncertainties } = context
  const factsUsed = confirmed.map((fact) => ({ key: fact.key, value: fact.value, evidenceRefs: fact.evidenceRefs }))
  const strategy = salesStrategySchema.parse({
    schemaVersion: SALES_STRATEGY_SCHEMA_VERSION,
    id: stableId('sales_strategy', { productId: facts.productId, categoryId: profile.categoryId, categoryProfileVersion: profile.version, factsUsed }),
    productId: facts.productId,
    categoryId: profile.categoryId,
    categoryProfileVersion: profile.version,
    positioning: '先用商品类型与已确认外观信息建立识别，再用可核验事实降低购买疑虑；不作销量、功效或价格承诺。',
    targetAudienceHypotheses: profile.audienceTerms.slice(0, 3),
    priceBandReferences: profile.priceBands,
    priceGuidance: '商品价格未确认时不判断价格带或价值感；以上仅为类目画像价格带参考。',
    narrativeOrder: ['商品识别', '已确认核心事实', '规格与包装', '待确认事项'],
    factsUsed,
    factDecisions: decisions,
    uncertainties,
    prohibitedClaims: unique([...facts.forbiddenClaims, ...profile.prohibitedClaims]),
    titleCandidates: copy.titleCandidates,
    sellingPointCandidates: copy.sellingPointCandidates,
    selectionRequired: true,
    localOnly: true,
    ...(copy.source ? { copySource: copy.source } : {}),
    ...(copy.fallbackReason ? { copyFallbackReason: copy.fallbackReason } : {}),
  })
  return strategy
}

export function selectTitleCandidate(strategy: SalesStrategy, candidateId: string): TitleCandidate {
  salesStrategySchema.parse(strategy)
  const candidate = strategy.titleCandidates.find((item) => item.id === candidateId)
  if (!candidate) throw new Error('Unknown title candidate: ' + candidateId)
  return candidate
}

export function selectSellingPointCandidate(strategy: SalesStrategy, candidateId: string): SellingPointCandidate {
  salesStrategySchema.parse(strategy)
  const candidate = strategy.sellingPointCandidates.find((item) => item.id === candidateId)
  if (!candidate) throw new Error('Unknown selling-point candidate: ' + candidateId)
  return candidate
}
