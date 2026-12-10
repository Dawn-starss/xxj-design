import { z } from 'zod'
import type { LearningStore } from './store.ts'

/**
 * Write-only recipe observation layer.
 *
 * This module deliberately exposes a single runtime function. Any read path is
 * deferred to the full recipe library (D6) and must pass an independent review
 * before it exists. The observation row contains IDs, versions, hashes, scores,
 * enums and attribution codes only — never product facts, user answers, copy or
 * prompt text, source paths or model replies.
 */

const nonEmpty = z.string().trim().min(1)
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/)

const recipeObservationInputSchema = z.object({
  observationId: nonEmpty,
  taskId: nonEmpty,
  recordedAt: nonEmpty,
  categoryId: nonEmpty,
  moduleIds: z.array(nonEmpty).min(1),
  styleId: nonEmpty,
  styleVersion: z.number().int().positive(),
  directionId: nonEmpty.optional(),
  providerId: nonEmpty,
  workflowId: nonEmpty,
  workflowHash: sha256Hex,
  source: z.enum(['ai', 'fallback']),
  model: nonEmpty.optional(),
  seed: z.number().int().nonnegative().optional(),
  promptHash: sha256Hex,
  promptVersion: nonEmpty.optional(),
  copyHash: sha256Hex.optional(),
  outcome: z.enum(['passed', 'failed']),
  reviewStatus: z.enum(['passed', 'needs-human', 'failed']),
  scores: z.record(z.string(), z.number()).optional(),
  failureCode: nonEmpty.optional(),
  failureDimension: nonEmpty.optional(),
  assetHashes: z.array(sha256Hex).optional(),
  reliability: z.enum(['verified', 'unverified']),
}).strict()

export type RecipeObservationInput = z.infer<typeof recipeObservationInputSchema>

/** The only write entry point. Invalid input fails closed before any row is written. */
export function recordRecipeObservation(store: LearningStore, input: unknown): void {
  store.recordRecipeObservation(recipeObservationInputSchema.parse(input))
}
