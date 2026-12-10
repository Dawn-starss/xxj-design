import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import { stableJson } from '../core/ids.ts'
import { isConfirmedFact } from '../core/facts.ts'
import type { CategoryProfile, ProductFacts } from '../core/types.ts'
import {
  buildDirectionCandidates,
  confirmedDirectionFactKeys,
  directionCandidateSchema,
  type DirectionCandidate,
} from '../strategy/directionCandidates.ts'
import { getStyle } from '../strategy/styles.ts'

/**
 * AI direction planning (D1).
 *
 * The session model proposes three concrete directions. The planner validates
 * them against the style registry and the fact lock, converts them to the
 * existing DirectionCandidate contract, and falls back to the deterministic
 * six-card pool whenever the proposal is missing or invalid. The fallback is
 * explicit (`source: 'fallback'`), never silent.
 */

const nonEmpty = z.string().trim().min(1)
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/)

export const aiDirectionCandidateSchema = z.object({
  directionId: nonEmpty,
  name: nonEmpty,
  styleId: nonEmpty,
  composition: nonEmpty,
  lighting: nonEmpty,
  backgroundGuidance: nonEmpty,
  palette: z.array(color).min(1).max(6),
  narrative: nonEmpty,
  fidelityConstraints: z.array(nonEmpty).min(1),
  reasoning: nonEmpty,
  typography: nonEmpty.optional(),
  positiveHint: nonEmpty.optional(),
  negativeHint: nonEmpty.optional(),
}).strict()

export const aiDirectionPlanSchema = z.object({
  candidates: z.array(aiDirectionCandidateSchema).length(3),
}).strict()

export type AiDirectionCandidate = z.infer<typeof aiDirectionCandidateSchema>
export type AiDirectionPlan = z.infer<typeof aiDirectionPlanSchema>

export interface DirectionPlanningInput {
  readonly facts: ProductFacts
  readonly profile: CategoryProfile
  /** Raw AI plan; unknown because it crosses the model boundary. */
  readonly plan?: unknown
}

export interface DirectionPlanningResult {
  readonly candidates: DirectionCandidate[]
  readonly source: 'ai' | 'fallback'
  readonly fallbackReason?: string
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}

function uncertaintyFlags(facts: ProductFacts): string[] {
  return unique([
    ...facts.uncertainties,
    ...facts.facts
      .filter((fact) => fact.confidence === 'low' || fact.source === 'inferred' || fact.requiresUserConfirmation)
      .map((fact) => fact.key + '：' + fact.value + '未确认，不进入方向事实锁。'),
  ])
}

function vocabulary(profile: CategoryProfile): string[] {
  return unique([...profile.sceneTerms, ...profile.audienceTerms, ...profile.materialTerms, ...profile.craftTerms]).sort()
}

function combinedText(candidate: AiDirectionCandidate): string {
  return [
    candidate.name,
    candidate.composition,
    candidate.lighting,
    candidate.backgroundGuidance,
    candidate.narrative,
    candidate.positiveHint,
    candidate.negativeHint,
    ...candidate.fidelityConstraints,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0).join(' ')
}

function validatePlan(plan: AiDirectionPlan, facts: ProductFacts, profile: CategoryProfile): void {
  const prohibited = unique([...facts.forbiddenClaims, ...profile.prohibitedClaims])
  const unconfirmedValues = unique(
    facts.facts
      .filter((fact) => !isConfirmedFact(fact))
      .map((fact) => fact.value)
      .filter((value) => value.length >= 2),
  )
  for (const candidate of plan.candidates) {
    const style = getStyle(candidate.styleId)
    if (!style) throw new Error('AI direction references an unknown style id: ' + candidate.styleId)
    if (style.categories.length > 0 && !style.categories.includes('*')
      && !style.categories.some((category) => profile.categoryId.includes(category))) {
      throw new Error('AI direction style is not applicable to category ' + profile.categoryId + ': ' + candidate.styleId)
    }
    const text = combinedText(candidate).toLowerCase()
    for (const claim of prohibited) {
      if (claim.length > 0 && text.includes(claim.toLowerCase())) {
        throw new Error('AI direction contains a prohibited claim: ' + claim)
      }
    }
    for (const value of unconfirmedValues) {
      if (text.includes(value.toLowerCase())) {
        throw new Error('AI direction uses an unconfirmed fact value: ' + value)
      }
    }
  }
  const signatures = plan.candidates.map((candidate) => stableJson({
    styleId: candidate.styleId,
    composition: candidate.composition,
    lighting: candidate.lighting,
    backgroundGuidance: candidate.backgroundGuidance,
    palette: candidate.palette,
  }))
  if (new Set(signatures).size !== signatures.length) {
    throw new Error('AI directions must be visually distinct; palette/composition/lighting/background cannot repeat')
  }
  const directionIds = plan.candidates.map((candidate) => candidate.directionId)
  if (new Set(directionIds).size !== directionIds.length) {
    throw new Error('AI direction ids must be unique')
  }
}

function toCandidate(input: DirectionPlanningInput, candidate: AiDirectionCandidate): DirectionCandidate {
  const style = getStyle(candidate.styleId)!
  const id = 'direction_candidate_' + sha256(stableJson({
    productId: input.facts.productId,
    categoryId: input.profile.categoryId,
    categoryProfileVersion: input.profile.version,
    directionId: candidate.directionId,
    styleId: candidate.styleId,
    source: 'ai',
  })).slice(0, 20)
  const typography = candidate.typography ?? '中文标题使用清晰无衬线，正文层级明确；文字由本地排版合成。'
  const palette = candidate.palette.length > 0 ? candidate.palette : [...style.palette]
  const positiveHint = candidate.positiveHint
    ?? '以输入商品原图为唯一外观依据，保持商品轮廓、颜色、材质与比例；' + candidate.composition + '；' + candidate.lighting + '；' + candidate.backgroundGuidance + '。'
  const negativeHint = candidate.negativeHint
    ?? '禁止改变商品轮廓、颜色、材质、比例与原有细节；' + candidate.fidelityConstraints.join('；') + '；禁止新增商品、配件、功能、Logo、文字或未确认场景道具。'
  return directionCandidateSchema.parse({
    id,
    directionId: candidate.directionId,
    name: candidate.name,
    status: 'candidate',
    rationale: candidate.reasoning,
    palette,
    typography,
    composition: candidate.composition,
    lighting: candidate.lighting,
    backgroundGuidance: candidate.backgroundGuidance,
    categoryVocabularyReferences: vocabulary(input.profile),
    factKeys: confirmedDirectionFactKeys(input.facts, input.profile),
    uncertaintyFlags: uncertaintyFlags(input.facts),
    requiresUserSelection: true,
    localOnly: true,
    imageGeneration: 'not-performed',
    source: 'ai',
    explorationStage: 'complete',
    candidateCardId: id,
    selectionReason: candidate.reasoning,
    styleId: candidate.styleId,
    styleVersion: style.version,
    styleDirection: {
      id: candidate.directionId,
      label: candidate.name,
      description: candidate.narrative,
      palette,
      typography,
      composition: candidate.composition,
      lighting: candidate.lighting,
      backgroundGuidance: candidate.backgroundGuidance,
    },
    positiveHint,
    negativeHint,
    structureDraft: candidate.narrative,
  })
}

/** Plans three directions. Missing/invalid AI plans fall back to the deterministic pool. */
export function planDirectionCandidates(input: DirectionPlanningInput): DirectionPlanningResult {
  const fallback = (reason: string): DirectionPlanningResult => ({
    candidates: buildDirectionCandidates(input.facts, input.profile).candidates,
    source: 'fallback',
    fallbackReason: reason,
  })
  if (input.plan === undefined) return fallback('AI direction plan was not supplied')
  try {
    const plan = aiDirectionPlanSchema.parse(input.plan)
    validatePlan(plan, input.facts, input.profile)
    return { candidates: plan.candidates.map((candidate) => toCandidate(input, candidate)), source: 'ai' }
  } catch (error) {
    return fallback(error instanceof Error ? error.message : String(error))
  }
}
