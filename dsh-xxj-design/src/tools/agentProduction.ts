import { mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import {
  assertPublishReadyForPackaging,
  getNextAgentTaskAction,
  runAgentProduction,
  transitionAgentTask,
  verifyAgentAssetReferences,
  type AgentAssetProducer,
  type AgentAssetReference,
  type AgentProductionAttempt,
  type AgentTaskPhase,
  type AgentTaskState,
} from '../agent/interaction.ts'
import {
  assertUniqueDetailPageFileNames,
  composeAgentDetailPage,
  defaultDetailPagePath,
  reviewAgentDetailPages,
  type AgentDetailPageEvidence,
  type AgentDetailPageReviewReport,
} from '../agent/detailPageComposer.ts'
import { resolvePlatformProfile } from '../strategy/platformProfile.ts'
import { createAgentDirectoryCleanupToken, safelyRemoveAgentDirectory, type AgentDirectoryCleanupToken } from '../agent/packageDirectory.ts'
import type { AgentPolishRecord } from '../agent/polish.ts'
import { cleanupAgentCompletePackage, createAgentCompletePackage } from '../agent/packageDelivery.ts'
import type { AgentPackageArtifacts } from '../agent/packageArchive.ts'
import { bindAgentDeliveryAssets, summarizeAgentDelivery, type AgentDeliveryContract, type AgentDeliverySummary } from '../agent/delivery.ts'
import {
  applyAgentLearningProjection,
  deriveAgentPackageLearningEvent,
} from '../agent/learningProjection.ts'
import { openEphemeralLearningStore, type LearningStore } from '../learning/store.ts'
import {
  FileAgentTaskStateStore,
  type AgentTaskStateAnchor,
} from '../agent/taskStateStore.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentReviewDecision {
  readonly status: 'passed' | 'failed' | 'needs-human'
  readonly reason?: string | undefined
  readonly assetReports?: ReadonlyArray<{
    readonly assetId: string
    readonly status: 'passed' | 'failed' | 'needs-human'
    readonly issues: ReadonlyArray<{
      readonly severity: 'info' | 'warning' | 'error'
      readonly code: string
      readonly message: string
      readonly assetId?: string | undefined
    }>
    readonly checkedAt: string
    readonly reviewer: 'local-rules' | 'vision-ai' | 'human'
  }> | undefined
  /** Explicit visual detail-page reports; local-rules reports cannot pass a page. */
  readonly pageReports?: readonly AgentDetailPageReviewReport[] | undefined
  readonly checkedAt?: string | undefined
  readonly reviewer?: 'local-rules' | 'vision-ai' | 'human' | undefined
}

export interface AgentAssetPublication {
  readonly assets: readonly AgentAssetReference[]
  readonly rollback: (context?: { readonly state: AgentTaskState }) => Promise<void> | void
  readonly commit?: (() => Promise<void> | void) | undefined
  readonly warnings?: readonly string[]
}

export interface AgentProductionToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly producer: AgentAssetProducer
  readonly publishAssets?: ((assets: readonly AgentAssetReference[], context: { readonly taskId: string; readonly productionAttempt: number; readonly state: AgentTaskState }) => Promise<AgentAssetPublication> | AgentAssetPublication) | undefined
  readonly discardAssets?: ((assets: readonly AgentAssetReference[], taskId?: string, productionAttempt?: number) => Promise<void> | void) | undefined
  readonly reviewer: (state: AgentTaskState) => Promise<AgentReviewDecision> | AgentReviewDecision
  readonly packageDirectory: string
  readonly learningStore?: LearningStore | undefined
  readonly requireDelivery?: boolean
  /** Root directory for frozen detail page files; defaults to the production output root derived from asset paths. */
  readonly detailPageDirectory?: string | undefined
  readonly cleanupPackage?: ((path: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>) | undefined
  readonly cleanupFile?: ((path: string) => Promise<void>) | undefined
  readonly now?: (() => string) | undefined
}

export interface AgentTaskMutationToolInput {
  readonly taskId: string
  readonly expectedRevision: number
}

export interface AgentProductionToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly productionAttempt: number
  readonly attempts: readonly AgentProductionAttempt[]
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly assetIds?: readonly string[]
  readonly reviewStatus?: AgentTaskState['review']['status']
  readonly packagePath?: string
  readonly packageHash?: string
  readonly packageFormat?: 'complete-v1'
  readonly packageArtifacts?: AgentPackageArtifacts
  readonly packageContentsHash?: string
  readonly deliverySummary?: AgentDeliverySummary
  readonly delivery?: AgentDeliveryContract
  readonly polish?: AgentPolishRecord
  readonly detailPages?: readonly AgentDetailPageEvidence[]
  readonly warnings?: readonly string[]
}

const mutationInputSchema = z.object({
  taskId: z.string().regex(/^agent_task_[a-f0-9]{24}$/),
  expectedRevision: z.number().int().nonnegative(),
}).strict()

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

function stateHash(state: unknown): string {
  return sha256(JSON.stringify(state, null, 2) + '\n')
}

function aggregateReviewStatus(statuses: readonly ('passed' | 'failed' | 'needs-human')[]): 'passed' | 'failed' | 'needs-human' {
  if (statuses.includes('failed')) return 'failed'
  if (statuses.includes('needs-human')) return 'needs-human'
  return 'passed'
}

function detailPageRootFor(options: AgentProductionToolHostOptions, state: AgentTaskState, assets: readonly AgentAssetReference[]): string {
  if (options.detailPageDirectory) return join(options.detailPageDirectory, state.taskId)
  const first = assets[0]
  if (!first) return join(options.stateDirectory, 'detail-pages', state.taskId)
  let current = dirname(resolve(first.path))
  while (true) {
    if (basename(current) === 'production') return join(dirname(current), 'detail-pages', state.taskId)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return join(dirname(resolve(first.path)), 'detail-pages', state.taskId)
}

interface AgentDetailPagePublication {
  readonly pages: readonly AgentDetailPageEvidence[]
  readonly productionAttempt: number
  readonly attemptDirectory: string
  readonly outputPaths: readonly string[]
  cleanup(): Promise<void>
}

async function composeDetailPagesForProduction(
  state: AgentTaskState,
  assets: readonly AgentAssetReference[],
  options: AgentProductionToolHostOptions,
): Promise<AgentDetailPagePublication | undefined> {
  if (!state.delivery?.platform) return undefined
  const platform = state.delivery.platform
  resolvePlatformProfile(platform)
  assertUniqueDetailPageFileNames(state.delivery.products.map((product) => product.productId), 'Detail page composition')
  const taskRoot = detailPageRootFor(options, state, assets)
  const attemptsRoot = join(taskRoot, 'attempts')
  const attemptRoot = join(attemptsRoot, String(state.productionAttempt))
  await mkdir(attemptRoot, { recursive: true })
  const canonicalAttemptRoot = await realpath(attemptRoot)
  const attemptDirectory = await mkdtemp(join(canonicalAttemptRoot, 'pages-'))
  const cleanupToken = await createAgentDirectoryCleanupToken(attemptDirectory, canonicalAttemptRoot, 'Detail page attempt directory')
  let cleaned = false
  const cleanup = async (): Promise<void> => {
    if (cleaned) return
    await safelyRemoveAgentDirectory(attemptDirectory, cleanupToken, {
      allowMissing: true,
      label: 'Detail page attempt directory',
    })
    cleaned = true
  }
  try {
    const sourceStateHash = stateHash(state)
    const boundDelivery = bindAgentDeliveryAssets(state.delivery, assets, 'not-started') ?? state.delivery
    const compositionState = { ...state, delivery: boundDelivery } as AgentTaskState
    const pages: AgentDetailPageEvidence[] = []
    for (const product of boundDelivery.products) {
      const outputPath = defaultDetailPagePath(attemptDirectory, product.productId)
      const evidence = await composeAgentDetailPage(compositionState, product.productId, {
        platform,
        outputPath,
        assets,
        sourceRevision: state.revision,
        sourceStateHash,
        ...(options.now ? { now: options.now } : {}),
      })
      pages.push(evidence)
    }
    return {
      pages,
      productionAttempt: state.productionAttempt,
      attemptDirectory,
      outputPaths: pages.map((page) => page.outputPath),
      cleanup,
    }
  } catch (error) {
    try {
      await cleanup()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Detail page publication failed and its owned output could not be cleaned')
    }
    throw error
  }
}

function summarize(state: AgentTaskState): AgentProductionToolResult {
  return deepFreeze({
    taskId: state.taskId,
    revision: state.revision,
    phase: state.phase,
    productionAttempt: state.productionAttempt,
    attempts: state.attempts,
    nextAction: getNextAgentTaskAction(state),
    assetIds: state.assets.map((asset) => asset.assetId),
    reviewStatus: state.review.status,
    ...(state.packagePath ? { packagePath: state.packagePath } : {}),
    ...(state.packageManifest ? { packageHash: state.packageManifest.packageHash } : {}),
    ...(state.packageManifest?.packageFormat ? { packageFormat: state.packageManifest.packageFormat } : {}),
    ...(state.packageManifest?.artifacts ? { packageArtifacts: state.packageManifest.artifacts } : {}),
    ...(state.packageManifest?.contentsHash ? { packageContentsHash: state.packageManifest.contentsHash } : {}),
    ...(state.packageManifest?.warnings?.length ? { warnings: state.packageManifest.warnings } : {}),
    ...(summarizeAgentDelivery(state.delivery) ? { deliverySummary: summarizeAgentDelivery(state.delivery)! } : {}),
    ...(state.polish ? { polish: state.polish } : {}),
    ...(state.detailPages ? { detailPages: state.detailPages } : {}),
  })
}

/** Create host-bound production, review and delivery-folder tools; model JSON never supplies asset paths or review verdicts. */
export function createAgentProductionTools(options: AgentProductionToolHostOptions) {
  const learningStore = options.learningStore ?? openEphemeralLearningStore({
    databasePath: join(options.stateDirectory, 'agent-learning.sqlite'),
  })
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
    learningStore,
  })

  const loadExpected = async (input: AgentTaskMutationToolInput): Promise<AgentTaskState> => {
    const parsed = mutationInputSchema.parse(input)
    const state = await store.load(parsed.taskId)
    if (state.revision !== parsed.expectedRevision) {
      throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
    }
    return state
  }

  const startAgentProduction: ToolDefinition<AgentTaskMutationToolInput, Promise<AgentProductionToolResult>> = {
    name: 'start_agent_production',
    description: 'Start production only after every product has a selected verified direction',
    sideEffects: 'local-write',
    execute: async (input) => {
      const state = await loadExpected(input)
      if (options.requireDelivery !== false && !state.delivery) throw new Error('A signed delivery plan is required before production')
      const started = transitionAgentTask(state, { type: state.phase === 'failed' ? 'production-restarted' : 'production-started' }, options.now?.(), { storageKey: options.storageKey })
      await store.save(started)
      return summarize(started)
    },
  }

  const completeAgentProduction: ToolDefinition<AgentTaskMutationToolInput, Promise<AgentProductionToolResult>> = {
    name: 'complete_agent_production',
    description: 'Generate and atomically commit assets using host execution settings; cloud production requires upload permission and a persisted task-wide CNY reservation',
    sideEffects: 'injected-side-effect',
    execute: async (input, context) => {
      context?.signal?.throwIfAborted()
      const state = await loadExpected(input)
      if (options.requireDelivery !== false && !state.delivery) throw new Error('A signed delivery plan is required before production')
      const baseHash = stateHash(state)
      let stagedRun: Awaited<ReturnType<typeof runAgentProduction>> | undefined
      let publication: AgentAssetPublication | undefined
      let detailPagePublication: AgentDetailPagePublication | undefined
      let saveAttempted = false
      try {
        stagedRun = await runAgentProduction(state, options.producer, undefined, options.discardAssets)
        return await store.withTaskLease(state.taskId, async (latest, saveLeased) => {
          if (latest.revision !== state.revision || stateHash(latest) !== baseHash) throw new Error('Agent task changed while production assets were generated; production was not committed')
          context?.signal?.throwIfAborted()
          if (options.publishAssets) publication = await options.publishAssets(stagedRun!.assets, { taskId: latest.taskId, productionAttempt: latest.productionAttempt, state: latest })
          const run = publication ? await runAgentProduction(latest, async () => ({
            assets: [...publication!.assets],
            ...(stagedRun!.execution ? { execution: stagedRun!.execution } : {}),
            ...(stagedRun!.polish ? { polish: stagedRun!.polish } : {}),
          })) : stagedRun!
          context?.signal?.throwIfAborted()
          detailPagePublication = await composeDetailPagesForProduction(latest, run.assets, options)
          context?.signal?.throwIfAborted()
          const detailPages = detailPagePublication?.pages ?? []
          const completed = transitionAgentTask(latest, {
            type: 'production-completed',
            productionRun: run,
            ...(detailPages.length > 0 ? { detailPages: [...detailPages] } : {}),
          }, options.now?.(), { storageKey: options.storageKey })
          saveAttempted = true
          await saveLeased(completed)
          applyAgentLearningProjection(learningStore, completed, options.now?.() ?? new Date().toISOString(), options.storageKey)
          const warnings = [...(publication?.warnings ?? [])]
          if (publication?.commit) {
            try { await publication.commit() } catch (error) { warnings.push('Production assets were committed, but publication finalization failed: ' + (error instanceof Error ? error.message : String(error))) }
          }
          return deepFreeze({ ...summarize(completed), ...(warnings.length > 0 ? { warnings } : {}) })
        })
      } catch (error) {
        const recoveryErrors: unknown[] = []
        if (publication || detailPagePublication) {
          try {
            await store.withTaskLease(state.taskId, async (cold) => {
              const cleanupErrors: unknown[] = []
              if (publication) {
                try {
                  const committed = saveAttempted && cold.productionAttempt === state.productionAttempt
                    && publication!.assets.every((asset) => cold.assets.some((saved) => saved.assetId === asset.assetId && saved.hash === asset.hash && saved.path === asset.path))
                  if (committed) {
                    if (publication!.commit) await publication!.commit()
                  } else {
                    await publication!.rollback({ state: cold })
                  }
                } catch (publicationError) {
                  cleanupErrors.push(publicationError)
                }
              }
              if (detailPagePublication) {
                try {
                  const durable = Boolean(cold.detailPages?.some((saved) => detailPagePublication!.pages.some((page) =>
                    saved.taskId === page.taskId
                    && saved.productionAttempt === detailPagePublication!.productionAttempt
                    && saved.productId === page.productId
                    && saved.outputPath === page.outputPath
                    && saved.outputHash === page.outputHash)))
                  if (!durable) await detailPagePublication.cleanup()
                } catch (detailCleanupError) {
                  cleanupErrors.push(detailCleanupError)
                }
              }
              if (cleanupErrors.length === 1) throw cleanupErrors[0]
              if (cleanupErrors.length > 1) throw new AggregateError(cleanupErrors, 'Production publication recovery failed for assets and detail pages')
            })
            if (!publication && stagedRun && options.discardAssets) {
              try { await options.discardAssets(stagedRun.assets, state.taskId, state.productionAttempt) } catch (discardError) { recoveryErrors.push(discardError) }
            }
          } catch (recoveryError) {
            recoveryErrors.push(recoveryError)
          }
        } else if (stagedRun && options.discardAssets) {
          try { await options.discardAssets(stagedRun.assets, state.taskId, state.productionAttempt) } catch (discardError) { recoveryErrors.push(discardError) }
        }
        if (recoveryErrors.length > 0) {
          throw new AggregateError([error, ...recoveryErrors], 'Production publication recovery is incomplete; publication receipt was preserved')
        }
        throw error
      }
    },
  }

  const reviewAgentAssets: ToolDefinition<AgentTaskMutationToolInput, Promise<AgentProductionToolResult>> = {
    name: 'review_agent_assets',
    description: 'Revalidate produced assets and persist the host reviewer verdict',
    sideEffects: 'local-write',
    execute: async (input) => {
      const state = await loadExpected(input)
      await verifyAgentAssetReferences(state.assets)
      const decision = await options.reviewer(state)
      let status = decision.status
      let reason = decision.reason
      let pageReports: AgentDetailPageReviewReport[] | undefined
      if (state.delivery?.platform) {
        const now = options.now?.() ?? new Date().toISOString()
        pageReports = await reviewAgentDetailPages(state, {
          now,
          reviewer: 'local-rules',
          ...(decision.pageReports ? { reports: decision.pageReports } : {}),
        })
        if (decision.assetReports !== undefined) {
          const assetStatus = aggregateReviewStatus(decision.assetReports.map((report) => report.status))
          if (assetStatus !== decision.status) {
            throw new Error('Aggregate review status must match all asset reports')
          }
        }
        const aggregateStatus = aggregateReviewStatus([decision.status, ...pageReports.map((report) => report.status)])
        if (aggregateStatus !== status) {
          const pageIssues = pageReports.flatMap((report) => report.issues.map((issue) => report.productId + ': ' + issue.code + ' ' + issue.message))
          reason = [decision.reason, ...pageIssues].filter((value): value is string => Boolean(value && value.trim().length > 0)).join('; ')
          status = aggregateStatus
        }
      }
      const reviewed = transitionAgentTask(state, {
        type: 'review-completed',
        status,
        ...(reason !== undefined ? { reason } : {}),
        ...(decision.assetReports !== undefined ? { assetReports: decision.assetReports.map((report) => ({ ...report, issues: report.issues.map((issue) => ({ ...issue })) })) } : {}),
        ...(pageReports !== undefined ? { pageReports } : {}),
        ...(decision.checkedAt !== undefined ? { checkedAt: decision.checkedAt } : {}),
        ...(decision.reviewer !== undefined ? { reviewer: decision.reviewer } : {}),
      }, options.now?.(), { storageKey: options.storageKey })
      await store.save(reviewed)
      applyAgentLearningProjection(learningStore, reviewed, options.now?.() ?? new Date().toISOString(), options.storageKey)
      return summarize(reviewed)
    },
  }

  const packageAgentAssets: ToolDefinition<AgentTaskMutationToolInput, Promise<AgentProductionToolResult>> = {
    name: 'package_agent_assets',
    description: 'Create a complete verified delivery directory, contact sheet and evidence bundle after review and publish readiness pass, then atomically complete the task',
    sideEffects: 'local-write',
    execute: async (input) => {
      const state = await loadExpected(input)
      if (state.phase === 'completed') {
        return deepFreeze({ ...summarize(state), ...(state.delivery ? { delivery: state.delivery } : {}) })
      }
      assertPublishReadyForPackaging(state)
      const baseHash = stateHash(state)
      const packagePath = join(options.packageDirectory, state.taskId)
      let directoryPublishedByThisCall = false
      let packagePublication: AgentDirectoryCleanupToken | undefined
      let saveAttempted = false
      let packageLearningEventId: string | undefined
      let manifest: Awaited<ReturnType<typeof createAgentCompletePackage>>['manifest'] | undefined
      try {
        const packaged = await createAgentCompletePackage(state, packagePath, options.now?.(), {
          removeDirectory: options.cleanupPackage,
          onDirectoryPublished: (publication) => {
            directoryPublishedByThisCall = true
            packagePublication = publication
          },
        })
        const completedManifest = packaged.manifest
        manifest = completedManifest
        return await store.withTaskLease(state.taskId, async (latest, saveLeased) => {
          if (latest.phase === 'completed') {
            if (latest.packageManifest?.packageHash !== completedManifest.packageHash
              || latest.packageManifest.contentsHash !== completedManifest.contentsHash) {
              throw new Error('Agent task completed with a different delivery package')
            }
            return deepFreeze({ ...summarize(latest), ...(latest.delivery ? { delivery: latest.delivery } : {}) })
          }
          if (latest.revision !== state.revision || stateHash(latest) !== baseHash) throw new Error('Agent task changed while the complete delivery package was created; package was not committed')
          const packageEvent = deriveAgentPackageLearningEvent(latest, completedManifest.packageHash)
          const learningReceipt = applyAgentLearningProjection(
            learningStore,
            latest,
            options.now?.() ?? new Date().toISOString(),
            options.storageKey,
            [packageEvent],
          )
          packageLearningEventId = packageEvent.id
          const completed = transitionAgentTask(latest, { type: 'package-created', manifest: completedManifest, learningReceipt }, options.now?.(), { storageKey: options.storageKey })
          saveAttempted = true
          await saveLeased(completed)
          return deepFreeze({ ...summarize(completed), ...(completed.delivery ? { delivery: completed.delivery } : {}) })
        })
      } catch (error) {
        const errors: unknown[] = [error]
        const needsRecoveryLease = saveAttempted || (!saveAttempted && directoryPublishedByThisCall)
        if (needsRecoveryLease) {
          try {
            await store.withTaskLease(state.taskId, async (cold) => {
              // A completed task owns its package evidence. Only a cold,
              // non-completed state may discard or remove this attempt, and
              // both decisions must stay inside the same task lease.
              if (cold.phase === 'completed') return
              if (saveAttempted && packageLearningEventId !== undefined && learningStore.getAgentLearningEvent(packageLearningEventId) !== undefined) {
                try {
                  learningStore.discardAgentPackageLearningEvent(packageLearningEventId)
                } catch (discardError) {
                  errors.push(discardError)
                }
              }
              if (!saveAttempted && directoryPublishedByThisCall) {
                await cleanupAgentCompletePackage(packagePath, packagePublication, {
                  removeDirectory: options.cleanupPackage,
                })
              }
            })
          } catch (recoveryError) {
            // Unknown commit outcome: preserve the applied event, receipt and
            // package evidence rather than deleting outside a confirmed lease.
            if (!saveAttempted && directoryPublishedByThisCall) errors.push(recoveryError)
          }
        }
        for (const warning of manifest?.warnings ?? []) errors.push(new Error('Agent package warning: ' + warning))
        if (errors.length > 1) {
          throw new AggregateError(errors, errors.length > 2
            ? 'Agent package warnings or cleanup failures occurred while task state commit failed'
            : 'Agent package cleanup failed after packaging was not committed')
        }
        throw error
      }
    },
  }

  return Object.freeze({ startAgentProduction, completeAgentProduction, reviewAgentAssets, packageAgentAssets })
}
