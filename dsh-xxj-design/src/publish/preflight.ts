import type {
  AssetSpec,
  AttributeCandidate,
  CategoryProfile,
  PreflightCheck,
  PublishLogistics,
  PublishPreflightReport,
  ReviewReport,
  SkuClassification,
  SkuMetadata,
} from '../core/types.ts'
import { getConfirmedAttributeValues } from './attributes.ts'
import { getSkuClassificationIssues } from './skuClassification.ts'

export interface BuildPublishPreflightInput {
  categoryProfile: CategoryProfile
  attributeCandidates: AttributeCandidate[]
  skuMetadata: SkuMetadata[]
  skuClassifications: SkuClassification[]
  assets: AssetSpec[]
  reviews: Array<ReviewReport & { assetId?: string | undefined }>
  title?: string | undefined
  logistics?: PublishLogistics | undefined
  checkedAt?: string | undefined
}

function overallStatus(checks: PreflightCheck[]): PublishPreflightReport['status'] {
  if (checks.some((check) => check.status === 'failed')) return 'failed'
  if (checks.some((check) => check.status === 'needs-human')) return 'needs-human'
  return 'passed'
}

export function buildPublishPreflight(input: BuildPublishPreflightInput): PublishPreflightReport {
  const confirmedValues = getConfirmedAttributeValues(input.attributeCandidates)
  const schema = input.categoryProfile.publishSchema
  const importantAttributeChecks: PreflightCheck[] = schema.importantAttributes
    .filter((definition) => !definition.deprecated)
    .map((definition) => {
      const value = confirmedValues[definition.key]
      if (!value) {
        return {
          code: 'important-attribute-missing',
          status: definition.required ? 'needs-human' : 'needs-human',
          message: definition.required ? '必填重要属性尚未确认：' + definition.label : '重要属性尚未确认：' + definition.label,
          field: definition.key,
        }
      }
      if (definition.allowedValues && !definition.allowedValues.includes(value)) {
        return {
          code: 'important-attribute-invalid',
          status: 'failed',
          message: definition.label + '不在允许值范围内：' + value,
          field: definition.key,
        }
      }
      return { code: 'important-attribute-confirmed', status: 'passed', message: definition.label + '已确认', field: definition.key }
    })

  const requiredFieldChecks: PreflightCheck[] = schema.requiredProductFields.map((field) => {
    if (field === 'title') {
      return input.title?.trim()
        ? { code: 'required-field-title', status: 'passed', message: '商品标题已填写', field }
        : { code: 'required-field-title', status: 'needs-human', message: '商品标题尚未填写', field }
    }
    return { code: 'required-field-unsupported', status: 'needs-human', message: '尚不能自动校验必填字段：' + field, field }
  })

  const assetIds = input.assets.map((asset) => asset.id)
  const reviewIds = input.reviews.map((review) => review.assetId)
  const hasIdentifiedReviews = reviewIds.some((assetId) => assetId !== undefined)
  const reviewCoverageChecks: PreflightCheck[] = []
  if (new Set(assetIds).size !== assetIds.length) {
    reviewCoverageChecks.push({ code: 'asset-id-duplicate', status: 'failed', message: '素材 ID 必须唯一' })
  }
  if (hasIdentifiedReviews) {
    if (reviewIds.some((assetId) => assetId === undefined)) {
      reviewCoverageChecks.push({ code: 'asset-review-id-missing', status: 'failed', message: '素材审核报告必须全部关联素材 ID' })
    }
    const identifiedIds = reviewIds.filter((assetId): assetId is string => assetId !== undefined)
    if (new Set(identifiedIds).size !== identifiedIds.length) {
      reviewCoverageChecks.push({ code: 'asset-review-id-duplicate', status: 'failed', message: '素材审核报告 ID 必须唯一' })
    }
    if (identifiedIds.some((assetId) => !assetIds.includes(assetId))) {
      reviewCoverageChecks.push({ code: 'asset-review-id-unknown', status: 'failed', message: '素材审核报告引用了未知素材' })
    }
    if (identifiedIds.length !== assetIds.length || assetIds.some((assetId) => !identifiedIds.includes(assetId))) {
      reviewCoverageChecks.push({ code: 'asset-review-coverage-incomplete', status: 'needs-human', message: '素材审核报告必须精确覆盖全部素材' })
    }
  } else if (input.assets.length !== 1 || input.reviews.length !== 1) {
    reviewCoverageChecks.push({ code: 'asset-review-id-required', status: 'needs-human', message: '多素材预检需要带素材 ID 的审核报告' })
  }
  const reviewsByAssetId = hasIdentifiedReviews
    ? new Map(input.reviews.filter((review) => review.assetId !== undefined).map((review) => [review.assetId!, review]))
    : new Map(input.assets.length === 1 && input.reviews.length === 1 ? [[input.assets[0]!.id, input.reviews[0]!]] : [])
  const assetChecks: PreflightCheck[] = [
    ...schema.requiredAssetRoles.map((role): PreflightCheck => {
      const matchingAssets = input.assets.filter((item) => item.role === role)
      const asset = matchingAssets[0]
      if (!asset) return { code: 'required-asset-missing', status: 'needs-human', message: '缺少必需素材角色：' + role, field: role }
      const reviews = matchingAssets.map((asset) => reviewsByAssetId.get(asset.id))
      if (reviews.some((review) => !review)) return { code: 'required-asset-review-missing', status: 'needs-human', message: '素材尚未审查：' + role, field: role }
      if (reviews.some((review) => review!.status === 'failed')) return { code: 'required-asset-review-failed', status: 'failed', message: '素材审查失败：' + role, field: role }
      if (reviews.some((review) => review!.status !== 'passed')) return { code: 'required-asset-review-pending', status: 'needs-human', message: '素材审查需人工处理：' + role, field: role }
      return { code: 'required-asset-ready', status: 'passed', message: '必需素材已生成并通过本地审查：' + role, field: role }
    }),
    ...input.reviews.filter((review) => review.status !== 'passed').map((review): PreflightCheck => ({
      code: 'asset-review-not-passed', status: review.status, message: '素材审核尚未通过', ...(review.assetId ? { field: review.assetId } : {}),
    })),
    ...reviewCoverageChecks,
  ]

  const logisticsKeys: Array<keyof PublishLogistics> = ['dispatchTime', 'dispatchLocation', 'deliveryMethod', 'returnService']
  const logisticsChecks: PreflightCheck[] = schema.requiredLogisticsFields.map((field) => {
    const key = field as keyof PublishLogistics
    const supported = logisticsKeys.includes(key)
    const value = supported ? input.logistics?.[key] : undefined
    return value?.trim()
      ? { code: 'logistics-field-ready', status: 'passed', message: '物流字段已填写：' + field, field }
      : { code: 'logistics-field-missing', status: 'needs-human', message: supported ? '物流字段尚未填写：' + field : '尚不能自动校验物流字段：' + field, field }
  })

  const skuClassificationChecks: PreflightCheck[] = []
  if (schema.skuClassification.required) {
    if (input.skuMetadata.length === 0) {
      skuClassificationChecks.push({ code: 'sku-metadata-missing', status: 'needs-human', message: '尚未提供 SKU；请先完成销售属性并确认 SKU 分类' })
    } else if (input.skuClassifications.length !== input.skuMetadata.length) {
      skuClassificationChecks.push({ code: 'sku-classification-count-mismatch', status: 'failed', message: 'SKU 分类数量与 SKU 元数据不一致' })
    }
    for (const issue of getSkuClassificationIssues(input.categoryProfile, input.skuClassifications)) {
      skuClassificationChecks.push({ code: issue.code, status: issue.status, message: issue.message, skuId: issue.skuId })
    }
    if (input.skuMetadata.length > 0 && input.skuClassifications.length === input.skuMetadata.length && skuClassificationChecks.length === 0) {
      skuClassificationChecks.push({ code: 'sku-classification-ready', status: 'passed', message: '全部 SKU 分类已确认' })
    }
  } else {
    skuClassificationChecks.push({ code: 'sku-classification-not-required', status: 'passed', message: '当前类目未要求 SKU 分类' })
  }

  const allChecks = [...importantAttributeChecks, ...requiredFieldChecks, ...assetChecks, ...logisticsChecks, ...skuClassificationChecks]
  const status = overallStatus(allChecks)
  return {
    status,
    checkedAt: input.checkedAt ?? new Date().toISOString(),
    categoryId: input.categoryProfile.categoryId,
    canAutoPublish: status === 'passed',
    importantAttributeChecks,
    skuClassificationChecks,
    requiredFieldChecks,
    assetChecks,
    logisticsChecks,
  }
}
