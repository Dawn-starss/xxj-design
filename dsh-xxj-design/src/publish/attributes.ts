import { isConfirmedFact } from '../core/facts.ts'
import type {
  AttributeCandidate,
  AttributeDecision,
  CategoryProfile,
  ProductFact,
  ProductFacts,
  PublishAttributeDefinition,
} from '../core/types.ts'

const aliases: Record<string, string[]> = {
  brand: ['brand', '品牌'],
  material: ['material', '材质', '主体材质', '链子材质'],
  color: ['color', 'colour', '颜色'],
  style: ['style', '风格'],
  size: ['size', '尺寸', '规格'],
  audience: ['audience', '适用人群', '人群'],
  capacity: ['capacity', '容量'],
  closure: ['closure', '闭合方式'],
}

function normalize(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_\-（）()]/g, '')
}

function candidateKeys(definition: PublishAttributeDefinition): string[] {
  return [definition.key, definition.label, ...(aliases[definition.key] ?? [])].map(normalize)
}

function factRank(fact: ProductFact): number {
  const sourceRank = fact.source === 'user' ? 4 : fact.source === 'reference' ? 3 : fact.source === 'image' ? 2 : 1
  const confidenceRank = fact.confidence === 'high' ? 3 : fact.confidence === 'medium' ? 2 : 1
  return sourceRank * 10 + confidenceRank
}

export interface BuildAttributeCandidatesInput {
  categoryProfile: CategoryProfile
  productFacts: ProductFacts
}

/** Build only pending candidates. This step never writes a confirmed publish value. */
export function buildAttributeCandidates(input: BuildAttributeCandidatesInput): AttributeCandidate[] {
  const candidates: AttributeCandidate[] = []

  for (const definition of input.categoryProfile.publishSchema.importantAttributes) {
    if (definition.deprecated) continue
    const keys = candidateKeys(definition)
    const best = input.productFacts.facts
      .filter((fact) => isConfirmedFact(fact))
      .filter((fact) => keys.includes(normalize(fact.key)))
      .sort((left, right) => factRank(right) - factRank(left))[0]
    if (!best) continue

    candidates.push({
      key: definition.key,
      value: best.value,
      scope: definition.scope,
      source: best.source,
      confidence: best.confidence,
      evidenceRefs: [...best.evidenceRefs],
      status: 'pending',
    })
  }

  return candidates
}

/** Apply explicit user decisions and append decisions that had no local candidate. */
export function confirmAttributes(
  candidates: AttributeCandidate[],
  decisions: AttributeDecision[] = [],
): AttributeCandidate[] {
  const byKey = new Map(decisions.map((decision) => [decision.key, decision]))
  const confirmed = candidates.map((candidate) => {
    const decision = byKey.get(candidate.key)
    if (!decision) return candidate
    if (decision.status === 'rejected') {
      return { ...candidate, status: 'rejected' as const, confirmedValue: undefined }
    }
    const value = decision.value ?? candidate.value
    return { ...candidate, value, status: 'confirmed' as const, confirmedValue: value }
  })

  for (const decision of decisions) {
    if (confirmed.some((candidate) => candidate.key === decision.key)) continue
    confirmed.push({
      key: decision.key,
      value: decision.value ?? '',
      scope: 'product',
      source: 'user',
      confidence: 'high',
      evidenceRefs: ['user:attribute-decision'],
      status: decision.status,
      confirmedValue: decision.status === 'confirmed' ? decision.value ?? '' : undefined,
    })
  }

  return confirmed
}

/** Backward-compatible name for callers that already treat confirmation as a separate step. */
export function applyAttributeDecisions(
  candidates: AttributeCandidate[],
  decisions: AttributeDecision[] = [],
): AttributeCandidate[] {
  return confirmAttributes(candidates, decisions)
}

export function getConfirmedAttributeValues(candidates: AttributeCandidate[]): Record<string, string> {
  const values: Record<string, string> = {}
  for (const candidate of candidates) {
    if (candidate.status !== 'confirmed') continue
    const value = candidate.confirmedValue ?? candidate.value
    if (value.trim()) values[candidate.key] = value.trim()
  }
  return values
}
