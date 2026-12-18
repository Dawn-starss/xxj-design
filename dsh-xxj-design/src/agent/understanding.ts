import { z } from 'zod'
import { agentUserFactReference, type AgentUserInput } from './taskInputs.ts'
import { createHash } from 'node:crypto'
import type { ProductFact, ProductFacts } from '../core/types.ts'
import { productFactSchema } from '../core/schemas.ts'
import type { AgentProductAnalysisContext } from './productAnalysis.ts'
import type { SemanticProductGroupInput } from './intake.ts'
import type { BlockingQuestion } from './interaction.ts'

const nonEmpty = z.string().trim().min(1)

export const userRequirementsSchema = z.object({
  platform: nonEmpty,
  /** Explicit user style choice; wins over direction-derived styling. Unknown ids are refused when requirements are recorded. */
  preferredStyleId: nonEmpty.optional(),
  audience: nonEmpty,
  brandTone: nonEmpty,
  scenes: z.array(nonEmpty).min(1),
  priceBand: nonEmpty,
  intendedUse: nonEmpty,
  restrictions: z.array(nonEmpty),
  authorization: z.object({
    cloudProcessing: z.boolean(),
    budgetCny: z.number().nonnegative(),
    privacyAcknowledged: z.boolean(),
  }).strict(),
  assumptions: z.array(z.object({
    key: nonEmpty,
    value: nonEmpty,
    confidence: z.enum(['high', 'medium', 'low']),
  }).strict()),
}).strict()

export type UserRequirements = z.infer<typeof userRequirementsSchema>

export const productObservationSchema = z.object({
  productId: nonEmpty,
  productType: nonEmpty,
  quantity: z.number().int().positive(),
  colors: z.array(nonEmpty),
  materialClues: z.array(nonEmpty),
  structuralFeatures: z.array(nonEmpty),
  accessories: z.array(nonEmpty),
  packaging: z.array(nonEmpty),
  skuRelations: z.array(nonEmpty),
  observations: z.array(z.object({
    text: nonEmpty,
    evidenceRefs: z.array(nonEmpty).min(1),
  }).strict()),
  uncertainties: z.array(nonEmpty),
}).strict()

export type ProductObservation = z.infer<typeof productObservationSchema>

export const productUnderstandingSchema = z.object({
  requirements: userRequirementsSchema,
  observations: z.array(productObservationSchema).min(1),
  facts: z.array(productFactSchema),
  grouping: z.array(z.object({
    productId: nonEmpty,
    sourceImageIds: z.array(nonEmpty).min(1),
    primaryImageId: nonEmpty,
    duplicateOf: nonEmpty.optional(),
  }).strict()).min(1),
  conflicts: z.array(z.object({
    code: nonEmpty,
    message: nonEmpty,
    sourceImageIds: z.array(nonEmpty).min(1),
    resolution: z.enum(['ask-user', 'exclude-duplicate', 'unresolved']),
  }).strict()),
  questions: z.array(z.object({
    code: nonEmpty,
    kind: z.enum(['product-identity', 'product-fact', 'brand-direction', 'platform-requirement', 'budget', 'other']),
    question: nonEmpty,
    required: z.boolean(),
    choices: z.array(nonEmpty).optional(),
  }).strict()).max(3),
  model: nonEmpty,
  source: z.enum(['ai', 'native-session', 'local-fallback']),
  fallbackReason: nonEmpty.optional(),
  analyzedSourceHashes: z.record(z.string(), nonEmpty).refine((value) => Object.values(value).every((hash) => /^[a-f0-9]{64}$/.test(hash)), 'Analyzed source hashes must be SHA-256 digests'),
  answersRevision: z.number().int().nonnegative(),
}).strict()

export type ProductUnderstanding = z.infer<typeof productUnderstandingSchema>

/** Model-visible analysis output; trusted requirements and provenance remain host-owned. */
export const productUnderstandingCandidateSchema = z.object({
  observations: productUnderstandingSchema.shape.observations,
  facts: productUnderstandingSchema.shape.facts,
  grouping: z.array(productUnderstandingSchema.shape.grouping.element.omit({ duplicateOf: true })).min(1),
  conflicts: productUnderstandingSchema.shape.conflicts,
  questions: productUnderstandingSchema.shape.questions,
}).strict()

export type ProductUnderstandingCandidate = z.infer<typeof productUnderstandingCandidateSchema>

/** DSH-compatible wire schema; the Zod candidate schema remains the execution boundary. */
export const productUnderstandingCandidateSchemaDescription = 'Candidate for every current product group. Use the exact productId and sourceImageIds returned by intake_agent_images/get_agent_task. observations contains one item per group and each observation needs text and evidenceRefs ["source:<imageId>"]. Choose grouping.primaryImageId from actual image content as the best main view and keep all views of the same product together. facts may be empty. source "user" means ordinary facts explicitly provided in the conversation, source "image" means directly visible evidence. User facts may also be saved with update_agent_task and are merged by product automatically. No question receipt or answer ID is required. Do not include requirements, model, source, analyzedSourceHashes, answersRevision, duplicateOf or other fields.'

export const productUnderstandingCandidateJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    observations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          productId: { type: 'string' },
          productType: { type: 'string' },
          quantity: { type: 'integer' },
          colors: { type: 'array', items: { type: 'string' } },
          materialClues: { type: 'array', items: { type: 'string' } },
          structuralFeatures: { type: 'array', items: { type: 'string' } },
          accessories: { type: 'array', items: { type: 'string' } },
          packaging: { type: 'array', items: { type: 'string' } },
          skuRelations: { type: 'array', items: { type: 'string' } },
          observations: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                text: { type: 'string' },
                evidenceRefs: { type: 'array', items: { type: 'string' } },
              },
              required: ['text', 'evidenceRefs'],
            },
          },
          uncertainties: { type: 'array', items: { type: 'string' } },
        },
        required: ['productId', 'productType', 'quantity', 'colors', 'materialClues', 'structuralFeatures', 'accessories', 'packaging', 'skuRelations', 'observations', 'uncertainties'],
      },
    },
    facts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          key: { type: 'string' },
          value: { type: 'string' },
          source: { type: 'string', enum: ['user', 'image', 'reference', 'inferred'] },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          evidenceRefs: { type: 'array', items: { type: 'string' } },
          requiresUserConfirmation: { type: 'boolean' },
        },
        required: ['key', 'value', 'source', 'confidence', 'evidenceRefs', 'requiresUserConfirmation'],
      },
    },
    grouping: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          productId: { type: 'string' },
          sourceImageIds: { type: 'array', items: { type: 'string' } },
          primaryImageId: { type: 'string', description: 'Best representative main view, chosen from the actual image content; never default to the first uploaded image.' },
        },
        required: ['productId', 'sourceImageIds', 'primaryImageId'],
      },
    },
    conflicts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
          sourceImageIds: { type: 'array', items: { type: 'string' } },
          resolution: { type: 'string', enum: ['ask-user', 'exclude-duplicate', 'unresolved'] },
        },
        required: ['code', 'message', 'sourceImageIds', 'resolution'],
      },
    },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          code: { type: 'string' },
          kind: { type: 'string', enum: ['product-identity', 'product-fact', 'brand-direction', 'platform-requirement', 'budget', 'other'] },
          question: { type: 'string' },
          required: { type: 'boolean' },
          choices: { type: 'array', items: { type: 'string' } },
        },
        required: ['code', 'kind', 'question', 'required'],
      },
    },
  },
  required: ['observations', 'facts', 'grouping', 'conflicts', 'questions'],
} as const

export interface ProductUnderstandingAdapter {
  readonly id: string
  understand(input: {
    requirements: UserRequirements
    images: readonly { id: string; path: string; hash: string; mimeType: string }[]
    answers: Readonly<Record<string, string>>
    previous?: ProductUnderstanding
  }, context: { signal?: AbortSignal; agent?: unknown }): Promise<unknown>
}

export class ProductUnderstandingError extends Error {
  constructor(readonly code: 'adapter-failed' | 'invalid-output' | 'cancelled', message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ProductUnderstandingError'
  }
}

export function defaultUserRequirements(): UserRequirements {
  return userRequirementsSchema.parse({
    platform: 'generic-ecommerce',
    audience: '待确认',
    brandTone: '简洁可信',
    scenes: ['商品主图'],
    priceBand: '待确认',
    intendedUse: '商品页素材',
    restrictions: [],
    authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: false },
    assumptions: [],
  })
}

const sensitive = /(?:material|craft|dimension|size|function|certification|材质|工艺|尺寸|功能|认证)/i

/** Local fallback is deliberately conservative: observations are not promoted to facts. */
export function createLocalProductUnderstanding(input: {
  requirements: UserRequirements
  groups: readonly { productId: string; sourceImageIds: readonly string[]; primaryImageId: string }[]
  sourceImages: readonly { id: string; hash: string }[]
  answers: Readonly<Record<string, string>>
}): ProductUnderstanding {
  const requirements = userRequirementsSchema.parse(input.requirements)
  const questions: ProductUnderstanding['questions'] = []
  if (requirements.audience === '待确认') questions.push({ code: 'audience', kind: 'brand-direction', question: '目标人群是什么？', required: false, choices: ['大众消费者', '年轻潮流人群', '高端礼赠人群'] })
  if (requirements.priceBand === '待确认') questions.push({ code: 'price-band', kind: 'budget', question: '商品价格带是什么？', required: false, choices: ['平价', '中端', '高端'] })
  if (!requirements.authorization.privacyAcknowledged) questions.push({ code: 'privacy', kind: 'other', question: '是否允许使用当前 DSH 会话处理商品图？本地模式仅授权本机会话分析，不授权云端生成商品素材。', required: true, choices: ['允许使用当前会话分析', '暂停，不处理图片'] })
  const observations = input.groups.map((group) => ({
    productId: group.productId,
    productType: '待确认',
    quantity: 1,
    colors: [], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [],
    observations: group.sourceImageIds.map((id) => ({ text: '已接收商品图，等待视觉模型识别', evidenceRefs: ['source:' + id] })),
    uncertainties: ['商品类型与属性需要视觉模型或用户确认'],
  }))
  return productUnderstandingSchema.parse({
    requirements,
    observations,
    facts: [],
    grouping: input.groups.map((group) => ({ productId: group.productId, sourceImageIds: [...group.sourceImageIds], primaryImageId: group.primaryImageId })),
    conflicts: [],
    questions: questions.slice(0, 3),
    model: 'local-conservative',
    source: 'local-fallback',
    fallbackReason: 'No vision adapter configured; no product facts were inferred',
    analyzedSourceHashes: Object.fromEntries(input.sourceImages.map((image) => [image.id, image.hash])),
    answersRevision: Object.keys(input.answers).length,
  })
}

export function normalizeProductUnderstanding(value: unknown, context: AgentProductAnalysisContext, answers: Readonly<Record<string, string>>): ProductUnderstanding {
  const parsed = productUnderstandingSchema.parse(value)
  if (context.requirements && JSON.stringify(parsed.requirements) !== JSON.stringify(context.requirements)) {
    throw new Error('Product understanding must preserve the verified user requirements')
  }
  const expectedProducts = new Set(context.groups.map((group) => group.productId))
  if (new Set(parsed.observations.map((item) => item.productId)).size !== expectedProducts.size
    || parsed.observations.some((item) => !expectedProducts.has(item.productId))) {
    throw new Error('Product understanding must cover every product group exactly once')
  }
  if (new Set(parsed.grouping.map((item) => item.productId)).size !== expectedProducts.size
    || parsed.grouping.some((item) => !expectedProducts.has(item.productId))) {
    throw new Error('Product understanding grouping must cover every product group exactly once')
  }
  const hashes = Object.fromEntries(context.sourceImages.map((image) => [image.id, image.hash]))
  if (JSON.stringify(Object.entries(parsed.analyzedSourceHashes).sort()) !== JSON.stringify(Object.entries(hashes).sort())) {
    throw new Error('Product understanding source hashes do not match verified inputs')
  }
  if (parsed.answersRevision !== Object.keys(answers).length) throw new Error('Product understanding answers revision is stale')
  for (const fact of parsed.facts) {
    if (fact.source !== 'user') continue
    const supplied = context.userInput?.facts.find((item) => fact.evidenceRefs.includes(agentUserFactReference(item)))
    if (supplied) continue
    if (fact.evidenceRefs.some((ref) => ref.startsWith('source:') && context.sourceImages.some((image) => 'source:' + image.id === ref))) continue
    const answerRef = fact.evidenceRefs.find((ref) => ref.startsWith('answer:'))
    const answerId = answerRef?.slice('answer:'.length)
    if (!answerRef || !answerId || answers[answerId] === undefined) {
      throw new Error('User-sourced product facts must reference an explicit submitted answer')
    }
    if (fact.value.trim() !== answers[answerId]!.trim()) {
      throw new Error('User-sourced product fact value must match the submitted answer')
    }
  }
  if (parsed.conflicts.some((conflict) => conflict.resolution === 'exclude-duplicate')) {
    throw new Error('Duplicate conflicts must be resolved through explicit regrouping')
  }
  if (parsed.source === 'local-fallback' && (parsed.facts.length > 0 || parsed.questions.some((question) => question.code === 'privacy' && question.required))) {
    throw new Error('Local fallback cannot assert product facts or replace required authorization')
  }
  if ((parsed.source === 'ai' || parsed.source === 'native-session') && !context.requirements?.authorization.privacyAcknowledged) {
    throw new Error('Product understanding requires an acknowledged image-processing choice')
  }
  const groups = new Map(context.groups.map((group) => [group.productId, new Set(group.sourceImageIds)]))
  const covered = parsed.grouping.flatMap((group) => group.sourceImageIds)
  if (covered.length !== context.sourceImages.length || new Set(covered).size !== covered.length
    || covered.some((id) => !context.sourceImages.some((image) => image.id === id))) {
    throw new Error('Product understanding grouping must partition all source images exactly once')
  }
  const conflicts = new Set<string>()
  for (const group of parsed.grouping) {
    const members = groups.get(group.productId)
    if (!members || !group.sourceImageIds.every((id) => members.has(id)) || !members.has(group.primaryImageId)) {
      throw new Error('Product understanding grouping must match the verified product groups')
    }
    if (group.duplicateOf !== undefined && group.duplicateOf === group.productId) {
      throw new Error('A product group cannot be marked as a duplicate of itself')
    }
  }
  for (const observation of parsed.observations) {
    const members = groups.get(observation.productId)
    if (!members) throw new Error('Product observation references an unknown product group')
    for (const item of observation.observations) {
      if (item.evidenceRefs.some((ref) => !ref.startsWith('source:') || !members.has(ref.slice(7)))) {
        throw new Error('Product observation evidence must reference images in its own product group')
      }
    }
  }
  if (parsed.grouping.some((group) => group.duplicateOf !== undefined)) {
    throw new Error('Duplicate groups remain user-review suggestions and cannot be committed to signed task state')
  }
  for (const conflict of parsed.conflicts) {
    if (conflicts.has(conflict.code)) throw new Error('Product understanding conflict codes must be unique')
    conflicts.add(conflict.code)
    if (conflict.sourceImageIds.some((id) => !context.sourceImages.some((image) => image.id === id))) {
      throw new Error('Product understanding conflict references an unknown source image')
    }
    if (!parsed.questions.some((question) => question.code === conflict.code && question.required)) {
      throw new Error('Resolved product conflicts require a blocking user question')
    }
    if (conflict.resolution === 'exclude-duplicate') {
      throw new Error('Duplicate exclusion must be resolved by regrouping before analysis can commit')
    }
  }
  return parsed
}

export function blockingQuestionsFromUnderstanding(value: ProductUnderstanding): BlockingQuestion[] {
  return value.questions.filter((question) => question.required).slice(0, 3).map((question, index) => ({
    id: 'understanding-' + question.code + '-' + index,
    code: question.code,
    kind: question.kind,
    question: question.question,
    required: question.required,
    ...(question.choices ? { choices: question.choices } : {}),
  }))
}

export function validateUnderstandingFacts(
  facts: readonly ProductFact[],
  observations: readonly ProductObservation[],
  answers: Readonly<Record<string, string>> = {},
): void {
  const evidence = new Set(observations.flatMap((item) => item.observations.flatMap((observation) => observation.evidenceRefs)))
  const keys = new Set<string>()
  for (const fact of facts) {
    if (keys.has(fact.key)) throw new Error('Product understanding fact keys must be unique per product')
    keys.add(fact.key)
    if (fact.source === 'reference') throw new Error('Product understanding cannot assert reference facts')
    if (fact.evidenceRefs.length === 0 || fact.evidenceRefs.some((ref) => {
      if (evidence.has(ref)) return false
      const answer = /^answer:(.+)$/.exec(ref)?.[1]
      return answer === undefined || !Object.hasOwn(answers, answer) || fact.source !== 'user'
        || answers[answer]!.trim() !== fact.value.trim()
    })) throw new Error('Product fact evidence must reference a verified observation or explicit answer')
    if (fact.confidence !== 'high' || fact.requiresUserConfirmation) throw new Error('Low-confidence or unconfirmed facts cannot enter the factual lock')
    if (sensitive.test(fact.key) && fact.source !== 'user') throw new Error('Sensitive facts require explicit user evidence')
  }
}

export function productFactsFromUnderstanding(
  value: ProductUnderstanding,
  context: { readonly groups: AgentProductAnalysisContext['groups']; readonly sourceImages: readonly { id: string; path: string; hash: string; width: number; height: number }[]; readonly userInput?: AgentUserInput },
  suppliedFacts: readonly ProductFact[] = [],
  answers: Readonly<Record<string, string>> = {},
): ProductFacts[] {
  return context.groups.map((group) => {
    const memberIds = new Set(group.sourceImageIds)
    const observations = value.observations.find((item) => item.productId === group.productId)!
    const evidence = new Set(observations.observations.flatMap((item) => item.evidenceRefs))
    const facts = value.facts.filter((fact) => fact.evidenceRefs.length > 0 && fact.evidenceRefs.every((ref) => {
      const id = /^source:(.+)$/.exec(ref)?.[1]
      if (id !== undefined) return memberIds.has(id) && evidence.has(ref)
      const answerId = /^answer:(.+)$/.exec(ref)?.[1]
      return answerId !== undefined && fact.source === 'user' && Object.hasOwn(answers, answerId)
        && answers[answerId]!.trim() === fact.value.trim()
    }))
    validateUnderstandingFacts(facts, [observations], answers)
    const userFacts: ProductFact[] = (context.userInput?.facts ?? []).filter((fact) => fact.productId === group.productId).map((fact) => ({
      key: fact.key, value: fact.value, source: 'user', confidence: 'high', evidenceRefs: [agentUserFactReference(fact)], requiresUserConfirmation: false,
    }))
    const confirmed = [...suppliedFacts.filter((fact) => fact.source === 'user' && fact.confidence === 'high' && !fact.requiresUserConfirmation), ...userFacts]
    const confirmedKeys = new Set(confirmed.map((fact) => fact.key))
    const imageFacts = facts.filter((fact) => !confirmedKeys.has(fact.key))
    const factKeys = new Set(imageFacts.map((fact) => fact.key))
    return {
      productId: group.productId,
      sourceImages: context.sourceImages.filter((image) => memberIds.has(image.id)).map((image) => ({ ...image })),
      facts: [...imageFacts, ...confirmed.filter((fact) => !factKeys.has(fact.key))],
      observedVisuals: observations.observations.map((item) => item.text),
      uncertainties: observations.uncertainties,
      forbiddenClaims: value.requirements.restrictions,
      skuMetadata: [],
    }
  })
}

export function productUnderstandingHash(value: ProductUnderstanding): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function semanticGroupsFromUnderstanding(value: ProductUnderstanding): SemanticProductGroupInput[] {
  return value.grouping.map(({ duplicateOf: _duplicateOf, ...group }) => group)
}
