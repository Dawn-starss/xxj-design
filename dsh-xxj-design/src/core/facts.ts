import type { ProductFact } from './types.ts'

/** A fact may enter production-facing prompts only when it is confirmed. */
export function isConfirmedFact(fact: ProductFact): boolean {
  return fact.source !== 'inferred' && fact.confidence !== 'low' && !fact.requiresUserConfirmation
}
