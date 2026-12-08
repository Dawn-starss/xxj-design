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
  reviews: ReviewReport[]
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

  const assetChecks: PreflightCheck[] = schema.requiredAssetRoles.map((role) => {
    const asset = input.assets.find((item) => item.role === role)
    if (!asset) return { code: 'required-asset-missing', status: 'needs-human', message: '缺少必需素材角色：' + role, field: role }
    const review = input.reviews[input.assets.indexOf(asset)]
    if (!review) return { code: 'required-asset-review-missing', status: 'needs-human', message: '素材尚未审查：' + role, field: role }
    if (review.status === 'failed') return { code: 'required-asset-review-failed', status: 'failed', message: '素材审查失败：' + role, field: role }
    if (review.status !== 'passed') return { code: 'required-asset-review-pending', status: 'needs-human', message: '素材审查需人工处理：' + role, field: role }
    return { code: 'required-asset-ready', status: 'passed', message: '必需素材已生成并通过本地审查：' + role, field: role }
  })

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
