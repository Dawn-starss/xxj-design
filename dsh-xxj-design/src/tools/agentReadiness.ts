import { z } from 'zod'
import {
  getNextAgentTaskAction,
  transitionAgentTask,
  type AgentTaskPhase,
  type AgentTaskState,
} from '../agent/interaction.ts'
import {
  buildAgentPublishReadiness,
  type AgentPublishReadiness,
} from '../agent/publishReadiness.ts'
import { canonicalJson } from '../agent/stateSigning.ts'
import { FileAgentTaskStateStore, type AgentTaskStateAnchor } from '../agent/taskStateStore.ts'
import type { LearningStore } from '../learning/store.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentReadinessToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly learningStore?: LearningStore | undefined
  readonly now?: (() => string) | undefined
}

export const evaluateAgentPublishReadinessInputSchema = z.object({
  taskId: z.string().regex(/^agent_task_[a-f0-9]{24}$/),
  expectedRevision: z.number().int().nonnegative(),
}).strict()

export type EvaluateAgentPublishReadinessInput = z.infer<typeof evaluateAgentPublishReadinessInputSchema>

export interface AgentReadinessToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly productionAttempt: number
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly readiness: AgentPublishReadiness
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

function readinessResult(state: AgentTaskState): AgentReadinessToolResult {
  return deepFreeze({
    taskId: state.taskId,
    revision: state.revision,
    phase: state.phase,
    productionAttempt: state.productionAttempt,
    nextAction: getNextAgentTaskAction(state),
    readiness: state.publishReadiness!,
  })
}

/** Evaluate the authoritative publish-readiness gate after review and before packaging. */
export function createAgentReadinessTool(options: AgentReadinessToolHostOptions): ToolDefinition<EvaluateAgentPublishReadinessInput, Promise<AgentReadinessToolResult>> {
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
    ...(options.learningStore ? { learningStore: options.learningStore } : {}),
  })
  return {
    name: 'evaluate_agent_publish_readiness',
    description: 'Evaluate delivery checklist, category preflight and review evidence into a signed draft or publish-ready gate',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = evaluateAgentPublishReadinessInputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      if (state.phase !== 'packaging') throw new Error('Publish readiness can only be evaluated during packaging')
      if (!state.delivery) throw new Error('Publish readiness requires a frozen delivery plan')
      if (!state.categoryProfile) throw new Error('Publish readiness requires a bound category profile')
      if (state.review.status !== 'passed') throw new Error('Publish readiness requires a passed review')
      const now = options.now?.() ?? new Date().toISOString()
      const readiness = buildAgentPublishReadiness({
        delivery: state.delivery,
        categoryProfile: state.categoryProfile,
        review: {
          status: state.review.status,
          ...(state.review.assetReports ? { assetReports: state.review.assetReports } : {}),
          ...(state.review.pageReports ? { pageReports: state.review.pageReports } : {}),
        },
        productionAttempt: state.productionAttempt,
        assetHashes: Object.fromEntries(state.assets.map((asset) => [asset.assetId, asset.hash])),
        ...(state.detailPages ? { detailPages: state.detailPages } : {}),
        now,
      })
      if (state.publishReadiness
        && state.publishReadiness.evidenceHash === readiness.evidenceHash
        && state.publishReadiness.status === readiness.status
        && canonicalJson(state.publishReadiness.products) === canonicalJson(readiness.products)) {
        return readinessResult(state)
      }
      if (state.revision !== parsed.expectedRevision) {
        throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      }
      const next = transitionAgentTask(state, { type: 'readiness-evaluated', readiness }, now, { storageKey: options.storageKey })
      await store.save(next)
      return readinessResult(next)
    },
  }
}
