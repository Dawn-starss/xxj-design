import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'

const nonEmptyString = z.string().min(1)

export const agentLearningEventTypeSchema = z.enum([
  'direction-samples-reviewed',
  'direction-selected',
  'production-completed',
  'review-completed',
  'package-created',
  'sku-confirmed',
  'sku-corrected',
])

const dangerousKeyNames = new Set([
  'path',
  'imagepath',
  'sourcepath',
  'bytes',
  'image',
  'base64',
  'token',
  'cookie',
  'secret',
  'credential',
  'apikey',
  'authorization',
])

function findDangerousKey(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findDangerousKey(item)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (value === null || typeof value !== 'object') return undefined
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (dangerousKeyNames.has(key.toLowerCase())) return key
    const found = findDangerousKey(child)
    if (found !== undefined) return found
  }
  return undefined
}

export const agentLearningPayloadSchema = z.object({
  schemaVersion: z.literal(1),
  categoryId: nonEmptyString.optional(),
  productIds: z.array(nonEmptyString).min(1),
  directionIds: z.array(nonEmptyString).min(1).optional(),
  selectionMethod: z.enum(['automatic-five-dimension-score', 'automatic-six-dimension-score', 'explicit-user-override']).optional(),
  sourceStrength: z.enum(['weak', 'strong']).optional(),
  assetIds: z.array(nonEmptyString).optional(),
  outcome: z.enum(['passed', 'failed']).optional(),
  skuCategoryId: nonEmptyString.optional(),
  skuSpecKeys: z.array(nonEmptyString).optional(),
  skuIds: z.array(nonEmptyString).optional(),
  skuCorrection: z.boolean().optional(),
  evidence: z.record(nonEmptyString, nonEmptyString),
}).strict().superRefine((payload, context) => {
  const dangerousKey = findDangerousKey(payload)
  if (dangerousKey !== undefined) {
    context.addIssue({
      code: 'custom',
      message: `Agent learning payload contains a forbidden key: ${dangerousKey}`,
    })
  }
  if ((payload.selectionMethod === undefined) !== (payload.sourceStrength === undefined)) {
    context.addIssue({
      code: 'custom',
      message: 'Agent learning selectionMethod and sourceStrength must be supplied together',
    })
  }
  if ((payload.selectionMethod === 'automatic-five-dimension-score' || payload.selectionMethod === 'automatic-six-dimension-score') && payload.sourceStrength !== 'weak') {
    context.addIssue({
      code: 'custom',
      message: 'automatic dimension-score selection must have weak sourceStrength',
    })
  }
  if (payload.selectionMethod === 'explicit-user-override' && payload.sourceStrength !== 'strong') {
    context.addIssue({
      code: 'custom',
      message: 'explicit-user-override selection must have strong sourceStrength',
    })
  }
})

function validateEventPayload(
  event: { eventType: z.infer<typeof agentLearningEventTypeSchema>; payload: z.infer<typeof agentLearningPayloadSchema> },
  context: z.RefinementCtx,
): void {
  if (event.eventType === 'direction-selected') {
    if (event.payload.directionIds === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['payload', 'directionIds'],
        message: 'direction-selected events require directionIds',
      })
    }
    if (event.payload.selectionMethod === undefined || event.payload.sourceStrength === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['payload'],
        message: 'direction-selected events require selectionMethod and sourceStrength',
      })
    }
    return
  }
  if (event.payload.directionIds !== undefined) {
    context.addIssue({
      code: 'custom',
      path: ['payload', 'directionIds'],
      message: `${event.eventType} events must not contain directionIds`,
    })
  }
  if (event.payload.selectionMethod !== undefined || event.payload.sourceStrength !== undefined) {
    context.addIssue({
      code: 'custom',
      path: ['payload'],
      message: `${event.eventType} events must not contain selection metadata`,
    })
  }
}

export const agentLearningEventInputSchema = z.object({
  id: nonEmptyString,
  taskId: nonEmptyString,
  eventType: agentLearningEventTypeSchema,
  sourceRevision: z.number().int().nonnegative(),
  sourceStateHash: nonEmptyString,
  payload: agentLearningPayloadSchema,
  createdAt: nonEmptyString.optional(),
}).strict().superRefine(validateEventPayload)

export const agentLearningEventRecordSchema = z.object({
  id: nonEmptyString,
  taskId: nonEmptyString,
  eventType: agentLearningEventTypeSchema,
  sourceRevision: z.number().int().nonnegative(),
  sourceStateHash: nonEmptyString,
  payload: agentLearningPayloadSchema,
  payloadHash: nonEmptyString,
  status: z.enum(['pending', 'applied', 'failed', 'superseded']),
  attemptCount: z.number().int().nonnegative(),
  lastErrorCode: z.enum(['projection-failed', 'invalid-payload']).optional(),
  supersededBy: nonEmptyString.optional(),
  createdAt: nonEmptyString,
  updatedAt: nonEmptyString,
  appliedAt: nonEmptyString.optional(),
}).strict().superRefine((record, context) => {
  validateEventPayload(record, context)
  if (record.status === 'superseded' && record.supersededBy === undefined) {
    context.addIssue({ code: 'custom', path: ['supersededBy'], message: 'Superseded agent learning events require a replacement event ID' })
  }
  if (record.status !== 'superseded' && record.supersededBy !== undefined) {
    context.addIssue({ code: 'custom', path: ['supersededBy'], message: 'Only superseded agent learning events may reference a replacement event' })
  }
})

export type AgentLearningEventType = z.infer<typeof agentLearningEventTypeSchema>
export type AgentLearningPayload = z.infer<typeof agentLearningPayloadSchema>
export type AgentLearningEventInput = z.infer<typeof agentLearningEventInputSchema>
export type AgentLearningEventRecord = z.infer<typeof agentLearningEventRecordSchema>

export interface CanonicalAgentLearningPayload {
  payload: AgentLearningPayload
  payloadJson: string
  payloadHash: string
}

/** Validate and canonicalize before persistence so hashes never depend on object key order. */
export function canonicalAgentLearningPayload(value: unknown): CanonicalAgentLearningPayload {
  const payload = agentLearningPayloadSchema.parse(value)
  const payloadJson = stableJson(payload)
  return { payload, payloadJson, payloadHash: sha256(payloadJson) }
}

export function agentLearningDirectionChoiceId(eventId: string, productId: string, directionId: string): string {
  return sha256(eventId + productId + directionId)
}

export function agentLearningLearningEventId(eventId: string): string {
  return sha256(eventId + ':learning-event')
}
