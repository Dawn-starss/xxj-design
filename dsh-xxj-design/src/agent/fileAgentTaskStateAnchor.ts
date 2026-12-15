import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION, AGENT_LEARNING_RECEIPT_SCHEMA_VERSION, AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION, AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION, AGENT_SKU_STATE_SCHEMA_VERSION, AGENT_TASK_SCHEMA_VERSION, AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION, LEGACY_AGENT_TASK_SCHEMA_VERSION, PREVIOUS_AGENT_TASK_SCHEMA_VERSION } from './interaction.ts'
import {
  AgentTaskDeletionError,
  agentTaskDeletionHighWaterRecord,
  agentTaskDeletionTombstoneSchema,
  type AgentTaskDeletionTombstone,
  type AgentTaskStateAnchor,
  type AgentTaskStateAnchorRecord,
} from './taskStateStore.ts'

const taskIdPattern = /^agent_task_[a-f0-9]{24}$/
const anchorLockSchemaVersion = 1
const anchorRecordSchema = z.object({
  schemaVersion: z.union([z.literal(LEGACY_AGENT_TASK_SCHEMA_VERSION), z.literal(PREVIOUS_AGENT_TASK_SCHEMA_VERSION), z.literal(AGENT_LEARNING_RECEIPT_SCHEMA_VERSION), z.literal(AGENT_SKU_STATE_SCHEMA_VERSION), z.literal(AGENT_PUBLISH_READINESS_STATE_SCHEMA_VERSION), z.literal(AGENT_PRODUCTION_ATTEMPT_STATE_SCHEMA_VERSION), z.literal(AGENT_DELIVERY_PACKAGE_STATE_SCHEMA_VERSION), z.literal(AGENT_UNDERSTANDING_STATE_SCHEMA_VERSION), z.literal(AGENT_TASK_SCHEMA_VERSION)]),
  taskId: z.string().regex(taskIdPattern),
  revision: z.number().int().nonnegative(),
  stateHash: z.string().regex(/^[a-f0-9]{64}$/),
}).strict()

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

function sameAnchorRecord(left: AgentTaskStateAnchorRecord, right: AgentTaskStateAnchorRecord): boolean {
  return left.schemaVersion === right.schemaVersion
    && left.taskId === right.taskId
    && left.revision === right.revision
    && left.stateHash === right.stateHash
}

function sameTombstone(left: AgentTaskDeletionTombstone, right: AgentTaskDeletionTombstone): boolean {
  return left.version === right.version
    && left.taskId === right.taskId
    && left.deletedFromSchemaVersion === right.deletedFromSchemaVersion
    && left.deletedFromRevision === right.deletedFromRevision
    && left.deletedFromStateHash === right.deletedFromStateHash
    && left.deletionId === right.deletionId
    && left.deletedAt === right.deletedAt
}

export interface FileAgentTaskStateAnchorOptions {
  readonly directory: string
  readonly lockTimeoutMs?: number
  readonly lockStaleMs?: number
  readonly lockHeartbeatMs?: number
  readonly lockPollMs?: number
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) return undefined
  return String((error as { code?: unknown }).code)
}

function hasCode(error: unknown, code: string): boolean {
  return errorCode(error) === code
}

function attachCleanupError(primary: unknown, cleanup: unknown): void {
  if (primary === null || (typeof primary !== 'object' && typeof primary !== 'function')) return
  const target = primary as { cleanupError?: unknown }
  if (target.cleanupError === undefined) target.cleanupError = cleanup
  else if (Array.isArray(target.cleanupError)) target.cleanupError.push(cleanup)
  else target.cleanupError = [target.cleanupError, cleanup]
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

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !hasCode(error, 'ESRCH')
  }
}

function isUnsupportedDirectorySyncError(error: unknown): boolean {
  return ['EISDIR', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].some((code) => hasCode(error, code))
    || (process.platform === 'win32' && hasCode(error, 'EPERM'))
}

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function assertContainedPath(root: string, path: string, label: string): void {
  const absolute = resolve(path)
  const canonicalPath = join(realpathSync.native(dirname(absolute)), basename(absolute))
  const rel = relative(realpathSync.native(root), canonicalPath)
  if (rel === '..' || rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || isAbsolute(rel)) throw new Error(label + ' escapes its root')
}

function assertRealDirectoryChainSync(path: string, label: string): void {
  let current = resolve(path)
  while (true) {
    const info = lstatSync(current)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(label + ' must not pass through a symbolic link or non-directory')
    if (relative(current, realpathSync.native(current)) !== '') throw new Error(label + ' must not pass through a symbolic link or junction')
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

function prepareRootIdentity(root: string): PathIdentity {
  let existing = resolve(root)
  while (true) {
    try { lstatSync(existing); break }
    catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error
      const parent = dirname(existing)
      if (parent === existing) throw error
      existing = parent
    }
  }
  assertRealDirectoryChainSync(existing, 'Agent task state anchor root')
  mkdirSync(root, { recursive: true })
  assertRealDirectoryChainSync(root, 'Agent task state anchor root')
  const info = lstatSync(root)
  return { path: realpathSync.native(root), dev: info.dev, ino: info.ino }
}

function assertRootIdentity(root: string, identity: PathIdentity): void {
  assertRealDirectoryChainSync(root, 'Agent task state anchor root')
  const info = lstatSync(root)
  if (realpathSync.native(root) !== identity.path || info.dev !== identity.dev || info.ino !== identity.ino) throw new Error('Agent task state anchor root identity changed while its lease was held')
  assertContainedPath(identity.path, root, 'Agent task state anchor root')
}

function inspectRegularFile(path: string, rootIdentity: PathIdentity, label: string): PathIdentity {
  assertRootIdentity(rootIdentity.path, rootIdentity)
  let info
  try { info = lstatSync(path) }
  catch (error) { if (hasCode(error, 'ENOENT')) throw new Error(label + ' does not exist'); throw error }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) throw new Error(label + ' must be a regular single-link file')
  assertContainedPath(rootIdentity.path, path, label)
  return { path: realpathSync.native(path), dev: info.dev, ino: info.ino }
}

function assertSamePath(actual: PathIdentity, expected: PathIdentity, label: string): void {
  if (actual.path !== expected.path || actual.dev !== expected.dev || actual.ino !== expected.ino) throw new Error(label + ' changed while it was being written')
}

function removeTemporaryFile(path: string, identity: PathIdentity | undefined, rootIdentity: PathIdentity, primary: unknown): void {
  try {
    const current = inspectRegularFile(path, rootIdentity, 'Agent task state anchor temporary file')
    if (identity) assertSamePath(current, identity, 'Agent task state anchor temporary file')
    rmSync(current.path, { force: true })
  } catch (cleanupError) { attachCleanupError(primary, cleanupError) }
}

/**
 * Durable high-water anchor for agent task states.
 *
 * The JSON anchor remains the authoritative, backwards-compatible record. A
 * built-in SQLite lease serializes writers across processes and supplies a
 * fencing token that is rechecked inside the same transaction that commits the
 * JSON record. A process-wide queue serializes all instances for the same
 * directory so synchronous SQLite calls cannot starve another instance's I/O.
 * Cross-process busy waits use a finite SQLite timeout and asynchronous retry.
 *
 * Operational prerequisite: stop every legacy filesystem-lock writer before
 * upgrading. Legacy .anchor.lock directories are rejected and rechecked before
 * commit, but old and new lock protocols are not safe to run concurrently.
 */
export class FileAgentTaskStateAnchor implements AgentTaskStateAnchor {
  private static readonly operationTails = new Map<string, Promise<void>>()
  readonly directory: string
  private readonly lockTimeoutMs: number
  private readonly lockStaleMs: number
  private readonly lockHeartbeatMs: number
  private readonly lockPollMs: number
  private databaseHandle: DatabaseSync | undefined
  private databaseIdentity: PathIdentity | undefined
  private activeRootIdentity: PathIdentity | undefined
  private readonly preparedRecordIdentities = new Map<string, PathIdentity>()

  constructor(options: FileAgentTaskStateAnchorOptions) {
    if (!options.directory.trim()) throw new Error('Agent task state anchor directory is required')
    this.directory = resolve(options.directory.trim())
    this.lockTimeoutMs = options.lockTimeoutMs ?? 10_000
    this.lockStaleMs = options.lockStaleMs ?? 120_000
    this.lockPollMs = options.lockPollMs ?? 25
    this.lockHeartbeatMs = options.lockHeartbeatMs ?? Math.min(5_000, Math.max(1, Math.floor(this.lockStaleMs / 3)))
    if (this.lockTimeoutMs < 0 || this.lockStaleMs <= 1 || this.lockPollMs <= 0) {
      throw new Error('Agent task state anchor lock timings must be positive')
    }
    if (this.lockHeartbeatMs <= 0 || this.lockHeartbeatMs >= this.lockStaleMs) {
      throw new Error('Agent task state anchor lock heartbeat must be positive and shorter than the stale timeout')
    }
  }

  close(): void {
    this.databaseHandle?.close()
    this.databaseHandle = undefined
    this.databaseIdentity = undefined
  }

  protected onBeforeAtomicRecordWrite(_path: string): void {}

  protected onBeforeRecordRename(_temporary: string, _path: string): void {}

  private requireRootIdentity(): PathIdentity {
    if (!this.activeRootIdentity) throw new Error('Agent task state anchor root has no verified lease identity')
    return this.activeRootIdentity
  }

  async get(taskId: string): Promise<AgentTaskStateAnchorRecord | undefined> {
    this.assertTaskId(taskId)
    return this.readRecordSync(taskId)
  }

  async getTombstone(taskId: string): Promise<AgentTaskDeletionTombstone | undefined> {
    this.assertTaskId(taskId)
    return this.readTombstoneSync(taskId)
  }

  async retire(taskId: string, expectedRecord: AgentTaskStateAnchorRecord, tombstone: AgentTaskDeletionTombstone): Promise<AgentTaskDeletionTombstone> {
    this.assertTaskId(taskId)
    const expected = anchorRecordSchema.parse(expectedRecord)
    const parsedTombstone = agentTaskDeletionTombstoneSchema.parse(tombstone)
    if (expected.taskId !== taskId || parsedTombstone.taskId !== taskId) throw new Error('Agent task state anchor task ID does not match')
    if (parsedTombstone.deletedFromSchemaVersion !== expected.schemaVersion
      || parsedTombstone.deletedFromRevision !== expected.revision
      || parsedTombstone.deletedFromStateHash !== expected.stateHash) {
      throw new Error('Agent task deletion tombstone does not match the expected anchor record')
    }
    return this.withLock(taskId, async (_assertOwnership, lease) => {
      const existing = this.readTombstoneSync(taskId)
      let effective: AgentTaskDeletionTombstone
      if (existing) {
        if (existing.deletedFromSchemaVersion === expected.schemaVersion
          && existing.deletedFromRevision === expected.revision
          && existing.deletedFromStateHash === expected.stateHash) {
          effective = existing
        } else {
          throw new Error('Agent task state deletion tombstone conflicts with an existing deletion record')
        }
      } else {
        effective = parsedTombstone
      }
      await this.commitTombstone(taskId, expected, effective, lease, existing !== undefined)
      return Object.freeze({ ...effective })
    })
  }

  private readRecordSync(taskId: string): AgentTaskStateAnchorRecord | undefined {
    this.assertTaskId(taskId)
    let serialized: string
    const path = this.recordPath(taskId)
    let info
    try { info = lstatSync(path) }
    catch (error) { if (hasCode(error, 'ENOENT')) return undefined; throw error }
    if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) throw new Error('Agent task state anchor record must be a regular single-link file')
    let current = resolve(this.directory)
    while (true) {
      const directoryInfo = lstatSync(current)
      if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) throw new Error('Agent task state anchor root must not pass through a symbolic link or non-directory')
      if (relative(current, realpathSync.native(current)) !== '') throw new Error('Agent task state anchor root must not pass through a symbolic link or junction')
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    const canonicalRoot = realpathSync.native(this.directory)
    const canonicalPath = realpathSync.native(path)
    const rel = relative(canonicalRoot, canonicalPath)
    if (!rel || rel === '..' || rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || isAbsolute(rel)) throw new Error('Agent task state anchor record escapes its root')
    const descriptor = openSync(canonicalPath, 'r')
    let failure: unknown
    try {
      const opened = fstatSync(descriptor)
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink > 1) throw new Error('Agent task state anchor record changed while it was being opened')
      serialized = readFileSync(descriptor, 'utf8')
    } catch (error) {
      failure = error
      throw error
    } finally {
      try { closeSync(descriptor) }
      catch (error) {
        if (failure === undefined) throw error
        attachCleanupError(failure, error)
      }
    }
    let parsed: AgentTaskStateAnchorRecord
    try {
      parsed = anchorRecordSchema.parse(JSON.parse(serialized) as unknown)
    } catch (error) {
      throw new Error('Agent task state anchor record is corrupt: ' + taskId, { cause: error })
    }
    if (parsed.taskId !== taskId) throw new Error('Agent task state anchor task ID does not match')
    return Object.freeze({ ...parsed })
  }

  private readTombstoneSync(taskId: string): AgentTaskDeletionTombstone | undefined {
    this.assertTaskId(taskId)
    let serialized: string
    const path = this.tombstonePath(taskId)
    let info
    try { info = lstatSync(path) }
    catch (error) { if (hasCode(error, 'ENOENT')) return undefined; throw error }
    if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) throw new Error('Agent task state deletion tombstone must be a regular single-link file')
    let current = resolve(this.directory)
    while (true) {
      const directoryInfo = lstatSync(current)
      if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) throw new Error('Agent task state anchor root must not pass through a symbolic link or non-directory')
      if (relative(current, realpathSync.native(current)) !== '') throw new Error('Agent task state anchor root must not pass through a symbolic link or junction')
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
    const canonicalRoot = realpathSync.native(this.directory)
    const canonicalPath = realpathSync.native(path)
    const rel = relative(canonicalRoot, canonicalPath)
    if (!rel || rel === '..' || rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || isAbsolute(rel)) throw new Error('Agent task state deletion tombstone escapes its root')
    const descriptor = openSync(canonicalPath, 'r')
    let failure: unknown
    try {
      const opened = fstatSync(descriptor)
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink > 1) throw new Error('Agent task state deletion tombstone changed while it was being opened')
      serialized = readFileSync(descriptor, 'utf8')
    } catch (error) {
      failure = error
      throw error
    } finally {
      try { closeSync(descriptor) }
      catch (error) {
        if (failure === undefined) throw error
        attachCleanupError(failure, error)
      }
    }
    let parsed: AgentTaskDeletionTombstone
    try {
      parsed = agentTaskDeletionTombstoneSchema.parse(JSON.parse(serialized) as unknown)
    } catch (error) {
      throw new Error('Agent task state deletion tombstone is corrupt: ' + taskId, { cause: error })
    }
    if (parsed.taskId !== taskId) throw new Error('Agent task state deletion tombstone task ID does not match')
    return Object.freeze({ ...parsed })
  }

  async advance(taskId: string, record: AgentTaskStateAnchorRecord): Promise<void> {
    this.assertTaskId(taskId)
    const parsed = anchorRecordSchema.parse(record)
    if (parsed.taskId !== taskId) throw new Error('Agent task state anchor task ID does not match')
    await this.withLock(taskId, async (_assertOwnership, lease) => {
      this.assertNotTombstoned(taskId)
      await this.commitAdvance(taskId, parsed, lease)
    })
  }

  async advanceSchemaMigration(taskId: string, record: AgentTaskStateAnchorRecord, base: AgentTaskStateAnchorRecord): Promise<void> {
    this.assertTaskId(taskId)
    const parsed = anchorRecordSchema.parse(record)
    const parsedBase = anchorRecordSchema.parse(base)
    if (parsed.taskId !== taskId || parsedBase.taskId !== taskId) throw new Error('Agent task state anchor task ID does not match')
    await this.withLock(taskId, async (_assertOwnership, lease) => {
      this.assertNotTombstoned(taskId)
      await this.commitAdvance(taskId, parsed, lease, parsedBase)
    })
  }

  private assertNotTombstoned(taskId: string): void {
    const tombstone = this.readTombstoneSync(taskId)
    if (tombstone) {
      throw new AgentTaskDeletionError('task-deleted', 'Agent task has been permanently deleted: ' + taskId, { tombstone })
    }
  }

  private assertTaskId(taskId: string): void {
    if (!taskIdPattern.test(taskId)) throw new Error('Invalid agent task ID: ' + taskId)
  }

  private recordPath(taskId: string): string {
    return join(this.directory, taskId + '.anchor.json')
  }

  private tombstonePath(taskId: string): string {
    return join(this.directory, taskId + '.tombstone.json')
  }

  private databasePath(): string {
    return join(this.directory, 'anchor-locks.sqlite')
  }

  private legacyLockPath(taskId: string): string {
    return join(this.directory, taskId + '.anchor.lock')
  }

  private assertDatabaseFiles(rootIdentity: PathIdentity): void {
    assertRootIdentity(rootIdentity.path, rootIdentity)
    let identity: PathIdentity | undefined
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const path = this.databasePath() + suffix
      let info
      try { info = lstatSync(path) }
      catch (error) { if (hasCode(error, 'ENOENT')) continue; throw error }
      if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) throw new Error('Agent task state anchor lock database must be a regular single-link file')
      assertContainedPath(rootIdentity.path, path, 'Agent task state anchor lock database')
      if (!suffix) identity = { path: realpathSync.native(path), dev: info.dev, ino: info.ino }
    }
    if (this.databaseIdentity) {
      if (!identity) throw new Error('Agent task state anchor lock database disappeared while its cached handle was open')
      assertSamePath(identity, this.databaseIdentity, 'Agent task state anchor lock database')
    } else if (identity) {
      this.databaseIdentity = identity
    }
  }

  private database(): DatabaseSync {
    const rootIdentity = this.requireRootIdentity()
    this.assertDatabaseFiles(rootIdentity)
    if (this.databaseHandle) return this.databaseHandle
    const startedAt = Date.now()
    while (true) {
      let database: DatabaseSync | undefined
      try {
        this.assertDatabaseFiles(rootIdentity)
        database = new DatabaseSync(this.databasePath(), { timeout: Math.max(1, this.lockPollMs) })
        this.assertDatabaseFiles(rootIdentity)
        this.initializeDatabase(database)
        this.assertDatabaseFiles(rootIdentity)
        this.databaseHandle = database
        return database
      } catch (error) {
        try {
          database?.close()
        } catch (cleanupError) {
          attachCleanupError(error, cleanupError)
        }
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
        if (version > anchorLockSchemaVersion) throw new Error('Unsupported agent task state anchor lock schema version: ' + version)
        const table = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'anchor_locks'").get() as { name?: string } | undefined
        if (!table) {
          database.exec(`CREATE TABLE anchor_locks (
            task_id TEXT PRIMARY KEY,
            token TEXT NOT NULL,
            pid INTEGER NOT NULL,
            heartbeat_at INTEGER NOT NULL,
            fence INTEGER NOT NULL,
            active INTEGER NOT NULL DEFAULT 1
          )`)
        } else {
          const columns = database.prepare('PRAGMA table_info(anchor_locks)').all() as { name?: string }[]
          const names = columns.map((column) => column.name)
          if (!names.includes('active')) {
            const legacy = ['task_id', 'token', 'pid', 'heartbeat_at', 'fence']
            if (names.length !== legacy.length || legacy.some((name) => !names.includes(name))) {
              throw new Error('Agent task state anchor lock schema is incompatible')
            }
            database.exec('ALTER TABLE anchor_locks ADD COLUMN active INTEGER NOT NULL DEFAULT 1')
          }
          this.assertLockSchema(database)
        }
        database.exec('PRAGMA user_version = ' + anchorLockSchemaVersion)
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
    const columns = database.prepare('PRAGMA table_info(anchor_locks)').all() as { name?: string; type?: string; notnull?: number; pk?: number }[]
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
      throw new Error('Agent task state anchor lock schema is incompatible')
    }
  }

  private transaction<T>(operation: () => T): T {
    const database = this.database()
    database.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      database.exec('COMMIT')
      return result
    } catch (error) {
      try { database.exec('ROLLBACK') } catch (cleanupError) { attachCleanupError(error, cleanupError) }
      throw error
    }
  }

  private readLease(taskId: string): LockRow | undefined {
    return this.database().prepare('SELECT token, pid, heartbeat_at, fence, active FROM anchor_locks WHERE task_id = ?').get(taskId) as unknown as LockRow | undefined
  }

  private writeLease(taskId: string, lease: LockLease, pid: number, heartbeatAt: number, fence: number): void {
    this.database().prepare(`INSERT INTO anchor_locks (task_id, token, pid, heartbeat_at, fence, active)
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

  private assertNoLegacyLock(taskId: string): void {
    try {
      statSync(this.legacyLockPath(taskId))
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return
      throw error
    }
    throw new Error('Legacy filesystem agent task state anchor lock is not supported by the transactional lock backend: ' + taskId)
  }

  private async acquireLease(taskId: string): Promise<LockLease> {
    const startedAt = Date.now()
    while (true) {
      this.assertNoLegacyLock(taskId)
      try {
        const lease = this.transaction(() => {
          const current = this.readLease(taskId)
          const now = Date.now()
          if (current?.active && !this.isStaleLease(current)) {
            if (this.isHeartbeatStale(current, now)) {
              throw new Error('Agent task state anchor lock is held by live process ' + current.pid + ' with an expired heartbeat; refusing to reclaim stale lease: ' + taskId)
            }
            return undefined
          }
          const token = randomUUID()
          const fence = (current?.fence ?? 0) + 1
          this.writeLease(taskId, { token, fence, commitInProgress: false }, process.pid, now, fence)
          return { token, fence, commitInProgress: false } satisfies LockLease
        })
        if (lease) return lease
      } catch (error) {
        if (!isSqliteBusy(error)) throw error
      }
      if (Date.now() - startedAt >= this.lockTimeoutMs) {
        throw new Error('Timed out waiting for agent task state anchor lock: ' + taskId)
      }
      await delay(this.lockPollMs)
    }
  }

  private assertLease(taskId: string, lease: LockLease): void {
    this.transaction(() => {
      const current = this.readLease(taskId)
      if (!current || current.active !== 1 || current.token !== lease.token || current.fence !== lease.fence) {
        throw new Error('Agent task state anchor lock ownership was lost')
      }
      this.database().prepare('UPDATE anchor_locks SET heartbeat_at = ? WHERE task_id = ? AND token = ? AND fence = ? AND active = 1')
        .run(Date.now(), taskId, lease.token, lease.fence)
    })
  }

  private releaseLease(taskId: string, lease: LockLease): void {
    this.database().prepare('UPDATE anchor_locks SET active = 0 WHERE task_id = ? AND token = ? AND fence = ? AND active = 1')
      .run(taskId, lease.token, lease.fence)
  }

  private withLock<T>(taskId: string, operation: (assertOwnership: () => Promise<void>, lease: LockLease) => Promise<T>): Promise<T> {
    const key = resolve(this.directory)
    const previous = FileAgentTaskStateAnchor.operationTails.get(key) ?? Promise.resolve()
    const run = previous.then(() => this.withLockSerialized(taskId, operation))
    const tail = run.then(() => undefined, () => undefined)
    FileAgentTaskStateAnchor.operationTails.set(key, tail)
    void tail.then(() => {
      if (FileAgentTaskStateAnchor.operationTails.get(key) === tail) FileAgentTaskStateAnchor.operationTails.delete(key)
    })
    return run
  }

  private async withLockSerialized<T>(taskId: string, operation: (assertOwnership: () => Promise<void>, lease: LockLease) => Promise<T>): Promise<T> {
    this.activeRootIdentity = prepareRootIdentity(this.directory)
    let lease: LockLease
    try { lease = await this.acquireLease(taskId) }
    catch (error) {
      this.activeRootIdentity = undefined
      throw error
    }
    let heartbeatStopped = false
    let heartbeatInFlight = Promise.resolve()
    let heartbeatFailure: unknown
    const heartbeat = setInterval(() => {
      if (heartbeatStopped || lease.commitInProgress) return
      heartbeatInFlight = heartbeatInFlight.then(async () => {
        if (heartbeatStopped || lease.commitInProgress) return
        try {
          this.assertLease(taskId, lease)
        } catch (error) {
          if (!isSqliteBusy(error)) heartbeatFailure = error
        }
      })
    }, this.lockHeartbeatMs)
    heartbeat.unref?.()
    try {
      const result = await operation(async () => {
        if (heartbeatFailure) throw heartbeatFailure
        await this.assertLeaseWithRetry(taskId, lease)
      }, lease)
      if (heartbeatFailure) throw heartbeatFailure
      return result
    } finally {
      heartbeatStopped = true
      clearInterval(heartbeat)
      await heartbeatInFlight
      try { await this.releaseLeaseWithRetry(taskId, lease) }
      finally { this.activeRootIdentity = undefined }
    }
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

  private beginImmediate(database: DatabaseSync, onAcquired: () => void): void {
    const startedAt = Date.now()
    while (true) {
      try {
        database.exec('BEGIN IMMEDIATE')
        onAcquired()
        return
      } catch (error) {
        if (!isSqliteBusy(error) || Date.now() - startedAt >= this.lockTimeoutMs) throw error
        sleepSync(this.lockPollMs)
      }
    }
  }

  private commit(database: DatabaseSync): void {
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

  private async commitAdvance(taskId: string, parsed: AgentTaskStateAnchorRecord, lease: LockLease, migrationBase?: AgentTaskStateAnchorRecord): Promise<void> {
    const rootIdentity = this.requireRootIdentity()
    const recordPath = this.recordPath(taskId)
    const temporary = this.prepareAtomicRecord(recordPath, JSON.stringify(parsed, null, 2) + '\n', rootIdentity)
    let database: DatabaseSync | undefined
    let transactionStarted = false
    let failure: unknown
    try {
      database = this.database()
      this.beginImmediate(database, () => { lease.commitInProgress = true })
      transactionStarted = true
      const currentLease = this.readLease(taskId)
      if (!currentLease || currentLease.active !== 1 || currentLease.token !== lease.token || currentLease.fence !== lease.fence) {
        throw new Error('Agent task state anchor lock ownership was lost')
      }
      this.assertNoLegacyLock(taskId)
      this.assertNotTombstoned(taskId)
      database.prepare('UPDATE anchor_locks SET heartbeat_at = ? WHERE task_id = ? AND token = ? AND fence = ? AND active = 1')
        .run(Date.now(), taskId, lease.token, lease.fence)
      const current = this.readRecordSync(taskId)
      if (!current) {
        if (parsed.revision !== 0) throw new Error('Agent task state anchor cannot bootstrap a non-initial revision')
      } else if (parsed.revision < current.revision) {
        throw new Error('Agent task state anchor must advance monotonically')
      } else if (parsed.revision > current.revision + 1) {
        throw new Error('Agent task state anchor revision must advance by exactly one')
      } else if (parsed.revision === current.revision) {
        if (parsed.stateHash !== current.stateHash || parsed.schemaVersion !== current.schemaVersion) {
          const controlledMigration = migrationBase
            && migrationBase.revision === current.revision
            && migrationBase.stateHash === current.stateHash
            && migrationBase.schemaVersion === current.schemaVersion
            && parsed.schemaVersion === AGENT_TASK_SCHEMA_VERSION
            && parsed.schemaVersion > current.schemaVersion
          if (!controlledMigration) {
            throw new Error('Agent task state anchor cannot replace a revision with different content')
          }
        } else {
          this.discardTemporary(temporary, inspectRegularFile(temporary, rootIdentity, 'Agent task state anchor temporary file'), rootIdentity)
          this.commit(database)
          return
        }
      }
      const temporaryIdentity = this.preparedRecordIdentities.get(temporary)
      this.onBeforeRecordRename(temporary, recordPath)
      this.renameAtomicSync(temporary, recordPath, rootIdentity, temporaryIdentity)
      this.syncDirectorySync(recordPath)
      this.commit(database)
    } catch (error) {
      failure = error
      if (transactionStarted && database) {
        try { database.exec('ROLLBACK') } catch (cleanupError) { attachCleanupError(failure, cleanupError) }
      }
      throw error
    } finally {
      this.preparedRecordIdentities.delete(temporary)
      try { this.discardTemporary(temporary, undefined, rootIdentity) }
      catch (cleanupError) {
        if (failure === undefined) throw cleanupError
        attachCleanupError(failure, cleanupError)
      } finally {
        lease.commitInProgress = false
      }
    }
  }

  private async commitTombstone(taskId: string, expected: AgentTaskStateAnchorRecord, tombstone: AgentTaskDeletionTombstone, lease: LockLease, tombstoneAlreadyPersisted: boolean): Promise<void> {
    const rootIdentity = this.requireRootIdentity()
    const tombstonePath = this.tombstonePath(taskId)
    const recordPath = this.recordPath(taskId)
    const desiredRecord = agentTaskDeletionHighWaterRecord(tombstone)
    const currentBefore = this.readRecordSync(taskId)
    if (!currentBefore) {
      if (!tombstoneAlreadyPersisted) throw new Error('Agent task state anchor record is missing before deletion')
      const persistedBefore = this.readTombstoneSync(taskId)
      if (!persistedBefore || !sameTombstone(persistedBefore, tombstone)) {
        throw new Error('Agent task state deletion tombstone is missing before anchor repair')
      }
    } else if (!sameAnchorRecord(currentBefore, expected) && !sameAnchorRecord(currentBefore, desiredRecord)) {
      throw new Error('Agent task state anchor record changed before deletion')
    }
    const needsRecordBump = !currentBefore || !sameAnchorRecord(currentBefore, desiredRecord)
    const needsTombstoneWrite = !tombstoneAlreadyPersisted
    let tombstoneTemporary: string | undefined
    let recordTemporary: string | undefined
    let database: DatabaseSync | undefined
    let transactionStarted = false
    let failure: unknown
    try {
      if (needsTombstoneWrite) tombstoneTemporary = this.prepareAtomicRecord(tombstonePath, JSON.stringify(tombstone, null, 2) + '\n', rootIdentity)
      if (needsRecordBump) recordTemporary = this.prepareAtomicRecord(recordPath, JSON.stringify(desiredRecord, null, 2) + '\n', rootIdentity)
      database = this.database()
      this.beginImmediate(database, () => { lease.commitInProgress = true })
      transactionStarted = true
      const currentLease = this.readLease(taskId)
      if (!currentLease || currentLease.active !== 1 || currentLease.token !== lease.token || currentLease.fence !== lease.fence) {
        throw new Error('Agent task state anchor lock ownership was lost')
      }
      this.assertNoLegacyLock(taskId)
      database.prepare('UPDATE anchor_locks SET heartbeat_at = ? WHERE task_id = ? AND token = ? AND fence = ? AND active = 1')
        .run(Date.now(), taskId, lease.token, lease.fence)
      const existing = this.readTombstoneSync(taskId)
      if (tombstoneAlreadyPersisted) {
        if (!existing || !sameTombstone(existing, tombstone)) {
          throw new Error('Agent task state deletion tombstone changed during deletion')
        }
      } else if (existing) {
        if (!sameTombstone(existing, tombstone)) {
          throw new Error('Agent task state deletion tombstone conflicts with an existing deletion record')
        }
        tombstoneTemporary = this.discardTemporaryOrKeep(tombstoneTemporary, rootIdentity)
      }
      const current = this.readRecordSync(taskId)
      if (current) {
        if (!sameAnchorRecord(current, expected) && !sameAnchorRecord(current, desiredRecord)) {
          throw new Error('Agent task state anchor record changed before deletion')
        }
      } else if (!existing || !sameTombstone(existing, tombstone)) {
        throw new Error('Agent task state anchor record is missing before deletion')
      }
      if (tombstoneTemporary !== undefined) {
        const identity = this.preparedRecordIdentities.get(tombstoneTemporary)
        this.onBeforeRecordRename(tombstoneTemporary, tombstonePath)
        this.renameAtomicSync(tombstoneTemporary, tombstonePath, rootIdentity, identity)
        this.syncDirectorySync(tombstonePath)
      }
      if (recordTemporary !== undefined) {
        if (!current || !sameAnchorRecord(current, desiredRecord)) {
          const identity = this.preparedRecordIdentities.get(recordTemporary)
          this.onBeforeRecordRename(recordTemporary, recordPath)
          this.renameAtomicSync(recordTemporary, recordPath, rootIdentity, identity)
          this.syncDirectorySync(recordPath)
        }
      }
      this.commit(database)
      if (tombstoneTemporary !== undefined) this.preparedRecordIdentities.delete(tombstoneTemporary)
      if (recordTemporary !== undefined) this.preparedRecordIdentities.delete(recordTemporary)
    } catch (error) {
      failure = error
      if (transactionStarted && database) {
        try { database.exec('ROLLBACK') } catch (cleanupError) { attachCleanupError(failure, cleanupError) }
      }
      throw error
    } finally {
      let cleanupFailure: unknown
      for (const temporary of [tombstoneTemporary, recordTemporary]) {
        if (temporary === undefined) continue
        this.preparedRecordIdentities.delete(temporary)
        try { this.discardTemporary(temporary, undefined, rootIdentity) }
        catch (cleanupError) {
          if (failure === undefined) cleanupFailure ??= cleanupError
          else attachCleanupError(failure, cleanupError)
        }
      }
      lease.commitInProgress = false
      if (cleanupFailure !== undefined) throw cleanupFailure
    }
  }

  private discardTemporaryOrKeep(temporary: string | undefined, rootIdentity: PathIdentity): string | undefined {
    if (temporary !== undefined) this.discardTemporary(temporary, undefined, rootIdentity)
    return undefined
  }

  private prepareAtomicRecord(path: string, content: string, rootIdentity: PathIdentity): string {
    this.onBeforeAtomicRecordWrite(path)
    assertRootIdentity(rootIdentity.path, rootIdentity)
    assertContainedPath(rootIdentity.path, path, 'Agent task state anchor record')
    const temporary = path + '.' + randomUUID() + '.tmp'
    let handle: number | undefined
    let identity: PathIdentity | undefined
    try {
      handle = openSync(temporary, 'wx', 0o600)
      const opened = fstatSync(handle)
      if (!opened.isFile() || opened.nlink > 1) throw new Error('Agent task state anchor temporary file must be a regular single-link file')
      identity = { path: realpathSync.native(temporary), dev: opened.dev, ino: opened.ino }
      assertContainedPath(rootIdentity.path, identity.path, 'Agent task state anchor temporary file')
      assertRootIdentity(rootIdentity.path, rootIdentity)
      writeFileSync(handle, content, 'utf8')
      fsyncSync(handle)
      closeSync(handle)
      handle = undefined
      assertSamePath(inspectRegularFile(temporary, rootIdentity, 'Agent task state anchor temporary file'), identity, 'Agent task state anchor temporary file')
      this.preparedRecordIdentities.set(temporary, identity)
      return temporary
    } catch (error) {
      if (handle !== undefined) {
        try { closeSync(handle) } catch (cleanupError) { attachCleanupError(error, cleanupError) }
      }
      removeTemporaryFile(temporary, identity, rootIdentity, error)
      throw error
    }
  }

  private discardTemporary(temporary: string, identity: PathIdentity | undefined, rootIdentity: PathIdentity): void {
    const info = lstatSync(temporary, { throwIfNoEntry: false })
    if (!info) return
    if (info.isDirectory()) throw new Error('EISDIR: Agent task state anchor temporary file must be a regular single-link file')
    const current = inspectRegularFile(temporary, rootIdentity, 'Agent task state anchor temporary file')
    if (identity) assertSamePath(current, identity, 'Agent task state anchor temporary file')
    assertRootIdentity(rootIdentity.path, rootIdentity)
    assertSamePath(inspectRegularFile(temporary, rootIdentity, 'Agent task state anchor temporary file'), current, 'Agent task state anchor temporary file')
    rmSync(current.path, { force: true })
  }

  private renameAtomicSync(temporary: string, path: string, rootIdentity: PathIdentity, temporaryIdentity?: PathIdentity): void {
    const expectedIdentity = temporaryIdentity ?? inspectRegularFile(temporary, rootIdentity, 'Agent task state anchor temporary file')
    for (let attempt = 0; ; attempt += 1) {
      assertRootIdentity(rootIdentity.path, rootIdentity)
      assertSamePath(inspectRegularFile(temporary, rootIdentity, 'Agent task state anchor temporary file'), expectedIdentity, 'Agent task state anchor temporary file')
      assertContainedPath(rootIdentity.path, path, 'Agent task state anchor record')
      if (lstatSync(path, { throwIfNoEntry: false })) inspectRegularFile(path, rootIdentity, 'Agent task state anchor record')
      try {
        renameSync(expectedIdentity.path, path)
        return
      } catch (error) {
        const code = errorCode(error)
        if (attempt >= 4 || !code || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error
        sleepSync(10 * 2 ** attempt)
      }
    }
  }

  private syncDirectorySync(path: string): void {
    const rootIdentity = this.requireRootIdentity()
    assertRootIdentity(rootIdentity.path, rootIdentity)
    let handle: number | undefined
    try {
      handle = openSync(dirname(path), 'r')
      const opened = fstatSync(handle)
      if (!opened.isDirectory() || opened.dev !== rootIdentity.dev || opened.ino !== rootIdentity.ino) throw new Error('Agent task state anchor directory identity changed while it was being synced')
    } catch (error) {
      if (isUnsupportedDirectorySyncError(error)) return
      throw error
    }
    let failure: unknown
    try {
      fsyncSync(handle)
    } catch (error) {
      if (isUnsupportedDirectorySyncError(error)) return
      failure = error
      throw error
    } finally {
      try { closeSync(handle) }
      catch (cleanupError) {
        if (failure === undefined) throw cleanupError
        attachCleanupError(failure, cleanupError)
      }
    }
  }
}
