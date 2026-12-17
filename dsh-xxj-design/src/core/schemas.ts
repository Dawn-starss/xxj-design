import { z } from 'zod'
import type { ProductFact } from './types.ts'

const nonEmptyString = z.string().trim().min(1)
const nonNegativeInt = z.number().int().nonnegative()
const stringList = z.array(z.string())

export const factSourceSchema = z.enum(['user', 'image', 'reference', 'inferred'])
export const confidenceSchema = z.enum(['high', 'medium', 'low'])
export const assetKindSchema = z.enum(['main', 'detail'])
export const workflowRouteSchema = z.enum([
  'sharp-layout',
  'comfyui-img2img',
  'comfyui-inpaint',
  'cloud-explore',
])

export const productFactSchema = z.object({
  key: nonEmptyString,
  value: nonEmptyString,
  source: factSourceSchema,
  confidence: confidenceSchema,
  evidenceRefs: stringList,
  requiresUserConfirmation: z.boolean(),
}).strict().superRefine((fact: ProductFact, ctx) => {
  if (fact.source === 'inferred' && !fact.requiresUserConfirmation) {
    ctx.addIssue({
      code: 'custom',
      message: 'Inferred facts must require user confirmation',
      path: ['requiresUserConfirmation'],
    })
  }
  if (fact.source === 'inferred' && fact.confidence === 'high') {
    ctx.addIssue({
      code: 'custom',
      message: 'Inferred facts cannot be high confidence',
      path: ['confidence'],
    })
  }
})

export const attributeScopeSchema = z.enum(['product', 'sku'])

export const publishAttributeDefinitionSchema = z.object({
  key: nonEmptyString,
  label: nonEmptyString,
  scope: attributeScopeSchema,
  required: z.boolean(),
  important: z.boolean(),
  deprecated: z.boolean().optional(),
  allowedValues: z.array(nonEmptyString).optional(),
}).strict()

export const skuClassificationCategorySchema = z.object({
  id: nonEmptyString,
  label: nonEmptyString,
  requiredAttributes: stringList,
}).strict()

export const categoryPublishSchemaSchema = z.object({
  version: nonEmptyString,
  importantAttributes: z.array(publishAttributeDefinitionSchema),
  deprecatedAttributes: stringList,
  requiredProductFields: stringList,
  requiredAssetRoles: stringList,
  requiredLogisticsFields: stringList,
  skuClassification: z.object({
    required: z.boolean(),
    categories: z.array(skuClassificationCategorySchema),
  }).strict(),
}).strict()

export const attributeCandidateSchema = z.object({
  key: nonEmptyString,
  value: z.string(),
  scope: attributeScopeSchema,
  source: factSourceSchema,
  confidence: confidenceSchema,
  evidenceRefs: stringList,
  status: z.enum(['pending', 'confirmed', 'rejected']),
  confirmedValue: z.string().optional(),
}).strict()

export const attributeDecisionSchema = z.object({
  key: nonEmptyString,
  status: z.enum(['confirmed', 'rejected']),
  value: z.string().optional(),
}).strict()

export const skuClassificationSchema = z.object({
  skuId: nonEmptyString,
  categoryId: z.string(),
  attributeValues: z.record(z.string(), z.string()),
  status: z.enum(['pending', 'confirmed', 'rejected']),
}).strict()

export const skuClassificationDecisionSchema = z.object({
  skuId: nonEmptyString,
  categoryId: nonEmptyString,
  attributeValues: z.record(z.string(), z.string()),
}).strict()

export const publishLogisticsSchema = z.object({
  dispatchTime: nonEmptyString.optional(),
  dispatchLocation: nonEmptyString.optional(),
  deliveryMethod: nonEmptyString.optional(),
  returnService: nonEmptyString.optional(),
}).strict()

export const preflightCheckSchema = z.object({
  code: nonEmptyString,
  status: z.enum(['passed', 'needs-human', 'failed']),
  message: nonEmptyString,
  field: nonEmptyString.optional(),
  skuId: nonEmptyString.optional(),
}).strict()

export const publishPreflightReportSchema = z.object({
  status: z.enum(['passed', 'needs-human', 'failed']),
  checkedAt: nonEmptyString,
  categoryId: nonEmptyString,
  canAutoPublish: z.boolean(),
  importantAttributeChecks: z.array(preflightCheckSchema),
  skuClassificationChecks: z.array(preflightCheckSchema),
  requiredFieldChecks: z.array(preflightCheckSchema),
  assetChecks: z.array(preflightCheckSchema),
  logisticsChecks: z.array(preflightCheckSchema),
}).strict()

export const productSourceImageSchema = z.object({
  id: nonEmptyString,
  path: nonEmptyString,
  hash: nonEmptyString,
  width: nonNegativeInt.positive(),
  height: nonNegativeInt.positive(),
}).strict()

export const skuMetadataSchema = z.object({
  skuId: nonEmptyString,
  name: nonEmptyString,
  specs: z.record(z.string(), z.string()),
  imagePath: nonEmptyString,
}).strict()

export const productFactsSchema = z.object({
  productId: nonEmptyString,
  sourceImages: z.array(productSourceImageSchema).min(1),
  facts: z.array(productFactSchema),
  observedVisuals: stringList,
  uncertainties: stringList,
  forbiddenClaims: stringList,
  skuMetadata: z.array(skuMetadataSchema),
}).strict()

export const publishInputFileSchema = z.object({
  userFacts: z.array(productFactSchema).optional(),
  attributeDecisions: z.array(attributeDecisionSchema).optional(),
  skuMetadata: z.array(skuMetadataSchema).optional(),
  skuClassificationDecisions: z.array(skuClassificationDecisionSchema).optional(),
  title: nonEmptyString.optional(),
  logistics: publishLogisticsSchema.optional(),
}).strict()

export const categoryProfileSchema = z.object({
  categoryId: nonEmptyString,
  parentId: nonEmptyString.optional(),
  attributeDictionary: stringList,
  materialTerms: stringList,
  craftTerms: stringList,
  sceneTerms: stringList,
  audienceTerms: stringList,
  priceBands: z.array(z.object({
    min: z.number().nonnegative(),
    max: z.number().nonnegative(),
    currency: nonEmptyString,
  }).strict().refine((band) => band.max >= band.min, {
    message: 'price band max must be greater than or equal to min',
  })),
  mainImageRoles: stringList,
  detailNarratives: z.array(stringList),
  platformConstraints: stringList,
  prohibitedClaims: stringList,
  publishSchema: categoryPublishSchemaSchema,
  version: nonEmptyString,
}).strict()

export const sceneVariantSchema = z.object({
  key: nonEmptyString,
  sceneId: z.enum(['neutral-studio', 'warm-linen', 'cool-stone', 'soft-lifestyle']),
  sceneDirection: nonEmptyString,
  lightingDirection: nonEmptyString,
  compositionId: z.enum(['center', 'lower-third', 'rule-of-thirds', 'lower-right']),
  compositionDirection: nonEmptyString,
  productScale: z.number().min(0).max(1),
  denoise: z.number().min(0).max(1),
}).strict()

export const processingRouteSchema = z.enum([
  'direct-reference-image',
  'source-preserving-img2img',
  'source-preserving-layout',
  'mask-composite',
  'white-background-composite',
])

export const assetSpecSchema = z.object({
  id: nonEmptyString,
  kind: assetKindSchema,
  role: nonEmptyString,
  salesTask: nonEmptyString,
  width: nonNegativeInt.positive(),
  height: nonNegativeInt.positive(),
  sourceImageId: nonEmptyString,
  headline: nonEmptyString.optional(),
  subline: nonEmptyString.optional(),
  requiredFacts: stringList,
  styleDirectionId: nonEmptyString.optional(),
  directionId: nonEmptyString.optional(),
  moduleId: nonEmptyString.optional(),
  layoutId: nonEmptyString.optional(),
  workflowId: nonEmptyString.optional(),
  processingRoute: processingRouteSchema.optional(),
  sceneVariant: sceneVariantSchema.optional(),
  priority: nonNegativeInt,
}).strict()

export const structuredPromptSchema = z.object({
  positivePrompt: nonEmptyString,
  negativePrompt: z.string(),
  subjectLocks: stringList,
  sceneBrief: nonEmptyString,
  lightingBrief: nonEmptyString,
  compositionBrief: nonEmptyString,
  colorBrief: nonEmptyString,
  controlHints: stringList,
  textExclusion: stringList,
  uncertaintyFlags: stringList,
  workflowRoute: workflowRouteSchema,
  confidence: z.number().min(0).max(1),
  reasoningSummary: nonEmptyString,
}).strict()

export const providerCapabilitiesSchema = z.object({
  referenceImages: z.boolean(),
  imageToImage: z.boolean(),
  maskInpaint: z.boolean(),
  textRendering: z.boolean(),
  maxBatch: nonNegativeInt.positive(),
  supportedRatios: stringList.min(1),
  localOnly: z.boolean(),
  costPerImage: z.number().nonnegative().optional(),
  costPerImageCny: z.number().nonnegative().optional(),
}).strict()

export const generationRequestSchema = z.object({
  idempotencyKey: nonEmptyString,
  assetSpec: assetSpecSchema,
  sourceImages: stringList.min(1),
  prompt: structuredPromptSchema,
  providerId: nonEmptyString,
  workflowId: nonEmptyString.optional(),
  seed: nonNegativeInt.optional(),
  budget: z.object({
    allowCloud: z.boolean(),
    maxCloudCalls: nonNegativeInt,
    maxTotalCalls: nonNegativeInt.positive(),
  }).strict(),
  privacy: z.object({
    allowUpload: z.boolean(),
  }).strict(),
}).strict()

export const reviewReportSchema = z.object({
  status: z.enum(['passed', 'failed', 'needs-human']),
  issues: z.array(z.object({
    severity: z.enum(['info', 'warning', 'error']),
    code: nonEmptyString,
    message: nonEmptyString,
    assetId: nonEmptyString.optional(),
  }).strict()),
  checkedAt: nonEmptyString,
  reviewer: z.enum(['local-rules', 'vision-ai', 'human']),
}).strict()
