import { z } from 'zod'
import {
  buildAgentDeliveryContract,
  mergeDeliveryFacts,
  planAgentDeliveryInputSchema,
  summarizeAgentDelivery,
  type AgentDeliveryContract,
  type AgentDeliverySummary,
} from '../agent/delivery.ts'
import { planSalesCopy, type SalesCopyPlan } from '../strategy/salesStrategy.ts'
import { planModuleOutline, type ModuleOutlineSlot } from '../strategy/modulePlanning.ts'
import type { ProductFacts } from '../core/types.ts'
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
  /** Raw AI module outlines injected by the host session-model adapter, keyed by productId. */
  readonly modulePlans?: Readonly<Record<string, unknown>> | undefined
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
  /** Raw AI module outlines keyed by productId; validated by planModuleOutline before delivery is built. */
  modulePlans: z.record(z.string(), z.unknown()).optional(),
}).strict()

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

/** Build and sign a complete product-page delivery plan before any production work starts. */
export function createAgentDeliveryTool(options: AgentDeliveryToolHostOptions): ToolDefinition<AgentDeliveryMutationInput, Promise<AgentDeliveryToolResult>> {
  const store = new FileAgentTaskStateStore({ directory: options.stateDirectory, storageKey: options.storageKey, anchor: options.anchor })
  return {
    name: 'plan_agent_delivery',
    description: 'Plan dynamic main/detail images, title candidates, selling points, specifications, SKU source mappings and publish checks',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = inputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      if (state.phase !== 'direction-selection') throw new Error('Delivery planning requires completed direction selection')
      if (state.revision !== parsed.expectedRevision) throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      if (state.delivery) throw new Error('A signed delivery plan is immutable')
      const now = options.now?.() ?? new Date().toISOString()
      const platform = parsed.platform ? resolvePlatformProfile(parsed.platform) : undefined
      const productIds = new Set(parsed.products.map((product) => product.productId))
      const unknownCopyPlanKeys = Object.keys(parsed.copyPlans ?? {}).filter((productId) => !productIds.has(productId))
      if (unknownCopyPlanKeys.length > 0) throw new Error('AI copy plans reference unknown products: ' + unknownCopyPlanKeys.join(', '))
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
        })
        copyPlans[productInput.productId] = {
          titleCandidates: plannedCopy.titleCandidates,
          sellingPointCandidates: plannedCopy.sellingPointCandidates,
        }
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
      const planned = transitionAgentTask(state, { type: 'delivery-planned', delivery }, now, { storageKey: options.storageKey })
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
