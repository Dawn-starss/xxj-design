import { z } from 'zod'
import { isConfirmedFact } from '../core/facts.ts'
import type { CategoryProfile, ProductFacts } from '../core/types.ts'
import type { AssetCategory, AssetMatrixConfig } from './assetMatrix.ts'
import { resolveLayout } from './layouts.ts'
import {
  checkModuleReadiness,
  listDetailModules,
  resolveDetailModule,
  type DetailModuleId,
} from './detailModules.ts'

/**
 * AI module-outline planning (D1).
 *
 * The session model chooses which supporting modules fill the "other" slots and in
 * which order. Category slots stay fixed (white background / selling point / scene),
 * because their module is a platform contract, not a creative choice. Every proposed
 * module is re-resolved against the local registry and its required facts; any
 * violation falls back to the deterministic rotation with a visible reason.
 */

const nonEmpty = z.string().trim().min(1)

export const aiModuleSlotSchema = z.object({
  category: z.enum(['white-background', 'selling-point', 'scene', 'other']),
  moduleId: nonEmpty,
  /** Optional per-slot source choice; must exist in the verified source descriptors. */
  sourceImageId: nonEmpty.optional(),
  /** Optional layout choice; validated against the local module/layout registry. */
  layoutId: nonEmpty.optional(),
  rationale: nonEmpty.max(240),
}).strict()

export const aiModulePlanSchema = z.object({
  slots: z.array(aiModuleSlotSchema).min(1).max(30),
}).strict()

export type AiModulePlan = z.infer<typeof aiModulePlanSchema>

export interface ModuleOutlineSlot {
  readonly category: AssetCategory
  readonly moduleId: DetailModuleId
  readonly layoutId: string
  readonly assetRole: string
  readonly rationale: string
  /** Explicit AI-chosen source image for this slot; omitted means deterministic matrix rotation. */
  readonly sourceImageId?: string | undefined
}

/** Verified source descriptor the planner may validate a slot's sourceImageId against. */
export interface ModuleSourceDescriptor {
  readonly id: string
  readonly width?: number | undefined
  readonly height?: number | undefined
  readonly hash?: string | undefined
  readonly path?: string | undefined
}

export interface ModulePlanningInput {
  readonly config: AssetMatrixConfig
  readonly facts: ProductFacts
  readonly profile: CategoryProfile
  /** Raw AI module plan; unknown because it crosses the model boundary. */
  readonly plan?: unknown
  /** Verified source descriptors for this product group; defaults to facts.sourceImages. */
  readonly sourceImages?: readonly ModuleSourceDescriptor[] | undefined
  /** Alias for sourceImages for callers that already use the matrix naming. */
  readonly sources?: readonly ModuleSourceDescriptor[] | undefined
}

export interface ModulePlanningResult {
  readonly outline?: readonly ModuleOutlineSlot[]
  readonly source: 'ai' | 'fallback'
  readonly fallbackReason?: string
}

const FIXED_MODULE: Readonly<Record<Exclude<AssetCategory, 'other'>, DetailModuleId>> = {
  'white-background': 'hero',
  'selling-point': 'selling-points',
  scene: 'usage-scene',
}

/** Supporting modules an "other" slot may use: implemented and not a fixed category module. */
const SUPPORTING_MODULES: readonly DetailModuleId[] = listDetailModules({ implementedOnly: true })
  .filter((module) => !['hero', 'selling-points', 'usage-scene'].includes(module.id))
  .map((module) => module.id)

function categoryCounts(config: AssetMatrixConfig): Record<AssetCategory, number> {
  return {
    'white-background': config.whiteBackground,
    'selling-point': config.sellingPoint,
    scene: config.scene,
    other: config.other,
  }
}

function confirmedFactKeys(facts: ProductFacts): string[] {
  const keys = facts.facts.filter(isConfirmedFact).map((fact) => fact.key)
  if (facts.skuMetadata.length > 0) keys.push('sku')
  for (const sku of facts.skuMetadata) keys.push(...Object.keys(sku.specs))
  return [...new Set(keys)]
}

function sourceIndex(descriptors: readonly ModuleSourceDescriptor[]): Map<string, ModuleSourceDescriptor> {
  const byId = new Map<string, ModuleSourceDescriptor>()
  for (const descriptor of descriptors) {
    if (!descriptor || typeof descriptor.id !== 'string') {
      throw new Error('Verified source descriptor is missing a source image id')
    }
    const id = descriptor.id
    if (id.trim().length === 0 || id !== id.trim()) {
      throw new Error('Verified source descriptor has an invalid source image id: ' + id)
    }
    if (byId.has(id)) {
      throw new Error('Verified source descriptors contain a duplicate source image id: ' + id)
    }
    if (descriptor.width !== undefined && (typeof descriptor.width !== 'number' || !Number.isFinite(descriptor.width) || descriptor.width <= 0)) {
      throw new Error('Verified source descriptor has invalid width for source image: ' + id)
    }
    if (descriptor.height !== undefined && (typeof descriptor.height !== 'number' || !Number.isFinite(descriptor.height) || descriptor.height <= 0)) {
      throw new Error('Verified source descriptor has invalid height for source image: ' + id)
    }
    if (descriptor.hash !== undefined && (typeof descriptor.hash !== 'string' || descriptor.hash.trim().length === 0)) {
      throw new Error('Verified source descriptor has invalid hash for source image: ' + id)
    }
    byId.set(id, descriptor)
  }
  return byId
}

function validatePlan(
  plan: AiModulePlan,
  config: AssetMatrixConfig,
  facts: ProductFacts,
  profile: CategoryProfile,
  descriptors: readonly ModuleSourceDescriptor[],
): ModuleOutlineSlot[] {
  const expected = categoryCounts(config)
  const actual = { 'white-background': 0, 'selling-point': 0, scene: 0, other: 0 }
  for (const slot of plan.slots) actual[slot.category] += 1
  for (const category of Object.keys(expected) as AssetCategory[]) {
    if (actual[category] !== expected[category]) {
      throw new Error('AI module plan allocates ' + actual[category] + ' ' + category + ' slots but the matrix requires ' + expected[category])
    }
  }
  const prohibited = [...new Set([...facts.forbiddenClaims, ...profile.prohibitedClaims])].filter((claim) => claim.length > 0)
  const unconfirmedValues = [...new Set(facts.facts
    .filter((fact) => fact.requiresUserConfirmation || fact.confidence === 'low' || fact.source === 'inferred')
    .map((fact) => fact.value)
    .filter((value) => value.length >= 2))]
  const rationaleText = plan.slots.map((slot) => slot.rationale).join(' ').toLowerCase()
  for (const claim of prohibited) {
    if (rationaleText.includes(claim.toLowerCase())) throw new Error('AI module plan rationale contains a prohibited claim: ' + claim)
  }
  for (const value of unconfirmedValues) {
    if (rationaleText.includes(value.toLowerCase())) throw new Error('AI module plan rationale uses an unconfirmed fact value: ' + value)
  }
  const confirmed = confirmedFactKeys(facts)
  const sources = plan.slots.some((slot) => slot.sourceImageId !== undefined) ? sourceIndex(descriptors) : undefined
  return plan.slots.map((slot) => {
    if (slot.category !== 'other' && slot.moduleId !== FIXED_MODULE[slot.category]) {
      throw new Error('AI module plan must use ' + FIXED_MODULE[slot.category] + ' for ' + slot.category + ' slots')
    }
    if (slot.category === 'other' && !SUPPORTING_MODULES.includes(slot.moduleId as DetailModuleId)) {
      throw new Error('AI module plan may only use ' + SUPPORTING_MODULES.join(', ') + ' for other slots, got ' + slot.moduleId)
    }
    if (slot.sourceImageId !== undefined) {
      if (!sources?.has(slot.sourceImageId)) {
        throw new Error('AI module plan selects an unknown or foreign source image: ' + slot.sourceImageId)
      }
    }
    const module = resolveDetailModule(slot.moduleId)
    const readiness = checkModuleReadiness(module, confirmed)
    if (readiness.status === 'blocked') throw new Error('AI module plan selects a module that cannot run: ' + readiness.reason)
    const layout = resolveLayout(slot.layoutId, module.id, module.defaultLayoutId)
    return {
      category: slot.category,
      moduleId: module.id,
      layoutId: layout.id,
      assetRole: module.assetRole,
      rationale: slot.rationale,
      ...(slot.sourceImageId === undefined ? {} : { sourceImageId: slot.sourceImageId }),
    }
  })
}

/** Plans the module outline. Missing/invalid AI plans fall back to the deterministic matrix rotation. */
export function planModuleOutline(input: ModulePlanningInput): ModulePlanningResult {
  const total = input.config.whiteBackground + input.config.sellingPoint + input.config.scene + input.config.other
  const fallback = (reason: string): ModulePlanningResult => ({ source: 'fallback', fallbackReason: reason })
  if (total === 0) return fallback('Asset matrix produces no slots')
  if (input.plan === undefined) return fallback('AI module plan was not supplied')
  try {
    const plan = aiModulePlanSchema.parse(input.plan)
    const descriptors = input.sourceImages ?? input.sources ?? input.facts.sourceImages ?? []
    return { outline: validatePlan(plan, input.config, input.facts, input.profile, descriptors), source: 'ai' }
  } catch (error) {
    return fallback(error instanceof Error ? error.message : String(error))
  }
}

export function listSupportingModules(): DetailModuleId[] {
  return [...SUPPORTING_MODULES]
}
