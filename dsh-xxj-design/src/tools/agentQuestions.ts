import { z } from 'zod'
import {
  askUserOnce,
  blockingQuestionSchema,
  getNextAgentTaskAction,
  submitUserAnswers,
  type AgentTaskPhase,
  type BlockingQuestion,
} from '../agent/interaction.ts'
import { blockingQuestionsFromUnderstanding } from '../agent/understanding.ts'
import {
  FileAgentTaskStateStore,
  type AgentTaskStateAnchor,
} from '../agent/taskStateStore.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentQuestionToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly now?: (() => string) | undefined
}

export interface AskAgentUserOnceToolInput {
  readonly taskId: string
  readonly expectedRevision: number
  readonly questions: readonly BlockingQuestion[]
}

export interface SubmitAgentUserAnswersToolInput {
  readonly taskId: string
  readonly expectedRevision: number
  readonly answers: Readonly<Record<string, string>>
}

export interface AgentQuestionToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly blockingQuestions: readonly BlockingQuestion[]
  readonly answers: Readonly<Record<string, string>>
}

const baseInput = {
  taskId: z.string().regex(/^agent_task_[a-f0-9]{24}$/),
  expectedRevision: z.number().int().nonnegative(),
}

export const askAgentUserOnceInputSchema = z.object({
  ...baseInput,
  questions: z.array(blockingQuestionSchema).min(1),
}).strict()

export const submitAgentUserAnswersInputSchema = z.object({
  ...baseInput,
  answers: z.record(z.string(), z.string()),
}).strict()

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

function summarize(state: Awaited<ReturnType<FileAgentTaskStateStore['load']>>): AgentQuestionToolResult {
  return deepFreeze({
    taskId: state.taskId,
    revision: state.revision,
    phase: state.phase,
    nextAction: getNextAgentTaskAction(state),
    blockingQuestions: state.blockingQuestions,
    answers: state.answers,
  })
}

/** Create host-bound one-shot question tools; answers never trigger automatic reanalysis. */
export function createAgentQuestionTools(options: AgentQuestionToolHostOptions) {
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
  })

  const askAgentUserOnce: ToolDefinition<AskAgentUserOnceToolInput, Promise<AgentQuestionToolResult>> = {
    name: 'ask_agent_user_once',
    description: 'Aggregate all current blocking questions into one persisted user request',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = askAgentUserOnceInputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      if (state.revision !== parsed.expectedRevision) {
        throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      }
      const expectedQuestions = state.understanding && state.phase === 'analysis'
        ? blockingQuestionsFromUnderstanding(state.understanding)
        : undefined
      if (expectedQuestions !== undefined && JSON.stringify(parsed.questions) !== JSON.stringify(expectedQuestions)) {
        throw new Error('Blocking questions must exactly match the current product understanding')
      }
      const asked = askUserOnce(state, [...parsed.questions], options.now?.(), { storageKey: options.storageKey })
      await store.save(asked)
      return summarize(asked)
    },
  }

  const submitAgentUserAnswers: ToolDefinition<SubmitAgentUserAnswersToolInput, Promise<AgentQuestionToolResult>> = {
    name: 'submit_agent_user_answers',
    description: 'Persist explicit user answers and resume the prior phase without reanalyzing products',
    sideEffects: 'local-write',
    execute: async (input) => {
      const parsed = submitAgentUserAnswersInputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      if (state.revision !== parsed.expectedRevision) {
        throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      }
      const answered = submitUserAnswers(state, { ...parsed.answers }, options.now?.(), { storageKey: options.storageKey })
      await store.save(answered)
      return summarize(answered)
    },
  }

  return Object.freeze({ askAgentUserOnce, submitAgentUserAnswers })
}
