import { categoryProfileSchema, productFactsSchema } from '../core/schemas.ts'
import type { CategoryProfile, ProductFacts, ProductSourceImage } from '../core/types.ts'
import { canonicalJson } from './stateSigning.ts'

export interface AgentProductGroupLike {
  readonly productId: string
  readonly sourceImageIds: readonly string[]
}

export interface NormalizedAgentProductAnalyses {
  readonly categoryProfile: CategoryProfile
  readonly productAnalyses: ProductFacts[]
}

const sensitiveFactKey = /(?:material|craft|dimension|size|function|certification|certificate|材质|工艺|尺寸|功能|认证)/i

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function sourceImageKey(image: ProductSourceImage): string {
  return canonicalJson(image)
}

/** Validate and normalize autonomous product analyses against verified task inputs. */
export function normalizeAgentProductAnalyses(
  groups: readonly AgentProductGroupLike[],
  sourceImages: readonly ProductSourceImage[],
  categoryProfile: CategoryProfile,
  analyses: readonly ProductFacts[],
): NormalizedAgentProductAnalyses {
  const profile = categoryProfileSchema.parse(categoryProfile)
  if (groups.length === 0) throw new Error('At least one product group is required for analysis')
  if (analyses.length === 0) throw new Error('Product analysis must return at least one product')
  const parsed = analyses.map((analysis) => productFactsSchema.parse(analysis))
  const byProduct = new Map<string, ProductFacts>()
  for (const analysis of parsed) {
    if (byProduct.has(analysis.productId)) throw new Error('Product analysis product IDs must be unique: ' + analysis.productId)
    byProduct.set(analysis.productId, analysis)
  }
  const expectedIds = groups.map((group) => group.productId).sort(compareCodeUnits)
  const actualIds = [...byProduct.keys()].sort(compareCodeUnits)
  if (JSON.stringify(expectedIds) !== JSON.stringify(actualIds)) {
    throw new Error('Product analysis must cover every product group exactly once')
  }

  const normalized = groups.map((group) => {
    const analysis = byProduct.get(group.productId)!
    const expectedSources = sourceImages.filter((image) => group.sourceImageIds.includes(image.id))
    const actualSources = [...analysis.sourceImages].sort((left, right) => compareCodeUnits(left.id, right.id))
    const expectedSorted = [...expectedSources].sort((left, right) => compareCodeUnits(left.id, right.id))
    if (JSON.stringify(actualSources.map(sourceImageKey)) !== JSON.stringify(expectedSorted.map(sourceImageKey))) {
      throw new Error('Product analysis source images must match its product group exactly: ' + group.productId)
    }
    const memberIds = new Set(group.sourceImageIds)
    const factKeys = new Set<string>()
    for (const fact of analysis.facts) {
      if (factKeys.has(fact.key)) throw new Error('Product fact keys must be unique: ' + group.productId + '/' + fact.key)
      factKeys.add(fact.key)
      if (fact.source === 'reference') {
        throw new Error('Autonomous product analysis cannot assert reference facts: ' + fact.key)
      }
      if (fact.source === 'user' && (fact.confidence !== 'high' || fact.requiresUserConfirmation)) {
        throw new Error('User facts require high confidence, explicit evidence and no pending confirmation: ' + fact.key)
      }
      if (fact.evidenceRefs.length === 0) throw new Error('Product facts require source image evidence: ' + fact.key)
      for (const evidenceRef of fact.evidenceRefs) {
        const match = /^source:(.+)$/.exec(evidenceRef)
        if (fact.source === 'user' && match === null) continue
        if (!match || !memberIds.has(match[1]!)) {
          throw new Error('Product fact evidence must reference a source image in the same product group: ' + evidenceRef)
        }
      }
      if (sensitiveFactKey.test(fact.key) && fact.source === 'image') {
        throw new Error('Sensitive product claims require explicit user evidence: ' + fact.key)
      }
    }
    if (analysis.skuMetadata.length > 0) {
      throw new Error('Autonomous product analysis cannot invent SKU metadata: ' + group.productId)
    }
    return { ...analysis, sourceImages: expectedSources.map((image) => ({ ...image })) }
  }).sort((left, right) => compareCodeUnits(left.productId, right.productId))

  return { categoryProfile: profile, productAnalyses: normalized }
}
