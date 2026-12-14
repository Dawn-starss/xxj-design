import { z } from 'zod'
import { categoryProfileSchema, publishPreflightReportSchema, reviewReportSchema } from '../core/schemas.ts'
import { sha256 } from '../core/hash.ts'
import type { CategoryProfile, PreflightCheck, ReviewReport } from '../core/types.ts'
import { buildPublishPreflight } from '../publish/preflight.ts'
import { agentDeliveryContractSchema, agentDeliveryHash, type AgentDeliveryContract, type AgentDeliveryProduct } from './delivery.ts'
import { canonicalJson } from './stateSigning.ts'

const nonEmptyString = z.string().min(1)
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)
const reviewStatusSchema = z.enum(['passed', 'failed', 'needs-human'])

export const agentPublishReadinessAssetReportSchema = reviewReportSchema.extend({
  assetId: nonEmptyString,
}).strict()

export const agentPublishReadinessReviewSchema = z.object({
  status: reviewStatusSchema,
  assetReports: z.array(agentPublishReadinessAssetReportSchema).optional(),
}).strict()

export type AgentPublishReadinessAssetReport = z.infer<typeof agentPublishReadinessAssetReportSchema>
export type AgentPublishReadinessReview = z.infer<typeof agentPublishReadinessReviewSchema>

export const AgentPublishReadinessProductSchema = z.object({
  productId: nonEmptyString,
  checklistStatus: reviewStatusSchema,
  preflight: publishPreflightReportSchema,
}).strict()

const readinessAggregateStatusSchema = z.enum(['passed', 'failed', 'needs-human', 'not-evaluated'])

export const AgentPublishReadinessSchema = z.object({
  status: z.enum(['draft', 'publish-ready', 'legacy-unverified']),
  checklistStatus: readinessAggregateStatusSchema,
  preflightStatus: readinessAggregateStatusSchema,
  evaluatedAt: nonEmptyString,
  productionAttempt: z.number().int().positive().optional(),
  assetHashes: z.record(z.string(), sha256Hex).optional(),
  products: z.array(AgentPublishReadinessProductSchema),
  blockers: z.array(z.object({
    code: nonEmptyString,
    status: reviewStatusSchema,
    message: nonEmptyString,
    field: nonEmptyString.optional(),
    skuId: nonEmptyString.optional(),
  }).strict()),
  evidenceHash: sha256Hex,
  reportHash: sha256Hex,
}).strict().superRefine((readiness, context) => {
  if ((readiness.productionAttempt === undefined) !== (readiness.assetHashes === undefined)) {
    context.addIssue({ code: 'custom', message: 'Publish readiness production attempt and asset hashes must be provided together' })
  }
  if (readiness.status === 'legacy-unverified') {
    if (readiness.products.length !== 0 || readiness.checklistStatus !== 'not-evaluated'
      || readiness.preflightStatus !== 'not-evaluated' || readiness.blockers.length !== 0) {
      context.addIssue({ code: 'custom', message: 'Legacy unverified readiness must not contain evaluated products, statuses, or blockers' })
    }
    return
  }
  if (readiness.products.length === 0) context.addIssue({ code: 'custom', path: ['products'], message: 'Evaluated readiness requires at least one product' })
  if (readiness.checklistStatus === 'not-evaluated' || readiness.preflightStatus === 'not-evaluated') {
    context.addIssue({ code: 'custom', message: 'Evaluated readiness cannot use not-evaluated aggregate statuses' })
  }
})

export type AgentPublishReadinessProduct = z.infer<typeof AgentPublishReadinessProductSchema>
export type AgentPublishReadiness = z.infer<typeof AgentPublishReadinessSchema>

export interface BuildAgentPublishReadinessInput {
  readonly delivery: AgentDeliveryContract
  readonly categoryProfile: CategoryProfile
  readonly review: AgentPublishReadinessReview
  readonly productionAttempt: number
  readonly assetHashes: Readonly<Record<string, string>>
  readonly now: string
}

type PublishReadinessStatus = AgentPublishReadinessProduct['checklistStatus']

function aggregateStatus(statuses: readonly PublishReadinessStatus[]): PublishReadinessStatus {
  if (statuses.some((status) => status === 'failed')) return 'failed'
  if (statuses.some((status) => status === 'needs-human')) return 'needs-human'
  return 'passed'
}

function compareCanonical(left: unknown, right: unknown): number {
  const leftJson = canonicalJson(left)
  const rightJson = canonicalJson(right)
  return leftJson < rightJson ? -1 : leftJson > rightJson ? 1 : 0
}

function stableSort<T>(values: readonly T[]): T[] {
  return [...values].sort(compareCanonical)
}

function preflightChecks(product: AgentPublishReadinessProduct): PreflightCheck[] {
  return [
    ...product.preflight.importantAttributeChecks,
    ...product.preflight.skuClassificationChecks,
    ...product.preflight.requiredFieldChecks,
    ...product.preflight.assetChecks,
    ...product.preflight.logisticsChecks,
  ]
}

function withoutReportHash(readiness: AgentPublishReadiness): Omit<AgentPublishReadiness, 'reportHash'> {
  const { reportHash: _reportHash, ...report } = readiness
  return report
}

function selectedTitle(product: AgentDeliveryProduct): string | undefined {
  if (!product.copy.selectedTitleCandidateId) return undefined
  return product.copy.strategy.titleCandidates.find((candidate) => candidate.id === product.copy.selectedTitleCandidateId)?.text
}

function reviewsForProduct(product: AgentDeliveryProduct, review: AgentPublishReadinessReview): Array<ReviewReport & { assetId: string }> {
  const reportsByAssetId = new Map((review.assetReports ?? []).map((report) => [report.assetId, report]))
  return product.imagePlan.items.map((item) => {
    const report = reportsByAssetId.get(item.id)
    if (!report) throw new Error('Agent publish readiness requires a review report for planned asset ' + item.id)
    return { assetId: item.id, status: report.status, issues: report.issues, checkedAt: report.checkedAt, reviewer: report.reviewer }
  })
}

function evidencePayload(input: BuildAgentPublishReadinessInput, products: readonly AgentPublishReadinessProduct[], includeAttemptBinding: boolean): unknown {
  return {
    deliveryHash: agentDeliveryHash(input.delivery),
    categoryProfile: input.categoryProfile,
    review: {
      status: input.review.status,
      assetReports: stableSort(input.review.assetReports ?? []),
    },
    ...(includeAttemptBinding ? { productionAttempt: input.productionAttempt, assetHashes: input.assetHashes } : {}),
    products: products.map((product) => {
      const source = input.delivery.products.find((item) => item.productId === product.productId)!
      return {
        productId: product.productId,
        checklistStatus: source.publishChecklist.status,
        checklistChecks: stableSort(source.publishChecklist.checks),
        preflightStatus: product.preflight.status,
        preflightChecks: stableSort(preflightChecks(product)),
      }
    }),
  }
}

function legacyEvidenceHash(evaluatedAt: string): string {
  return sha256(canonicalJson({ kind: 'agent-publish-readiness-legacy-unverified', evaluatedAt }))
}

export function createLegacyAgentPublishReadiness(now: string): AgentPublishReadiness {
  const report: AgentPublishReadiness = {
    status: 'legacy-unverified',
    checklistStatus: 'not-evaluated',
    preflightStatus: 'not-evaluated',
    evaluatedAt: now,
    products: [],
    blockers: [],
    evidenceHash: legacyEvidenceHash(now),
    reportHash: '',
  }
  return AgentPublishReadinessSchema.parse({ ...report, reportHash: sha256(canonicalJson(withoutReportHash(report))) })
}

export function buildAgentPublishReadiness(input: BuildAgentPublishReadinessInput, options: { readonly includeAttemptBinding?: boolean } = {}): AgentPublishReadiness {
  const includeAttemptBinding = options.includeAttemptBinding ?? true
  const delivery = agentDeliveryContractSchema.parse(input.delivery)
  const categoryProfile = categoryProfileSchema.parse(input.categoryProfile)
  const review = agentPublishReadinessReviewSchema.parse(input.review)
  if (!Number.isInteger(input.productionAttempt) || input.productionAttempt < 1) throw new Error('Agent publish readiness requires a positive production attempt')
  if (delivery.products.length === 0) throw new Error('Agent publish readiness requires at least one delivery product')

  const assetReportIds = (review.assetReports ?? []).map((report) => report.assetId)
  if (new Set(assetReportIds).size !== assetReportIds.length) throw new Error('Agent publish readiness asset report IDs must be unique')
  const plannedAssetIds = new Set(delivery.products.flatMap((product) => product.imagePlan.items.map((item) => item.id)))
  const assetHashIds = Object.keys(input.assetHashes).sort()
  if (assetHashIds.length !== plannedAssetIds.size || assetHashIds.some((assetId) => !plannedAssetIds.has(assetId))) {
    throw new Error('Agent publish readiness asset hashes must cover planned assets exactly')
  }
  if (Object.values(input.assetHashes).some((hash) => !sha256Hex.safeParse(hash).success)) {
    throw new Error('Agent publish readiness asset hashes must be SHA-256 values')
  }
  const unknownAssetReportIds = assetReportIds.filter((assetId) => !plannedAssetIds.has(assetId))
  if (unknownAssetReportIds.length > 0) throw new Error('Agent publish readiness asset reports must reference planned assets only')
  if (review.status !== 'passed' && (review.assetReports?.length ?? 0) !== plannedAssetIds.size) {
    throw new Error('Agent publish readiness requires complete asset-level review reports when aggregate review is not passed')
  }

  const products: AgentPublishReadinessProduct[] = delivery.products.map((product) => ({
    productId: product.productId,
    checklistStatus: product.publishChecklist.status,
    preflight: buildPublishPreflight({
      categoryProfile,
      attributeCandidates: product.specifications.attributes,
      skuMetadata: product.specifications.skus,
      skuClassifications: product.specifications.skuClassifications,
      assets: product.imagePlan.items,
      reviews: reviewsForProduct(product, review),
      title: selectedTitle(product),
      logistics: product.specifications.logistics,
      checkedAt: input.now,
    }),
  }))

  const blockers: PreflightCheck[] = []
  for (const product of delivery.products) {
    blockers.push(...stableSort(product.publishChecklist.checks.filter((check) => check.status !== 'passed')))
  }
  for (const product of products) {
    blockers.push(...stableSort(preflightChecks(product).filter((check) => check.status !== 'passed')))
  }
  if (review.status !== 'passed') {
    blockers.push({
      code: 'review.' + review.status,
      status: review.status,
      message: review.status === 'failed' ? '素材审核未通过' : '素材审核需要人工处理',
      field: 'review',
    })
  }
  for (const report of stableSort(review.assetReports ?? [])) {
    if (report.status === 'passed') continue
    blockers.push({
      code: 'asset-review.' + report.status,
      status: report.status,
      message: report.status === 'failed' ? '素材审核未通过：' + report.assetId : '素材审核需要人工处理：' + report.assetId,
      field: report.assetId,
    })
  }

  const checklistStatus = aggregateStatus(products.map((product) => product.checklistStatus))
  const preflightStatus = aggregateStatus(products.map((product) => product.preflight.status))
  const reviewPassed = review.status === 'passed' && (review.assetReports ?? []).every((report) => report.status === 'passed')
  const report: AgentPublishReadiness = {
    status: checklistStatus === 'passed' && preflightStatus === 'passed' && reviewPassed ? 'publish-ready' : 'draft',
    checklistStatus,
    preflightStatus,
    evaluatedAt: input.now,
    ...(includeAttemptBinding ? { productionAttempt: input.productionAttempt, assetHashes: input.assetHashes } : {}),
    products,
    blockers,
    evidenceHash: sha256(canonicalJson(evidencePayload({ ...input, delivery, categoryProfile, review }, products, includeAttemptBinding))),
    reportHash: '',
  }
  return AgentPublishReadinessSchema.parse({ ...report, reportHash: sha256(canonicalJson(withoutReportHash(report))) })
}

export function verifyAgentPublishReadiness(readiness: AgentPublishReadiness, input: BuildAgentPublishReadinessInput): void {
  const parsed = AgentPublishReadinessSchema.parse(readiness)
  if (parsed.status === 'legacy-unverified') {
    if (parsed.evidenceHash !== legacyEvidenceHash(parsed.evaluatedAt)) {
      throw new Error('Agent publish readiness legacy evidenceHash does not match its stable legacy marker')
    }
    if (parsed.reportHash !== sha256(canonicalJson(withoutReportHash(parsed)))) {
      throw new Error('Agent publish readiness reportHash does not match its contents')
    }
    return
  }
  const legacyAttemptOneReceipt = input.productionAttempt === 1
    && parsed.productionAttempt === undefined
    && parsed.assetHashes === undefined
  if (input.productionAttempt >= 2 && (parsed.productionAttempt === undefined || parsed.assetHashes === undefined)) {
    throw new Error('Agent publish readiness requires production attempt and asset hash binding for restarted production')
  }
  if (parsed.productionAttempt !== undefined && parsed.productionAttempt !== input.productionAttempt) {
    throw new Error('Agent publish readiness production attempt does not match the current input')
  }
  if (parsed.assetHashes !== undefined && canonicalJson(parsed.assetHashes) !== canonicalJson(input.assetHashes)) {
    throw new Error('Agent publish readiness asset hashes do not match the current input')
  }
  const expected = buildAgentPublishReadiness(input, { includeAttemptBinding: !legacyAttemptOneReceipt })

  if (parsed.evidenceHash !== expected.evidenceHash) {
    throw new Error('Agent publish readiness evidenceHash mismatch: stale or tampered input evidence')
  }
  if (parsed.status !== expected.status) throw new Error('Agent publish readiness status does not match the current input')
  if (canonicalJson(parsed.products) !== canonicalJson(expected.products)) {
    throw new Error('Agent publish readiness products do not match the current input')
  }
  if (parsed.reportHash !== sha256(canonicalJson(withoutReportHash(parsed)))) {
    throw new Error('Agent publish readiness reportHash does not match its contents')
  }
  if (canonicalJson(withoutReportHash(parsed)) !== canonicalJson(withoutReportHash(expected))) {
    throw new Error('Agent publish readiness report does not match the current input')
  }
}
