import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { lstat, mkdtemp, mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import type { ImageProcessingRoute, ImageProvider } from '../core/types.ts'
import {
  produceVerifiedAgentDirectionSampleSet,
  type AgentDirectionSampleReviewer,
  type AgentDirectionExecutionSettings,
} from '../agent/directionSamples.ts'
import {
  AGENT_DIRECTION_SAMPLE_ROUND_LIMIT,
  getAgentDirectionSampleRoundHistory,
  getNextAgentTaskAction,
  transitionAgentTask,
  verifyDirectionSampleReviews,
  type AgentTaskPhase,
  type AgentTaskState,
} from '../agent/interaction.ts'
import {
  FileAgentTaskStateStore,
  type AgentTaskStateAnchor,
} from '../agent/taskStateStore.ts'
import { AGENT_DIRECTION_SAMPLE_SCORER_NAME, scoreAgentDirectionSample } from '../agent/directionSampleScorer.ts'
import {
  createAgentDirectoryCleanupToken,
  safelyRemoveAgentDirectory,
  type AgentDirectoryCleanupToken,
} from '../agent/packageDirectory.ts'
import { applyAgentLearningProjection } from '../agent/learningProjection.ts'
import { planDirectionCandidates } from '../agent/directionPlanning.ts'
import { openEphemeralLearningStore, type LearningStore } from '../learning/store.ts'
import type { ToolDefinition } from './index.ts'

export interface AgentDirectionSampleToolHostOptions {
  readonly stateDirectory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly provider: ImageProvider
  readonly workflowPath: string | (() => Promise<string> | string)
  readonly processingRoute?: ImageProcessingRoute | undefined
  readonly workflowId?: string | undefined
  readonly execution?: AgentDirectionExecutionSettings | (() => Promise<AgentDirectionExecutionSettings> | AgentDirectionExecutionSettings)
  readonly outputDirectory: string
  readonly providerOutputRoot: string
  readonly requireDelivery?: boolean
  readonly reviewer?: AgentDirectionSampleReviewer
  readonly learningStore?: LearningStore | undefined
  readonly healthcheckTimeoutMs?: number | undefined
  readonly now?: (() => string) | undefined
  readonly cleanupStagingDirectory?: ((directory: string) => Promise<void>) | undefined
}

export interface SampleAgentDirectionsToolInput {
  readonly taskId: string
  readonly expectedRevision: number
  readonly productId: string
  /** Explicit source for multi-image product groups; single-source groups default to their sole image. */
  readonly sourceImageId?: string | undefined
  /** AI direction plan injected by the host session-model adapter; validated by the planner. */
  readonly directionPlan?: unknown
}

export interface SampleAgentDirectionsToolResult {
  readonly taskId: string
  readonly revision: number
  readonly phase: AgentTaskPhase
  readonly nextAction: ReturnType<typeof getNextAgentTaskAction>
  readonly productId: string
  readonly sampleSetId: string
  readonly reviews: readonly {
    readonly candidateId: string
    readonly scores: Readonly<Record<string, number>>
    readonly issues: readonly string[]
  }[]
  readonly selectedDirection: unknown
  readonly learningContext: ReturnType<LearningStore['getAgentLearningContext']>
  readonly directionSource?: 'ai' | 'fallback'
  readonly directionFallbackReason?: string
  readonly warnings?: readonly string[]
}

export const sampleAgentDirectionsInputSchema = z.object({
  taskId: z.string().regex(/^agent_task_[a-f0-9]{24}$/),
  expectedRevision: z.number().int().nonnegative(),
  productId: z.string().min(1),
  /** Required for multi-source groups; verified by the sample producer against the group. */
  sourceImageId: z.string().min(1).optional(),
  /** Optional AI direction plan injected by the host session-model adapter; validated by the planner. */
  directionPlan: z.unknown().optional(),
}).strict()

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested)
  }
  return value
}

const directionSamplePublicationTails = new Map<string, Promise<void>>()

function withDirectionSamplePublicationLock<T>(key: string, signal: AbortSignal | undefined, operation: () => Promise<T>): Promise<T> {
  const previous = directionSamplePublicationTails.get(key) ?? Promise.resolve()
  let releaseTurn!: () => void
  const turn = new Promise<void>((resolveTurn) => { releaseTurn = resolveTurn })
  const tail = previous.then(() => turn)
  directionSamplePublicationTails.set(key, tail)
  void tail.then(() => {
    if (directionSamplePublicationTails.get(key) === tail) directionSamplePublicationTails.delete(key)
  })

  return new Promise<T>((resolveOperation, rejectOperation) => {
    let callerSettled = false
    let operationStarted = false
    let turnReleased = false
    const release = () => {
      if (turnReleased) return
      turnReleased = true
      releaseTurn()
    }
    const rejectOnce = (error: unknown) => {
      if (callerSettled) return
      callerSettled = true
      rejectOperation(error)
    }
    const abort = () => {
      if (callerSettled) return
      if (!operationStarted) {
        callerSettled = true
        signal?.removeEventListener('abort', abort)
        release()
        rejectOperation(signal?.reason ?? new Error('Agent direction sample execution aborted'))
      }
      // A started operation keeps its publication lock and drains. The signal
      // still reaches the provider; if it cooperates, the operation rejects. If
      // it ignores cancellation and commits, return that real result instead of
      // reporting a false abort that would invite a conflicting retry.
    }
    if (signal?.aborted) {
      abort()
      return
    }
    signal?.addEventListener('abort', abort, { once: true })
    void previous.then(() => {
      if (callerSettled) {
        release()
        return
      }
      operationStarted = true
      void Promise.resolve().then(operation).then(
        (value) => {
          signal?.removeEventListener('abort', abort)
          release()
          if (!callerSettled) {
            callerSettled = true
            resolveOperation(value)
          }
        },
        (error) => {
          signal?.removeEventListener('abort', abort)
          release()
          rejectOnce(error)
        },
      )
    })
  })
}

function stateHash(state: unknown): string {
  return sha256(JSON.stringify(state, null, 2) + '\n')
}

const directionPublicationReceiptName = '.agent-direction-publication.json'

interface DirectionPublicationReceipt {
  readonly version: 1
  readonly taskId: string
  readonly productId: string
  readonly sampleSetId: string
}

function directionPublicationReceiptPath(directory: string): string {
  return join(directory, directionPublicationReceiptName)
}

function isNotFoundError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'ENOENT')
}

interface AgentDirectoryIdentity {
  readonly canonicalPath: string
  readonly device: number
  readonly inode: number
}

function sameAgentPath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function captureAgentDirectoryIdentity(path: string, label: string): AgentDirectoryIdentity {
  const info = lstatSync(path)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(label + ' must be a real directory and must not pass through a symbolic link or junction')
  }
  const canonicalPath = realpathSync.native(path)
  if (!sameAgentPath(canonicalPath, path)) {
    throw new Error(label + ' must not pass through a symbolic link or junction')
  }
  return { canonicalPath, device: info.dev, inode: info.ino }
}

function captureAgentOutputRootBaseline(outputRoot: string): ReadonlyMap<string, AgentDirectoryIdentity> {
  const identities = new Map<string, AgentDirectoryIdentity>()
  let current = resolve(outputRoot)
  while (true) {
    try {
      identities.set(current, captureAgentDirectoryIdentity(current, 'Agent direction sample output directory'))
    } catch (error) {
      if (!isNotFoundError(error)) throw error
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return identities
}

async function assertAgentOutputRootBaseline(
  outputRoot: string,
  baseline: ReadonlyMap<string, AgentDirectoryIdentity>,
): Promise<void> {
  let current = resolve(outputRoot)
  while (true) {
    const expected = baseline.get(current)
    let info
    try {
      info = await lstat(current)
    } catch (error) {
      if (!isNotFoundError(error)) throw error
      if (expected) throw new Error('Agent direction sample output directory changed after tool initialization')
    }
    if (info !== undefined) {
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error('Agent direction sample output directory must be a real directory and must not pass through a symbolic link or junction')
      }
      const canonicalPath = realpathSync.native(current)
      if (!sameAgentPath(canonicalPath, current)) {
        throw new Error('Agent direction sample output directory must not pass through a symbolic link or junction')
      }
      if (expected && (!sameAgentPath(expected.canonicalPath, canonicalPath)
        || expected.device !== info.dev
        || expected.inode !== info.ino)) {
        throw new Error('Agent direction sample output directory changed after tool initialization')
      }
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

async function writeDirectionPublicationReceipt(
  directory: string,
  token: AgentDirectoryCleanupToken,
  receipt: DirectionPublicationReceipt,
): Promise<void> {
  await revalidateAgentDirectoryToken(directory, token, token.canonicalParent, 'Direction sample staged output directory')
  const receiptPath = directionPublicationReceiptPath(token.canonicalPath)
  const temporaryPath = receiptPath + '.' + randomUUID() + '.tmp'
  let handle: Awaited<ReturnType<typeof open>> | undefined
  let temporaryIdentity: { readonly device: number; readonly inode: number } | undefined
  try {
    handle = await open(temporaryPath, 'wx', 0o600)
    const temporaryInfo = await handle.stat()
    if (!temporaryInfo.isFile() || temporaryInfo.isSymbolicLink()) {
      throw new Error('Direction publication receipt temporary path is not a regular file')
    }
    temporaryIdentity = { device: temporaryInfo.dev, inode: temporaryInfo.ino }
    await handle.writeFile(JSON.stringify(receipt, null, 2) + '\n', 'utf8')
    await handle.close()
    handle = undefined
    await revalidateAgentDirectoryToken(directory, token, token.canonicalParent, 'Direction sample staged output directory')
    await rename(temporaryPath, receiptPath)
    temporaryIdentity = undefined
  } catch (error) {
    if (handle) {
      try { await handle.close() } catch { /* Preserve the original write error. */ }
    }
    if (temporaryIdentity) {
      try {
        const current = await lstat(temporaryPath)
        if (!current.isFile() || current.isSymbolicLink()
          || current.dev !== temporaryIdentity.device
          || current.ino !== temporaryIdentity.inode) {
          throw new Error('Direction publication receipt temporary file changed before cleanup')
        }
        await unlink(temporaryPath)
      } catch (cleanupError) {
        if (!isNotFoundError(cleanupError)) {
          throw new AggregateError([error, cleanupError], 'Direction publication receipt write failed and temporary cleanup failed')
        }
      }
    }
    throw error
  }
}

async function readDirectionPublicationReceipt(
  directory: string,
  taskId: string,
  productId: string,
  allowMissingReceipt = false,
): Promise<DirectionPublicationReceipt | undefined> {
  let directoryStat
  try {
    directoryStat = await lstat(directory)
  } catch (error) {
    if (isNotFoundError(error)) return undefined
    throw error
  }
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error('Direction publication path is not a real directory for product: ' + productId)
  }
  const receiptPath = directionPublicationReceiptPath(directory)
  let receiptStat
  try {
    receiptStat = await lstat(receiptPath)
  } catch (error) {
    if (isNotFoundError(error)) {
      if (allowMissingReceipt) return undefined
      throw new Error('Direction publication exists without a recovery receipt for product: ' + productId)
    }
    throw error
  }
  if (!receiptStat.isFile() || receiptStat.isSymbolicLink()) {
    throw new Error('Direction publication receipt is not a regular file for product: ' + productId)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(receiptPath, 'utf8'))
  } catch (error) {
    // Local paths stay out of errors the session model can read; the task and product identify the case.
    throw new AggregateError([error], 'Invalid direction publication receipt for product: ' + productId)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid direction publication receipt for product: ' + productId)
  const receipt = parsed as Partial<DirectionPublicationReceipt>
  if (receipt.version !== 1 || receipt.taskId !== taskId || receipt.productId !== productId || typeof receipt.sampleSetId !== 'string' || receipt.sampleSetId.length === 0) {
    throw new Error('Direction publication receipt does not match the requested task and product: ' + productId)
  }
  return { version: 1, taskId, productId, sampleSetId: receipt.sampleSetId }
}

async function removeDirectionPublicationReceipt(
  directory: string,
  token: AgentDirectoryCleanupToken,
): Promise<void> {
  await revalidateAgentDirectoryToken(directory, token, token.canonicalParent, 'Direction publication directory')
  const receiptPath = directionPublicationReceiptPath(token.canonicalPath)
  let before
  try {
    before = await lstat(receiptPath)
  } catch (error) {
    if (isNotFoundError(error)) return
    throw error
  }
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error('Direction publication receipt is not a regular file')
  }
  await revalidateAgentDirectoryToken(directory, token, token.canonicalParent, 'Direction publication directory')
  const after = await lstat(receiptPath)
  if (!after.isFile() || after.isSymbolicLink()
    || after.dev !== before.dev
    || after.ino !== before.ino) {
    throw new Error('Direction publication receipt changed while cleanup was being validated')
  }
  await revalidateAgentDirectoryToken(directory, token, token.canonicalParent, 'Direction publication directory')
  await unlink(receiptPath)
}

async function revalidateAgentDirectoryToken(
  path: string,
  token: AgentDirectoryCleanupToken,
  expectedCanonicalParent: string,
  label: string,
): Promise<AgentDirectoryCleanupToken> {
  const current = await createAgentDirectoryCleanupToken(path, expectedCanonicalParent, label)
  if (current.canonicalPath !== token.canonicalPath
    || current.canonicalParent !== token.canonicalParent
    || current.parentDevice !== token.parentDevice
    || current.parentInode !== token.parentInode
    || current.device !== token.device
    || current.inode !== token.inode) {
    throw new Error(label + ' changed during direction sampling')
  }
  return current
}

async function reconcileDirectionPublication(
  directory: string,
  taskId: string,
  productId: string,
  state: AgentTaskState,
  expectedCanonicalParent: string,
  supersededSampleSetIds: ReadonlySet<string> = new Set(),
): Promise<void> {
  const allowMissingReceipt = supersededSampleSetIds.size > 0
  const receipt = await readDirectionPublicationReceipt(directory, taskId, productId, allowMissingReceipt)
  if (!receipt) return
  const existing = state.directionSampleEvidence[productId]
  if (existing) {
    if (existing.sampleSetId === receipt.sampleSetId) {
      const receiptToken = await createAgentDirectoryCleanupToken(directory, expectedCanonicalParent, 'Direction publication directory')
      await removeDirectionPublicationReceipt(directory, receiptToken)
      return
    }
    if (supersededSampleSetIds.has(receipt.sampleSetId)) {
      const cleanupToken = await createAgentDirectoryCleanupToken(directory, expectedCanonicalParent, 'Direction publication directory')
      await safelyRemoveAgentDirectory(directory, cleanupToken, { label: 'Superseded direction publication directory' })
      return
    }
    throw new Error('Direction publication receipt conflicts with committed direction evidence for product: ' + productId)
  }
  const cleanupToken = await createAgentDirectoryCleanupToken(directory, expectedCanonicalParent, 'Direction publication directory')
  await safelyRemoveAgentDirectory(directory, cleanupToken, { label: 'Direction publication directory' })
}

/** Create host-bound direction sampling tools; model JSON never carries paths, hashes or provider provenance. */
export function createAgentDirectionSampleTools(options: AgentDirectionSampleToolHostOptions) {
  const learningStore = options.learningStore ?? openEphemeralLearningStore({
    databasePath: join(options.stateDirectory, 'agent-learning.sqlite'),
  })
  const store = new FileAgentTaskStateStore({
    directory: options.stateDirectory,
    storageKey: options.storageKey,
    anchor: options.anchor,
    learningStore,
  })
  const outputRoot = resolve(options.outputDirectory)
  const outputRootBaseline = captureAgentOutputRootBaseline(outputRoot)

  const cleanupStagingDirectory = options.cleanupStagingDirectory ?? (async (directory: string) => {
    await rm(directory, { recursive: true, force: true })
  })

  const reviewer: AgentDirectionSampleReviewer = options.reviewer ?? (async (input) => {
    const result = await scoreAgentDirectionSample({
      candidate: input.candidate,
      sourceImage: input.sourceImage,
      imagePath: input.imagePath,
      imageHash: input.imageHash,
      width: input.width,
      height: input.height,
    })
    return { scores: result.scores, issues: result.issues, scorer: result.scorer }
  })
  const verifiedReviewer: AgentDirectionSampleReviewer = async (input) => {
    const review = await reviewer(input)
    if (review.scorer?.name !== AGENT_DIRECTION_SAMPLE_SCORER_NAME) {
      throw new Error('Agent direction sample reviewer must provide deterministic scorer metadata')
    }
    return review
  }

  const sampleAgentDirections: ToolDefinition<SampleAgentDirectionsToolInput, Promise<SampleAgentDirectionsToolResult>> = {
    name: 'sample_agent_directions',
    description: 'Generate three verified local ComfyUI direction samples for one product and atomically commit their reviews and provenance',
    sideEffects: 'injected-side-effect',
    execute: async (input, context) => {
      const parsed = sampleAgentDirectionsInputSchema.parse(input)
      const publicationKey = JSON.stringify([resolve(options.outputDirectory), parsed.taskId, parsed.productId])
      return withDirectionSamplePublicationLock(publicationKey, context?.signal, async () => {
        const state = await store.load(parsed.taskId)
        if (state.revision !== parsed.expectedRevision) {
          throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
        }
        const baseHash = stateHash(state)
        const roundHistory = getAgentDirectionSampleRoundHistory(state, parsed.productId)
        if (roundHistory.legacyAmbiguous) {
          throw new Error('Direction sampling round history is ambiguous for this multi-product task; resolve legacy direction sample ownership before resampling')
        }
        const round = roundHistory.rounds + 1
        if (round > AGENT_DIRECTION_SAMPLE_ROUND_LIMIT) {
          throw new Error('Direction sampling already used its ' + AGENT_DIRECTION_SAMPLE_ROUND_LIMIT + ' rounds for this product')
        }
        const retryingBlockedDraw = state.selectedDirections[parsed.productId]?.status === 'blocked'
        const supersededSampleSetIds = new Set(
          roundHistory.rounds > 0 && retryingBlockedDraw
            ? [state.directionSampleEvidence[parsed.productId]?.sampleSetId].filter((sampleSetId): sampleSetId is string => sampleSetId !== undefined)
            : [],
        )
        const learningContext = learningStore.getAgentLearningContext(
          state.categoryProfile?.categoryId,
          state.groups.map((group) => group.productId),
        )
        const analysis = state.productAnalyses.find((item) => item.productId === parsed.productId)
        const profile = state.categoryProfile
        if (!analysis || !profile) throw new Error('Direction sampling requires bound product analysis and category profile')
        const planned = planDirectionCandidates({
          facts: analysis,
          profile,
          ...(parsed.directionPlan === undefined ? {} : { plan: parsed.directionPlan }),
        })
        const at = options.now?.() ?? new Date().toISOString()
        // Each sampling round publishes into its own directory so a retry never has to
        // delete the previous draw's evidence.
        const productDirectoryId = sha256(parsed.productId) + (round > 1 ? '-r' + round : '')
        const finalDirectory = join(outputRoot, parsed.taskId, productDirectoryId)
        await assertAgentOutputRootBaseline(outputRoot, outputRootBaseline)
        await mkdir(outputRoot, { recursive: true })
        await assertAgentOutputRootBaseline(outputRoot, outputRootBaseline)
        const expectedCanonicalOutputParent = realpathSync.native(dirname(outputRoot))
        const outputRootToken = await createAgentDirectoryCleanupToken(
          outputRoot,
          expectedCanonicalOutputParent,
          'Agent direction sample output directory',
        )
        await revalidateAgentDirectoryToken(
          outputRoot,
          outputRootToken,
          expectedCanonicalOutputParent,
          'Agent direction sample output directory',
        )
        const stagingDirectory = await mkdtemp(join(outputRoot, '.' + parsed.taskId + '-' + productDirectoryId + '-staging-'))
        const stagedOutputDirectory = join(stagingDirectory, 'samples')
        let stagingToken: AgentDirectoryCleanupToken | undefined
        let taskDirectoryToken: AgentDirectoryCleanupToken | undefined
        let publishedDirectory: string | undefined
        let publicationToken: AgentDirectoryCleanupToken | undefined
        let producedSampleSetId: string | undefined
        let saveAttempted = false
        let committed: boolean | undefined = false
        let primaryError: unknown
        let failed = false
        let result: SampleAgentDirectionsToolResult | undefined
        const recoveryErrors: unknown[] = []
        const warnings: string[] = []
        if (parsed.directionPlan !== undefined && planned.source === 'fallback') {
          warnings.push('AI direction plan was rejected; deterministic pool used: ' + (planned.fallbackReason ?? 'unknown reason'))
        }
        try {
          stagingToken = await createAgentDirectoryCleanupToken(
            stagingDirectory,
            outputRootToken.canonicalPath,
            'Agent direction sample staging directory',
          )
          const produced = await produceVerifiedAgentDirectionSampleSet(state, parsed.productId, options.provider, {
            outputDirectory: stagedOutputDirectory,
            providerOutputRoot: options.providerOutputRoot,
            workflowPath: options.workflowPath,
            processingRoute: options.processingRoute,
            workflowId: options.workflowId,
            execution: options.execution,
            reviewer: verifiedReviewer,
            learningContext,
            candidates: planned.candidates,
            healthcheckTimeoutMs: options.healthcheckTimeoutMs,
            signal: context?.signal,
            sourceImageId: parsed.sourceImageId,
            now: () => at,
          })
          producedSampleSetId = produced.sampleSetId
          const stagedOutputToken = await createAgentDirectoryCleanupToken(
            stagedOutputDirectory,
            stagingToken.canonicalPath,
            'Direction sample staged output directory',
          )
          await writeDirectionPublicationReceipt(stagedOutputDirectory, stagedOutputToken, {
            version: 1,
            taskId: parsed.taskId,
            productId: parsed.productId,
            sampleSetId: produced.sampleSetId,
          })
          await store.withTaskLease(parsed.taskId, async (latest, saveLeased) => {
            if (latest.revision !== parsed.expectedRevision || stateHash(latest) !== baseHash) {
              throw new Error('Agent task changed while direction samples were generated; samples were not committed')
            }
            const currentOutputRoot = await revalidateAgentDirectoryToken(
              outputRoot,
              outputRootToken,
              expectedCanonicalOutputParent,
              'Agent direction sample output directory',
            )
            const taskDirectory = join(outputRoot, parsed.taskId)
            await mkdir(taskDirectory, { recursive: true })
            taskDirectoryToken = await createAgentDirectoryCleanupToken(
              taskDirectory,
              currentOutputRoot.canonicalPath,
              'Agent direction sample task directory',
            )
            if (retryingBlockedDraw && roundHistory.rounds > 0) {
              const previousDirectoryId = sha256(parsed.productId) + (roundHistory.rounds > 1 ? '-r' + roundHistory.rounds : '')
              await reconcileDirectionPublication(
                join(taskDirectory, previousDirectoryId),
                parsed.taskId,
                parsed.productId,
                latest,
                taskDirectoryToken.canonicalPath,
                supersededSampleSetIds,
              )
            }
            await reconcileDirectionPublication(finalDirectory, parsed.taskId, parsed.productId, latest, taskDirectoryToken.canonicalPath)
            await revalidateAgentDirectoryToken(
              stagingDirectory,
              stagingToken!,
              outputRootToken.canonicalPath,
              'Agent direction sample staging directory',
            )
            const stagedOutputToken = await createAgentDirectoryCleanupToken(
              stagedOutputDirectory,
              stagingToken!.canonicalPath,
              'Agent direction sample staged output directory',
            )
            await revalidateAgentDirectoryToken(
              stagedOutputDirectory,
              stagedOutputToken,
              stagingToken!.canonicalPath,
              'Agent direction sample staged output directory',
            )
            await rename(stagedOutputDirectory, finalDirectory)
            publishedDirectory = finalDirectory
            publicationToken = await createAgentDirectoryCleanupToken(
              finalDirectory,
              taskDirectoryToken.canonicalPath,
              'Direction publication directory',
            )
            const publishedReviews = produced.reviews.map((review) => ({
              ...review,
              imagePath: join(finalDirectory, basename(review.imagePath)),
            }))
            const group = latest.groups.find((item) => item.productId === parsed.productId)!
            const selectedSourceImageId = produced.evidence.sourceImageId ?? group.primaryImageId
            const sourceImage = latest.sourceImages.find((image) => image.id === selectedSourceImageId)
            if (!sourceImage || !group.sourceImageIds.includes(selectedSourceImageId)) {
              throw new Error('Direction sample evidence selected a source outside the verified product group: ' + parsed.productId)
            }
            const verifiedPublishedReviews = await verifyDirectionSampleReviews(publishedReviews, {
              expectedSampleSetId: produced.sampleSetId,
              sourceImage,
              candidates: produced.candidates,
            })
            await revalidateAgentDirectoryToken(
              finalDirectory,
              publicationToken,
              taskDirectoryToken.canonicalPath,
              'Direction publication directory',
            )
            context?.signal?.throwIfAborted()
            const reviewed = transitionAgentTask(latest, {
              type: 'direction-samples-reviewed',
              productId: parsed.productId,
              candidates: produced.candidates,
              reviews: verifiedPublishedReviews,
              evidence: produced.evidence,
            }, at, { storageKey: options.storageKey })
            saveAttempted = true
            await saveLeased(reviewed)
            committed = true
            applyAgentLearningProjection(learningStore, reviewed, at, options.storageKey)
            result = deepFreeze({
              taskId: reviewed.taskId,
              revision: reviewed.revision,
              phase: reviewed.phase,
              nextAction: getNextAgentTaskAction(reviewed, options.requireDelivery),
              productId: parsed.productId,
              sampleSetId: produced.sampleSetId,
              reviews: publishedReviews.map((review) => ({
                candidateId: review.candidateId,
                scores: Object.fromEntries(Object.entries(review.scores).filter(([, value]) => typeof value === 'number')) as Record<string, number>,
                issues: review.issues,
              })),
              selectedDirection: reviewed.selectedDirections[parsed.productId] ?? null,
              learningContext,
              directionSource: planned.source,
              ...(planned.fallbackReason ? { directionFallbackReason: planned.fallbackReason } : {}),
            })
            try {
              if (!publicationToken) throw new Error('Direction publication cleanup token is unavailable')
              await removeDirectionPublicationReceipt(finalDirectory, publicationToken)
            } catch (cleanupError) {
              const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
              warnings.push('Direction samples committed, but publication receipt cleanup failed: ' + detail)
            }
          })
        } catch (error) {
          failed = true
          primaryError = error
          if (publishedDirectory) {
            let recoveredCommit: boolean | undefined
            try {
              await store.withTaskLease(parsed.taskId, (cold) => {
                recoveredCommit = cold.directionSampleEvidence[parsed.productId]?.sampleSetId === producedSampleSetId
                committed = recoveredCommit
                if (committed === false) {
                  const cleanupToken = publicationToken ?? taskDirectoryToken
                  if (!cleanupToken) throw new Error('Direction publication cleanup token is unavailable')
                  return safelyRemoveAgentDirectory(
                    publishedDirectory!,
                    cleanupToken,
                    { label: 'Direction publication directory' },
                  )
                }
              })
            } catch (recoveryError) {
              if (recoveredCommit === false) {
                recoveryErrors.push(recoveryError)
              } else {
                recoveredCommit = undefined
                committed = undefined
                recoveryErrors.push(recoveryError)
              }
            }
            committed = recoveredCommit
            if (committed === true) {
              try {
                if (!publicationToken) throw new Error('Direction publication cleanup token is unavailable')
                await removeDirectionPublicationReceipt(publishedDirectory, publicationToken)
              } catch (cleanupError) { recoveryErrors.push(cleanupError) }
            }
          }
        } finally {
          try {
            await safelyRemoveAgentDirectory(stagingDirectory, stagingToken ?? outputRootToken, {
              removeDirectory: cleanupStagingDirectory,
              allowMissing: true,
              label: 'Agent direction sample staging directory',
            })
          } catch (cleanupError) {
            if (committed && !failed) {
              const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
              warnings.push('Direction samples committed, but staging cleanup failed: ' + detail)
            } else {
              recoveryErrors.push(cleanupError)
            }
          }
        }
        if (failed) {
          if (recoveryErrors.length > 0) {
            throw new AggregateError([primaryError, ...recoveryErrors], 'Direction sample publication or staging cleanup failed; inspect aggregated errors and final evidence')
          }
          throw primaryError
        }
        if (!result) throw new Error('Direction sample tool completed without a result')
        return warnings.length > 0 ? deepFreeze({ ...result, warnings }) : result
      })
    },
  }

  return Object.freeze({ sampleAgentDirections })
}
