import { analyzeProductImage, toProductFacts } from '../../src/product/imageAnalysis.ts'
import { getCategoryProfile } from '../../src/category/profile.ts'
import { buildDirectionCandidates } from '../../src/strategy/directionCandidates.ts'
import type { SharpPipelineInput } from '../../src/agent/orchestrator.ts'

export async function directionChoiceFor(
  imagePath: string,
  categoryId = 'bag',
  productId?: string,
): Promise<NonNullable<SharpPipelineInput['directionChoice']>> {
  const analysis = await analyzeProductImage({
    imagePath,
    ...(productId ? { productId } : {}),
  })
  const facts = toProductFacts(analysis, productId)
  const candidates = buildDirectionCandidates(facts, getCategoryProfile(categoryId))
  const candidate = candidates.candidates[0]
  if (!candidate) throw new Error('Expected at least one direction candidate for pipeline test fixture')
  return { candidateId: candidate.id, selected: true }
}
