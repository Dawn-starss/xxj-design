import { z } from 'zod'
import {
  askUserOnce,
  blockingQuestionSchema,
  getNextAgentTaskAction,
  submitUserAnswers,
  type AgentTaskPhase,
  type AgentTaskState,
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

/**
 * Accepts a submitted question list when it asks the same things the understanding asks.
 * Wording, order and extra descriptive fields are the model's business; identity, kind,
 * required flag and any offered choices are not, because answers are keyed by question id.
 */
function questionsMatchUnderstanding(actual: readonly BlockingQuestion[], expected: readonly BlockingQuestion[]): boolean {
  if (actual.length !== expected.length) return false
  const byId = new Map(actual.map((question) => [question.id, question]))
  if (byId.size !== actual.length) return false
  return expected.every((want) => {
    const got = byId.get(want.id)
    if (!got) return false
    if (got.code !== want.code || got.kind !== want.kind || got.required !== want.required) return false
    if (!want.choices) return true
    return want.choices.every((choice) => got.choices?.includes(choice))
  })
}

function cloneQuestion(question: BlockingQuestion): BlockingQuestion {
  return {
    ...question,
    ...(question.choices ? { choices: [...question.choices] } : {}),
  }
}

/**
 * Validates and canonicalizes a question ask before any UI is opened.
 * In analysis the understanding owns identity, wording and choices; wording,
 * order and extra descriptive fields from the model may be ignored, and model
 * extra options must not diverge from what is offered or persisted.
 */
export function resolveAgentUserQuestions(state: AgentTaskState, questions: readonly BlockingQuestion[]): BlockingQuestion[] {
  if (state.phase === 'awaiting-user') throw new Error('Blocking questions must be aggregated into one user request')
  if (state.blockingQuestions.length > 0) throw new Error('Blocking questions are already pending')
  if (!['analysis', 'sku-confirmation', 'direction-sampling', 'direction-selection', 'review'].includes(state.phase)) {
    throw new Error('Blocking questions are not allowed in the current phase')
  }
  const expectedQuestions = state.understanding && state.phase === 'analysis'
    ? blockingQuestionsFromUnderstanding(state.understanding)
    : undefined
  if (expectedQuestions !== undefined) {
    if (!questionsMatchUnderstanding(questions, expectedQuestions)) {
      throw new Error('Blocking questions must cover the current product understanding: expected '
        + expectedQuestions.map((question) => question.id
          + (question.choices ? ' with choices ' + question.choices.join(' / ') : '')).join('; '))
    }
    return expectedQuestions.map(cloneQuestion)
  }
  const ids = questions.map((question) => question.id)
  if (new Set(ids).size !== ids.length) throw new Error('Blocking question IDs must be unique')
  return questions.map(cloneQuestion)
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
      const expectedQuestions = resolveAgentUserQuestions(state, parsed.questions)
      // The persisted questions are the resolved canonical ones; the host offered the same
      // choices, so answers stay bound to both the UI and the understanding.
      const asked = askUserOnce(state, expectedQuestions, options.now?.(), { storageKey: options.storageKey })
      await store.save(asked)
      return summarize(asked)
    },
  }

  const submitAgentUserAnswers: ToolDefinition<SubmitAgentUserAnswersToolInput, Promise<AgentQuestionToolResult>> = {
    name: 'submit_agent_user_answers',
    description: 'Persist explicit user answers and resume the prior phase without reanalyzing products',
    sideEffects: 'local-write',
    execute: async (input, context) => {
      const parsed = submitAgentUserAnswersInputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      if (state.revision !== parsed.expectedRevision) {
        throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      }
      const trustedHostCustomAnswers = context?.trustedHostCustomAnswers
      const answered = submitUserAnswers(state, { ...parsed.answers }, options.now?.(), {
        storageKey: options.storageKey,
        ...(trustedHostCustomAnswers !== undefined ? { trustedHostCustomAnswers } : {}),
      })
      await store.save(answered)
      return summarize(answered)
    },
  }

  return Object.freeze({ askAgentUserOnce, submitAgentUserAnswers })
}
