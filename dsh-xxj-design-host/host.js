import { AsyncLocalStorage } from 'node:async_hooks'
import { DatabaseSync } from 'node:sqlite'
import { HostToolError, finalizeToolContent, renderToolOutput } from './errors.js'
import { invokeDisposer, invokeRegistration, resolveDisposer } from './lifecycle.js'
import { createDshProductGroupingAdapter, createDshProductUnderstandingAdapter, readVerifiedImage } from './vision-understanding.js'
import { createSessionDetailPageReviewAdapter } from './detail-page-review.js'
import { createNativeSessionSourceImageTools } from './native-session-tools.js'
import { createSessionPromptAdapter } from './prompt-adapter.js'
import { createSessionDirectionPlanningAdapter } from './direction-planning.js'
import { createSessionCopyPlanningAdapter } from './copy-planning.js'
import { createSessionModulePlanningAdapter } from './module-planning.js'
import { createSessionPolishReviewAdapter } from './polish-review.js'
import { runPolishLoop } from './polish-loop.js'
import { createTaskCloudBudget } from './cloud-budget.js'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ComfyProvider,
  FileAgentTaskStateAnchor,
  FileAgentTaskStateStore,
  ProviderGenerationError,
  analyzeProductImage,
  buildStructuredPrompt,
  createAgentDirectoryCleanupToken,
  getCategoryProfile,
  openEphemeralLearningStore,
  safelyRemoveAgentDirectory,
  safelyRemoveAgentFile,
  safelyRemoveEmptyAgentDirectory,
  buildPrompt,
  PROMPT_VERSION,
  stableJson,
  getStyle,
  assertAssetProcessingRoute,
  isQwenImageDirectWorkflow,
  planAssets,
  reviewAsset,
  sha256,
  SharpProvider,
  tools as agentTools,
  verifyAgentDetailPageEvidence,
  productUnderstandingCandidateJsonSchema,
  productUnderstandingCandidateSchemaDescription,
  toProductFacts,
  removeAlphaAndWrite,
  retainImageRuntime,
  releaseImageRuntime,
  appendAppearanceEntry,
  computeAppearanceFingerprint,
  describeAppearanceCollision,
  findAppearanceCollisions,
  plannedAppearanceFingerprint,
  readAppearanceLedger,
  APPEARANCE_LEDGER_SCHEMA_VERSION,
  signCanonicalPayload,
  verifyCanonicalPayloadSignature,
} from 'dsh-xxj-design'

const executionContext = new AsyncLocalStorage()

export function assertHostProductionAttempt(context, state) {
  const productionAttempt = context?.productionAttempt
  if (!Number.isSafeInteger(productionAttempt) || productionAttempt < 1) throw new Error('Production requires an explicit valid attempt number')
  if (state.phase !== 'production') throw new Error('Production assets can only be produced during the production phase')
  const persistedAttempt = state.productionRun?.attempt ?? state.productionAttempt ?? 1
  if (persistedAttempt !== productionAttempt) throw new Error('Production attempt does not match the persisted agent task state')
  return productionAttempt
}

export function opaqueProvider(provider) {
  return {
    id: provider.id,
    capabilities: provider.capabilities,
    healthcheck: (context) => provider.healthcheck(context),
    async generate(request, context) {
      const result = await provider.generate(request, context)
      for (const outputPath of result.outputPaths) {
        await removeAlphaAndWrite({ inputPath: outputPath, outputPath })
      }
      return result
    },
  }
}
const outputSchema = {
  type: 'object',
  additionalProperties: true,
  properties: {
    taskId: { type: 'string' },
    revision: { type: 'integer' },
    phase: { type: 'string' },
    nextAction: { type: 'string' },
  },
  required: ['taskId', 'revision', 'phase', 'nextAction'],
}

const requirementsSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    platform: { type: 'string' },
    preferredStyleId: { type: 'string', description: '用户明确指定的风格 ID（如 warm-editorial）；用户输入优先于方向派生风格。未知 ID 会被拒绝。' },
    audience: { type: 'string' }, brandTone: { type: 'string' },
    scenes: { type: 'array', items: { type: 'string' } },
    priceBand: { type: 'string' }, intendedUse: { type: 'string' },
    restrictions: { type: 'array', items: { type: 'string' } },
    authorization: {
      type: 'object', additionalProperties: false,
      properties: {
        cloudProcessing: { type: 'boolean', description: 'Authorize later cloud image generation only; false is valid for local-only production.' },
        budgetCny: { type: 'number' },
        privacyAcknowledged: { type: 'boolean', description: 'Acknowledge processing product images with the current DSH session and configured model.' },
      },
      required: ['cloudProcessing', 'budgetCny', 'privacyAcknowledged'],
    },
    assumptions: {
      type: 'array', items: {
        type: 'object', additionalProperties: false,
        properties: { key: { type: 'string' }, value: { type: 'string' }, confidence: { type: 'string', enum: ['high', 'medium', 'low'] } },
        required: ['key', 'value', 'confidence'],
      },
    },
  },
  required: ['platform', 'audience', 'brandTone', 'scenes', 'priceBand', 'intendedUse', 'restrictions', 'authorization', 'assumptions'],
}
const candidateJsonSchema = productUnderstandingCandidateJsonSchema
const taskIdSchema = { type: 'string' }
const expectedRevisionSchema = { type: 'integer' }
const mutationParameters = {
  type: 'object',
  additionalProperties: false,
  properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema },
  required: ['taskId', 'expectedRevision'],
}
const imageInputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    path: { type: 'string', description: 'Optional local path inside allowedSourceRoots; prefer attachmentId for chat uploads.' },
    attachmentId: { type: 'string', description: 'Native chat attachment reference in exact form sha256:<64 lowercase hex>; do not use a filename or bare hash.' },
  },
  required: ['id'],
}
const groupInputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    productId: { type: 'string' },
    sourceImageIds: { type: 'array', items: { type: 'string' } },
    primaryImageId: { type: 'string' },
  },
  required: ['productId', 'sourceImageIds', 'primaryImageId'],
}
const skuDecisionSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    candidateKey: { type: 'string' },
    action: { type: 'string', enum: ['confirm', 'reject'] },
    name: { type: 'string' },
    specs: { type: 'object', additionalProperties: true },
    categoryId: { type: 'string' },
    attributeValues: { type: 'object', additionalProperties: true },
    sourceImageId: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['candidateKey', 'action'],
}
const questionInputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    productId: { type: 'string' },
    code: { type: 'string' },
    kind: { type: 'string', enum: ['product-identity', 'product-fact', 'brand-direction', 'platform-requirement', 'budget', 'other'] },
    question: { type: 'string' },
    required: { type: 'boolean' },
    choices: { type: 'array', items: { type: 'string' } },
    answer: { type: 'string' },
  },
  required: ['id', 'code', 'kind', 'question', 'required'],
}

function assertPathInside(root, candidate, label) {
  const pathFromRoot = relative(root, candidate)
  if (!pathFromRoot || pathFromRoot === '..' || pathFromRoot.startsWith('..' + sep) || isAbsolute(pathFromRoot)) {
    throw new Error(label + ' must remain inside the agent state directory')
  }
}

function assertStorageKeyInfo(info, label = 'Storage key file') {
  if (!info || info.isSymbolicLink()) throw new Error(label + ' must not be a symbolic link or junction')
  if (!info.isFile()) throw new Error(label + ' must be a regular file')
  if (info.nlink !== 1) throw new Error(label + ' must not be hard-linked')
}

function assertSameStorageKeyIdentity(actual, expected, label = 'Storage key file') {
  assertStorageKeyInfo(actual, label)
  if (!expected || actual.dev !== expected.dev || actual.ino !== expected.ino || actual.nlink !== expected.nlink) {
    throw new Error(label + ' changed while it was being accessed')
  }
}

function lstatStorageKey(keyPath) {
  try {
    return lstatSync(keyPath)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function inspectStorageKeyPath(keyPath, stateDirectory) {
  const info = lstatStorageKey(keyPath)
  if (info === undefined) return undefined
  assertStorageKeyInfo(info)
  assertPathInside(stateDirectory, realpathSync.native(keyPath), 'Storage key file')
  return info
}

function readStorageKey(keyPath, stateDirectory) {
  const before = inspectStorageKeyPath(keyPath, stateDirectory)
  if (before === undefined) throw new Error('Storage key file does not exist')
  let descriptor
  try {
    descriptor = openSync(keyPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    assertSameStorageKeyIdentity(fstatSync(descriptor), before)
    const key = readFileSync(descriptor, 'utf8').trim()
    if (key.length < 32) throw new Error('Storage key file is too short')
    assertSameStorageKeyIdentity(fstatSync(descriptor), before)
    closeSync(descriptor)
    descriptor = undefined
    assertSameStorageKeyIdentity(inspectStorageKeyPath(keyPath, stateDirectory), before)
    return key
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function createStorageKey(keyPath, stateDirectory) {
  const key = randomBytes(32).toString('hex')
  let descriptor
  let created
  try {
    descriptor = openSync(keyPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600)
    created = fstatSync(descriptor)
    assertStorageKeyInfo(created)
    assertSameStorageKeyIdentity(inspectStorageKeyPath(keyPath, stateDirectory), created)
    writeFileSync(descriptor, key + '\n', { encoding: 'utf8' })
    assertSameStorageKeyIdentity(fstatSync(descriptor), created)
    closeSync(descriptor)
    descriptor = undefined
    assertSameStorageKeyIdentity(inspectStorageKeyPath(keyPath, stateDirectory), created)
    return key
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // Preserve the original failure; identity-checked cleanup below is best-effort.
      }
    }
    if (created !== undefined) {
      try {
        const current = lstatSync(keyPath)
        if (!current.isSymbolicLink() && current.isFile() && current.nlink === 1 && current.dev === created.dev && current.ino === created.ino) {
          unlinkSync(keyPath)
        }
      } catch {
        // Never remove a path that cannot be proven to be the file created above.
      }
    }
    throw error
  }
}

function ensureStorageKey(stateDirectory, configured) {
  const explicit = String(configured || '').trim()
  if (explicit) return explicit
  const environment = String(process.env.DSH_XXJ_DESIGN_STORAGE_KEY || '').trim()
  if (environment) return environment
  const canonicalStateDirectory = assertRealDirectoryChainSync(stateDirectory, 'Agent state directory')
  const keyPath = join(canonicalStateDirectory, 'storage-key')
  if (inspectStorageKeyPath(keyPath, canonicalStateDirectory) !== undefined) return readStorageKey(keyPath, canonicalStateDirectory)
  return createStorageKey(keyPath, canonicalStateDirectory)
}

const publicationTaskIdPattern = /^agent_task_[a-f0-9]{24}$/
const publicationAssetHashPattern = /^[a-f0-9]{64}$/

function publicationReceiptPath(stateDirectory, taskId) {
  if (!publicationTaskIdPattern.test(taskId)) throw new Error('Invalid production publication task id')
  return join(stateDirectory, 'pending-publications', taskId + '.json')
}

function pendingPublicationDirectoryPath(stateDirectory) {
  return join(stateDirectory, 'pending-publications')
}

function capturePendingPublicationDirectoryToken(stateDirectory) {
  const canonicalStateDirectory = assertRealDirectoryChainSync(stateDirectory, 'Agent state directory')
  const directory = pendingPublicationDirectoryPath(stateDirectory)
  const canonicalDirectory = assertRealDirectoryChainSync(directory, 'Pending publication directory')
  if (!isStrictDescendantPath(canonicalStateDirectory, canonicalDirectory) || basename(canonicalDirectory) !== 'pending-publications') {
    throw new Error('Pending publication directory must remain directly inside the agent state directory')
  }
  const stateInfo = lstatSync(canonicalStateDirectory)
  const directoryInfo = lstatSync(directory)
  if (stateInfo.isSymbolicLink() || !stateInfo.isDirectory() || directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
    throw new Error('Pending publication directory must be a real directory')
  }
  return {
    path: directory,
    canonicalParent: canonicalStateDirectory,
    canonicalPath: canonicalDirectory,
    parentDevice: stateInfo.dev,
    parentInode: stateInfo.ino,
    device: directoryInfo.dev,
    inode: directoryInfo.ino,
  }
}

function inspectPendingPublicationDirectory(stateDirectory) {
  const directory = pendingPublicationDirectoryPath(stateDirectory)
  assertRealDirectoryChainSync(directory, 'Pending publication directory', true)
  try {
    lstatSync(directory)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
  return capturePendingPublicationDirectoryToken(stateDirectory)
}

function ensurePendingPublicationDirectory(stateDirectory) {
  const existing = inspectPendingPublicationDirectory(stateDirectory)
  if (existing !== undefined) return existing
  const canonicalStateDirectory = assertRealDirectoryChainSync(stateDirectory, 'Agent state directory')
  const stateInfo = lstatSync(canonicalStateDirectory)
  if (stateInfo.isSymbolicLink() || !stateInfo.isDirectory()) throw new Error('Agent state directory must be a real directory')
  const directory = pendingPublicationDirectoryPath(stateDirectory)
  assertRealDirectoryChainSync(directory, 'Pending publication directory', true)
  mkdirSync(directory)
  const token = capturePendingPublicationDirectoryToken(stateDirectory)
  if (token.parentDevice !== stateInfo.dev || token.parentInode !== stateInfo.ino) {
    throw new Error('Agent state directory changed before publication receipt creation')
  }
  return token
}

function assertPendingPublicationDirectoryToken(token) {
  if (!token || typeof token !== 'object' || typeof token.path !== 'string' || typeof token.canonicalParent !== 'string' || typeof token.canonicalPath !== 'string') {
    throw new Error('Pending publication directory identity is unavailable')
  }
  const canonicalParent = assertRealDirectoryChainSync(token.canonicalParent, 'Agent state directory')
  const canonicalPath = assertRealDirectoryChainSync(token.path, 'Pending publication directory')
  if (canonicalParent !== token.canonicalParent || canonicalPath !== token.canonicalPath || !isStrictDescendantPath(canonicalParent, canonicalPath) || basename(canonicalPath) !== 'pending-publications') {
    throw new Error('Pending publication directory changed; receipt access was refused')
  }
  const parentInfo = lstatSync(token.canonicalParent)
  const directoryInfo = lstatSync(token.path)
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory() || directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
    throw new Error('Pending publication directory must be a real directory')
  }
  if (parentInfo.dev !== token.parentDevice || parentInfo.ino !== token.parentInode || directoryInfo.dev !== token.device || directoryInfo.ino !== token.inode) {
    throw new Error('Pending publication directory identity changed; receipt access was refused')
  }
}

function capturePendingPublicationFileToken(path, directoryToken) {
  assertPendingPublicationDirectoryToken(directoryToken)
  const info = lstatSync(path)
  assertStorageKeyInfo(info, 'Production publication receipt')
  const canonicalPath = realpathSync.native(path)
  if (!isStrictDescendantPath(directoryToken.canonicalPath, canonicalPath)) {
    throw new Error('Production publication receipt must remain inside the pending publication directory')
  }
  const parentInfo = lstatSync(dirname(path))
  return {
    path,
    canonicalParent: directoryToken.canonicalPath,
    canonicalPath,
    parentDevice: parentInfo.dev,
    parentInode: parentInfo.ino,
    dev: info.dev,
    ino: info.ino,
    nlink: info.nlink,
  }
}

function assertPendingPublicationFileToken(token, directoryToken) {
  if (!token || typeof token !== 'object' || typeof token.path !== 'string' || typeof token.canonicalParent !== 'string' || typeof token.canonicalPath !== 'string') {
    throw new Error('Production publication receipt identity is unavailable')
  }
  assertPendingPublicationDirectoryToken(directoryToken)
  if (dirname(resolve(token.path)) !== resolve(directoryToken.path) || token.canonicalParent !== directoryToken.canonicalPath) {
    throw new Error('Production publication receipt has an unsafe path')
  }
  const info = lstatSync(token.path)
  assertStorageKeyInfo(info, 'Production publication receipt')
  const canonicalPath = realpathSync.native(token.path)
  if (canonicalPath !== token.canonicalPath || !isStrictDescendantPath(directoryToken.canonicalPath, canonicalPath)) {
    throw new Error('Production publication receipt path changed; receipt access was refused')
  }
  const parentInfo = lstatSync(dirname(token.path))
  if (parentInfo.dev !== token.parentDevice || parentInfo.ino !== token.parentInode || token.parentDevice !== directoryToken.device || token.parentInode !== directoryToken.inode) {
    throw new Error('Production publication receipt parent identity changed; receipt access was refused')
  }
  assertSameStorageKeyIdentity(info, token, 'Production publication receipt')
  let descriptor
  try {
    descriptor = openSync(token.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    assertSameStorageKeyIdentity(fstatSync(descriptor), token, 'Production publication receipt')
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function readPendingPublicationFile(path, directoryToken) {
  const token = capturePendingPublicationFileToken(path, directoryToken)
  assertPendingPublicationFileToken(token, directoryToken)
  let descriptor
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    assertSameStorageKeyIdentity(fstatSync(descriptor), token, 'Production publication receipt')
    const text = readFileSync(descriptor, 'utf8')
    assertSameStorageKeyIdentity(fstatSync(descriptor), token, 'Production publication receipt')
    closeSync(descriptor)
    descriptor = undefined
    assertPendingPublicationFileToken(token, directoryToken)
    return { text, token }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

function removePendingPublicationFile(path, token, directoryToken) {
  if (!token) throw new Error('Production publication receipt identity is unavailable; receipt was preserved')
  assertPendingPublicationFileToken(token, directoryToken)
  const before = lstatSync(path)
  assertSameStorageKeyIdentity(before, token, 'Production publication receipt')
  unlinkSync(path)
}

function assertPendingPublicationFileAbsent(path, directoryToken) {
  assertPendingPublicationDirectoryToken(directoryToken)
  try {
    lstatSync(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  throw new Error('Production publication receipt already exists; refusing to replace it')
}

function createPendingPublicationFile(path, directoryToken, contents) {
  assertPendingPublicationDirectoryToken(directoryToken)
  let descriptor
  let created
  let token
  try {
    descriptor = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600)
    created = fstatSync(descriptor)
    assertStorageKeyInfo(created, 'Production publication receipt')
    token = capturePendingPublicationFileToken(path, directoryToken)
    assertSameStorageKeyIdentity(created, token, 'Production publication receipt')
    writeFileSync(descriptor, contents, { encoding: 'utf8' })
    assertSameStorageKeyIdentity(fstatSync(descriptor), token, 'Production publication receipt')
    closeSync(descriptor)
    descriptor = undefined
    assertPendingPublicationFileToken(token, directoryToken)
    return token
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // Preserve the original failure; identity-checked cleanup below is best-effort.
      }
    }
    if (token !== undefined) {
      try {
        removePendingPublicationFile(path, token, directoryToken)
      } catch {
        // Never remove a path that cannot be proven to be the file created above.
      }
    } else if (created !== undefined) {
      try {
        assertPendingPublicationDirectoryToken(directoryToken)
        const current = lstatSync(path)
        if (!current.isSymbolicLink() && current.isFile() && current.nlink === 1 && current.dev === created.dev && current.ino === created.ino) unlinkSync(path)
      } catch {
        // Never remove a path that cannot be proven to be the file created above.
      }
    }
    throw error
  }
}

function isStrictDescendantPath(parent, child) {
  const entry = relative(resolve(parent), resolve(child))
  return Boolean(entry) && entry !== '..' && !entry.startsWith('..' + sep) && !isAbsolute(entry)
}

const productionStagingOwnershipKind = 'agent-production-staging-ownership-v1'
const productionStagingDirectoryPrefix = '.agent-production-staging-'

function productionStagingOwnershipDirectory(stateDirectory) {
  return join(stateDirectory, 'production-staging-ownership')
}

function productionStagingOwnershipPath(stateDirectory, taskId, runId) {
  if (!publicationTaskIdPattern.test(taskId) || !/^[a-f0-9-]{36}$/.test(runId)) {
    throw new Error('Invalid production staging ownership identity')
  }
  return join(productionStagingOwnershipDirectory(stateDirectory), taskId + '-' + runId + '.json')
}

function captureProductionStagingOwnershipDirectoryToken(stateDirectory) {
  const canonicalStateDirectory = assertRealDirectoryChainSync(stateDirectory, 'Agent state directory')
  const directory = productionStagingOwnershipDirectory(stateDirectory)
  const canonicalDirectory = assertRealDirectoryChainSync(directory, 'Production staging ownership directory')
  if (!sameResolvedPath(dirname(canonicalDirectory), canonicalStateDirectory)
    || basename(canonicalDirectory) !== 'production-staging-ownership') {
    throw new Error('Production staging ownership directory must remain directly inside the agent state directory')
  }
  const stateInfo = lstatSync(canonicalStateDirectory)
  const directoryInfo = lstatSync(directory)
  if (stateInfo.isSymbolicLink() || !stateInfo.isDirectory() || directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
    throw new Error('Production staging ownership directory must be a real directory')
  }
  return {
    path: directory,
    canonicalParent: canonicalStateDirectory,
    canonicalPath: canonicalDirectory,
    parentDevice: stateInfo.dev,
    parentInode: stateInfo.ino,
    device: directoryInfo.dev,
    inode: directoryInfo.ino,
  }
}

function assertProductionStagingOwnershipDirectoryToken(token) {
  if (!token || typeof token.path !== 'string' || typeof token.canonicalParent !== 'string' || typeof token.canonicalPath !== 'string') {
    throw new Error('Production staging ownership directory identity is unavailable')
  }
  const canonicalParent = assertRealDirectoryChainSync(token.canonicalParent, 'Agent state directory')
  const canonicalPath = assertRealDirectoryChainSync(token.path, 'Production staging ownership directory')
  if (!sameResolvedPath(canonicalParent, token.canonicalParent)
    || !sameResolvedPath(canonicalPath, token.canonicalPath)
    || !sameResolvedPath(dirname(canonicalPath), canonicalParent)
    || basename(canonicalPath) !== 'production-staging-ownership') {
    throw new Error('Production staging ownership directory changed; access was refused')
  }
  const parentInfo = lstatSync(token.canonicalParent)
  const directoryInfo = lstatSync(token.path)
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory() || directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()
    || parentInfo.dev !== token.parentDevice || parentInfo.ino !== token.parentInode
    || directoryInfo.dev !== token.device || directoryInfo.ino !== token.inode) {
    throw new Error('Production staging ownership directory identity changed; access was refused')
  }
}

function ensureProductionStagingOwnershipDirectory(stateDirectory, files) {
  if (files.directoryToken !== undefined) {
    assertProductionStagingOwnershipDirectoryToken(files.directoryToken)
    return files.directoryToken
  }
  const canonicalStateDirectory = assertRealDirectoryChainSync(stateDirectory, 'Agent state directory')
  const directory = productionStagingOwnershipDirectory(stateDirectory)
  assertRealDirectoryChainSync(directory, 'Production staging ownership directory', true)
  try {
    mkdirSync(directory)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  }
  const token = captureProductionStagingOwnershipDirectoryToken(stateDirectory)
  if (!sameResolvedPath(token.canonicalParent, canonicalStateDirectory)) {
    throw new Error('Agent state directory changed before production staging ownership setup')
  }
  files.directoryToken = token
  return token
}

function validateProductionStagingOwnershipPayload(payload, stateDirectory, outputDirectory, taskId, ownershipDirectoryToken) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || payload.kind !== productionStagingOwnershipKind || payload.version !== 1
    || payload.taskId !== taskId || !publicationTaskIdPattern.test(taskId)) {
    throw new Error('Invalid production staging ownership payload')
  }
  if (!Number.isSafeInteger(payload.productionAttempt) || payload.productionAttempt < 1
    || !/^[a-f0-9-]{36}$/.test(payload.runId)
    || !Number.isSafeInteger(payload.ownerPid) || payload.ownerPid < 1
    || typeof payload.ownerToken !== 'string' || !/^[a-f0-9-]{36}$/.test(payload.ownerToken)
    || !Number.isSafeInteger(payload.stateRevision) || payload.stateRevision < 0
    || typeof payload.createdAt !== 'string' || !Number.isFinite(Date.parse(payload.createdAt))) {
    throw new Error('Production staging ownership payload has invalid run metadata')
  }
  const token = payload.directoryToken
  if (!token || typeof token !== 'object' || Array.isArray(token)
    || typeof token.path !== 'string' || typeof token.canonicalParent !== 'string' || typeof token.canonicalPath !== 'string') {
    throw new Error('Production staging ownership payload has no directory identity')
  }
  for (const field of ['parentDevice', 'parentInode', 'device', 'inode']) {
    if (!Number.isInteger(token[field]) || token[field] < 0) throw new Error('Production staging ownership payload has invalid directory identity: ' + field)
  }
  const outputRoot = payload.outputRoot
  if (!outputRoot || typeof outputRoot !== 'object' || Array.isArray(outputRoot)
    || typeof outputRoot.path !== 'string' || typeof outputRoot.canonicalPath !== 'string'
    || !Number.isInteger(outputRoot.device) || outputRoot.device < 0
    || !Number.isInteger(outputRoot.inode) || outputRoot.inode < 0) {
    throw new Error('Production staging ownership payload has invalid output root identity')
  }
  const stateRoot = payload.stateRoot
  const ownershipDirectory = payload.ownershipDirectory
  if (!stateRoot || typeof stateRoot !== 'object' || Array.isArray(stateRoot)
    || !sameResolvedPath(stateRoot.path, resolve(stateDirectory))
    || !sameResolvedPath(stateRoot.canonicalPath, resolve(ownershipDirectoryToken.canonicalParent))
    || !Number.isInteger(stateRoot.device) || stateRoot.device < 0
    || !Number.isInteger(stateRoot.inode) || stateRoot.inode < 0
    || !ownershipDirectory || typeof ownershipDirectory !== 'object' || Array.isArray(ownershipDirectory)
    || !sameResolvedPath(ownershipDirectory.path, resolve(ownershipDirectoryToken.path))
    || !sameResolvedPath(ownershipDirectory.canonicalPath, resolve(ownershipDirectoryToken.canonicalPath))
    || !Number.isInteger(ownershipDirectory.parentDevice) || ownershipDirectory.parentDevice < 0
    || !Number.isInteger(ownershipDirectory.parentInode) || ownershipDirectory.parentInode < 0
    || !Number.isInteger(ownershipDirectory.device) || ownershipDirectory.device < 0
    || !Number.isInteger(ownershipDirectory.inode) || ownershipDirectory.inode < 0) {
    throw new Error('Production staging ownership payload has invalid ownership directory identity')
  }
  const stateInfo = lstatSync(stateDirectory)
  if (stateInfo.isSymbolicLink() || !stateInfo.isDirectory()
    || stateInfo.dev !== stateRoot.device || stateInfo.ino !== stateRoot.inode
    || ownershipDirectory.parentDevice !== stateInfo.dev || ownershipDirectory.parentInode !== stateInfo.ino
    || ownershipDirectory.device !== ownershipDirectoryToken.device || ownershipDirectory.inode !== ownershipDirectoryToken.inode) {
    throw new Error('Production staging ownership state root identity changed')
  }
  const outputCanonical = assertRealDirectoryChainSync(outputDirectory, 'Agent output directory')
  const directory = resolve(token.path)
  const name = basename(directory)
  const expectedStagingPrefix = productionStagingDirectoryPrefix + taskId + '-' + payload.productionAttempt + '-' + payload.runId + '-'
  if (!sameResolvedPath(outputRoot.path, resolve(outputDirectory))
    || !sameResolvedPath(outputRoot.canonicalPath, outputCanonical)
    || !sameResolvedPath(token.canonicalParent, outputCanonical)
    || !sameResolvedPath(dirname(directory), resolve(outputDirectory))
    || !name.startsWith(expectedStagingPrefix)
    || !isStrictDescendantPath(outputCanonical, resolve(token.canonicalPath))
    || !sameResolvedPath(dirname(resolve(token.canonicalPath)), outputCanonical)) {
    throw new Error('Production staging ownership payload has an unsafe directory path')
  }
  const outputInfo = lstatSync(outputDirectory)
  if (outputInfo.isSymbolicLink() || !outputInfo.isDirectory()
    || outputInfo.dev !== outputRoot.device || outputInfo.ino !== outputRoot.inode
    || token.parentDevice !== outputInfo.dev || token.parentInode !== outputInfo.ino) {
    throw new Error('Production staging ownership output root identity changed')
  }
  try {
    if (!sameResolvedPath(realpathSync.native(directory), resolve(token.canonicalPath))) {
      throw new Error('Production staging ownership directory canonical path changed')
    }
    const directoryInfo = lstatSync(directory)
    if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()
      || directoryInfo.dev !== token.device || directoryInfo.ino !== token.inode) {
      throw new Error('Production staging ownership directory identity changed')
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  return Object.freeze({ ...payload, stateRoot: Object.freeze({ ...stateRoot }), ownershipDirectory: Object.freeze({ ...ownershipDirectory }), directoryToken: Object.freeze({ ...token }), outputRoot: Object.freeze({ ...outputRoot }) })
}

function readProductionStagingOwnershipReceipt(path, stateDirectory, outputDirectory, taskId, storageKey, files) {
  const directoryToken = files.directoryToken ?? captureProductionStagingOwnershipDirectoryToken(stateDirectory)
  files.directoryToken = directoryToken
  assertProductionStagingOwnershipDirectoryToken(directoryToken)
  if (!sameResolvedPath(dirname(resolve(path)), resolve(directoryToken.path))) {
    throw new Error('Production staging ownership receipt has an unsafe path')
  }
  const fileToken = createAgentFileCleanupTokenSync(path, directoryToken)
  let descriptor
  let text
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const before = fstatSync(descriptor)
    assertStorageKeyInfo(before, 'Production staging ownership receipt')
    if (before.dev !== fileToken.device || before.ino !== fileToken.inode || before.nlink !== fileToken.nlink) {
      throw new Error('Production staging ownership receipt changed while it was being accessed')
    }
    text = readFileSync(descriptor, 'utf8')
    const after = fstatSync(descriptor)
    assertStorageKeyInfo(after, 'Production staging ownership receipt')
    if (after.dev !== fileToken.device || after.ino !== fileToken.inode || after.nlink !== fileToken.nlink) {
      throw new Error('Production staging ownership receipt changed while it was being accessed')
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
  assertProductionStagingOwnershipDirectoryToken(directoryToken)
  assertAgentFileCleanupIdentitySync(path, fileToken, directoryToken)
  const envelope = JSON.parse(text)
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)
    || typeof envelope.signature !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.signature)
    || !verifyCanonicalPayloadSignature(envelope.payload, envelope.signature, storageKey)) {
    throw new Error('Production staging ownership receipt signature is invalid')
  }
  const payload = validateProductionStagingOwnershipPayload(envelope.payload, stateDirectory, outputDirectory, taskId, directoryToken)
  if (basename(path) !== payload.taskId + '-' + payload.runId + '.json') {
    throw new Error('Production staging ownership receipt filename does not match its payload')
  }
  return { payload, signature: envelope.signature, path, fileToken, directoryToken }
}

function loadProductionStagingOwnershipReceipts(stateDirectory, outputDirectory, storageKey, files) {
  const directory = productionStagingOwnershipDirectory(stateDirectory)
  try {
    lstatSync(directory)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { receipts: [], invalidTaskIds: new Map() }
    throw error
  }
  const directoryToken = files.directoryToken ?? captureProductionStagingOwnershipDirectoryToken(stateDirectory)
  files.directoryToken = directoryToken
  assertProductionStagingOwnershipDirectoryToken(directoryToken)
  const receipts = []
  const invalidTaskIds = new Map()
  for (const entry of readdirSync(directoryToken.path, { withFileTypes: true })) {
    const match = /^(agent_task_[a-f0-9]{24})-([a-f0-9-]{36})\.json$/.exec(entry.name)
    if (!match) continue
    if (!entry.isFile() || entry.isSymbolicLink()) {
      invalidTaskIds.set(match[1], 'Receipt is not a regular file')
      continue
    }
    const path = join(directoryToken.path, entry.name)
    try {
      receipts.push(readProductionStagingOwnershipReceipt(path, stateDirectory, outputDirectory, match[1], storageKey, files))
    } catch (error) {
      invalidTaskIds.set(match[1], error instanceof Error ? error.message : String(error))
    }
  }
  assertProductionStagingOwnershipDirectoryToken(directoryToken)
  return { receipts, invalidTaskIds }
}

function createAgentFileCleanupTokenSync(path, directoryToken) {
  assertProductionStagingOwnershipDirectoryToken(directoryToken)
  const info = lstatSync(path)
  assertStorageKeyInfo(info, 'Production staging ownership receipt')
  const canonicalPath = realpathSync.native(path)
  if (!sameResolvedPath(dirname(canonicalPath), directoryToken.canonicalPath)) {
    throw new Error('Production staging ownership receipt escaped its directory')
  }
  const parentInfo = lstatSync(dirname(path))
  let descriptor
  let bytes
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const before = fstatSync(descriptor)
    assertStorageKeyInfo(before, 'Production staging ownership receipt')
    if (before.dev !== info.dev || before.ino !== info.ino || before.nlink !== info.nlink || before.size !== info.size) {
      throw new Error('Production staging ownership receipt changed while it was being accessed')
    }
    bytes = readFileSync(descriptor)
    const after = fstatSync(descriptor)
    assertStorageKeyInfo(after, 'Production staging ownership receipt')
    if (after.dev !== info.dev || after.ino !== info.ino || after.nlink !== info.nlink || after.size !== info.size) {
      throw new Error('Production staging ownership receipt changed while it was being accessed')
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
  assertProductionStagingOwnershipDirectoryToken(directoryToken)
  if (!sameResolvedPath(realpathSync.native(path), canonicalPath)) {
    throw new Error('Production staging ownership receipt changed while it was being accessed')
  }
  return {
    path: resolve(path), canonicalParent: directoryToken.canonicalPath, canonicalPath,
    parentDevice: parentInfo.dev, parentInode: parentInfo.ino,
    device: info.dev, inode: info.ino, nlink: info.nlink,
    size: info.size, sha256: sha256(bytes), kind: 'file',
  }
}

function assertAgentFileCleanupIdentitySync(path, token, directoryToken) {
  assertProductionStagingOwnershipDirectoryToken(directoryToken)
  if (!sameResolvedPath(resolve(path), token.path) || !sameResolvedPath(dirname(token.path), resolve(directoryToken.path))) {
    throw new Error('Production staging ownership receipt identity does not match its path')
  }
  const info = lstatSync(path)
  assertStorageKeyInfo(info, 'Production staging ownership receipt')
  const parentInfo = lstatSync(dirname(path))
  let descriptor
  let bytes
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const before = fstatSync(descriptor)
    assertStorageKeyInfo(before, 'Production staging ownership receipt')
    if (before.dev !== info.dev || before.ino !== info.ino || before.nlink !== info.nlink || before.size !== info.size) {
      throw new Error('Production staging ownership receipt changed while it was being accessed')
    }
    bytes = readFileSync(descriptor)
    const after = fstatSync(descriptor)
    assertStorageKeyInfo(after, 'Production staging ownership receipt')
    if (after.dev !== info.dev || after.ino !== info.ino || after.nlink !== info.nlink || after.size !== info.size) {
      throw new Error('Production staging ownership receipt changed while it was being accessed')
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
  if (info.dev !== token.device || info.ino !== token.inode || info.nlink !== token.nlink
    || info.size !== token.size || sha256(bytes) !== token.sha256
    || !sameResolvedPath(realpathSync.native(path), token.canonicalPath)
    || parentInfo.dev !== token.parentDevice || parentInfo.ino !== token.parentInode) {
    throw new Error('Production staging ownership receipt changed while it was being accessed')
  }
}

async function writeProductionStagingOwnershipReceipt(payload, stateDirectory, outputDirectory, storageKey, files) {
  const directoryToken = ensureProductionStagingOwnershipDirectory(stateDirectory, files)
  const path = productionStagingOwnershipPath(stateDirectory, payload.taskId, payload.runId)
  const envelope = { payload, signature: signCanonicalPayload(payload, storageKey) }
  const temporaryPath = path + '.' + randomUUID() + '.tmp'
  const contents = JSON.stringify(envelope) + '\n'
  let descriptor
  let created
  let temporaryToken
  let finalToken
  let linked = false
  let published = false
  try {
    assertProductionStagingOwnershipDirectoryToken(directoryToken)
    try {
      lstatSync(path)
      throw new Error('Production staging ownership receipt already exists; refusing to replace it')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    }
    descriptor = openSync(temporaryPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600)
    created = fstatSync(descriptor)
    assertStorageKeyInfo(created, 'Production staging ownership receipt')
    writeFileSync(descriptor, contents, { encoding: 'utf8' })
    closeSync(descriptor)
    descriptor = undefined
    temporaryToken = createAgentFileCleanupTokenSync(temporaryPath, directoryToken)
    assertProductionStagingOwnershipDirectoryToken(directoryToken)
    linkSync(temporaryPath, path)
    linked = true
    unlinkSync(temporaryPath)
    published = true
    finalToken = {
      ...temporaryToken,
      path: resolve(path),
      canonicalPath: join(directoryToken.canonicalPath, basename(path)),
    }
    assertAgentFileCleanupIdentitySync(path, finalToken, directoryToken)
    const receipt = readProductionStagingOwnershipReceipt(path, stateDirectory, outputDirectory, payload.taskId, storageKey, files)
    files.receiptIdentities.set(path, receipt.fileToken)
    return receipt
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // Preserve the original failure; identity-checked cleanup below is best-effort.
      }
    }
    if (linked && !published) {
      try {
        const temporaryInfo = lstatSync(temporaryPath)
        const finalInfo = lstatSync(path)
        if (created && temporaryInfo.dev === created.dev && temporaryInfo.ino === created.ino
          && finalInfo.dev === created.dev && finalInfo.ino === created.ino && temporaryInfo.nlink === 2) {
          unlinkSync(temporaryPath)
          published = true
          finalToken = temporaryToken && {
            ...temporaryToken,
            path: resolve(path),
            canonicalPath: join(directoryToken.canonicalPath, basename(path)),
          }
        }
      } catch {
        // Preserve paths whose identity cannot be proven.
      }
    } else if (!temporaryToken && created) {
      try {
        assertProductionStagingOwnershipDirectoryToken(directoryToken)
        const current = lstatSync(temporaryPath)
        if (!current.isSymbolicLink() && current.isFile() && current.nlink === 1
          && current.dev === created.dev && current.ino === created.ino) unlinkSync(temporaryPath)
      } catch {
        // Never remove a path that cannot be proven to be the file created above.
      }
    }
    if (published && finalToken !== undefined) {
      try {
        await safelyRemoveAgentFile(path, finalToken, { allowMissing: true, label: 'Production staging ownership receipt' })
      } catch {
        // Preserve receipts whose filesystem identity cannot be proven.
      }
    } else if (temporaryToken !== undefined) {
      try {
        await safelyRemoveAgentFile(temporaryPath, temporaryToken, { allowMissing: true, label: 'Production staging ownership receipt' })
      } catch {
        // Preserve receipts whose filesystem identity cannot be proven.
      }
    }
    throw error
  }
}

async function removeProductionStagingOwnershipReceipt(receipt, files) {
  if (!receipt?.path || !receipt?.fileToken || !receipt?.directoryToken) {
    throw new Error('Production staging ownership receipt identity is unavailable; receipt was preserved')
  }
  assertAgentFileCleanupIdentitySync(receipt.path, receipt.fileToken, receipt.directoryToken)
  await safelyRemoveAgentFile(receipt.path, receipt.fileToken, { label: 'Production staging ownership receipt' })
  files.receiptIdentities.delete(receipt.path)
}

const hostTaskLeaseSchemaVersion = 1
const hostTaskLeaseStaleMs = 120_000
const hostTaskLeaseHeartbeatMs = 5_000
const hostTaskLeasePollMs = 25
const hostTaskLeaseTimeoutMs = 10_000
const hostTaskLeaseDatabaseName = 'host-task-operations.sqlite'

function pathComparisonKey(path) {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function sameResolvedPath(left, right) {
  return pathComparisonKey(left) === pathComparisonKey(right)
}

function sqliteErrorCode(error) {
  if (!error || typeof error !== 'object' || !('errcode' in error)) return undefined
  return typeof error.errcode === 'number' ? error.errcode : undefined
}

function isSqliteBusy(error) {
  const code = sqliteErrorCode(error)
  if (code === 5 || code === 6) return true
  return /database is locked|SQLITE_BUSY|database table is locked/i.test(String(error?.message ?? error))
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
  }
}

/**
 * Cross-process lease store for host task tool operations and task deletion.
 * Rows are protected by SQLite write transactions (BEGIN IMMEDIATE) so lease
 * acquisition, stale-lease recovery and deletion exclusion are atomic across
 * host instances and processes. A lease held by a dead process or one whose
 * heartbeat exceeded the stale window is reclaimed on the next lease
 * transaction; live owners refresh their heartbeat while a long tool runs.
 */
function createHostTaskLeaseStore(stateDirectory) {
  const canonicalStateRoot = assertRealDirectoryChainSync(stateDirectory, 'Agent state directory')
  const stateRootInfo = lstatSync(canonicalStateRoot)
  if (stateRootInfo.isSymbolicLink() || !stateRootInfo.isDirectory()) {
    throw new Error('Agent state directory must be a real directory')
  }
  const rootIdentity = { path: canonicalStateRoot, dev: stateRootInfo.dev, ino: stateRootInfo.ino }
  const databasePath = join(rootIdentity.path, hostTaskLeaseDatabaseName)
  let database
  let databaseIdentity
  let closed = false
  const activeLeases = new Set()

  const assertStateRootIdentity = () => {
    const canonical = assertRealDirectoryChainSync(rootIdentity.path, 'Agent state directory')
    const info = lstatSync(rootIdentity.path)
    if (!sameResolvedPath(canonical, rootIdentity.path) || info.isSymbolicLink() || !info.isDirectory()
      || info.dev !== rootIdentity.dev || info.ino !== rootIdentity.ino) {
      throw new Error('Host task operation store root directory identity changed while in use')
    }
  }

  const assertContainedInStateRoot = (candidate, label) => {
    const entry = relative(rootIdentity.path, resolve(candidate))
    if (!entry || entry === '..' || entry.startsWith('..' + sep) || isAbsolute(entry)) {
      throw new Error(label + ' must remain inside the agent state directory')
    }
  }

  // Validate the main database and every SQLite sidecar before and after
  // opening/initialization and around every transaction. The canonical main
  // database identity is pinned on first verification so replacing a cached
  // connection's file cannot silently split the cross-process lease namespace.
  const assertDatabaseFiles = () => {
    assertStateRootIdentity()
    let mainIdentity
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const path = databasePath + suffix
      let info
      try {
        info = lstatSync(path)
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
        throw error
      }
      if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) {
        throw new Error('Host task operation store file must be a regular single-link file')
      }
      assertContainedInStateRoot(path, 'Host task operation store')
      if (!sameResolvedPath(dirname(resolve(path)), rootIdentity.path)) {
        throw new Error('Host task operation store files must remain directly inside the agent state directory')
      }
      const canonical = realpathSync.native(path)
      assertContainedInStateRoot(canonical, 'Host task operation store')
      if (!sameResolvedPath(dirname(canonical), rootIdentity.path)) {
        throw new Error('Host task operation store canonical path escaped the agent state directory')
      }
      if (suffix === '') mainIdentity = { path: canonical, dev: info.dev, ino: info.ino }
    }
    if (mainIdentity) {
      if (databaseIdentity) {
        if (!sameResolvedPath(mainIdentity.path, databaseIdentity.path)
          || mainIdentity.dev !== databaseIdentity.dev || mainIdentity.ino !== databaseIdentity.ino) {
          throw new Error('Host task operation store database identity changed while in use')
        }
      } else {
        databaseIdentity = mainIdentity
      }
    } else if (databaseIdentity) {
      throw new Error('Host task operation store database disappeared while in use')
    }
    return mainIdentity
  }

  const assertLeaseSchema = (db) => {
    const columns = db.prepare('PRAGMA table_info(host_task_leases)').all()
    const expected = [
      ['token', 'TEXT', 0, 1],
      ['task_id', 'TEXT', 1, 0],
      ['kind', 'TEXT', 1, 0],
      ['pid', 'INTEGER', 1, 0],
      ['started_at', 'INTEGER', 1, 0],
      ['heartbeat_at', 'INTEGER', 1, 0],
      ['active', 'INTEGER', 1, 0],
    ]
    if (columns.length !== expected.length || expected.some(([name, type, notnull, pk], index) => {
      const actual = columns[index]
      return !actual || actual.name !== name || String(actual.type).toUpperCase() !== type
        || Number(actual.notnull) !== notnull || Number(actual.pk) !== pk
    })) {
      throw new Error('Host task operation store schema is incompatible')
    }
  }

  const initializeDatabase = (db) => {
    const startedAt = Date.now()
    while (true) {
      let transactionStarted = false
      try {
        db.exec('PRAGMA synchronous = FULL')
        db.exec('PRAGMA journal_mode = WAL')
        db.exec('BEGIN IMMEDIATE')
        transactionStarted = true
        const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
        if (version > hostTaskLeaseSchemaVersion) {
          throw new Error('Unsupported host task operation store schema version: ' + version)
        }
        const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'host_task_leases'").get()
        if (!table) {
          if (version !== 0) throw new Error('Host task operation store schema is incompatible')
          db.exec(`CREATE TABLE host_task_leases (
            token TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            pid INTEGER NOT NULL,
            started_at INTEGER NOT NULL,
            heartbeat_at INTEGER NOT NULL,
            active INTEGER NOT NULL DEFAULT 1
          )`)
          db.exec('CREATE INDEX host_task_leases_task_active ON host_task_leases (task_id, active, kind)')
          db.exec('PRAGMA user_version = ' + hostTaskLeaseSchemaVersion)
        } else {
          assertLeaseSchema(db)
          if (version < hostTaskLeaseSchemaVersion) db.exec('PRAGMA user_version = ' + hostTaskLeaseSchemaVersion)
        }
        db.exec('COMMIT')
        transactionStarted = false
        return
      } catch (error) {
        if (transactionStarted) {
          try { db.exec('ROLLBACK') } catch { /* Preserve the original error. */ }
        }
        if (!isSqliteBusy(error) || Date.now() - startedAt >= hostTaskLeaseTimeoutMs) throw error
        sleepSync(hostTaskLeasePollMs)
      }
    }
  }

  const requireDatabase = () => {
    if (closed) throw new HostToolError('SERVICE_UNAVAILABLE', 'Host task operation lease store is closed')
    assertDatabaseFiles()
    if (database) {
      assertDatabaseFiles()
      return database
    }
    // Revalidate before opening, immediately after opening (before any SQLite
    // initialization write), and again after initialization creates sidecars.
    assertDatabaseFiles()
    const db = new DatabaseSync(databasePath, { timeout: Math.max(1, hostTaskLeasePollMs) })
    try {
      assertDatabaseFiles()
      initializeDatabase(db)
      const identity = assertDatabaseFiles()
      if (!identity) throw new Error('Host task operation store database was not created')
    } catch (error) {
      try { db.close() } catch { /* Preserve the original error. */ }
      throw error
    }
    database = db
    return db
  }

  const withTransaction = (work) => {
    const db = requireDatabase()
    const startedAt = Date.now()
    while (true) {
      assertDatabaseFiles()
      let transactionStarted = false
      try {
        db.exec('BEGIN IMMEDIATE')
        transactionStarted = true
        const result = work(db)
        db.exec('COMMIT')
        transactionStarted = false
        assertDatabaseFiles()
        return result
      } catch (error) {
        if (transactionStarted) {
          try { db.exec('ROLLBACK') } catch { /* Preserve the original error. */ }
        }
        if (isSqliteBusy(error) && Date.now() - startedAt < hostTaskLeaseTimeoutMs) {
          sleepSync(hostTaskLeasePollMs)
          continue
        }
        throw error
      }
    }
  }

  const readActiveRows = (db, taskId, _now) => {
    const rows = db.prepare('SELECT token, task_id, kind, pid, started_at, heartbeat_at FROM host_task_leases WHERE task_id = ? AND active = 1').all(taskId)
    for (const row of rows) {
      // Only a process confirmed dead is safely reclaimable. A live process with
      // an expired heartbeat stays active and fails closed so a long operation
      // that is still running cannot be deleted concurrently.
      const processDead = !isProcessAlive(Number(row.pid))
      if (processDead) db.prepare('DELETE FROM host_task_leases WHERE token = ?').run(row.token)
    }
    return db.prepare('SELECT token, task_id, kind, pid, started_at, heartbeat_at FROM host_task_leases WHERE task_id = ? AND active = 1').all(taskId)
  }

  const startLease = (row, kind, leaseOptions = {}) => {
    const lease = {
      token: row.token,
      taskId: row.task_id,
      kind,
      released: false,
      heartbeatFailure: undefined,
      lostNotified: false,
    }
    const notifyLost = (error) => {
      if (lease.lostNotified) return
      lease.lostNotified = true
      try { leaseOptions.onLost?.(error) } catch { /* Preserve the lease failure. */ }
    }
    const heartbeat = setInterval(() => {
      if (lease.released || closed || lease.heartbeatFailure) return
      try {
        withTransaction((db) => {
          const updated = db.prepare('UPDATE host_task_leases SET heartbeat_at = ? WHERE token = ? AND task_id = ? AND kind = ? AND active = 1')
            .run(Date.now(), lease.token, lease.taskId, kind)
          if (!updated || Number(updated.changes) !== 1) throw new HostToolError('CONFLICT', 'Host task lease ownership was lost')
        })
      } catch (error) {
        lease.heartbeatFailure = error
        notifyLost(error)
      }
    }, hostTaskLeaseHeartbeatMs)
    heartbeat.unref?.()
    lease.heartbeat = heartbeat
    activeLeases.add(lease)
    lease.assertHeld = () => {
      if (lease.released) throw new HostToolError('CONFLICT', 'Host task lease is no longer active')
      if (lease.heartbeatFailure) {
        notifyLost(lease.heartbeatFailure)
        throw new HostToolError('CONFLICT', 'Host task lease heartbeat failed: ' + (lease.heartbeatFailure instanceof Error ? lease.heartbeatFailure.message : String(lease.heartbeatFailure)))
      }
      try {
        withTransaction((db) => {
          const row = db.prepare('SELECT token, task_id, kind FROM host_task_leases WHERE token = ? AND active = 1').get(lease.token)
          if (!row || row.task_id !== lease.taskId || row.kind !== kind) {
            throw new HostToolError('CONFLICT', 'Host task lease ownership changed; operation was refused')
          }
        })
      } catch (error) {
        notifyLost(error)
        throw error
      }
    }
    lease.release = () => {
      if (lease.released) return
      lease.released = true
      clearInterval(heartbeat)
      activeLeases.delete(lease)
      try {
        withTransaction((db) => {
          db.prepare('DELETE FROM host_task_leases WHERE token = ? AND task_id = ? AND kind = ?').run(lease.token, lease.taskId, kind)
        })
      } catch (error) {
        console.warn('[xxj-design] Failed to release host task lease: ' + (error instanceof Error ? error.message : String(error)))
      }
    }
    return lease
  }

  const acquireOperation = (taskId, leaseOptions = {}) => {
    if (!publicationTaskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    const token = randomUUID()
    const now = Date.now()
    withTransaction((db) => {
      const rows = readActiveRows(db, taskId, now)
      if (rows.some((row) => row.kind === 'deletion')) {
        throw new HostToolError('CONFLICT', 'Agent task deletion is in progress or requires recovery: ' + taskId)
      }
      db.prepare('INSERT INTO host_task_leases (token, task_id, kind, pid, started_at, heartbeat_at, active) VALUES (?, ?, ?, ?, ?, ?, 1)')
        .run(token, taskId, 'operation', process.pid, now, now)
    })
    return startLease({ token, task_id: taskId, kind: 'operation' }, 'operation', leaseOptions)
  }

  const acquireDeletion = (taskId, leaseOptions = {}) => {
    if (!publicationTaskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    const token = randomUUID()
    const now = Date.now()
    withTransaction((db) => {
      const rows = readActiveRows(db, taskId, now)
      if (rows.some((row) => row.kind === 'operation')) {
        throw new HostToolError('CONFLICT', 'Cannot delete agent task while an active task operation is in progress: ' + taskId)
      }
      if (rows.some((row) => row.kind === 'deletion')) {
        throw new HostToolError('CONFLICT', 'Agent task deletion is already in progress or requires recovery: ' + taskId)
      }
      db.prepare('INSERT INTO host_task_leases (token, task_id, kind, pid, started_at, heartbeat_at, active) VALUES (?, ?, ?, ?, ?, ?, 1)')
        .run(token, taskId, 'deletion', process.pid, now, now)
    })
    return startLease({ token, task_id: taskId, kind: 'deletion' }, 'deletion', leaseOptions)
  }

  const activeOperationCount = (taskId) => {
    if (!publicationTaskIdPattern.test(taskId)) return 0
    const now = Date.now()
    return withTransaction((db) => readActiveRows(db, taskId, now).filter((row) => row.kind === 'operation').length)
  }

  const hasActiveDeletion = (taskId) => {
    if (!publicationTaskIdPattern.test(taskId)) return false
    const now = Date.now()
    return withTransaction((db) => readActiveRows(db, taskId, now).some((row) => row.kind === 'deletion'))
  }

  const close = () => {
    if (closed) return
    closed = true
    for (const lease of activeLeases) {
      try { clearInterval(lease.heartbeat) } catch { /* best-effort */ }
    }
    activeLeases.clear()
    if (database) {
      const current = database
      database = undefined
      try { current.close() } catch { /* Preserve caller cleanup errors. */ }
    }
  }

  return Object.freeze({
    acquireOperation,
    acquireDeletion,
    activeOperationCount,
    hasActiveDeletion,
    close,
  })
}

function cloudBudgetRecordPath(stateDirectory, taskId) {
  const digest = createHmac('sha256', 'xxj-cloud-budget-task-path-v1').update(taskId).digest('hex')
  return join(stateDirectory, 'cloud-budget-' + digest + '.json')
}

function verifiedCloudBudgetRecord(path, canonicalStateDirectory, taskId, storageKey) {
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) return false
  const canonical = realpathSync.native(path)
  if (!sameResolvedPath(dirname(canonical), canonicalStateDirectory) || !isStrictDescendantPath(canonicalStateDirectory, canonical)) return false
  let envelope
  try {
    envelope = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return false
  }
  const payload = envelope?.payload
  if (!payload || payload.version !== 1 || payload.taskId !== taskId || !Array.isArray(payload.reservations)) return false
  const key = typeof storageKey === 'string' ? Buffer.from(storageKey, 'utf8') : storageKey instanceof Uint8Array ? Buffer.from(storageKey) : undefined
  if (!key || key.length < 32) return false
  const expected = createHmac('sha256', key).update(JSON.stringify(payload)).digest('hex')
  if (typeof envelope.mac !== 'string' || !/^[0-9a-f]{64}$/.test(envelope.mac)) return false
  const expectedBytes = Buffer.from(expected, 'hex')
  const actualBytes = Buffer.from(envelope.mac, 'hex')
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes)
}

function validatePublicationCleanupToken(token, directory, outputDirectory) {
  if (!token || typeof token !== 'object' || Array.isArray(token) || typeof token.path !== 'string' || typeof token.canonicalParent !== 'string' || typeof token.canonicalPath !== 'string') {
    throw new Error('Invalid production publication cleanup token; assets were preserved')
  }
  const tokenPath = resolve(token.path)
  const canonicalParent = resolve(token.canonicalParent)
  const canonicalPath = resolve(token.canonicalPath)
  if (tokenPath !== directory || !isStrictDescendantPath(realpathSync.native(outputDirectory), canonicalParent) || !isStrictDescendantPath(canonicalParent, canonicalPath)) {
    throw new Error('Production publication cleanup token has an unsafe path; assets were preserved')
  }
  for (const field of ['parentDevice', 'parentInode', 'device', 'inode']) {
    if (!Number.isInteger(token[field]) || token[field] < 0) {
      throw new Error('Production publication cleanup token has invalid identity metadata; assets were preserved')
    }
  }
  let actualParent
  try {
    actualParent = realpathSync.native(dirname(directory))
  } catch {
    throw new Error('Production publication cleanup parent is unavailable; assets were preserved')
  }
  if (actualParent !== canonicalParent) throw new Error('Production publication cleanup parent changed; assets were preserved')
  try {
    const info = lstatSync(directory)
    if (info.isSymbolicLink() || !info.isDirectory() || realpathSync.native(directory) !== canonicalPath) {
      throw new Error('Production publication cleanup target changed; assets were preserved')
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  return Object.freeze({
    path: tokenPath,
    canonicalParent,
    canonicalPath,
    parentDevice: token.parentDevice,
    parentInode: token.parentInode,
    device: token.device,
    inode: token.inode,
  })
}

function validatePublicationReceipt(receipt, outputDirectory, taskId) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw new Error('Invalid production publication receipt')
  if (receipt.version !== 1) throw new Error('Unsupported production publication receipt version')
  if (!publicationTaskIdPattern.test(taskId) || receipt.taskId !== taskId) throw new Error('Production publication receipt task id mismatch')
  const productionAttempt = receipt.productionAttempt
  if (productionAttempt !== undefined && (!Number.isSafeInteger(productionAttempt) || productionAttempt < 1)) {
    throw new Error('Production publication receipt has an invalid production attempt')
  }
  const legacyAssetsDirectory = resolve(outputDirectory, 'production', 'assets')
  const taskAssetsDirectory = resolve(outputDirectory, 'production', taskId, 'assets')
  const allowedDirectories = [legacyAssetsDirectory, taskAssetsDirectory]
  if (productionAttempt !== undefined && productionAttempt >= 2) {
    allowedDirectories.push(resolve(outputDirectory, 'production', taskId, 'attempts', String(productionAttempt), 'assets'))
  }
  if (typeof receipt.directory !== 'string' || !allowedDirectories.includes(resolve(receipt.directory))) {
    throw new Error('Production publication receipt has an unsafe asset directory')
  }
  const finalAssetsDirectory = resolve(receipt.directory)
  if (productionAttempt !== undefined && productionAttempt >= 2) {
    const attemptAssetsDirectory = resolve(outputDirectory, 'production', taskId, 'attempts', String(productionAttempt), 'assets')
    if (finalAssetsDirectory !== attemptAssetsDirectory) throw new Error('Production publication receipt attempt directory mismatch')
  }
  if (!Array.isArray(receipt.assets) || receipt.assets.length === 0) throw new Error('Production publication receipt has no assets')
  const assetIds = new Set()
  const assets = receipt.assets.map((asset) => {
    if (!asset || typeof asset !== 'object' || typeof asset.assetId !== 'string' || !asset.assetId || assetIds.has(asset.assetId)) {
      throw new Error('Production publication receipt has an invalid asset id')
    }
    if (typeof asset.hash !== 'string' || !publicationAssetHashPattern.test(asset.hash)) {
      throw new Error('Production publication receipt has an invalid asset hash')
    }
    if (typeof asset.path !== 'string') throw new Error('Production publication receipt has an invalid asset path')
    const assetPath = resolve(asset.path)
    if (dirname(assetPath) !== finalAssetsDirectory) throw new Error('Production publication receipt has an unsafe asset path')
    assetIds.add(asset.assetId)
    return { ...asset, assetId: asset.assetId, hash: asset.hash, path: assetPath }
  })
  const validated = { version: 1, taskId, directory: finalAssetsDirectory, assets }
  if (productionAttempt !== undefined) validated.productionAttempt = productionAttempt
  if (receipt.cleanupToken !== undefined) {
    validated.cleanupToken = validatePublicationCleanupToken(receipt.cleanupToken, finalAssetsDirectory, outputDirectory)
  }
  return validated
}

function publicationMatchesCommittedState(receipt, state) {
  if (!state.productionRun) return false
  const expectedAttempt = state.productionRun.attempt
  if (!Number.isInteger(expectedAttempt) || expectedAttempt < 1) return false
  if (state.productionAttempt !== undefined && state.productionAttempt !== expectedAttempt) return false
  if ((receipt.productionAttempt ?? (expectedAttempt === 1 ? 1 : undefined)) !== expectedAttempt) return false
  const savedAssets = new Map(state.assets.map((asset) => [asset.assetId, asset]))
  return receipt.assets.every((asset) => {
    const saved = savedAssets.get(asset.assetId)
    return saved?.hash === asset.hash && saved.path === asset.path
  })
}

function createPublicationReceipt(record, stateDirectory, outputDirectory, rollbackPublishedAssets, pendingPublications, store, publicationFiles, ensureCurrentSchema) {
  const validated = validatePublicationReceipt(record, outputDirectory, record.taskId)
  let published = true
  const receipt = {
    assets: validated.assets,
    ...(validated.productionAttempt !== undefined ? { productionAttempt: validated.productionAttempt } : {}),
    warnings: Array.isArray(record.warnings) ? record.warnings : [],
    rollback: async (guard) => {
      if (!published) return
      validatePublicationReceipt(validated, outputDirectory, validated.taskId)
      let statusKnown = false
      try {
        const rollbackWithState = async (state) => {
          statusKnown = true
          if (guard?.expectedRevision !== undefined && (state.revision !== guard.expectedRevision || state.phase !== guard.expectedPhase)) {
            throw new Error('Production publication rollback state changed; receipt and assets were preserved')
          }
          const currentAttempt = state.productionRun?.attempt ?? state.productionAttempt
          if (!Number.isInteger(currentAttempt) || currentAttempt < 1) {
            throw new Error('Production publication rollback requires a persisted production attempt; receipt and assets were preserved')
          }
          if (state.productionRun && state.productionRun.attempt !== state.productionAttempt) {
            throw new Error('Production publication rollback requires a consistent persisted production attempt; receipt and assets were preserved')
          }
          if ((validated.productionAttempt ?? (currentAttempt === 1 ? 1 : undefined)) !== currentAttempt) {
            if ((validated.productionAttempt ?? (currentAttempt === 1 ? 1 : undefined)) < currentAttempt) {
              throw new Error('Production publication receipt belongs to an earlier attempt; receipt and assets were preserved')
            }
            throw new Error('Production publication receipt belongs to a later attempt; receipt and assets were preserved')
          }
          if (state.productionRun || state.phase === 'completed') {
            if (!publicationMatchesCommittedState(validated, state)) {
              throw new Error('Production publication commit status is unknown; receipt and assets were preserved')
            }
            removePublicationReceipt(validated, stateDirectory, publicationFiles)
            published = false
            if (pendingPublications.get(validated.taskId) === receipt) pendingPublications.delete(validated.taskId)
            return
          }
          const legacyAssetsDirectory = resolve(outputDirectory, 'production', 'assets')
          if (validated.directory === legacyAssetsDirectory) {
            throw new Error('Legacy shared production publication rollback was refused; assets and receipt were preserved for manual recovery')
          }
          assertPublicationReceiptRemovable(validated, stateDirectory, publicationFiles)
          await rollbackPublishedAssets(validated.directory, validated.cleanupToken)
          removePublicationReceipt(validated, stateDirectory, publicationFiles)
          published = false
          if (pendingPublications.get(validated.taskId) === receipt) pendingPublications.delete(validated.taskId)
        }
        if (guard?.state) {
          if (guard.state.taskId !== validated.taskId) throw new Error('Production rollback lease belongs to a different task')
          await rollbackWithState(guard.state)
        } else {
          await ensureCurrentSchema?.(validated.taskId)
          await store.withTaskLease(validated.taskId, rollbackWithState)
        }
      } catch (error) {
        if (!statusKnown) {
          throw new AggregateError([error], 'Production publication commit status is unknown; receipt and assets were preserved')
        }
        throw error
      }
    },
    commit: () => {
      if (!published) return
      removePublicationReceipt(validated, stateDirectory, publicationFiles)
      published = false
      if (pendingPublications.get(validated.taskId) === receipt) pendingPublications.delete(validated.taskId)
    },
  }
  return receipt
}

function writePublicationReceipt(receipt, stateDirectory, publicationFiles) {
  let directoryToken = publicationFiles.directoryToken
  if (directoryToken !== undefined) assertPendingPublicationDirectoryToken(directoryToken)
  else {
    directoryToken = ensurePendingPublicationDirectory(stateDirectory)
    publicationFiles.directoryToken = directoryToken
  }
  const receiptPath = publicationReceiptPath(stateDirectory, receipt.taskId)
  assertPendingPublicationFileAbsent(receiptPath, directoryToken)
  const temporaryPath = receiptPath + '.' + randomUUID() + '.tmp'
  const contents = JSON.stringify(receipt, null, 2) + '\n'
  let temporaryToken
  let renamed = false
  try {
    temporaryToken = createPendingPublicationFile(temporaryPath, directoryToken, contents)
    assertPendingPublicationFileAbsent(receiptPath, directoryToken)
    renameSync(temporaryPath, receiptPath)
    renamed = true
    const finalToken = {
      ...temporaryToken,
      path: receiptPath,
      canonicalPath: join(directoryToken.canonicalPath, basename(receiptPath)),
    }
    publicationFiles.receiptIdentities.set(receipt.taskId, finalToken)
    assertPendingPublicationFileToken(finalToken, directoryToken)
    return receiptPath
  } catch (error) {
    if (!renamed && temporaryToken !== undefined) {
      try {
        removePendingPublicationFile(temporaryPath, temporaryToken, directoryToken)
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Production publication receipt write failed and temporary cleanup failed')
      }
    }
    throw error
  }
}

function assertPublicationReceiptRemovable(receipt, stateDirectory, publicationFiles) {
  const directoryToken = publicationFiles.directoryToken
  const token = publicationFiles.receiptIdentities.get(receipt.taskId)
  if (directoryToken === undefined || token === undefined) {
    throw new Error('Production publication receipt identity is unavailable; receipt and assets were preserved')
  }
  assertPendingPublicationFileToken(token, directoryToken)
}

function removePublicationReceipt(receipt, stateDirectory, publicationFiles) {
  assertPublicationReceiptRemovable(receipt, stateDirectory, publicationFiles)
  removePendingPublicationFile(publicationReceiptPath(stateDirectory, receipt.taskId), publicationFiles.receiptIdentities.get(receipt.taskId), publicationFiles.directoryToken)
  publicationFiles.receiptIdentities.delete(receipt.taskId)
}

function loadPendingPublications(stateDirectory, outputDirectory, rollbackPublishedAssets, store, publicationFiles, ensureCurrentSchema) {
  const pendingPublications = new Map()
  const directoryToken = inspectPendingPublicationDirectory(stateDirectory)
  if (directoryToken === undefined) return pendingPublications
  publicationFiles.directoryToken = directoryToken
  assertPendingPublicationDirectoryToken(directoryToken)
  const entries = readdirSync(directoryToken.path, { withFileTypes: true })
  assertPendingPublicationDirectoryToken(directoryToken)
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Pending publication receipt must be a regular file: ' + entry.name)
    const taskId = entry.name.slice(0, -'.json'.length)
    const receiptPath = publicationReceiptPath(stateDirectory, taskId)
    let receipt
    let token
    try {
      const loaded = readPendingPublicationFile(receiptPath, directoryToken)
      token = loaded.token
      receipt = JSON.parse(loaded.text)
    } catch (error) {
      throw new AggregateError([error], 'Invalid production publication receipt: ' + entry.name)
    }
    validatePublicationReceipt(receipt, outputDirectory, taskId)
    publicationFiles.receiptIdentities.set(taskId, token)
    const durableReceipt = createPublicationReceipt(receipt, stateDirectory, outputDirectory, rollbackPublishedAssets, pendingPublications, store, publicationFiles, ensureCurrentSchema)
    pendingPublications.set(taskId, durableReceipt)
  }
  return pendingPublications
}

function assertRealDirectoryChainSync(path, label, allowMissing = false) {
  let current = resolve(path)
  let foundExisting = false
  let canonicalExisting
  while (true) {
    let info
    try {
      info = lstatSync(current)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      if (!allowMissing) throw error
    }
    if (info !== undefined) {
      if (info.isSymbolicLink()) throw new Error(label + ' must not pass through a symbolic link or junction')
      if (!info.isDirectory()) throw new Error(label + ' must be a real directory')
      const canonicalCurrent = realpathSync.native(current)
      if (canonicalExisting === undefined) canonicalExisting = canonicalCurrent
      if (relative(current, canonicalCurrent) !== '') {
        throw new Error(label + ' must not pass through a symbolic link or junction')
      }
      foundExisting = true
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  if (!foundExisting) throw new Error(label + ' must resolve to an existing directory')
  return canonicalExisting
}

function resolveConfig(config = {}) {
  const dataRoot = join(homedir(), '.dsh', 'data', 'dsh-xxj-design-host')
  const libraryRoot = dirname(fileURLToPath(import.meta.resolve('dsh-xxj-design/package.json')))
  const stateDirectory = resolve(config.stateDirectory || join(dataRoot, 'state'))
  const outputDirectory = resolve(config.outputDirectory || join(dataRoot, 'output'))
  const packageDirectory = resolve(config.packageDirectory || join(dataRoot, 'packages'))
  const learningDatabasePath = resolve(config.learningDatabasePath || join(stateDirectory, 'agent-learning.sqlite'))
  assertRealDirectoryChainSync(dirname(packageDirectory), 'Agent package directory parent', true)
  try {
    lstatSync(packageDirectory)
    assertRealDirectoryChainSync(packageDirectory, 'Agent package directory')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  mkdirSync(packageDirectory, { recursive: true })
  assertRealDirectoryChainSync(packageDirectory, 'Agent package directory')
  assertRealDirectoryChainSync(stateDirectory, 'Agent state directory', true)
  assertRealDirectoryChainSync(outputDirectory, 'Agent output directory', true)
  mkdirSync(stateDirectory, { recursive: true })
  assertRealDirectoryChainSync(stateDirectory, 'Agent state directory')
  mkdirSync(outputDirectory, { recursive: true })
  assertRealDirectoryChainSync(outputDirectory, 'Agent output directory')
  const allowedSourceRoots = (config.allowedSourceRoots || []).map((value) => resolve(value))
  if (allowedSourceRoots.length === 0) allowedSourceRoots.push(join(libraryRoot, 'fixtures'))
  return {
    stateDirectory,
    outputDirectory,
    packageDirectory,
    learningDatabasePath,
    workflowPath: resolve(config.workflowPath || join(libraryRoot, 'workflows', 'comfyui', 'xxj-authored-scene-20261208.json')),
    sceneWorkflowPath: resolve(config.sceneWorkflowPath || join(libraryRoot, 'workflows', 'comfyui', 'xxj-authored-scene-20261208.json')),
    qwenWorkflowPath: resolve(config.qwenWorkflowPath || join(libraryRoot, 'workflows', 'comfyui', 'qwen-image-2.1-direct-v1.json')),
    comfyBaseUrl: config.comfyBaseUrl || 'http://127.0.0.1:8188',
    categoryProfile: getCategoryProfile(config.categoryId || 'general/accessory'),
    storageKey: ensureStorageKey(stateDirectory, config.internalStorageKey || config.storageKey),
    allowedSourceRoots,
    createAgentDirectoryCleanupToken: config.createAgentDirectoryCleanupToken || createAgentDirectoryCleanupToken,
    cleanupPublishedStaging: config.cleanupPublishedStaging || ((directory, cleanupToken) => {
      if (!cleanupToken) throw new Error('Production staging cleanup token is unavailable; staging was preserved')
      return safelyRemoveAgentDirectory(directory, cleanupToken, { allowMissing: true, label: 'Production staging directory' })
    }),
    rollbackPublishedAssets: config.rollbackPublishedAssets || ((directory, cleanupToken) => {
      if (!cleanupToken) throw new Error('Production publication cleanup token is unavailable; assets were preserved')
      return safelyRemoveAgentDirectory(directory, cleanupToken, { allowMissing: true, label: 'Production assets directory' })
    }),
    ensureNativeTaskProvenance: config.ensureNativeTaskProvenance,
    requireDelivery: config.requireDelivery ?? false,
    productUnderstandingMode: config.productUnderstandingMode === 'dsh-llm' ? 'dsh-llm' : 'native-session',
    getGuiService: config.getGuiService,
  }
}

function sanitizeServiceUrl(value) {
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    return url.toString()
  } catch {
    return '[invalid-url]'
  }
}

function wrapTool(name, description, parameters, timeoutMs, tool, options = {}) {
  const { beforeExecute, transform, render, taskOperations } = options
  return {
    name,
    description,
    parameters,
    timeoutMs,
    isConcurrencySafe: () => false,
    output: {
      schema: tool.output?.schema ?? outputSchema,
      render: render ?? tool.output?.render ?? ((_args, value) => renderToolOutput(value)),
    },
    finalizeContent: finalizeToolContent,
    execute: async (args, exec = {}) => {
      if (exec.signal?.aborted) {
        const error = new Error(name + ' was cancelled before execution')
        error.name = 'AbortError'
        throw error
      }
      const taskId = typeof args?.taskId === 'string' && publicationTaskIdPattern.test(args.taskId) ? args.taskId : undefined
      let operationLease
      let operationSignal = exec.signal
      let leaseController
      let abortListener
      let leaseLostError
      try {
        if (taskOperations && options.trackTaskOperation !== false && taskId) {
          leaseController = new AbortController()
          const abortFromParent = () => leaseController.abort(exec.signal?.reason)
          if (exec.signal) {
            if (exec.signal.aborted) leaseController.abort(exec.signal.reason)
            else exec.signal.addEventListener('abort', abortFromParent, { once: true })
          }
          abortListener = () => {
            if (exec.signal) exec.signal.removeEventListener('abort', abortFromParent)
          }
          operationLease = taskOperations.acquire(taskId, {
            onLost: (error) => {
              if (leaseLostError) return
              leaseLostError = new HostToolError('CONFLICT', 'Task operation lease was lost before commit; operation was refused')
              if (error instanceof Error) leaseLostError.cause = error
              if (!leaseController.signal.aborted) leaseController.abort(leaseLostError)
            },
          })
          operationSignal = leaseController.signal
        }
        const throwIfLeaseLost = () => {
          if (leaseLostError) throw leaseLostError
          if (operationLease) operationLease.assertHeld()
        }
        return await executionContext.run({ signal: operationSignal, agent: exec.agent }, async () => {
          const operationExec = operationSignal && operationSignal !== exec.signal ? { ...exec, signal: operationSignal } : exec
          throwIfLeaseLost()
          const prepared = beforeExecute ? await beforeExecute(args, operationExec) : { args }
          throwIfLeaseLost()
          if (exec.signal?.aborted) {
            const error = new Error(name + ' was cancelled before the operation could commit')
            error.name = 'AbortError'
            throw error
          }
          throwIfLeaseLost()
          const toolContext = prepared.toolContext && typeof prepared.toolContext === 'object' ? prepared.toolContext : {}
          const value = prepared.persisted ?? await tool.execute(prepared.args, { ...toolContext, signal: operationSignal, ...(exec.agent !== undefined ? { agent: exec.agent } : {}) })
          // A long operation whose cross-process lease was lost must never report
          // a committed result. Its AbortSignal was aborted on heartbeat loss so
          // cooperative state commits fail closed before saving.
          throwIfLeaseLost()
          // Cancellation is cooperative inside the operation. Once it returns,
          // report its real outcome instead of relabelling a committed result as
          // aborted merely because the caller's signal fired during the commit.
          return transform ? transform(value, prepared.args, exec, prepared) : value
        })
      } finally {
        try {
          operationLease?.release()
        } finally {
          abortListener?.()
        }
      }
    },
  }
}

function canonicalOfferedChoice(returnedLabel, choices) {
  if (choices.includes(returnedLabel)) return returnedLabel
  const suffix = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i
  const matches = choices.filter((choice) => choice.replace(suffix, '') === returnedLabel)
  return matches.length === 1 ? matches[0] : undefined
}

/** Renders the answers a real user gave into the id -> text map the state machine stores. */
function expectedAnswersFromAsk(userAnswers) {
  const answers = {}
  for (const answer of userAnswers) {
    if (typeof answer.id !== 'string' || !answer.id) continue
    const value = answer.custom !== undefined && answer.custom.trim() ? answer.custom : answer.selected.join('、')
    if (value.trim()) Object.defineProperty(answers, answer.id, { value, enumerable: true, configurable: true, writable: true })
  }
  return answers
}

/**
 * Rejects a submission that does not reproduce the answers returned by
 * ask_agent_user_once. Without this a model can invent user answers (for example
 * "未知，不作材质声明") and skip asking anyone.
 */
function checkSubmittedAnswersMatchAsk(pendingUserAnswers, args) {
  const pending = pendingUserAnswers.get(args.taskId)
  if (!pending) {
    throw new Error('submit_agent_user_answers requires a prior ask_agent_user_once for this task; answers must come from the user')
  }
  if (pending.taskId !== undefined && pending.taskId !== args.taskId) {
    throw new Error('submit_agent_user_answers must answer the questions asked for this task')
  }
  if (args.expectedRevision !== pending.expectedRevision) {
    throw new Error('submit_agent_user_answers must answer the questions asked at revision ' + pending.askedRevision)
  }
  const expected = pending.answers
  const submitted = args.answers ?? {}
  const expectedKeys = Object.keys(expected).sort()
  const submittedKeys = Object.keys(submitted).sort()
  if (expectedKeys.length !== submittedKeys.length || expectedKeys.some((key, index) => key !== submittedKeys[index])) {
    throw new Error('answers must cover exactly the questions that were asked: ' + expectedKeys.join(', '))
  }
  for (const key of expectedKeys) {
    const submittedValue = Object.hasOwn(submitted, key) && typeof submitted[key] === 'string' ? submitted[key].trim() : undefined
    const expectedValue = Object.hasOwn(expected, key) && typeof expected[key] === 'string' ? expected[key] : undefined
    if (expectedValue === undefined || submittedValue !== expectedValue.trim()) {
      throw new Error('answer for ' + key + ' must be exactly the value the user provided: ' + expectedValue)
    }
  }
  return { args, pending }
}

function assertNotCancelled(signal, error) {
  signal?.throwIfAborted()
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'ABORTED') throw error
}

function plannedSpecs(facts, profile, direction) {
  return planAssets(facts, profile, {
    mainCount: 1,
    detailCount: 0,
    includeWhiteBackground: false,
    preferredStyleDirectionId: direction,
  })
}

/**
 * Qwen direct-image prompt writing attaches the selected source image to the
 * current session model. Verify the source id/hash against the signed task and
 * selected delivery item before any model invocation, and bind authorization to
 * that exact task/source pair. Never fall back to another source.
 */
async function verifyQwenVisionSource({ persisted, context, facts, spec, source }) {
  if (persisted.taskId !== context.taskId) {
    throw new HostToolError('AUTHORIZATION_REQUIRED', 'Qwen vision authorization is not bound to the current task')
  }
  const authorization = persisted.requirements?.authorization
  if (authorization?.privacyAcknowledged !== true) {
    throw new HostToolError('AUTHORIZATION_REQUIRED', 'Qwen visual prompt writing requires current-session image processing authorization for this task and source')
  }
  const selectedSourceId = spec.sourceImageId
  if (typeof selectedSourceId !== 'string' || selectedSourceId.trim().length === 0 || selectedSourceId !== selectedSourceId.trim()) {
    throw new HostToolError('ATTACHMENT_ERROR', 'Qwen selected item has no verified source image id')
  }
  const signedGroup = (persisted.groups ?? []).find((item) => item.productId === facts.productId)
  const taskGroup = (context.groups ?? []).find((item) => item.productId === facts.productId)
  if (!signedGroup || !taskGroup
    || !signedGroup.sourceImageIds.includes(selectedSourceId)
    || !taskGroup.sourceImageIds.includes(selectedSourceId)) {
    throw new HostToolError('ATTACHMENT_ERROR', 'Qwen selected item source image is not part of the signed product group')
  }
  const signed = (persisted.sourceImages ?? []).find((image) => image.id === selectedSourceId)
  const taskSource = (context.sourceImages ?? []).find((image) => image.id === selectedSourceId)
  if (!signed || !taskSource || signed.path !== taskSource.path || signed.hash !== taskSource.hash) {
    throw new HostToolError('ATTACHMENT_ERROR', 'Qwen vision source image does not match the signed task source id/hash')
  }
  const analysisSources = (facts.sourceImages ?? []).filter((image) => image.id === selectedSourceId)
  if (analysisSources.length !== 1 || !source || source.id !== selectedSourceId
    || analysisSources[0].path !== signed.path || analysisSources[0].hash !== signed.hash
    || source.path !== signed.path || source.hash !== signed.hash) {
    throw new HostToolError('ATTACHMENT_ERROR', 'Qwen vision source image does not match the selected item source; no fallback source is allowed')
  }
  try {
    await readVerifiedImage({ id: signed.id, path: signed.path, hash: signed.hash })
  } catch (error) {
    throw new HostToolError('ATTACHMENT_ERROR', 'Qwen vision source image failed verified-image checks (size, magic or hash): ' + (error instanceof Error ? error.message : String(error)))
  }
  return {
    source: { ...taskSource },
    authorization: {
      taskId: persisted.taskId,
      sourceImageId: signed.id,
      sourceHash: signed.hash,
      privacyAcknowledged: true,
    },
  }
}

export function createAgentHostTools(ctx, config = {}) {
  const resolved = resolveConfig(config)
  const imageRuntimeLease = retainImageRuntime({ dataRoot: config.imageRuntimeDirectory })
  const learningStore = openEphemeralLearningStore({ databasePath: resolved.learningDatabasePath })
  const anchor = new FileAgentTaskStateAnchor({ directory: resolved.stateDirectory })
  const store = new FileAgentTaskStateStore({
    directory: resolved.stateDirectory,
    storageKey: resolved.storageKey,
    anchor,
    learningStore,
  })
  const cloudBudget = createTaskCloudBudget({ store, stateDirectory: resolved.stateDirectory, storageKey: resolved.storageKey })
  const taskLeaseStore = createHostTaskLeaseStore(resolved.stateDirectory)
  const understanding = resolved.productUnderstandingMode === 'dsh-llm'
    && typeof ctx.llm?.prepareCall === 'function' && typeof ctx.attachments?.saveImage === 'function'
    ? createDshProductUnderstandingAdapter(ctx)
    : undefined
  const grouping = resolved.productUnderstandingMode === 'dsh-llm'
    && typeof ctx.llm?.prepareCall === 'function' && typeof ctx.attachments?.saveImage === 'function'
    ? createDshProductGroupingAdapter(ctx)
    : undefined
  let closed = false
  let closePromise
  const close = () => {
    if (closePromise) return closePromise
    closePromise = (async () => {
      if (closed) return
      closed = true
      const cleanupErrors = []
      try { taskLeaseStore.close() } catch (error) { cleanupErrors.push(error) }
      try { learningStore.close() } catch (error) { cleanupErrors.push(error) }
      try { anchor.close() } catch (error) { cleanupErrors.push(error) }
      try { await releaseImageRuntime(imageRuntimeLease) } catch (error) { cleanupErrors.push(error) }
      if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, 'Agent host resources disposal failed')
    })()
    return closePromise
  }
  try {
  const ensureCurrentSchema = async (taskId) => {
    const schemaVersion = await store.schemaVersion(taskId)
    if (schemaVersion === 12) return store.migrateV12Task(taskId)
    if (schemaVersion === 13) return store.migrateV13Task(taskId)
    return undefined
  }
  const loadTaskForTool = async (taskId) => {
    await ensureCurrentSchema(taskId)
    return store.load(taskId)
  }
  const publicationFiles = { directoryToken: undefined, receiptIdentities: new Map() }
  const appearanceLedgerPath = join(resolved.outputDirectory, 'appearance-ledger.jsonl')
  const pendingPublications = loadPendingPublications(resolved.stateDirectory, resolved.outputDirectory, resolved.rollbackPublishedAssets, store, publicationFiles, ensureCurrentSchema)
  const outputCanonicalDirectory = realpathSync.native(resolved.outputDirectory)
  const outputRootInfo = lstatSync(resolved.outputDirectory)
  if (outputRootInfo.isSymbolicLink() || !outputRootInfo.isDirectory()) throw new Error('Agent output directory must be a real directory')
  const assertOutputRootUnchanged = () => {
    const canonicalDirectory = assertRealDirectoryChainSync(resolved.outputDirectory, 'Agent output directory')
    if (canonicalDirectory !== outputCanonicalDirectory) throw new Error('Agent output directory changed before production staging creation')
    const current = lstatSync(resolved.outputDirectory)
    if (current.isSymbolicLink() || !current.isDirectory() || current.dev !== outputRootInfo.dev || current.ino !== outputRootInfo.ino) {
      throw new Error('Agent output directory identity changed before production staging creation')
    }
  }
  const stagingCleanupTokens = new Map()
  const stagingOwnershipFiles = { directoryToken: undefined, receiptIdentities: new Map() }
  const stagingOwnershipReceipts = new Map()
  const removeStagingDirectory = async (directory, cleanupToken = stagingCleanupTokens.get(directory)) => {
    if (!cleanupToken) throw new Error('Production staging cleanup token is unavailable; staging was preserved')
    await safelyRemoveAgentDirectory(directory, cleanupToken, { allowMissing: true, label: 'Production staging directory' })
    const receipt = stagingOwnershipReceipts.get(directory)
    if (receipt) {
      await removeProductionStagingOwnershipReceipt(receipt, stagingOwnershipFiles)
      if (stagingOwnershipReceipts.get(directory) === receipt) stagingOwnershipReceipts.delete(directory)
    }
    if (stagingCleanupTokens.get(directory) === cleanupToken) stagingCleanupTokens.delete(directory)
  }
  const executionProvider = (outputDir, executionSettings) => opaqueProvider(new ComfyProvider({
    baseUrl: executionSettings?.comfyBaseUrl || resolved.comfyBaseUrl,
    workflowPath: executionSettings?.workflowPath || resolved.workflowPath,
    sceneWorkflowPath: executionSettings?.sceneWorkflowPath || resolved.sceneWorkflowPath,
    qwenWorkflowPath: resolved.qwenWorkflowPath,
    workflow: executionSettings?.workflow,
    outputDir,
    requestTimeoutMs: 60_000,
    pollIntervalMs: 1_000,
    pollTimeoutMs: 600_000,
    verifyWorkflowObjects: true,
  }))
  const sampleProvider = {
    id: 'comfyui',
    capabilities: { referenceImages: true, imageToImage: true, maskInpaint: true, textRendering: false, maxBatch: 1, supportedRatios: ['1:1', '4:5', '3:4', '16:9', '9:16'], localOnly: true, costPerImage: 0 },
    healthcheck: async (context) => {
      const settings = context?.workflow
        ? { workflow: context.workflow, workflowPath: context.workflowPath || resolved.workflowPath, comfyBaseUrl: context.comfyBaseUrl || resolved.comfyBaseUrl }
        : resolved.getGuiService ? await resolved.getGuiService().getExecutionSettings() : undefined
      return executionProvider(join(resolved.outputDirectory, 'samples'), settings).healthcheck(context)
    },
    generate: async (request, context) => {
      const settings = context.workflow
        ? { workflow: context.workflow, workflowPath: context.workflowPath || resolved.workflowPath, comfyBaseUrl: context.comfyBaseUrl || resolved.comfyBaseUrl }
        : resolved.getGuiService ? await resolved.getGuiService().getExecutionSettings() : undefined
      return executionProvider(join(resolved.outputDirectory, 'samples'), settings).generate(request, context)
    },
  }
  const createProductionProvider = (outputDir, executionSettings) => executionProvider(outputDir, executionSettings)
  const analyzer = async (context) => {
    if (context.learningContext?.preferredStyleDirectionId && context.learningContext.sourceEventIds.length === 0) {
      throw new Error('Agent learning preference is missing its source event identity')
    }
    const state = await loadTaskForTool(context.taskId)
    for (const question of state.blockingQuestions) {
      if (question.required && !state.answers[question.id] && question.answer === undefined) {
        throw new Error('Required user answer missing before analysis: ' + question.id)
      }
    }
    const analyses = []
    for (const group of context.groups) {
      const sources = context.sourceImages.filter((image) => group.sourceImageIds.includes(image.id))
      const primary = sources.find((image) => image.id === group.primaryImageId) || sources[0]
      if (!primary) throw new Error('Product group has no source image: ' + group.productId)
      const local = await analyzeProductImage({ imagePath: primary.path, productId: group.productId })
      const facts = toProductFacts(local, group.productId)
      analyses.push({
        ...facts,
        sourceImages: sources.map((image) => ({ ...image })),
        facts: facts.facts.map((fact) => ({
          ...fact,
          evidenceRefs: fact.evidenceRefs.map((ref) => ref === 'source:' + local.sourceImage.id ? 'source:' + primary.id : ref),
        })),
      })
    }
    return analyses
  }
  const produce = async (context, polishRun) => {
    const persisted = await loadTaskForTool(context.taskId)
    const productionAttempt = assertHostProductionAttempt(context, persisted)
    const signal = executionContext.getStore()?.signal
    const sessionAgent = executionContext.getStore()?.agent
    const guiService = resolved.getGuiService ? resolved.getGuiService() : undefined
    const executionSettings = guiService ? await guiService.getExecutionSettings() : undefined
    assertOutputRootUnchanged()
    const stagingRunId = polishRun.stagingRunId ?? randomUUID()
    const stagingPrefix = productionStagingDirectoryPrefix + context.taskId + '-' + productionAttempt + '-' + stagingRunId + '-'
    const stagingDirectory = polishRun.stagingDirectory ?? mkdtempSync(join(resolved.outputDirectory, stagingPrefix))
    if (!polishRun.stagingDirectory) {
      polishRun.stagingDirectory = stagingDirectory
      polishRun.stagingRunId = stagingRunId
    }
    const assets = []
    const routes = []
    let stagingToken = stagingCleanupTokens.get(stagingDirectory)
    try {
      if (!stagingToken) {
        stagingToken = await resolved.createAgentDirectoryCleanupToken(stagingDirectory, outputCanonicalDirectory, 'Production staging directory')
        stagingCleanupTokens.set(stagingDirectory, stagingToken)
      }
      if (!stagingOwnershipReceipts.has(stagingDirectory)) {
        const receipt = await writeProductionStagingOwnershipReceipt({
          kind: productionStagingOwnershipKind,
          version: 1,
          taskId: context.taskId,
          productionAttempt,
          runId: stagingRunId,
          ownerPid: process.pid,
          ownerToken: randomUUID(),
          stateRevision: persisted.revision,
          createdAt: new Date().toISOString(),
          outputRoot: {
            path: resolve(resolved.outputDirectory),
            canonicalPath: outputCanonicalDirectory,
            device: outputRootInfo.dev,
            inode: outputRootInfo.ino,
          },
          stateRoot: {
            path: resolve(resolved.stateDirectory),
            canonicalPath: realpathSync.native(resolved.stateDirectory),
            device: lstatSync(resolved.stateDirectory).dev,
            inode: lstatSync(resolved.stateDirectory).ino,
          },
          ownershipDirectory: (() => {
            const ownershipToken = ensureProductionStagingOwnershipDirectory(resolved.stateDirectory, stagingOwnershipFiles)
            return {
              path: resolve(ownershipToken.path),
              canonicalPath: ownershipToken.canonicalPath,
              parentDevice: ownershipToken.parentDevice,
              parentInode: ownershipToken.parentInode,
              device: ownershipToken.device,
              inode: ownershipToken.inode,
            }
          })(),
          directoryToken: stagingToken,
        }, resolved.stateDirectory, resolved.outputDirectory, resolved.storageKey, stagingOwnershipFiles)
        stagingOwnershipReceipts.set(stagingDirectory, receipt)
      }
      const productionProvider = createProductionProvider(stagingDirectory, executionSettings)
      let cloudProvider
      let cloudConstructionFailure = false
      // The user's own authorization decides whether a cloud provider may be used at all:
      // execution settings alone must not spend money the user did not allow.
      const authorization = persisted.requirements?.authorization
      const cloudAuthorized = authorization?.cloudProcessing === true && Number(authorization?.budgetCny) > 0
      const cloudRequested = executionSettings?.mode === 'mixed'
      if (cloudRequested && !cloudAuthorized) {
        console.warn('[xxj-design] mixed mode requested but requirements authorize no cloud processing or budget; using the local ComfyUI only')
      }
      if (cloudRequested && cloudAuthorized) {
        try {
          assertNotCancelled(signal)
          cloudProvider = await guiService.createCloudProvider(join(stagingDirectory, 'assets'))
          assertNotCancelled(signal)
        } catch (error) {
          assertNotCancelled(signal, error)
          if (executionSettings.fallbackPolicy !== 'local') throw error
          cloudConstructionFailure = true
        }
      }
      for (const facts of context.productAnalyses) {
        assertNotCancelled(signal)
        const direction = context.selectedDirections[facts.productId]
        if (!direction || direction.status !== 'selected' || !direction.candidateId) {
          throw new Error('Production requires a selected verified direction: ' + facts.productId)
        }
        const planned = context.delivery?.products.find((product) => product.productId === facts.productId)
        if (planned && planned.directionId !== direction.candidateId) throw new Error('Production direction does not match the signed delivery plan: ' + facts.productId)
        const plannedItems = planned?.imagePlan.items.map(({ slotId: _slotId, sequence: _sequence, ...spec }) => spec)
          ?? plannedSpecs(facts, context.categoryProfile, direction.candidateId)
        for (const spec of plannedItems) {
          assertNotCancelled(signal)
          if (polishRun.only && !polishRun.only.has(spec.id)) continue
          const effectiveWorkflowId = spec.workflowId ?? (spec.processingRoute ? undefined : executionSettings?.workflowId)
          const assetSpec = !spec.workflowId && effectiveWorkflowId
            ? { ...spec, workflowId: effectiveWorkflowId }
            : spec
          assertAssetProcessingRoute(assetSpec, effectiveWorkflowId)
          const qwenDirect = assetSpec.role !== 'white-background'
            && (assetSpec.processingRoute === 'direct-reference-image' || isQwenImageDirectWorkflow(assetSpec.workflowId))
          let source = facts.sourceImages.find((image) => image.id === assetSpec.sourceImageId)
          if (!planned && !source && !qwenDirect) source = facts.sourceImages[0]
          if (!source) {
            if (qwenDirect) {
              throw new HostToolError('ATTACHMENT_ERROR', 'Qwen selected item source image ' + assetSpec.sourceImageId + ' is missing from product analysis sources; no fallback source is allowed')
            }
            throw new Error('Product facts have no source image: ' + facts.productId)
          }
          let qwenVision
          if (qwenDirect) {
            qwenVision = await verifyQwenVisionSource({ persisted, context, facts, spec: assetSpec, source })
            source = qwenVision.source
          }
          // Direction and style are signed into the delivery; resolve the full
          // direction contract from task state so both reach the prompt.
          const directionCandidate = assetSpec.directionId
            ? (persisted.directionCandidates[facts.productId] ?? []).find((candidate) => candidate.directionId === assetSpec.directionId)
            : (persisted.directionCandidates[facts.productId] ?? []).find((candidate) => candidate.id === direction.candidateId)
          const directionContext = directionCandidate ? {
            directionId: directionCandidate.directionId,
            palette: directionCandidate.palette,
            composition: directionCandidate.composition,
            lighting: directionCandidate.lighting,
            backgroundGuidance: directionCandidate.backgroundGuidance,
            ...(directionCandidate.positiveHint ? { positiveHint: directionCandidate.positiveHint } : {}),
            ...(directionCandidate.negativeHint ? { negativeHint: directionCandidate.negativeHint } : {}),
            ...(directionCandidate.name ? { name: directionCandidate.name } : {}),
            ...(directionCandidate.rationale ? { rationale: directionCandidate.rationale } : {}),
            ...(directionCandidate.styleId ? { styleId: directionCandidate.styleId } : {}),
          } : undefined
          // White-background deliverables are plain canvas composites, not generated
          // images; ComfyUI refuses them by contract, so Sharp renders them locally.
          if (assetSpec.role === 'white-background') {
            const sharpProvider = new SharpProvider({ outputDir: stagingDirectory })
            const sharpRequest = {
              idempotencyKey: 'agent-production:' + context.taskId + ':' + productionAttempt + (polishRun.variant === 'base' ? '' : ':' + polishRun.variant) + ':' + assetSpec.id,
              assetSpec: assetSpec,
              sourceImages: [source.path],
              prompt: buildStructuredPrompt(assetSpec, facts, context.categoryProfile, directionContext),
              providerId: 'sharp',
              workflowId: 'sharp-composite-v1',
              budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
              privacy: { allowUpload: false },
            }
            const sharpResult = await sharpProvider.generate(sharpRequest, { signal })
            const sharpOutputPath = sharpResult.outputPaths[0]
            if (!sharpOutputPath) throw new Error('Sharp provider returned no output path for ' + assetSpec.id)
            const sharpHash = sha256(readFileSync(sharpOutputPath))
            assets.push({
              assetId: assetSpec.id,
              productId: facts.productId,
              role: assetSpec.role,
              path: sharpOutputPath,
              hash: sharpHash,
              width: assetSpec.width,
              height: assetSpec.height,
            })
            routes.push({
              assetId: assetSpec.id,
              assetHash: sharpHash,
              ...(assetSpec.processingRoute ? { processingRoute: assetSpec.processingRoute } : {}),
              providerId: 'sharp',
              attempts: ['sharp'],
              fallbackUsed: false,
              cloudCalls: 0,
              model: sharpResult.model,
            })
            continue
          }
          // Adaptive prompt: the session model may author descriptive fields only;
          // Qwen direct requires an accepted Chinese natural-language prompt and never
          // falls back to local rules or rewrites the authored negative prompt.
          let structuredPrompt = buildStructuredPrompt(assetSpec, facts, context.categoryProfile, directionContext)
          let promptSource = 'fallback'
          let promptVersion = PROMPT_VERSION
          const promptAdapter = createSessionPromptAdapter({
            ctx,
            agent: sessionAgent,
            ...(qwenDirect ? {
              taskId: context.taskId,
              visionImage: { taskId: context.taskId, id: source.id, path: source.path, hash: source.hash },
              visionAuthorization: qwenVision.authorization,
              allowVisionInput: qwenVision.authorization.privacyAcknowledged === true,
              purpose: 'qwen-image-2.1-visual-prompt',
            } : {}),
          })
          if (qwenDirect && !promptAdapter) {
            throw new HostToolError('MODEL_UNAVAILABLE', 'Qwen direct generation requires a current-session vision-capable prompt model; local fallback is not allowed')
          }
          if (promptAdapter) {
            // The signed delivery item already carries the effective style (user
            // choice wins at planning time); fall back to the candidate's style
            // only when the item's value is missing or no longer resolvable.
            const styleProfile = getStyle(assetSpec.styleDirectionId ?? '') ?? getStyle(directionCandidate?.styleId ?? '')
            try {
              const built = await buildPrompt({
                productFacts: facts,
                categoryProfile: context.categoryProfile,
                assetSpec: assetSpec,
                ...(directionContext ? { direction: directionContext } : {}),
                ...(styleProfile ? { styleDirection: { id: styleProfile.id, direction: styleProfile.description } } : {}),
                provider: { id: 'comfyui', capabilities: { referenceImages: true, imageToImage: true, maskInpaint: true, textRendering: false, maxBatch: 1, supportedRatios: ['1:1', '4:5', '3:4', '16:9', '9:16'], localOnly: true } },
                budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
                revisionInstructions: polishRun.revisions.get(assetSpec.id) ?? [],
                ...(assetSpec.workflowId ? { workflowVersion: assetSpec.workflowId } : executionSettings?.workflowId ? { workflowVersion: executionSettings.workflowId } : {}),
              }, { adapter: promptAdapter, signal })
              if (built.generation.mode !== 'ai' && qwenDirect) {
                throw new HostToolError('MODEL_UNAVAILABLE', 'Qwen direct generation requires an accepted AI-authored Chinese visual prompt from the session model; local fallback is not allowed')
              }
              structuredPrompt = built.prompt
              promptSource = built.generation.mode === 'ai' ? 'ai' : 'fallback'
              promptVersion = built.audit.version
            } catch (error) {
              assertNotCancelled(signal, error)
              if (qwenDirect) {
                if (error instanceof HostToolError) throw error
                throw new HostToolError('INVALID_OUTPUT', error instanceof Error ? error.message : String(error))
              }
              // Invalid model descriptions may use the deterministic prompt.
            }
          }
          assertNotCancelled(signal)
          // Hash only; the observation layer never stores prompt text.
          const promptHash = sha256(stableJson(structuredPrompt))
          const request = {
            idempotencyKey: 'agent-production:' + context.taskId + ':' + productionAttempt + (polishRun.variant === 'base' ? '' : ':' + polishRun.variant) + ':' + assetSpec.id,
            assetSpec: assetSpec,
            sourceImages: [source.path],
            prompt: structuredPrompt,
            providerId: 'comfyui',
            workflowId: assetSpec.workflowId || executionSettings?.workflowId || 'product-fidelity-v1',
            budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
            privacy: { allowUpload: false },
          }
          let result
          let attempts = ['comfyui']
          let failedCloudCalls = 0
          let fallbackReason = cloudConstructionFailure ? 'Cloud provider construction failed before any generation request' : undefined
          let reservation
          if (cloudProvider && !assetSpec.processingRoute) {
            try {
              reservation = await cloudBudget.reserve({
                taskId: context.taskId,
                productionAttempt,
                idempotencyKey: request.idempotencyKey,
                costPerCallCny: cloudProvider.capabilities?.costPerImageCny,
                signal,
              })
            } catch (error) {
              assertNotCancelled(signal, error)
              if (executionSettings?.fallbackPolicy !== 'local' || error?.fallbackAllowed !== true) throw error
              fallbackReason = 'Cloud generation was blocked by the task budget before any generation request'
            }
          }
          if (reservation) {
            attempts = ['openai-compat']
            let cloudFailure
            let settledUsage
            let cloudRequestInvoked = false
            try {
              assertNotCancelled(signal)
              cloudRequestInvoked = true
              result = await cloudProvider.generate({
                ...request,
                providerId: 'openai-compat',
                budget: { allowCloud: true, maxCloudCalls: 1, maxTotalCalls: 1 },
                privacy: { allowUpload: true },
              }, { signal })
              if (result.usage?.actualCostCny !== undefined) settledUsage = { actualCostCny: result.usage.actualCostCny }
            } catch (error) {
              cloudFailure = error
              if (!cloudRequestInvoked || (error instanceof ProviderGenerationError && error.usage.attempts === 0 && error.usage.cloudCalls === 0)) {
                settledUsage = { actualCostCny: 0 }
              }
            }
            await cloudBudget.settle({ taskId: context.taskId, reservation, ...(settledUsage ? { usage: settledUsage } : {}) })
            if (cloudFailure) {
              assertNotCancelled(signal, cloudFailure)
              if (executionSettings?.fallbackPolicy !== 'local') throw cloudFailure
              failedCloudCalls = cloudFailure instanceof ProviderGenerationError ? Math.max(0, Number(cloudFailure.usage?.cloudCalls) || 0) : 1
              if (failedCloudCalls > 0) attempts.push('comfyui')
              else {
                attempts = ['comfyui']
                fallbackReason = 'Cloud provider failed before any generation request'
              }
              assertNotCancelled(signal)
              result = await productionProvider.generate(request, { signal })
            }
          } else {
            assertNotCancelled(signal)
            result = await productionProvider.generate(request, { signal })
          }
          const outputPath = result.outputPaths[0]
          if (!outputPath) throw new Error('Generation provider returned no output path for ' + assetSpec.id)
          const bytes = readFileSync(outputPath)
          const assetHash = sha256(bytes)
          assets.push({
            assetId: assetSpec.id,
            productId: facts.productId,
            role: assetSpec.role,
            path: outputPath,
            hash: assetHash,
            width: assetSpec.width,
            height: assetSpec.height,
          })
          routes.push({
            assetId: assetSpec.id,
            assetHash,
            ...(assetSpec.processingRoute ? { processingRoute: assetSpec.processingRoute } : {}),
            providerId: result.providerId,
            attempts,
            fallbackUsed: attempts.length > 1,
            ...(fallbackReason ? { fallbackReason } : {}),
            cloudCalls: failedCloudCalls + (result.providerId === 'openai-compat' ? Math.max(1, Number(result.usage?.cloudCalls) || 0) : Number(result.usage?.cloudCalls) || 0),
            ...(result.model ? { model: result.model } : {}),
            workflowId: result.workflowId || request.workflowId,
            ...(result.provenance?.workflowHash ? { workflowHash: result.provenance.workflowHash } : {}),
            promptHash,
            promptVersion,
            promptSource,
            ...(result.seed === undefined ? {} : { seed: result.seed }),
          })
        }
      }
      // Report the mode that actually ran: a cloud attempt that failed still counts as
      // mixed, while an unauthorized setting degrades to local.
      const cloudAttempted = routes.some((route) => route.attempts.includes('openai-compat'))
      return {
        assets,
        execution: {
          mode: cloudAttempted ? 'mixed' : 'local',
          primaryProvider: cloudAttempted ? 'openai-compat' : 'comfyui',
          routes,
        },
      }
    } catch (error) {
      const cleanupErrors = []
      try {
        if (stagingToken) {
          await removeStagingDirectory(stagingDirectory, stagingToken)
        } else {
          await safelyRemoveEmptyAgentDirectory(stagingDirectory, outputCanonicalDirectory, {
            allowMissing: true,
            label: 'Production staging directory',
          })
        }
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
      if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'Production staging cleanup failed')
      throw error
    }
  }
  const specForAsset = (context, assetId) => {
    const planned = context.delivery?.products
      .flatMap((product) => product.imagePlan.items)
      .find((item) => item.id === assetId)
    if (planned) return planned
    for (const facts of context.productAnalyses) {
      const direction = context.selectedDirections[facts.productId]
      if (!direction?.candidateId) continue
      const found = plannedSpecs(facts, context.categoryProfile, direction.candidateId)
        .find((spec) => spec.id === assetId)
      if (found) return found
    }
    return undefined
  }

  const producer = async (context) => {
    const polishRun = { revisions: new Map(), only: undefined, variant: 'base', stagingDirectory: undefined, stagingRunId: undefined }
    const base = await produce(context, polishRun)
    try {
      const reviewAdapter = createSessionPolishReviewAdapter({
        ctx,
        agent: executionContext.getStore()?.agent,
        signal: executionContext.getStore()?.signal,
      })
      if (!reviewAdapter) return base
      const persisted = await loadTaskForTool(context.taskId)
      const result = await runPolishLoop({
        assets: base.assets,
        routes: base.execution?.routes ?? [],
        review: async (asset) => {
          const facts = context.productAnalyses.find((item) => item.productId === asset.productId)
          const spec = specForAsset(context, asset.assetId)
          if (!facts || !spec) return { findings: [] }
          const candidateId = context.selectedDirections[asset.productId]?.candidateId
          const candidate = persisted.directionCandidates?.[asset.productId]?.find((item) => item.id === candidateId)
          const direction = candidate ? { name: candidate.name, narrative: candidate.structureDraft ?? candidate.rationale } : undefined
          return reviewAdapter.build({
            asset,
            assetSpec: spec,
            facts,
            ...(direction ? { direction } : {}),
          }, { signal: executionContext.getStore()?.signal })
        },
        regenerate: async ({ assetIds, revisions, round }) => {
          Object.assign(polishRun, { revisions, only: new Set(assetIds), variant: 'polish-' + round })
          const revised = await produce(context, polishRun)
          return { assets: revised.assets, routes: revised.execution?.routes ?? [] }
        },
      })
      assertNotCancelled(executionContext.getStore()?.signal)
      if (!result.polish) return base
      const cloudAttempted = result.routes.some((route) => route.attempts.includes('openai-compat'))
      return {
        ...base,
        assets: result.assets,
        execution: base.execution ? {
          mode: cloudAttempted ? 'mixed' : 'local',
          primaryProvider: cloudAttempted ? 'openai-compat' : 'comfyui',
          routes: result.routes,
        } : undefined,
        polish: result.polish,
      }
    } catch (error) {
      try {
        const stagingDirectory = polishRun.stagingDirectory
        const stagingToken = stagingCleanupTokens.get(stagingDirectory)
        if (stagingDirectory && stagingToken) await removeStagingDirectory(stagingDirectory, stagingToken)
        else if (stagingDirectory && existsSync(stagingDirectory)) throw new Error('Production staging cleanup token is unavailable; staging was preserved')
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Production polishing failed and staging cleanup failed')
      }
      throw error
    }
  }

  const publishAssets = async (assets, context) => {
    const taskId = context?.taskId
    if (!taskId) throw new Error('Production publication requires a task id')
    if (!publicationTaskIdPattern.test(taskId)) throw new Error('Invalid production publication task id')
    const persisted = context.state ?? await loadTaskForTool(taskId)
    if (persisted.taskId !== taskId) throw new Error('Production publication lease belongs to a different task')
    const productionAttempt = assertHostProductionAttempt(context, persisted)
    const pending = pendingPublications.get(taskId)
    if (pending) {
      if ((pending.productionAttempt ?? 1) !== productionAttempt) {
        throw new Error('A pending production publication belongs to a different attempt; receipt and assets were preserved')
      }
      await pending.rollback({ expectedRevision: persisted.revision, expectedPhase: persisted.phase, ...(context.state ? { state: context.state } : {}) })
    }
    const diskPending = pendingPublicationOnDisk(taskId)
    if (diskPending) throw new HostToolError('PENDING_PUBLICATION', diskPending)
    const sourceDirectories = new Set(assets.map((asset) => dirname(asset.path)))
    if (sourceDirectories.size !== 1) throw new Error('Production assets must share one staging directory')
    const sourceAssetsDirectory = [...sourceDirectories][0]
    const stagingDirectory = dirname(sourceAssetsDirectory)
    const stagingToken = stagingCleanupTokens.get(stagingDirectory)
    if (!stagingToken) throw new Error('Production staging cleanup token is unavailable; staging was preserved')
    const finalAssetsDirectory = productionAttempt >= 2
      ? resolve(resolved.outputDirectory, 'production', taskId, 'attempts', String(productionAttempt), 'assets')
      : resolve(resolved.outputDirectory, 'production', taskId, 'assets')
    if (existsSync(finalAssetsDirectory)) {
      const cleanupErrors = []
      try {
        await removeStagingDirectory(stagingDirectory, stagingToken)
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
      const error = new Error('Production assets already exist; refusing to overwrite a previous publication')
      if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'Production publication failed and cleanup failed')
      throw error
    }
    const finalAssetsParent = dirname(finalAssetsDirectory)
    assertRealDirectoryChainSync(finalAssetsParent, 'Production assets parent directory', true)
    mkdirSync(finalAssetsParent, { recursive: true })
    assertRealDirectoryChainSync(finalAssetsParent, 'Production assets parent directory')
    let published = false
    let publicationToken
    let receipt
    try {
      renameSync(sourceAssetsDirectory, finalAssetsDirectory)
      published = true
      publicationToken = await createAgentDirectoryCleanupToken(finalAssetsDirectory, realpathSync.native(finalAssetsParent), 'Production assets directory')
      const publishedAssets = assets.map((asset) => ({
        ...asset,
        assetId: asset.assetId,
        hash: asset.hash,
        path: join(finalAssetsDirectory, basename(asset.path)),
      }))
      const record = validatePublicationReceipt({
        version: 1,
        taskId,
        productionAttempt,
        directory: finalAssetsDirectory,
        assets: publishedAssets,
        cleanupToken: publicationToken,
      }, resolved.outputDirectory, taskId)
      receipt = createPublicationReceipt(record, resolved.stateDirectory, resolved.outputDirectory, resolved.rollbackPublishedAssets, pendingPublications, store, publicationFiles)
      pendingPublications.set(taskId, receipt)
      writePublicationReceipt(record, resolved.stateDirectory, publicationFiles)
      const warnings = []
      try {
        await resolved.cleanupPublishedStaging(stagingDirectory, stagingToken)
        if (existsSync(stagingDirectory)) throw new Error('Production staging cleanup callback returned while the staging directory still exists')
        const stagingOwnerReceipt = stagingOwnershipReceipts.get(stagingDirectory)
        if (stagingOwnerReceipt) {
          await removeProductionStagingOwnershipReceipt(stagingOwnerReceipt, stagingOwnershipFiles)
          if (stagingOwnershipReceipts.get(stagingDirectory) === stagingOwnerReceipt) stagingOwnershipReceipts.delete(stagingDirectory)
        }
        if (stagingCleanupTokens.get(stagingDirectory) === stagingToken) stagingCleanupTokens.delete(stagingDirectory)
      } catch (error) {
        warnings.push('Production assets were published, but staging cleanup failed or ownership receipt cleanup failed: ' + (error instanceof Error ? error.message : String(error)))
      }
      receipt.warnings = warnings
      return receipt
    } catch (error) {
      const cleanupErrors = []
      if (published) {
        try {
          if (receipt && pendingPublications.get(taskId) === receipt && publicationFiles.receiptIdentities.has(taskId)) {
            await receipt.rollback({ expectedRevision: persisted.revision, expectedPhase: persisted.phase, ...(context.state ? { state: context.state } : {}) })
          } else {
            if (receipt && pendingPublications.get(taskId) === receipt) pendingPublications.delete(taskId)
            if (publicationToken) await safelyRemoveAgentDirectory(finalAssetsDirectory, publicationToken, { allowMissing: true, label: 'Production assets directory' })
            else throw new Error('Production publication cleanup token is unavailable; assets were preserved')
          }
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError)
        }
      }
      try {
        await removeStagingDirectory(stagingDirectory, stagingToken)
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
      if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'Production publication failed and cleanup failed')
      throw error
    }
  }
  const discardAssets = async (assets, taskId, productionAttempt) => {
    const roots = new Set(assets.map((asset) => dirname(dirname(asset.path))))
    if (roots.size === 0 && typeof taskId === 'string' && Number.isSafeInteger(productionAttempt)) {
      for (const [directory, receipt] of stagingOwnershipReceipts) {
        if (receipt.payload.taskId !== taskId || receipt.payload.productionAttempt !== productionAttempt) continue
        const token = stagingCleanupTokens.get(directory)
        if (token) await removeStagingDirectory(directory, token)
        else if (existsSync(directory)) throw new Error('Production staging cleanup token is unavailable; staging was preserved')
      }
      return
    }
    for (const root of roots) {
      const representative = assets.find((asset) => dirname(dirname(asset.path)) === root)
      const resolvedRoot = resolve(root)
      if (!representative || basename(dirname(representative.path)) !== 'assets' || !isStrictDescendantPath(resolved.outputDirectory, resolvedRoot)) {
        throw new Error('Refusing to discard production assets outside the host staging root')
      }
      if (!existsSync(resolvedRoot)) continue
      const receipt = stagingOwnershipReceipts.get(resolvedRoot)
      if (taskId && receipt && (receipt.payload.taskId !== taskId || receipt.payload.productionAttempt !== productionAttempt)) {
        throw new Error('Production staging ownership does not match the task being discarded')
      }
      await removeStagingDirectory(resolvedRoot)
    }
  }
  const reviewer = async (state) => {
    const polishNeedsHuman = state.polish && !state.polish.polishAccepted
    const run = state.productionRun
    if (!run) return { status: 'failed', reason: 'Production evidence is missing', checkedAt: new Date().toISOString(), reviewer: 'local-rules' }
    const specs = new Map()
    for (const facts of run.productAnalyses) {
      const direction = run.directions[facts.productId]
      if (!direction) return { status: 'failed', reason: 'Selected direction is missing: ' + facts.productId, checkedAt: new Date().toISOString(), reviewer: 'local-rules' }
      const planned = state.delivery?.products.find((product) => product.productId === facts.productId)
      if (planned && planned.directionId !== direction) return { status: 'failed', reason: 'Production direction does not match the delivery plan: ' + facts.productId, checkedAt: new Date().toISOString(), reviewer: 'local-rules' }
      const plannedItems = planned?.imagePlan.items ?? plannedSpecs(facts, run.categoryProfile, direction)
      for (const spec of plannedItems) specs.set(spec.id, spec)
    }
    const assetReports = []
    for (const asset of state.assets) {
      const spec = specs.get(asset.assetId)
      if (!spec) return { status: 'failed', reason: 'Asset has no verified plan: ' + asset.assetId, checkedAt: new Date().toISOString(), reviewer: 'local-rules' }
      const report = await reviewAsset(spec, asset.path)
      const needsPolishReview = polishNeedsHuman && asset.role !== 'white-background' && report.status !== 'failed'
      assetReports.push({
        assetId: asset.assetId,
        status: needsPolishReview ? 'needs-human' : report.status,
        issues: needsPolishReview ? [...report.issues, { severity: 'warning', code: 'visual-polish-unresolved', message: '视觉打磨后仍有问题，需人工复核', assetId: asset.assetId }] : report.issues,
        checkedAt: report.checkedAt,
        reviewer: needsPolishReview ? 'vision-ai' : report.reviewer,
      })
    }
    const pageReports = []
    if (state.delivery?.platform && Array.isArray(state.detailPages)) {
      const execution = executionContext.getStore()
      const pageReviewer = createSessionDetailPageReviewAdapter({
        ctx,
        agent: execution?.agent,
        signal: execution?.signal,
      })
      if (pageReviewer && state.requirements?.authorization?.privacyAcknowledged) {
        for (const product of state.delivery.products) {
          const page = state.detailPages.find((candidate) => candidate.productId === product.productId)
          if (!page) continue
          try {
            await verifyAgentDetailPageEvidence(state, page, state.assets)
            pageReports.push(await pageReviewer.review({ state, page }, {
              agent: execution?.agent,
              signal: execution?.signal,
            }))
          } catch (error) {
            const code = typeof error?.code === 'string' ? error.code : 'review-unavailable'
            console.warn('[xxj-design] Detail-page visual review was not completed for ' + product.productId + ' (' + code + ')')
          }
        }
      }
    }
    const status = assetReports.some((report) => report.status === 'failed')
      ? 'failed'
      : assetReports.some((report) => report.status === 'needs-human') ? 'needs-human' : 'passed'
    const reason = status === 'passed' ? undefined : assetReports.flatMap((report) => report.issues.map((issue) => report.assetId + ': ' + issue.code + ' ' + issue.message)).join('; ')
    return { status, ...(reason ? { reason } : {}), assetReports, ...(pageReports.length ? { pageReports } : {}), checkedAt: new Date().toISOString(), reviewer: 'local-rules' }
  }

  mkdirSync(join(resolved.stateDirectory, 'session-source'), { recursive: true, mode: 0o700 })
  const intake = agentTools.createAgentIntakeTools({
    stateDirectory: resolved.stateDirectory,
    storageKey: resolved.storageKey,
    anchor,
    allowedSourceRoots: [join(resolved.stateDirectory, 'session-source'), ...resolved.allowedSourceRoots],
    ...(grouping ? { suggestGroups: grouping.suggest } : {}),
  })
  const analysis = agentTools.createAgentAnalysisTools({
    stateDirectory: resolved.stateDirectory,
    storageKey: resolved.storageKey,
    anchor,
    analyzer,
    ...(understanding ? { understand: understanding.understand } : {}),
    ...(resolved.productUnderstandingMode === 'native-session' ? {
      resolveUnderstandingCandidate: (candidate, state, context) => {
        const current = context?.agent?.model?.current?.()
        const fallback = context?.agent?.options
        const selection = current?.provider && current?.model ? current : fallback?.provider && fallback?.model ? fallback : undefined
        return {
          ...candidate,
          requirements: state.requirements,
          model: selection ? selection.provider + '/' + selection.model : 'dsh-native-session',
          source: 'native-session',
          analyzedSourceHashes: Object.fromEntries(state.sourceImages.map((image) => [image.id, image.hash])),
          answersRevision: Object.keys(state.answers).length,
        }
      },
    } : {}),
    categoryProfile: resolved.categoryProfile,
    learningStore,
  })
  const directions = agentTools.createAgentDirectionSampleTools({
    stateDirectory: resolved.stateDirectory,
    storageKey: resolved.storageKey,
    anchor,
    provider: sampleProvider,
    workflowPath: resolved.workflowPath,
    execution: resolved.getGuiService ? async () => resolved.getGuiService().getExecutionSettings() : undefined,
    outputDirectory: join(resolved.outputDirectory, 'samples'),
    providerOutputRoot: join(resolved.outputDirectory, 'samples'),
    requireDelivery: resolved.requireDelivery,
    learningStore,
  })
  const sku = agentTools.createAgentSkuTools({
    stateDirectory: resolved.stateDirectory,
    storageKey: resolved.storageKey,
    anchor,
    learningStore,
  })
  const delivery = agentTools.createAgentDeliveryTool({
    stateDirectory: resolved.stateDirectory,
    storageKey: resolved.storageKey,
    anchor,
  })
  const requirements = agentTools.createAgentRequirementsTools({
    stateDirectory: resolved.stateDirectory,
    storageKey: resolved.storageKey,
    anchor,
  })
  const questions = agentTools.createAgentQuestionTools({
    stateDirectory: resolved.stateDirectory,
    storageKey: resolved.storageKey,
    anchor,
  })
  // Answers returned by ask_agent_user_once, keyed by task, so submission cannot
  // commit text the user never provided.
  const pendingUserAnswers = new Map()
  // Copy and module plans shown by a plan_agent_delivery preview, keyed by task and
  // revision. The session model generates them non-deterministically, and the ids a
  // preview lists must still exist when the model signs the plan with its selections.
  const deliveryPlanningPins = new Map()

  // Every task tool keeps an in-process count and a cross-process SQLite lease
  // so deletion fails closed across tool calls, host instances and processes.
  // The delete tool itself takes an exclusive cross-process deletion lease.
  const activeTaskOperations = new Map()
  const deletingTasks = new Set()
  const taskOperations = {
    acquire: (taskId, options = {}) => {
      if (!publicationTaskIdPattern.test(taskId)) return { release: () => {}, assertHeld: () => {} }
      if (deletingTasks.has(taskId)) {
        throw new HostToolError('CONFLICT', 'Cannot run a task operation while agent task deletion is in progress: ' + taskId)
      }
      activeTaskOperations.set(taskId, (activeTaskOperations.get(taskId) ?? 0) + 1)
      let lease
      let released = false
      const release = () => {
        if (released) return
        released = true
        const count = activeTaskOperations.get(taskId) ?? 0
        if (count <= 1) activeTaskOperations.delete(taskId)
        else activeTaskOperations.set(taskId, count - 1)
        if (lease) {
          try {
            lease.release()
          } catch (error) {
            console.warn('[xxj-design] Failed to release host task operation lease: ' + (error instanceof Error ? error.message : String(error)))
          }
          lease = undefined
        }
      }
      try {
        lease = taskLeaseStore.acquireOperation(taskId, { onLost: options.onLost })
        return {
          release,
          assertHeld: () => {
            if (released) throw new HostToolError('CONFLICT', 'Host task operation lease is no longer active')
            lease.assertHeld()
          },
        }
      } catch (error) {
        release()
        throw error
      }
    },
  }

  const pendingPublicationOnDisk = (taskId) => {
    const directory = inspectPendingPublicationDirectory(resolved.stateDirectory)
    if (directory === undefined) return undefined
    const entries = readdirSync(directory.path)
    assertPendingPublicationDirectoryToken(directory)
    const receiptName = taskId + '.json'
    if (entries.some((name) => name === receiptName || name.startsWith(receiptName + '.'))) {
      return 'A pending production publication receipt exists on disk for agent task ' + taskId
    }
    return undefined
  }

  const pendingPublicationForTask = (taskId) => {
    if (pendingPublications.has(taskId)) {
      return 'A pending production publication receipt is present in memory for agent task ' + taskId
    }
    return pendingPublicationOnDisk(taskId)
  }

  const otherTaskSourceReferences = (canonicalStateRoot, taskId) => {
    const paths = new Set()
    const rawTexts = []
    let uncertain = false
    let reason
    const failClosed = (detail) => {
      uncertain = true
      reason ??= detail
    }
    let entries
    try {
      entries = readdirSync(canonicalStateRoot, { withFileTypes: true })
    } catch (error) {
      failClosed('Shared-source reference scan could not read the task state directory: ' + (error instanceof Error ? error.message : String(error)))
      return { paths, rawTexts, uncertain, reason }
    }
    for (const entry of entries) {
      const name = entry.name
      if (/^agent_task_[a-f0-9]{24}\.intent\.json$/.test(name)) {
        failClosed('A pending task state intent prevents shared-source ownership verification')
        continue
      }
      if (!/^agent_task_[a-f0-9]{24}\.json$/.test(name) || name === taskId + '.json') continue
      const path = join(canonicalStateRoot, name)
      let info
      try {
        info = lstatSync(path)
      } catch (error) {
        failClosed('Peer task state file could not be inspected for shared-source ownership: ' + (error instanceof Error ? error.message : String(error)))
        continue
      }
      if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
        failClosed('Unsafe peer task state file prevents shared-source ownership verification')
        continue
      }
      let text
      try {
        text = readFileSync(path, 'utf8')
      } catch (error) {
        failClosed('Peer task state file could not be read for shared-source ownership: ' + (error instanceof Error ? error.message : String(error)))
        continue
      }
      rawTexts.push(text)
      try {
        const parsed = JSON.parse(text)
        for (const image of Array.isArray(parsed?.sourceImages) ? parsed.sourceImages : []) {
          if (typeof image?.path === 'string') paths.add(pathComparisonKey(image.path))
        }
      } catch {
        failClosed('Peer task state file is corrupt and cannot be verified for shared-source ownership')
      }
    }
    return { paths, rawTexts, uncertain, reason }
  }

  const cleanupDeletedTaskArtifacts = async ({ taskId, state, assertOwnership, lock }) => {
    const removed = []
    const preserved = []
    const warnings = []
    const report = { removed, preserved, warnings }
    const preserve = (item, reason, ownership) => {
      preserved.push({ item: String(item), reason: String(reason), ...(ownership ? { ownership } : {}) })
    }
    const warn = (message) => { warnings.push(String(message)) }
    const assertDeletionHeld = async () => {
      if (!lock || typeof lock.assertHeld !== 'function') {
        throw new HostToolError('CONFLICT', 'Task deletion lease is unavailable; deletion was refused')
      }
      lock.assertHeld()
      await assertOwnership()
    }

    pendingUserAnswers.delete(taskId)
    deliveryPlanningPins.delete(taskId)

    const pending = pendingPublicationForTask(taskId)
    if (pending) {
      preserve('task-artifacts', pending + '; task artifacts were preserved', 'blocked')
      warn('Task artifact cleanup was skipped because a pending production publication receipt exists')
      return report
    }

    const stateRoot = resolved.stateDirectory
    const outputRoot = resolved.outputDirectory
    const packageRoot = resolved.packageDirectory
    let canonicalStateRoot
    try {
      canonicalStateRoot = assertRealDirectoryChainSync(stateRoot, 'Agent state directory')
    } catch (error) {
      preserve('task-artifacts', error instanceof Error ? error.message : String(error), 'unsafe')
      warn('Task artifact cleanup could not verify the agent state directory')
      return report
    }

    const outputRootUsable = () => {
      try {
        const canonical = assertRealDirectoryChainSync(outputRoot, 'Agent output directory')
        const current = lstatSync(outputRoot)
        if (canonical !== outputCanonicalDirectory || current.isSymbolicLink() || !current.isDirectory()
          || current.dev !== outputRootInfo.dev || current.ino !== outputRootInfo.ino) {
          throw new Error('Agent output directory changed; output artifacts were preserved')
        }
        return true
      } catch (error) {
        preserve('output-artifacts', error instanceof Error ? error.message : String(error), 'unsafe')
        warn('Task output artifacts were preserved because the output directory could not be verified')
        return false
      }
    }

    const removeTaskDirectory = async (root, label) => {
      await assertDeletionHeld()
      const rootPath = resolve(root)
      const target = join(rootPath, taskId)
      if (dirname(target) !== rootPath || basename(target) !== taskId) {
        preserve(label, 'Task directory path is outside its controlled root; preserved', 'unsafe')
        warn('Preserved ' + label + ': task directory path is outside its controlled root')
        return
      }
      let rootCanonical
      try {
        rootCanonical = assertRealDirectoryChainSync(rootPath, label + ' root')
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
        preserve(label, error instanceof Error ? error.message : String(error), 'unsafe')
        warn('Preserved ' + label + ': its root directory could not be verified')
        return
      }
      let info
      try {
        info = lstatSync(target)
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
        preserve(label, error instanceof Error ? error.message : String(error), 'unverified')
        warn('Preserved ' + label + ': target could not be inspected')
        return
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        preserve(label, 'Target is not a real directory; preserved', 'unsafe')
        warn('Preserved ' + label + ': target is not a real directory')
        return
      }
      const canonicalTarget = realpathSync.native(target)
      if (!sameResolvedPath(dirname(canonicalTarget), rootCanonical) || basename(canonicalTarget) !== taskId) {
        preserve(label, 'Target canonical path is outside its verified parent; preserved', 'unsafe')
        warn('Preserved ' + label + ': canonical path escaped its root')
        return
      }
      let token
      try {
        token = await resolved.createAgentDirectoryCleanupToken(target, rootCanonical, label)
      } catch (error) {
        preserve(label, error instanceof Error ? error.message : String(error), 'unsafe')
        warn('Preserved ' + label + ': cleanup token could not be created')
        return
      }
      await assertDeletionHeld()
      try {
        await safelyRemoveAgentDirectory(target, token, { allowMissing: true, label })
        removed.push(label)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        preserve(label, message, 'cleanup-failed')
        warn('Task artifact cleanup failed for ' + label + ': ' + message)
      }
    }

    if (state) {
      const expectedProduction = resolve(outputRoot, 'production', taskId)
      const productionRoot = resolve(outputRoot, 'production')
      const sharedLegacyProduction = resolve(outputRoot, 'production', 'assets')
      const sharedAssets = []
      const externalAssets = []
      const outsideAssets = []
      for (const asset of Array.isArray(state.assets) ? state.assets : []) {
        if (typeof asset?.path !== 'string') continue
        const assetPath = resolve(asset.path)
        if (isStrictDescendantPath(expectedProduction, assetPath)) continue
        const label = typeof asset.assetId === 'string' ? asset.assetId : 'asset'
        if (isStrictDescendantPath(sharedLegacyProduction, assetPath)) sharedAssets.push(label)
        else if (!isStrictDescendantPath(productionRoot, assetPath)) externalAssets.push(label)
        else outsideAssets.push(label)
      }
      if (sharedAssets.length > 0) {
        preserve('production-assets', 'Recorded production assets are in the shared legacy production directory; preserved', 'shared')
        warn('Preserved shared legacy production assets: ' + sharedAssets.join(', '))
      }
      if (externalAssets.length > 0) {
        preserve('production-assets', 'Recorded production assets are external to the host production directory; preserved', 'external')
        warn('Preserved external production assets: ' + externalAssets.join(', '))
      }
      if (outsideAssets.length > 0) {
        preserve('production-assets', 'Recorded production assets are outside the task-isolated production directory; preserved', 'unverified')
        warn('Preserved production assets outside the task-isolated directory: ' + outsideAssets.join(', '))
      }
      const expectedSamples = resolve(outputRoot, 'samples', taskId)
      const samplesRoot = resolve(outputRoot, 'samples')
      const outsideSamples = []
      const externalSamples = []
      for (const [productId, reviews] of Object.entries(state.directionReviews ?? {})) {
        for (const review of Array.isArray(reviews) ? reviews : []) {
          if (typeof review?.imagePath !== 'string') continue
          const samplePath = resolve(review.imagePath)
          if (isStrictDescendantPath(expectedSamples, samplePath)) continue
          if (!isStrictDescendantPath(samplesRoot, samplePath)) externalSamples.push(productId)
          else outsideSamples.push(productId)
        }
      }
      if (externalSamples.length > 0) {
        preserve('direction-samples', 'Recorded direction samples are external to the host sample directory; preserved', 'external')
        warn('Preserved external direction samples: ' + [...new Set(externalSamples)].join(', '))
      }
      if (outsideSamples.length > 0) {
        preserve('direction-samples', 'Recorded direction samples are outside the task-isolated sample directory; preserved', 'unverified')
        warn('Preserved direction samples outside the task-isolated directory: ' + [...new Set(outsideSamples)].join(', '))
      }
      if (typeof state.packagePath === 'string') {
        const expectedPackage = resolve(packageRoot, taskId)
        if (!sameResolvedPath(state.packagePath, expectedPackage)) {
          const recordedPackage = resolve(state.packagePath)
          const packageOutsideRoot = !isStrictDescendantPath(resolve(packageRoot), recordedPackage)
          preserve(
            'delivery-package',
            packageOutsideRoot
              ? 'Recorded package path is external to the host package directory; preserved'
              : 'Recorded package path is outside the verified task package directory; preserved',
            packageOutsideRoot ? 'external' : 'unverified',
          )
          warn('Preserved delivery package outside the task package directory for task ' + taskId)
        }
      }
    }

    if (outputRootUsable()) {
      await removeTaskDirectory(join(outputRoot, 'production'), 'production-assets')
      await removeTaskDirectory(join(outputRoot, 'samples'), 'direction-samples')
      await removeTaskDirectory(join(outputRoot, 'detail-pages'), 'detail-pages')

      const directionSamplesRoot = join(outputRoot, 'samples')
      let canonicalSamplesRoot
      try {
        canonicalSamplesRoot = assertRealDirectoryChainSync(directionSamplesRoot, 'Direction sample root')
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
          preserve('direction-staging', error instanceof Error ? error.message : String(error), 'unsafe')
          warn('Preserved direction staging: its root could not be verified')
        }
      }
      if (canonicalSamplesRoot) {
        let sampleEntries = []
        try {
          sampleEntries = readdirSync(canonicalSamplesRoot)
        } catch (error) {
          preserve('direction-staging', error instanceof Error ? error.message : String(error), 'unverified')
          warn('Preserved direction staging: its directory could not be scanned')
        }
        for (const name of sampleEntries) {
          if (!name.startsWith('.' + taskId + '-') || !name.includes('-staging-')) continue
          await assertDeletionHeld()
          const target = join(canonicalSamplesRoot, name)
          let info
          try {
            info = lstatSync(target)
          } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
            preserve('direction-staging:' + name, error instanceof Error ? error.message : String(error), 'unverified')
            warn('Preserved direction staging that could not be inspected: ' + name)
            continue
          }
          if (info.isSymbolicLink() || !info.isDirectory()) {
            preserve('direction-staging:' + name, 'Direction staging path is not a real directory; preserved', 'unsafe')
            warn('Preserved unsafe direction staging path: ' + name)
            continue
          }
          const canonicalTarget = realpathSync.native(target)
          if (!sameResolvedPath(dirname(canonicalTarget), canonicalSamplesRoot)) {
            preserve('direction-staging:' + name, 'Direction staging canonical path escaped its root; preserved', 'unsafe')
            warn('Preserved direction staging with unsafe canonical path: ' + name)
            continue
          }
          let token
          try {
            token = await resolved.createAgentDirectoryCleanupToken(target, canonicalSamplesRoot, 'Direction sample staging directory')
          } catch (error) {
            preserve('direction-staging:' + name, error instanceof Error ? error.message : String(error), 'unsafe')
            warn('Preserved direction staging: cleanup token could not be created for ' + name)
            continue
          }
          await assertDeletionHeld()
          try {
            await safelyRemoveAgentDirectory(target, token, { allowMissing: true, label: 'Direction sample staging directory' })
            if (!removed.includes('direction-staging')) removed.push('direction-staging')
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            preserve('direction-staging:' + name, message, 'cleanup-failed')
            warn('Direction staging cleanup failed for ' + name + ': ' + message)
          }
        }
      }

      const verifiedStagingPaths = new Set()
      let ownershipReceipts = { receipts: [], invalidTaskIds: new Map() }
      try {
        ownershipReceipts = loadProductionStagingOwnershipReceipts(stateRoot, outputRoot, resolved.storageKey, stagingOwnershipFiles)
      } catch (error) {
        preserve('production-staging-ownership', error instanceof Error ? error.message : String(error), 'unsafe')
        warn('Production staging ownership records could not be safely scanned')
      }
      for (const receipt of ownershipReceipts.receipts) {
        const stagingPath = resolve(receipt.payload.directoryToken.path)
        verifiedStagingPaths.add(pathComparisonKey(stagingPath))
        if (receipt.payload.taskId !== taskId) continue
        const currentAttempt = state?.productionRun?.attempt ?? state?.productionAttempt ?? 1
        if (!state || receipt.payload.stateRevision > state.revision || receipt.payload.productionAttempt > currentAttempt) {
          preserve('production-staging:' + receipt.payload.runId, 'Production staging receipt does not match the task revision or attempt history; preserved', 'unverified')
          warn('Preserved production staging with an unverifiable task revision or attempt binding for task ' + taskId)
          continue
        }
        // The task deletion lease excludes every active operation for this task. PID liveness
        // alone cannot distinguish an active owner from this Host process or a recycled PID.
        await assertDeletionHeld()
        try {
          await safelyRemoveAgentDirectory(stagingPath, receipt.payload.directoryToken, {
            allowMissing: true,
            label: 'Production staging directory',
          })
          if (existsSync(stagingPath)) throw new Error('Production staging directory still exists after cleanup')
          await removeProductionStagingOwnershipReceipt(receipt, stagingOwnershipFiles)
          removed.push('production-staging')
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          preserve('production-staging:' + receipt.payload.runId, message, 'cleanup-failed')
          warn('Production staging cleanup failed for run ' + receipt.payload.runId + ': ' + message)
        }
      }
      if (ownershipReceipts.invalidTaskIds.has(taskId)) {
        const reason = ownershipReceipts.invalidTaskIds.get(taskId)
        preserve('production-staging-ownership', reason + '; staging was preserved', 'unverified')
        warn('Preserved production staging because a task ownership receipt could not be verified: ' + reason)
      }
      let outputEntries = []
      try {
        outputEntries = readdirSync(outputRoot)
      } catch (error) {
        preserve('production-staging', error instanceof Error ? error.message : String(error), 'unverified')
        warn('Preserved production staging: output directory could not be scanned')
      }
      const unownedProductionStaging = outputEntries.filter((name) => {
        if (!name.startsWith(productionStagingDirectoryPrefix)) return false
        const ownerTask = /^\.agent-production-staging-(agent_task_[a-f0-9]{24})-/.exec(name)?.[1]
        if (ownerTask && ownerTask !== taskId) return false
        const target = resolve(outputRoot, name)
        return !verifiedStagingPaths.has(pathComparisonKey(target))
      })
      if (unownedProductionStaging.length > 0) {
        preserve(
          'production-staging',
          'Production staging directories have no verifiable task ownership; preserved: ' + unownedProductionStaging.join(', '),
          'unverified',
        )
        warn('Preserved production staging directories with unverified ownership: ' + unownedProductionStaging.join(', '))
      }
    }
    await removeTaskDirectory(packageRoot, 'delivery-package')

    const sourceStagingImports = new Map()
    const handledPrivateDirectories = new Set()
    if (state && Array.isArray(state.sourceImages) && state.sourceImages.length > 0) {
      const privateRoots = [
        { name: 'session-source', label: 'native-source-copies' },
        { name: 'gui-uploads', label: 'gui-upload-source-copies' },
      ]
      const otherReferences = otherTaskSourceReferences(canonicalStateRoot, taskId)
      const buckets = new Map()
      for (const image of state.sourceImages) {
        const imageId = typeof image?.id === 'string' ? image.id : 'source-image'
        const rawPath = image?.path
        if (typeof rawPath !== 'string' || !rawPath.trim() || !isAbsolute(rawPath)) {
          preserve('source-image:' + imageId, 'Source image path is outside host-controlled directories; preserved', 'unverified')
          continue
        }
        const resolvedPath = resolve(rawPath)
        const matchedRoot = privateRoots.find((candidate) => isStrictDescendantPath(join(stateRoot, candidate.name), resolvedPath))
        if (!matchedRoot) {
          preserve('source-image:' + imageId, 'External source image is outside the task state directories; preserved', 'external')
          continue
        }
        let stagingCandidate
        if (matchedRoot.name === 'session-source') {
          const relativeSource = relative(join(stateRoot, 'session-source'), resolvedPath)
          const segments = relativeSource.split(sep).filter(Boolean)
          if (segments.length === 2 && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(segments[0])) stagingCandidate = segments[0]
        }
        const recordStagingImport = (blockedReason, blockedOwnership) => {
          if (matchedRoot.name !== 'session-source' || stagingCandidate === undefined) return
          let entry = sourceStagingImports.get(stagingCandidate)
          if (!entry) {
            entry = { expectedKeys: new Set(), blockedReason: undefined, blockedOwnership: undefined }
            sourceStagingImports.set(stagingCandidate, entry)
          }
          if (typeof image.id === 'string' && typeof image.hash === 'string') entry.expectedKeys.add(image.id + ':' + image.hash)
          if (blockedReason && !entry.blockedReason) {
            entry.blockedReason = blockedReason
            entry.blockedOwnership = blockedOwnership ?? 'unverified'
          }
        }
        if (matchedRoot.name === 'session-source' && stagingCandidate === undefined) {
          preserve('source-image:' + imageId, 'Source image is not inside a private per-import staging directory; preserved', 'unverified')
          warn('Preserved source image ' + imageId + ': it is not inside a private staging directory')
          continue
        }
        recordStagingImport()
        if (otherReferences.uncertain) {
          recordStagingImport(otherReferences.reason ?? 'Shared-source reference scan is uncertain', 'unverified')
          preserve('source-image:' + imageId, (otherReferences.reason ?? 'Shared-source reference scan is uncertain') + '; source image preserved', 'unverified')
          warn('Preserved source image ' + imageId + ': shared-source ownership could not be verified')
          continue
        }
        let info
        try {
          info = lstatSync(resolvedPath)
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
          recordStagingImport('Source image could not be inspected', 'unverified')
          preserve('source-image:' + imageId, error instanceof Error ? error.message : String(error), 'unverified')
          warn('Preserved source image ' + imageId + ': it could not be inspected')
          continue
        }
        if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
          recordStagingImport('Source image is not a regular single-link file', 'unsafe')
          preserve('source-image:' + imageId, 'Source image is not a regular single-link file; preserved', 'unsafe')
          warn('Preserved source image ' + imageId + ': it is not a regular single-link file')
          continue
        }
        let canonicalPrivateRoot
        try {
          canonicalPrivateRoot = assertRealDirectoryChainSync(join(stateRoot, matchedRoot.name), matchedRoot.label + ' root')
        } catch (error) {
          recordStagingImport('Source image controlled root could not be verified', 'unsafe')
          preserve('source-image:' + imageId, error instanceof Error ? error.message : String(error), 'unsafe')
          warn('Preserved source image ' + imageId + ': its controlled root could not be verified')
          continue
        }
        const canonicalFile = realpathSync.native(resolvedPath)
        const canonicalParent = dirname(canonicalFile)
        const parentName = basename(canonicalParent)
        if (!sameResolvedPath(dirname(canonicalParent), canonicalPrivateRoot)
          || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(parentName)) {
          recordStagingImport('Source image is not inside a verified private staging directory', 'unverified')
          preserve('source-image:' + imageId, 'Source image is not inside a private per-import staging directory; preserved', 'unverified')
          warn('Preserved source image ' + imageId + ': it is not inside a private staging directory')
          continue
        }
        const expectedHash = typeof image.hash === 'string' && /^[a-f0-9]{64}$/.test(image.hash) ? image.hash : undefined
        if (expectedHash === undefined) {
          recordStagingImport('Signed task source hash is missing or invalid', 'unverified')
          preserve('source-image:' + imageId, 'Source image hash is missing from the signed task state; preserved', 'unverified')
          warn('Preserved source image ' + imageId + ': signed task hash is unavailable')
          continue
        }
        let currentHash
        try {
          currentHash = sha256(readFileSync(resolvedPath))
        } catch (error) {
          recordStagingImport('Source image content could not be verified', 'unverified')
          preserve('source-image:' + imageId, 'Source image content could not be verified: ' + (error instanceof Error ? error.message : String(error)), 'unverified')
          warn('Preserved source image ' + imageId + ': content could not be verified')
          continue
        }
        if (currentHash !== expectedHash) {
          recordStagingImport('Source image hash does not match signed task state', 'unverified')
          preserve('source-image:' + imageId, 'Source image hash does not match the signed task state; preserved', 'unverified')
          warn('Preserved source image ' + imageId + ': hash does not match the signed task state')
          continue
        }
        if (otherReferences.paths.has(pathComparisonKey(resolvedPath))
          || otherReferences.rawTexts.some((text) => text.includes(parentName))) {
          recordStagingImport('Source image copy may be shared with another task', 'shared')
          preserve('source-image:' + imageId, 'Source image copy may be shared with another task; preserved', 'shared')
          continue
        }
        let bucket = buckets.get(matchedRoot.name)
        if (!bucket) {
          bucket = { label: matchedRoot.label, canonicalRoot: canonicalPrivateRoot, dirs: new Map() }
          buckets.set(matchedRoot.name, bucket)
        }
        if (!bucket.dirs.has(canonicalParent)) bucket.dirs.set(canonicalParent, [])
        bucket.dirs.get(canonicalParent).push({
          id: imageId,
          hash: typeof image.hash === 'string' ? image.hash : undefined,
          path: resolvedPath,
          canonicalPath: canonicalFile,
        })
      }
      for (const bucket of buckets.values()) {
        let removedForBucket = false
        for (const [directoryPath, files] of bucket.dirs) {
          handledPrivateDirectories.add(directoryPath)
          for (const file of files) {
            await assertDeletionHeld()
            try {
              const beforeInfo = lstatSync(file.path)
              if (beforeInfo.isSymbolicLink() || !beforeInfo.isFile() || beforeInfo.nlink !== 1) {
                preserve('source-image:' + file.id, 'Private source copy changed before cleanup; preserved', 'unsafe')
                warn('Preserved private source copy that changed before deletion: ' + file.id)
                continue
              }
              const beforeCanonical = realpathSync.native(file.path)
              if (beforeCanonical !== file.canonicalPath || !isStrictDescendantPath(bucket.canonicalRoot, beforeCanonical)) {
                preserve('source-image:' + file.id, 'Private source copy path changed before cleanup; preserved', 'unsafe')
                warn('Preserved private source copy with changed canonical path: ' + file.id)
                continue
              }
              const beforeHash = sha256(readFileSync(file.path))
              if (beforeHash !== file.hash) {
                preserve('source-image:' + file.id, 'Private source copy hash does not match signed task state; preserved', 'unverified')
                warn('Preserved private source copy whose hash no longer matches signed task state: ' + file.id)
                continue
              }
              await assertDeletionHeld()
              const current = lstatSync(file.path)
              if (current.isSymbolicLink() || !current.isFile() || current.nlink !== 1
                || current.dev !== beforeInfo.dev || current.ino !== beforeInfo.ino) {
                preserve('source-image:' + file.id, 'Private source copy identity changed before deletion; preserved', 'unsafe')
                warn('Preserved private source copy whose identity changed before deletion: ' + file.id)
                continue
              }
              const canonical = realpathSync.native(file.path)
              if (canonical !== file.canonicalPath || !isStrictDescendantPath(bucket.canonicalRoot, canonical)) {
                preserve('source-image:' + file.id, 'Private source copy path changed before deletion; preserved', 'unsafe')
                warn('Preserved private source copy with changed canonical path before deletion: ' + file.id)
                continue
              }
              if (sha256(readFileSync(file.path)) !== file.hash) {
                preserve('source-image:' + file.id, 'Private source copy content changed before deletion; preserved', 'unverified')
                warn('Preserved private source copy whose content changed before deletion: ' + file.id)
                continue
              }
              unlinkSync(file.path)
              removedForBucket = true
            } catch (error) {
              if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
              const message = error instanceof Error ? error.message : String(error)
              if (/Task deletion lock|lost/i.test(message)) throw error
              preserve('source-image:' + file.id, message, 'cleanup-failed')
              warn('Private source copy cleanup failed for ' + file.id + ': ' + message)
            }
          }
          let directoryInfo
          try {
            directoryInfo = lstatSync(directoryPath)
            if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
              preserve('private-source-directory', 'Private source directory changed into an unsafe path; preserved', 'unsafe')
              warn('Preserved unsafe private source directory path')
            }
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
              preserve('private-source-directory', error instanceof Error ? error.message : String(error), 'unverified')
            }
            directoryInfo = undefined
          }
          await assertDeletionHeld()
          try {
            if (directoryInfo !== undefined) {
              const current = lstatSync(directoryPath)
              if (current.isSymbolicLink() || !current.isDirectory()
                || current.dev !== directoryInfo.dev || current.ino !== directoryInfo.ino
                || !sameResolvedPath(realpathSync.native(directoryPath), directoryPath)) {
                preserve('private-source-directory', 'Private source directory identity changed before cleanup; preserved', 'unsafe')
                warn('Preserved private source directory whose identity changed before cleanup')
                throw Object.assign(new Error('directory identity changed'), { code: 'IDENTITY_CHANGED' })
              }
            }
            const remaining = readdirSync(directoryPath)
            if (remaining.length === 0) {
              rmdirSync(directoryPath)
            } else if (files.some((file) => !existsSync(file.path))) {
              preserve('private-source-directory', 'Private source directory contains unreferenced files; preserved', 'unverified')
              warn('Preserved private source directory with unreferenced files')
            }
          } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'IDENTITY_CHANGED') continue
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
              const message = error instanceof Error ? error.message : String(error)
              if (/Task deletion lock|lost/i.test(message)) throw error
              preserve('private-source-directory', message, 'cleanup-failed')
              warn('Private source directory cleanup incomplete: ' + message)
            }
          }
        }
        if (removedForBucket && !removed.includes(bucket.label)) removed.push(bucket.label)
      }
      let canonicalSessionSourceRoot
      try {
        canonicalSessionSourceRoot = assertRealDirectoryChainSync(join(stateRoot, 'session-source'), 'Native session source')
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
          preserve('private-source-directory', error instanceof Error ? error.message : String(error), 'unsafe')
          warn('Preserved native source directories: their root could not be verified')
        }
      }
      if (canonicalSessionSourceRoot) {
        for (const [stagingId, entry] of sourceStagingImports) {
          const directoryPath = join(canonicalSessionSourceRoot, stagingId)
          if (handledPrivateDirectories.has(directoryPath)) continue
          await assertDeletionHeld()
          let info
          try {
            info = lstatSync(directoryPath)
          } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
            preserve('private-source-directory:' + stagingId, error instanceof Error ? error.message : String(error), 'unverified')
            warn('Preserved native source directory that could not be inspected: ' + stagingId)
            continue
          }
          if (info.isSymbolicLink() || !info.isDirectory()) {
            preserve('private-source-directory:' + stagingId, 'Native source staging path is not a real directory; preserved', 'unsafe')
            warn('Preserved unsafe native source staging path: ' + stagingId)
            continue
          }
          const canonical = realpathSync.native(directoryPath)
          if (!sameResolvedPath(dirname(canonical), canonicalSessionSourceRoot)) {
            preserve('private-source-directory:' + stagingId, 'Native source staging canonical path escaped its root; preserved', 'unsafe')
            warn('Preserved native source staging directory with unsafe canonical path: ' + stagingId)
            continue
          }
          if (entry.blockedReason) {
            preserve('private-source-directory:' + stagingId, entry.blockedReason + '; preserved', entry.blockedOwnership ?? 'unverified')
            warn('Preserved native source staging directory: ' + entry.blockedReason)
            continue
          }
          try {
            const remaining = readdirSync(canonical)
            if (remaining.length === 0) {
              rmdirSync(canonical)
              if (!removed.includes('native-source-copies')) removed.push('native-source-copies')
            } else {
              preserve('private-source-directory:' + stagingId, 'Private source directory contains unreferenced files; preserved', 'unverified')
              warn('Preserved private source directory with unreferenced files')
            }
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
              const message = error instanceof Error ? error.message : String(error)
              if (/Task deletion lock|lost/i.test(message)) throw error
              preserve('private-source-directory:' + stagingId, message, 'cleanup-failed')
              warn('Private source directory cleanup incomplete: ' + message)
            }
          }
        }
      }
    }

    const provenanceRootPath = join(stateRoot, 'session-source-provenance')
    let provenanceRoot
    try {
      provenanceRoot = assertRealDirectoryChainSync(provenanceRootPath, 'Native image provenance')
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') provenanceRoot = undefined
      else {
        preserve('native-provenance', error instanceof Error ? error.message : String(error), 'unsafe')
        warn('Preserved native provenance: its directory could not be verified')
        provenanceRoot = undefined
      }
    }
    if (provenanceRoot) {
      let entries = []
      try {
        entries = readdirSync(provenanceRoot)
      } catch (error) {
        preserve('native-provenance', error instanceof Error ? error.message : String(error), 'unverified')
        warn('Preserved native provenance: its directory could not be scanned')
      }
      const signedSourceKeys = state && Array.isArray(state.sourceImages)
        ? new Set(state.sourceImages
          .filter((image) => typeof image?.id === 'string' && typeof image?.hash === 'string' && /^[a-f0-9]{64}$/.test(image.hash))
          .map((image) => image.id + ':' + image.hash))
        : undefined
      let removedAny = false
      for (const name of entries) {
        if (!name.startsWith(taskId + '-') || !name.endsWith('.json')) continue
        await assertDeletionHeld()
        const path = join(provenanceRoot, name)
        let info
        try {
          info = lstatSync(path)
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
          preserve('native-provenance:' + name, error instanceof Error ? error.message : String(error), 'unverified')
          warn('Preserved native provenance file that could not be inspected: ' + name)
          continue
        }
        if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
          preserve('native-provenance:' + name, 'Provenance file is not a regular single-link file; preserved', 'unsafe')
          warn('Preserved unsafe native provenance file: ' + name)
          continue
        }
        const canonical = realpathSync.native(path)
        if (!sameResolvedPath(dirname(canonical), provenanceRoot)) {
          preserve('native-provenance:' + name, 'Provenance file canonical path escaped its directory; preserved', 'unsafe')
          warn('Preserved native provenance file with unsafe canonical path: ' + name)
          continue
        }
        let rawText
        let parsed
        try {
          rawText = readFileSync(path, 'utf8')
          parsed = JSON.parse(rawText)
        } catch {
          preserve('native-provenance:' + name, 'Provenance file is unreadable; preserved', 'unverified')
          warn('Preserved unreadable native provenance file: ' + name)
          continue
        }
        const importId = name.slice(0, -'.json'.length)
        if (!parsed || parsed.version !== 1 || parsed.importId !== importId
          || !importId.startsWith(taskId + '-') || !Array.isArray(parsed.references)) {
          preserve('native-provenance:' + name, 'Provenance file shape or task binding is unverified; preserved', 'unverified')
          warn('Preserved unverified native provenance file: ' + name)
          continue
        }
        if (signedSourceKeys) {
          const refKeys = parsed.references.map((reference) => (typeof reference?.id === 'string' && typeof reference?.sourceHash === 'string'
            ? reference.id + ':' + reference.sourceHash : undefined))
          const refsMatchState = refKeys.length > 0 && new Set(refKeys).size === refKeys.length
            && refKeys.every((key) => key !== undefined && signedSourceKeys.has(key))
          if (!refsMatchState) {
            preserve('native-provenance:' + name, 'Provenance references do not match the signed task source hashes; preserved', 'unverified')
            warn('Preserved native provenance whose hashes do not match the signed task state: ' + name)
            continue
          }
        }
        try {
          await assertDeletionHeld()
          const current = lstatSync(path)
          if (current.isSymbolicLink() || !current.isFile() || current.nlink !== 1
            || current.dev !== info.dev || current.ino !== info.ino) {
            preserve('native-provenance:' + name, 'Provenance file identity changed before deletion; preserved', 'unsafe')
            warn('Preserved native provenance file whose identity changed: ' + name)
            continue
          }
          if (realpathSync.native(path) !== canonical || readFileSync(path, 'utf8') !== rawText) {
            preserve('native-provenance:' + name, 'Provenance file changed before deletion; preserved', 'unsafe')
            warn('Preserved native provenance file whose content changed: ' + name)
            continue
          }
          unlinkSync(path)
          removedAny = true
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (/Task deletion lock|lost/i.test(message)) throw error
          preserve('native-provenance:' + name, message, 'cleanup-failed')
          warn('Native provenance cleanup failed for ' + name + ': ' + message)
        }
      }
      if (removedAny) removed.push('native-provenance')
      let removedStagingAny = false
      for (const [stagingId, stagingEntry] of sourceStagingImports) {
        const name = 'native-' + stagingId + '.json'
        const path = join(provenanceRoot, name)
        await assertDeletionHeld()
        let info
        try {
          info = lstatSync(path)
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
          preserve('native-staging-provenance:' + name, error instanceof Error ? error.message : String(error), 'unverified')
          warn('Preserved native staging provenance file that could not be inspected: ' + name)
          continue
        }
        if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
          preserve('native-staging-provenance:' + name, 'Staging provenance file is not a regular single-link file; preserved', 'unsafe')
          warn('Preserved unsafe native staging provenance file: ' + name)
          continue
        }
        const canonical = realpathSync.native(path)
        if (!sameResolvedPath(dirname(canonical), provenanceRoot)) {
          preserve('native-staging-provenance:' + name, 'Staging provenance canonical path escaped its directory; preserved', 'unsafe')
          warn('Preserved native staging provenance file with unsafe canonical path: ' + name)
          continue
        }
        if (stagingEntry.blockedReason) {
          preserve('native-staging-provenance:' + name, stagingEntry.blockedReason + '; staging provenance preserved', stagingEntry.blockedOwnership ?? 'unverified')
          warn('Preserved native staging provenance file: ' + stagingEntry.blockedReason)
          continue
        }
        const expectedKeys = stagingEntry.expectedKeys
        if (expectedKeys.size === 0) {
          preserve('native-staging-provenance:' + name, 'Staging provenance cannot be bound to persisted task source images; preserved', 'unverified')
          warn('Preserved unverified native staging provenance file: ' + name)
          continue
        }
        let rawText
        let parsed
        try {
          rawText = readFileSync(path, 'utf8')
          parsed = JSON.parse(rawText)
        } catch {
          preserve('native-staging-provenance:' + name, 'Staging provenance file is unreadable; preserved', 'unverified')
          warn('Preserved unreadable native staging provenance file: ' + name)
          continue
        }
        const importId = name.slice(0, -'.json'.length)
        const keys = Array.isArray(parsed?.references)
          ? parsed.references.map((reference) => (typeof reference?.id === 'string' && typeof reference?.sourceHash === 'string'
            ? reference.id + ':' + reference.sourceHash : undefined))
          : []
        const validShape = parsed && parsed.version === 1 && parsed.importId === importId
          && typeof parsed.sessionId === 'string'
          && keys.length === expectedKeys.size && keys.every((key) => key !== undefined && expectedKeys.has(key))
          && new Set(keys).size === keys.length
        if (!validShape) {
          preserve('native-staging-provenance:' + name, 'Staging provenance shape or source binding is unverified; preserved', 'unverified')
          warn('Preserved unverified native staging provenance file: ' + name)
          continue
        }
        try {
          await assertDeletionHeld()
          const current = lstatSync(path)
          if (current.isSymbolicLink() || !current.isFile() || current.nlink !== 1
            || current.dev !== info.dev || current.ino !== info.ino) {
            preserve('native-staging-provenance:' + name, 'Staging provenance identity changed before deletion; preserved', 'unsafe')
            warn('Preserved native staging provenance file whose identity changed: ' + name)
            continue
          }
          if (realpathSync.native(path) !== canonical || readFileSync(path, 'utf8') !== rawText) {
            preserve('native-staging-provenance:' + name, 'Staging provenance changed before deletion; preserved', 'unsafe')
            warn('Preserved native staging provenance file whose content changed: ' + name)
            continue
          }
          unlinkSync(path)
          removedStagingAny = true
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (/Task deletion lock|lost/i.test(message)) throw error
          preserve('native-staging-provenance:' + name, message, 'cleanup-failed')
          warn('Native staging provenance cleanup failed for ' + name + ': ' + message)
        }
      }
      if (removedStagingAny) removed.push('native-staging-provenance')
    }

    await assertDeletionHeld()
    const budgetPath = cloudBudgetRecordPath(stateRoot, taskId)
    let budgetInfo
    try {
      budgetInfo = lstatSync(budgetPath)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        preserve('cloud-budget', error instanceof Error ? error.message : String(error), 'unverified')
        warn('Preserved task cloud budget record: it could not be inspected')
      }
    }
    if (budgetInfo !== undefined) {
      let verifiedBudget = false
      try {
        verifiedBudget = verifiedCloudBudgetRecord(budgetPath, canonicalStateRoot, taskId, resolved.storageKey)
      } catch {
        verifiedBudget = false
      }
      preserve(
        'cloud-budget',
        verifiedBudget
          ? 'Task cloud budget ledger is retained as spend and replay evidence; preserved by deletion policy'
          : 'Task cloud budget record exists and is retained as budget evidence; preserved',
        verifiedBudget ? 'shared' : 'unverified',
      )
      if (!verifiedBudget) warn('Preserved task cloud budget record that could not be verified')
    }

    return report
  }

  const validateDeleteAgentTaskArgs = (args) => {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new HostToolError('INVALID_INPUT', 'delete_agent_task requires an object with taskId and expectedRevision')
    }
    const keys = Object.keys(args)
    if (keys.length !== 2 || !keys.includes('taskId') || !keys.includes('expectedRevision')) {
      throw new HostToolError('INVALID_INPUT', 'delete_agent_task accepts exactly taskId and expectedRevision; deletion confirmation must come from the user through the host question service')
    }
    if (typeof args.taskId !== 'string' || !publicationTaskIdPattern.test(args.taskId)) {
      throw new HostToolError('INVALID_INPUT', 'taskId must be a valid agent task id')
    }
    if (!Number.isSafeInteger(args.expectedRevision) || args.expectedRevision < 0) {
      throw new HostToolError('INVALID_INPUT', 'expectedRevision must be a non-negative safe integer')
    }
    return { taskId: args.taskId, expectedRevision: args.expectedRevision }
  }

  const deleteAgentTaskTool = {
    name: 'delete_agent_task',
    description: 'Permanently delete one agent task after obtaining explicit confirmation from the real user for that exact task and revision. Never accepts a model-provided confirmation; fails closed on active task operations or pending production publication receipts, preserves external originals, shared ledgers, task budget records and artifacts whose ownership cannot be verified, and reports removed/preserved items.',
    sideEffects: 'local-write',
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          status: { type: 'string' },
          taskId: { type: 'string' },
          deletedRevision: { type: 'integer' },
          tombstone: { type: 'object', additionalProperties: true },
          removed: { type: 'array', items: { type: 'string' } },
          preserved: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: { item: { type: 'string' }, reason: { type: 'string' }, ownership: { type: 'string' } },
              required: ['item', 'reason'],
            },
          },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['status', 'taskId', 'deletedRevision', 'removed', 'preserved', 'warnings'],
      },
      render: (_args, value) => renderToolOutput(value),
    },
    execute: async (args, exec = {}) => {
      const { taskId, expectedRevision } = validateDeleteAgentTaskArgs(args)
      if (typeof store.deleteTask !== 'function') {
        throw new HostToolError('UNSUPPORTED', 'Task deletion requires a host task store that supports durable deletion')
      }

      let state
      let alreadyDeleted = false
      try {
        state = await loadTaskForTool(taskId)
        if (state.revision !== expectedRevision) {
          throw new Error('Agent task revision conflict: expected ' + expectedRevision + ', found ' + state.revision)
        }
      } catch (error) {
        if (error instanceof Error && error.code === 'task-deleted') {
          const diagnostic = typeof store.diagnoseTaskDeletion === 'function'
            ? await store.diagnoseTaskDeletion(taskId, expectedRevision)
            : undefined
          if (diagnostic?.status === 'already-deleted') {
            alreadyDeleted = true
          } else if (diagnostic?.status === 'revision-conflict') {
            throw new Error('Agent task revision conflict: expected ' + expectedRevision + ', found ' + diagnostic.revision)
          } else {
            throw error
          }
        } else if (typeof store.diagnoseTaskDeletion === 'function') {
          let diagnostic
          try {
            diagnostic = await store.diagnoseTaskDeletion(taskId, expectedRevision)
          } catch {
            diagnostic = undefined
          }
          if (diagnostic?.status === 'not-found') throw new HostToolError('NOT_FOUND', 'Agent task does not exist: ' + taskId)
          if (diagnostic?.status === 'revision-conflict') {
            throw new Error('Agent task revision conflict: expected ' + expectedRevision + ', found ' + diagnostic.revision)
          }
          if (diagnostic?.status === 'unreadable' || diagnostic?.status === 'blocked') {
            const detail = diagnostic.reasons?.map((reason) => reason.message).filter(Boolean).join('; ')
            if (detail) throw new Error(detail)
          }
          throw error
        } else {
          throw error
        }
      }

      if ((activeTaskOperations.get(taskId) ?? 0) > 0) {
        throw new HostToolError('CONFLICT', 'Cannot delete agent task while an active task operation is in progress: ' + taskId)
      }
      const pendingBefore = pendingPublicationForTask(taskId)
      if (pendingBefore) throw new HostToolError('PENDING_PUBLICATION', pendingBefore)
      if (taskLeaseStore.activeOperationCount(taskId) > 0) {
        throw new HostToolError('CONFLICT', 'Cannot delete agent task while another task operation is in progress: ' + taskId)
      }
      if (taskLeaseStore.hasActiveDeletion(taskId)) {
        throw new HostToolError('CONFLICT', 'Agent task deletion is already in progress or requires recovery: ' + taskId)
      }

      if (typeof ctx.userQuestions?.ask !== 'function') {
        throw new HostToolError('SERVICE_UNAVAILABLE', 'Deleting an agent task requires the DSH user question service to confirm with the user')
      }
      const confirmationId = 'delete-agent-task-confirmation'
      const confirmOption = '确认永久删除'
      const cancelOption = '取消'
      const phaseDescription = alreadyDeleted ? '已删除' : state?.phase
      const asked = await ctx.userQuestions.ask({
        questions: [{
          id: confirmationId,
          header: '删除任务',
          question: '确认永久删除任务 ' + taskId + '（revision ' + expectedRevision
            + (phaseDescription ? '，当前阶段 ' + phaseDescription : '')
            + '）吗？此操作不可恢复：将移除任务状态及可验证归属的产物；外部原图、共享账本和无法验证归属的文件会保留并报告。',
          options: [{ label: confirmOption }, { label: cancelOption }],
          multiSelect: false,
        }],
        ...(exec.agent !== undefined ? { agent: exec.agent } : {}),
        signal: exec.signal,
      })
      if (exec.signal?.aborted) {
        const error = new Error('delete_agent_task was cancelled before deletion could proceed')
        error.name = 'AbortError'
        throw error
      }
      const answers = Array.isArray(asked?.answers) ? asked.answers : []
      const matchingAnswers = answers.filter((item) => item && item.id === confirmationId)
      const answer = matchingAnswers.length === 1 && answers.length === 1 ? matchingAnswers[0] : undefined
      const selected = Array.isArray(answer?.selected)
        ? answer.selected.filter((value) => typeof value === 'string').map((value) => value.trim()).filter(Boolean)
        : []
      const custom = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
      const confirmed = answer !== undefined && (
        (selected.length === 1 && selected[0] === confirmOption && (custom === '' || custom === confirmOption))
        || (selected.length === 0 && custom === confirmOption)
      )
      if (!confirmed) {
        throw new HostToolError('CONFIRMATION_REQUIRED', 'Task deletion requires explicit user confirmation for the exact task; the user did not confirm deletion of ' + taskId)
      }

      let gate
      if (deletingTasks.has(taskId)) {
        throw new HostToolError('CONFLICT', 'Agent task deletion is already in progress for: ' + taskId)
      }
      if ((activeTaskOperations.get(taskId) ?? 0) > 0) {
        throw new HostToolError('CONFLICT', 'Cannot delete agent task while an active task operation is in progress: ' + taskId)
      }
      deletingTasks.add(taskId)
      let deletionLease
      try {
        deletionLease = taskLeaseStore.acquireDeletion(taskId)
        if ((activeTaskOperations.get(taskId) ?? 0) > 0) {
          throw new HostToolError('CONFLICT', 'Cannot delete agent task while an active task operation is in progress: ' + taskId)
        }
        gate = {
          assertHeld: () => deletionLease.assertHeld(),
          release: () => {
            try {
              deletionLease.release()
            } catch (error) {
              console.warn('[xxj-design] Failed to release task deletion lease: ' + (error instanceof Error ? error.message : String(error)))
            } finally {
              deletingTasks.delete(taskId)
            }
          },
        }
      } catch (error) {
        if (deletionLease) {
          try { deletionLease.release() } catch { /* Preserve the original refusal. */ }
        }
        deletingTasks.delete(taskId)
        throw error
      }

      try {
        const pendingNow = pendingPublicationForTask(taskId)
        if (pendingNow) throw new HostToolError('PENDING_PUBLICATION', pendingNow)
        const result = await store.deleteTask(
          { kind: 'delete-agent-task', taskId, expectedRevision, userConfirmed: true },
          {
            assertDeletable: async (context) => {
              gate.assertHeld()
              if ((activeTaskOperations.get(taskId) ?? 0) > 0) {
                throw new HostToolError('CONFLICT', 'Cannot delete agent task while an active task operation is in progress: ' + taskId)
              }
              let activeOperations
              try {
                activeOperations = taskLeaseStore.activeOperationCount(taskId)
              } catch (error) {
                throw new HostToolError('CONFLICT', error instanceof Error ? error.message : String(error))
              }
              if (activeOperations > 0) {
                throw new HostToolError('CONFLICT', 'Cannot delete agent task while another task operation is in progress: ' + taskId)
              }
              const pending = pendingPublicationForTask(taskId)
              if (pending) throw new HostToolError('PENDING_PUBLICATION', pending)
              await context.assertOwnership()
              gate.assertHeld()
            },
            cleanupTaskArtifacts: async (context) => {
              gate.assertHeld()
              return cleanupDeletedTaskArtifacts({ ...context, lock: gate })
            },
          },
        )
        const value = result && typeof result === 'object' ? result : {}
        const deletedRevision = Number.isSafeInteger(value.deletedRevision) ? value.deletedRevision : expectedRevision
        return {
          ...value,
          status: typeof value.status === 'string' ? value.status : 'deleted',
          taskId: typeof value.taskId === 'string' ? value.taskId : taskId,
          deletedRevision,
          removed: Array.isArray(value.removed) ? [...value.removed] : [],
          preserved: Array.isArray(value.preserved) ? [...value.preserved] : [],
          warnings: Array.isArray(value.warnings) ? [...value.warnings] : [],
        }
      } finally {
        gate.release()
      }
    },
  }

  const nativeSessionTools = resolved.productUnderstandingMode === 'native-session'
    ? createNativeSessionSourceImageTools({ store, stateDirectory: resolved.stateDirectory, attachments: ctx.attachments })
    : undefined
  const production = agentTools.createAgentProductionTools({
    stateDirectory: resolved.stateDirectory,
    storageKey: resolved.storageKey,
    anchor,
    producer,
    publishAssets,
    discardAssets,
    reviewer,
    packageDirectory: resolved.packageDirectory,
    requireDelivery: resolved.requireDelivery,
    learningStore,
  })
  const readiness = agentTools.createAgentReadinessTool({
    stateDirectory: resolved.stateDirectory,
    storageKey: resolved.storageKey,
    anchor,
    learningStore,
  })

  const hostWrapTool = (name, description, parameters, timeoutMs, tool, options = {}) =>
    wrapTool(name, description, parameters, timeoutMs, tool, { ...options, taskOperations })

  const definitions = [
    ...(nativeSessionTools ? [hostWrapTool('get_agent_source_images', '读取当前任务的已验证源图，并把原生DSH图片附件展示给会话模型。', {
      type: 'object', additionalProperties: false,
      properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema },
      required: ['taskId', 'expectedRevision'],
    }, 120_000, nativeSessionTools.getAgentSourceImages, { render: nativeSessionTools.getAgentSourceImages.output.render })] : []),
    hostWrapTool('intake_agent_images', '验证并导入本机商品图或当前DSH会话图片附件，返回taskId、revision、sourceImages与下一步。', {
      type: 'object', additionalProperties: false, properties: { images: { type: 'array', items: imageInputSchema } }, required: ['images'],
    }, 120_000, intake.intakeAgentImages, {
      beforeExecute: async (args, exec) => {
        if (!Array.isArray(args.images)) return { args }
        for (const image of args.images) {
          if (!image || typeof image !== 'object' || typeof image.id !== 'string'
            || (typeof image.path === 'string') === (typeof image.attachmentId === 'string')) {
            throw new HostToolError('INVALID_INPUT', 'Each image requires exactly one of path or attachmentId')
          }
        }
        const nativeInputs = args.images.filter((image) => typeof image.attachmentId === 'string')
        if (nativeInputs.length === 0) return { args }
        if (nativeInputs.length !== args.images.length) {
          throw new HostToolError('UNSUPPORTED', 'Intake does not support mixing local paths and native attachments in one task')
        }
        const sessionId = exec.agent?.sessionId ?? exec.agent?.session?.id ?? exec.agent?.session?.sessionId
        if (typeof sessionId !== 'string' || !sessionId) throw new HostToolError('INVALID_INPUT', 'Native image import requires the current DSH session identity')
        const { importNativeAgentImages, ensureNativeTaskProvenance: verifyNativeTaskProvenance } = await import('./native-attachment-intake.js')
        const imported = await importNativeAgentImages({
          images: nativeInputs,
          agent: exec.agent,
          attachments: ctx.attachments,
          stateDirectory: resolved.stateDirectory,
          signal: exec.signal,
        })
        const cleanupUncommittedImport = async (error) => {
          try {
            await imported.cleanup()
            return error
          } catch (cleanupError) {
            const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
            let failure = error
            let annotated = false
            if (error && typeof error === 'object') {
              try {
                failure.message = (error instanceof Error ? error.message : String(error))
                  + '; cleanup of uncommitted imported copies failed: ' + cleanupMessage
                failure.cleanupError = cleanupError
                failure.cleanupFailed = true
                annotated = true
              } catch {
                // Wrap below when the original error cannot be annotated.
              }
            }
            if (!annotated) {
              const wrapped = new Error('Imported source cleanup failed after uncommitted intake error: ' + cleanupMessage,
                error instanceof Error ? { cause: error } : undefined)
              if (error && typeof error === 'object' && 'code' in error) wrapped.code = error.code
              wrapped.cleanupError = cleanupError
              wrapped.cleanupFailed = true
              failure = wrapped
            }
            return failure
          }
        }
        const annotateUnknownCommit = (error, candidateTaskId, reason) => {
          const detail = 'Native image intake failed with unknown commit status'
            + (candidateTaskId ? ' (candidate task ' + candidateTaskId + ')' : '')
            + ': ' + (error instanceof Error ? error.message : String(error))
            + (reason ? '; ' + reason : '')
            + '; imported source copies and isolated staging proof were preserved for manual inspection'
          let failure = error
          let annotated = false
          if (error instanceof Error) {
            try {
              error.message = detail
              error.commitStatusUnknown = true
              error.importedSourcesPreserved = true
              error.manualRecoveryRequired = true
              if (candidateTaskId) {
                error.taskId = candidateTaskId
                error.committedTaskId = candidateTaskId
              }
              annotated = true
            } catch {
              // Wrap below if the original error cannot be annotated.
            }
          }
          if (!annotated) {
            const wrapped = new Error(detail, error instanceof Error ? { cause: error } : undefined)
            if (error && typeof error === 'object' && 'code' in error) wrapped.code = error.code
            wrapped.commitStatusUnknown = true
            wrapped.importedSourcesPreserved = true
            wrapped.manualRecoveryRequired = true
            if (candidateTaskId) {
              wrapped.taskId = candidateTaskId
              wrapped.committedTaskId = candidateTaskId
            }
            failure = wrapped
          }
          return failure
        }
        const findCommittedNativeTask = async (images) => {
          const stateRoot = assertRealDirectoryChainSync(resolved.stateDirectory, 'Agent state directory')
          const stagingId = basename(dirname(imported.images[0].path))
          const importedPaths = new Set(images.map((image) => pathComparisonKey(resolve(image.path))))
          let entries
          try {
            entries = readdirSync(stateRoot, { withFileTypes: true })
          } catch (error) {
            return { status: 'unknown', reason: 'state directory scan failed: ' + (error instanceof Error ? error.message : String(error)) }
          }
          const candidateIds = new Set()
          let referenced = false
          for (const entry of entries) {
            const match = /^(agent_task_[a-f0-9]{24})/.exec(entry.name)
            if (!match) continue
            const candidateTaskId = match[1]
            const path = join(stateRoot, entry.name)
            let info
            try {
              info = lstatSync(path)
            } catch (error) {
              return { status: 'unknown', candidateTaskId, reason: 'task state marker could not be inspected: ' + (error instanceof Error ? error.message : String(error)) }
            }
            if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
              return { status: 'unknown', candidateTaskId, reason: 'task state marker is not a safe regular file' }
            }
            let text
            try {
              text = readFileSync(path, 'utf8')
            } catch (error) {
              return { status: 'unknown', candidateTaskId, reason: 'task state marker could not be read: ' + (error instanceof Error ? error.message : String(error)) }
            }
            if (text.includes(stagingId)) {
              referenced = true
              candidateIds.add(candidateTaskId)
            }
          }
          if (candidateIds.size > 1) {
            return { status: 'unknown', candidateTaskId: [...candidateIds][0], reason: 'multiple task files reference the imported copies' }
          }
          if (!referenced) return { status: 'not-committed' }
          const candidateTaskId = [...candidateIds][0]
          try {
            const persisted = await loadTaskForTool(candidateTaskId)
            const persistedPaths = new Set(persisted.sourceImages.map((image) => pathComparisonKey(resolve(image.path))))
            if (persistedPaths.size !== importedPaths.size || [...importedPaths].some((path) => !persistedPaths.has(path))) {
              return { status: 'unknown', candidateTaskId, reason: 'persisted task source images do not exactly match imported copies' }
            }
            return { status: 'committed', state: persisted, taskId: candidateTaskId }
          } catch (error) {
            return { status: 'unknown', candidateTaskId, reason: 'persisted task could not be verified: ' + (error instanceof Error ? error.message : String(error)) }
          }
        }
        let committed = false
        let committedTaskId
        let preserveImported = false
        let uncommittedCleanupHandled = false
        try {
          const images = imported.images.map((image) => ({ id: image.id, path: image.path }))
          let state
          let recoveredCommitted = false
          try {
            state = await intake.intakeAgentImages.execute({ images })
          } catch (intakeError) {
            const found = await findCommittedNativeTask(images)
            if (found.status === 'committed') {
              state = found.state
              recoveredCommitted = true
              committedTaskId = found.taskId
            } else if (found.status === 'not-committed') {
              uncommittedCleanupHandled = true
              throw await cleanupUncommittedImport(intakeError)
            } else {
              preserveImported = true
              throw annotateUnknownCommit(intakeError, found.candidateTaskId, found.reason)
            }
          }
          committed = recoveredCommitted || state.status === 'created'
          if (!committedTaskId) committedTaskId = state.taskId
          const referencesById = new Map(imported.references.map((reference) => [reference.id, reference]))
          if (referencesById.size !== imported.references.length || state.sourceImages.length !== referencesById.size
            || state.sourceImages.some((source) => referencesById.get(source.id)?.sourceHash !== source.hash)) {
            throw new HostToolError('CONFLICT', 'Imported references do not match the persisted task source images')
          }
          // A successful task must have verified, session-bound provenance.
          // This writes the task proof and re-reads it before reporting success.
          const ensureProvenance = resolved.ensureNativeTaskProvenance ?? verifyNativeTaskProvenance
          const provenanceArguments = {
            stateDirectory: resolved.stateDirectory,
            taskId: state.taskId,
            sessionId,
            sourceImages: state.sourceImages,
            references: imported.references.map((reference) => ({
              attachmentId: reference.attachmentId,
              sourceHash: reference.sourceHash,
              id: reference.id,
              mediaType: reference.mediaType,
              bytes: reference.bytes,
              width: reference.width,
              height: reference.height,
            })),
            signal: exec.signal,
          }
          let provenanceFailure
          for (let attempt = 1; attempt <= 3; attempt += 1) {
            try {
              await ensureProvenance(provenanceArguments)
              provenanceFailure = undefined
              break
            } catch (error) {
              provenanceFailure = error
              const retryable = error && typeof error === 'object' && ['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE', 'EPERM', 'EACCES'].includes(error.code)
              if (attempt >= 3 || !retryable) break
              if (exec.signal?.aborted) break
              await new Promise((resolve) => setTimeout(resolve, 25 * attempt))
            }
          }
          if (provenanceFailure !== undefined) throw provenanceFailure
          if (!committed) await imported.cleanup()
          return { args: { images }, persisted: state }
        } catch (error) {
          // Once core intake commits, its source files are durable task assets.
          // Never delete them merely because provenance persistence failed.
          if (!committed) {
            if (preserveImported || uncommittedCleanupHandled) throw error
            throw await cleanupUncommittedImport(error)
          }
          const detail = 'Native image task ' + committedTaskId
            + ' was committed, but provenance persistence or verification failed: '
            + (error instanceof Error ? error.message : String(error))
            + '; the task state, imported source copies and isolated staging proof were preserved; automatic provenance recovery is not available, so manual recovery is required'
          let failure = error
          let annotated = false
          if (error instanceof Error) {
            try {
              error.message = detail
              error.taskId = committedTaskId
              error.committedTaskId = committedTaskId
              error.taskCommitted = true
              error.importedSourcesPreserved = true
              error.manualRecoveryRequired = true
              annotated = true
            } catch {
              // Wrap below if the original error cannot be annotated.
            }
          }
          if (!annotated) {
            const wrapped = new Error(detail, error instanceof Error ? { cause: error } : undefined)
            if (error && typeof error === 'object' && 'code' in error) wrapped.code = error.code
            wrapped.taskId = committedTaskId
            wrapped.committedTaskId = committedTaskId
            wrapped.taskCommitted = true
            wrapped.importedSourcesPreserved = true
            wrapped.manualRecoveryRequired = true
            failure = wrapped
          }
          throw failure
        }
      },
      transform: (value, _args, _exec, prepared) => prepared.persisted ?? value,
    }),
    hostWrapTool('group_agent_images', '按商品语义把已导入图片分组。native-session 模式先调用 get_agent_source_images 查看图片，再显式提交 groups；dsh-llm 模式可省略 groups 使用插件自动分组。每个 sourceImageId 必须且只能属于一个商品组。', {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: taskIdSchema, expectedRevision: expectedRevisionSchema,
        groups: { type: 'array', items: groupInputSchema },
        requirements: requirementsSchema,
      },
      required: ['taskId', 'expectedRevision'],
    }, 180_000, intake.groupAgentImages),
    hostWrapTool('delete_agent_task', deleteAgentTaskTool.description, mutationParameters, 120_000, deleteAgentTaskTool, {
      trackTaskOperation: false,
    }),
    hostWrapTool('update_agent_requirements', '记录用户需求与处理选择。privacyAcknowledged=true 表示允许当前 DSH 会话处理商品图；cloudProcessing 仅授权后续云端图像生成，local-only 时保持 false。只允许在商品分析前、理解证据提交前更新。', {
      type: 'object', additionalProperties: false,
      properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, requirements: requirementsSchema },
      required: ['taskId', 'expectedRevision', 'requirements'],
    }, 120_000, requirements.updateAgentRequirements),
    hostWrapTool('analyze_agent_products', '原生Session模式先查看源图并提交候选理解；dsh-llm模式由插件调用视觉模型。candidate 必须符合声明的完整 Schema，不得包含 requirements、model、source、analyzedSourceHashes 或 answersRevision。证据不足时返回阻塞问题，不自动切换 Provider。', {
      type: 'object', additionalProperties: false,
      properties: { ...mutationParameters.properties, candidate: { ...candidateJsonSchema, description: productUnderstandingCandidateSchemaDescription } },
      required: ['taskId', 'expectedRevision'],
    }, 180_000, analysis.analyzeAgentProducts),
    hostWrapTool('propose_agent_skus', '为单个商品生成带源图证据的待确认SKU候选与规格矩阵；不会自动确认或生成新图。', {
      type: 'object', additionalProperties: false,
      properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, productId: { type: 'string' } },
      required: ['taskId', 'expectedRevision', 'productId'],
    }, 120_000, sku.proposeAgentSkus),
    hostWrapTool('confirm_agent_skus', '提交显式SKU候选决策，校验分类、属性、来源与规格冲突，并冻结确认快照。', {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, productId: { type: 'string' },
        confirmationRevision: { type: 'integer' },
        decisions: { type: 'array', items: skuDecisionSchema },
      },
      required: ['taskId', 'expectedRevision', 'productId', 'confirmationRevision', 'decisions'],
    }, 120_000, sku.confirmAgentSkus),
    hostWrapTool('sample_agent_directions', '为单个商品生成三方向真实本机样张，执行确定性六维评分（商品保真、品牌匹配、平台可读性、构图、差异化、真实感）并自动选优；仅调用本机ComfyUI。全部未过阈值时可为该商品自动重采，最多三轮，额度耗尽则返回明确失败原因。可选 sourceImageId 显式指定已校验源图，多图未指定时核心拒绝。', {
      type: 'object', additionalProperties: false, properties: {
        taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, productId: { type: 'string' },
        sourceImageId: { type: 'string', description: '可选：从该商品组已校验源图中显式选择方向采样使用的源图 ID；多图组缺省时由核心 fail closed。' },
      }, required: ['taskId', 'expectedRevision', 'productId'],
    }, 1_800_000, directions.sampleAgentDirections, {
      beforeExecute: async (args, exec) => {
        if (typeof args?.taskId !== 'string' || typeof args?.productId !== 'string') return { args }
        let state
        try {
          state = await loadTaskForTool(args.taskId)
        } catch {
          return { args }
        }
        const facts = state.productAnalyses?.find((item) => item.productId === args.productId)
        const profile = state.categoryProfile
        const adapter = createSessionDirectionPlanningAdapter({ ctx, agent: exec.agent, signal: exec.signal })
        if (!facts || !profile || !adapter) return { args }
        try {
          const plan = await adapter.build({
            facts,
            profile,
            requirements: state.requirements,
          }, { signal: exec.signal })
          return { args: { ...args, directionPlan: plan } }
        } catch {
          // The core tool falls back to the deterministic pool and marks source=fallback.
          return { args }
        }
      },
    }),
    hostWrapTool('plan_agent_delivery', '生成并签署完整商品页交付计划：动态主图/详情图、标题、卖点、规格、SKU源图映射和发布检查。签署后不可修改，所以分两步：先传 preview:true 预览（不签署），拿到标题/卖点候选、需用户确认的属性和必填物流字段；用 ask_agent_user_once 把这些决定一次问完用户；再不带 preview 提交，并在同一次调用里传入用户的选择。仍有待人工决定的检查项时拒绝签署。可选传入资产矩阵槽位数与平台，由矩阵决定槽位。', {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: taskIdSchema, expectedRevision: expectedRevisionSchema,
        preview: {
          type: 'boolean',
          description: 'true：只构建不签署，返回 products[].titleCandidates、sellingPointCandidates、attributes、requiredLogisticsFields、unresolvedChecks，任务状态不变。首次规划必须先预览。',
        },
        acceptUnresolvedChecks: {
          type: 'boolean',
          description: 'true：即使仍有需要人工决定的发布检查项也签署。这种计划签署后无法再补，永远到不了 publish-ready，也不会生成交付包；仅在用户明确接受时使用。',
        },
        assetMatrix: {
          type: 'object', additionalProperties: false,
          properties: {
            whiteBackground: { type: 'integer' },
            sellingPoint: { type: 'integer' },
            scene: { type: 'integer' },
            other: { type: 'integer' },
            generateListingCopy: { type: 'boolean' },
          },
          required: ['whiteBackground', 'sellingPoint', 'scene', 'other', 'generateListingCopy'],
        },
        platform: {
          type: 'object', additionalProperties: false,
          properties: { platform: { type: 'string' }, region: { type: 'string' }, language: { type: 'string' } },
          required: ['platform'],
        },
        seed: { type: 'integer' },
        products: {
          type: 'array',
          description: '每个商品组一项，必须覆盖任务的全部商品组。',
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              productId: { type: 'string', description: '商品组 productId。' },
              userFacts: {
                type: 'array',
                description: '用户明确提供的补充商品事实，每项形如 {key, value, source:"user", confidence:"high", evidenceRefs:[...], requiresUserConfirmation:false}；不能放模型推断。',
                items: { type: 'object' },
              },
              attributeDecisions: {
                type: 'array',
                description: '预览返回的 attributes 中 required 为 true 或 status 非 confirmed 的属性，逐项给出用户的决定：{key, status:"confirmed"|"rejected", value}。value 必须来自用户。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: { key: { type: 'string' }, status: { type: 'string', enum: ['confirmed', 'rejected'] }, value: { type: 'string' } },
                  required: ['key', 'status'],
                },
              },
              skus: { type: 'array', items: { type: 'object' } },
              skuClassificationDecisions: { type: 'array', items: { type: 'object' } },
              logistics: {
                type: 'object', additionalProperties: false,
                description: '类目必填的物流字段（见预览的 requiredLogisticsFields），值必须来自用户。',
                properties: {
                  dispatchTime: { type: 'string', description: '发货时效，如 48小时内。' },
                  dispatchLocation: { type: 'string', description: '发货地。' },
                  deliveryMethod: { type: 'string', description: '配送方式，如 快递。' },
                  returnService: { type: 'string', description: '售后承诺，如 七天无理由。' },
                },
              },
              selectedTitleCandidateId: { type: 'string', description: '用户选定的标题，取预览返回的 titleCandidates[].id。' },
              selectedSellingPointCandidateIds: { type: 'array', items: { type: 'string' }, description: '用户选定的卖点 id 列表，取预览返回的 sellingPointCandidates[].id。' },
            },
            required: ['productId'],
          },
        },
      },
      required: ['taskId', 'expectedRevision', 'products'],
    }, 600_000, delivery, {
      beforeExecute: async (args, exec) => {
        if (typeof args?.taskId !== 'string' || !Array.isArray(args?.products) || args.products.length === 0) return { args }
        let state
        try {
          state = await loadTaskForTool(args.taskId)
        } catch {
          return { args }
        }
        const profile = state.categoryProfile
        if (!profile) return { args }
        // A preview showed the model specific candidates; signing must offer the same ones
        // instead of asking the session model to write the copy again. Asking the user changes
        // the revision in between, so the pin follows the inputs the copy was written from.
        const fingerprint = JSON.stringify({
          products: state.productAnalyses,
          userFacts: args.products.map((product) => [product.productId, product.userFacts ?? []]),
          profile: profile.version,
          requirements: state.requirements,
          understandingObservations: state.understanding?.observations ?? [],
          directions: state.groups.map((group) => {
            const candidateId = state.selectedDirections?.[group.productId]?.candidateId
            return [group.productId, state.directionCandidates?.[group.productId]?.find((item) => item.id === candidateId) ?? null]
          }),
        })
        const pinned = args.preview === true ? undefined : deliveryPlanningPins.get(args.taskId)
        const reuseCopy = Boolean(pinned && pinned.fingerprint === fingerprint)
        if (!reuseCopy) deliveryPlanningPins.delete(args.taskId)
        const copyAdapter = reuseCopy ? undefined : createSessionCopyPlanningAdapter({ ctx, agent: exec.agent, signal: exec.signal })
        const moduleAdapter = args.assetMatrix ? createSessionModulePlanningAdapter({ ctx, agent: exec.agent, signal: exec.signal }) : undefined
        if (!copyAdapter && !moduleAdapter && !reuseCopy) return { args }
        const copyPlans = reuseCopy ? { ...pinned.copyPlans } : { ...(args.copyPlans ?? {}) }
        const copyPlanFallbackReasons = reuseCopy ? { ...pinned.copyPlanFallbackReasons } : { ...(args.copyPlanFallbackReasons ?? {}) }
        const modulePlans = { ...(args.modulePlans ?? {}) }
        for (const product of args.products) {
          if (typeof product?.productId !== 'string') continue
          const analysis = state.productAnalyses?.find((item) => item.productId === product.productId)
          if (!analysis) continue
          const merged = new Map(analysis.facts.map((fact) => [fact.key, fact]))
          for (const fact of Array.isArray(product.userFacts) ? product.userFacts : []) {
            const existing = merged.get(fact.key)
            if (!existing || existing.value === fact.value) merged.set(fact.key, fact)
          }
          const candidateId = state.selectedDirections?.[product.productId]?.candidateId
          const candidate = state.directionCandidates?.[product.productId]?.find((item) => item.id === candidateId)
          const facts = { ...analysis, facts: [...merged.values()] }
          const direction = candidate ? { name: candidate.name, narrative: candidate.structureDraft ?? candidate.rationale } : undefined
          if (copyAdapter) {
            try {
              copyPlans[product.productId] = await copyAdapter.build({
                facts,
                profile,
                requirements: state.requirements,
                ...(direction ? { direction } : {}),
              }, { signal: exec.signal })
            } catch (error) {
              copyPlanFallbackReasons[product.productId] = error instanceof HostToolError
                ? error.message
                : 'Session copy planner failed (' + (typeof error?.name === 'string' ? error.name : 'unknown error') + ')'
            }
          }
          if (moduleAdapter && args.assetMatrix) {
            try {
              const group = (state.groups ?? []).find((item) => item.productId === product.productId)
              const groupSourceIds = new Set(group?.sourceImageIds ?? [])
              const verifiedGroupSources = (state.sourceImages ?? [])
                .filter((source) => groupSourceIds.has(source.id))
                .map((source) => ({ id: source.id, width: source.width, height: source.height }))
              // Safe per-image semantic summaries from committed understanding evidence:
              // keep only observations whose evidence points at a source image in this
              // product group. Uncertainties/guesses never become facts.
              const committedObservations = (state.understanding?.observations ?? [])
                .filter((entry) => entry.productId === product.productId)
                .map((entry) => ({
                  productId: entry.productId,
                  observations: (entry.observations ?? [])
                    .map((observation) => ({
                      text: observation.text,
                      evidenceRefs: (observation.evidenceRefs ?? []).filter((ref) => typeof ref === 'string'
                        && ref.startsWith('source:') && groupSourceIds.has(ref.slice('source:'.length))),
                    }))
                    .filter((observation) => typeof observation.text === 'string' && observation.text.trim().length > 0
                      && observation.evidenceRefs.length > 0),
                }))
                .filter((entry) => entry.observations.length > 0)
              modulePlans[product.productId] = await moduleAdapter.build({
                config: args.assetMatrix,
                facts,
                requirements: state.requirements,
                ...(direction ? { direction } : {}),
                ...(verifiedGroupSources.length > 0 ? { sourceImages: verifiedGroupSources } : {}),
                ...(committedObservations.length > 0 ? { observations: committedObservations } : {}),
              }, { signal: exec.signal })
            } catch {
              // The core tool falls back per product and reports source=fallback with a reason.
            }
          }
        }
        const injected = {
          ...(Object.keys(copyPlans).length > 0 ? { copyPlans } : {}),
          ...(Object.keys(copyPlanFallbackReasons).length > 0 ? { copyPlanFallbackReasons } : {}),
          ...(Object.keys(modulePlans).length > 0 ? { modulePlans } : {}),
        }
        if (args.preview === true) deliveryPlanningPins.set(args.taskId, { fingerprint, copyPlans, copyPlanFallbackReasons, modulePlans })
        return { args: Object.keys(injected).length > 0 ? { ...args, ...injected } : args }
      },
      transform: async (value, args) => {
        // The plan is signed: the previewed candidates are now part of it.
        if (value && typeof value === 'object' && value.delivery) deliveryPlanningPins.delete(args.taskId)
        // D5: warn when the planned direction repeats a recently delivered skeleton.
        // This is a planning hint, never a gate; the real fingerprint is written after delivery.
        if (!value || typeof value !== 'object' || !value.delivery) return value
        try {
          const state = await loadTaskForTool(args.taskId)
          const ledger = await readAppearanceLedger(appearanceLedgerPath)
          if (ledger.length === 0) return value
          const notes = []
          for (const product of state.groups) {
            const candidateId = state.selectedDirections?.[product.productId]?.candidateId
            const candidate = state.directionCandidates?.[product.productId]?.find((item) => item.id === candidateId)
            if (!candidate) continue
            const planned = plannedAppearanceFingerprint({
              palette: candidate.palette,
              backgroundGuidance: candidate.backgroundGuidance,
              composition: candidate.composition,
              lighting: candidate.lighting,
            })
            const collisions = findAppearanceCollisions(planned, ledger)
            if (collisions.length === 0) continue
            notes.push(product.productId + '：' + describeAppearanceCollision(collisions[0]))
          }
          if (notes.length === 0) return value
          return { ...value, warnings: [...(value.warnings ?? []), ...notes] }
        } catch {
          return value
        }
      },
    }),
    hostWrapTool('ask_agent_user_once', '把当前需要用户决定的问题一次性提交给用户；必须使用此工具而非通用ask_user_question。传了 choices 的问题会向用户展示这些选项，用户也可以自行填写答案。返回的 answersToSubmit 必须原样作为 submit_agent_user_answers 的 answers 传入。', {
      type: 'object', additionalProperties: false, properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, questions: { type: 'array', items: questionInputSchema } }, required: ['taskId', 'expectedRevision', 'questions'],
    }, 1_800_000, questions.askAgentUserOnce, {
      beforeExecute: async (args, exec) => {
        const parsed = agentTools.askAgentUserOnceInputSchema.parse(args)
        const state = await loadTaskForTool(parsed.taskId)
        if (state.revision !== parsed.expectedRevision) {
          throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
        }
        // Validate against the analysis understanding and canonicalize choices before
        // opening the native UI. The same canonical questions are offered and persisted.
        let resolvedQuestions
        try {
          resolvedQuestions = agentTools.resolveAgentUserQuestions(state, parsed.questions)
        } catch (error) {
          throw new HostToolError('INVALID_INPUT', error instanceof Error ? error.message : String(error))
        }
        const asked = await ctx.userQuestions.ask({
          questions: resolvedQuestions.map((question) => ({
            id: question.id,
            question: question.question,
            header: question.kind,
            ...(question.choices ? { options: question.choices.map((label) => ({ label })) } : {}),
            multiSelect: false,
          })),
          ...(exec.agent !== undefined ? { agent: exec.agent } : {}),
          signal: exec.signal,
        })
        if (!asked || !Array.isArray(asked.answers)) {
          throw new HostToolError('INVALID_INPUT', 'User question service returned an invalid answer list')
        }
        const userAnswers = asked.answers.map((answer) => {
          if (!answer || typeof answer !== 'object' || typeof answer.id !== 'string' || !answer.id
            || !Array.isArray(answer.selected) || answer.selected.some((value) => typeof value !== 'string')
            || (answer.custom !== undefined && typeof answer.custom !== 'string')) {
            throw new HostToolError('INVALID_INPUT', 'User question service returned answers that do not match the asked question IDs')
          }
          return {
            id: answer.id,
            selected: [...answer.selected],
            ...(answer.custom !== undefined ? { custom: answer.custom } : {}),
          }
        })
        const askedIds = new Set(resolvedQuestions.map((question) => question.id))
        const seenAnswerIds = new Set()
        for (const answer of userAnswers) {
          if (!askedIds.has(answer.id) || seenAnswerIds.has(answer.id)) {
            throw new HostToolError('INVALID_INPUT', 'User question service returned answers that do not match the asked question IDs')
          }
          seenAnswerIds.add(answer.id)
          const question = resolvedQuestions.find((item) => item.id === answer.id)
          if (question?.choices) {
            answer.selected = answer.selected.map((label) => {
              const canonicalChoice = canonicalOfferedChoice(label, question.choices)
              if (canonicalChoice === undefined) {
                throw new HostToolError('INVALID_INPUT', 'User question service returned an option that was not offered for question: ' + answer.id)
              }
              return canonicalChoice
            })
          }
        }
        const expectedAnswers = expectedAnswersFromAsk(userAnswers)
        // Only a custom value the native UI returned for a canonical choice question is
        // trusted; model-supplied question.answer fields never grant custom authorization.
        const customAnswers = {}
        for (const answer of userAnswers) {
          const question = resolvedQuestions.find((item) => item.id === answer.id)
          if (question?.choices && answer.selected.some((choice) => !question.choices.includes(choice))) {
            throw new HostToolError('INVALID_INPUT', 'User question service returned an option that was not offered for question: ' + answer.id)
          }
          if (typeof answer.custom !== 'string' || !answer.custom.trim()) continue
          const value = Object.hasOwn(expectedAnswers, answer.id) ? expectedAnswers[answer.id] : undefined
          if (value === undefined) continue
          if (question?.choices && !question.choices.includes(value.trim())) {
            Object.defineProperty(customAnswers, answer.id, { value, enumerable: true, configurable: true, writable: true })
          }
        }
        for (const question of resolvedQuestions) {
          if (question.required && !Object.hasOwn(expectedAnswers, question.id)) {
            throw new HostToolError('INVALID_INPUT', 'User question service did not answer required question: ' + question.id)
          }
        }
        // The exact answers and revision are bound only after the state transition succeeds.
        return {
          args: { ...parsed, questions: resolvedQuestions },
          userAnswers,
          expectedAnswers,
          customAnswers,
          askedRevision: parsed.expectedRevision,
        }
      },
      transform: (value, args, _exec, prepared) => {
        pendingUserAnswers.set(args.taskId, {
          taskId: args.taskId,
          askedRevision: prepared.askedRevision,
          expectedRevision: value.revision,
          answers: prepared.expectedAnswers,
          customAnswers: prepared.customAnswers,
        })
        return {
          ...value,
          userAnswers: prepared.userAnswers,
          // The exact id -> text map submit_agent_user_answers accepts, so the model does not
          // have to convert the answer list itself and cannot reword what the user chose.
          answersToSubmit: prepared.expectedAnswers,
        }
      },
    }),
    hostWrapTool('submit_agent_user_answers', '提交用户明确答案并恢复此前阶段；answers 必须与 ask_agent_user_once 返回的 answersToSubmit 完全一致，不会自动重新分析商品。', {
      type: 'object', additionalProperties: false, properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, answers: { type: 'object', additionalProperties: true } }, required: ['taskId', 'expectedRevision', 'answers'],
    }, 120_000, questions.submitAgentUserAnswers, {
      beforeExecute: async (args) => {
        const { pending } = checkSubmittedAnswersMatchAsk(pendingUserAnswers, args)
        return {
          args,
          pending,
          toolContext: { trustedHostCustomAnswers: pending.customAnswers ?? {} },
        }
      },
      transform: (value, args, _exec, prepared) => {
        if (pendingUserAnswers.get(args.taskId) === prepared.pending) pendingUserAnswers.delete(args.taskId)
        return value
      },
    }),
    hostWrapTool('start_agent_production', '仅在全部商品已有通过门禁的选定方向时启动生产；审稿失败后可在无未决发布回执时显式重启新尝试。', mutationParameters, 120_000, production.startAgentProduction, {
      beforeExecute: async (args) => {
        await store.withTaskLease(args.taskId, async () => {
          const pending = pendingPublicationForTask(args.taskId)
          if (pending) {
            throw new HostToolError('PENDING_PUBLICATION', 'A pending production publication must be resolved before starting or restarting production: ' + pending)
          }
        })
        return { args }
      },
    }),
    hostWrapTool('complete_agent_production', '按宿主执行设置生成并原子提交资产：local 模式使用本机 ComfyUI；mixed 模式使用显式授权的云 Provider，每次请求前预留任务共享人民币额度，覆盖失败与打磨，缺少可信单次费用上界时按配置暂停或回退本机。', mutationParameters, 3_600_000, production.completeAgentProduction, {
      beforeExecute: async (args) => {
        const state = await loadTaskForTool(args.taskId)
        if (state.revision !== args.expectedRevision) {
          throw new Error('Agent task revision conflict: expected ' + args.expectedRevision + ', found ' + state.revision)
        }
        if (state.phase !== 'production') throw new Error('Production assets can only be produced during the production phase')
        const pending = pendingPublications.get(args.taskId)
        if (pending) {
          const currentAttempt = state.productionRun?.attempt ?? state.productionAttempt ?? 1
          if ((pending.productionAttempt ?? 1) !== currentAttempt) {
            throw new Error('A pending production publication belongs to a different attempt; receipt and assets were preserved')
          }
          await pending.rollback({ expectedRevision: state.revision, expectedPhase: state.phase })
        }
        await store.withTaskLease(args.taskId, async () => {
          const diskPending = pendingPublicationOnDisk(args.taskId)
          if (diskPending) throw new HostToolError('PENDING_PUBLICATION', diskPending)
        })
        return { args }
      },
      transform: async (value) => {
        // D5: write delivered assets into the local appearance ledger. Ledger failures
        // never block a committed delivery; they surface as warnings instead.
        if (!value || typeof value !== 'object' || value.phase !== 'review') return value
        try {
          const state = await loadTaskForTool(value.taskId)
          if (state.assets.length === 0) return value
          const existing = await readAppearanceLedger(appearanceLedgerPath)
          const seen = new Set(existing.map((entry) => entry.taskId + ':' + entry.assetId))
          const specs = new Map((state.delivery?.products ?? [])
            .flatMap((product) => product.imagePlan.items)
            .map((item) => [item.id, item]))
          const notes = []
          for (const asset of state.assets) {
            if (asset.role === 'white-background') continue
            if (seen.has(state.taskId + ':' + asset.assetId)) continue
            let fingerprint
            try {
              fingerprint = await computeAppearanceFingerprint({ imagePath: asset.path, expectedHash: asset.hash })
            } catch (error) {
              notes.push('外观指纹跳过 ' + asset.assetId + '：' + (error instanceof Error ? error.message : String(error)))
              continue
            }
            const spec = specs.get(asset.assetId)
            await appendAppearanceEntry(appearanceLedgerPath, {
              schemaVersion: APPEARANCE_LEDGER_SCHEMA_VERSION,
              taskId: state.taskId,
              productId: asset.productId,
              assetId: asset.assetId,
              role: asset.role,
              ...(spec?.styleDirectionId ? { styleId: spec.styleDirectionId } : {}),
              ...(spec?.directionId ? { directionId: spec.directionId } : {}),
              recordedAt: new Date().toISOString(),
              fingerprint,
            })
          }
          if (notes.length === 0) return value
          return {
            ...value,
            warnings: [...(value.warnings ?? []), ...notes],
          }
        } catch {
          return value
        }
      },
    }),
    hostWrapTool('review_agent_assets', '用宿主本地规则复核全部资产；needs-human按失败处理，绝不自动通过。', mutationParameters, 120_000, production.reviewAgentAssets),
    hostWrapTool('evaluate_agent_publish_readiness', '综合交付检查、类目预检与审核证据，生成签署的draft或publish-ready门禁。', mutationParameters, 120_000, readiness),
    hostWrapTool('package_agent_assets', '仅在发布就绪门禁通过后生成完整商品素材包（含各产品详情长图及其哈希证据），并完成任务。', mutationParameters, 120_000, production.packageAgentAssets),
  ]
  Object.defineProperty(definitions, 'close', {
    value: close,
    enumerable: false,
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const service = Object.freeze({
    listTools: () => definitions.map(({ name, description, timeoutMs }) => Object.freeze({ name, description, timeoutMs })),
    getTool: (name) => {
      const definition = byName.get(name)
      return definition ? Object.freeze({ name: definition.name, description: definition.description, timeoutMs: definition.timeoutMs }) : undefined
    },
    execute: async (name, args, exec = {}) => {
      const definition = byName.get(name)
      if (!definition) throw new HostToolError('UNKNOWN_TOOL', 'Unknown xxj-design tool: ' + name)
      return definition.execute(args, exec)
    },
    getTask: (taskId) => loadTaskForTool(taskId),
    getConfig: () => Object.freeze({
      stateDirectory: resolved.stateDirectory,
      outputDirectory: resolved.outputDirectory,
      packageDirectory: resolved.packageDirectory,
      learningDatabasePath: resolved.learningDatabasePath,
      workflowPath: resolved.workflowPath,
      comfyBaseUrl: sanitizeServiceUrl(resolved.comfyBaseUrl),
      categoryId: resolved.categoryProfile.categoryId,
      allowedSourceRoots: Object.freeze([...resolved.allowedSourceRoots]),
      guiEnabled: resolved.getGuiService !== undefined,
      productUnderstandingMode: resolved.productUnderstandingMode,
    }),
  })
  Object.defineProperty(definitions, 'service', { value: service, enumerable: false })
  Object.defineProperty(definitions, 'taskStore', { value: store, enumerable: false })
  Object.defineProperty(definitions, 'loadTaskForTool', { value: loadTaskForTool, enumerable: false })
  Object.defineProperty(definitions, 'publishAssets', { value: publishAssets, enumerable: false })
  Object.defineProperty(definitions, 'resolvedConfig', { value: resolved, enumerable: false })
  return definitions
  } catch (error) {
    close()
    throw error
  }
}


export async function registerHostTools(ctx, config = {}) {
  const definitions = createAgentHostTools(ctx, { ...config, requireDelivery: true })
  const registrations = []
  let disposed = false
  let definitionsClosed = false
  const dispose = async () => {
    if (disposed) return
    const cleanupErrors = []
    for (let index = registrations.length - 1; index >= 0; index -= 1) {
      try {
        await invokeRegistration(registrations[index].dispose)
        registrations.splice(index, 1)
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    if (!definitionsClosed) {
      try {
        await definitions.close()
        definitionsClosed = true
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, 'Agent host tool disposal failed')
    disposed = true
  }
  Object.defineProperty(dispose, 'service', { value: definitions.service, enumerable: false })
  Object.defineProperty(dispose, 'taskStore', { value: definitions.taskStore, enumerable: false })
  Object.defineProperty(dispose, 'resolvedConfig', { value: definitions.resolvedConfig, enumerable: false })
  try {
    for (const definition of definitions) {
      // Cordis effect disposers are callable thenables: awaiting the function
      // itself invokes its .then() and immediately disposes the registration.
      registrations.push({ dispose: resolveDisposer(ctx.tools.register(definition)) })
    }
    return dispose
  } catch (error) {
    try {
      await dispose()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Agent host tool registration failed and cleanup failed')
    }
    throw error
  }
}
