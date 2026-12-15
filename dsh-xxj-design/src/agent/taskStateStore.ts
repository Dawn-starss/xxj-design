import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, open, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { sha256 } from '../core/hash.ts'
import { AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION, AGENT_LEARNING_RECEIPT_SCHEMA_VERSION, AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION, AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION, AGENT_SKU_STATE_SCHEMA_VERSION, AGENT_TASK_SCHEMA_VERSION, AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION, LEGACY_AGENT_TASK_SCHEMA_VERSION, PREVIOUS_AGENT_TASK_SCHEMA_VERSION, migrateAgentTaskStateFromV6, migrateAgentTaskStateFromV7, migrateAgentTaskStateFromV8, migrateAgentTaskStateFromV9, migrateAgentTaskStateFromV10, migrateAgentTaskStateFromV11, migrateAgentTaskStateFromV12, migrateAgentTaskStateFromV13, restoreAgentTaskState, type AgentTaskState } from './interaction.ts'
import { signCanonicalPayload, verifyCanonicalPayloadSignature } from './stateSigning.ts'
import type { LearningStore } from '../learning/store.ts'
import { assertCompletedAgentLearningProjection, recoverAgentLearningProjection } from './learningProjection.ts'
import { recordTaskRecipeObservations } from '../learning/recipeObservationTask.ts'

const nonEmptyString = z.string().trim().min(1)
const taskIdPattern = /^agent_task_[a-f0-9]{24}$/
const defaultLockTimeoutMs = 10_000
const defaultLockStaleMs = 120_000
const defaultLockHeartbeatMs = 5_000
const defaultLockPollMs = 25
const taskStateLockSchemaVersion = 1

const agentTaskStateHeadSchema = z.object({
  schemaVersion: z.union([z.literal(LEGACY_AGENT_TASK_SCHEMA_VERSION), z.literal(PREVIOUS_AGENT_TASK_SCHEMA_VERSION), z.literal(AGENT_LEARNING_RECEIPT_SCHEMA_VERSION), z.literal(AGENT_SKU_STATE_SCHEMA_VERSION), z.literal(AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION), z.literal(AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION), z.literal(AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION), z.literal(AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION), z.literal(AGENT_TASK_SCHEMA_VERSION)]),
  taskId: nonEmptyString.regex(taskIdPattern),
  revision: z.number().int().nonnegative(),
  stateHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

const agentTaskStateAnchorRecordSchema = agentTaskStateHeadSchema

const agentTaskStateIntentSchema = z.object({
  schemaVersion: z.union([z.literal(LEGACY_AGENT_TASK_SCHEMA_VERSION), z.literal(PREVIOUS_AGENT_TASK_SCHEMA_VERSION), z.literal(AGENT_LEARNING_RECEIPT_SCHEMA_VERSION), z.literal(AGENT_SKU_STATE_SCHEMA_VERSION), z.literal(AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION), z.literal(AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION), z.literal(AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION), z.literal(AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION), z.literal(AGENT_TASK_SCHEMA_VERSION)]),
  taskId: nonEmptyString.regex(taskIdPattern),
  revision: z.number().int().nonnegative(),
  stateHash: z.string().regex(/^[a-f0-9]{64}$/),
  baseRevision: z.number().int().nonnegative().nullable(),
  baseStateHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  serializedState: z.string().min(1),
  signature: z.string().regex(/^[a-f0-9]{64}$/),
}).strict().superRefine((value, context) => {
  if ((value.baseRevision === null) !== (value.baseStateHash === null)) {
    context.addIssue({ code: 'custom', message: 'Agent task state intent base revision and hash must be provided together' })
  }
})

export type AgentTaskStateHead = z.infer<typeof agentTaskStateHeadSchema>
export type AgentTaskStateAnchorRecord = z.infer<typeof agentTaskStateAnchorRecordSchema>
type AgentTaskStateIntent = z.infer<typeof agentTaskStateIntentSchema>
type AgentTaskStateIntentPayload = Omit<AgentTaskStateIntent, 'signature'>

export const AGENT_TASK_DELETION_TOMBSTONE_VERSION = 1 as const
const agentTaskStateSchemaVersionSchema = z.union([z.literal(LEGACY_AGENT_TASK_SCHEMA_VERSION), z.literal(PREVIOUS_AGENT_TASK_SCHEMA_VERSION), z.literal(AGENT_LEARNING_RECEIPT_SCHEMA_VERSION), z.literal(AGENT_SKU_STATE_SCHEMA_VERSION), z.literal(AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION), z.literal(AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION), z.literal(AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION), z.literal(AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION), z.literal(AGENT_TASK_SCHEMA_VERSION)])
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** Durable proof that a task was deliberately deleted; it must outlive every state file. */
export const agentTaskDeletionTombstoneSchema = z.object({
  version: z.literal(AGENT_TASK_DELETION_TOMBSTONE_VERSION),
  taskId: nonEmptyString.regex(taskIdPattern),
  deletedFromSchemaVersion: agentTaskStateSchemaVersionSchema,
  deletedFromRevision: z.number().int().nonnegative(),
  deletedFromStateHash: z.string().regex(/^[a-f0-9]{64}$/),
  deletionId: z.string().regex(uuidPattern),
  deletedAt: nonEmptyString,
}).strict()
export type AgentTaskDeletionTombstone = z.infer<typeof agentTaskDeletionTombstoneSchema>

/**
 * The trusted high-water record written alongside a deletion tombstone. It
 * advances past the deleted revision so stale states can never satisfy the
 * anchor again, even if the separate tombstone marker is lost or replaced.
 */
export function agentTaskDeletionHighWaterHash(tombstone: AgentTaskDeletionTombstone): string {
  return sha256(JSON.stringify({
    kind: 'agent-task-deletion-high-water-v1',
    taskId: tombstone.taskId,
    deletionId: tombstone.deletionId,
    deletedFromSchemaVersion: tombstone.deletedFromSchemaVersion,
    deletedFromRevision: tombstone.deletedFromRevision,
    deletedFromStateHash: tombstone.deletedFromStateHash,
  }))
}

export function agentTaskDeletionHighWaterRecord(tombstone: AgentTaskDeletionTombstone): AgentTaskStateAnchorRecord {
  return Object.freeze({
    schemaVersion: tombstone.deletedFromSchemaVersion,
    taskId: tombstone.taskId,
    revision: tombstone.deletedFromRevision + 1,
    stateHash: agentTaskDeletionHighWaterHash(tombstone),
  })
}

const agentTaskDeletionIntentSchema = z.object({
  kind: z.literal('delete-agent-task'),
  taskId: nonEmptyString.regex(taskIdPattern),
  expectedRevision: z.number().int().nonnegative(),
  userConfirmed: z.literal(true),
}).strict()
export interface AgentTaskDeletionIntent {
  readonly kind: 'delete-agent-task'
  readonly taskId: string
  readonly expectedRevision: number
  readonly userConfirmed: true
}

export interface AgentTaskDeletionContext {
  readonly taskId: string
  readonly expectedRevision: number
  readonly state: AgentTaskState
  readonly assertOwnership: () => Promise<void>
}

export interface AgentTaskDeletionCleanupContext {
  readonly taskId: string
  readonly expectedRevision: number
  readonly tombstone: AgentTaskDeletionTombstone
  readonly state: AgentTaskState | undefined
  readonly assertOwnership: () => Promise<void>
}

export type AgentTaskDeletionPreservedOwnership = 'unverified' | 'external' | 'shared' | 'unsafe' | 'cleanup-failed' | 'blocked'

export interface AgentTaskDeletionPreservedItem {
  readonly item: string
  readonly reason: string
  readonly ownership?: AgentTaskDeletionPreservedOwnership
}

export interface AgentTaskArtifactCleanupReport {
  readonly removed?: readonly string[]
  readonly preserved?: readonly AgentTaskDeletionPreservedItem[]
  readonly warnings?: readonly string[]
}

export interface AgentTaskDeletionOptions {
  readonly now?: () => string
  /** Runs inside the task lease after state/intent verification and before tombstone persistence. */
  readonly assertDeletable?: (context: AgentTaskDeletionContext) => Promise<void> | void
  /** Runs inside the task lease after tombstone persistence; must be idempotent for crash retries. */
  readonly cleanupTaskArtifacts?: (context: AgentTaskDeletionCleanupContext) => Promise<AgentTaskArtifactCleanupReport | void> | AgentTaskArtifactCleanupReport | void
}

export interface AgentTaskDeletionResult {
  readonly status: 'deleted' | 'already-deleted'
  readonly taskId: string
  readonly deletedRevision: number
  readonly tombstone: AgentTaskDeletionTombstone
  readonly removed: readonly string[]
  readonly preserved: readonly AgentTaskDeletionPreservedItem[]
  readonly warnings: readonly string[]
}

export interface AgentTaskDeletionDiagnosticReason {
  readonly code: string
  readonly message: string
}

export interface AgentTaskDeletionDiagnostic {
  readonly taskId: string
  readonly expectedRevision?: number
  readonly deletable: boolean
  readonly status: 'deletable' | 'already-deleted' | 'revision-conflict' | 'blocked' | 'unreadable' | 'not-found'
  readonly revision?: number
  readonly schemaVersion?: number
  readonly pendingIntent?: boolean
  readonly tombstone?: AgentTaskDeletionTombstone
  readonly reasons: readonly AgentTaskDeletionDiagnosticReason[]
}

export class AgentTaskDeletionError extends Error {
  readonly code: string
  readonly tombstone?: AgentTaskDeletionTombstone
  readonly diagnostic?: AgentTaskDeletionDiagnostic

  constructor(code: string, message: string, options: { cause?: unknown; tombstone?: AgentTaskDeletionTombstone; diagnostic?: AgentTaskDeletionDiagnostic } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'AgentTaskDeletionError'
    this.code = code
    if (options.tombstone) this.tombstone = options.tombstone
    if (options.diagnostic) this.diagnostic = options.diagnostic
  }
}

export class AgentTaskDeletionBlockedError extends AgentTaskDeletionError {
  constructor(code: string, message: string, options: { cause?: unknown; tombstone?: AgentTaskDeletionTombstone; diagnostic?: AgentTaskDeletionDiagnostic } = {}) {
    super(code, message, options)
    this.name = 'AgentTaskDeletionBlockedError'
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function tombstoneMatchesTarget(tombstone: AgentTaskDeletionTombstone, expected: AgentTaskStateAnchorRecord): boolean {
  return tombstone.taskId === expected.taskId
    && tombstone.deletedFromSchemaVersion === expected.schemaVersion
    && tombstone.deletedFromRevision === expected.revision
    && tombstone.deletedFromStateHash === expected.stateHash
}

function normalizeAgentTaskCleanupReport(value: unknown): { removed: string[]; preserved: AgentTaskDeletionPreservedItem[]; warnings: string[] } {
  const removed: string[] = []
  const preserved: AgentTaskDeletionPreservedItem[] = []
  const warnings: string[] = []
  if (value === undefined || value === null) return { removed, preserved, warnings }
  if (typeof value !== 'object' || Array.isArray(value)) {
    warnings.push('Task artifact cleanup returned an invalid report and was ignored')
    return { removed, preserved, warnings }
  }
  const report = value as Record<string, unknown>
  if (report.removed !== undefined) {
    if (!Array.isArray(report.removed)) warnings.push('Task artifact cleanup removed list was invalid and ignored')
    else for (const item of report.removed) {
      if (typeof item === 'string' && item.trim()) removed.push(item)
      else warnings.push('Task artifact cleanup reported an invalid removed item and ignored it')
    }
  }
  if (report.preserved !== undefined) {
    if (!Array.isArray(report.preserved)) warnings.push('Task artifact cleanup preserved list was invalid and ignored')
    else for (const item of report.preserved) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        warnings.push('Task artifact cleanup reported an invalid preserved item and ignored it')
        continue
      }
      const record = item as Record<string, unknown>
      if (typeof record.item !== 'string' || !record.item.trim() || typeof record.reason !== 'string' || !record.reason.trim()) {
        warnings.push('Task artifact cleanup reported an invalid preserved item and ignored it')
        continue
      }
      const ownership = typeof record.ownership === 'string' && ['unverified', 'external', 'shared', 'unsafe', 'cleanup-failed', 'blocked'].includes(record.ownership)
        ? record.ownership as AgentTaskDeletionPreservedOwnership
        : undefined
      preserved.push({ item: record.item, reason: record.reason, ...(ownership ? { ownership } : {}) })
    }
  }
  if (report.warnings !== undefined) {
    if (!Array.isArray(report.warnings)) warnings.push('Task artifact cleanup warnings list was invalid and ignored')
    else for (const warning of report.warnings) {
      if (typeof warning === 'string' && warning.trim()) warnings.push(warning)
      else warnings.push('Task artifact cleanup reported an invalid warning and ignored it')
    }
  }
  return { removed, preserved, warnings }
}

interface LockLease {
  readonly token: string
  readonly fence: number
  commitInProgress: boolean
}

interface PathIdentity {
  readonly path: string
  readonly dev: number
  readonly ino: number
}

interface LockRow {
  token: string
  pid: number
  heartbeat_at: number
  fence: number
  active: number
}

type CommitAgentTaskStateFiles = () => void
type CommitAgentTaskState = (record: AgentTaskStateAnchorRecord, writeFiles: CommitAgentTaskStateFiles, migrationBase?: AgentTaskStateAnchorRecord) => Promise<void>
type CleanupAgentTaskStateIntent = () => Promise<void>
type QuarantineAgentTaskStateIntent = (taskId: string, cause: unknown) => Promise<void>

function agentTaskStateIntentSignaturePayload(intent: AgentTaskStateIntent): AgentTaskStateIntentPayload {
  const { signature: _signature, ...payload } = intent
  return payload
}

export interface AgentTaskStateAnchor {
  get(taskId: string): Promise<AgentTaskStateAnchorRecord | undefined>
  advance(taskId: string, record: AgentTaskStateAnchorRecord): Promise<void>
  advanceSchemaMigration?(taskId: string, record: AgentTaskStateAnchorRecord, base: AgentTaskStateAnchorRecord): Promise<void>
  getTombstone?(taskId: string): Promise<AgentTaskDeletionTombstone | undefined>
  retire?(taskId: string, expected: AgentTaskStateAnchorRecord, tombstone: AgentTaskDeletionTombstone): Promise<AgentTaskDeletionTombstone>
}

/**
 * Process-local anchor for deterministic tests and explicit in-memory hosts.
 * Durable hosts must provide an anchor backed by trusted external storage.
 */
export class MemoryAgentTaskStateAnchor implements AgentTaskStateAnchor {
  private readonly records = new Map<string, AgentTaskStateAnchorRecord>()
  private readonly tombstones = new Map<string, AgentTaskDeletionTombstone>()

  async get(taskId: string): Promise<AgentTaskStateAnchorRecord | undefined> {
    const record = this.records.get(taskId)
    return record ? Object.freeze({ ...record }) : undefined
  }

  async getTombstone(taskId: string): Promise<AgentTaskDeletionTombstone | undefined> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    const tombstone = this.tombstones.get(taskId)
    return tombstone ? Object.freeze({ ...tombstone }) : undefined
  }

  async retire(taskId: string, expectedRecord: AgentTaskStateAnchorRecord, tombstone: AgentTaskDeletionTombstone): Promise<AgentTaskDeletionTombstone> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    const expected = agentTaskStateAnchorRecordSchema.parse(expectedRecord)
    const parsedTombstone = agentTaskDeletionTombstoneSchema.parse(tombstone)
    if (expected.taskId !== taskId || parsedTombstone.taskId !== taskId) throw new Error('Agent task state anchor task ID does not match')
    if (!tombstoneMatchesTarget(parsedTombstone, expected)) throw new Error('Agent task deletion tombstone does not match the expected anchor record')
    const existing = this.tombstones.get(taskId)
    let effective = parsedTombstone
    if (existing) {
      if (!tombstoneMatchesTarget(existing, expected)) throw new Error('Agent task state deletion tombstone conflicts with an existing deletion record')
      effective = existing
    }
    const current = this.records.get(taskId)
    const desired = agentTaskDeletionHighWaterRecord(effective)
    const currentIsExpected = current !== undefined
      && current.schemaVersion === expected.schemaVersion
      && current.revision === expected.revision
      && current.stateHash === expected.stateHash
    const currentIsDesired = current !== undefined
      && current.schemaVersion === desired.schemaVersion
      && current.revision === desired.revision
      && current.stateHash === desired.stateHash
    if (!currentIsExpected && !currentIsDesired) {
      if (!(existing && current === undefined)) throw new Error('Agent task state anchor record does not match the expected deletion revision')
    }
    const frozen = Object.freeze({ ...effective })
    this.tombstones.set(taskId, frozen)
    this.records.set(taskId, desired)
    return Object.freeze({ ...frozen })
  }

  async advance(taskId: string, record: AgentTaskStateAnchorRecord): Promise<void> {
    const parsed = agentTaskStateAnchorRecordSchema.parse(record)
    if (parsed.taskId !== taskId) throw new Error('Agent task state anchor task ID does not match')
    const tombstone = this.tombstones.get(taskId)
    if (tombstone) throw new AgentTaskDeletionError('task-deleted', 'Agent task has been permanently deleted: ' + taskId, { tombstone: Object.freeze({ ...tombstone }) })
    const current = this.records.get(taskId)
    if (current && parsed.revision < current.revision) throw new Error('Agent task state anchor must advance monotonically')
    if (current && parsed.schemaVersion === current.schemaVersion && parsed.revision === current.revision && parsed.stateHash !== current.stateHash) {
      throw new Error('Agent task state anchor cannot replace a revision with different content')
    }
    this.records.set(taskId, Object.freeze({ ...parsed }))
  }

  async advanceSchemaMigration(taskId: string, record: AgentTaskStateAnchorRecord, base: AgentTaskStateAnchorRecord): Promise<void> {
    const parsed = agentTaskStateAnchorRecordSchema.parse(record)
    const parsedBase = agentTaskStateAnchorRecordSchema.parse(base)
    if (parsed.taskId !== taskId || parsedBase.taskId !== taskId) throw new Error('Agent task state anchor task ID does not match')
    const tombstone = this.tombstones.get(taskId)
    if (tombstone) throw new AgentTaskDeletionError('task-deleted', 'Agent task has been permanently deleted: ' + taskId, { tombstone: Object.freeze({ ...tombstone }) })
    const current = this.records.get(taskId)
    if (!current || current.revision !== parsedBase.revision || current.stateHash !== parsedBase.stateHash || current.schemaVersion !== parsedBase.schemaVersion) {
      throw new Error('Agent task state anchor schema migration base does not match')
    }
    if (parsed.revision !== current.revision || parsed.schemaVersion !== AGENT_TASK_SCHEMA_VERSION || parsed.schemaVersion <= current.schemaVersion) {
      throw new Error('Agent task state anchor schema migration must preserve revision and migrate to the current schema')
    }
    this.records.set(taskId, Object.freeze({ ...parsed }))
  }
}

export interface FileAgentTaskStateStoreOptions {
  readonly directory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  readonly learningStore?: LearningStore
  readonly lockTimeoutMs?: number
  readonly lockStaleMs?: number
  readonly lockHeartbeatMs?: number
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined
  return String((error as { code?: unknown }).code)
}

function hasErrorCode(error: unknown, code: string): boolean {
  return errorCode(error) === code
}

function attachCleanupError(primary: unknown, cleanup: unknown): void {
  if (primary === null || (typeof primary !== 'object' && typeof primary !== 'function')) return
  const target = primary as { cleanupError?: unknown }
  if (target.cleanupError === undefined) target.cleanupError = cleanup
  else if (Array.isArray(target.cleanupError)) target.cleanupError.push(cleanup)
  else target.cleanupError = [target.cleanupError, cleanup]
}

function closeDatabasePreservingError(database: DatabaseSync, failure: unknown): void {
  try { database.close() }
  catch (cleanupError) {
    if (failure === undefined) throw cleanupError
    attachCleanupError(failure, cleanupError)
  }
}

function sqliteErrorCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('errcode' in error)) return undefined
  const value = (error as { errcode?: unknown }).errcode
  return typeof value === 'number' ? value : undefined
}

function isSqliteBusy(error: unknown): boolean {
  const code = sqliteErrorCode(error)
  return code === 5 || code === 6
}

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function isUnsupportedDirectorySyncError(error: unknown): boolean {
  return ['EISDIR', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].some((code) => hasErrorCode(error, code))
    || (process.platform === 'win32' && hasErrorCode(error, 'EPERM'))
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !hasErrorCode(error, 'ESRCH')
  }
}

function statePath(directory: string, taskId: string): string {
  return join(directory, taskId + '.json')
}

function headPath(directory: string, taskId: string): string {
  return join(directory, taskId + '.head.json')
}

function intentPath(directory: string, taskId: string): string {
  return join(directory, taskId + '.intent.json')
}

function lockPath(directory: string, taskId: string): string {
  return join(directory, taskId + '.lock')
}

function deletedMarkerPath(directory: string, taskId: string): string {
  return join(directory, taskId + '.deleted.json')
}

function assertContainedPath(root: string, path: string, label: string): void {
  const absolute = resolve(path)
  const canonicalPath = join(realpathSync.native(dirname(absolute)), basename(absolute))
  const rel = relative(realpathSync.native(root), canonicalPath)
  if (rel === '..' || rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || isAbsolute(rel)) {
    throw new Error(label + ' escapes its task state root')
  }
}

function assertRealDirectoryChainSync(path: string, label: string): void {
  let current = resolve(path)
  while (true) {
    const info = lstatSync(current)
    if (info.isSymbolicLink()) throw new Error(label + ' must not pass through a symbolic link or junction')
    if (!info.isDirectory()) throw new Error(label + ' must be a real directory')
    if (relative(current, realpathSync.native(current)) !== '') throw new Error(label + ' must not pass through a symbolic link or junction')
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

async function assertRealDirectoryChain(path: string, label: string): Promise<void> {
  let current = resolve(path)
  while (true) {
    const info = await lstat(current)
    if (info.isSymbolicLink()) throw new Error(label + ' must not pass through a symbolic link or junction')
    if (!info.isDirectory()) throw new Error(label + ' must be a real directory')
    if (relative(current, realpathSync.native(current)) !== '') throw new Error(label + ' must not pass through a symbolic link or junction')
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

function captureRootIdentity(root: string): PathIdentity {
  assertRealDirectoryChainSync(root, 'Agent task state root')
  const info = lstatSync(root)
  return { path: realpathSync.native(root), dev: info.dev, ino: info.ino }
}

function prepareRootIdentity(root: string): PathIdentity {
  let existing = resolve(root)
  while (true) {
    try {
      lstatSync(existing)
      break
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error
      const parent = dirname(existing)
      if (parent === existing) throw error
      existing = parent
    }
  }
  assertRealDirectoryChainSync(existing, 'Agent task state root')
  mkdirSync(root, { recursive: true })
  return captureRootIdentity(root)
}

function assertRootIdentity(root: string, identity: PathIdentity): void {
  assertRealDirectoryChainSync(root, 'Agent task state root')
  const info = lstatSync(root)
  const canonical = realpathSync.native(root)
  if (canonical !== identity.path || info.dev !== identity.dev || info.ino !== identity.ino) {
    throw new Error('Agent task state root identity changed while its lease was held')
  }
  assertContainedPath(identity.path, root, 'Agent task state root')
}

function inspectRegularFile(path: string, rootIdentity: PathIdentity, label: string): PathIdentity {
  assertRootIdentity(rootIdentity.path, rootIdentity)
  let info
  try { info = lstatSync(path) }
  catch (error) { if (hasErrorCode(error, 'ENOENT')) throw new Error(label + ' does not exist'); throw error }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) throw new Error(label + ' must be a regular single-link file')
  assertContainedPath(rootIdentity.path, path, label)
  return { path: realpathSync.native(path), dev: info.dev, ino: info.ino }
}

function assertSamePath(actual: PathIdentity, expected: PathIdentity, label: string): void {
  if (actual.path !== expected.path || actual.dev !== expected.dev || actual.ino !== expected.ino) throw new Error(label + ' changed while it was being written')
}

function removeTemporaryFile(path: string, identity: PathIdentity | undefined, rootIdentity: PathIdentity, primary: unknown): void {
  try {
    const current = inspectRegularFile(path, rootIdentity, 'Agent task state temporary file')
    if (identity) assertSamePath(current, identity, 'Agent task state temporary file')
    rmSync(current.path, { force: true })
  } catch (cleanupError) {
    attachCleanupError(primary, cleanupError)
  }
}

async function readRegularUtf8(path: string, root: string, label: string): Promise<string> {
  const info = await lstat(path)
  if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) throw new Error(label + ' must be a regular single-link file')
  await assertRealDirectoryChain(root, label + ' root')
  const canonicalRoot = realpathSync.native(root)
  const canonicalPath = realpathSync.native(path)
  const rel = relative(canonicalRoot, canonicalPath)
  if (!rel || rel === '..' || rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || isAbsolute(rel)) throw new Error(label + ' escapes its task state root')
  const handle = await open(canonicalPath, 'r')
  let failure: unknown
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink > 1) throw new Error(label + ' changed while it was being opened')
    return await handle.readFile('utf8')
  } catch (error) {
    failure = error
    throw error
  } finally {
    try { await handle.close() }
    catch (error) {
      if (failure === undefined) throw error
      attachCleanupError(failure, error)
    }
  }
}

function serializeState(state: AgentTaskState): string {
  return JSON.stringify(state, null, 2) + '\n'
}

export class FileAgentTaskStateStore {
  readonly directory: string
  readonly storageKey: Uint8Array | string
  readonly anchor: AgentTaskStateAnchor
  private readonly learningStore: LearningStore | undefined
  private readonly lockTimeoutMs: number
  private readonly lockStaleMs: number
  private readonly lockHeartbeatMs: number
  private readonly lockPollMs: number
  private static readonly operationTails = new Map<string, Promise<void>>()
  private readonly queues = new Map<string, Promise<void>>()
  private heartbeatFailure: unknown
  private activeCommitDatabase: DatabaseSync | undefined
  private activeCommitTaskId: string | undefined
  private activeCommitLease: LockLease | undefined
  private activeRootIdentity: PathIdentity | undefined
  private databaseIdentity: PathIdentity | undefined
  private activeCommitIntentIdentity: PathIdentity | undefined

  constructor(options: FileAgentTaskStateStoreOptions) {
    if (!options.directory.trim()) throw new Error('Agent task state directory is required')
    if (!options.anchor) throw new Error('Agent task state anchor is required')
    this.directory = options.directory.trim()
    this.storageKey = options.storageKey
    this.anchor = options.anchor
    this.learningStore = options.learningStore
    this.lockTimeoutMs = options.lockTimeoutMs ?? defaultLockTimeoutMs
    this.lockStaleMs = options.lockStaleMs ?? defaultLockStaleMs
    this.lockHeartbeatMs = options.lockHeartbeatMs ?? Math.min(defaultLockHeartbeatMs, Math.max(1, Math.floor(this.lockStaleMs / 3)))
    this.lockPollMs = defaultLockPollMs
    if (this.lockTimeoutMs < 0 || this.lockStaleMs <= 1 || this.lockPollMs <= 0) {
      throw new Error('Agent task state lock timings must be positive')
    }
    if (this.lockHeartbeatMs <= 0 || this.lockHeartbeatMs >= this.lockStaleMs) {
      throw new Error('Agent task state lock heartbeat must be positive and shorter than the stale timeout')
    }
  }

  close(): void {
    // Connections are scoped to individual synchronous operations.
  }

  protected onCommitFileWritten(_path: string): void {}

  protected onLeaseAcquired(_taskId: string): void {}

  protected onHeartbeat(_taskId: string): void {}

  protected async beforeCommitRecord(_taskId: string): Promise<void> {}

  protected onBeforeQuarantineCorruptIntent(_taskId: string): void {}

  protected invalidateActiveLease(): void {
    if (!this.activeCommitDatabase || !this.activeCommitTaskId) throw new Error('No active agent task state commit')
    this.activeCommitDatabase.prepare("UPDATE task_state_locks SET token = 'invalidated-by-test' WHERE task_id = ?")
      .run(this.activeCommitTaskId)
  }

  async save(state: AgentTaskState): Promise<void> {
    const previous = this.queues.get(state.taskId) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(async () => {
      await this.saveUnsafe(state)
    })
    this.queues.set(state.taskId, next)
    try {
      await next
    } finally {
      if (this.queues.get(state.taskId) === next) this.queues.delete(state.taskId)
    }
  }

  /**
   * Recipe observations are a write-only side channel. They are recorded only
   * after a terminal state is fully persisted; a failure here must never
   * invalidate the saved task or the delivered package.
   */
  private recordTerminalRecipeObservations(state: AgentTaskState): void {
    if (!this.learningStore) return
    if (state.phase !== 'completed' && state.phase !== 'failed') return
    try {
      recordTaskRecipeObservations(this.learningStore, state)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      console.warn('[xxj-design] recipe observation skipped for ' + state.taskId + ': ' + detail)
    }
  }

  async createIfAbsent(state: AgentTaskState): Promise<'created' | 'exists'> {
    if (state.revision !== 0) throw new Error('Agent task createIfAbsent requires an initial state')
    const restored = await restoreAgentTaskState(state, { storageKey: this.storageKey, minimumRevision: 0 })
    const serialized = serializeState(restored)
    const stateHash = sha256(serialized)
    return this.withLock(restored.taskId, async (assertOwnership, commit) => {
      await assertOwnership()
      if (await this.hasHistoricalTaskOccupancy(restored.taskId)) return 'exists'
      return this.saveRestoredWithinLock(restored, serialized, stateHash, true, commit)
    }, { allowDeleted: true })
  }

  /**
   * Read-only collision check performed inside the task lease before creating
   * a new task. Any surviving state, head, anchor, intent or tombstone means
   * the ID is historically occupied. Historical intents are never recovered,
   * quarantined or modified; unsafe/corrupt marker reads still fail closed.
   */
  private async hasHistoricalTaskOccupancy(taskId: string): Promise<boolean> {
    let occupied = (await this.readTombstone(taskId)) !== undefined
    if ((await this.readAnchor(taskId)) !== undefined) occupied = true
    const rootIdentity = this.requireRootIdentity()
    for (const [path, label] of [
      [statePath(this.directory, taskId), 'Agent task state'],
      [headPath(this.directory, taskId), 'Agent task state head'],
      [intentPath(this.directory, taskId), 'Agent task state intent'],
    ] as const) {
      assertRootIdentity(rootIdentity.path, rootIdentity)
      let info
      try {
        info = lstatSync(path)
      } catch (error) {
        if (hasErrorCode(error, 'ENOENT')) continue
        throw error
      }
      if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) throw new Error(label + ' must be a regular single-link file')
      assertContainedPath(rootIdentity.path, path, label)
      occupied = true
    }
    return occupied
  }

  /**
   * Reads only the persisted schema after validating the task root and the
   * head/anchor identity. This never loads state, recovers an intent or
   * migrates a legacy task; hosts use it to select an explicit migration.
   */
  async schemaVersion(taskId: string): Promise<number> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async () => {
      const anchor = await this.readAnchor(taskId)
      if (!anchor) throw new Error('No trusted high-water anchor exists for agent task: ' + taskId)
      const head = await this.readHead(taskId)
      if (head.schemaVersion !== anchor.schemaVersion || head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) {
        throw new Error('Persisted agent task head does not match its trusted high-water anchor')
      }
      return anchor.schemaVersion
    })
  }

  /** Reads the last committed state without taking a lease, recovering intents or migrating schemas. */
  async peek(taskId: string, options: { assertRoot?: () => Promise<void> } = {}): Promise<AgentTaskState> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    const tombstone = await this.readTombstone(taskId)
    if (tombstone) throw new AgentTaskDeletionError('task-deleted', 'Agent task has been permanently deleted: ' + taskId, { tombstone })
    const state = await this.loadUnsafe(taskId, options.assertRoot)
    this.assertCompletedLearning(state)
    return state
  }

  async load(taskId: string): Promise<AgentTaskState> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async (_assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
      const state = await this.loadUnsafe(taskId)
      this.recoverLearning(state)
      return state
    })
  }

  /** Run a state-dependent critical section while holding the same task lease used by load/save. */
  async withTaskLease<T>(taskId: string, work: (state: AgentTaskState, save: (next: AgentTaskState) => Promise<void>) => Promise<T> | T): Promise<T> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async (assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
      const state = await this.loadUnsafe(taskId)
      this.recoverLearning(state)
      return work(state, async (next) => {
        const restored = await restoreAgentTaskState(next, { storageKey: this.storageKey, minimumRevision: 0 })
        const serialized = serializeState(restored)
        const stateHash = sha256(serialized)
        await assertOwnership()
        await this.saveRestoredWithinLock(restored, serialized, stateHash, false, commit)
      })
    })
  }

  private assertCompletedLearning(state: AgentTaskState): void {
    if (!this.learningStore) return
    assertCompletedAgentLearningProjection(this.learningStore, state, this.storageKey)
  }

  private recoverLearning(state: AgentTaskState): void {
    if (!this.learningStore) return
    recoverAgentLearningProjection(this.learningStore, state, new Date().toISOString(), this.storageKey)
  }

  async latestRevision(taskId: string): Promise<number | undefined> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async (_assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
      return (await this.readAnchor(taskId))?.revision
    })
  }

  /**
   * Permanently deletes one task after verifying its signed state, revision and
   * explicit user intent. A durable tombstone is persisted in the trusted anchor
   * before any state or artifact is removed, so interrupted cleanups can be
   * retried safely and stale state/intents can never resurrect the task.
   */
  async deleteTask(intent: AgentTaskDeletionIntent, options: AgentTaskDeletionOptions = {}): Promise<AgentTaskDeletionResult> {
    if (!this.anchor.getTombstone || !this.anchor.retire) {
      throw new AgentTaskDeletionError('unsupported-anchor', 'Agent task state anchor does not support durable deletion tombstones')
    }
    let parsedIntent: AgentTaskDeletionIntent
    try {
      parsedIntent = agentTaskDeletionIntentSchema.parse(intent) as AgentTaskDeletionIntent
    } catch (error) {
      throw new AgentTaskDeletionError('invalid-intent', 'Agent task deletion requires an explicit delete-agent-task intent with userConfirmed: true, taskId and expectedRevision', { cause: error })
    }
    const taskId = parsedIntent.taskId
    const expectedRevision = parsedIntent.expectedRevision
    return this.withLock(taskId, async (assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      const existingTombstone = await this.readTombstone(taskId)
      if (existingTombstone) {
        if (existingTombstone.deletedFromRevision !== expectedRevision) {
          throw new AgentTaskDeletionError(
            'revision-conflict',
            'Agent task ' + taskId + ' was deleted at revision ' + existingTombstone.deletedFromRevision + ', expected ' + expectedRevision,
            { tombstone: existingTombstone },
          )
        }
        return this.finalizeTaskDeletion(taskId, expectedRevision, existingTombstone, undefined, options, assertOwnership, 'already-deleted')
      }

      let anchorRecord: AgentTaskStateAnchorRecord | undefined
      try {
        anchorRecord = await this.readAnchor(taskId)
      } catch (error) {
        const diagnostic = await this.diagnoseTaskDeletion(taskId, expectedRevision).catch(() => undefined)
        throw new AgentTaskDeletionError('state-unreadable', 'Agent task high-water anchor cannot be verified for deletion: ' + errorMessage(error), {
          cause: error,
          ...(diagnostic ? { diagnostic } : {}),
        })
      }
      if (!anchorRecord) {
        const diagnostic = await this.diagnoseTaskDeletion(taskId, expectedRevision).catch(() => undefined)
        const missing = diagnostic?.status === 'not-found'
        throw new AgentTaskDeletionError(
          missing ? 'task-not-found' : 'unverifiable-state',
          missing ? 'Agent task does not exist: ' + taskId : 'Agent task state cannot be verified without a trusted high-water anchor: ' + taskId,
          diagnostic ? { diagnostic } : {},
        )
      }
      if (anchorRecord.schemaVersion !== AGENT_TASK_SCHEMA_VERSION) {
        const diagnostic = await this.diagnoseTaskDeletion(taskId, expectedRevision).catch(() => undefined)
        throw new AgentTaskDeletionError('legacy-schema', 'Legacy agent task state requires explicit schema migration before deletion: ' + taskId, diagnostic ? { diagnostic } : {})
      }

      let state: AgentTaskState
      try {
        await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
        state = await this.loadUnsafe(taskId)
      } catch (error) {
        const diagnostic = await this.diagnoseTaskDeletion(taskId, expectedRevision).catch(() => undefined)
        throw new AgentTaskDeletionError('state-unreadable', 'Agent task state cannot be verified for deletion: ' + errorMessage(error), {
          cause: error,
          ...(diagnostic ? { diagnostic } : {}),
        })
      }
      if (state.revision !== expectedRevision) {
        const diagnostic = await this.diagnoseTaskDeletion(taskId, expectedRevision).catch(() => undefined)
        throw new AgentTaskDeletionError('revision-conflict', 'Agent task revision conflict: expected ' + expectedRevision + ', found ' + state.revision, diagnostic ? { diagnostic } : {})
      }
      const currentAnchor = await this.readAnchor(taskId)
      if (!currentAnchor || currentAnchor.schemaVersion !== state.schemaVersion || currentAnchor.revision !== state.revision) {
        throw new AgentTaskDeletionError('state-unreadable', 'Agent task high-water anchor changed before deletion')
      }
      const expectedAnchorRecord: AgentTaskStateAnchorRecord = {
        schemaVersion: currentAnchor.schemaVersion,
        taskId,
        revision: currentAnchor.revision,
        stateHash: currentAnchor.stateHash,
      }
      if (options.assertDeletable) {
        await options.assertDeletable(Object.freeze({ taskId, expectedRevision, state, assertOwnership }))
        await assertOwnership()
      }
      const proposedTombstone: AgentTaskDeletionTombstone = {
        version: AGENT_TASK_DELETION_TOMBSTONE_VERSION,
        taskId,
        deletedFromSchemaVersion: currentAnchor.schemaVersion,
        deletedFromRevision: currentAnchor.revision,
        deletedFromStateHash: currentAnchor.stateHash,
        deletionId: randomUUID(),
        deletedAt: options.now?.() ?? new Date().toISOString(),
      }
      const tombstone = await this.anchor.retire!(taskId, expectedAnchorRecord, proposedTombstone)
      await assertOwnership()
      return this.finalizeTaskDeletion(taskId, expectedRevision, tombstone, state, options, assertOwnership, 'deleted')
    }, { allowDeleted: true, failIfLeaseActive: true })
  }

  /** Read-only safety diagnostics for a task deletion without recovering intents or bypassing signatures. */
  async diagnoseTaskDeletion(taskId: string, expectedRevision?: number): Promise<AgentTaskDeletionDiagnostic> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    if (expectedRevision !== undefined && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
      throw new Error('Agent task deletion expectedRevision must be a non-negative integer')
    }
    const base = expectedRevision === undefined ? { taskId } : { taskId, expectedRevision }
    const reason = (code: string, message: string): AgentTaskDeletionDiagnosticReason => Object.freeze({ code, message })
    const freezeDiagnostic = (diagnostic: AgentTaskDeletionDiagnostic): AgentTaskDeletionDiagnostic => Object.freeze({
      ...diagnostic,
      reasons: Object.freeze(diagnostic.reasons.map((item) => Object.freeze({ ...item }))),
    })
    if (!this.anchor.getTombstone) {
      return freezeDiagnostic({ ...base, deletable: false, status: 'blocked', reasons: [reason('anchor-unsupported', 'Agent task state anchor does not support durable deletion tombstones')] })
    }
    let tombstone: AgentTaskDeletionTombstone | undefined
    try {
      tombstone = await this.readTombstone(taskId)
    } catch (error) {
      return freezeDiagnostic({ ...base, deletable: false, status: 'unreadable', reasons: [reason('tombstone-unreadable', errorMessage(error))] })
    }
    if (tombstone) {
      if (expectedRevision !== undefined && expectedRevision !== tombstone.deletedFromRevision) {
        return freezeDiagnostic({
          ...base,
          deletable: false,
          status: 'revision-conflict',
          revision: tombstone.deletedFromRevision,
          schemaVersion: tombstone.deletedFromSchemaVersion,
          tombstone,
          reasons: [reason('revision-conflict', 'Agent task was deleted at revision ' + tombstone.deletedFromRevision + ', expected ' + expectedRevision)],
        })
      }
      return freezeDiagnostic({
        ...base,
        deletable: true,
        status: 'already-deleted',
        revision: tombstone.deletedFromRevision,
        schemaVersion: tombstone.deletedFromSchemaVersion,
        tombstone,
        reasons: [],
      })
    }

    let rawAnchor: AgentTaskStateAnchorRecord | undefined
    try {
      rawAnchor = await this.anchor.get(taskId)
    } catch (error) {
      return freezeDiagnostic({ ...base, deletable: false, status: 'unreadable', reasons: [reason('anchor-unreadable', errorMessage(error))] })
    }
    if (!rawAnchor) {
      let anyFilePresent = false
      for (const path of [statePath(this.directory, taskId), headPath(this.directory, taskId), intentPath(this.directory, taskId)]) {
        try {
          const info = await lstat(path)
          anyFilePresent = true
          if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) {
            return freezeDiagnostic({ ...base, deletable: false, status: 'unreadable', reasons: [reason('unsafe-state-file', 'Agent task file is not a regular single-link file: ' + basename(path))] })
          }
        } catch (error) {
          if (!hasErrorCode(error, 'ENOENT')) {
            return freezeDiagnostic({ ...base, deletable: false, status: 'unreadable', reasons: [reason('state-unreadable', errorMessage(error))] })
          }
        }
      }
      if (!anyFilePresent) {
        return freezeDiagnostic({ ...base, deletable: false, status: 'not-found', reasons: [reason('task-not-found', 'Agent task does not exist: ' + taskId)] })
      }
      return freezeDiagnostic({ ...base, deletable: false, status: 'unreadable', reasons: [reason('missing-anchor', 'Agent task files exist without a trusted high-water anchor')] })
    }
    let parsedAnchor: AgentTaskStateAnchorRecord
    try {
      parsedAnchor = agentTaskStateAnchorRecordSchema.parse(rawAnchor)
      if (parsedAnchor.taskId !== taskId) throw new Error('Agent task state anchor task ID does not match')
    } catch (error) {
      return freezeDiagnostic({ ...base, deletable: false, status: 'unreadable', reasons: [reason('anchor-unreadable', errorMessage(error))] })
    }
    if (parsedAnchor.schemaVersion !== AGENT_TASK_SCHEMA_VERSION) {
      return freezeDiagnostic({
        ...base,
        deletable: false,
        status: 'blocked',
        revision: parsedAnchor.revision,
        schemaVersion: parsedAnchor.schemaVersion,
        reasons: [reason('legacy-schema', 'Legacy agent task state requires explicit schema migration before deletion')],
      })
    }

    const reasons: AgentTaskDeletionDiagnosticReason[] = []
    let pendingIntent = false
    let effectiveRevision = parsedAnchor.revision
    try {
      let intentText: string | undefined
      try {
        intentText = await readRegularUtf8(intentPath(this.directory, taskId), this.directory, 'Agent task state intent')
      } catch (error) {
        if (!hasErrorCode(error, 'ENOENT')) throw error
      }
      if (intentText !== undefined) {
        let parsedIntent: AgentTaskStateIntent | undefined
        try {
          parsedIntent = agentTaskStateIntentSchema.parse(JSON.parse(intentText) as unknown)
        } catch (error) {
          reasons.push(reason('pending-intent-unverified', 'Pending intent is corrupt and will only be quarantined if persisted state is consistent: ' + errorMessage(error)))
        }
        if (parsedIntent) {
          if (parsedIntent.taskId !== taskId) {
            reasons.push(reason('pending-intent-unverified', 'Pending intent task ID does not match and will only be quarantined if persisted state is consistent'))
            parsedIntent = undefined
          } else if (!verifyCanonicalPayloadSignature(agentTaskStateIntentSignaturePayload(parsedIntent), parsedIntent.signature, this.storageKey)) {
            throw new Error('Agent task state intent signature is invalid')
          } else if (parsedIntent.schemaVersion !== AGENT_TASK_SCHEMA_VERSION) {
            return freezeDiagnostic({
              ...base,
              deletable: false,
              status: 'blocked',
              revision: parsedAnchor.revision,
              schemaVersion: parsedAnchor.schemaVersion,
              pendingIntent: true,
              reasons: [reason('pending-legacy-intent', 'Pending legacy agent task intent requires explicit recovery before deletion')],
            })
          } else if (sha256(parsedIntent.serializedState) !== parsedIntent.stateHash) {
            reasons.push(reason('pending-intent-unverified', 'Pending intent hash does not match and will only be quarantined if persisted state is consistent'))
            parsedIntent = undefined
          }
        }
        if (parsedIntent) {
          let embedded: unknown
          try {
            embedded = JSON.parse(parsedIntent.serializedState) as unknown
          } catch (error) {
            reasons.push(reason('pending-intent-unverified', 'Pending intent state JSON is corrupt and will only be quarantined if persisted state is consistent: ' + errorMessage(error)))
            parsedIntent = undefined
          }
          if (parsedIntent) {
            const intentState = await restoreAgentTaskState(embedded, { storageKey: this.storageKey, minimumRevision: 0 })
            if (intentState.taskId !== taskId || intentState.revision !== parsedIntent.revision) throw new Error('Agent task state intent does not match its signed state')
            if (parsedIntent.revision > parsedAnchor.revision) {
              if (parsedIntent.baseRevision !== parsedAnchor.revision
                || parsedIntent.baseStateHash !== parsedAnchor.stateHash
                || parsedIntent.revision !== parsedAnchor.revision + 1
                || (intentState.revision > 0 && intentState.previousStateHash !== parsedAnchor.stateHash)) {
                throw new Error('Agent task state intent does not extend its base anchor')
              }
              pendingIntent = true
              effectiveRevision = parsedIntent.revision
            } else {
              if (parsedAnchor.revision === parsedIntent.revision && parsedAnchor.stateHash !== parsedIntent.stateHash) {
                throw new Error('Agent task state intent does not match the trusted high-water anchor')
              }
              pendingIntent = true
              effectiveRevision = parsedAnchor.revision
            }
          }
        }
      }
      if (effectiveRevision === parsedAnchor.revision) {
        const head = await this.readHead(taskId)
        if (head.schemaVersion !== parsedAnchor.schemaVersion || head.revision !== parsedAnchor.revision || head.stateHash !== parsedAnchor.stateHash) {
          throw new Error('Persisted agent task head does not match its trusted high-water anchor')
        }
        const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
        if (sha256(serialized) !== parsedAnchor.stateHash) throw new Error('Agent task state file does not match its high-water head')
        const state = await restoreAgentTaskState(JSON.parse(serialized) as unknown, { storageKey: this.storageKey, minimumRevision: parsedAnchor.revision })
        if (state.taskId !== taskId || state.revision !== parsedAnchor.revision) throw new Error('Agent task state revision does not match its high-water head')
      }
    } catch (error) {
      return freezeDiagnostic({
        ...base,
        deletable: false,
        status: 'unreadable',
        ...(pendingIntent ? { pendingIntent: true } : {}),
        schemaVersion: parsedAnchor.schemaVersion,
        reasons: [...reasons, reason('state-unreadable', errorMessage(error))],
      })
    }
    if (expectedRevision !== undefined && expectedRevision !== effectiveRevision) {
      return freezeDiagnostic({
        ...base,
        deletable: false,
        status: 'revision-conflict',
        revision: effectiveRevision,
        schemaVersion: parsedAnchor.schemaVersion,
        ...(pendingIntent ? { pendingIntent: true } : {}),
        reasons: [...reasons, reason('revision-conflict', 'Agent task revision conflict: expected ' + expectedRevision + ', found ' + effectiveRevision)],
      })
    }
    return freezeDiagnostic({
      ...base,
      deletable: true,
      status: 'deletable',
      revision: effectiveRevision,
      schemaVersion: parsedAnchor.schemaVersion,
      ...(pendingIntent ? { pendingIntent: true } : {}),
      reasons,
    })
  }

  /** Migrates only a verified pre-analysis v6 task; normal load never migrates. */
  async migrateV6Task(taskId: string, now = new Date().toISOString()): Promise<AgentTaskState> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async (_assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      const anchor = await this.readAnchor(taskId)
      if (!anchor) throw new Error('No trusted high-water anchor exists for agent task: ' + taskId)
      if (anchor.schemaVersion === AGENT_TASK_SCHEMA_VERSION) {
        await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
        return this.loadUnsafe(taskId)
      }
      if (await this.pathExists(intentPath(this.directory, taskId))) {
        throw new Error('Legacy agent task migration requires no pending intent')
      }
      const head = await this.readHead(taskId)
      if (head.schemaVersion !== LEGACY_AGENT_TASK_SCHEMA_VERSION || head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) {
        throw new Error('Persisted legacy agent task head does not match its trusted high-water anchor')
      }
      const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
      if (sha256(serialized) !== anchor.stateHash) throw new Error('Agent task state file does not match its high-water head')
      const migrated = await migrateAgentTaskStateFromV6(JSON.parse(serialized) as unknown, {
        storageKey: this.storageKey,
        baseStateHash: anchor.stateHash,
        now,
      })
      return this.persistMigratedTask(taskId, anchor, migrated, commit)
    })
  }

  /** Migrates only a verified v7 task without direction samples; normal load never migrates. */
  async migrateV7Task(taskId: string, now = new Date().toISOString()): Promise<AgentTaskState> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async (_assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      const anchor = await this.readAnchor(taskId)
      if (!anchor) throw new Error('No trusted high-water anchor exists for agent task: ' + taskId)
      if (anchor.schemaVersion === AGENT_TASK_SCHEMA_VERSION) {
        await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
        return this.loadUnsafe(taskId)
      }
      if (anchor.schemaVersion !== PREVIOUS_AGENT_TASK_SCHEMA_VERSION) {
        throw new Error('Legacy v6 agent tasks must migrate through migrateV6Task')
      }
      if (await this.pathExists(intentPath(this.directory, taskId))) {
        throw new Error('Legacy agent task migration requires no pending intent')
      }
      const head = await this.readHead(taskId)
      if (head.schemaVersion !== PREVIOUS_AGENT_TASK_SCHEMA_VERSION || head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) {
        throw new Error('Persisted legacy agent task head does not match its trusted high-water anchor')
      }
      const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
      if (sha256(serialized) !== anchor.stateHash) throw new Error('Agent task state file does not match its high-water head')
      const migrated = await migrateAgentTaskStateFromV7(JSON.parse(serialized) as unknown, {
        storageKey: this.storageKey,
        baseStateHash: anchor.stateHash,
        now,
      })
      return this.persistMigratedTask(taskId, anchor, migrated, commit)
    })
  }

  /** Migrates a signed v8 task, marking historical completions legacy-unverified. */
  async migrateV8Task(taskId: string, now = new Date().toISOString()): Promise<AgentTaskState> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async (_assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      const anchor = await this.readAnchor(taskId)
      if (!anchor) throw new Error('No trusted high-water anchor exists for agent task: ' + taskId)
      if (anchor.schemaVersion === AGENT_TASK_SCHEMA_VERSION) {
        await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
        return this.loadUnsafe(taskId)
      }
      if (anchor.schemaVersion !== AGENT_LEARNING_RECEIPT_SCHEMA_VERSION) {
        throw new Error('Legacy v6/v7 agent tasks must migrate through their explicit migration methods')
      }
      if (await this.pathExists(intentPath(this.directory, taskId))) {
        throw new Error('Legacy agent task migration requires no pending intent')
      }
      const head = await this.readHead(taskId)
      if (head.schemaVersion !== AGENT_LEARNING_RECEIPT_SCHEMA_VERSION || head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) {
        throw new Error('Persisted legacy agent task head does not match its trusted high-water anchor')
      }
      const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
      if (sha256(serialized) !== anchor.stateHash) throw new Error('Agent task state file does not match its high-water head')
      const migrated = await migrateAgentTaskStateFromV8(JSON.parse(serialized) as unknown, {
        storageKey: this.storageKey,
        baseStateHash: anchor.stateHash,
        now,
      })
      return this.persistMigratedTask(taskId, anchor, migrated, commit, true)
    })
  }

  /** Migrates signed pre-SKU v9 states while preserving their revision and predecessor bindings. */
  async migrateV9Task(taskId: string, now = new Date().toISOString()): Promise<AgentTaskState> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async (_assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      const anchor = await this.readAnchor(taskId)
      if (!anchor) throw new Error('No trusted high-water anchor exists for agent task: ' + taskId)
      if (anchor.schemaVersion === AGENT_TASK_SCHEMA_VERSION) {
        await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
        return this.loadUnsafe(taskId)
      }
      if (anchor.schemaVersion !== AGENT_SKU_STATE_SCHEMA_VERSION) {
        throw new Error('Legacy v6/v7/v8 agent tasks must migrate through their explicit migration methods')
      }
      if (await this.pathExists(intentPath(this.directory, taskId))) {
        throw new Error('Legacy agent task migration requires no pending intent')
      }
      const head = await this.readHead(taskId)
      if (head.schemaVersion !== AGENT_SKU_STATE_SCHEMA_VERSION || head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) {
        throw new Error('Persisted legacy agent task head does not match its trusted high-water anchor')
      }
      const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
      if (sha256(serialized) !== anchor.stateHash) throw new Error('Agent task state file does not match its high-water head')
      const migrated = await migrateAgentTaskStateFromV9(JSON.parse(serialized) as unknown, {
        storageKey: this.storageKey,
        baseStateHash: anchor.stateHash,
        now,
      })
      return this.persistMigratedTask(taskId, anchor, migrated, commit, true)
    })
  }

  /** Migrates signed pre-readiness v10 states while preserving revision and predecessor bindings. */
  async migrateV10Task(taskId: string, now = new Date().toISOString()): Promise<AgentTaskState> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async (_assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      const anchor = await this.readAnchor(taskId)
      if (!anchor) throw new Error('No trusted high-water anchor exists for agent task: ' + taskId)
      if (anchor.schemaVersion === AGENT_TASK_SCHEMA_VERSION) {
        await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
        return this.loadUnsafe(taskId)
      }
      if (anchor.schemaVersion !== AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION) {
        throw new Error('Legacy v6/v7/v8/v9 agent tasks must migrate through their explicit migration methods')
      }
      if (await this.pathExists(intentPath(this.directory, taskId))) {
        throw new Error('Legacy agent task migration requires no pending intent')
      }
      const head = await this.readHead(taskId)
      if (head.schemaVersion !== AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION || head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) {
        throw new Error('Persisted legacy agent task head does not match its trusted high-water anchor')
      }
      const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
      if (sha256(serialized) !== anchor.stateHash) throw new Error('Agent task state file does not match its high-water head')
      const migrated = await migrateAgentTaskStateFromV10(JSON.parse(serialized) as unknown, {
        storageKey: this.storageKey,
        baseStateHash: anchor.stateHash,
        now,
      })
      return this.persistMigratedTask(taskId, anchor, migrated, commit, true)
    })
  }

  /** Migrates signed pre-attempt v11 states while preserving revision and predecessor bindings. */
  async migrateV11Task(taskId: string, now = new Date().toISOString()): Promise<AgentTaskState> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async (_assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      const anchor = await this.readAnchor(taskId)
      if (!anchor) throw new Error('No trusted high-water anchor exists for agent task: ' + taskId)
      if (anchor.schemaVersion === AGENT_TASK_SCHEMA_VERSION) {
        await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
        return this.loadUnsafe(taskId)
      }
      if (anchor.schemaVersion !== AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION) {
        throw new Error('Legacy v6/v7/v8/v9/v10 agent tasks must migrate through their explicit migration methods')
      }
      if (await this.pathExists(intentPath(this.directory, taskId))) {
        throw new Error('Legacy agent task migration requires no pending intent')
      }
      const head = await this.readHead(taskId)
      if (head.schemaVersion !== AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION || head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) {
        throw new Error('Persisted legacy agent task head does not match its trusted high-water anchor')
      }
      const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
      if (sha256(serialized) !== anchor.stateHash) throw new Error('Agent task state file does not match its high-water head')
      const migrated = await migrateAgentTaskStateFromV11(JSON.parse(serialized) as unknown, {
        storageKey: this.storageKey,
        baseStateHash: anchor.stateHash,
        now,
      })
      return this.persistMigratedTask(taskId, anchor, migrated, commit, true)
    })
  }

  /** Migrates signed v12 states without inventing complete-v1 artifacts or changing revision/history. */
  async migrateV12Task(taskId: string, now = new Date().toISOString()): Promise<AgentTaskState> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async (_assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      const anchor = await this.readAnchor(taskId)
      if (!anchor) throw new Error('No trusted high-water anchor exists for agent task: ' + taskId)
      if (anchor.schemaVersion === AGENT_TASK_SCHEMA_VERSION) {
        await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
        return this.loadUnsafe(taskId)
      }
      if (anchor.schemaVersion !== AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION) {
        throw new Error('Legacy v6/v7/v8/v9/v10/v11 agent tasks must migrate through their explicit migration methods')
      }
      if (await this.pathExists(intentPath(this.directory, taskId))) {
        throw new Error('Legacy agent task migration requires no pending intent')
      }
      const head = await this.readHead(taskId)
      if (head.schemaVersion !== AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION || head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) {
        throw new Error('Persisted legacy agent task head does not match its trusted high-water anchor')
      }
      const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
      if (sha256(serialized) !== anchor.stateHash) throw new Error('Agent task state file does not match its high-water head')
      const migrated = await migrateAgentTaskStateFromV12(JSON.parse(serialized) as unknown, {
        storageKey: this.storageKey,
        baseStateHash: anchor.stateHash,
        now,
      })
      return this.persistMigratedTask(taskId, anchor, migrated, commit, true)
    })
  }

  /** Migrates signed v13 states without inventing understanding evidence or changing revision/history. */
  async migrateV13Task(taskId: string, now = new Date().toISOString()): Promise<AgentTaskState> {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
    return this.withLock(taskId, async (_assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      const anchor = await this.readAnchor(taskId)
      if (!anchor) throw new Error('No trusted high-water anchor exists for agent task: ' + taskId)
      if (anchor.schemaVersion === AGENT_TASK_SCHEMA_VERSION) {
        await this.recoverIntent(taskId, cleanupIntent, commit, quarantineIntent)
        return this.loadUnsafe(taskId)
      }
      if (anchor.schemaVersion !== AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION) {
        throw new Error('Legacy v6/v7/v8/v9/v10/v11/v12 agent tasks must migrate through their explicit migration methods')
      }
      if (await this.pathExists(intentPath(this.directory, taskId))) {
        throw new Error('Legacy agent task migration requires no pending intent')
      }
      const head = await this.readHead(taskId)
      if (head.schemaVersion !== AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION || head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) {
        throw new Error('Persisted legacy agent task head does not match its trusted high-water anchor')
      }
      const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
      if (sha256(serialized) !== anchor.stateHash) throw new Error('Agent task state file does not match its high-water head')
      const migrated = await migrateAgentTaskStateFromV13(JSON.parse(serialized) as unknown, {
        storageKey: this.storageKey,
        baseStateHash: anchor.stateHash,
        now,
      })
      return this.persistMigratedTask(taskId, anchor, migrated, commit, true)
    })
  }

  private async persistMigratedTask(taskId: string, anchor: AgentTaskStateAnchorRecord, migrated: AgentTaskState, commit: CommitAgentTaskState, preserveRevision = false): Promise<AgentTaskState> {
    const validRevision = preserveRevision
      ? migrated.revision === anchor.revision
      : migrated.revision === anchor.revision + 1 && migrated.previousStateHash === anchor.stateHash
    if (migrated.taskId !== taskId || !validRevision) {
      throw new Error('Migrated agent task state does not extend its trusted legacy anchor')
    }
    const migratedSerialized = serializeState(migrated)
    const record: AgentTaskStateAnchorRecord = {
      schemaVersion: AGENT_TASK_SCHEMA_VERSION,
      taskId,
      revision: migrated.revision,
      stateHash: sha256(migratedSerialized),
    }
    const unsignedIntent: AgentTaskStateIntentPayload = {
      ...record,
      baseRevision: anchor.revision,
      baseStateHash: anchor.stateHash,
      serializedState: migratedSerialized,
    }
    const intent: AgentTaskStateIntent = {
      ...unsignedIntent,
      signature: signCanonicalPayload(unsignedIntent, this.storageKey),
    }
    await commit(record, () => {
      this.writeAtomicSync(intentPath(this.directory, taskId), JSON.stringify(intent, null, 2) + '\n')
      this.writeAtomicSync(statePath(this.directory, taskId), migratedSerialized)
      this.writeAtomicSync(headPath(this.directory, taskId), JSON.stringify(record, null, 2) + '\n')
    }, preserveRevision ? anchor : undefined)
    return migrated
  }

  private async saveUnsafe(state: AgentTaskState, ifAbsent = false): Promise<'created' | 'exists'> {
    const restored = await restoreAgentTaskState(state, { storageKey: this.storageKey, minimumRevision: 0 })
    const serialized = serializeState(restored)
    const stateHash = sha256(serialized)
    return this.withLock(restored.taskId, async (_assertOwnership, commit, cleanupIntent, quarantineIntent) => {
      await this.recoverIntent(restored.taskId, cleanupIntent, commit, quarantineIntent)
      return this.saveRestoredWithinLock(restored, serialized, stateHash, ifAbsent, commit)
    })
  }

  private async saveRestoredWithinLock(
    restored: AgentTaskState,
    serialized: string,
    stateHash: string,
    ifAbsent: boolean,
    commit: CommitAgentTaskState,
  ): Promise<'created' | 'exists'> {
      this.assertCompletedLearning(restored)
      const anchor = await this.readAnchor(restored.taskId)
      if (anchor?.schemaVersion === LEGACY_AGENT_TASK_SCHEMA_VERSION) {
        throw new Error('Legacy agent task state requires explicit v6 migration before saving')
      }
      if (anchor?.schemaVersion === PREVIOUS_AGENT_TASK_SCHEMA_VERSION) {
        throw new Error('Legacy agent task state requires explicit v7 migration before saving')
      }
      if (anchor?.schemaVersion === AGENT_LEARNING_RECEIPT_SCHEMA_VERSION) {
        throw new Error('Legacy agent task state requires explicit v8 migration before saving')
      }
      if (anchor?.schemaVersion === AGENT_SKU_STATE_SCHEMA_VERSION) {
        throw new Error('Legacy agent task state requires explicit v9 migration before saving')
      }
      if (anchor?.schemaVersion === AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION) {
        throw new Error('Legacy agent task state requires explicit v10 migration before saving')
      }
      if (anchor?.schemaVersion === AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION) {
        throw new Error('Legacy agent task state requires explicit v11 migration before saving')
      }
      if (anchor?.schemaVersion === AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION) {
        throw new Error('Legacy agent task state requires explicit v12 migration before saving')
      }
      if (anchor?.schemaVersion === AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION) {
        throw new Error('Legacy agent task state requires explicit v13 migration before saving')
      }
      if (ifAbsent && anchor) {
        if (restored.revision !== 0) throw new Error('Agent task createIfAbsent requires an initial state')
        return 'exists'
      }
      const record: AgentTaskStateAnchorRecord = {
        schemaVersion: AGENT_TASK_SCHEMA_VERSION,
        taskId: restored.taskId,
        revision: restored.revision,
        stateHash,
      }
      if (!anchor) {
        if (restored.revision !== 0) throw new Error('Cannot save a non-initial agent task state without a trusted high-water anchor')
      } else if (restored.revision < anchor.revision) {
        throw new Error('Agent task state is older than the trusted high-water mark')
      } else if (restored.revision === anchor.revision) {
        if (anchor.stateHash !== stateHash) throw new Error('Agent task state does not match the trusted high-water anchor')
      } else if (restored.revision !== anchor.revision + 1) {
        throw new Error('Agent task state revision must be exactly one newer than the trusted high-water mark')
      }
      if (restored.revision > 0 && restored.revision !== anchor?.revision && restored.previousStateHash !== anchor?.stateHash) {
        throw new Error('Agent task state does not extend the trusted high-water anchor')
      }

      const unsignedIntent: AgentTaskStateIntentPayload = {
        ...record,
        baseRevision: anchor?.revision ?? null,
        baseStateHash: anchor?.stateHash ?? null,
        serializedState: serialized,
      }
      const intent: AgentTaskStateIntent = {
        ...unsignedIntent,
        signature: signCanonicalPayload(unsignedIntent, this.storageKey),
      }
      await commit(record, () => {
        this.writeAtomicSync(intentPath(this.directory, restored.taskId), JSON.stringify(intent, null, 2) + '\n')
        this.writeAtomicSync(statePath(this.directory, restored.taskId), serialized)
        this.writeAtomicSync(headPath(this.directory, restored.taskId), JSON.stringify(record, null, 2) + '\n')
      })
      // Both `save` and `withTaskLease` finish here, so terminal observations are
      // recorded regardless of which path committed the completed/failed state.
      this.recordTerminalRecipeObservations(restored)
      return 'created'
  }

  private async recoverIntent(taskId: string, cleanupIntent: CleanupAgentTaskStateIntent, commit: CommitAgentTaskState, quarantineIntent: QuarantineAgentTaskStateIntent): Promise<void> {
    const intent = await this.readIntent(taskId, quarantineIntent)
    if (!intent) return
    if (intent.schemaVersion !== AGENT_TASK_SCHEMA_VERSION) {
      throw new Error('Pending legacy agent task intent requires explicit recovery before migration')
    }
    if (sha256(intent.serializedState) !== intent.stateHash) {
      await this.handleCorruptIntent(taskId, new Error('Agent task state intent hash does not match'), quarantineIntent)
      return
    }
    let embedded: unknown
    try {
      embedded = JSON.parse(intent.serializedState) as unknown
    } catch (error) {
      await this.handleCorruptIntent(taskId, error, quarantineIntent)
      return
    }
    const state = await restoreAgentTaskState(embedded, {
      storageKey: this.storageKey,
      minimumRevision: 0,
    })
    if (state.taskId !== taskId || state.revision !== intent.revision) {
      throw new Error('Agent task state intent does not match its signed state')
    }
    const record: AgentTaskStateAnchorRecord = {
      schemaVersion: AGENT_TASK_SCHEMA_VERSION,
      taskId,
      revision: intent.revision,
      stateHash: intent.stateHash,
    }
    const anchor = await this.readAnchor(taskId)
    const sameRevisionMigration = (anchor?.schemaVersion === AGENT_LEARNING_RECEIPT_SCHEMA_VERSION
      || anchor?.schemaVersion === AGENT_SKU_STATE_SCHEMA_VERSION
      || anchor?.schemaVersion === AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION
      || anchor?.schemaVersion === AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION
      || anchor?.schemaVersion === AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION
      || anchor?.schemaVersion === AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION)
      && intent.schemaVersion === AGENT_TASK_SCHEMA_VERSION
      && intent.baseRevision === anchor.revision
      && intent.baseStateHash === anchor.stateHash
      && intent.revision === anchor.revision
    if (anchor && anchor.revision >= intent.revision) {
      if (anchor.revision === intent.revision && anchor.stateHash !== intent.stateHash) {
        if (!sameRevisionMigration) {
          throw new Error('Agent task state intent does not match the trusted high-water anchor')
        }
        const head = await this.readHead(taskId)
        const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
        if (head.schemaVersion !== AGENT_TASK_SCHEMA_VERSION || head.revision !== intent.revision || head.stateHash !== intent.stateHash || sha256(serialized) !== intent.stateHash) {
          throw new Error('Agent task state intent does not match the persisted explicit schema migration')
        }
        await commit(record, () => {}, anchor)
        return
      }
      const head = await this.readHead(taskId)
      if (head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) {
        throw new Error('Persisted agent task head does not match its trusted high-water anchor')
      }
      const current = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
      if (sha256(current) !== anchor.stateHash) throw new Error('Agent task state file does not match its high-water head')
      this.activeCommitIntentIdentity = inspectRegularFile(intentPath(this.directory, taskId), this.requireRootIdentity(), 'Agent task state intent')
      await cleanupIntent()
      return
    }
    if (!anchor) {
      if (intent.baseRevision !== null || intent.baseStateHash !== null || intent.revision !== 0) {
        throw new Error('Agent task state intent cannot bootstrap a non-initial revision without a trusted high-water anchor')
      }
    } else {
      if (intent.baseRevision !== anchor.revision || intent.baseStateHash !== anchor.stateHash) {
        throw new Error('Agent task state intent does not match its expected base anchor')
      }
      if (intent.revision !== anchor.revision + 1) {
        throw new Error('Agent task state intent revision must be exactly one newer than its base anchor')
      }
    }
    if (intent.revision > 0 && state.previousStateHash !== anchor?.stateHash) {
      throw new Error('Agent task state intent does not extend its base anchor')
    }
    await commit(record, () => {
      this.writeAtomicSync(statePath(this.directory, taskId), intent.serializedState)
      this.writeAtomicSync(headPath(this.directory, taskId), JSON.stringify(record, null, 2) + '\n')
    })
  }

  private async loadUnsafe(taskId: string, assertRoot?: () => Promise<void>): Promise<AgentTaskState> {
    await assertRoot?.()
    const anchor = await this.readAnchor(taskId)
    await assertRoot?.()
    if (!anchor) throw new Error('No trusted high-water anchor exists for agent task: ' + taskId)
    if (anchor.schemaVersion !== AGENT_TASK_SCHEMA_VERSION) {
      throw new Error('Legacy agent task state requires explicit schema migration before loading')
    }
    await assertRoot?.()
    const head = await this.readHead(taskId)
    await assertRoot?.()
    if (head.schemaVersion !== anchor.schemaVersion || head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) {
      throw new Error('Persisted agent task head does not match its trusted high-water anchor')
    }
    await assertRoot?.()
    const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
    await assertRoot?.()
    if (sha256(serialized) !== anchor.stateHash) throw new Error('Agent task state file does not match its high-water head')
    const state = await restoreAgentTaskState(JSON.parse(serialized) as unknown, { storageKey: this.storageKey, minimumRevision: anchor.revision })
    await assertRoot?.()
    if (state.taskId !== taskId) throw new Error('Agent task state task ID does not match the requested task')
    if (state.revision !== anchor.revision) throw new Error('Agent task state revision does not match its high-water head')
    return state
  }

  private async readAnchor(taskId: string): Promise<AgentTaskStateAnchorRecord | undefined> {
    const record = await this.anchor.get(taskId)
    if (!record) return undefined
    const parsed = agentTaskStateAnchorRecordSchema.parse(record)
    if (parsed.taskId !== taskId) throw new Error('Agent task state anchor task ID does not match')
    return parsed
  }

  private async readTombstone(taskId: string): Promise<AgentTaskDeletionTombstone | undefined> {
    let anchorTombstone: AgentTaskDeletionTombstone | undefined
    if (this.anchor.getTombstone) {
      let record: AgentTaskDeletionTombstone | undefined
      try {
        record = await this.anchor.getTombstone(taskId)
      } catch (error) {
        throw new AgentTaskDeletionError('tombstone-unreadable', 'Agent task deletion tombstone could not be read: ' + errorMessage(error), { cause: error })
      }
      if (record) {
        try {
          anchorTombstone = agentTaskDeletionTombstoneSchema.parse(record)
        } catch (error) {
          throw new AgentTaskDeletionError('tombstone-unreadable', 'Agent task deletion tombstone is invalid', { cause: error })
        }
        if (anchorTombstone.taskId !== taskId) throw new AgentTaskDeletionError('tombstone-unreadable', 'Agent task deletion tombstone task ID does not match')
      }
    }
    const localTombstone = await this.readLocalDeletionMarker(taskId)
    if (anchorTombstone && localTombstone) {
      if (anchorTombstone.version !== localTombstone.version
        || anchorTombstone.taskId !== localTombstone.taskId
        || anchorTombstone.deletedFromSchemaVersion !== localTombstone.deletedFromSchemaVersion
        || anchorTombstone.deletedFromRevision !== localTombstone.deletedFromRevision
        || anchorTombstone.deletedFromStateHash !== localTombstone.deletedFromStateHash
        || anchorTombstone.deletionId !== localTombstone.deletionId
        || anchorTombstone.deletedAt !== localTombstone.deletedAt) {
        throw new AgentTaskDeletionError('tombstone-unreadable', 'Agent task deletion markers conflict with each other')
      }
    }
    if (!anchorTombstone && localTombstone) {
      let anchorRecord: AgentTaskStateAnchorRecord | undefined
      try {
        anchorRecord = await this.readAnchor(taskId)
      } catch (error) {
        throw new AgentTaskDeletionError('tombstone-unreadable', 'Agent task deletion marker cannot be verified against the trusted anchor: ' + errorMessage(error), { cause: error })
      }
      if (!anchorRecord) {
        throw new AgentTaskDeletionError('tombstone-unreadable', 'Agent task deletion marker has no trusted anchor high-water record')
      }
      const expected = agentTaskDeletionHighWaterRecord(localTombstone)
      if (anchorRecord.schemaVersion !== expected.schemaVersion
        || anchorRecord.taskId !== expected.taskId
        || anchorRecord.revision !== expected.revision
        || anchorRecord.stateHash !== expected.stateHash) {
        throw new AgentTaskDeletionError('tombstone-unreadable', 'Agent task deletion marker does not match the trusted anchor high-water record')
      }
    }
    const tombstone = anchorTombstone ?? localTombstone
    return tombstone ? Object.freeze({ ...tombstone }) : undefined
  }

  private async readLocalDeletionMarker(taskId: string): Promise<AgentTaskDeletionTombstone | undefined> {
    const path = deletedMarkerPath(this.directory, taskId)
    let serialized: string
    try {
      serialized = await readRegularUtf8(path, this.directory, 'Agent task deletion marker')
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return undefined
      throw new AgentTaskDeletionError('tombstone-unreadable', 'Agent task deletion marker could not be read: ' + errorMessage(error), { cause: error })
    }
    try {
      const parsed = agentTaskDeletionTombstoneSchema.parse(JSON.parse(serialized) as unknown)
      if (parsed.taskId !== taskId) throw new Error('Task ID does not match')
      return Object.freeze({ ...parsed })
    } catch (error) {
      throw new AgentTaskDeletionError('tombstone-unreadable', 'Agent task deletion marker is invalid', { cause: error })
    }
  }

  private async finalizeTaskDeletion(
    taskId: string,
    expectedRevision: number,
    tombstone: AgentTaskDeletionTombstone,
    state: AgentTaskState | undefined,
    options: AgentTaskDeletionOptions,
    assertOwnership: () => Promise<void>,
    status: 'deleted' | 'already-deleted',
  ): Promise<AgentTaskDeletionResult> {
    const removed: string[] = []
    const preserved: AgentTaskDeletionPreservedItem[] = []
    const warnings: string[] = []
    const inspection = await this.inspectDeletedStateFile(taskId, tombstone, assertOwnership)
    if (inspection.preserved) preserved.push(inspection.preserved)
    const verifiedState = inspection.state ?? state
    await assertOwnership()
    if (status === 'already-deleted' && this.anchor.retire) {
      try {
        const expectedFromTombstone: AgentTaskStateAnchorRecord = {
          schemaVersion: tombstone.deletedFromSchemaVersion,
          taskId,
          revision: tombstone.deletedFromRevision,
          stateHash: tombstone.deletedFromStateHash,
        }
        await this.anchor.retire(taskId, expectedFromTombstone, tombstone)
        await assertOwnership()
      } catch (error) {
        throw new AgentTaskDeletionError(
          'anchor-repair-failed',
          'Agent task deletion anchor repair failed: ' + errorMessage(error),
          { cause: error, tombstone },
        )
      }
    }
    const markerPath = deletedMarkerPath(this.directory, taskId)
    try {
      const existingLocal = await this.readLocalDeletionMarker(taskId)
      if (!existingLocal) {
        await assertOwnership()
        this.writeAtomicSync(markerPath, JSON.stringify(tombstone, null, 2) + '\n')
      } else if (existingLocal.version !== tombstone.version
        || existingLocal.deletedFromSchemaVersion !== tombstone.deletedFromSchemaVersion
        || existingLocal.deletedFromRevision !== tombstone.deletedFromRevision
        || existingLocal.deletedFromStateHash !== tombstone.deletedFromStateHash
        || existingLocal.deletionId !== tombstone.deletionId
        || existingLocal.deletedAt !== tombstone.deletedAt) {
        throw new AgentTaskDeletionError('tombstone-unreadable', 'Agent task deletion marker conflicts with the anchor tombstone')
      }
    } catch (error) {
      if (error instanceof AgentTaskDeletionError) throw error
      preserved.push({ item: basename(markerPath), reason: errorMessage(error), ownership: 'cleanup-failed' })
      warnings.push('Agent task deletion marker could not be persisted: ' + errorMessage(error) + '; retry deletion to finish cleanup')
    }
    let artifactsCompleted = true
    const stateUnverified = inspection.exists && !inspection.verified
    if (stateUnverified) {
      artifactsCompleted = false
      warnings.push('Agent task state file failed verification after deletion; task artifact cleanup was skipped and core state was preserved')
    } else if (options.cleanupTaskArtifacts) {
      let reportValue: AgentTaskArtifactCleanupReport | void = undefined
      let cleanupFailed = false
      try {
        reportValue = await options.cleanupTaskArtifacts(Object.freeze({ taskId, expectedRevision, tombstone, state: verifiedState, assertOwnership }))
      } catch (error) {
        cleanupFailed = true
        artifactsCompleted = false
        const message = errorMessage(error)
        preserved.push({ item: 'task-artifacts', reason: message, ownership: 'cleanup-failed' })
        warnings.push('Task artifact cleanup did not complete: ' + message + '; retry deletion to finish cleanup')
      }
      if (!cleanupFailed) {
        await assertOwnership()
        const normalized = normalizeAgentTaskCleanupReport(reportValue)
        removed.push(...normalized.removed)
        preserved.push(...normalized.preserved)
        warnings.push(...normalized.warnings)
        if (normalized.preserved.some((item) => item.ownership !== 'external' && item.ownership !== 'shared')) {
          artifactsCompleted = false
          warnings.push('Task artifact cleanup reported retryable or unverified preserved items; verified state was retained; retry deletion to finish cleanup')
        }
      }
    }
    if (artifactsCompleted) {
      await this.cleanupCoreTaskFiles(taskId, tombstone, inspection.exists && inspection.verified, assertOwnership, removed, preserved, warnings)
    } else if (inspection.exists && inspection.verified) {
      preserved.push({
        item: basename(statePath(this.directory, taskId)),
        reason: 'Verified state was retained until task artifact cleanup completes; retry deletion',
        ownership: 'blocked',
      })
      warnings.push('Agent task state files were retained because artifact cleanup did not complete; retry deletion to finish cleanup')
    }
    return Object.freeze({
      status,
      taskId,
      deletedRevision: tombstone.deletedFromRevision,
      tombstone,
      removed: Object.freeze([...removed]),
      preserved: Object.freeze(preserved.map((item) => Object.freeze({ ...item }))),
      warnings: Object.freeze([...warnings]),
    })
  }

  private async inspectDeletedStateFile(
    taskId: string,
    tombstone: AgentTaskDeletionTombstone,
    assertOwnership: () => Promise<void>,
  ): Promise<{ state: AgentTaskState | undefined; exists: boolean; verified: boolean; preserved?: AgentTaskDeletionPreservedItem }> {
    const path = statePath(this.directory, taskId)
    let serialized: string
    try {
      await assertOwnership()
      serialized = await readRegularUtf8(path, this.directory, 'Agent task state')
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return { state: undefined, exists: false, verified: false }
      return {
        state: undefined,
        exists: true,
        verified: false,
        preserved: { item: basename(path), reason: 'State file could not be verified after deletion: ' + errorMessage(error), ownership: 'unverified' },
      }
    }
    if (sha256(serialized) !== tombstone.deletedFromStateHash) {
      return {
        state: undefined,
        exists: true,
        verified: false,
        preserved: { item: basename(path), reason: 'State file does not match the deletion tombstone; preserved', ownership: 'unverified' },
      }
    }
    try {
      const state = await restoreAgentTaskState(JSON.parse(serialized) as unknown, {
        storageKey: this.storageKey,
        minimumRevision: tombstone.deletedFromRevision,
      })
      if (state.taskId !== taskId
        || state.revision !== tombstone.deletedFromRevision
        || state.schemaVersion !== tombstone.deletedFromSchemaVersion) {
        throw new Error('State does not match the deletion tombstone')
      }
      return { state, exists: true, verified: true }
    } catch (error) {
      return {
        state: undefined,
        exists: true,
        verified: false,
        preserved: { item: basename(path), reason: 'State file failed verification after deletion: ' + errorMessage(error), ownership: 'unverified' },
      }
    }
  }

  private async cleanupCoreTaskFiles(
    taskId: string,
    tombstone: AgentTaskDeletionTombstone,
    stateFileVerified: boolean,
    assertOwnership: () => Promise<void>,
    removed: string[],
    preserved: AgentTaskDeletionPreservedItem[],
    warnings: string[],
  ): Promise<void> {
    const rootIdentity = this.requireRootIdentity()
    assertRootIdentity(rootIdentity.path, rootIdentity)
    let entries: string[]
    try {
      entries = readdirSync(this.directory)
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return
      preserved.push({ item: 'task-state-directory', reason: errorMessage(error), ownership: 'unverified' })
      warnings.push('Agent task state directory could not be scanned for cleanup: ' + errorMessage(error))
      return
    }
    const escapedTaskId = taskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const quarantinePattern = new RegExp('^' + escapedTaskId + '\\.intent\\.json\\.corrupt\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
    const tempPattern = new RegExp('^' + escapedTaskId + '\\.(?:json|head\\.json|intent\\.json|deleted\\.json)\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$')
    const stateName = taskId + '.json'
    const headName = taskId + '.head.json'
    const intentName = taskId + '.intent.json'
    const candidates = entries
      .filter((name) => name === stateName || name === headName || name === intentName || quarantinePattern.test(name) || tempPattern.test(name))
      .sort((left, right) => {
        const rank = (name: string): number => name === stateName ? 0 : name === headName ? 1 : name === intentName ? 2 : 3
        return rank(left) - rank(right) || left.localeCompare(right)
      })
    let removedAny = false
    for (const name of candidates) {
      await assertOwnership()
      const path = join(this.directory, name)
      try {
        const root = this.requireRootIdentity()
        assertRootIdentity(root.path, root)
        let identity
        try {
          identity = inspectRegularFile(path, root, 'Agent task state file')
        } catch (error) {
          if (hasErrorCode(error, 'ENOENT')) continue
          throw error
        }
        let label: string
        if (name === stateName) {
          if (!stateFileVerified) continue
          const serialized = await readRegularUtf8(path, this.directory, 'Agent task state')
          if (sha256(serialized) !== tombstone.deletedFromStateHash) throw new Error('Agent task state file does not match the deletion tombstone')
          assertSamePath(inspectRegularFile(path, root, 'Agent task state file'), identity, 'Agent task state file')
          rmSync(path, { force: true })
          label = 'state'
        } else if (name === headName) {
          const head = agentTaskStateHeadSchema.parse(JSON.parse(await readRegularUtf8(path, this.directory, 'Agent task state head')) as unknown)
          if (head.taskId !== taskId
            || head.schemaVersion !== tombstone.deletedFromSchemaVersion
            || head.revision !== tombstone.deletedFromRevision
            || head.stateHash !== tombstone.deletedFromStateHash) {
            throw new Error('Agent task head does not match the deletion tombstone')
          }
          assertSamePath(inspectRegularFile(path, root, 'Agent task state head'), identity, 'Agent task state head')
          rmSync(path, { force: true })
          label = 'head'
        } else if (name === intentName) {
          const intent = agentTaskStateIntentSchema.parse(JSON.parse(await readRegularUtf8(path, this.directory, 'Agent task state intent')) as unknown)
          if (intent.taskId !== taskId) throw new Error('Agent task intent task ID does not match')
          if (!verifyCanonicalPayloadSignature(agentTaskStateIntentSignaturePayload(intent), intent.signature, this.storageKey)) {
            throw new Error('Agent task state intent signature is invalid')
          }
          assertSamePath(inspectRegularFile(path, root, 'Agent task state intent'), identity, 'Agent task state intent')
          rmSync(path, { force: true })
          label = 'intent'
        } else {
          assertSamePath(inspectRegularFile(path, root, 'Agent task state temporary file'), identity, 'Agent task state temporary file')
          rmSync(path, { force: true })
          label = name
        }
        removed.push(label)
        removedAny = true
      } catch (error) {
        if (hasErrorCode(error, 'ENOENT')) continue
        const message = errorMessage(error)
        preserved.push({ item: name, reason: message, ownership: 'unverified' })
        warnings.push('Agent task state file was preserved: ' + name + ': ' + message)
      }
    }
    if (removedAny) {
      try { this.syncDirectorySync(join(this.directory, stateName)) }
      catch (error) { warnings.push('Agent task state directory sync failed after cleanup: ' + errorMessage(error)) }
    }
  }

  private async readHead(taskId: string): Promise<AgentTaskStateHead> {
    const parsed = agentTaskStateHeadSchema.parse(JSON.parse(await readRegularUtf8(headPath(this.directory, taskId), this.directory, 'Agent task state head')) as unknown)
    if (parsed.taskId !== taskId) throw new Error('Agent task state head task ID does not match')
    return parsed
  }

  private async readIntent(taskId: string, quarantineIntent: QuarantineAgentTaskStateIntent): Promise<AgentTaskStateIntent | undefined> {
    let serialized: string
    try {
      serialized = await readRegularUtf8(intentPath(this.directory, taskId), this.directory, 'Agent task state intent')
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return undefined
      throw error
    }
    let parsed: AgentTaskStateIntent
    try {
      parsed = agentTaskStateIntentSchema.parse(JSON.parse(serialized) as unknown)
    } catch (error) {
      await this.handleCorruptIntent(taskId, error, quarantineIntent)
      return undefined
    }
    if (parsed.taskId !== taskId) {
      await this.handleCorruptIntent(taskId, new Error('Agent task state intent task ID does not match'), quarantineIntent)
      return undefined
    }
    if (!verifyCanonicalPayloadSignature(agentTaskStateIntentSignaturePayload(parsed), parsed.signature, this.storageKey)) {
      throw new Error('Agent task state intent signature is invalid')
    }
    return parsed
  }

  private async handleCorruptIntent(taskId: string, cause: unknown, quarantineIntent: QuarantineAgentTaskStateIntent): Promise<void> {
    if (!await this.isPersistedStateConsistent(taskId)) {
      throw new Error('Agent task state intent is corrupt and persisted state is inconsistent', { cause })
    }
    this.onBeforeQuarantineCorruptIntent(taskId)
    await quarantineIntent(taskId, cause)
  }

  private async isPersistedStateConsistent(taskId: string): Promise<boolean> {
    try {
      const anchor = await this.readAnchor(taskId)
      if (!anchor) {
        const headExists = await this.pathExists(headPath(this.directory, taskId))
        const stateExists = await this.pathExists(statePath(this.directory, taskId))
        return !headExists && !stateExists
      }
      if (anchor.schemaVersion !== AGENT_TASK_SCHEMA_VERSION) return false
      const head = await this.readHead(taskId)
      if (head.schemaVersion !== anchor.schemaVersion || head.revision !== anchor.revision || head.stateHash !== anchor.stateHash) return false
      const serialized = await readRegularUtf8(statePath(this.directory, taskId), this.directory, 'Agent task state')
      if (sha256(serialized) !== anchor.stateHash) return false
      const state = await restoreAgentTaskState(JSON.parse(serialized) as unknown, { storageKey: this.storageKey, minimumRevision: anchor.revision })
      return state.taskId === taskId && state.revision === anchor.revision
    } catch {
      return false
    }
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await stat(path)
      return true
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return false
      throw error
    }
  }

  private requireRootIdentity(): PathIdentity {
    if (!this.activeRootIdentity) throw new Error('Agent task state root has no verified lease identity')
    return this.activeRootIdentity
  }

  private assertDatabaseFiles(rootIdentity: PathIdentity): PathIdentity | undefined {
    assertRootIdentity(rootIdentity.path, rootIdentity)
    let databaseIdentity: PathIdentity | undefined
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const path = this.databasePath() + suffix
      let info
      try { info = lstatSync(path) }
      catch (error) { if (hasErrorCode(error, 'ENOENT')) continue; throw error }
      if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) throw new Error('Agent task state lock database must be a regular single-link file')
      assertContainedPath(rootIdentity.path, path, 'Agent task state lock database')
      if (!suffix) databaseIdentity = { path: realpathSync.native(path), dev: info.dev, ino: info.ino }
    }
    if (databaseIdentity && this.databaseIdentity) assertSamePath(databaseIdentity, this.databaseIdentity, 'Agent task state lock database')
    if (!this.databaseIdentity) this.databaseIdentity = databaseIdentity
    return databaseIdentity
  }

  private writeAtomicSync(path: string, content: string): void {
    const rootIdentity = this.requireRootIdentity()
    assertRootIdentity(rootIdentity.path, rootIdentity)
    assertContainedPath(rootIdentity.path, path, 'Agent task state file')
    const temporary = path + '.' + randomUUID() + '.tmp'
    let handle: number | undefined
    let temporaryIdentity: PathIdentity | undefined
    try {
      handle = openSync(temporary, 'wx', 0o600)
      const opened = fstatSync(handle)
      if (!opened.isFile() || opened.nlink > 1) throw new Error('Agent task state temporary file must be a regular single-link file')
      temporaryIdentity = { path: realpathSync.native(temporary), dev: opened.dev, ino: opened.ino }
      assertContainedPath(rootIdentity.path, temporaryIdentity.path, 'Agent task state temporary file')
      assertRootIdentity(rootIdentity.path, rootIdentity)
      writeFileSync(handle, content, 'utf8')
      fsyncSync(handle)
      closeSync(handle)
      handle = undefined
      this.renameAtomicSync(temporary, path, rootIdentity, temporaryIdentity)
      if (path.endsWith('.intent.json')) {
        this.activeCommitIntentIdentity = inspectRegularFile(path, rootIdentity, 'Agent task state intent')
      }
      this.syncDirectorySync(path)
      this.onCommitFileWritten(path)
      if (this.activeCommitDatabase && this.activeCommitTaskId && this.activeCommitLease) {
        this.assertLeaseInTransaction(this.activeCommitDatabase, this.activeCommitTaskId, this.activeCommitLease)
      }
    } catch (error) {
      if (handle !== undefined) {
        try { closeSync(handle) } catch (cleanupError) { attachCleanupError(error, cleanupError) }
      }
      if (temporaryIdentity || this.activeRootIdentity) removeTemporaryFile(temporary, temporaryIdentity, rootIdentity, error)
      throw error
    }
  }

  private renameAtomicSync(temporary: string, path: string, rootIdentity = this.requireRootIdentity(), temporaryIdentity = inspectRegularFile(temporary, rootIdentity, 'Agent task state temporary file')): void {
    for (let attempt = 0; ; attempt += 1) {
      assertRootIdentity(rootIdentity.path, rootIdentity)
      assertSamePath(inspectRegularFile(temporary, rootIdentity, 'Agent task state temporary file'), temporaryIdentity, 'Agent task state temporary file')
      assertContainedPath(rootIdentity.path, path, 'Agent task state file')
      if (lstatSync(path, { throwIfNoEntry: false })) inspectRegularFile(path, rootIdentity, 'Agent task state destination file')
      try {
        renameSync(temporaryIdentity.path, path)
        return
      } catch (error) {
        const code = errorCode(error)
        if (attempt >= 4 || !code || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error
        sleepSync(10 * 2 ** attempt)
      }
    }
  }

  protected syncDirectorySync(path: string): void {
    const rootIdentity = this.requireRootIdentity()
    assertRootIdentity(rootIdentity.path, rootIdentity)
    let handle: number | undefined
    let failure: unknown
    try {
      handle = openSync(dirname(path), 'r')
      const opened = fstatSync(handle)
      if (!opened.isDirectory() || opened.dev !== rootIdentity.dev || opened.ino !== rootIdentity.ino) throw new Error('Agent task state directory identity changed while it was being synced')
      fsyncSync(handle)
    } catch (error) {
      if (isUnsupportedDirectorySyncError(error)) return
      failure = error
      throw error
    } finally {
      if (handle !== undefined) {
        try { closeSync(handle) }
        catch (error) {
          if (failure === undefined) throw error
          attachCleanupError(failure, error)
        }
      }
    }
  }

  protected async syncDirectory(path: string): Promise<void> {
    let handle
    try {
      handle = await open(dirname(path), 'r')
    } catch (error) {
      if (isUnsupportedDirectorySyncError(error)) return
      throw error
    }
    let failure: unknown
    try {
      await handle.sync()
    } catch (error) {
      if (isUnsupportedDirectorySyncError(error)) return
      failure = error
      throw error
    } finally {
      try { await handle.close() }
      catch (error) {
        if (failure === undefined) throw error
        attachCleanupError(failure, error)
      }
    }
  }

  private async withLock<T>(taskId: string, operation: (assertOwnership: () => Promise<void>, commit: CommitAgentTaskState, cleanupIntent: CleanupAgentTaskStateIntent, quarantineIntent: QuarantineAgentTaskStateIntent) => Promise<T>, options: { allowDeleted?: boolean; failIfLeaseActive?: boolean } = {}): Promise<T> {
    const key = resolve(this.directory)
    const previous = FileAgentTaskStateStore.operationTails.get(key) ?? Promise.resolve()
    const run = previous.then(() => this.withLockSerialized(taskId, operation, options))
    const tail = run.then(() => undefined, () => undefined)
    FileAgentTaskStateStore.operationTails.set(key, tail)
    void tail.then(() => {
      if (FileAgentTaskStateStore.operationTails.get(key) === tail) FileAgentTaskStateStore.operationTails.delete(key)
    })
    return run
  }

  private async withLockSerialized<T>(taskId: string, operation: (assertOwnership: () => Promise<void>, commit: CommitAgentTaskState, cleanupIntent: CleanupAgentTaskStateIntent, quarantineIntent: QuarantineAgentTaskStateIntent) => Promise<T>, options: { allowDeleted?: boolean; failIfLeaseActive?: boolean } = {}): Promise<T> {
    const rootIdentity = prepareRootIdentity(this.directory)
    this.activeRootIdentity = rootIdentity
    this.activeCommitIntentIdentity = undefined
    let lease: LockLease
    try { lease = await this.acquireLease(taskId, { failIfActive: options.failIfLeaseActive === true }) }
    catch (error) {
      this.activeRootIdentity = undefined
      this.activeCommitIntentIdentity = undefined
      throw error
    }
    let heartbeatStopped = false
    this.heartbeatFailure = undefined
    let heartbeatInFlight: Promise<void> = Promise.resolve()
    const assertOwnership = async (): Promise<void> => {
      if (this.heartbeatFailure) throw new Error('Agent task state lock ownership was lost', { cause: this.heartbeatFailure })
      await this.assertLeaseWithRetry(taskId, lease)
    }
    const commit: CommitAgentTaskState = (record, writeFiles, migrationBase) => this.commitRecord(taskId, lease, record, writeFiles, migrationBase)
    const cleanupIntent: CleanupAgentTaskStateIntent = () => this.cleanupIntent(taskId, lease)
    const quarantineIntent: QuarantineAgentTaskStateIntent = (corruptTaskId, _cause) => this.quarantineCorruptIntent(corruptTaskId, lease)
    const heartbeat = setInterval(() => {
      if (heartbeatStopped || lease.commitInProgress || this.heartbeatFailure) return
      heartbeatInFlight = heartbeatInFlight.then(async () => {
        if (heartbeatStopped || lease.commitInProgress || this.heartbeatFailure) return
        try {
          this.onHeartbeat(taskId)
          this.assertLease(taskId, lease)
        } catch (error) {
          if (!isSqliteBusy(error)) this.heartbeatFailure = error
        }
      })
    }, this.lockHeartbeatMs)
    heartbeat.unref?.()
    try {
      this.onLeaseAcquired(taskId)
      await assertOwnership()
      if (!options.allowDeleted) {
        const tombstone = await this.readTombstone(taskId)
        if (tombstone) throw new AgentTaskDeletionError('task-deleted', 'Agent task has been permanently deleted: ' + taskId, { tombstone })
      }
      const result = await operation(assertOwnership, commit, cleanupIntent, quarantineIntent)
      await assertOwnership()
      return result
    } finally {
      heartbeatStopped = true
      clearInterval(heartbeat)
      await heartbeatInFlight
      try { await this.releaseLeaseWithRetry(taskId, lease) }
      finally { this.activeRootIdentity = undefined; this.activeCommitIntentIdentity = undefined }
    }
  }

  private databasePath(): string {
    return join(this.directory, 'task-state-locks.sqlite')
  }

  private ensureDatabase(database: DatabaseSync): void {
    const version = (database.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0
    const table = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_state_locks'").get() as { name?: string } | undefined
    if (version === taskStateLockSchemaVersion && table) {
      this.assertLockSchema(database)
      return
    }
    this.initializeDatabase(database)
  }

  private withDatabase<T>(operation: (database: DatabaseSync) => T): T {
    const rootIdentity = this.requireRootIdentity()
    this.assertDatabaseFiles(rootIdentity)
    const database = new DatabaseSync(this.databasePath(), { timeout: Math.max(1, this.lockPollMs) })
    let failure: unknown
    try {
      this.assertDatabaseFiles(rootIdentity)
      this.ensureDatabase(database)
      this.assertDatabaseFiles(rootIdentity)
      return operation(database)
    } catch (error) {
      failure = error
      throw error
    } finally {
      closeDatabasePreservingError(database, failure)
    }
  }

  private async openCommitDatabase(): Promise<DatabaseSync> {
    const startedAt = Date.now()
    while (true) {
      let database: DatabaseSync | undefined
      const rootIdentity = this.requireRootIdentity()
      try {
        this.assertDatabaseFiles(rootIdentity)
        database = new DatabaseSync(this.databasePath(), { timeout: Math.max(1, this.lockPollMs) })
        this.assertDatabaseFiles(rootIdentity)
        this.ensureDatabase(database)
        this.assertDatabaseFiles(rootIdentity)
        return database
      } catch (error) {
        try {
          database?.close()
        } catch (cleanupError) {
          attachCleanupError(error, cleanupError)
        }
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        await delay(this.lockPollMs)
      }
    }
  }

  private async beginCommit(database: DatabaseSync): Promise<void> {
    const startedAt = Date.now()
    while (true) {
      try {
        database.exec('BEGIN IMMEDIATE')
        return
      } catch (error) {
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        await delay(this.lockPollMs)
      }
    }
  }

  private commitDatabaseSync(database: DatabaseSync): void {
    const startedAt = Date.now()
    while (true) {
      try {
        database.exec('COMMIT')
        return
      } catch (error) {
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        sleepSync(this.lockPollMs)
      }
    }
  }

  private initializeDatabase(database: DatabaseSync): void {
    const startedAt = Date.now()
    while (true) {
      let transactionStarted = false
      try {
        database.exec('PRAGMA synchronous = FULL')
        database.exec('PRAGMA journal_mode = WAL')
        database.exec('BEGIN IMMEDIATE')
        transactionStarted = true
        const version = (database.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version ?? 0
        if (version > taskStateLockSchemaVersion) throw new Error('Unsupported agent task state lock schema version: ' + version)
        const table = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_state_locks'").get() as { name?: string } | undefined
        if (!table) {
          database.exec(`CREATE TABLE task_state_locks (
            task_id TEXT PRIMARY KEY,
            token TEXT NOT NULL,
            pid INTEGER NOT NULL,
            heartbeat_at INTEGER NOT NULL,
            fence INTEGER NOT NULL,
            active INTEGER NOT NULL DEFAULT 1
          )`)
        } else {
          this.assertLockSchema(database)
        }
        database.exec('PRAGMA user_version = ' + taskStateLockSchemaVersion)
        database.exec('COMMIT')
        transactionStarted = false
        return
      } catch (error) {
        if (transactionStarted) {
          try { database.exec('ROLLBACK') } catch (cleanupError) { attachCleanupError(error, cleanupError) }
        }
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        sleepSync(this.lockPollMs)
      }
    }
  }

  private assertLockSchema(database: DatabaseSync): void {
    const columns = database.prepare('PRAGMA table_info(task_state_locks)').all() as { name?: string; type?: string; notnull?: number; pk?: number }[]
    const expected = [
      { name: 'task_id', type: 'TEXT', notnull: 0, pk: 1 },
      { name: 'token', type: 'TEXT', notnull: 1, pk: 0 },
      { name: 'pid', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'heartbeat_at', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'fence', type: 'INTEGER', notnull: 1, pk: 0 },
      { name: 'active', type: 'INTEGER', notnull: 1, pk: 0 },
    ]
    if (columns.length !== expected.length || expected.some((column, index) => {
      const actual = columns[index]
      return !actual || actual.name !== column.name || actual.type?.toUpperCase() !== column.type || actual.notnull !== column.notnull || actual.pk !== column.pk
    })) {
      throw new Error('Agent task state lock schema is incompatible')
    }
  }

  private transaction<T>(operation: (database: DatabaseSync) => T): T {
    const startedAt = Date.now()
    while (true) {
      try {
        return this.withDatabase((database) => {
          database.exec('BEGIN IMMEDIATE')
          try {
            const result = operation(database)
            database.exec('COMMIT')
            return result
          } catch (error) {
            try { database.exec('ROLLBACK') } catch (cleanupError) { attachCleanupError(error, cleanupError) }
            throw error
          }
        })
      } catch (error) {
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        sleepSync(this.lockPollMs)
      }
    }
  }

  private readLease(database: DatabaseSync, taskId: string): LockRow | undefined {
    return database.prepare('SELECT token, pid, heartbeat_at, fence, active FROM task_state_locks WHERE task_id = ?').get(taskId) as unknown as LockRow | undefined
  }

  private writeLease(database: DatabaseSync, taskId: string, lease: LockLease, pid: number, heartbeatAt: number, fence: number): void {
    database.prepare(`INSERT INTO task_state_locks (task_id, token, pid, heartbeat_at, fence, active)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(task_id) DO UPDATE SET
        token = excluded.token,
        pid = excluded.pid,
        heartbeat_at = excluded.heartbeat_at,
        fence = excluded.fence,
        active = 1`).run(taskId, lease.token, pid, heartbeatAt, fence)
  }

  /**
   * Only a confirmed-dead owner makes a lease reclaimable. A live process with
   * an expired heartbeat (long operation or paused process) is never preempted;
   * acquireLease fails closed instead.
   */
  private isStaleLease(row: LockRow): boolean {
    return !isProcessAlive(row.pid)
  }

  private isHeartbeatStale(row: LockRow, now: number): boolean {
    return now - row.heartbeat_at > this.lockStaleMs
  }

  private async assertNoLegacyLock(taskId: string): Promise<void> {
    try {
      await stat(lockPath(this.directory, taskId))
    } catch (error) {
      if (hasErrorCode(error, 'ENOENT')) return
      throw error
    }
    throw new Error('Legacy filesystem agent task state lock is not supported by the transactional lock backend: ' + taskId)
  }

  private async acquireLease(taskId: string, options: { failIfActive?: boolean } = {}): Promise<LockLease> {
    const startedAt = Date.now()
    while (true) {
      await this.assertNoLegacyLock(taskId)
      try {
        const lease = this.transaction((database) => {
          const current = this.readLease(database, taskId)
          const now = Date.now()
          if (current?.active && !this.isStaleLease(current)) {
            if (options.failIfActive) {
              throw new AgentTaskDeletionBlockedError('task-busy', 'Agent task is currently in use by another operation: ' + taskId)
            }
            if (this.isHeartbeatStale(current, now)) {
              throw new Error('Agent task state lock is held by live process ' + current.pid + ' with an expired heartbeat; refusing to reclaim stale lease: ' + taskId)
            }
            return undefined
          }
          const token = randomUUID()
          const fence = (current?.fence ?? 0) + 1
          this.writeLease(database, taskId, { token, fence, commitInProgress: false }, process.pid, now, fence)
          return { token, fence, commitInProgress: false } satisfies LockLease
        })
        if (lease) return lease
      } catch (error) {
        if (!isSqliteBusy(error)) throw error
      }
      if (Date.now() - startedAt >= this.lockTimeoutMs) {
        throw new Error('Timed out waiting for agent task state lock: ' + taskId)
      }
      await delay(this.lockPollMs)
    }
  }

  private assertLeaseInTransaction(database: DatabaseSync, taskId: string, lease: LockLease): void {
    const current = this.readLease(database, taskId)
    if (!current || current.active !== 1 || current.token !== lease.token || current.fence !== lease.fence) {
      throw new Error('Agent task state lock ownership was lost')
    }
    database.prepare('UPDATE task_state_locks SET heartbeat_at = ? WHERE task_id = ? AND token = ? AND fence = ? AND active = 1')
      .run(Date.now(), taskId, lease.token, lease.fence)
  }

  private assertLease(taskId: string, lease: LockLease): void {
    this.transaction((database) => this.assertLeaseInTransaction(database, taskId, lease))
  }

  private async assertLeaseWithRetry(taskId: string, lease: LockLease): Promise<void> {
    const startedAt = Date.now()
    while (true) {
      try {
        this.assertLease(taskId, lease)
        return
      } catch (error) {
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        await delay(this.lockPollMs)
      }
    }
  }

  protected onReleaseLease(_taskId: string): void {}

  private releaseLease(taskId: string, lease: LockLease): void {
    this.onReleaseLease(taskId)
    this.withDatabase((database) => database.prepare('UPDATE task_state_locks SET active = 0 WHERE task_id = ? AND token = ? AND fence = ? AND active = 1')
      .run(taskId, lease.token, lease.fence))
  }

  private async releaseLeaseWithRetry(taskId: string, lease: LockLease): Promise<void> {
    const startedAt = Date.now()
    while (true) {
      try {
        this.releaseLease(taskId, lease)
        return
      } catch (error) {
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        await delay(this.lockPollMs)
      }
    }
  }

  private async commitRecord(taskId: string, lease: LockLease, record: AgentTaskStateAnchorRecord, writeFiles: CommitAgentTaskStateFiles, migrationBase?: AgentTaskStateAnchorRecord): Promise<void> {
    await this.beforeCommitRecord(taskId)
    if (this.heartbeatFailure) throw new Error('Agent task state lock ownership was lost', { cause: this.heartbeatFailure })
    await this.stageRecord(taskId, lease, writeFiles)
    await this.assertLeaseWithRetry(taskId, lease)
    if (migrationBase) {
      if (!this.anchor.advanceSchemaMigration) throw new Error('Agent task state anchor does not support explicit schema migration')
      await this.anchor.advanceSchemaMigration(taskId, record, migrationBase)
    } else {
      await this.anchor.advance(taskId, record)
    }
    await this.cleanupIntent(taskId, lease)
  }

  private async stageRecord(taskId: string, lease: LockLease, writeFiles: CommitAgentTaskStateFiles): Promise<void> {
    const database = await this.openCommitDatabase()
    let failure: unknown
    let transactionStarted = false
    try {
      await this.beginCommit(database)
      transactionStarted = true
      lease.commitInProgress = true
      this.activeCommitDatabase = database
      this.activeCommitTaskId = taskId
      this.activeCommitLease = lease
      this.assertLeaseInTransaction(database, taskId, lease)
      writeFiles()
      this.assertLeaseInTransaction(database, taskId, lease)
      this.commitDatabaseSync(database)
    } catch (error) {
      failure = error
      if (transactionStarted) {
        try { database.exec('ROLLBACK') } catch (cleanupError) { attachCleanupError(failure, cleanupError) }
      }
      throw error
    } finally {
      this.activeCommitDatabase = undefined
      this.activeCommitTaskId = undefined
      this.activeCommitLease = undefined
      lease.commitInProgress = false
      closeDatabasePreservingError(database, failure)
    }
  }

  private async cleanupIntent(taskId: string, lease: LockLease): Promise<void> {
    if (this.heartbeatFailure) throw new Error('Agent task state lock ownership was lost', { cause: this.heartbeatFailure })
    const database = await this.openCommitDatabase()
    let failure: unknown
    let transactionStarted = false
    try {
      await this.beginCommit(database)
      transactionStarted = true
      this.assertLeaseInTransaction(database, taskId, lease)
      const path = intentPath(this.directory, taskId)
      const rootIdentity = this.requireRootIdentity()
      let info
      try { info = lstatSync(path) }
      catch (error) { if (!hasErrorCode(error, 'ENOENT')) throw error }
      if (info) {
        const identity = inspectRegularFile(path, rootIdentity, 'Agent task state intent')
        if (this.activeCommitIntentIdentity) assertSamePath(identity, this.activeCommitIntentIdentity, 'Agent task state intent')
        assertRootIdentity(rootIdentity.path, rootIdentity)
        assertSamePath(inspectRegularFile(path, rootIdentity, 'Agent task state intent'), identity, 'Agent task state intent')
        rmSync(identity.path, { force: true })
      } else if (this.activeCommitIntentIdentity) {
        throw new Error('Agent task state intent disappeared before cleanup')
      }
      this.syncDirectorySync(path)
      this.assertLeaseInTransaction(database, taskId, lease)
      this.commitDatabaseSync(database)
    } catch (error) {
      failure = error
      if (transactionStarted) {
        try { database.exec('ROLLBACK') } catch (cleanupError) { attachCleanupError(failure, cleanupError) }
      }
      throw error
    } finally {
      closeDatabasePreservingError(database, failure)
    }
  }

  private async quarantineCorruptIntent(taskId: string, lease: LockLease): Promise<void> {
    if (this.heartbeatFailure) throw new Error('Agent task state lock ownership was lost', { cause: this.heartbeatFailure })
    const database = await this.openCommitDatabase()
    let failure: unknown
    let transactionStarted = false
    try {
      await this.beginCommit(database)
      transactionStarted = true
      this.assertLeaseInTransaction(database, taskId, lease)
      const path = intentPath(this.directory, taskId)
      const rootIdentity = this.requireRootIdentity()
      const identity = inspectRegularFile(path, rootIdentity, 'Agent task state intent')
      const quarantine = path + '.corrupt.' + randomUUID()
      assertSamePath(inspectRegularFile(path, rootIdentity, 'Agent task state intent'), identity, 'Agent task state intent')
      this.renameAtomicSync(path, quarantine, rootIdentity, identity)
      this.syncDirectorySync(path)
      this.assertLeaseInTransaction(database, taskId, lease)
      this.commitDatabaseSync(database)
    } catch (error) {
      failure = error
      if (transactionStarted) {
        try { database.exec('ROLLBACK') } catch (cleanupError) { attachCleanupError(failure, cleanupError) }
      }
      throw error
    } finally {
      closeDatabasePreservingError(database, failure)
    }
  }

}
