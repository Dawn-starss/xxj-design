import { z } from 'zod'
import {
  groupAgentProducts,
  type AgentImageInput,
  semanticProductGroupInputSchema,
  type SemanticProductGroupInput,
} from '../agent/intake.ts'
import {
  FileAgentTaskStateStore,
  type AgentTaskStateAnchor,
} from '../agent/taskStateStore.ts'
import {
  createAgentTaskStateFromVerifiedSourceImages,
  getNextAgentTaskAction,
  intakeVerifiedSourceImages,
  transitionAgentTask,
  type AgentTaskState,
} from '../agent/interaction.ts'
import { userRequirementsSchema, type UserRequirements } from '../agent/understanding.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentIntakeToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly allowedSourceRoots: readonly string[]
  readonly now?: (() => string) | undefined
  readonly suggestGroups?: (context: {
    taskId: string
    sourceImages: AgentTaskState['sourceImages']
    requirements: UserRequirements
    userInput?: AgentTaskState['userInput']
  }, options: { signal?: AbortSignal; agent?: unknown }) => Promise<unknown>
}

export interface IntakeAgentImagesToolInput {
  readonly images: readonly AgentImageInput[]
}

export interface GroupAgentImagesToolInput {
  readonly taskId: string
  readonly expectedRevision: number
  readonly groups?: readonly SemanticProductGroupInput[]
  readonly requirements?: unknown
}

export interface IntakeAgentImagesToolResult extends AgentTaskToolSummary {
  readonly status: 'created'
}

export interface AgentTaskToolSummary {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskState['phase']
  readonly nextAction: string
  readonly sourceImages: AgentTaskState['sourceImages']
  readonly groups: AgentTaskState['groups']
}

export interface AgentIntakeToolDefinitions {
  readonly intakeAgentImages: ToolDefinition<IntakeAgentImagesToolInput, Promise<IntakeAgentImagesToolResult>>
  readonly groupAgentImages: ToolDefinition<GroupAgentImagesToolInput, Promise<AgentTaskToolSummary>>
}

const taskIdSchema = z.string().regex(/^agent_task_[a-f0-9]{24}$/)
const INTAKE_TASK_CREATION_ATTEMPTS = 5
const expectedRevisionSchema = z.number().int().nonnegative()
const agentImageInputSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
}).strict()
const intakeInputSchema = z.object({
  images: z.array(agentImageInputSchema).nonempty(),
}).strict()
  const automaticGroupInputSchema = semanticProductGroupInputSchema.extend({
    sourceImageIds: z.array(z.string()).min(1),
  }).strict()
  const groupInputSchema = z.object({
  taskId: taskIdSchema,
  expectedRevision: expectedRevisionSchema,
  groups: z.array(semanticProductGroupInputSchema).nonempty().optional(),
  requirements: userRequirementsSchema.optional(),
}).strict().refine((value) => value.groups !== undefined || value.requirements !== undefined, 'Provide groups or authorized requirements for automatic grouping')

function summarize(state: AgentTaskState): AgentTaskToolSummary {
  return Object.freeze({
    taskId: state.taskId,
    revision: state.revision,
    phase: state.phase,
    nextAction: getNextAgentTaskAction(state),
    sourceImages: state.sourceImages,
    groups: state.groups,
  })
}

/**
 * Creates host-registered tools with trusted persistence configuration closed over.
 * The storage key and state directory never appear in tool JSON input or output.
 */
export function createAgentIntakeTools(options: AgentIntakeToolHostOptions): AgentIntakeToolDefinitions {
  if (options.allowedSourceRoots.length === 0) {
    throw new Error('At least one allowed source root is required')
  }
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
  })

  const intakeAgentImages: ToolDefinition<IntakeAgentImagesToolInput, Promise<IntakeAgentImagesToolResult>> = {
    name: 'intake_agent_images',
    description: 'Verify 1–N local source images, create a signed agent task, and persist revision 0',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = intakeInputSchema.parse(input)
      const createdAt = options.now?.()
      const sourceImages = await intakeVerifiedSourceImages(parsed.images, {
        allowedSourceRoots: options.allowedSourceRoots,
      })
      for (let attempt = 0; attempt < INTAKE_TASK_CREATION_ATTEMPTS; attempt += 1) {
        const state = createAgentTaskStateFromVerifiedSourceImages({
          sourceImages,
          ...(createdAt !== undefined ? { now: createdAt } : {}),
          storageKey: options.storageKey,
        })
        const status = await store.createIfAbsent(state)
        if (status === 'created') {
          return Object.freeze({ ...summarize(state), status: 'created' })
        }
        // A random task ID collision must never load or reuse the existing
        // historical task; allocate a fresh instance ID and try again.
      }
      throw new Error('Agent task ID collision: could not allocate a unique task ID after ' + INTAKE_TASK_CREATION_ATTEMPTS + ' attempts')
    },
  }

  const groupAgentImages: ToolDefinition<GroupAgentImagesToolInput, Promise<AgentTaskToolSummary>> = {
    name: 'group_agent_images',
    description: 'Apply a host-agent semantic product partition to an intake task at the expected revision',
    sideEffects: 'local-write',
    execute: async (input, context) => {
      const parsed = groupInputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      if (state.revision !== parsed.expectedRevision) {
        throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      }
      let current = state
      if (parsed.requirements && !current.requirements && !parsed.groups
        && !parsed.requirements.authorization.privacyAcknowledged) {
        throw new Error('Automatic grouping requires an acknowledged product-image processing choice')
      }
      if (parsed.requirements && !current.requirements) {
        current = transitionAgentTask(current, { type: 'requirements-updated', requirements: parsed.requirements }, options.now?.(), { storageKey: options.storageKey })
        await store.save(current)
      }
      let groups = parsed.groups
      if (!groups) {
        if (!options.suggestGroups || !current.requirements) throw new Error('Automatic grouping adapter is unavailable')
        if (!current.requirements.authorization.privacyAcknowledged) {
          throw new Error('Automatic grouping requires an acknowledged product-image processing choice')
        }
        const suggested = await options.suggestGroups({
          taskId: current.taskId,
          sourceImages: current.sourceImages,
          requirements: current.requirements,
          ...(current.userInput ? { userInput: current.userInput } : {}),
        }, {
          ...(context?.signal ? { signal: context.signal } : {}),
          ...(context?.agent !== undefined ? { agent: context.agent } : {}),
        })
        const output = z.object({ groups: z.array(automaticGroupInputSchema).nonempty() }).strict().parse(suggested)
        groups = output.groups
      }
      const grouped = groupAgentProducts(current, groups, options.now?.(), { storageKey: options.storageKey })
      await store.save(grouped)
      return summarize(grouped)
    },
  }

  return Object.freeze({ intakeAgentImages, groupAgentImages })
}
