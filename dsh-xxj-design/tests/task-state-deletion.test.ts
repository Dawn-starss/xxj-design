import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  AGENT_TASK_SCHEMA_VERSION,
  createAgentTaskState,
  restoreAgentTaskState,
  transitionAgentTask,
} from '../src/agent/interaction.ts'
import { signCanonicalPayload } from '../src/agent/stateSigning.ts'
import { FileAgentTaskStateAnchor } from '../src/agent/fileAgentTaskStateAnchor.ts'
import {
  AgentTaskDeletionBlockedError,
  AgentTaskDeletionError,
  FileAgentTaskStateStore,
  MemoryAgentTaskStateAnchor,
  agentTaskDeletionHighWaterRecord,
  agentTaskDeletionTombstoneSchema,
  type AgentTaskDeletionIntent,
  type AgentTaskDeletionTombstone,
  type AgentTaskStateAnchorRecord,
} from '../src/agent/taskStateStore.ts'
import { sha256 } from '../src/core/hash.ts'

const storageKey = 'task-state-deletion-test-key-at-least-32-chars'
const sourceBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAsTAAALEwEAmpwYAAAARElEQVR4nGP4SmPAMGoBITAaRIM4iBQUVUhCX0ctUBwNInQwmopgYDSjKYwWFYpDtzSlFmCgmkk4wKgFBMFoEH0lFEQAW3ECiKvpOVwAAAAASUVORK5CYII=', 'base64')
const now = '2026-12-15T00:00:00.000Z'
const later = '2026-12-15T00:01:00.000Z'

interface Fixture {
  readonly root: string
  readonly stateDirectory: string
  readonly anchorDirectory: string
  readonly sourcePath: string
  readonly anchor: FileAgentTaskStateAnchor
  readonly store: FileAgentTaskStateStore
  close(): void
}

function makeFixture(t: test.TestContext, options: { storageKey?: string; anchorFactory?: (directory: string) => FileAgentTaskStateAnchor } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'dsh-task-delete-'))
  const stateDirectory = join(root, 'state')
  const anchorDirectory = join(root, 'anchor')
  const sourcePath = join(root, 'source.png')
  writeFileSync(sourcePath, sourceBytes)
  const anchor = options.anchorFactory
    ? options.anchorFactory(anchorDirectory)
    : new FileAgentTaskStateAnchor({ directory: anchorDirectory, lockTimeoutMs: 2_000 })
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey: options.storageKey ?? storageKey, anchor })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    anchor.close()
  }
  t.after(async () => {
    close()
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try { rmSync(root, { recursive: true, force: true }); return }
      catch (error) {
        if (attempt === 9) throw error
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
  })
  return { root, stateDirectory, anchorDirectory, sourcePath, anchor, store, close }
}

async function createState(fixture: Fixture, id = 'source-1', time = now, taskId?: string) {
  return createAgentTaskState({
    ...(taskId === undefined ? {} : { taskId }),
    sourceImages: [{ id, path: fixture.sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }],
    now: time,
    storageKey,
  })
}

function deletionIntent(taskId: string, expectedRevision = 0): AgentTaskDeletionIntent {
  return { kind: 'delete-agent-task', taskId, expectedRevision, userConfirmed: true }
}

function statePath(fixture: Fixture, taskId: string): string { return join(fixture.stateDirectory, taskId + '.json') }
function headPath(fixture: Fixture, taskId: string): string { return join(fixture.stateDirectory, taskId + '.head.json') }
function intentPath(fixture: Fixture, taskId: string): string { return join(fixture.stateDirectory, taskId + '.intent.json') }
function tombstonePath(fixture: Fixture, taskId: string): string { return join(fixture.anchorDirectory, taskId + '.tombstone.json') }

function signedNextIntent(current: Awaited<ReturnType<typeof createState>>, base: AgentTaskStateAnchorRecord) {
  const next = transitionAgentTask(current, { type: 'failed', code: 'test-failure', message: 'test failure' }, later, { storageKey })
  const serialized = JSON.stringify(next, null, 2) + '\n'
  const payload = {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: current.taskId,
    revision: next.revision,
    stateHash: sha256(serialized),
    baseRevision: base.revision,
    baseStateHash: base.stateHash,
    serializedState: serialized,
  }
  return { next, serialized, intent: { ...payload, signature: signCanonicalPayload(payload, storageKey) } }
}

async function assertDeletionCode(operation: Promise<unknown>, code: string) {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof AgentTaskDeletionError, 'expected AgentTaskDeletionError, got ' + String(error))
    assert.equal(error.code, code)
    return true
  })
}

test('deleteTask requires explicit user intent and rejects invalid confirmation without side effects', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  await assertDeletionCode(fixture.store.deleteTask({ ...deletionIntent(state.taskId), userConfirmed: false } as unknown as AgentTaskDeletionIntent), 'invalid-intent')
  await assertDeletionCode(fixture.store.deleteTask({ ...deletionIntent(state.taskId), kind: 'delete' } as unknown as AgentTaskDeletionIntent), 'invalid-intent')
  await assertDeletionCode(fixture.store.deleteTask({ ...deletionIntent(state.taskId), expectedRevision: -1 } as unknown as AgentTaskDeletionIntent), 'invalid-intent')
  assert.equal(existsSync(statePath(fixture, state.taskId)), true)
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), false)
  assert.equal((await fixture.store.load(state.taskId)).revision, 0)
})

test('deleteTask removes controlled state and leaves other tasks and external sources untouched', async (t) => {
  const fixture = makeFixture(t)
  const first = await createState(fixture, 'source-1')
  const second = await createState(fixture, 'source-2')
  await fixture.store.save(first)
  await fixture.store.save(second)
  const result = await fixture.store.deleteTask(deletionIntent(first.taskId, 0), { now: () => later })
  assert.equal(result.status, 'deleted')
  assert.equal(result.taskId, first.taskId)
  assert.equal(result.deletedRevision, 0)
  assert.equal(result.tombstone.deletedFromSchemaVersion, AGENT_TASK_SCHEMA_VERSION)
  assert.equal(result.tombstone.deletedFromRevision, 0)
  assert.equal(result.tombstone.deletedAt, later)
  assert.equal(agentTaskDeletionTombstoneSchema.parse(result.tombstone).taskId, first.taskId)
  assert.deepEqual([...result.removed].sort(), ['head', 'state'])
  assert.deepEqual(result.preserved, [])
  assert.equal(existsSync(statePath(fixture, first.taskId)), false)
  assert.equal(existsSync(headPath(fixture, first.taskId)), false)
  assert.equal(existsSync(intentPath(fixture, first.taskId)), false)
  assert.equal(existsSync(tombstonePath(fixture, first.taskId)), true)
  assert.equal(existsSync(join(fixture.anchorDirectory, first.taskId + '.anchor.json')), true)
  assert.equal(existsSync(fixture.sourcePath), true, 'external source image must be preserved')
  assert.equal(readFileSync(fixture.sourcePath).length, sourceBytes.length)
  assert.equal((await fixture.store.load(second.taskId)).taskId, second.taskId)
  assert.equal(await fixture.anchor.getTombstone(second.taskId), undefined)
  assert.equal(existsSync(statePath(fixture, second.taskId)), true)
})

test('deleteTask rejects a stale expectedRevision without deleting or writing a tombstone', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  await assertDeletionCode(fixture.store.deleteTask(deletionIntent(state.taskId, 1)), 'revision-conflict')
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), false)
  assert.equal(existsSync(statePath(fixture, state.taskId)), true)
  assert.equal(existsSync(headPath(fixture, state.taskId)), true)
  assert.equal((await fixture.store.load(state.taskId)).revision, 0)
})

test('deleteTask runs assertDeletable under the task lease and blocks when a pending publication is present', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  const seen: Array<{ taskId: string; revision: number; tombstoneExists: boolean; leaseActive: number; leaseToken: string }> = []
  await assert.rejects(fixture.store.deleteTask(deletionIntent(state.taskId, 0), {
    assertDeletable: async ({ taskId, expectedRevision, state: current, assertOwnership }) => {
      const database = new DatabaseSync(join(fixture.stateDirectory, 'task-state-locks.sqlite'))
      let leaseActive: number
      let leaseToken: string
      try {
        const row = database.prepare('SELECT token, active FROM task_state_locks WHERE task_id = ?').get(taskId) as { token: string; active: number }
        leaseActive = row.active
        leaseToken = row.token
      } finally {
        database.close()
      }
      seen.push({ taskId, revision: expectedRevision, tombstoneExists: existsSync(tombstonePath(fixture, taskId)), leaseActive, leaseToken })
      assert.equal(current.taskId, state.taskId)
      await assertOwnership()
      throw new Error('pending publication receipt exists for task')
    },
  }), /pending publication receipt/)
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0], {
    taskId: state.taskId,
    revision: 0,
    tombstoneExists: false,
    leaseActive: 1,
    leaseToken: seen[0]!.leaseToken,
  })
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), false)
  assert.equal(existsSync(statePath(fixture, state.taskId)), true)
  assert.equal((await fixture.store.load(state.taskId)).revision, 0)
  const deleted = await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
  assert.equal(deleted.status, 'deleted')
})

test('deleteTask blocks fast on an active task lease and fails closed for a stale live-PID lease while reclaiming a dead-PID lease', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  const database = new DatabaseSync(join(fixture.stateDirectory, 'task-state-locks.sqlite'))
  try {
    database.prepare(`INSERT INTO task_state_locks (task_id, token, pid, heartbeat_at, fence, active)
      VALUES (?, 'other-operation', ?, ?, 99, 1)
      ON CONFLICT(task_id) DO UPDATE SET token = 'other-operation', pid = excluded.pid, heartbeat_at = excluded.heartbeat_at, fence = 99, active = 1`)
      .run(state.taskId, process.pid, Date.now())
  } finally {
    database.close()
  }
  await assert.rejects(fixture.store.deleteTask(deletionIntent(state.taskId, 0)), (error: unknown) => {
    assert.ok(error instanceof AgentTaskDeletionBlockedError)
    assert.equal(error.code, 'task-busy')
    return true
  })
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), false)
  assert.equal(existsSync(statePath(fixture, state.taskId)), true)
  // The active foreign lease must not be replaced when deletion is blocked.
  const check = new DatabaseSync(join(fixture.stateDirectory, 'task-state-locks.sqlite'))
  try {
    const row = check.prepare('SELECT token, active FROM task_state_locks WHERE task_id = ?').get(state.taskId) as { token: string; active: number }
    assert.equal(row.token, 'other-operation')
    assert.equal(row.active, 1)
  } finally {
    check.close()
  }
  // A stale lease owned by a live process must still fail closed as task-busy.
  const stale = new DatabaseSync(join(fixture.stateDirectory, 'task-state-locks.sqlite'))
  try {
    stale.prepare('UPDATE task_state_locks SET heartbeat_at = 0 WHERE task_id = ?').run(state.taskId)
  } finally {
    stale.close()
  }
  await assert.rejects(fixture.store.deleteTask(deletionIntent(state.taskId, 0)), (error: unknown) => {
    assert.ok(error instanceof AgentTaskDeletionBlockedError)
    assert.equal(error.code, 'task-busy')
    return true
  })
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), false)
  assert.equal(existsSync(statePath(fixture, state.taskId)), true)
  const preserved = new DatabaseSync(join(fixture.stateDirectory, 'task-state-locks.sqlite'))
  try {
    const row = preserved.prepare('SELECT token, pid, fence, active FROM task_state_locks WHERE task_id = ?').get(state.taskId) as { token: string; pid: number; fence: number; active: number }
    assert.equal(row.token, 'other-operation')
    assert.equal(row.pid, process.pid)
    assert.equal(row.fence, 99)
    assert.equal(row.active, 1)
    // Only a confirmed-dead owner may be reclaimed.
    preserved.prepare('UPDATE task_state_locks SET pid = ? WHERE task_id = ?').run(999_999_999, state.taskId)
  } finally {
    preserved.close()
  }
  assert.equal((await fixture.store.deleteTask(deletionIntent(state.taskId, 0))).status, 'deleted')
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), true)
  assert.equal(existsSync(statePath(fixture, state.taskId)), false)
  const recovered = new DatabaseSync(join(fixture.stateDirectory, 'task-state-locks.sqlite'))
  try {
    const row = recovered.prepare('SELECT token, fence, active FROM task_state_locks WHERE task_id = ?').get(state.taskId) as { token: string; fence: number; active: number }
    assert.notEqual(row.token, 'other-operation')
    assert.equal(row.fence, 100)
    assert.equal(row.active, 0)
  } finally {
    recovered.close()
  }
})

test('deleteTask recovers an unfinished signed intent before validating expectedRevision', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  const base = await fixture.anchor.get(state.taskId)
  assert.ok(base)
  const { intent, next } = signedNextIntent(await fixture.store.load(state.taskId), base)
  writeFileSync(intentPath(fixture, state.taskId), JSON.stringify(intent, null, 2) + '\n')

  const diagnostic = await fixture.store.diagnoseTaskDeletion(state.taskId, 1)
  assert.equal(diagnostic.status, 'deletable')
  assert.equal(diagnostic.deletable, true)
  assert.equal(diagnostic.revision, 1)
  assert.equal(diagnostic.pendingIntent, true)
  const oldDiagnostic = await fixture.store.diagnoseTaskDeletion(state.taskId, 0)
  assert.equal(oldDiagnostic.status, 'revision-conflict')
  assert.equal(oldDiagnostic.revision, 1)

  await assertDeletionCode(fixture.store.deleteTask(deletionIntent(state.taskId, 0)), 'revision-conflict')
  assert.equal((await fixture.store.load(state.taskId)).revision, next.revision, 'recovered intent must be committed before reporting conflict')

  const result = await fixture.store.deleteTask(deletionIntent(state.taskId, 1))
  assert.equal(result.status, 'deleted')
  assert.equal(result.deletedRevision, 1)
  assert.equal(existsSync(statePath(fixture, state.taskId)), false)
  assert.equal(existsSync(headPath(fixture, state.taskId)), false)
  assert.equal(existsSync(intentPath(fixture, state.taskId)), false)
})

test('deleteTask quarantines a corrupt intent when persisted state is consistent and cleans the quarantine file', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  writeFileSync(intentPath(fixture, state.taskId), '{not-a-signed-intent')
  const result = await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
  assert.equal(result.status, 'deleted')
  assert.equal(result.removed.includes('state'), true)
  assert.equal(result.removed.includes('head'), true)
  assert.equal(result.removed.some((item) => item.includes('.intent.json.corrupt.')), true)
  assert.deepEqual(readdirSync(fixture.stateDirectory).filter((name) => name.startsWith(state.taskId)), [state.taskId + '.deleted.json'])
  assert.equal(existsSync(intentPath(fixture, state.taskId)), false)
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), true)
})

test('deleteTask refuses a corrupt intent when persisted state is inconsistent and leaves files for diagnosis', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  writeFileSync(intentPath(fixture, state.taskId), '{not-a-signed-intent')
  writeFileSync(statePath(fixture, state.taskId), readFileSync(statePath(fixture, state.taskId), 'utf8') + ' ')
  const diagnostic = await fixture.store.diagnoseTaskDeletion(state.taskId, 0)
  assert.equal(diagnostic.status, 'unreadable')
  assert.equal(diagnostic.deletable, false)
  await assertDeletionCode(fixture.store.deleteTask(deletionIntent(state.taskId, 0)), 'state-unreadable')
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), false)
  assert.equal(existsSync(statePath(fixture, state.taskId)), true)
  assert.equal(existsSync(intentPath(fixture, state.taskId)), true)
})

test('durable tombstone prevents stale save, intent recovery, anchor advance and recreate from resurrecting a task', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  const result = await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
  assert.equal(result.status, 'deleted')

  await assertDeletionCode(fixture.store.save(state), 'task-deleted')
  assert.equal(await fixture.store.createIfAbsent(state), 'exists')
  await assertDeletionCode(fixture.store.load(state.taskId), 'task-deleted')
  await assertDeletionCode(fixture.store.peek(state.taskId), 'task-deleted')
  await assertDeletionCode(fixture.store.latestRevision(state.taskId), 'task-deleted')
  await assertDeletionCode(fixture.store.schemaVersion(state.taskId), 'task-deleted')
  await assertDeletionCode(fixture.store.withTaskLease(state.taskId, () => 'never'), 'task-deleted')
  await assertDeletionCode(fixture.anchor.advance(state.taskId, { schemaVersion: AGENT_TASK_SCHEMA_VERSION, taskId: state.taskId, revision: 1, stateHash: sha256('resurrected') }), 'task-deleted')
  assert.equal(existsSync(statePath(fixture, state.taskId)), false)
  assert.equal(existsSync(headPath(fixture, state.taskId)), false)
  assert.equal(existsSync(join(fixture.stateDirectory, state.taskId + '.deleted.json')), true)
  assert.equal((await fixture.anchor.get(state.taskId))?.revision, 1, 'deletion must advance the trusted high-water past the old state')

  // Even manually planted stale signed state/head/intent files are never recovered.
  const base = await fixture.anchor.get(state.taskId)
  assert.ok(base)
  const staleRecord: AgentTaskStateAnchorRecord = { schemaVersion: AGENT_TASK_SCHEMA_VERSION, taskId: state.taskId, revision: 0, stateHash: sha256(JSON.stringify(state, null, 2) + '\n') }
  const { intent, next } = signedNextIntent(state, staleRecord)
  writeFileSync(statePath(fixture, state.taskId), JSON.stringify(state, null, 2) + '\n')
  writeFileSync(headPath(fixture, state.taskId), JSON.stringify(staleRecord, null, 2) + '\n')
  writeFileSync(intentPath(fixture, state.taskId), JSON.stringify(intent, null, 2) + '\n')
  await assertDeletionCode(fixture.store.load(state.taskId), 'task-deleted')
  assert.equal((await fixture.anchor.get(state.taskId))?.revision, 1, 'deleted task anchor must not advance')
  assert.equal((await fixture.store.diagnoseTaskDeletion(state.taskId, 0)).status, 'already-deleted')

  // Cold instances observe the same tombstone and still reject resurrection.
  const coldAnchor = new FileAgentTaskStateAnchor({ directory: fixture.anchorDirectory })
  const coldStore = new FileAgentTaskStateStore({ directory: fixture.stateDirectory, storageKey, anchor: coldAnchor })
  try {
    const coldTombstone = await coldAnchor.getTombstone(state.taskId)
    assert.equal(coldTombstone?.deletionId, result.tombstone.deletionId)
    await assertDeletionCode(coldStore.load(state.taskId), 'task-deleted')
    await assertDeletionCode(coldStore.save(next), 'task-deleted')
  } finally {
    coldAnchor.close()
  }
})

test('deleted tasks cannot be revived when the tombstone file is missing, replaced or the anchor record is removed', async (t) => {
  await t.test('missing tombstone file still blocks through local marker and retry repairs the anchor marker', async (subtest) => {
    const fixture = makeFixture(subtest)
    const state = await createState(fixture)
    await fixture.store.save(state)
    await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
    rmSync(tombstonePath(fixture, state.taskId))
    assert.equal(existsSync(tombstonePath(fixture, state.taskId)), false)
    await assertDeletionCode(fixture.store.load(state.taskId), 'task-deleted')
    await assertDeletionCode(fixture.store.save(state), 'task-deleted')
    await assertDeletionCode(fixture.store.peek(state.taskId), 'task-deleted')
    const retried = await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
    assert.equal(retried.status, 'already-deleted')
    assert.equal(existsSync(tombstonePath(fixture, state.taskId)), true, 'anchor tombstone should be repaired from the durable marker')
    assert.equal((await fixture.anchor.getTombstone(state.taskId))?.deletionId, retried.tombstone.deletionId)
    await assertDeletionCode(fixture.store.load(state.taskId), 'task-deleted')
  })

  await t.test('removing both tombstone markers still cannot revive an old state because the anchor high-water advanced', async (subtest) => {
    const fixture = makeFixture(subtest)
    const state = await createState(fixture)
    await fixture.store.save(state)
    await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
    rmSync(tombstonePath(fixture, state.taskId))
    rmSync(join(fixture.stateDirectory, state.taskId + '.deleted.json'))
    assert.equal((await fixture.anchor.get(state.taskId))?.revision, 1)
    await assert.rejects(fixture.store.save(state), /older than the trusted high-water mark/)
    await assert.rejects(fixture.store.load(state.taskId))
    await assert.rejects(fixture.store.peek(state.taskId))
    assert.equal(existsSync(statePath(fixture, state.taskId)), false)
    assert.equal(existsSync(headPath(fixture, state.taskId)), false)
    assert.equal(existsSync(intentPath(fixture, state.taskId)), false)
  })

  await t.test('replacing the tombstone with a corrupt or conflicting record fails closed', async (subtest) => {
    const fixture = makeFixture(subtest)
    const state = await createState(fixture)
    await fixture.store.save(state)
    const result = await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
    writeFileSync(tombstonePath(fixture, state.taskId), '{corrupt')
    await assertDeletionCode(fixture.store.load(state.taskId), 'tombstone-unreadable')
    await assertDeletionCode(fixture.store.save(state), 'tombstone-unreadable')
    const conflicting = { ...result.tombstone, deletionId: randomUUID(), deletedAt: '2026-12-16T00:00:00.000Z' }
    writeFileSync(tombstonePath(fixture, state.taskId), JSON.stringify(conflicting, null, 2) + '\n')
    await assertDeletionCode(fixture.store.load(state.taskId), 'tombstone-unreadable')
    await assertDeletionCode(fixture.store.save(state), 'tombstone-unreadable')
    assert.equal(existsSync(statePath(fixture, state.taskId)), false)
  })

  await t.test('missing anchor record still blocks through the tombstone and cleanup can finish', async (subtest) => {
    const fixture = makeFixture(subtest)
    const state = await createState(fixture)
    await fixture.store.save(state)
    await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
    rmSync(join(fixture.anchorDirectory, state.taskId + '.anchor.json'))
    await assertDeletionCode(fixture.store.load(state.taskId), 'task-deleted')
    await assertDeletionCode(fixture.store.save(state), 'task-deleted')
    const retried = await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
    assert.equal(retried.status, 'already-deleted')
    assert.equal(retried.tombstone.taskId, state.taskId)
    assert.equal(existsSync(tombstonePath(fixture, state.taskId)), true)
    assert.equal(existsSync(statePath(fixture, state.taskId)), false)
    const restoredRecord = JSON.parse(readFileSync(join(fixture.anchorDirectory, state.taskId + '.anchor.json'), 'utf8')) as unknown
    assert.deepEqual(restoredRecord, agentTaskDeletionHighWaterRecord(retried.tombstone))
    assert.deepEqual(retried.warnings, [])
  })

  await t.test('corrupt anchor record makes anchor repair an explicit rejection', async (subtest) => {
    const fixture = makeFixture(subtest)
    const state = await createState(fixture)
    await fixture.store.save(state)
    const tombstone = {
      version: 1 as const,
      taskId: state.taskId,
      deletedFromSchemaVersion: AGENT_TASK_SCHEMA_VERSION,
      deletedFromRevision: 0,
      deletedFromStateHash: (await fixture.anchor.get(state.taskId))!.stateHash,
      deletionId: randomUUID(),
      deletedAt: later,
    }
    const record = await fixture.anchor.get(state.taskId)
    assert.ok(record)
    await fixture.anchor.retire(state.taskId, record, tombstone)
    writeFileSync(join(fixture.anchorDirectory, state.taskId + '.anchor.json'), '{corrupt-anchor')
    await assertDeletionCode(fixture.store.deleteTask(deletionIntent(state.taskId, 0)), 'anchor-repair-failed')
    assert.equal(existsSync(statePath(fixture, state.taskId)), true, 'state must be preserved when anchor repair is rejected')
    assert.equal(readFileSync(join(fixture.anchorDirectory, state.taskId + '.anchor.json'), 'utf8'), '{corrupt-anchor')
  })
})

test('createIfAbsent treats any historical occupancy as exists without touching intents or markers', async (t) => {
  await t.test('state, head, anchor and pending intent are untouched', async (subtest) => {
    const fixture = makeFixture(subtest)
    const existing = await createState(fixture)
    await fixture.store.save(existing)
    const base = await fixture.anchor.get(existing.taskId)
    assert.ok(base)
    const { intent } = signedNextIntent(await fixture.store.load(existing.taskId), base)
    writeFileSync(intentPath(fixture, existing.taskId), JSON.stringify(intent, null, 2) + '\n')
    const paths = [statePath(fixture, existing.taskId), headPath(fixture, existing.taskId), intentPath(fixture, existing.taskId), join(fixture.anchorDirectory, existing.taskId + '.anchor.json')]
    const before = paths.map((path) => readFileSync(path, 'utf8'))
    assert.equal(await fixture.store.createIfAbsent(existing), 'exists')
    assert.deepEqual(paths.map((path) => readFileSync(path, 'utf8')), before)
    assert.equal(existsSync(tombstonePath(fixture, existing.taskId)), false)
    assert.deepEqual(readdirSync(fixture.stateDirectory).filter((name) => name.startsWith(existing.taskId)).sort(), [
      existing.taskId + '.head.json',
      existing.taskId + '.intent.json',
      existing.taskId + '.json',
    ])
  })

  await t.test('state-only, head-only and intent-only occupancy', async (subtest) => {
    for (const kind of ['state', 'head', 'intent'] as const) {
      const fixture = makeFixture(subtest)
      const seeded = await createState(fixture)
      const path = kind === 'state' ? statePath(fixture, seeded.taskId) : kind === 'head' ? headPath(fixture, seeded.taskId) : intentPath(fixture, seeded.taskId)
      const content = '{"historical-' + kind + '":true}\n'
      mkdirSync(fixture.stateDirectory, { recursive: true })
      writeFileSync(path, content)
      assert.equal(await fixture.store.createIfAbsent(seeded), 'exists')
      assert.equal(readFileSync(path, 'utf8'), content)
      assert.equal(existsSync(join(fixture.anchorDirectory, seeded.taskId + '.anchor.json')), false)
      assert.equal(existsSync(tombstonePath(fixture, seeded.taskId)), false)
    }
  })

  await t.test('legacy anchor record occupancy returns exists instead of throwing', async (subtest) => {
    const fixture = makeFixture(subtest)
    const initial = await createState(fixture)
    const legacyRecord: AgentTaskStateAnchorRecord = {
      schemaVersion: 13,
      taskId: initial.taskId,
      revision: 0,
      stateHash: sha256('legacy-history'),
    }
    await fixture.anchor.advance(initial.taskId, legacyRecord)
    assert.equal(await fixture.store.createIfAbsent(initial), 'exists')
    assert.deepEqual(await fixture.anchor.get(initial.taskId), legacyRecord)
    assert.equal(existsSync(statePath(fixture, initial.taskId)), false)
    assert.equal(existsSync(headPath(fixture, initial.taskId)), false)
  })

  await t.test('deleted tombstone occupancy returns exists without rewriting markers', async (subtest) => {
    const fixture = makeFixture(subtest)
    const state = await createState(fixture)
    await fixture.store.save(state)
    await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
    const markerBefore = readFileSync(tombstonePath(fixture, state.taskId), 'utf8')
    const localBefore = readFileSync(join(fixture.stateDirectory, state.taskId + '.deleted.json'), 'utf8')
    const anchorBefore = readFileSync(join(fixture.anchorDirectory, state.taskId + '.anchor.json'), 'utf8')
    assert.equal(await fixture.store.createIfAbsent(state), 'exists')
    assert.equal(readFileSync(tombstonePath(fixture, state.taskId), 'utf8'), markerBefore)
    assert.equal(readFileSync(join(fixture.stateDirectory, state.taskId + '.deleted.json'), 'utf8'), localBefore)
    assert.equal(readFileSync(join(fixture.anchorDirectory, state.taskId + '.anchor.json'), 'utf8'), anchorBefore)
    assert.equal(existsSync(statePath(fixture, state.taskId)), false)
  })

  await t.test('unsafe or corrupt occupancy fails closed', async (subtest) => {
    const fixture = makeFixture(subtest)
    const initial = await createState(fixture)
    const sentinel = join(fixture.root, 'sentinel')
    writeFileSync(sentinel, 'must survive')
    mkdirSync(fixture.stateDirectory, { recursive: true })
    linkSync(sentinel, statePath(fixture, initial.taskId))
    await assert.rejects(fixture.store.createIfAbsent(initial), /regular single-link file/)
    assert.equal(readFileSync(sentinel, 'utf8'), 'must survive')
    assert.equal(existsSync(join(fixture.anchorDirectory, initial.taskId + '.anchor.json')), false)

    const fixture2 = makeFixture(subtest)
    const seeded2 = await createState(fixture2)
    await fixture2.anchor.advance(seeded2.taskId, {
      schemaVersion: AGENT_TASK_SCHEMA_VERSION,
      taskId: seeded2.taskId,
      revision: 0,
      stateHash: sha256('anchor-history'),
    })
    writeFileSync(join(fixture2.anchorDirectory, seeded2.taskId + '.anchor.json'), '{corrupt-anchor')
    await assert.rejects(fixture2.store.createIfAbsent(seeded2), /corrupt|JSON|unexpected/i)
    assert.equal(existsSync(statePath(fixture2, seeded2.taskId)), false)

    const fixture3 = makeFixture(subtest)
    const seeded3 = await createState(fixture3)
    mkdirSync(fixture3.anchorDirectory, { recursive: true })
    writeFileSync(tombstonePath(fixture3, seeded3.taskId), '{corrupt-tombstone')
    await assertDeletionCode(fixture3.store.createIfAbsent(seeded3), 'tombstone-unreadable')
    assert.equal(existsSync(statePath(fixture3, seeded3.taskId)), false)
  })
})

test('a local deletion marker alone fails closed unless corroborated by the trusted anchor', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  const record = await fixture.anchor.get(state.taskId)
  assert.ok(record)
  const fabricated: AgentTaskDeletionTombstone = {
    version: 1,
    taskId: state.taskId,
    deletedFromSchemaVersion: record.schemaVersion,
    deletedFromRevision: record.revision,
    deletedFromStateHash: record.stateHash,
    deletionId: randomUUID(),
    deletedAt: later,
  }
  const markerPath = join(fixture.stateDirectory, state.taskId + '.deleted.json')
  writeFileSync(markerPath, JSON.stringify(fabricated, null, 2) + '\n')
  const snapshot = readFileSync(statePath(fixture, state.taskId), 'utf8')
  await assertDeletionCode(fixture.store.load(state.taskId), 'tombstone-unreadable')
  await assertDeletionCode(fixture.store.save(state), 'tombstone-unreadable')
  await assertDeletionCode(fixture.store.peek(state.taskId), 'tombstone-unreadable')
  await assertDeletionCode(fixture.store.deleteTask(deletionIntent(state.taskId, 0)), 'tombstone-unreadable')
  await assertDeletionCode(fixture.store.createIfAbsent(state), 'tombstone-unreadable')
  const diagnostic = await fixture.store.diagnoseTaskDeletion(state.taskId, 0)
  assert.equal(diagnostic.status, 'unreadable')
  assert.equal(diagnostic.reasons[0]?.code, 'tombstone-unreadable')
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), false)
  assert.equal(readFileSync(statePath(fixture, state.taskId), 'utf8'), snapshot)
  assert.deepEqual(await fixture.anchor.get(state.taskId), record)
  rmSync(markerPath)
  assert.equal((await fixture.store.load(state.taskId)).revision, 0)
})

test('deleted state verification failure preserves the state once and does not delete it by hash alone', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  const record = await fixture.anchor.get(state.taskId)
  assert.ok(record)
  const tombstone: AgentTaskDeletionTombstone = {
    version: 1,
    taskId: state.taskId,
    deletedFromSchemaVersion: record.schemaVersion,
    deletedFromRevision: record.revision,
    deletedFromStateHash: record.stateHash,
    deletionId: randomUUID(),
    deletedAt: later,
  }
  await fixture.anchor.retire(state.taskId, record, tombstone)
  const wrongKeyStore = new FileAgentTaskStateStore({
    directory: fixture.stateDirectory,
    storageKey: 'different-storage-key-at-least-32-characters',
    anchor: fixture.anchor,
  })
  let wrongKeyCleanupCalls = 0
  const wrong = await wrongKeyStore.deleteTask(deletionIntent(state.taskId, 0), {
    cleanupTaskArtifacts: async () => {
      wrongKeyCleanupCalls += 1
      return { removed: ['must-not-run'] }
    },
  })
  assert.equal(wrongKeyCleanupCalls, 0, 'Host cleanup must not run while the state file cannot be verified')
  assert.equal(wrong.status, 'already-deleted')
  const statePreserved = wrong.preserved.filter((item) => item.item === state.taskId + '.json')
  assert.equal(statePreserved.length, 1, 'state verification failure must be reported once')
  assert.equal(statePreserved[0]?.ownership, 'unverified')
  assert.match(statePreserved[0]?.reason ?? '', /failed verification|signature is invalid/)
  assert.equal(wrong.warnings.some((warning) => warning.includes('failed verification') && warning.includes('skipped')), true)
  assert.equal(wrong.removed.includes('state'), false)
  assert.equal(wrong.removed.includes('head'), false)
  assert.equal(existsSync(statePath(fixture, state.taskId)), true, 'unverified state file must be preserved')
  assert.equal(existsSync(headPath(fixture, state.taskId)), true, 'core state files must be preserved when state verification fails')
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), true)

  let correctCleanupCalls = 0
  let cleanedStateTaskId: string | undefined
  const correct = await fixture.store.deleteTask(deletionIntent(state.taskId, 0), {
    cleanupTaskArtifacts: async ({ state: cleanupState, assertOwnership }) => {
      correctCleanupCalls += 1
      cleanedStateTaskId = cleanupState?.taskId
      await assertOwnership()
      return { removed: ['host-cleaned'] }
    },
  })
  assert.equal(correctCleanupCalls, 1)
  assert.equal(cleanedStateTaskId, state.taskId)
  assert.equal(correct.status, 'already-deleted')
  assert.deepEqual(correct.preserved, [])
  assert.equal(correct.removed.includes('state'), true)
  assert.equal(correct.removed.includes('head'), true)
  assert.equal(correct.removed.includes('host-cleaned'), true)
  assert.equal(existsSync(statePath(fixture, state.taskId)), false)
  assert.equal(existsSync(headPath(fixture, state.taskId)), false)
})

test('preserved artifact cleanup items retain verified state unless they are explicitly external or shared', async (t) => {
  for (const ownership of ['cleanup-failed', 'blocked', 'unverified', 'unsafe', undefined] as const) {
    const fixture = makeFixture(t)
    const state = await createState(fixture)
    await fixture.store.save(state)
    const cleanupStates: Array<string | undefined> = []
    const first = await fixture.store.deleteTask(deletionIntent(state.taskId, 0), {
      cleanupTaskArtifacts: async ({ state: cleanupState, assertOwnership }) => {
        cleanupStates.push(cleanupState?.taskId)
        await assertOwnership()
        return {
          removed: ['host-partial'],
          preserved: [{
            item: 'private-source-copy',
            reason: 'task-owned private copy could not be cleaned yet',
            ...(ownership === undefined ? {} : { ownership }),
          }],
        }
      },
    })
    assert.equal(first.status, 'deleted')
    assert.equal(first.preserved.some((item) => item.item === 'private-source-copy'), true)
    assert.equal(first.preserved.some((item) => item.item === state.taskId + '.json' && item.ownership === 'blocked'), true)
    assert.equal(first.warnings.some((warning) => warning.includes('retained') && warning.includes('retry')), true)
    assert.equal(first.removed.includes('state'), false)
    assert.equal(first.removed.includes('head'), false)
    assert.equal(existsSync(statePath(fixture, state.taskId)), true)
    assert.equal(existsSync(headPath(fixture, state.taskId)), true)

    const second = await fixture.store.deleteTask(deletionIntent(state.taskId, 0), {
      cleanupTaskArtifacts: async ({ state: cleanupState, assertOwnership }) => {
        cleanupStates.push(cleanupState?.taskId)
        await assertOwnership()
        return { removed: ['host-retry-cleaned'] }
      },
    })
    assert.deepEqual(cleanupStates, [state.taskId, state.taskId])
    assert.equal(second.status, 'already-deleted')
    assert.equal(second.removed.includes('state'), true)
    assert.equal(second.removed.includes('head'), true)
    assert.equal(second.removed.includes('host-retry-cleaned'), true)
    assert.deepEqual(second.preserved, [])
    assert.equal(existsSync(statePath(fixture, state.taskId)), false)
    assert.equal(existsSync(headPath(fixture, state.taskId)), false)
  }

  for (const ownership of ['external', 'shared'] as const) {
    const fixture = makeFixture(t)
    const state = await createState(fixture)
    await fixture.store.save(state)
    const result = await fixture.store.deleteTask(deletionIntent(state.taskId, 0), {
      cleanupTaskArtifacts: async ({ state: cleanupState, assertOwnership }) => {
        assert.equal(cleanupState?.taskId, state.taskId)
        await assertOwnership()
        return {
          removed: ['host-cleaned'],
          preserved: [{ item: 'shared-ledger', reason: 'global ledger must be preserved', ownership }],
        }
      },
    })
    assert.equal(result.status, 'deleted')
    assert.equal(result.removed.includes('state'), true)
    assert.equal(result.removed.includes('head'), true)
    assert.equal(result.removed.includes('host-cleaned'), true)
    assert.equal(result.preserved.some((item) => item.item === 'shared-ledger' && item.ownership === ownership), true)
    assert.equal(result.warnings.some((warning) => warning.includes('retained') || warning.includes('retry')), false)
    assert.equal(existsSync(statePath(fixture, state.taskId)), false)
    assert.equal(existsSync(headPath(fixture, state.taskId)), false)
  }
})

test('anchor retire rejects a tombstone that differs from the record found inside the transaction', async (t) => {
  class CompetingTombstoneAnchor extends FileAgentTaskStateAnchor {
    competing: AgentTaskDeletionTombstone | undefined
    armed = false
    protected override onBeforeAtomicRecordWrite(path: string): void {
      if (!this.armed || !path.endsWith('.tombstone.json')) return
      this.armed = false
      writeFileSync(path, JSON.stringify(this.competing, null, 2) + '\n')
    }
  }
  const fixture = makeFixture(t, {
    anchorFactory: (directory) => new CompetingTombstoneAnchor({ directory, lockTimeoutMs: 2_000 }),
  })
  const competingAnchor = fixture.anchor as CompetingTombstoneAnchor
  const state = await createState(fixture)
  await fixture.store.save(state)
  const record = await fixture.anchor.get(state.taskId)
  assert.ok(record)
  const first: AgentTaskDeletionTombstone = {
    version: 1,
    taskId: state.taskId,
    deletedFromSchemaVersion: record.schemaVersion,
    deletedFromRevision: record.revision,
    deletedFromStateHash: record.stateHash,
    deletionId: randomUUID(),
    deletedAt: later,
  }
  const competing: AgentTaskDeletionTombstone = { ...first, deletionId: randomUUID(), deletedAt: '2026-12-16T00:00:00.000Z' }
  competingAnchor.competing = competing
  competingAnchor.armed = true
  await assert.rejects(fixture.anchor.retire(state.taskId, record, first), /conflicts|changed during deletion/)
  assert.deepEqual(await fixture.anchor.getTombstone(state.taskId), competing)
  assert.deepEqual(await fixture.anchor.get(state.taskId), record, 'anchor record must not advance to a hash for the rejected tombstone')
  const completed = await fixture.anchor.retire(state.taskId, record, first)
  assert.deepEqual(completed, competing)
  assert.deepEqual(await fixture.anchor.get(state.taskId), agentTaskDeletionHighWaterRecord(competing))
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), true)
})

test('file anchor rejects using a cached lock database handle after its file disappears', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-anchor-cached-handle-'))
  const anchor = new FileAgentTaskStateAnchor({ directory: root, lockTimeoutMs: 2_000 })
  t.after(() => { anchor.close(); rmSync(root, { recursive: true, force: true }) })
  const probe = anchor as unknown as {
    activeRootIdentity?: unknown
    database(): DatabaseSync
    databaseHandle?: DatabaseSync | undefined
    databaseIdentity?: { path: string; dev: number; ino: number } | undefined
  }
  const info = lstatSync(root)
  probe.activeRootIdentity = { path: realpathSync.native(root), dev: info.dev, ino: info.ino }
  const opened = probe.database()
  const oldIdentity = probe.databaseIdentity
  assert.ok(oldIdentity)
  anchor.close()
  rmSync(join(root, 'anchor-locks.sqlite'), { force: true })
  probe.activeRootIdentity = { path: realpathSync.native(root), dev: info.dev, ino: info.ino }
  probe.databaseIdentity = oldIdentity
  probe.databaseHandle = opened
  try {
    assert.throws(() => probe.database(), /disappeared while its cached handle was open/)
  } finally {
    probe.databaseHandle = undefined
    probe.databaseIdentity = undefined
  }
})

test('task store rejects a signed state whose taskId does not match the requested task', async (t) => {
  const fixture = makeFixture(t)
  const requested = await createState(fixture, 'source-1')
  const other = await createState(fixture, 'source-2')
  await fixture.store.save(other)
  const otherSerialized = readFileSync(statePath(fixture, other.taskId), 'utf8')
  const forgedRecord: AgentTaskStateAnchorRecord = {
    schemaVersion: AGENT_TASK_SCHEMA_VERSION,
    taskId: requested.taskId,
    revision: 0,
    stateHash: sha256(otherSerialized),
  }
  await fixture.anchor.advance(requested.taskId, forgedRecord)
  writeFileSync(statePath(fixture, requested.taskId), otherSerialized)
  writeFileSync(headPath(fixture, requested.taskId), JSON.stringify(forgedRecord, null, 2) + '\n')

  await assert.rejects(fixture.store.load(requested.taskId), /task ID does not match/)
  await assert.rejects(fixture.store.peek(requested.taskId), /task ID does not match/)
  const diagnostic = await fixture.store.diagnoseTaskDeletion(requested.taskId, 0)
  assert.equal(diagnostic.status, 'unreadable')
  assert.equal(diagnostic.deletable, false)
  await assertDeletionCode(fixture.store.deleteTask(deletionIntent(requested.taskId, 0)), 'state-unreadable')
  assert.equal(existsSync(tombstonePath(fixture, requested.taskId)), false)
  assert.equal(existsSync(statePath(fixture, requested.taskId)), true)
  // The genuine other task remains readable.
  assert.equal((await fixture.store.load(other.taskId)).taskId, other.taskId)
})

test('anchor tombstone retry is idempotent after a post-rename SQLite commit failure', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  const record = await fixture.anchor.get(state.taskId)
  assert.ok(record)
  const tombstone: AgentTaskDeletionTombstone = {
    version: 1,
    taskId: state.taskId,
    deletedFromSchemaVersion: record.schemaVersion,
    deletedFromRevision: record.revision,
    deletedFromStateHash: record.stateHash,
    deletionId: randomUUID(),
    deletedAt: later,
  }
  const mutable = fixture.anchor as unknown as { commit(database: DatabaseSync): void }
  const originalCommit = mutable.commit.bind(mutable)
  let failed = false
  mutable.commit = (database: DatabaseSync) => {
    if (!failed) {
      failed = true
      throw new Error('injected tombstone commit failure')
    }
    originalCommit(database)
  }
  try {
    await assert.rejects(fixture.anchor.retire(state.taskId, record, tombstone), /injected tombstone commit failure/)
    assert.equal(failed, true)
    assert.equal(existsSync(tombstonePath(fixture, state.taskId)), true)
    const persisted = await fixture.anchor.getTombstone(state.taskId)
    assert.equal(persisted?.deletionId, tombstone.deletionId)
  } finally {
    mutable.commit = originalCommit
  }
  const result = await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
  assert.equal(result.status, 'already-deleted')
  assert.equal(result.tombstone.deletionId, tombstone.deletionId)
  assert.equal(existsSync(statePath(fixture, state.taskId)), false)
})

test('deleteTask retry after a crash between tombstone persistence and cleanup is idempotent and continues cleanup', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  const record = await fixture.anchor.get(state.taskId)
  assert.ok(record)
  const tombstone: AgentTaskDeletionTombstone = {
    version: 1,
    taskId: state.taskId,
    deletedFromSchemaVersion: record.schemaVersion,
    deletedFromRevision: record.revision,
    deletedFromStateHash: record.stateHash,
    deletionId: randomUUID(),
    deletedAt: later,
  }
  const persisted = await fixture.anchor.retire(state.taskId, record, tombstone)
  assert.equal(persisted.deletionId, tombstone.deletionId)
  assert.equal(existsSync(statePath(fixture, state.taskId)), true)
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), true)

  const firstCleanupContexts: Array<{ state: unknown; tombstoneExists: boolean }> = []
  const first = await fixture.store.deleteTask(deletionIntent(state.taskId, 0), {
    cleanupTaskArtifacts: async ({ state: cleanupState, tombstone: cleanupTombstone, assertOwnership }) => {
      firstCleanupContexts.push({ state: cleanupState?.taskId, tombstoneExists: existsSync(tombstonePath(fixture, state.taskId)) })
      assert.equal(cleanupTombstone.deletionId, tombstone.deletionId)
      assert.equal(existsSync(statePath(fixture, state.taskId)), true, 'verified state must remain available during artifact cleanup')
      assert.equal(existsSync(headPath(fixture, state.taskId)), true)
      await assertOwnership()
      return { removed: ['host-provenance'], preserved: [{ item: 'external-source', reason: 'outside controlled state', ownership: 'external' }] }
    },
  })
  assert.equal(first.status, 'already-deleted')
  assert.equal(first.tombstone.deletionId, tombstone.deletionId)
  assert.equal(first.removed.includes('state'), true)
  assert.equal(first.removed.includes('head'), true)
  assert.equal(first.removed.includes('host-provenance'), true)
  assert.deepEqual(first.preserved, [{ item: 'external-source', reason: 'outside controlled state', ownership: 'external' }])
  assert.deepEqual(firstCleanupContexts, [{ state: state.taskId, tombstoneExists: true }])
  assert.equal(existsSync(statePath(fixture, state.taskId)), false)
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), true)

  const secondCleanupContexts: Array<{ state: unknown; tombstoneExists: boolean }> = []
  const second = await fixture.store.deleteTask(deletionIntent(state.taskId, 0), {
    cleanupTaskArtifacts: async ({ state: cleanupState, assertOwnership }) => {
      secondCleanupContexts.push({ state: cleanupState, tombstoneExists: existsSync(tombstonePath(fixture, state.taskId)) })
      await assertOwnership()
      return { removed: ['host-retry-cleanup'] }
    },
  })
  assert.equal(second.status, 'already-deleted')
  assert.deepEqual(second.removed, ['host-retry-cleanup'])
  assert.deepEqual(secondCleanupContexts, [{ state: undefined, tombstoneExists: true }])
  await assertDeletionCode(fixture.store.deleteTask(deletionIntent(state.taskId, 1)), 'revision-conflict')
})

test('cleanup failure after tombstone is reported and safely retried without losing the tombstone', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  let calls = 0
  const first = await fixture.store.deleteTask(deletionIntent(state.taskId, 0), {
    cleanupTaskArtifacts: async () => {
      calls += 1
      throw new Error('transient artifact cleanup failure')
    },
  })
  assert.equal(calls, 1)
  assert.equal(first.status, 'deleted')
  assert.equal(first.removed.includes('state'), false)
  assert.equal(first.removed.includes('head'), false)
  assert.equal(existsSync(statePath(fixture, state.taskId)), true, 'verified state must survive until artifact cleanup succeeds')
  assert.equal(existsSync(headPath(fixture, state.taskId)), true)
  assert.equal(first.preserved.some((item) => item.item === 'task-artifacts' && item.ownership === 'cleanup-failed'), true)
  assert.equal(first.preserved.some((item) => item.item === state.taskId + '.json' && item.ownership === 'blocked'), true)
  assert.equal(first.warnings.some((warning) => warning.includes('transient artifact cleanup failure') && warning.includes('retry')), true)
  assert.equal(first.warnings.some((warning) => warning.includes('retained') && warning.includes('retry')), true)
  assert.equal(existsSync(tombstonePath(fixture, state.taskId)), true)

  const retried = await fixture.store.deleteTask(deletionIntent(state.taskId, 0), {
    cleanupTaskArtifacts: async ({ state: cleanupState, assertOwnership }) => {
      calls += 1
      assert.equal(cleanupState?.taskId, state.taskId)
      await assertOwnership()
      return { removed: ['host-artifacts'] }
    },
  })
  assert.equal(calls, 2)
  assert.equal(retried.status, 'already-deleted')
  assert.deepEqual([...retried.removed].sort(), ['head', 'host-artifacts', 'state'])
  assert.deepEqual(retried.warnings, [])
  assert.equal(existsSync(statePath(fixture, state.taskId)), false)
  assert.equal(existsSync(headPath(fixture, state.taskId)), false)
  await assertDeletionCode(fixture.store.load(state.taskId), 'task-deleted')
})

test('tombstone retry preserves unsafe or mismatched state files and reports them instead of deleting', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  const record = await fixture.anchor.get(state.taskId)
  assert.ok(record)
  await fixture.anchor.retire(state.taskId, record, {
    version: 1,
    taskId: state.taskId,
    deletedFromSchemaVersion: record.schemaVersion,
    deletedFromRevision: record.revision,
    deletedFromStateHash: record.stateHash,
    deletionId: randomUUID(),
    deletedAt: later,
  })
  const sentinel = join(fixture.root, 'external-sentinel.txt')
  writeFileSync(sentinel, 'must survive')
  const original = statePath(fixture, state.taskId) + '.original'
  renameSync(statePath(fixture, state.taskId), original)
  linkSync(sentinel, statePath(fixture, state.taskId))

  const result = await fixture.store.deleteTask(deletionIntent(state.taskId, 0))
  assert.equal(result.status, 'already-deleted')
  assert.equal(result.removed.includes('state'), false)
  assert.equal(result.removed.includes('head'), false)
  const preservedState = result.preserved.filter((item) => item.item === state.taskId + '.json')
  assert.equal(preservedState.length, 1)
  assert.equal(preservedState[0]?.ownership, 'unverified')
  assert.equal(result.warnings.some((warning) => warning.includes('failed verification') && warning.includes('skipped')), true)
  assert.equal(existsSync(headPath(fixture, state.taskId)), true)
  assert.equal(readFileSync(sentinel, 'utf8'), 'must survive')
  assert.equal(lstatSync(statePath(fixture, state.taskId)).nlink, 2)
  assert.equal(existsSync(original), true)
})

test('deleteTask and diagnoseTaskDeletion fail closed on corrupt, legacy, missing-anchor and wrong-key tasks', async (t) => {
  await t.test('corrupt state', async (subtest) => {
    const fixture = makeFixture(subtest)
    const state = await createState(fixture)
    await fixture.store.save(state)
    writeFileSync(statePath(fixture, state.taskId), readFileSync(statePath(fixture, state.taskId), 'utf8') + ' ')
    const diagnostic = await fixture.store.diagnoseTaskDeletion(state.taskId, 0)
    assert.equal(diagnostic.status, 'unreadable')
    assert.equal(diagnostic.deletable, false)
    assert.equal(diagnostic.reasons.some((reason) => reason.code === 'state-unreadable'), true)
    await assertDeletionCode(fixture.store.deleteTask(deletionIntent(state.taskId, 0)), 'state-unreadable')
    assert.equal(existsSync(tombstonePath(fixture, state.taskId)), false)
    assert.equal(existsSync(statePath(fixture, state.taskId)), true)
  })

  await t.test('pending intent with invalid signature', async (subtest) => {
    const fixture = makeFixture(subtest)
    const state = await createState(fixture)
    await fixture.store.save(state)
    const base = await fixture.anchor.get(state.taskId)
    assert.ok(base)
    const { intent } = signedNextIntent(await fixture.store.load(state.taskId), base)
    const badSignature = intent.signature.slice(0, -1) + (intent.signature.endsWith('0') ? '1' : '0')
    writeFileSync(intentPath(fixture, state.taskId), JSON.stringify({ ...intent, signature: badSignature }, null, 2) + '\n')
    const diagnostic = await fixture.store.diagnoseTaskDeletion(state.taskId, 1)
    assert.equal(diagnostic.status, 'unreadable')
    assert.equal(diagnostic.deletable, false)
    assert.equal(diagnostic.reasons.some((reason) => reason.code === 'state-unreadable' && reason.message.includes('signature is invalid')), true)
    await assertDeletionCode(fixture.store.deleteTask(deletionIntent(state.taskId, 1)), 'state-unreadable')
    assert.equal(existsSync(tombstonePath(fixture, state.taskId)), false)
    assert.equal(existsSync(intentPath(fixture, state.taskId)), true)
    await assert.rejects(fixture.store.load(state.taskId), /signature is invalid/)
    rmSync(intentPath(fixture, state.taskId))
    assert.equal((await fixture.store.load(state.taskId)).revision, 0)
  })

  await t.test('legacy schema', async (subtest) => {
    const fixture = makeFixture(subtest)
    const taskId = 'agent_task_' + 'c'.repeat(24)
    await fixture.anchor.advance(taskId, { schemaVersion: 13, taskId, revision: 0, stateHash: sha256('legacy-state') })
    const diagnostic = await fixture.store.diagnoseTaskDeletion(taskId, 0)
    assert.equal(diagnostic.status, 'blocked')
    assert.equal(diagnostic.deletable, false)
    assert.equal(diagnostic.reasons[0]?.code, 'legacy-schema')
    await assertDeletionCode(fixture.store.deleteTask(deletionIntent(taskId, 0)), 'legacy-schema')
    assert.equal(existsSync(tombstonePath(fixture, taskId)), false)
    assert.equal((await fixture.anchor.get(taskId))?.schemaVersion, 13)
  })

  await t.test('missing anchor with orphan state files', async (subtest) => {
    const fixture = makeFixture(subtest)
    const state = await createState(fixture)
    await fixture.store.save(state)
    const memory = new MemoryAgentTaskStateAnchor()
    const orphanStore = new FileAgentTaskStateStore({ directory: fixture.stateDirectory, storageKey, anchor: memory })
    const diagnostic = await orphanStore.diagnoseTaskDeletion(state.taskId, 0)
    assert.equal(diagnostic.status, 'unreadable')
    assert.equal(diagnostic.reasons[0]?.code, 'missing-anchor')
    await assertDeletionCode(orphanStore.deleteTask(deletionIntent(state.taskId, 0)), 'unverifiable-state')
    assert.equal(existsSync(statePath(fixture, state.taskId)), true)
    assert.equal(existsSync(join(fixture.anchorDirectory, state.taskId + '.anchor.json')), true)
  })

  await t.test('wrong storage key', async (subtest) => {
    const fixture = makeFixture(subtest)
    const state = await createState(fixture)
    await fixture.store.save(state)
    const wrongStore = new FileAgentTaskStateStore({
      directory: fixture.stateDirectory,
      storageKey: 'wrong-storage-key-at-least-32-characters-long',
      anchor: fixture.anchor,
    })
    const diagnostic = await wrongStore.diagnoseTaskDeletion(state.taskId, 0)
    assert.equal(diagnostic.status, 'unreadable')
    assert.equal(diagnostic.deletable, false)
    await assertDeletionCode(wrongStore.deleteTask(deletionIntent(state.taskId, 0)), 'state-unreadable')
    assert.equal(existsSync(tombstonePath(fixture, state.taskId)), false)
    assert.equal(existsSync(statePath(fixture, state.taskId)), true)
    assert.equal((await fixture.store.load(state.taskId)).revision, 0)
  })

  await t.test('not found', async (subtest) => {
    const fixture = makeFixture(subtest)
    const taskId = 'agent_task_' + 'd'.repeat(24)
    const diagnostic = await fixture.store.diagnoseTaskDeletion(taskId, 0)
    assert.equal(diagnostic.status, 'not-found')
    await assertDeletionCode(fixture.store.deleteTask(deletionIntent(taskId, 0)), 'task-not-found')
    assert.equal(existsSync(tombstonePath(fixture, taskId)), false)
  })
})

test('file and memory anchors persist tombstones, reject conflicts and corrupt tombstone records fail closed', async (t) => {
  const fixture = makeFixture(t)
  const state = await createState(fixture)
  await fixture.store.save(state)
  const record = await fixture.anchor.get(state.taskId)
  assert.ok(record)
  const tombstone: AgentTaskDeletionTombstone = {
    version: 1,
    taskId: state.taskId,
    deletedFromSchemaVersion: record.schemaVersion,
    deletedFromRevision: record.revision,
    deletedFromStateHash: record.stateHash,
    deletionId: randomUUID(),
    deletedAt: later,
  }
  await fixture.anchor.retire(state.taskId, record, tombstone)
  assert.deepEqual(await fixture.anchor.getTombstone(state.taskId), tombstone)
  assert.deepEqual(await fixture.anchor.get(state.taskId), agentTaskDeletionHighWaterRecord(tombstone))
  // Retrying retire with a different deletionId for the same target is idempotent.
  const retried = await fixture.anchor.retire(state.taskId, record, { ...tombstone, deletionId: randomUUID() })
  assert.equal(retried.deletionId, tombstone.deletionId)
  await assert.rejects(fixture.anchor.retire(state.taskId, { ...record, revision: 1 }, {
    ...tombstone,
    deletedFromRevision: 1,
    deletionId: randomUUID(),
  }), /does not match the expected anchor record|conflicts|changed/)
  const coldAnchor = new FileAgentTaskStateAnchor({ directory: fixture.anchorDirectory })
  try {
    assert.deepEqual(await coldAnchor.getTombstone(state.taskId), tombstone)
    await assertDeletionCode(coldAnchor.advance(state.taskId, { ...record, revision: 1, stateHash: sha256('x') }), 'task-deleted')
  } finally {
    coldAnchor.close()
  }

  const path = tombstonePath(fixture, state.taskId)
  writeFileSync(path, '{corrupt-tombstone')
  const corruptAnchor = new FileAgentTaskStateAnchor({ directory: fixture.anchorDirectory })
  try {
    await assert.rejects(corruptAnchor.getTombstone(state.taskId), /corrupt/)
    const corruptStore = new FileAgentTaskStateStore({ directory: fixture.stateDirectory, storageKey, anchor: corruptAnchor })
    await assertDeletionCode(corruptStore.load(state.taskId), 'tombstone-unreadable')
    const diagnostic = await corruptStore.diagnoseTaskDeletion(state.taskId, 0)
    assert.equal(diagnostic.status, 'unreadable')
    assert.equal(diagnostic.reasons[0]?.code, 'tombstone-unreadable')
  } finally {
    corruptAnchor.close()
  }

  const memory = new MemoryAgentTaskStateAnchor()
  const memoryTaskId = 'agent_task_' + 'e'.repeat(24)
  const memoryRecord: AgentTaskStateAnchorRecord = { schemaVersion: AGENT_TASK_SCHEMA_VERSION, taskId: memoryTaskId, revision: 0, stateHash: sha256('memory') }
  await memory.advance(memoryTaskId, memoryRecord)
  const memoryTombstone: AgentTaskDeletionTombstone = { ...tombstone, taskId: memoryTaskId, deletedFromStateHash: memoryRecord.stateHash }
  await memory.retire(memoryTaskId, memoryRecord, memoryTombstone)
  assert.deepEqual(await memory.getTombstone(memoryTaskId), memoryTombstone)
  assert.deepEqual(await memory.get(memoryTaskId), agentTaskDeletionHighWaterRecord(memoryTombstone))
  await assert.rejects(memory.advance(memoryTaskId, { ...memoryRecord, revision: 1, stateHash: sha256('next') }), /permanently deleted/)
})

test('deleteTask rejects an anchor without tombstone support before touching state', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-task-delete-no-tombstone-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const sourcePath = join(root, 'source.png')
  writeFileSync(sourcePath, sourceBytes)
  const state = await createAgentTaskState({
    sourceImages: [{ id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }],
    now,
    storageKey,
  })
  const memory = new MemoryAgentTaskStateAnchor()
  const limitedAnchor = {
    get: (taskId: string) => memory.get(taskId),
    advance: (taskId: string, record: AgentTaskStateAnchorRecord) => memory.advance(taskId, record),
  }
  const store = new FileAgentTaskStateStore({ directory: join(root, 'state'), storageKey, anchor: limitedAnchor })
  await store.save(state)
  await assertDeletionCode(store.deleteTask(deletionIntent(state.taskId, 0)), 'unsupported-anchor')
  const diagnostic = await store.diagnoseTaskDeletion(state.taskId, 0)
  assert.equal(diagnostic.status, 'blocked')
  assert.equal(diagnostic.reasons[0]?.code, 'anchor-unsupported')
  assert.equal((await store.load(state.taskId)).revision, 0)
})
