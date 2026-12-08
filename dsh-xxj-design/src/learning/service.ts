import { sha256 } from '../core/hash.ts'
import { deterministicId, stableJson } from '../core/ids.ts'
import type {
  AssetSpec,
  GenerationResult,
  GenerationRunRecord,
  DirectionChoice,
  LearningSummary,
  ReviewReport,
  StructuredPrompt,
  StyleFeedback,
  StylePlanningContext,
} from '../core/types.ts'
import type { LearningStore, RecordGenerationAttemptInput } from './store.ts'
import type { PromptAuditRecord } from '../prompt/types.ts'

export interface PipelineLearningInput {
  store: LearningStore
  productId: string
  categoryId: string
  assets: AssetSpec[]
  prompts: StructuredPrompt[]
  generations: GenerationResult[]
  reviews: ReviewReport[]
  promptAudits?: PromptAuditRecord[]
  /** Optional intermediate attempts captured before a final GenerationResult exists. */
  generationAttempts?: RecordGenerationAttemptInput[]
  sourceHash: string
  createdAt: string
}

function requireAt<T>(items: T[], index: number, label: string, assetId: string): T {
  const item = items[index]
  if (item === undefined) throw new Error(label + ' is missing for asset ' + assetId)
  return item
}

/** Persist the learning evidence produced by one pipeline run. */
export function recordPipelineLearning(input: PipelineLearningInput): LearningSummary {
  const seenAssetIds = new Set<string>()
  for (const asset of input.assets) {
    if (seenAssetIds.has(asset.id)) throw new Error('Duplicate asset id in learning input: ' + asset.id)
    seenAssetIds.add(asset.id)
  }
  for (const audit of input.promptAudits ?? []) {
    input.store.recordPromptRun({
      id: audit.id, inputHash: audit.inputHash, prompt: audit.prompt,
      ...(audit.model !== undefined ? { model: audit.model } : {}),
      version: audit.version, createdAt: audit.createdAt, updatedAt: audit.updatedAt, audit,
    })
  }
  for (const attempt of input.generationAttempts ?? []) {
    input.store.recordGenerationAttempt(attempt)
  }

  for (const [index, asset] of input.assets.entries()) {
    const prompt = requireAt(input.prompts, index, 'Structured prompt', asset.id)
    const review = requireAt(input.reviews, index, 'Review report', asset.id)
    const generation = input.generations.find((item) => item.assetId === asset.id)
    if (!generation) throw new Error('Generation result is missing for asset ' + asset.id)

    const promptAudit = input.promptAudits
      ?.filter((audit) => audit.assetId === asset.id)
      .sort((left, right) => left.revision - right.revision)
      .at(-1)
    const inputHash = promptAudit?.inputHash ?? sha256(stableJson({
      productId: input.productId,
      assetId: asset.id,
      prompt,
    }))
    const promptRunId = promptAudit?.id ?? deterministicId('prompt_run', inputHash)
    const promptRun = input.store.recordPromptRun({
      id: promptRunId,
      inputHash,
      prompt,
      ...(promptAudit?.model !== undefined
        ? { model: promptAudit.model }
        : generation.model !== undefined ? { model: generation.model } : {}),
      version: promptAudit?.version ?? generation.provenance.promptVersion,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
      ...(promptAudit ? { audit: promptAudit } : {}),
    })

    const generationSucceeded = generation.usage.successes > 0 && generation.outputPaths.length > 0
    const status: GenerationRunRecord['status'] = generationSucceeded && review.status !== 'failed'
      ? 'completed'
      : 'failed'
    const generationRunId = deterministicId('generation_run', {
      productId: input.productId,
      assetId: asset.id,
      promptRunId,
      sourceHash: input.sourceHash,
      providerId: generation.providerId,
      model: generation.model ?? null,
      workflowId: generation.workflowId ?? null,
      seed: generation.seed ?? null,
    })
    input.store.recordGenerationRun({
      id: generationRunId,
      productId: input.productId,
      assetId: asset.id,
      providerId: generation.providerId,
      promptRunId: promptRun.id,
      ...(generation.seed !== undefined ? { seed: generation.seed } : {}),
      status,
      usage: generation.usage,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    })

    input.store.recordLearningEvent({
      id: deterministicId('learning_event', { generationRunId, eventType: 'generation' }),
      productId: input.productId,
      assetId: asset.id,
      eventType: 'generation',
      payload: {
        categoryId: input.categoryId,
        sourceHash: input.sourceHash,
        promptRunId,
        generationRunId,
        status,
        generation,
      },
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    })
    input.store.recordLearningEvent({
      id: deterministicId('learning_event', {
        productId: input.productId,
        assetId: asset.id,
        promptRunId,
        sourceHash: input.sourceHash,
        eventType: 'review',
        status: review.status,
        reviewer: review.reviewer,
        issues: review.issues,
      }),
      productId: input.productId,
      assetId: asset.id,
      eventType: 'review',
      payload: {
        categoryId: input.categoryId,
        sourceHash: input.sourceHash,
        promptRunId,
        generationRunId,
        review,
      },
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
    })
  }

  return input.store.getLearningSummary()
}

/**
 * Persist an intermediate generation attempt (including a failure) with its own usage.
 * Call this as attempts happen; final generation evidence can still use recordPipelineLearning.
 */
export function recordGenerationAttempt(
  store: LearningStore,
  input: RecordGenerationAttemptInput,
): ReturnType<LearningStore['recordGenerationAttempt']> {
  return store.recordGenerationAttempt(input)
}

export function getStylePlanningContext(store: LearningStore, categoryId?: string): StylePlanningContext {
  return store.getStylePlanningContext(categoryId)
}

export function recordDirectionChoice(
  store: LearningStore,
  input: {
    id?: string | undefined
    productId: string
    candidateId: string
    directionId?: string | undefined
    selected: boolean
    feedback?: string | undefined
    categoryId?: string | undefined
  },
): DirectionChoice {
  const now = new Date().toISOString()
  const id = input.id ?? deterministicId('direction_choice', {
    productId: input.productId,
    candidateId: input.candidateId,
    selected: input.selected,
    feedback: input.feedback ?? '',
    categoryId: input.categoryId ?? '',
  })
  const choice = store.recordDirectionChoice({
    id,
    productId: input.productId,
    candidateId: input.candidateId,
    ...(input.directionId !== undefined ? { directionId: input.directionId } : {}),
    selected: input.selected,
    ...(input.feedback !== undefined ? { feedback: input.feedback } : {}),
    createdAt: now,
    updatedAt: now,
  }, {
    preferenceScope: input.categoryId === undefined ? 'global' : 'category:' + input.categoryId,
  })
  return choice
}

export function recordStyleFeedback(
  store: LearningStore,
  input: {
    id?: string | undefined
    assetId: string
    productId?: string | undefined
    styleId: string
    outcome: StyleFeedback['outcome']
    score?: number | undefined
    note?: string | undefined
    categoryId?: string | undefined
  },
): StyleFeedback {
  const now = new Date().toISOString()
  return store.recordStyleFeedback({
    ...(input.id !== undefined ? { id: input.id } : {}),
    assetId: input.assetId,
    ...(input.productId !== undefined ? { productId: input.productId } : {}),
    styleId: input.styleId,
    outcome: input.outcome,
    ...(input.score !== undefined ? { score: input.score } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
    scope: input.categoryId === undefined ? 'global' : 'category:' + input.categoryId,
    createdAt: now,
    updatedAt: now,
  })
}
