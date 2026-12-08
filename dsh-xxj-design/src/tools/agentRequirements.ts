import { z } from 'zod'
import { userRequirementsSchema } from '../agent/understanding.ts'
import {
  getNextAgentTaskAction,
  transitionAgentTask,
  type AgentTaskPhase,
} from '../agent/interaction.ts'
import { FileAgentTaskStateStore, type AgentTaskStateAnchor } from '../agent/taskStateStore.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentRequirementsToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly now?: (() => string) | undefined
}

export interface UpdateAgentRequirementsToolInput {
  readonly taskId: string
  readonly expectedRevision: number
  readonly requirements: unknown
}

export interface UpdateAgentRequirementsToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly requirements: unknown
}

export const updateAgentRequirementsInputSchema = z.object({
  taskId: z.string().regex(/^agent_task_[a-f0-9]{24}$/),
  expectedRevision: z.number().int().nonnegative(),
  requirements: userRequirementsSchema,
}).strict()

/** Create host-bound requirements updates that preserve revision and fail closed on conflicts. */
export function createAgentRequirementsTools(options: AgentRequirementsToolHostOptions) {
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
  })

  const updateAgentRequirements: ToolDefinition<UpdateAgentRequirementsToolInput, Promise<UpdateAgentRequirementsToolResult>> = {
    name: 'update_agent_requirements',
    description: 'Record user requirements during analysis before committing understanding evidence',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = updateAgentRequirementsInputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      if (state.revision !== parsed.expectedRevision) {
        throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      }
      const updated = transitionAgentTask(state, {
        type: 'requirements-updated',
        requirements: parsed.requirements,
      }, options.now?.(), { storageKey: options.storageKey })
      await store.save(updated)
      return Object.freeze({
        taskId: updated.taskId,
        revision: updated.revision,
        phase: updated.phase,
        nextAction: getNextAgentTaskAction(updated),
        requirements: updated.requirements!,
      })
    },
  }

  return Object.freeze({ updateAgentRequirements })
}
