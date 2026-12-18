import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CategoryProfile, ProductFacts } from '../core/types.ts'
import type { AgentUserInput } from './taskInputs.ts'
import {
  blockingQuestionsFromUnderstanding,
  normalizeProductUnderstanding,
  productFactsFromUnderstanding,
  productUnderstandingHash,
  type ProductUnderstanding,
  type UserRequirements,
} from './understanding.ts'
import { categoryProfileSchema } from '../core/schemas.ts'
import type { LearningStore } from '../learning/store.ts'
import {
  assertTrustedAgentTaskState,
  transitionAgentTask,
  verifySourceImages,
  type AgentSourceImage,
  type AgentTaskState,
  type ProductGroup,
  type TransitionAgentTaskOptions,
  type VerifiedAgentSourceImages,
} from './interaction.ts'
import { normalizeAgentProductAnalyses } from './productAnalysisValidation.ts'
import { canonicalJson } from './stateSigning.ts'

export interface AgentProductAnalysisContext {
  readonly taskId: string
  readonly groups: readonly ProductGroup[]
  readonly sourceImages: VerifiedAgentSourceImages
  readonly categoryProfile: CategoryProfile
  readonly requirements?: UserRequirements
  readonly userInput?: AgentUserInput
  readonly answers?: Readonly<Record<string, string>>
  readonly previousUnderstandingHash?: string
  readonly previousUnderstanding?: ProductUnderstanding
  readonly learningContext?: ReturnType<LearningStore['getAgentLearningContext']>
}

export type AgentProductAnalyzer = (
  context: AgentProductAnalysisContext,
) => Promise<ProductFacts[]> | ProductFacts[]

export interface AnalyzeAgentProductGroupsOptions extends TransitionAgentTaskOptions {
  readonly learningContext?: ReturnType<LearningStore['getAgentLearningContext']>
  readonly understand?: (context: AgentProductAnalysisContext, options: { signal?: AbortSignal; agent?: unknown }) => Promise<unknown> | unknown
  readonly signal?: AbortSignal
  readonly agent?: unknown
  readonly reanalysisAuthorized?: boolean
}

export type AgentProductAnalysisErrorCode =
  | 'invalid-state'
  | 'invalid-phase'
  | 'analyzer-failed'
  | 'invalid-analyzer-output'
  | 'source-changed'

export class AgentProductAnalysisError extends Error {
  readonly code: AgentProductAnalysisErrorCode
  override readonly cause?: unknown

  constructor(code: AgentProductAnalysisErrorCode, message: string, cause?: unknown) {
    super(message)
    this.name = 'AgentProductAnalysisError'
    this.code = code
    this.cause = cause
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

/** Run a host-injected semantic analyzer, then bind its output to signed task state. */
export async function analyzeAgentProductGroups(
  state: AgentTaskState,
  analyzer: AgentProductAnalyzer,
  categoryProfile: CategoryProfile,
  now?: string,
  options: AnalyzeAgentProductGroupsOptions = {},
): Promise<AgentTaskState> {
  try {
    assertTrustedAgentTaskState(state)
  } catch (error) {
    throw new AgentProductAnalysisError('invalid-state', error instanceof Error ? error.message : String(error), error)
  }
  if (state.phase !== 'analysis') {
    throw new AgentProductAnalysisError('invalid-phase', 'Product analysis can only run during the analysis phase')
  }
  if (state.blockingQuestions.length > 0) {
    throw new AgentProductAnalysisError('invalid-phase', 'Answer blocking questions before reanalysis')
  }
  if (state.understanding && state.understanding.answersRevision !== Object.keys(state.answers).length
    && (!options.reanalysisAuthorized || state.reanalysisRequestedForRevision !== state.revision)) {
    throw new AgentProductAnalysisError('invalid-phase', 'Reanalysis requires an explicit host authorization step')
  }
  let boundProfile: CategoryProfile
  try {
    boundProfile = deepFreeze(categoryProfileSchema.parse(structuredClone(categoryProfile)))
  } catch (error) {
    throw new AgentProductAnalysisError('invalid-analyzer-output', 'Invalid category profile', error)
  }
  let snapshotDirectory: string | undefined
  try {
    let verifiedBefore: VerifiedAgentSourceImages
    try {
      verifiedBefore = await verifySourceImages(state.sourceImages as AgentSourceImage[])
    } catch (error) {
      throw new AgentProductAnalysisError('source-changed', 'Source images changed before product analysis', error)
    }
    if (canonicalJson(verifiedBefore) !== canonicalJson(state.sourceImages)) {
      throw new AgentProductAnalysisError('source-changed', 'Source images changed before product analysis')
    }
    snapshotDirectory = await mkdtemp(join(tmpdir(), 'dsh-agent-analysis-snapshot-'))
    const snapshotReferences: AgentSourceImage[] = []
    for (const [index, source] of state.sourceImages.entries()) {
      const snapshotPath = join(snapshotDirectory, 'source-' + index + '.png')
      const bytes = await readFile(source.path)
      await writeFile(snapshotPath, bytes, { flag: 'wx' })
      snapshotReferences.push({ ...source, path: snapshotPath })
    }
    let snapshotSources: VerifiedAgentSourceImages
    try {
      snapshotSources = await verifySourceImages(snapshotReferences)
    } catch (error) {
      throw new AgentProductAnalysisError('source-changed', 'Source images changed while creating analysis snapshots', error)
    }
    const context: AgentProductAnalysisContext = deepFreeze({
      taskId: state.taskId,
      groups: state.groups,
      sourceImages: snapshotSources,
      categoryProfile: boundProfile,
      ...(state.requirements ? { requirements: state.requirements } : {}),
      ...(state.userInput ? { userInput: state.userInput } : {}),
      ...(Object.keys(state.answers).length > 0 ? { answers: state.answers } : {}),
      ...(state.understanding ? {
        previousUnderstanding: state.understanding,
        previousUnderstandingHash: productUnderstandingHash(state.understanding),
      } : {}),
      ...(options.learningContext ? { learningContext: options.learningContext } : {}),
    })
    let raw: ProductFacts[] = []
    if (!options.understand) {
      try {
        raw = await analyzer(context)
      } catch (error) {
        throw new AgentProductAnalysisError('analyzer-failed', 'Product analyzer failed', error)
      }
    }
    let verifiedSnapshots: VerifiedAgentSourceImages
    try {
      verifiedSnapshots = await verifySourceImages([...snapshotSources])
    } catch (error) {
      throw new AgentProductAnalysisError('source-changed', 'Analysis snapshots changed during product analysis', error)
    }
    if (canonicalJson(verifiedSnapshots) !== canonicalJson(snapshotSources)) {
      throw new AgentProductAnalysisError('source-changed', 'Analysis snapshots changed during product analysis')
    }
    let verifiedSources: VerifiedAgentSourceImages
    try {
      verifiedSources = await verifySourceImages(state.sourceImages as AgentSourceImage[])
    } catch (error) {
      throw new AgentProductAnalysisError('source-changed', 'Source images changed during product analysis', error)
    }
    if (canonicalJson(verifiedSources) !== canonicalJson(state.sourceImages)) {
      throw new AgentProductAnalysisError('source-changed', 'Source images changed during product analysis')
    }
    let normalized: ReturnType<typeof normalizeAgentProductAnalyses>
    let understanding: ProductUnderstanding | undefined
    let analyses: readonly ProductFacts[] = raw
    const verifyAnalysisInputs = async (): Promise<VerifiedAgentSourceImages> => {
      let snapshots: VerifiedAgentSourceImages
      try {
        snapshots = await verifySourceImages([...snapshotSources])
      } catch (error) {
        throw new AgentProductAnalysisError('source-changed', 'Analysis snapshots changed during product analysis', error)
      }
      if (canonicalJson(snapshots) !== canonicalJson(snapshotSources)) {
        throw new AgentProductAnalysisError('source-changed', 'Analysis snapshots changed during product analysis')
      }
      let originals: VerifiedAgentSourceImages
      try {
        originals = await verifySourceImages(state.sourceImages as AgentSourceImage[])
      } catch (error) {
        throw new AgentProductAnalysisError('source-changed', 'Source images changed during product analysis', error)
      }
      if (canonicalJson(originals) !== canonicalJson(state.sourceImages)) {
        throw new AgentProductAnalysisError('source-changed', 'Source images changed during product analysis')
      }
      return originals
    }
    if (options.understand) {
      if (options.signal?.aborted) throw new AgentProductAnalysisError('invalid-analyzer-output', 'Product understanding was cancelled')
      let understood: unknown
      try {
        understood = await options.understand(context, {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.agent !== undefined ? { agent: options.agent } : {}),
        })
      } catch (error) {
        if (options.signal?.aborted) throw new AgentProductAnalysisError('analyzer-failed', 'Product understanding was cancelled', error)
        const adapterCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? ' (' + error.code + ')' : ''
        throw new AgentProductAnalysisError('analyzer-failed', 'Product understanding adapter failed' + adapterCode, error)
      }
      if (options.signal?.aborted) throw new AgentProductAnalysisError('analyzer-failed', 'Product understanding was cancelled')
      verifiedSources = await verifyAnalysisInputs()
      try {
        understanding = normalizeProductUnderstanding(understood, context, state.answers)
        analyses = productFactsFromUnderstanding(understanding, {
          groups: state.groups,
          sourceImages: verifiedSources,
          ...(state.userInput ? { userInput: state.userInput } : {}),
        }, [], state.answers)
      } catch (error) {
        throw new AgentProductAnalysisError('invalid-analyzer-output', error instanceof Error ? error.message : String(error), error)
      }
    }
    try {
      const originalById = new Map(state.sourceImages.map((source) => [source.id, source]))
      const rebound = analyses.map((analysis) => ({
        ...analysis,
        sourceImages: analysis.sourceImages.map((source) => originalById.get(source.id) ?? source),
        skuMetadata: analysis.skuMetadata.map((sku) => ({
          ...sku,
          imagePath: state.sourceImages.find((source) => source.path === sku.imagePath)?.path ?? sku.imagePath,
        })),
      }))
      normalized = normalizeAgentProductAnalyses(state.groups, verifiedSources, boundProfile, rebound)
    } catch (error) {
      throw new AgentProductAnalysisError('invalid-analyzer-output', error instanceof Error ? error.message : String(error), error)
    }
    if (options.signal?.aborted) throw new AgentProductAnalysisError('analyzer-failed', 'Product understanding was cancelled')
    return transitionAgentTask(state, {
      type: 'analysis-completed',
      categoryProfile: normalized.categoryProfile,
      productAnalyses: normalized.productAnalyses,
      ...(understanding ? { understanding, requirements: understanding.requirements } : {}),
    }, now, options)
  } finally {
    if (snapshotDirectory) await rm(snapshotDirectory, { recursive: true, force: true })
  }
}
