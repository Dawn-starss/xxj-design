import { AsyncLocalStorage } from 'node:async_hooks'
import { HostToolError, finalizeToolContent, renderToolOutput } from './errors.js'
import { invokeDisposer, invokeRegistration, resolveDisposer } from './lifecycle.js'
import { createDshProductGroupingAdapter, createDshProductUnderstandingAdapter } from './vision-understanding.js'
import { createNativeSessionSourceImageTools } from './native-session-tools.js'
import { createSessionPromptAdapter } from './prompt-adapter.js'
import { createSessionDirectionPlanningAdapter } from './direction-planning.js'
import { createSessionCopyPlanningAdapter } from './copy-planning.js'
import { createSessionModulePlanningAdapter } from './module-planning.js'
import { createSessionPolishReviewAdapter } from './polish-review.js'
import { runPolishLoop } from './polish-loop.js'
import { createTaskCloudBudget } from './cloud-budget.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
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
  safelyRemoveEmptyAgentDirectory,
  buildPrompt,
  PROMPT_VERSION,
  stableJson,
  composeAgentDetailPage,
  defaultDetailPagePath,
  getStyle,
  planAssets,
  reviewAsset,
  sha256,
  SharpProvider,
  tools as agentTools,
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
    assertPendingPublicationFileToken(finalToken, directoryToken)
    publicationFiles.receiptIdentities.set(receipt.taskId, finalToken)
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
  const { beforeExecute, transform, render } = options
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
      return executionContext.run({ signal: exec.signal, agent: exec.agent }, async () => {
        const prepared = beforeExecute ? await beforeExecute(args, exec) : { args }
        if (exec.signal?.aborted) {
          const error = new Error(name + ' was cancelled before the operation could commit')
          error.name = 'AbortError'
          throw error
        }
        const value = prepared.persisted ?? await tool.execute(prepared.args, { signal: exec.signal, ...(exec.agent !== undefined ? { agent: exec.agent } : {}) })
        // Cancellation is cooperative inside the operation. Once it returns,
        // report its real outcome instead of relabelling a committed result as
        // aborted merely because the caller's signal fired during the commit.
        return transform ? transform(value, prepared.args, exec, prepared) : value
      })
    },
  }
}

/** Renders the answers a real user gave into the id -> text map the state machine stores. */
function expectedAnswersFromAsk(userAnswers) {
  const answers = {}
  for (const answer of userAnswers) {
    const value = answer.custom !== undefined && answer.custom.trim() ? answer.custom : answer.selected.join('、')
    if (value.trim()) answers[answer.id] = value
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
    const submittedValue = typeof submitted[key] === 'string' ? submitted[key].trim() : undefined
    if (submittedValue !== expected[key].trim()) {
      throw new Error('answer for ' + key + ' must be exactly the value the user provided: ' + expected[key])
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
  const removeStagingDirectory = async (directory, cleanupToken = stagingCleanupTokens.get(directory)) => {
    if (!cleanupToken) throw new Error('Production staging cleanup token is unavailable; staging was preserved')
    await safelyRemoveAgentDirectory(directory, cleanupToken, { allowMissing: true, label: 'Production staging directory' })
    if (stagingCleanupTokens.get(directory) === cleanupToken) stagingCleanupTokens.delete(directory)
  }
  const executionProvider = (outputDir, executionSettings) => opaqueProvider(new ComfyProvider({
    baseUrl: executionSettings?.comfyBaseUrl || resolved.comfyBaseUrl,
    workflowPath: executionSettings?.workflowPath || resolved.workflowPath,
    sceneWorkflowPath: executionSettings?.sceneWorkflowPath || resolved.sceneWorkflowPath,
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
  let polishRun = { revisions: new Map(), only: undefined, variant: 'base', stagingDirectory: undefined }
  const produce = async (context) => {
    const persisted = await loadTaskForTool(context.taskId)
    const productionAttempt = assertHostProductionAttempt(context, persisted)
    const signal = executionContext.getStore()?.signal
    const sessionAgent = executionContext.getStore()?.agent
    const guiService = resolved.getGuiService ? resolved.getGuiService() : undefined
    const executionSettings = guiService ? await guiService.getExecutionSettings() : undefined
    assertOutputRootUnchanged()
    const stagingDirectory = polishRun.stagingDirectory ?? mkdtempSync(join(resolved.outputDirectory, '.agent-production-staging-'))
    if (!polishRun.stagingDirectory) polishRun.stagingDirectory = stagingDirectory
    const assets = []
    const routes = []
    let stagingToken = stagingCleanupTokens.get(stagingDirectory)
    try {
      if (!stagingToken) {
        stagingToken = await resolved.createAgentDirectoryCleanupToken(stagingDirectory, outputCanonicalDirectory, 'Production staging directory')
        stagingCleanupTokens.set(stagingDirectory, stagingToken)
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
          let source = facts.sourceImages.find((image) => image.id === spec.sourceImageId)
          if (!planned && !source) source = facts.sourceImages[0]
          if (!source) throw new Error('Product facts have no source image: ' + facts.productId)
          // Direction and style are signed into the delivery; resolve the full
          // direction contract from task state so both reach the prompt.
          const directionCandidate = spec.directionId
            ? (persisted.directionCandidates[facts.productId] ?? []).find((candidate) => candidate.directionId === spec.directionId)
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
          if (spec.role === 'white-background') {
            const sharpProvider = new SharpProvider({ outputDir: stagingDirectory })
            const sharpRequest = {
              idempotencyKey: 'agent-production:' + context.taskId + ':' + productionAttempt + (polishRun.variant === 'base' ? '' : ':' + polishRun.variant) + ':' + spec.id,
              assetSpec: spec,
              sourceImages: [source.path],
              prompt: buildStructuredPrompt(spec, facts, context.categoryProfile, directionContext),
              providerId: 'sharp',
              workflowId: 'sharp-composite-v1',
              budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
              privacy: { allowUpload: false },
            }
            const sharpResult = await sharpProvider.generate(sharpRequest, { signal })
            const sharpOutputPath = sharpResult.outputPaths[0]
            if (!sharpOutputPath) throw new Error('Sharp provider returned no output path for ' + spec.id)
            const sharpHash = sha256(readFileSync(sharpOutputPath))
            assets.push({
              assetId: spec.id,
              productId: facts.productId,
              role: spec.role,
              path: sharpOutputPath,
              hash: sharpHash,
              width: spec.width,
              height: spec.height,
            })
            routes.push({
              assetId: spec.id,
              assetHash: sharpHash,
              providerId: 'sharp',
              attempts: ['sharp'],
              fallbackUsed: false,
              cloudCalls: 0,
              model: sharpResult.model,
            })
            continue
          }
          // Adaptive prompt: the session model may author descriptive fields only; core
          // re-validates the patch and falls back to local rules when it does not pass.
          let structuredPrompt = buildStructuredPrompt(spec, facts, context.categoryProfile, directionContext)
          let promptSource = 'fallback'
          let promptVersion = PROMPT_VERSION
          const promptAdapter = createSessionPromptAdapter({ ctx, agent: sessionAgent })
          if (promptAdapter) {
            // The signed delivery item already carries the effective style (user
            // choice wins at planning time); fall back to the candidate's style
            // only when the item's value is missing or no longer resolvable.
            const styleProfile = getStyle(spec.styleDirectionId ?? '') ?? getStyle(directionCandidate?.styleId ?? '')
            try {
              const built = await buildPrompt({
                productFacts: facts,
                categoryProfile: context.categoryProfile,
                assetSpec: spec,
                ...(directionContext ? { direction: directionContext } : {}),
                ...(styleProfile ? { styleDirection: { id: styleProfile.id, direction: styleProfile.description } } : {}),
                provider: { id: 'comfyui', capabilities: { referenceImages: true, imageToImage: true, maskInpaint: true, textRendering: false, maxBatch: 1, supportedRatios: ['1:1', '4:5', '3:4', '16:9', '9:16'], localOnly: true } },
                budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
                revisionInstructions: polishRun.revisions.get(spec.id) ?? [],
                ...(executionSettings?.workflowId ? { workflowVersion: executionSettings.workflowId } : {}),
              }, { adapter: promptAdapter, signal })
              structuredPrompt = built.prompt
              promptSource = built.generation.mode === 'ai' ? 'ai' : 'fallback'
              promptVersion = built.audit.version
            } catch (error) {
              assertNotCancelled(signal, error)
              // Invalid model descriptions may use the deterministic prompt.
            }
          }
          assertNotCancelled(signal)
          // Hash only; the observation layer never stores prompt text.
          const promptHash = sha256(stableJson(structuredPrompt))
          const request = {
            idempotencyKey: 'agent-production:' + context.taskId + ':' + productionAttempt + (polishRun.variant === 'base' ? '' : ':' + polishRun.variant) + ':' + spec.id,
            assetSpec: spec,
            sourceImages: [source.path],
            prompt: structuredPrompt,
            providerId: 'comfyui',
            workflowId: executionSettings?.workflowId || 'product-fidelity-v1',
            budget: { allowCloud: false, maxCloudCalls: 0, maxTotalCalls: 1 },
            privacy: { allowUpload: false },
          }
          let result
          let attempts = ['comfyui']
          let failedCloudCalls = 0
          let fallbackReason = cloudConstructionFailure ? 'Cloud provider construction failed before any generation request' : undefined
          let reservation
          if (cloudProvider) {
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
          if (!outputPath) throw new Error('Generation provider returned no output path for ' + spec.id)
          const bytes = readFileSync(outputPath)
          const assetHash = sha256(bytes)
          assets.push({
            assetId: spec.id,
            productId: facts.productId,
            role: spec.role,
            path: outputPath,
            hash: assetHash,
            width: spec.width,
            height: spec.height,
          })
          routes.push({
            assetId: spec.id,
            assetHash,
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
    polishRun = { revisions: new Map(), only: undefined, variant: 'base', stagingDirectory: undefined }
    const base = await produce(context)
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
        polishRun = { revisions, only: new Set(assetIds), variant: 'polish-' + round, stagingDirectory: polishRun.stagingDirectory }
        const revised = await produce(context)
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
      writePublicationReceipt(record, resolved.stateDirectory, publicationFiles)
      pendingPublications.set(taskId, receipt)
      const warnings = []
      try {
        await resolved.cleanupPublishedStaging(stagingDirectory, stagingToken)
        if (stagingCleanupTokens.get(stagingDirectory) === stagingToken) stagingCleanupTokens.delete(stagingDirectory)
      } catch (error) {
        warnings.push('Production assets were published, but staging cleanup failed: ' + (error instanceof Error ? error.message : String(error)))
      }
      receipt.warnings = warnings
      return receipt
    } catch (error) {
      const cleanupErrors = []
      if (published) {
        try {
          if (receipt && pendingPublications.get(taskId) === receipt) await receipt.rollback({ expectedRevision: persisted.revision, expectedPhase: persisted.phase, ...(context.state ? { state: context.state } : {}) })
          else if (publicationToken) await safelyRemoveAgentDirectory(finalAssetsDirectory, publicationToken, { allowMissing: true, label: 'Production assets directory' })
          else throw new Error('Production publication cleanup token is unavailable; assets were preserved')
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
  const discardAssets = async (assets) => {
    const roots = new Set(assets.map((asset) => dirname(dirname(asset.path))))
    for (const root of roots) {
      const representative = assets.find((asset) => dirname(dirname(asset.path)) === root)
      const resolvedRoot = resolve(root)
      if (!representative || basename(dirname(representative.path)) !== 'assets' || !isStrictDescendantPath(resolved.outputDirectory, resolvedRoot)) {
        throw new Error('Refusing to discard production assets outside the host staging root')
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
    const status = assetReports.some((report) => report.status === 'failed')
      ? 'failed'
      : assetReports.some((report) => report.status === 'needs-human') ? 'needs-human' : 'passed'
    const reason = status === 'passed' ? undefined : assetReports.flatMap((report) => report.issues.map((issue) => report.assetId + ': ' + issue.code + ' ' + issue.message)).join('; ')
    return { status, ...(reason ? { reason } : {}), assetReports, checkedAt: new Date().toISOString(), reviewer: 'local-rules' }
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

  const definitions = [
    ...(nativeSessionTools ? [wrapTool('get_agent_source_images', '读取当前任务的已验证源图，并把原生DSH图片附件展示给会话模型。', {
      type: 'object', additionalProperties: false,
      properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema },
      required: ['taskId', 'expectedRevision'],
    }, 120_000, nativeSessionTools.getAgentSourceImages, { render: nativeSessionTools.getAgentSourceImages.output.render })] : []),
    wrapTool('intake_agent_images', '验证并导入本机商品图或当前DSH会话图片附件，返回taskId、revision、sourceImages与下一步。', {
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
        const { importNativeAgentImages, saveNativeImageProvenance } = await import('./native-attachment-intake.js')
        const imported = await importNativeAgentImages({
          images: nativeInputs,
          agent: exec.agent,
          attachments: ctx.attachments,
          stateDirectory: resolved.stateDirectory,
          signal: exec.signal,
        })
        let committed = false
        try {
          const images = imported.images.map((image) => ({ id: image.id, path: image.path }))
          const state = await intake.intakeAgentImages.execute({ images })
          committed = state.status === 'created'
          const referencesById = new Map(imported.references.map((reference) => [reference.id, reference]))
          if (referencesById.size !== imported.references.length || state.sourceImages.length !== referencesById.size
            || state.sourceImages.some((source) => referencesById.get(source.id)?.sourceHash !== source.hash)) {
            throw new HostToolError('CONFLICT', 'Imported references do not match the persisted task source images')
          }
          await saveNativeImageProvenance({
            stateDirectory: resolved.stateDirectory,
            taskId: state.taskId,
            sessionId,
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
          })
          if (!committed) await imported.cleanup()
          return { args: { images }, persisted: state }
        } catch (error) {
          // Once core intake commits, its source files are durable task assets.
          // Never delete them merely because provenance persistence failed.
          if (!committed) await imported.cleanup()
          throw error
        }
      },
      transform: (value, _args, _exec, prepared) => prepared.persisted ?? value,
    }),
    wrapTool('group_agent_images', '按商品语义把已导入图片分组。native-session 模式先调用 get_agent_source_images 查看图片，再显式提交 groups；dsh-llm 模式可省略 groups 使用插件自动分组。每个 sourceImageId 必须且只能属于一个商品组。', {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: taskIdSchema, expectedRevision: expectedRevisionSchema,
        groups: { type: 'array', items: groupInputSchema },
        requirements: requirementsSchema,
      },
      required: ['taskId', 'expectedRevision'],
    }, 180_000, intake.groupAgentImages),
    wrapTool('update_agent_requirements', '记录用户需求与处理选择。privacyAcknowledged=true 表示允许当前 DSH 会话处理商品图；cloudProcessing 仅授权后续云端图像生成，local-only 时保持 false。只允许在商品分析前、理解证据提交前更新。', {
      type: 'object', additionalProperties: false,
      properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, requirements: requirementsSchema },
      required: ['taskId', 'expectedRevision', 'requirements'],
    }, 120_000, requirements.updateAgentRequirements),
    wrapTool('analyze_agent_products', '原生Session模式先查看源图并提交候选理解；dsh-llm模式由插件调用视觉模型。candidate 必须符合声明的完整 Schema，不得包含 requirements、model、source、analyzedSourceHashes 或 answersRevision。证据不足时返回阻塞问题，不自动切换 Provider。', {
      type: 'object', additionalProperties: false,
      properties: { ...mutationParameters.properties, candidate: { ...candidateJsonSchema, description: productUnderstandingCandidateSchemaDescription } },
      required: ['taskId', 'expectedRevision'],
    }, 180_000, analysis.analyzeAgentProducts),
    wrapTool('propose_agent_skus', '为单个商品生成带源图证据的待确认SKU候选与规格矩阵；不会自动确认或生成新图。', {
      type: 'object', additionalProperties: false,
      properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, productId: { type: 'string' } },
      required: ['taskId', 'expectedRevision', 'productId'],
    }, 120_000, sku.proposeAgentSkus),
    wrapTool('confirm_agent_skus', '提交显式SKU候选决策，校验分类、属性、来源与规格冲突，并冻结确认快照。', {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, productId: { type: 'string' },
        confirmationRevision: { type: 'integer' },
        decisions: { type: 'array', items: skuDecisionSchema },
      },
      required: ['taskId', 'expectedRevision', 'productId', 'confirmationRevision', 'decisions'],
    }, 120_000, sku.confirmAgentSkus),
    wrapTool('sample_agent_directions', '为单个商品生成三方向真实本机样张，执行确定性六维评分（商品保真、品牌匹配、平台可读性、构图、差异化、真实感）并自动选优；仅调用本机ComfyUI。全部未过阈值时可为该商品自动重采，最多三轮，额度耗尽则返回明确失败原因。', {
      type: 'object', additionalProperties: false, properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, productId: { type: 'string' } }, required: ['taskId', 'expectedRevision', 'productId'],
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
    wrapTool('plan_agent_delivery', '生成并签署完整商品页交付计划：动态主图/详情图、标题、卖点、规格、SKU源图映射和发布检查。签署后不可修改，所以分两步：先传 preview:true 预览（不签署），拿到标题/卖点候选、需用户确认的属性和必填物流字段；用 ask_agent_user_once 把这些决定一次问完用户；再不带 preview 提交，并在同一次调用里传入用户的选择。仍有待人工决定的检查项时拒绝签署。可选传入资产矩阵槽位数与平台，由矩阵决定槽位。', {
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
          profile: profile.version,
          requirements: state.requirements,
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
            } catch {
              // The core tool falls back per product and reports source=fallback with a reason.
            }
          }
          if (moduleAdapter && args.assetMatrix) {
            try {
              modulePlans[product.productId] = await moduleAdapter.build({
                config: args.assetMatrix,
                facts,
                requirements: state.requirements,
                ...(direction ? { direction } : {}),
              }, { signal: exec.signal })
            } catch {
              // The core tool falls back per product and reports source=fallback with a reason.
            }
          }
        }
        const injected = {
          ...(Object.keys(copyPlans).length > 0 ? { copyPlans } : {}),
          ...(Object.keys(modulePlans).length > 0 ? { modulePlans } : {}),
        }
        if (args.preview === true) deliveryPlanningPins.set(args.taskId, { fingerprint, copyPlans, modulePlans })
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
    wrapTool('ask_agent_user_once', '把当前需要用户决定的问题一次性提交给用户；必须使用此工具而非通用ask_user_question。传了 choices 的问题，用户答案必须是其中一项。返回的 answersToSubmit 必须原样作为 submit_agent_user_answers 的 answers 传入。', {
      type: 'object', additionalProperties: false, properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, questions: { type: 'array', items: questionInputSchema } }, required: ['taskId', 'expectedRevision', 'questions'],
    }, 1_800_000, questions.askAgentUserOnce, {
      beforeExecute: async (args, exec) => {
        const parsed = agentTools.askAgentUserOnceInputSchema.parse(args)
        const state = await loadTaskForTool(parsed.taskId)
        if (state.revision !== parsed.expectedRevision) {
          throw new Error('Agent task revision conflict: expected ' + parsed.expectedRevision + ', found ' + state.revision)
        }
        if (state.phase === 'awaiting-user' || state.blockingQuestions.length > 0) {
          throw new Error('Agent task already has pending user questions')
        }
        const asked = await ctx.userQuestions.ask({
          questions: parsed.questions.map((question) => ({
            id: question.id,
            question: question.question,
            header: question.kind,
            ...(question.choices ? { options: question.choices.map((label) => ({ label })) } : {}),
            multiSelect: false,
          })),
          ...(exec.agent !== undefined ? { agent: exec.agent } : {}),
          signal: exec.signal,
        })
        const userAnswers = asked.answers.map((answer) => ({
          id: answer.id,
          selected: [...answer.selected],
          ...(answer.custom !== undefined ? { custom: answer.custom } : {}),
        }))
        // A user who types their own answer instead of picking an offered option is still
        // answering: drop the option list for that question so the answer can be committed.
        // The guard below still requires the submitted text to be exactly what the user gave.
        const answersById = new Map(userAnswers.map((answer) => [answer.id, answer]))
        const commitQuestions = parsed.questions.map((question) => {
          if (!question.choices) return question
          const answer = answersById.get(question.id)
          const value = answer ? expectedAnswersFromAsk([answer])[question.id] : undefined
          if (value === undefined || question.choices.includes(value)) return question
          // Drop the key entirely: an explicit undefined would be signed in memory but
          // dropped when the state is written as JSON, invalidating its signature.
          const { choices: _choices, ...rest } = question
          return rest
        })
        // The answers handed back here are the only values submit_agent_user_answers
        // may commit; otherwise a model can invent "user" answers without ever asking.
        pendingUserAnswers.set(parsed.taskId, {
          askedRevision: parsed.expectedRevision,
          expectedRevision: parsed.expectedRevision + 1,
          answers: expectedAnswersFromAsk(userAnswers),
        })
        return { args: { ...parsed, questions: commitQuestions }, userAnswers }
      },
      transform: (value, _args, _exec, prepared) => ({
        ...value,
        userAnswers: prepared.userAnswers,
        // The exact id -> text map submit_agent_user_answers accepts, so the model does not
        // have to convert the answer list itself and cannot reword what the user chose.
        answersToSubmit: expectedAnswersFromAsk(prepared.userAnswers),
      }),
    }),
    wrapTool('submit_agent_user_answers', '提交用户明确答案并恢复此前阶段；answers 必须与 ask_agent_user_once 返回的 answersToSubmit 完全一致，不会自动重新分析商品。', {
      type: 'object', additionalProperties: false, properties: { taskId: taskIdSchema, expectedRevision: expectedRevisionSchema, answers: { type: 'object', additionalProperties: true } }, required: ['taskId', 'expectedRevision', 'answers'],
    }, 120_000, questions.submitAgentUserAnswers, {
      beforeExecute: async (args) => checkSubmittedAnswersMatchAsk(pendingUserAnswers, args),
      transform: (value, args, _exec, prepared) => {
        if (pendingUserAnswers.get(args.taskId) === prepared.pending) pendingUserAnswers.delete(args.taskId)
        return value
      },
    }),
    wrapTool('start_agent_production', '仅在全部商品已有通过门禁的选定方向时启动生产；审稿失败后可在无未决发布回执时显式重启新尝试。', mutationParameters, 120_000, production.startAgentProduction, {
      beforeExecute: async (args) => {
        if (pendingPublications.has(args.taskId)) {
          throw new Error('A pending production publication must be resolved before starting or restarting production')
        }
        return { args }
      },
    }),
    wrapTool('complete_agent_production', '按宿主执行设置生成并原子提交资产：local 模式使用本机 ComfyUI；mixed 模式使用显式授权的云 Provider，每次请求前预留任务共享人民币额度，覆盖失败与打磨，缺少可信单次费用上界时按配置暂停或回退本机。', mutationParameters, 3_600_000, production.completeAgentProduction, {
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
    wrapTool('review_agent_assets', '用宿主本地规则复核全部资产；needs-human按失败处理，绝不自动通过。', mutationParameters, 120_000, production.reviewAgentAssets),
    wrapTool('evaluate_agent_publish_readiness', '综合交付检查、类目预检与审核证据，生成签署的draft或publish-ready门禁。', mutationParameters, 120_000, readiness),
    wrapTool('package_agent_assets', '仅在发布就绪门禁通过后生成并复验完整交付文件夹、联系表与证据包，完成任务状态；随后在同一输出根下合成详情长图。', mutationParameters, 120_000, production.packageAgentAssets, {
      // The complete-v1 folder contract stays untouched: the long page is written to a
      // sibling directory after packaging commits, so a composition failure can never
      // invalidate an already-verified package.
      transform: async (value) => {
        if (!value || typeof value !== 'object' || value.phase !== 'completed') return value
        try {
          const state = await loadTaskForTool(value.taskId)
          if (state.phase !== 'completed' || !state.packagePath || state.review.status !== 'passed') {
            return { ...value, detailPage: { status: 'skipped', reason: 'task is not in a composable completed state' } }
          }
          const group = state.groups[0]
          if (!group) return { ...value, detailPage: { status: 'skipped', reason: 'task has no product group' } }
          const platform = state.requirements?.platform
          const supportedPlatform = ['taobao', 'tmall', '1688', 'amazon', 'tiktok', 'shopify'].includes(platform)
            ? platform
            : undefined
          if (!supportedPlatform) {
            return { ...value, detailPage: { status: 'skipped', reason: 'platform has no detail-page profile: ' + String(platform) } }
          }
          const root = resolve(resolved.outputDirectory, 'detail-pages', value.taskId)
          const evidence = await composeAgentDetailPage(state, group.productId, {
            platform: { platform: supportedPlatform },
            outputPath: defaultDetailPagePath(root, group.productId),
          })
          return { ...value, detailPage: { status: 'composed', ...evidence } }
        } catch (error) {
          return { ...value, detailPage: { status: 'failed', reason: error instanceof Error ? error.message : String(error) } }
        }
      },
    }),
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
