import { z } from 'zod'
import {
  buildAgentDeliveryContract,
  planAgentDeliveryInputSchema,
  summarizeAgentDelivery,
  type AgentDeliveryContract,
  type AgentDeliverySummary,
} from '../agent/delivery.ts'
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
}

export interface AgentDeliveryToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly delivery: AgentDeliveryContract
  readonly deliverySummary: AgentDeliverySummary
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
      const delivery = buildAgentDeliveryContract({
        createdAt: now,
        groups: state.groups,
        sourceImages: state.sourceImages,
        productAnalyses: state.productAnalyses,
        categoryProfile: state.categoryProfile!,
        selectedDirections: state.selectedDirections,
        skuPlans: state.skuPlans,
        productInputs: parsed.products,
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
      })
    },
  }
}
