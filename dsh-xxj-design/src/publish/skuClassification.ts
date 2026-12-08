import type {
  CategoryProfile,
  SkuClassification,
  SkuClassificationDecision,
  SkuMetadata,
} from '../core/types.ts'

export interface BuildSkuClassificationsInput {
  categoryProfile: CategoryProfile
  skuMetadata: SkuMetadata[]
  decisions?: SkuClassificationDecision[] | undefined
}

export function buildSkuClassifications(input: BuildSkuClassificationsInput): SkuClassification[] {
  const decisions = new Map((input.decisions ?? []).map((decision) => [decision.skuId, decision]))
  const fallbackCategoryId = input.categoryProfile.publishSchema.skuClassification.categories[0]?.id ?? ''

  return input.skuMetadata.map((sku) => {
    const decision = decisions.get(sku.skuId)
    return {
      skuId: sku.skuId,
      categoryId: decision?.categoryId ?? fallbackCategoryId,
      attributeValues: { ...sku.specs, ...(decision?.attributeValues ?? {}) },
      status: decision ? 'confirmed' : 'pending',
    }
  })
}

export function getSkuClassificationIssues(
  categoryProfile: CategoryProfile,
  classifications: SkuClassification[],
): Array<{ skuId: string; code: string; message: string; status: 'needs-human' | 'failed' }> {
  const issues: Array<{ skuId: string; code: string; message: string; status: 'needs-human' | 'failed' }> = []
  const categories = new Map(categoryProfile.publishSchema.skuClassification.categories.map((category) => [category.id, category]))
  const seen = new Set<string>()

  for (const classification of classifications) {
    if (seen.has(classification.skuId)) {
      issues.push({ skuId: classification.skuId, code: 'sku-classification-duplicate', message: 'SKU 分类记录重复', status: 'failed' })
    }
    seen.add(classification.skuId)
    if (classification.status !== 'confirmed') {
      issues.push({ skuId: classification.skuId, code: 'sku-classification-unconfirmed', message: 'SKU 分类尚未人工确认', status: 'needs-human' })
    }
    const category = categories.get(classification.categoryId)
    if (!category) {
      issues.push({ skuId: classification.skuId, code: 'sku-classification-category-invalid', message: 'SKU 分类不在当前类目允许范围内', status: 'failed' })
      continue
    }
    for (const key of category.requiredAttributes) {
      if (!classification.attributeValues[key]?.trim()) {
        issues.push({ skuId: classification.skuId, code: 'sku-classification-attribute-missing', message: 'SKU 分类缺少必填属性：' + key, status: 'needs-human' })
      }
    }
  }

  return issues
}
