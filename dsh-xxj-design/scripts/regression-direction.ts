import { analyzeProductImage, toProductFacts } from '../src/product/imageAnalysis.ts'
import { getCategoryProfile } from '../src/category/profile.ts'
import { buildDirectionCandidates } from '../src/strategy/directionCandidates.ts'
import type { SharpPipelineInput } from '../src/agent/orchestrator.ts'

/**
 * Regression fixtures simulate an explicit user choice without bypassing the
 * production/refine direction gate. The first deterministic candidate is a
 * fixed test selection, never a production default or an inferred preference.
 */
export async function regressionDirectionChoice(
  imagePath: string,
  categoryId?: string,
  productId?: string,
): Promise<NonNullable<SharpPipelineInput['directionChoice']>> {
  const analysis = await analyzeProductImage({
    imagePath,
    ...(productId ? { productId } : {}),
  })
  const facts = toProductFacts(analysis, productId)
  const candidates = buildDirectionCandidates(facts, getCategoryProfile(categoryId))
  const candidate = candidates.candidates[0]
  if (!candidate) throw new Error('Expected at least one direction candidate for ComfyUI regression')
  return {
    candidateId: candidate.id,
    selected: true,
    feedback: 'Deterministic first candidate selected for ComfyUI regression; not a learned or production default.',
  }
}
