import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import type { CategoryProfile, ProductSourceImage } from '../core/types.ts'

const nonEmptyString = z.string().trim().min(1)
const stringRecord = z.record(z.string(), z.string())
const nonNegativeInteger = z.number().int().nonnegative()

export const skuCandidateSchema = z.object({
  productId: nonEmptyString,
  candidateKey: nonEmptyString,
  name: nonEmptyString,
  specs: stringRecord,
  evidenceRefs: z.array(z.string()),
  confidence: z.enum(['low', 'medium', 'high']),
  status: z.enum(['pending', 'confirmed', 'rejected']),
  proposedSourceImageIds: z.array(nonEmptyString),
}).strict()

export type SkuCandidate = z.infer<typeof skuCandidateSchema>

export const skuConfirmationDecisionSchema = z.object({
  candidateKey: nonEmptyString,
  action: z.enum(['confirm', 'reject']),
  name: nonEmptyString.optional(),
  specs: stringRecord.optional(),
  categoryId: nonEmptyString.optional(),
  attributeValues: stringRecord.optional(),
  sourceImageId: nonEmptyString.optional(),
  reason: z.string().optional(),
}).strict()

export type SkuConfirmationDecision = z.infer<typeof skuConfirmationDecisionSchema>

export const skuRecordSchema = z.object({
  skuId: nonEmptyString,
  candidateKey: nonEmptyString,
  productId: nonEmptyString,
  name: nonEmptyString,
  specs: stringRecord,
  sourceImageId: nonEmptyString,
  sourceHash: nonEmptyString,
  categoryId: z.string(),
  attributeValues: stringRecord,
  confirmationRevision: nonNegativeInteger,
}).strict()

export type SkuRecord = z.infer<typeof skuRecordSchema>

export const skuMatrixSchema = z.object({
  dimensions: z.array(z.string()),
  rows: z.array(z.object({
    skuId: nonEmptyString,
    values: stringRecord,
  }).strict()),
}).strict()

export type SkuMatrix = z.infer<typeof skuMatrixSchema>

export const skuConflictSchema = z.object({
  code: nonEmptyString,
  message: nonEmptyString,
  candidateKey: nonEmptyString.optional(),
  skuId: nonEmptyString.optional(),
  field: nonEmptyString.optional(),
}).strict()

export type SkuConflict = z.infer<typeof skuConflictSchema>

/**
 * Learning data is advisory input only. It never supplies an image, confirms a
 * candidate, or writes a record. Suggestions are usable only when
 * sourceEventIds contains at least one event; absent or empty provenance makes
 * the context advisory-empty. The optional arrays are reference suggestions for
 * a caller that wants to present choices to a human.
 */
export const skuLearningContextSchema = z.object({
  suggestedCategoryId: nonEmptyString.optional(),
  suggestedSpecKeys: z.array(nonEmptyString).optional(),
  sourceEventIds: z.array(nonEmptyString).optional(),
  evidenceRefs: z.array(z.string()).optional(),
}).strict()

export type SkuLearningContext = z.infer<typeof skuLearningContextSchema>

export const skuPlanSchema = z.object({
  productId: nonEmptyString,
  categoryId: z.string(),
  candidates: z.array(skuCandidateSchema),
  records: z.array(skuRecordSchema),
  matrix: skuMatrixSchema,
  conflicts: z.array(skuConflictSchema),
  status: z.enum(['pending', 'confirmed', 'failed']),
  proposedHash: nonEmptyString,
  confirmationRevision: nonNegativeInteger.optional(),
}).strict()

export type SkuPlan = z.infer<typeof skuPlanSchema>

export interface ProposeSkuPlanInput {
  productId: string
  categoryProfile: CategoryProfile
  sourceImages: ProductSourceImage[]
  learningContext?: SkuLearningContext | undefined
  /**
   * Understood primary source image id. Only orders the pending candidates so the
   * primary image is offered first; identities and proposedHash stay order-insensitive.
   */
  readonly primaryImageId?: string | undefined
}

export interface ConfirmSkuPlanInput {
  plan: SkuPlan
  categoryProfile: CategoryProfile
  sourceImages: ProductSourceImage[]
  decisions: SkuConfirmationDecision[]
  confirmationRevision: number
}

interface SourceIdentity {
  id: string
  hash: string
}

interface NormalizedRecordInput {
  record: SkuRecord
  candidate: SkuCandidate
}

function sourceIdentity(image: ProductSourceImage): SourceIdentity {
  return { id: image.id, hash: image.hash }
}

function sortedSourceIdentities(images: readonly ProductSourceImage[]): SourceIdentity[] {
  return images.map(sourceIdentity).sort((left, right) => {
    const byId = left.id.localeCompare(right.id)
    return byId === 0 ? left.hash.localeCompare(right.hash) : byId
  })
}

function proposedHash(productId: string, categoryProfile: CategoryProfile, images: readonly ProductSourceImage[]): string {
  return sha256(stableJson({
    productId,
    categoryId: categoryProfile.categoryId,
    categoryVersion: categoryProfile.version,
    publishSchemaVersion: categoryProfile.publishSchema.version,
    sourceImages: sortedSourceIdentities(images),
  }))
}

function candidateKey(productId: string, image: SourceIdentity): string {
  return sha256(stableJson([productId, image.id, image.hash]))
}

function skuId(productId: string, candidate: SkuCandidate, specs: Record<string, string>, image: SourceIdentity): string {
  return 'sku_' + sha256(stableJson([productId, candidate.candidateKey, specs, image.id, image.hash])).slice(0, 24)
}

function conflict(
  code: string,
  message: string,
  details: { candidateKey?: string | undefined; skuId?: string | undefined; field?: string | undefined } = {},
): SkuConflict {
  return {
    code,
    message,
    ...(details.candidateKey !== undefined ? { candidateKey: details.candidateKey } : {}),
    ...(details.skuId !== undefined ? { skuId: details.skuId } : {}),
    ...(details.field !== undefined ? { field: details.field } : {}),
  }
}

function sourceCollectionConflicts(images: readonly ProductSourceImage[]): SkuConflict[] {
  const conflicts: SkuConflict[] = []
  const ids = new Map<string, string>()
  const hashes = new Map<string, string>()
  for (const image of images) {
    if (!image.id.trim() || !image.hash.trim()) {
      conflicts.push(conflict('invalid-source-image', '源图 ID 与 hash 必须非空'))
      continue
    }
    const previousHash = ids.get(image.id)
    if (previousHash !== undefined && previousHash !== image.hash) {
      conflicts.push(conflict('duplicate-source-id', '同一源图 ID 对应多个 hash', { field: image.id }))
    } else {
      ids.set(image.id, image.hash)
    }
    const previousId = hashes.get(image.hash)
    if (previousId !== undefined && previousId !== image.id) {
      conflicts.push(conflict('duplicate-source-identity', '同一 product 内存在重复源图 hash', { field: image.hash }))
    } else {
      hashes.set(image.hash, image.id)
    }
  }
  return conflicts
}

function normalizeStringRecord(
  value: Record<string, string>,
  label: string,
  candidate: SkuCandidate,
): { value: Record<string, string> | undefined; conflicts: SkuConflict[] } {
  const normalized: Record<string, string> = {}
  const conflicts: SkuConflict[] = []
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = rawKey.trim()
    const trimmedValue = rawValue.trim()
    if (!key) {
      conflicts.push(conflict('invalid-spec-key', label + ' 的 key 不得为空', { candidateKey: candidate.candidateKey, field: rawKey }))
      continue
    }
    if (!trimmedValue) {
      conflicts.push(conflict('invalid-spec-value', label + ' 的值不得为空：' + key, { candidateKey: candidate.candidateKey, field: key }))
      continue
    }
    if (Object.hasOwn(normalized, key)) {
      conflicts.push(conflict('duplicate-normalized-key', label + ' 规范化后 key 重复：' + key, { candidateKey: candidate.candidateKey, field: key }))
      continue
    }
    normalized[key] = trimmedValue
  }
  return { value: conflicts.length === 0 ? normalized : undefined, conflicts }
}

function canonicalSpecs(specs: Record<string, string>): string {
  return stableJson(Object.fromEntries(Object.entries(specs).sort(([left], [right]) => left.localeCompare(right))))
}

function categoryFor(
  categoryProfile: CategoryProfile,
  categoryId: string | undefined,
  candidate: SkuCandidate,
  required: boolean,
): { categoryId: string; category?: CategoryProfile['publishSchema']['skuClassification']['categories'][number]; conflicts: SkuConflict[] } {
  const conflicts: SkuConflict[] = []
  if (!categoryId) {
    if (required) {
      conflicts.push(conflict('classification-required', 'SKU 分类为必填项', { candidateKey: candidate.candidateKey, field: 'categoryId' }))
    }
    return { categoryId: '', conflicts }
  }
  const category = categoryProfile.publishSchema.skuClassification.categories.find((item) => item.id === categoryId)
  if (!category) {
    conflicts.push(conflict('invalid-category', 'SKU 分类不在当前类目允许范围内', { candidateKey: candidate.candidateKey, field: 'categoryId' }))
    return { categoryId, conflicts }
  }
  if (required && category.requiredAttributes.length === 0) {
    conflicts.push(conflict('required-attributes-empty', 'SKU 分类必须声明 requiredAttributes', { candidateKey: candidate.candidateKey, field: 'requiredAttributes' }))
  }
  return { categoryId, category, conflicts }
}

const placeholderAttributeValue = /^(?:未知|不详|未提供|暂无|待确认|不写尺寸|不写材质|无|unknown|n\/?a|none|null)$/i

function validateCategoryValues(
  categoryProfile: CategoryProfile,
  candidate: SkuCandidate,
  categoryId: string,
  specs: Record<string, string>,
  attributeValues: Record<string, string>,
): SkuConflict[] {
  const conflicts: SkuConflict[] = []
  const category = categoryProfile.publishSchema.skuClassification.categories.find((item) => item.id === categoryId)
  if (category) {
    for (const key of category.requiredAttributes) {
      const value = attributeValues[key] ?? specs[key]
      if (!value?.trim()) {
        conflicts.push(conflict('required-attribute-missing', 'SKU 分类缺少必填属性：' + key, { candidateKey: candidate.candidateKey, field: key }))
      } else if (placeholderAttributeValue.test(value.trim())) {
        conflicts.push(conflict('placeholder-attribute-value', 'SKU 必填属性不能使用未知占位值：' + key, { candidateKey: candidate.candidateKey, field: key }))
      }
    }
  }
  for (const definition of categoryProfile.publishSchema.importantAttributes) {
    if (!definition.allowedValues) continue
    const value = attributeValues[definition.key] ?? specs[definition.key]
    if (value !== undefined && !definition.allowedValues.includes(value)) {
      conflicts.push(conflict('invalid-attribute-value', '属性值不在允许范围内：' + definition.key, { candidateKey: candidate.candidateKey, field: definition.key }))
    }
  }
  return conflicts
}

export function proposeSkuPlan(input: ProposeSkuPlanInput): SkuPlan {
  const conflicts = sourceCollectionConflicts(input.sourceImages)
  let orderedImages: readonly ProductSourceImage[] = input.sourceImages
  if (input.primaryImageId !== undefined) {
    const primary = input.sourceImages.find((image) => image.id === input.primaryImageId)
    if (!primary) {
      conflicts.push(conflict('primary-image-not-found', '推荐主图不在当前 sourceImages 集合内', { field: 'primaryImageId' }))
    } else {
      orderedImages = [primary, ...input.sourceImages.filter((image) => image !== primary)]
    }
  }
  const candidates: SkuCandidate[] = []
  const seenCandidateKeys = new Set<string>()
  for (const image of orderedImages) {
    const identity = sourceIdentity(image)
    const key = candidateKey(input.productId, identity)
    if (seenCandidateKeys.has(key)) {
      conflicts.push(conflict('duplicate-source-identity', '同一源图身份只能产生一个候选 SKU', { candidateKey: key, field: image.id }))
      continue
    }
    seenCandidateKeys.add(key)
    candidates.push({
      productId: input.productId,
      candidateKey: key,
      name: image.id,
      specs: {},
      evidenceRefs: ['source:' + image.id],
      confidence: 'low',
      status: 'pending',
      proposedSourceImageIds: [image.id],
    })
  }
  return {
    productId: input.productId,
    categoryId: '',
    candidates,
    records: [],
    matrix: buildSkuMatrix([]),
    conflicts,
    status: conflicts.length > 0 ? 'failed' : 'pending',
    proposedHash: proposedHash(input.productId, input.categoryProfile, input.sourceImages),
  }
}

export function buildSkuMatrix(records: readonly SkuRecord[]): SkuMatrix {
  const dimensions = [...new Set(records.flatMap((record) => Object.keys(record.specs)))].sort((left, right) => left.localeCompare(right))
  return {
    dimensions,
    rows: records.map((record) => ({
      skuId: record.skuId,
      values: Object.fromEntries(dimensions.map((dimension) => [dimension, record.specs[dimension] ?? ''])),
    })),
  }
}

export function confirmSkuPlan(input: ConfirmSkuPlanInput): SkuPlan {
  const conflicts: SkuConflict[] = [...input.plan.conflicts, ...sourceCollectionConflicts(input.sourceImages)]
  const proposedHashMatches = input.plan.proposedHash === proposedHash(input.plan.productId, input.categoryProfile, input.sourceImages)
  if (!proposedHashMatches) {
    conflicts.push(conflict('proposed-hash-mismatch', 'SKU 计划与当前源图或类目快照不一致', { field: 'proposedHash' }))
  }
  const sourceById = new Map(input.sourceImages.map((image) => [image.id, image]))
  const seenDecisions = new Set<string>()
  const acceptedRecords: NormalizedRecordInput[] = []
  const candidates = input.plan.candidates.map((candidate) => ({ ...candidate, specs: { ...candidate.specs }, proposedSourceImageIds: [...candidate.proposedSourceImageIds] }))
  const candidateByKeyMutable = new Map(candidates.map((candidate) => [candidate.candidateKey, candidate]))
  const requiredClassification = input.categoryProfile.publishSchema.skuClassification.required
  let planCategoryId = input.plan.categoryId

  for (const decision of input.decisions) {
    if (seenDecisions.has(decision.candidateKey)) {
      conflicts.push(conflict('duplicate-decision', '同一 candidateKey 存在重复确认决定', { candidateKey: decision.candidateKey }))
      continue
    }
    seenDecisions.add(decision.candidateKey)
    const candidate = candidateByKeyMutable.get(decision.candidateKey)
    if (!candidate) {
      conflicts.push(conflict('unknown-candidate', '确认决定引用了未知 candidateKey', { candidateKey: decision.candidateKey }))
      continue
    }
    if (candidate.productId !== input.plan.productId) {
      conflicts.push(conflict('candidate-product-mismatch', '候选 SKU 不属于当前 product', { candidateKey: decision.candidateKey }))
      continue
    }
    if (decision.action === 'reject') {
      candidate.status = 'rejected'
      continue
    }

    const conflictsBefore = conflicts.length
    if (!decision.sourceImageId) {
      conflicts.push(conflict('source-image-required', '确认 SKU 必须显式选择源图', { candidateKey: decision.candidateKey, field: 'sourceImageId' }))
    } else if (!candidate.proposedSourceImageIds.includes(decision.sourceImageId)) {
      conflicts.push(conflict('source-image-not-proposed', '所选源图不属于该候选的 proposedSourceImageIds', { candidateKey: decision.candidateKey, field: 'sourceImageId' }))
    }
    const source = decision.sourceImageId ? sourceById.get(decision.sourceImageId) : undefined
    if (decision.sourceImageId && !source) {
      conflicts.push(conflict('source-image-not-found', '所选源图不在当前 sourceImages 集合内', { candidateKey: decision.candidateKey, field: 'sourceImageId' }))
    }
    const normalizedSpecs = normalizeStringRecord({ ...candidate.specs, ...(decision.specs ?? {}) }, '规格', candidate)
    conflicts.push(...normalizedSpecs.conflicts)
    const normalizedAttributes = normalizeStringRecord(decision.attributeValues ?? {}, '属性', candidate)
    conflicts.push(...normalizedAttributes.conflicts)
    const selectedCategoryId = decision.categoryId ?? (planCategoryId || undefined)
    const selectedCategory = categoryFor(input.categoryProfile, selectedCategoryId, candidate, requiredClassification)
    conflicts.push(...selectedCategory.conflicts)
    if (selectedCategory.categoryId) {
      if (planCategoryId && planCategoryId !== selectedCategory.categoryId) {
        conflicts.push(conflict('category-mismatch', '同一 SKU 计划只能确认一个分类', { candidateKey: decision.candidateKey, field: 'categoryId' }))
      } else {
        planCategoryId = selectedCategory.categoryId
      }
    }
    if (normalizedSpecs.value && normalizedAttributes.value) {
      conflicts.push(...validateCategoryValues(input.categoryProfile, candidate, selectedCategory.categoryId, normalizedSpecs.value, normalizedAttributes.value))
    }

    if (conflicts.length !== conflictsBefore || !proposedHashMatches || !decision.sourceImageId || !source || !normalizedSpecs.value || !normalizedAttributes.value) {
      continue
    }
    const identity = sourceIdentity(source)
    const record: SkuRecord = {
      skuId: skuId(input.plan.productId, candidate, normalizedSpecs.value, identity),
      candidateKey: candidate.candidateKey,
      productId: input.plan.productId,
      name: decision.name?.trim() || candidate.name,
      specs: normalizedSpecs.value,
      sourceImageId: source.id,
      sourceHash: source.hash,
      categoryId: selectedCategory.categoryId,
      attributeValues: normalizedAttributes.value,
      confirmationRevision: input.confirmationRevision,
    }
    acceptedRecords.push({ record, candidate })
  }

  const records: SkuRecord[] = []
  const specOwners = new Map<string, string>()
  const sourceOwners = new Map<string, string>()
  for (const accepted of acceptedRecords) {
    const specIdentity = canonicalSpecs(accepted.record.specs)
    const previousSpecOwner = specOwners.get(specIdentity)
    if (previousSpecOwner !== undefined) {
      conflicts.push(conflict('duplicate-spec-combination', '多个已确认 SKU 使用了相同规格组合', { candidateKey: accepted.candidate.candidateKey, skuId: accepted.record.skuId }))
      continue
    }
    const previousSourceOwner = sourceOwners.get(accepted.record.sourceImageId)
    if (previousSourceOwner !== undefined) {
      conflicts.push(conflict('same-source-multiple-skus', '同一源图被多个已确认 SKU 使用', { candidateKey: accepted.candidate.candidateKey, skuId: accepted.record.skuId, field: 'sourceImageId' }))
      continue
    }
    specOwners.set(specIdentity, accepted.record.skuId)
    sourceOwners.set(accepted.record.sourceImageId, accepted.record.skuId)
    records.push(accepted.record)
    accepted.candidate.status = 'confirmed'
  }

  const allCandidatesResolved = candidates.length > 0 && candidates.every((candidate) => candidate.status === 'confirmed' || candidate.status === 'rejected')
  const status = conflicts.length > 0 ? 'failed' : records.length > 0 && allCandidatesResolved ? 'confirmed' : 'pending'
  return {
    productId: input.plan.productId,
    categoryId: planCategoryId,
    candidates,
    records,
    matrix: buildSkuMatrix(records),
    conflicts,
    status,
    proposedHash: input.plan.proposedHash,
    confirmationRevision: input.confirmationRevision,
  }
}

export function validateSkuPlan(
  plan: SkuPlan,
  categoryProfile: CategoryProfile,
  sourceImages: ProductSourceImage[],
): SkuConflict[] {
  const parsed = skuPlanSchema.safeParse(plan)
  if (!parsed.success) {
    return [conflict('invalid-sku-plan', 'SKU 计划不符合契约 schema')]
  }
  const conflicts: SkuConflict[] = [...plan.conflicts, ...sourceCollectionConflicts(sourceImages)]
  if (plan.proposedHash !== proposedHash(plan.productId, categoryProfile, sourceImages)) {
    conflicts.push(conflict('proposed-hash-mismatch', 'SKU 计划与当前源图或类目快照不一致', { field: 'proposedHash' }))
  }
  const candidates = new Map(plan.candidates.map((candidate) => [candidate.candidateKey, candidate]))
  const sources = new Map(sourceImages.map((image) => [image.id, image]))
  if (candidates.size !== plan.candidates.length) {
    conflicts.push(conflict('duplicate-candidate-key', 'SKU 计划存在重复 candidateKey'))
  }
  for (const candidate of plan.candidates) {
    if (candidate.productId !== plan.productId) {
      conflicts.push(conflict('candidate-product-mismatch', '候选 SKU 不属于当前 product', { candidateKey: candidate.candidateKey }))
    }
    if (candidate.proposedSourceImageIds.length !== 1) {
      conflicts.push(conflict('invalid-proposed-source-images', '每个候选必须且只能提出一个源图', { candidateKey: candidate.candidateKey, field: 'proposedSourceImageIds' }))
      continue
    }
    const sourceId = candidate.proposedSourceImageIds[0]
    const source = sourceId ? sources.get(sourceId) : undefined
    if (!source) {
      conflicts.push(conflict('source-image-not-found', '候选源图不在当前 sourceImages 集合内', { candidateKey: candidate.candidateKey, field: sourceId }))
      continue
    }
    if (candidate.candidateKey !== candidateKey(plan.productId, sourceIdentity(source))) {
      conflicts.push(conflict('candidate-key-mismatch', 'candidateKey 与 productId、源图 ID 和 hash 不一致', { candidateKey: candidate.candidateKey, field: 'candidateKey' }))
    }
  }

  const recordsByCandidate = new Map<string, SkuRecord>()
  const skuIds = new Set<string>()
  const specOwners = new Map<string, string>()
  const sourceOwners = new Map<string, string>()
  for (const record of plan.records) {
    const candidate = candidates.get(record.candidateKey)
    if (!candidate) {
      conflicts.push(conflict('unknown-candidate', 'SKU 记录引用了未知 candidateKey', { candidateKey: record.candidateKey, skuId: record.skuId }))
      continue
    }
    if (recordsByCandidate.has(record.candidateKey)) {
      conflicts.push(conflict('duplicate-candidate-record', '同一候选产生了多个 SKU 记录', { candidateKey: record.candidateKey, skuId: record.skuId }))
    }
    recordsByCandidate.set(record.candidateKey, record)
    if (candidate.status !== 'confirmed') {
      conflicts.push(conflict('record-candidate-not-confirmed', 'SKU 记录对应的候选尚未确认', { candidateKey: record.candidateKey, skuId: record.skuId }))
    }
    if (record.productId !== plan.productId || candidate.productId !== record.productId) {
      conflicts.push(conflict('record-product-mismatch', 'SKU 记录与候选或计划的 productId 不一致', { candidateKey: record.candidateKey, skuId: record.skuId }))
    }
    const source = sources.get(record.sourceImageId)
    if (!source) {
      conflicts.push(conflict('source-image-not-found', 'SKU 记录源图不在当前 sourceImages 集合内', { candidateKey: record.candidateKey, skuId: record.skuId, field: 'sourceImageId' }))
    } else {
      if (!candidate.proposedSourceImageIds.includes(source.id)) {
        conflicts.push(conflict('source-image-not-proposed', 'SKU 记录使用了候选未提出的源图', { candidateKey: record.candidateKey, skuId: record.skuId, field: 'sourceImageId' }))
      }
      if (record.sourceHash !== source.hash) {
        conflicts.push(conflict('source-hash-mismatch', 'SKU 记录 sourceHash 与当前源图 hash 不一致', { candidateKey: record.candidateKey, skuId: record.skuId, field: 'sourceHash' }))
      }
      if (record.skuId !== skuId(record.productId, candidate, record.specs, sourceIdentity(source))) {
        conflicts.push(conflict('sku-id-mismatch', 'skuId 与稳定身份输入不一致', { candidateKey: record.candidateKey, skuId: record.skuId, field: 'skuId' }))
      }
    }
    const normalizedSpecs = normalizeStringRecord(record.specs, '规格', candidate)
    const normalizedAttributes = normalizeStringRecord(record.attributeValues, '属性', candidate)
    conflicts.push(...normalizedSpecs.conflicts, ...normalizedAttributes.conflicts)
    if (normalizedSpecs.value && stableJson(normalizedSpecs.value) !== stableJson(record.specs)) {
      conflicts.push(conflict('specs-not-normalized', 'SKU 规格未按 trim 规则规范化', { candidateKey: record.candidateKey, skuId: record.skuId, field: 'specs' }))
    }
    if (normalizedAttributes.value && stableJson(normalizedAttributes.value) !== stableJson(record.attributeValues)) {
      conflicts.push(conflict('attributes-not-normalized', 'SKU 属性未按 trim 规则规范化', { candidateKey: record.candidateKey, skuId: record.skuId, field: 'attributeValues' }))
    }
    if (normalizedSpecs.value && normalizedAttributes.value) {
      conflicts.push(...validateCategoryValues(categoryProfile, candidate, record.categoryId, normalizedSpecs.value, normalizedAttributes.value))
    }
    if (record.categoryId !== plan.categoryId) {
      conflicts.push(conflict('record-category-mismatch', 'SKU 记录分类与计划分类不一致', { candidateKey: record.candidateKey, skuId: record.skuId, field: 'categoryId' }))
    }
    if (plan.confirmationRevision === undefined || record.confirmationRevision !== plan.confirmationRevision) {
      conflicts.push(conflict('confirmation-revision-mismatch', 'SKU 记录确认版本与计划不一致', { candidateKey: record.candidateKey, skuId: record.skuId, field: 'confirmationRevision' }))
    }
    if (skuIds.has(record.skuId)) {
      conflicts.push(conflict('duplicate-sku-id', 'SKU 计划存在重复 skuId', { candidateKey: record.candidateKey, skuId: record.skuId }))
    }
    skuIds.add(record.skuId)
    const specIdentity = canonicalSpecs(record.specs)
    if (specOwners.has(specIdentity)) {
      conflicts.push(conflict('duplicate-spec-combination', '多个已确认 SKU 使用了相同规格组合', { candidateKey: record.candidateKey, skuId: record.skuId }))
    } else {
      specOwners.set(specIdentity, record.skuId)
    }
    if (sourceOwners.has(record.sourceImageId)) {
      conflicts.push(conflict('same-source-multiple-skus', '同一源图被多个已确认 SKU 使用', { candidateKey: record.candidateKey, skuId: record.skuId, field: 'sourceImageId' }))
    } else {
      sourceOwners.set(record.sourceImageId, record.skuId)
    }
  }
  for (const candidate of plan.candidates) {
    if (candidate.status === 'confirmed' && !recordsByCandidate.has(candidate.candidateKey)) {
      conflicts.push(conflict('confirmed-candidate-without-record', '已确认候选缺少 SKU 记录', { candidateKey: candidate.candidateKey }))
    }
    if (candidate.status === 'rejected' && recordsByCandidate.has(candidate.candidateKey)) {
      conflicts.push(conflict('rejected-candidate-with-record', '已拒绝候选不得产生 SKU 记录', { candidateKey: candidate.candidateKey }))
    }
  }
  if (stableJson(plan.matrix) !== stableJson(buildSkuMatrix(plan.records))) {
    conflicts.push(conflict('matrix-inconsistent', 'SKU 矩阵与 records 不一致', { field: 'matrix' }))
  }
  if (plan.status === 'confirmed') {
    if (plan.records.length === 0 || plan.candidates.length === 0 || !plan.candidates.every((candidate) => candidate.status === 'confirmed' || candidate.status === 'rejected')) {
      conflicts.push(conflict('confirmed-plan-incomplete', '已确认计划必须至少有一个 SKU 且所有候选已处理', { field: 'status' }))
    }
  }
  return conflicts
}
