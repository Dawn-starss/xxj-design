import { join } from 'node:path'
import { z } from 'zod'
import type { CategoryProfile, ProductFacts } from '../core/types.ts'
import { openEphemeralLearningStore, type LearningStore } from '../learning/store.ts'
import {
  analyzeAgentProductGroups,
  type AgentProductAnalysisContext,
  type AgentProductAnalyzer,
} from '../agent/productAnalysis.ts'
import {
  blockingQuestionsFromUnderstanding,
  productUnderstandingCandidateSchema,
  productUnderstandingHash,
  type ProductUnderstandingCandidate,
} from '../agent/understanding.ts'
import {
  getNextAgentTaskAction,
  type AgentTaskPhase,
  type AgentTaskState,
  transitionAgentTask,
} from '../agent/interaction.ts'
import {
  FileAgentTaskStateStore,
  type AgentTaskStateAnchor,
} from '../agent/taskStateStore.ts'
import type { ToolDefinition } from './index.ts'
import type { ProductUnderstanding, UserRequirements } from '../agent/understanding.ts'

export interface AgentAnalysisToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly analyzer: AgentProductAnalyzer
  readonly categoryProfile: CategoryProfile
  readonly understand?: (input: {
    requirements: NonNullable<AgentProductAnalysisContext['requirements']>
    images: readonly { id: string; path: string; hash: string; mimeType: string }[]
    answers: Readonly<Record<string, string>>
    previous?: AgentProductAnalysisContext['previousUnderstanding']
  }, options: { signal?: AbortSignal; agent?: unknown }) => Promise<unknown>
  readonly resolveUnderstandingCandidate?: ((
    candidate: ProductUnderstandingCandidate,
    state: AgentTaskState,
    context: { agent?: unknown; signal?: AbortSignal },
  ) => unknown | Promise<unknown>) | undefined
  readonly learningStore?: LearningStore | undefined
  readonly now?: (() => string) | undefined
}

export interface AnalyzeAgentProductsToolInput {
  readonly taskId: string
  readonly expectedRevision: number
  readonly candidate?: ProductUnderstandingCandidate
}

export interface AnalyzeAgentProductsToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly analyzedProductIds: readonly string[]
  readonly productAnalyses: readonly ProductFacts[]
  readonly categoryProfile?: CategoryProfile
  readonly learningContext: ReturnType<LearningStore['getAgentLearningContext']>
  readonly requirements?: UserRequirements
  readonly understanding?: ProductUnderstanding
  readonly understandingRevision?: number
  readonly blockingQuestions?: readonly import('../agent/interaction.ts').BlockingQuestion[]
}

export const analyzeAgentProductsInputSchema = z.object({
  taskId: z.string().regex(/^agent_task_[a-f0-9]{24}$/),
  expectedRevision: z.number().int().nonnegative(),
  candidate: productUnderstandingCandidateSchema.optional(),
}).strict()

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

/** Create host-bound Agent analysis tools; model input never carries keys, paths or clocks. */
export function createAgentAnalysisTools(options: AgentAnalysisToolHostOptions) {
  const learningStore = options.learningStore ?? openEphemeralLearningStore({
    databasePath: join(options.stateDirectory, 'agent-learning.sqlite'),
  })
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
    learningStore,
  })

  const analyzeAgentProducts: ToolDefinition<AnalyzeAgentProductsToolInput, Promise<AnalyzeAgentProductsToolResult>> = {
    name: 'analyze_agent_products',
    description: 'Run evidence-backed product understanding, request explicit reanalysis when needed, and bind verified facts to signed task state',
    sideEffects: 'local-write',
    execute: async (input, context) => {
      const parsed = analyzeAgentProductsInputSchema.parse(input)
      const state = await store.load(parsed.taskId)
      if (state.revision !== parsed.expectedRevision) {
        throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
      }
      if (parsed.candidate !== undefined && !options.resolveUnderstandingCandidate) {
        throw new Error('Product understanding candidates require a host resolver')
      }
      if ((options.understand || parsed.candidate !== undefined) && !state.requirements) {
        throw new Error('Record user requirements with update_agent_requirements before AI product analysis')
      }
      if (parsed.candidate === undefined && state.understanding && state.understanding.answersRevision !== Object.keys(state.answers).length
        && state.reanalysisRequestedForRevision !== state.revision) {
        const requested = transitionAgentTask(state, {
          type: 'reanalysis-requested',
          expectedUnderstandingHash: productUnderstandingHash(state.understanding),
        }, options.now?.(), { storageKey: options.storageKey })
        await store.save(requested)
        return deepFreeze({
          taskId: requested.taskId,
          revision: requested.revision,
          phase: requested.phase,
          nextAction: getNextAgentTaskAction(requested),
          analyzedProductIds: requested.analyzedProductIds,
          productAnalyses: requested.productAnalyses,
          ...(requested.categoryProfile ? { categoryProfile: requested.categoryProfile } : {}),
          learningContext: options.learningStore?.getAgentLearningContext(options.categoryProfile.categoryId, requested.groups.map((group) => group.productId)) ?? learningStore.getAgentLearningContext(options.categoryProfile.categoryId, requested.groups.map((group) => group.productId)),
          ...(requested.requirements ? { requirements: requested.requirements } : {}),
          ...(requested.understanding ? { understanding: requested.understanding, understandingRevision: requested.understandingRevision } : {}),
          blockingQuestions: [],
        })
      }
      const learningContext = learningStore.getAgentLearningContext(
        options.categoryProfile.categoryId,
        state.groups.map((group) => group.productId),
      )
      const analyzed = await analyzeAgentProductGroups(
        state,
        options.analyzer,
        options.categoryProfile,
        options.now?.(),
        {
          storageKey: options.storageKey,
          learningContext,
          ...(parsed.candidate !== undefined ? {
            understand: () => options.resolveUnderstandingCandidate!(parsed.candidate!, state, {
              ...(context?.agent !== undefined ? { agent: context.agent } : {}),
              ...(context?.signal ? { signal: context.signal } : {}),
            }),
          } : options.understand ? {
            understand: (analysisContext, callOptions) => options.understand!({
              requirements: analysisContext.requirements!,
              images: analysisContext.sourceImages.map((image) => ({
                id: image.id,
                path: image.path,
                hash: image.hash,
                mimeType: 'image/png',
              })),
              answers: analysisContext.answers ?? {},
              ...(analysisContext.previousUnderstanding ? { previous: analysisContext.previousUnderstanding } : {}),
            }, {
              ...callOptions,
              ...(context?.agent !== undefined ? { agent: context.agent } : {}),
            }),
          } : {}),
          ...(context?.signal ? { signal: context.signal } : {}),
          ...(state.reanalysisRequestedForRevision !== undefined ? { reanalysisAuthorized: true } : {}),
          ...(context?.agent !== undefined ? { agent: context.agent } : {}),
        },
      )
      await store.save(analyzed)
      return deepFreeze({
        taskId: analyzed.taskId,
        revision: analyzed.revision,
        phase: analyzed.phase,
        nextAction: getNextAgentTaskAction(analyzed),
        analyzedProductIds: analyzed.analyzedProductIds,
        productAnalyses: analyzed.productAnalyses,
        ...(analyzed.categoryProfile ? { categoryProfile: analyzed.categoryProfile } : {}),
        ...(analyzed.requirements ? { requirements: analyzed.requirements } : {}),
        ...(analyzed.understanding ? { understanding: analyzed.understanding, understandingRevision: analyzed.understandingRevision } : {}),
        ...(analyzed.understanding ? { blockingQuestions: blockingQuestionsFromUnderstanding(analyzed.understanding) } : {}),
        learningContext,
      })
    },
  }

  return Object.freeze({ analyzeAgentProducts })
}
