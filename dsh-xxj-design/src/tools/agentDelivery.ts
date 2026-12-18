import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import { canonicalJson } from '../agent/stateSigning.ts'
import {
  buildAgentDeliveryContract,
  mergeDeliveryFacts,
  planAgentDeliveryInputSchema,
  summarizeAgentDelivery,
  unresolvedDeliveryChecks,
  unresolvedProductChecks,
  type AgentDeliveryContract,
  type AgentDeliveryProduct,
  type AgentDeliverySummary,
} from '../agent/delivery.ts'
import { planSalesCopy, type SalesCopyPlan } from '../strategy/salesStrategy.ts'
import { planModuleOutline, type ModuleOutlineSlot } from '../strategy/modulePlanning.ts'
import type { CategoryProfile, ProductFacts, PublishLogistics } from '../core/types.ts'
import {
  getNextAgentTaskAction,
  transitionAgentTask,
  type AgentTaskPhase,
  type AgentTaskState,
} from '../agent/interaction.ts'
import { FileAgentTaskStateStore, type AgentTaskStateAnchor } from '../agent/taskStateStore.ts'
import { resolvePlatformProfile } from '../strategy/platformProfile.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentDeliveryToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly now?: (() => string) | undefined
}

export interface AgentDeliveryMutationInput {
  readonly taskId: string
  readonly expectedRevision: number
  readonly products: z.infer<typeof planAgentDeliveryInputSchema>['products']
  /** Optional slot-count matrix; requires an explicit platform. */
  readonly assetMatrix?: {
    readonly whiteBackground: number
    readonly sellingPoint: number
    readonly scene: number
    readonly other: number
    readonly generateListingCopy: boolean
  } | undefined
  readonly platform?: { readonly platform: string; readonly region?: string | undefined; readonly language?: string | undefined } | undefined
  readonly seed?: number | undefined
  /** Raw AI copy plans injected by the host session-model adapter, keyed by productId. */
  readonly copyPlans?: Readonly<Record<string, unknown>> | undefined
  /** Per-product adapter failures retained when model copy planning could not return a plan. */
  readonly copyPlanFallbackReasons?: Readonly<Record<string, string>> | undefined
  /** Raw AI module outlines injected by the host session-model adapter, keyed by productId. */
  readonly modulePlans?: Readonly<Record<string, unknown>> | undefined
  /** Build the plan without signing it and list what a person still has to decide. */
  readonly preview?: boolean | undefined
  /** Sign although checks still need a person; such a plan can never become publish-ready. */
  readonly acceptUnresolvedChecks?: boolean | undefined
}

export interface AgentDeliveryPreviewProduct {
  readonly productId: string
  readonly titleCandidates: ReadonlyArray<{ readonly id: string; readonly kind: string; readonly text: string; readonly characterCount: number }>
  readonly sellingPointCandidates: ReadonlyArray<{ readonly id: string; readonly kind: string; readonly headline: string; readonly body: string }>
  /** Every attribute of the category with the state the plan would freeze; `confirmed` passes its check, `missing` means nothing was found for it. `allowedValues`, when present, is the only accepted set. */
  readonly attributes: ReadonlyArray<{
    readonly key: string
    readonly label: string
    readonly required: boolean
    readonly status: string
    readonly value: string
    readonly confirmedValue?: string | undefined
    readonly allowedValues?: readonly string[] | undefined
  }>
  /** Logistics fields the category requires before the plan can be publish-ready. */
  readonly requiredLogisticsFields: readonly string[]
  readonly logistics?: PublishLogistics | undefined
  /** Checks a person must settle before signing; asset-role checks settle after production. */
  readonly unresolvedChecks: ReadonlyArray<{ readonly code: string; readonly message: string }>
}

export interface AgentDeliveryPreviewResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly preview: true
  readonly products: readonly AgentDeliveryPreviewProduct[]
  readonly deliverySummary: AgentDeliverySummary
  readonly copySources: Readonly<Record<string, { readonly source: 'ai' | 'fallback'; readonly fallbackReason?: string }>>
  readonly moduleSources?: Readonly<Record<string, { readonly source: 'ai' | 'fallback'; readonly fallbackReason?: string }>>
  readonly warnings?: readonly string[]
}

export interface AgentDeliveryToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly delivery: AgentDeliveryContract
  readonly deliverySummary: AgentDeliverySummary
  /** Per-product copy provenance: AI plan accepted or deterministic fallback with a reason. */
  readonly copySources: Readonly<Record<string, { readonly source: 'ai' | 'fallback'; readonly fallbackReason?: string }>>
  /** Per-product module-outline provenance; only present when an asset matrix was planned. */
  readonly moduleSources?: Readonly<Record<string, { readonly source: 'ai' | 'fallback'; readonly fallbackReason?: string }>>
  readonly warnings?: readonly string[]
}

const assetMatrixSchema = z.object({
  whiteBackground: z.number().int().nonnegative(),
  sellingPoint: z.number().int().nonnegative(),
  scene: z.number().int().nonnegative(),
  other: z.number().int().nonnegative(),
  generateListingCopy: z.boolean(),
}).strict()

const platformQuerySchema = z.object({
  platform: z.string().trim().min(1),
  region: z.string().trim().min(1).optional(),
  language: z.string().trim().min(1).optional(),
}).strict()

const inputSchema = planAgentDeliveryInputSchema.extend({
  taskId: z.string().regex(/^agent_task_[a-f0-9]{24}$/),
  expectedRevision: z.number().int().nonnegative(),
  /** Explicit slot counts; when supplied the asset matrix plans delivery slots. */
  assetMatrix: assetMatrixSchema.optional(),
  platform: platformQuerySchema.optional(),
  seed: z.number().int().nonnegative().optional(),
  /** Raw AI copy plans keyed by productId; validated by planSalesCopy before delivery is built. */
  copyPlans: z.record(z.string(), z.unknown()).optional(),
  /** Model adapter failures to preserve in the signed fallback provenance. */
  copyPlanFallbackReasons: z.record(z.string(), z.string().min(1)).optional(),
  /** Raw AI module outlines keyed by productId; validated by planModuleOutline before delivery is built. */
  modulePlans: z.record(z.string(), z.unknown()).optional(),
  preview: z.boolean().optional(),
  acceptUnresolvedChecks: z.boolean().optional(),
}).strict()

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

function describeUnresolvedChecks(checks: ReadonlyArray<{ readonly code: string; readonly message: string }>): string {
  return checks.map((check) => check.code + '（' + check.message + '）').join('；')
}

function previewProduct(product: AgentDeliveryProduct, profile: CategoryProfile): AgentDeliveryPreviewProduct {
  const byKey = new Map(product.specifications.attributes.map((attribute) => [attribute.key, attribute]))
  return {
    productId: product.productId,
    titleCandidates: product.copy.strategy.titleCandidates.map(({ id, kind, text, characterCount }) => ({ id, kind, text, characterCount })),
    sellingPointCandidates: product.copy.strategy.sellingPointCandidates.map(({ id, kind, headline, body }) => ({ id, kind, headline, body })),
    // Every attribute of the category is listed, including the ones nothing was found for:
    // a required attribute without a candidate is exactly the one a person has to supply.
    attributes: profile.publishSchema.importantAttributes.filter((definition) => !definition.deprecated).map((definition) => {
      const attribute = byKey.get(definition.key)
      const allowed = definition.allowedValues ? { allowedValues: [...definition.allowedValues] } : {}
      if (!attribute) return { key: definition.key, label: definition.label, required: definition.required, status: 'missing', value: '', ...allowed }
      return {
        key: attribute.key,
        label: definition.label,
        required: definition.required,
        status: attribute.status,
        value: attribute.value,
        ...(attribute.confirmedValue !== undefined ? { confirmedValue: attribute.confirmedValue } : {}),
        ...allowed,
      }
    }),
    requiredLogisticsFields: [...profile.publishSchema.requiredLogisticsFields],
    ...(product.specifications.logistics ? { logistics: product.specifications.logistics } : {}),
    unresolvedChecks: unresolvedProductChecks(product).map(({ code, message }) => ({ code, message })),
  }
}

/** Build and sign a complete product-page delivery plan before any production work starts. */
export function createAgentDeliveryTool(options: AgentDeliveryToolHostOptions): ToolDefinition<AgentDeliveryMutationInput, Promise<AgentDeliveryToolResult | AgentDeliveryPreviewResult>> {
  const store = new FileAgentTaskStateStore({ directory: options.stateDirectory, storageKey: options.storageKey, anchor: options.anchor })
  return {
    name: 'plan_agent_delivery',
    description: 'Plan dynamic main/detail images, title candidates, selling points, specifications, SKU source mappings and publish checks; preview: true lists the candidates and decisions without signing',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = inputSchema.parse(input)
      let state = await store.load(parsed.taskId)
      if (!['direction-selection', 'review', 'packaging', 'failed'].includes(state.phase)) throw new Error('Delivery planning requires completed direction selection')
      if (state.revision !== parsed.expectedRevision) throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      const requestHash = sha256(canonicalJson({ products: parsed.products, assetMatrix: parsed.assetMatrix, platform: parsed.platform, seed: parsed.seed }))
      if (!parsed.preview && state.delivery && state.deliveryRequestHash === requestHash) return deepFreeze({ taskId: state.taskId, revision: state.revision, phase: state.phase, nextAction: getNextAgentTaskAction(state), delivery: state.delivery, deliverySummary: summarizeAgentDelivery(state.delivery)!, copySources: {} })
      const now = options.now?.() ?? new Date().toISOString()
      const platformId = parsed.platform?.platform ?? state.requirements?.platform
      const platform = platformId
        ? resolvePlatformProfile(parsed.platform ?? { platform: platformId })
        : undefined
      if (parsed.assetMatrix && !platform) {
        throw new Error('Asset matrix delivery requires a platform in the request or saved task requirements')
      }
      const productIds = new Set(parsed.products.map((product) => product.productId))
      const unknownCopyPlanKeys = Object.keys(parsed.copyPlans ?? {}).filter((productId) => !productIds.has(productId))
      const unknownCopyFallbackKeys = Object.keys(parsed.copyPlanFallbackReasons ?? {}).filter((productId) => !productIds.has(productId))
      if (unknownCopyPlanKeys.length > 0 || unknownCopyFallbackKeys.length > 0) {
        throw new Error('AI copy plans reference unknown products: ' + [...unknownCopyPlanKeys, ...unknownCopyFallbackKeys].join(', '))
      }
      const unknownModulePlanKeys = Object.keys(parsed.modulePlans ?? {}).filter((productId) => !productIds.has(productId))
      if (unknownModulePlanKeys.length > 0) throw new Error('AI module plans reference unknown products: ' + unknownModulePlanKeys.join(', '))
      const copyPlans: Record<string, SalesCopyPlan> = {}
      const copySources: Record<string, { source: 'ai' | 'fallback'; fallbackReason?: string }> = {}
      const modulePlans: Record<string, readonly ModuleOutlineSlot[]> = {}
      const moduleSources: Record<string, { source: 'ai' | 'fallback'; fallbackReason?: string }> = {}
      const warnings: string[] = []
      for (const productInput of parsed.products) {
        const analysis = state.productAnalyses.find((item) => item.productId === productInput.productId)
        if (!analysis) continue
        const mergedFacts: ProductFacts = { ...analysis, facts: mergeDeliveryFacts(analysis.facts, productInput.userFacts ?? []) }
        const rawPlan = parsed.copyPlans?.[productInput.productId]
        const plannedCopy = planSalesCopy({
          facts: mergedFacts,
          profile: state.categoryProfile!,
          ...(rawPlan === undefined ? {} : { plan: rawPlan }),
          ...(parsed.copyPlanFallbackReasons?.[productInput.productId] === undefined ? {} : { fallbackReason: parsed.copyPlanFallbackReasons[productInput.productId] }),
        })
        copyPlans[productInput.productId] = plannedCopy
        copySources[productInput.productId] = {
          source: plannedCopy.source,
          ...(plannedCopy.fallbackReason ? { fallbackReason: plannedCopy.fallbackReason } : {}),
        }
        if (rawPlan !== undefined && plannedCopy.source === 'fallback') {
          warnings.push('AI sales copy plan was rejected for ' + productInput.productId + '; deterministic template used: ' + (plannedCopy.fallbackReason ?? 'unknown reason'))
        }
        if (parsed.assetMatrix && platform) {
          const rawModulePlan = parsed.modulePlans?.[productInput.productId]
          const plannedModules = planModuleOutline({
            config: parsed.assetMatrix,
            facts: mergedFacts,
            profile: state.categoryProfile!,
            ...(rawModulePlan === undefined ? {} : { plan: rawModulePlan }),
          })
          if (plannedModules.outline) modulePlans[productInput.productId] = plannedModules.outline
          moduleSources[productInput.productId] = {
            source: plannedModules.source,
            ...(plannedModules.fallbackReason ? { fallbackReason: plannedModules.fallbackReason } : {}),
          }
          if (rawModulePlan !== undefined && plannedModules.source === 'fallback') {
            warnings.push('AI module plan was rejected for ' + productInput.productId + '; deterministic matrix rotation used: ' + (plannedModules.fallbackReason ?? 'unknown reason'))
          }
        }
      }
      const delivery = buildAgentDeliveryContract({
        createdAt: now,
        groups: state.groups,
        sourceImages: state.sourceImages,
        productAnalyses: state.productAnalyses,
        categoryProfile: state.categoryProfile!,
        selectedDirections: state.selectedDirections,
        skuPlans: state.skuPlans,
        productInputs: parsed.products,
        copyPlans,
        ...(Object.keys(modulePlans).length > 0 ? { modulePlans } : {}),
        ...(state.requirements?.preferredStyleId ? { preferredStyleId: state.requirements.preferredStyleId } : {}),
        directionCandidates: state.directionCandidates,
        ...(parsed.assetMatrix ? { assetMatrix: parsed.assetMatrix } : {}),
        ...(platform ? { platform } : {}),
        ...(parsed.seed === undefined ? {} : { seed: parsed.seed }),
      })
      if (parsed.preview) {
        return deepFreeze({
          taskId: state.taskId,
          revision: state.revision,
          phase: state.phase,
          nextAction: getNextAgentTaskAction(state),
          preview: true as const,
          products: delivery.products.map((product) => previewProduct(product, state.categoryProfile!)),
          deliverySummary: summarizeAgentDelivery(delivery)!,
          copySources,
          ...(Object.keys(moduleSources).length > 0 ? { moduleSources } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        })
      }
      // The signed plan is immutable, so a person's pending decisions could never be supplied
      // afterwards and production would be spent on a plan that can at best reach "draft".
      const unresolved = unresolvedDeliveryChecks(delivery)
      if (unresolved.length > 0 && parsed.acceptUnresolvedChecks !== true) {
        throw new Error('Delivery plan cannot be signed while checks still need a person: ' + describeUnresolvedChecks(unresolved)
          + '. Call plan_agent_delivery with preview: true to see the title candidates and the required attribute and logistics decisions, ask the user once, then submit them in the same call as the plan.')
      }
      if (state.delivery || state.phase !== 'direction-selection') {
        state = transitionAgentTask(state, { type: 'task-inputs-updated', invalidate: 'delivery', reason: 'Delivery plan updated' }, now, { storageKey: options.storageKey })
        await store.save(state)
      }
      const planned = transitionAgentTask(state, { type: 'delivery-planned', delivery, requestHash }, now, { storageKey: options.storageKey })
      await store.save(planned)
      return deepFreeze({
        taskId: planned.taskId,
        revision: planned.revision,
        phase: planned.phase,
        nextAction: getNextAgentTaskAction(planned),
        delivery: planned.delivery!,
        deliverySummary: summarizeAgentDelivery(planned.delivery)!,
        copySources,
        ...(Object.keys(moduleSources).length > 0 ? { moduleSources } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      })
    },
  }
}
