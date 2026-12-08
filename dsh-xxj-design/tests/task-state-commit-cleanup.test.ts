import assert from 'node:assert/strict'
import test from 'node:test'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { FileAgentTaskStateAnchor } from '../src/agent/fileAgentTaskStateAnchor.ts'
import { FileAgentTaskStateStore } from '../src/agent/taskStateStore.ts'

type Lease = { token: string; fence: number; commitInProgress: boolean }
type StoreProbe = {
  openCommitDatabase(): Promise<DatabaseSync>
  beginCommit(database: DatabaseSync): Promise<void>
  stageRecord(taskId: string, lease: Lease, writeFiles: () => void): Promise<void>
  cleanupIntent(taskId: string, lease: Lease): Promise<void>
  quarantineCorruptIntent(taskId: string, lease: Lease): Promise<void>
  activeCommitDatabase?: DatabaseSync
}

function establishRootIdentity(target: { directory: string }): void {
  mkdirSync(target.directory, { recursive: true })
  const info = lstatSync(target.directory)
  const mutable = target as unknown as { activeRootIdentity?: unknown }
  mutable.activeRootIdentity = { path: realpathSync.native(target.directory), dev: info.dev, ino: info.ino }
}

function clearRootIdentity(target: { directory: string }): void {
  const mutable = target as unknown as { activeRootIdentity?: unknown }
  mutable.activeRootIdentity = undefined
}

test('task store preserves database initialization failure when close also fails', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-task-store-init-close-'))
  const primary = new Error('initialize database primary')
  const cleanup = new Error('close database cleanup')
  const originalClose = DatabaseSync.prototype.close
  let closeCalls = 0
  const anchor = new FileAgentTaskStateAnchor({ directory: join(directory, 'anchor') })
  const store = new FileAgentTaskStateStore({ directory, storageKey: 'task-store-init-close-storage-key-20261204', anchor })
  const probe = store as unknown as StoreProbe & { ensureDatabase(): void }
  probe.ensureDatabase = () => { throw primary }
  DatabaseSync.prototype.close = function () {
    originalClose.call(this)
    closeCalls += 1
    throw cleanup
  }
  establishRootIdentity(store)
  try {
    await assert.rejects(() => probe.openCommitDatabase(), (error: unknown) => {
      assert.equal(error, primary)
      assert.equal((primary as Error & { cleanupError?: unknown }).cleanupError, cleanup)
      return true
    })
    assert.equal(closeCalls, 1)
  } finally {
    DatabaseSync.prototype.close = originalClose
    clearRootIdentity(store)
    anchor.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('file anchor preserves database initialization failure when close also fails', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-anchor-init-close-'))
  const primary = new Error('initialize anchor primary')
  const cleanup = new Error('close anchor cleanup')
  const originalClose = DatabaseSync.prototype.close
  let closeCalls = 0
  const anchor = new FileAgentTaskStateAnchor({ directory })
  const probe = anchor as unknown as { database(): DatabaseSync; initializeDatabase(database: DatabaseSync): void }
  probe.initializeDatabase = () => { throw primary }
  DatabaseSync.prototype.close = function () {
    originalClose.call(this)
    closeCalls += 1
    throw cleanup
  }
  establishRootIdentity(anchor)
  try {
    assert.throws(() => probe.database(), (error: unknown) => {
      assert.equal(error, primary)
      assert.equal((primary as Error & { cleanupError?: unknown }).cleanupError, cleanup)
      return true
    })
    assert.equal(closeCalls, 1)
  } finally {
    DatabaseSync.prototype.close = originalClose
    clearRootIdentity(anchor)
    rmSync(directory, { recursive: true, force: true })
  }
})

for (const method of ['stageRecord', 'cleanupIntent', 'quarantineCorruptIntent'] as const) {
  test('task store ' + method + ' closes a database when BEGIN fails and preserves both failures', async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-task-commit-cleanup-'))
    const anchor = new FileAgentTaskStateAnchor({ directory: join(directory, 'anchor') })
    t.after(() => { anchor.close(); rmSync(directory, { recursive: true, force: true }) })
    const store = new FileAgentTaskStateStore({ directory: join(directory, 'state'), storageKey: 'task-commit-cleanup-storage-key-at-least-32-chars', anchor })
    const probe = store as unknown as StoreProbe
    const primary = new Error('injected BEGIN failure for ' + method)
    const cleanup = new Error('injected close failure for ' + method)
    let closed = 0
    const database = {
      exec() { throw new Error('no transaction should be rolled back') },
      close() { closed += 1; throw cleanup },
    } as unknown as DatabaseSync
    probe.openCommitDatabase = async () => database
    probe.beginCommit = async () => { throw primary }
    const lease: Lease = { token: 'lease', fence: 1, commitInProgress: true }
    const operation = method === 'stageRecord'
      ? probe.stageRecord('agent_task_' + 'b'.repeat(24), lease, () => { throw new Error('must not write') })
      : method === 'cleanupIntent'
        ? probe.cleanupIntent('agent_task_' + 'b'.repeat(24), lease)
        : probe.quarantineCorruptIntent('agent_task_' + 'b'.repeat(24), lease)
    await assert.rejects(operation, (error) => {
      assert.equal(error, primary)
      assert.equal((error as Error & { cleanupError?: unknown }).cleanupError, cleanup)
      return true
    })
    assert.equal(closed, 1)
    assert.equal(lease.commitInProgress, method !== 'stageRecord')
    assert.equal(probe.activeCommitDatabase, undefined)
  })
}
