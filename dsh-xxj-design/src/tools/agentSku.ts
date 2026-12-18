import { z } from 'zod'
import {
  confirmSkuPlan,
  proposeSkuPlan,
  skuConfirmationDecisionSchema,
  type SkuPlan,
} from '../publish/skuContract.ts'
import {
  getNextAgentTaskAction,
  transitionAgentTask,
  type AgentTaskPhase,
  type AgentTaskState,
} from '../agent/interaction.ts'
import { canonicalJson } from '../agent/stateSigning.ts'
import { FileAgentTaskStateStore, type AgentTaskStateAnchor } from '../agent/taskStateStore.ts'
import type { LearningStore } from '../learning/store.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentSkuToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly learningStore?: LearningStore | undefined
  readonly now?: (() => string) | undefined
}

const taskFields = {
  taskId: z.string().regex(/^agent_task_[a-f0-9]{24}$/),
  expectedRevision: z.number().int().nonnegative(),
}

const proposeInputSchema = z.object({
  ...taskFields,
  productId: z.string().min(1),
}).strict()

const confirmInputSchema = z.object({
  ...taskFields,
  productId: z.string().min(1),
  confirmationRevision: z.number().int().positive(),
  decisions: z.array(skuConfirmationDecisionSchema).min(1),
}).strict()

export type ProposeAgentSkusInput = z.infer<typeof proposeInputSchema>
export type ConfirmAgentSkusInput = z.infer<typeof confirmInputSchema>

export interface AgentSkuSourceEvidence {
  readonly sourceImageId: string
  readonly recommendedPrimary: boolean
  /** Committed understanding observations explicitly citing this source image; empty when unknown. */
  readonly observations: readonly string[]
}

export interface AgentSkuToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly productId: string
  readonly plan: SkuPlan
  readonly learningContext: ReturnType<LearningStore['getAgentSkuLearningContext']>
  readonly recommendedPrimarySourceImageId: string
  /** All verified group sources, primary first, with their committed per-image observations. */
  readonly sourceEvidence: readonly AgentSkuSourceEvidence[]
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

const LEGACY_SKU_PHASES = new Set<AgentTaskPhase>([
  'direction-sampling',
  'direction-selection',
  'production',
  'review',
  'packaging',
])

function assertSkuPhase(state: AgentTaskState): void {
  const legacyVerification = state.skuLegacyUnverified === true && LEGACY_SKU_PHASES.has(state.phase)
  if (state.phase !== 'sku-confirmation' && !legacyVerification) {
    throw new Error('SKU operations require the sku-confirmation phase')
  }
}

function orderedGroupSources(state: AgentTaskState, group: AgentTaskState['groups'][number]) {
  const sources = state.sourceImages.filter((image) => group.sourceImageIds.includes(image.id))
  const primaryIndex = sources.findIndex((image) => image.id === group.primaryImageId)
  if (primaryIndex <= 0) return sources
  return [sources[primaryIndex]!, ...sources.slice(0, primaryIndex), ...sources.slice(primaryIndex + 1)]
}

function sourceEvidenceFor(state: AgentTaskState, productId: string): AgentSkuSourceEvidence[] {
  const group = state.groups.find((item) => item.productId === productId)
  if (!group) throw new Error('SKU product does not belong to the task: ' + productId)
  const observationsBySource = new Map<string, string[]>()
  for (const entry of state.understanding?.observations ?? []) {
    if (entry.productId !== productId) continue
    for (const observation of entry.observations) {
      const text = observation.text.trim()
      if (!text) continue
      for (const ref of observation.evidenceRefs) {
        if (!ref.startsWith('source:')) continue
        const sourceImageId = ref.slice('source:'.length)
        if (!group.sourceImageIds.includes(sourceImageId)) continue
        const texts = observationsBySource.get(sourceImageId) ?? []
        if (!texts.includes(text)) {
          texts.push(text)
          observationsBySource.set(sourceImageId, texts)
        }
      }
    }
  }
  return orderedGroupSources(state, group).map((source) => ({
    sourceImageId: source.id,
    recommendedPrimary: source.id === group.primaryImageId,
    observations: observationsBySource.get(source.id) ?? [],
  }))
}

function skuResult(
  state: AgentTaskState,
  productId: string,
  learningContext: ReturnType<LearningStore['getAgentSkuLearningContext']>,
): AgentSkuToolResult {
  const group = state.groups.find((item) => item.productId === productId)
  if (!group) throw new Error('SKU product does not belong to the task: ' + productId)
  return deepFreeze({
    taskId: state.taskId,
    revision: state.revision,
    phase: state.phase,
    nextAction: getNextAgentTaskAction(state),
    productId,
    plan: state.skuPlans[productId]!,
    learningContext,
    recommendedPrimarySourceImageId: group.primaryImageId,
    sourceEvidence: sourceEvidenceFor(state, productId),
  })
}

/** Propose evidence-bound SKU candidates without confirming or publishing them. */
export function createAgentSkuProposalTool(options: AgentSkuToolHostOptions): ToolDefinition<ProposeAgentSkusInput, Promise<AgentSkuToolResult>> {
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
    ...(options.learningStore ? { learningStore: options.learningStore } : {}),
  })
  return {
    name: 'propose_agent_skus',
    description: 'Propose evidence-bound pending SKU candidates and a specification matrix for explicit user confirmation',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = proposeInputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      assertSkuPhase(state)
      if (state.revision !== parsed.expectedRevision) {
        throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      }
      const group = state.groups.find((item) => item.productId === parsed.productId)
      if (!group) throw new Error('SKU product does not belong to the task: ' + parsed.productId)
      if (state.skuPlans[parsed.productId]?.status === 'confirmed') {
        throw new Error('Confirmed SKU plan cannot be replaced by a proposal')
      }
      const sourceImages = orderedGroupSources(state, group)
      const learningContext = options.learningStore?.getAgentSkuLearningContext(undefined, [parsed.productId])
        ?? { suggestedSpecKeys: [], sourceEventIds: [], evidenceRefs: [], scope: 'none' as const }
      const plan = proposeSkuPlan({
        productId: parsed.productId,
        categoryProfile: state.categoryProfile!,
        sourceImages,
        learningContext,
        primaryImageId: group.primaryImageId,
      })
      const now = options.now?.() ?? new Date().toISOString()
      const next = transitionAgentTask(state, { type: 'skus-proposed', productId: parsed.productId, plan }, now, { storageKey: options.storageKey })
      await store.save(next)
      return skuResult(next, parsed.productId, learningContext)
    },
  }
}

/** Apply explicit SKU decisions and freeze a zero-conflict confirmation snapshot. */
export function createAgentSkuConfirmationTool(options: AgentSkuToolHostOptions): ToolDefinition<ConfirmAgentSkusInput, Promise<AgentSkuToolResult>> {
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
    ...(options.learningStore ? { learningStore: options.learningStore } : {}),
  })
  return {
    name: 'confirm_agent_skus',
    description: 'Confirm explicit SKU source, category and attribute decisions; reject unresolved conflicts and freeze the plan',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = confirmInputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      const group = state.groups.find((item) => item.productId === parsed.productId)
      const current = state.skuPlans[parsed.productId]
      if (group && current?.status === 'confirmed' && current.confirmationRevision === parsed.confirmationRevision) {
        const sourceImages = orderedGroupSources(state, group)
        const replay = confirmSkuPlan({
          plan: current,
          categoryProfile: state.categoryProfile!,
          sourceImages,
          decisions: parsed.decisions,
          confirmationRevision: parsed.confirmationRevision,
        })
        if (canonicalJson(replay) !== canonicalJson(current)) {
          throw new Error('SKU confirmation replay does not match the confirmed plan')
        }
        const learningContext = options.learningStore?.getAgentSkuLearningContext(current.categoryId, [parsed.productId])
          ?? { suggestedSpecKeys: [], sourceEventIds: [], evidenceRefs: [], scope: 'none' as const }
        return skuResult(state, parsed.productId, learningContext)
      }
      assertSkuPhase(state)
      if (!group || !current) throw new Error('SKU proposal is missing for product: ' + parsed.productId)
      const sourceImages = orderedGroupSources(state, group)
      if (state.revision !== parsed.expectedRevision) {
        throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      }
      const expectedConfirmationRevision = (current.confirmationRevision ?? 0) + 1
      if (parsed.confirmationRevision !== expectedConfirmationRevision) {
        throw new Error('SKU confirmation revision must be the next revision: ' + expectedConfirmationRevision)
      }
      const plan = confirmSkuPlan({
        plan: current,
        categoryProfile: state.categoryProfile!,
        sourceImages,
        decisions: parsed.decisions,
        confirmationRevision: parsed.confirmationRevision,
      })
      const now = options.now?.() ?? new Date().toISOString()
      const next = transitionAgentTask(state, { type: 'skus-confirmed', productId: parsed.productId, plan }, now, { storageKey: options.storageKey })
      await store.save(next)
      const learningContext = options.learningStore?.getAgentSkuLearningContext(plan.categoryId, [parsed.productId])
        ?? { suggestedSpecKeys: [], sourceEventIds: [], evidenceRefs: [], scope: 'none' as const }
      return skuResult(next, parsed.productId, learningContext)
    },
  }
}

export function createAgentSkuTools(options: AgentSkuToolHostOptions): {
  readonly proposeAgentSkus: ToolDefinition<ProposeAgentSkusInput, Promise<AgentSkuToolResult>>
  readonly confirmAgentSkus: ToolDefinition<ConfirmAgentSkusInput, Promise<AgentSkuToolResult>>
} {
  return {
    proposeAgentSkus: createAgentSkuProposalTool(options),
    confirmAgentSkus: createAgentSkuConfirmationTool(options),
  }
}
