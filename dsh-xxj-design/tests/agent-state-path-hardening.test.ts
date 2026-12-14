import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, lstatSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_TASK_SCHEMA_VERSION, createAgentTaskState, transitionAgentTask } from '../src/agent/interaction.ts'
import { FileAgentTaskStateAnchor } from '../src/agent/fileAgentTaskStateAnchor.ts'
import { FileAgentTaskStateStore } from '../src/agent/taskStateStore.ts'
import { sha256 } from '../src/core/hash.ts'

const storageKey = 'state-path-hardening-storage-key-at-least-32-chars'
const sourceBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAsTAAALEwEAmpwYAAAARElEQVR4nGP4SmPAMGoBITAaRIM4iBQUVUhCX0ctUBwNInQwmopgYDSjKYwWFYpDtzSlFmCgmkk4wKgFBMFoEH0lFEQAW3ECiKvpOVwAAAAASUVORK5CYII=', 'base64')

function taskState(root: string) {
  const sourcePath = join(root, 'source.png')
  writeFileSync(sourcePath, sourceBytes)
  return createAgentTaskState({
    sourceImages: [{ id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }],
    now: '2026-12-05T00:00:00.000Z',
    storageKey,
  })
}

function removeDirectoryLink(path: string): void {
  if (process.platform === 'win32') rmdirSync(path)
  else unlinkSync(path)
}

function requireDirectoryLinks(t: test.TestContext): void {
  const probe = mkdtempSync(join(tmpdir(), 'dsh-state-link-probe-'))
  try {
    try { symlinkSync(probe, probe + '-link', process.platform === 'win32' ? 'junction' : 'dir') }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES') { t.skip('directory links are unavailable'); return }
      throw error
    }
  } finally {
    if (existsSync(probe + '-link')) removeDirectoryLink(probe + '-link')
    rmSync(probe, { recursive: true, force: true })
  }
}

function replaceRootWithLink(directory: string, container: string): { moved: string; external: string } {
  const moved = directory + '.moved'
  const external = directory + '.external'
  renameSync(directory, moved)
  mkdirSync(external)
  symlinkSync(external, directory, process.platform === 'win32' ? 'junction' : 'dir')
  return { moved, external }
}

function cleanupReplacedRoot(directory: string, moved: string, external: string, container: string): void {
  if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) removeDirectoryLink(directory)
  if (existsSync(moved)) rmSync(moved, { recursive: true, force: true })
  if (existsSync(external)) rmSync(external, { recursive: true, force: true })
  if (existsSync(container)) rmSync(container, { recursive: true, force: true })
}

class LeaseReplacingStore extends FileAgentTaskStateStore {
  replaced = false
  private readonly replace: () => void
  constructor(directory: string, anchor: FileAgentTaskStateAnchor, replace: () => void) {
    super({ directory, storageKey, anchor, lockTimeoutMs: 0 })
    this.replace = replace
  }
  protected override onLeaseAcquired(): void {
    if (this.replaced) return
    this.replaced = true
    this.replace()
  }
}

class CommitReplacingStore extends FileAgentTaskStateStore {
  replaced = false
  private readonly replace: (intent: string) => void
  constructor(directory: string, anchor: FileAgentTaskStateAnchor, replace: (intent: string) => void) {
    super({ directory, storageKey, anchor, lockTimeoutMs: 0 })
    this.replace = replace
  }
  protected override onCommitFileWritten(path: string): void {
    if (this.replaced || !path.endsWith('.intent.json')) return
    this.replaced = true
    this.replace(path)
  }
}

class IntentReplacingStore extends FileAgentTaskStateStore {
  replaced = false
  private readonly replace: (intent: string) => void
  constructor(directory: string, anchor: FileAgentTaskStateAnchor, replace: (intent: string) => void) {
    super({ directory, storageKey, anchor, lockTimeoutMs: 0 })
    this.replace = replace
  }
  protected override onCommitFileWritten(path: string): void {
    if (this.replaced || !path.endsWith('.intent.json')) return
    this.replaced = true
    this.replace(path)
  }
}

class BeforeWriteReplacingAnchor extends FileAgentTaskStateAnchor {
  private readonly replace: (path: string) => void
  constructor(directory: string, replace: (path: string) => void) {
    super({ directory, lockTimeoutMs: 0 })
    this.replace = replace
  }
  protected override onBeforeAtomicRecordWrite(path: string): void { this.replace(path) }
}

class BeforeRenameReplacingAnchor extends FileAgentTaskStateAnchor {
  private readonly replace: (temporary: string) => void
  constructor(directory: string, replace: (temporary: string) => void) {
    super({ directory, lockTimeoutMs: 0 })
    this.replace = replace
  }
  protected override onBeforeRecordRename(temporary: string): void { this.replace(temporary) }
}

test('state store revalidates the root immediately after lease acquisition before creating database files outside it', async (t) => {
  requireDirectoryLinks(t)
  const container = mkdtempSync(join(tmpdir(), 'dsh-state-lease-root-'))
  const directory = join(container, 'state')
  const anchor = new FileAgentTaskStateAnchor({ directory: join(container, 'anchor'), lockTimeoutMs: 0 })
  let moved = ''
  let external = ''
  t.after(() => {
    anchor.close()
    cleanupReplacedRoot(directory, moved, external, container)
  })
  const state = await taskState(container)
  const store = new LeaseReplacingStore(directory, anchor, () => {
    const replaced = replaceRootWithLink(directory, container)
    moved = replaced.moved
    external = replaced.external
  })

  await assert.rejects(store.save(state), /symbolic link|identity changed/)
  assert.deepEqual(readdirSync(external), [], 'no database or task files may be written through the replacement link')
  assert.equal(existsSync(join(moved, 'task-state-locks.sqlite')), true)
})

test('state store revalidates the complete parent chain after an ancestor is replaced with a junction', async (t) => {
  requireDirectoryLinks(t)
  const container = mkdtempSync(join(tmpdir(), 'dsh-state-ancestor-root-'))
  const parent = join(container, 'parent')
  const directory = join(parent, 'state')
  const anchor = new FileAgentTaskStateAnchor({ directory: join(container, 'anchor'), lockTimeoutMs: 0 })
  const moved = parent + '.moved'
  const external = parent + '.external'
  t.after(() => { anchor.close(); cleanupReplacedRoot(parent, moved, external, container) })
  const state = await taskState(container)
  const store = new LeaseReplacingStore(directory, anchor, () => {
    renameSync(parent, moved)
    mkdirSync(external)
    symlinkSync(external, parent, process.platform === 'win32' ? 'junction' : 'dir')
  })

  await assert.rejects(store.save(state), /symbolic link|identity changed|ENOENT/)
  assert.deepEqual(readdirSync(external), [], 'no state directory or database may be created through the replacement ancestor')
})

test('state store rejects a real directory identity swap after lease acquisition', async (t) => {
  const container = mkdtempSync(join(tmpdir(), 'dsh-state-directory-identity-'))
  const directory = join(container, 'state')
  const anchor = new FileAgentTaskStateAnchor({ directory: join(container, 'anchor'), lockTimeoutMs: 0 })
  const moved = directory + '.moved'
  t.after(() => { anchor.close(); cleanupReplacedRoot(directory, moved, directory, container) })
  const state = await taskState(container)
  const store = new LeaseReplacingStore(directory, anchor, () => {
    renameSync(directory, moved)
    mkdirSync(directory)
  })

  await assert.rejects(store.save(state), /identity changed/)
  assert.deepEqual(readdirSync(directory), [], 'the replacement directory must remain untouched')
})

test('state store rejects a hard-linked state destination installed after the intent was staged', async (t) => {
  const container = mkdtempSync(join(tmpdir(), 'dsh-state-destination-hardlink-'))
  const directory = join(container, 'state')
  const anchor = new FileAgentTaskStateAnchor({ directory: join(container, 'anchor'), lockTimeoutMs: 0 })
  t.after(() => { anchor.close(); rmSync(container, { recursive: true, force: true }) })
  const state = await taskState(container)
  await new FileAgentTaskStateStore({ directory, storageKey, anchor, lockTimeoutMs: 0 }).save(state)
  const sentinel = join(container, 'external-state-sentinel')
  writeFileSync(sentinel, 'external state must survive')
  const statePath = join(directory, state.taskId + '.json')
  const store = new CommitReplacingStore(directory, anchor, (intent) => {
    renameSync(statePath, statePath + '.original')
    linkSync(sentinel, statePath)
  })
  await assert.rejects(store.save(state), /regular single-link file/)
  assert.equal(readFileSync(sentinel, 'utf8'), 'external state must survive')
  assert.equal(lstatSync(statePath).nlink, 2)
  assert.equal(existsSync(statePath + '.original'), true)
})

test('state store refuses to clean up a hard-linked replacement intent after staging', async (t) => {
  const container = mkdtempSync(join(tmpdir(), 'dsh-state-intent-hardlink-'))
  const directory = join(container, 'state')
  const anchor = new FileAgentTaskStateAnchor({ directory: join(container, 'anchor'), lockTimeoutMs: 0 })
  t.after(() => { anchor.close(); rmSync(container, { recursive: true, force: true }) })
  const state = await taskState(container)
  await new FileAgentTaskStateStore({ directory, storageKey, anchor, lockTimeoutMs: 0 }).save(state)
  const sentinel = join(container, 'external-intent-sentinel')
  writeFileSync(sentinel, 'external intent must survive')
  const store = new IntentReplacingStore(directory, anchor, (intent) => {
    renameSync(intent, intent + '.staged')
    linkSync(sentinel, intent)
  })

  await assert.rejects(store.save(state), /regular single-link file|changed while it was being written/)
  assert.equal(readFileSync(sentinel, 'utf8'), 'external intent must survive')
  assert.equal(lstatSync(join(directory, state.taskId + '.intent.json')).nlink, 2)
  assert.equal(existsSync(join(directory, state.taskId + '.intent.json.staged')), true)
})

test('file anchor rejects a hard-linked record destination before preparing an atomic record', async (t) => {
  const container = mkdtempSync(join(tmpdir(), 'dsh-anchor-destination-hardlink-'))
  const directory = join(container, 'anchor')
  const taskId = 'agent_task_0123456789abcdef01234567'
  const record = { schemaVersion: AGENT_TASK_SCHEMA_VERSION, taskId, revision: 0, stateHash: sha256('anchor-zero') }
  const anchor = new FileAgentTaskStateAnchor({ directory, lockTimeoutMs: 0 })
  await anchor.advance(taskId, record)
  anchor.close()
  const sentinel = join(container, 'external-anchor-destination-sentinel')
  writeFileSync(sentinel, 'external destination must survive')
  const recordPath = join(directory, taskId + '.anchor.json')
  const replacing = new BeforeWriteReplacingAnchor(directory, (path) => {
    assert.equal(path, recordPath)
    renameSync(path, path + '.original')
    linkSync(sentinel, path)
  })
  t.after(() => { replacing.close(); anchor.close(); rmSync(container, { recursive: true, force: true }) })

  await assert.rejects(replacing.advance(taskId, { ...record, revision: 1, stateHash: sha256('anchor-one') }), /regular single-link file/)
  assert.equal(readFileSync(sentinel, 'utf8'), 'external destination must survive')
  assert.equal(lstatSync(recordPath).nlink, 2)
  assert.equal(existsSync(recordPath + '.original'), true)
})

test('file anchor rejects a hard-linked temporary record replacement before renaming', async (t) => {
  const container = mkdtempSync(join(tmpdir(), 'dsh-anchor-temp-hardlink-'))
  const directory = join(container, 'anchor')
  const taskId = 'agent_task_0123456789abcdef01234567'
  const record = { schemaVersion: AGENT_TASK_SCHEMA_VERSION, taskId, revision: 0, stateHash: sha256('anchor-zero') }
  const anchor = new FileAgentTaskStateAnchor({ directory, lockTimeoutMs: 0 })
  await anchor.advance(taskId, record)
  anchor.close()
  const sentinel = join(container, 'external-anchor-sentinel')
  writeFileSync(sentinel, 'external anchor must survive')
  const replacing = new BeforeRenameReplacingAnchor(directory, (temporary) => {
    renameSync(temporary, temporary + '.staged')
    linkSync(sentinel, temporary)
  })
  t.after(() => { replacing.close(); anchor.close(); rmSync(container, { recursive: true, force: true }) })

  await assert.rejects(replacing.advance(taskId, { ...record, revision: 1, stateHash: sha256('anchor-one') }), /regular single-link file/)
  assert.equal(readFileSync(sentinel, 'utf8'), 'external anchor must survive')
  assert.equal(JSON.parse(readFileSync(join(directory, taskId + '.anchor.json'), 'utf8')).revision, 0)
})

class IntentCrashAfterStageStore extends FileAgentTaskStateStore {
  protected override onCommitFileWritten(path: string): void {
    if (path.endsWith('.intent.json')) throw new Error('simulated crash after intent staging')
  }
}

test('an invalid intent key leaves pending evidence untouched for a later correct-key recovery', async (t) => {
  const container = mkdtempSync(join(tmpdir(), 'dsh-state-intent-wrong-key-'))
  const directory = join(container, 'state')
  const anchor = new FileAgentTaskStateAnchor({ directory: join(container, 'anchor'), lockTimeoutMs: 0 })
  t.after(() => { anchor.close(); rmSync(container, { recursive: true, force: true }) })
  const original = await taskState(container)
  const committed = new FileAgentTaskStateStore({ directory, storageKey, anchor, lockTimeoutMs: 0 })
  await committed.save(original)
  const next = transitionAgentTask(original, { type: 'failed', code: 'test', message: 'pending recovery' }, '2026-12-05T00:01:00.000Z', { storageKey })
  const crashing = new IntentCrashAfterStageStore({ directory, storageKey, anchor, lockTimeoutMs: 0 })
  await assert.rejects(crashing.save(next), /simulated crash after intent staging/)

  const taskFiles = [
    join(directory, original.taskId + '.intent.json'),
    join(directory, original.taskId + '.json'),
    join(directory, original.taskId + '.head.json'),
    join(join(container, 'anchor'), original.taskId + '.anchor.json'),
  ]
  const beforeWrongKey = taskFiles.map((path) => readFileSync(path))
  const wrongKeyStore = new FileAgentTaskStateStore({ directory, storageKey: 'incorrect-storage-key-that-is-long-enough', anchor, lockTimeoutMs: 0 })
  await assert.rejects(wrongKeyStore.load(original.taskId), /signature is invalid/)
  assert.deepEqual(taskFiles.map((path) => readFileSync(path)), beforeWrongKey)
  assert.equal(readdirSync(directory).some((name) => name.includes('.corrupt.')), false)

  const recovered = await new FileAgentTaskStateStore({ directory, storageKey, anchor, lockTimeoutMs: 0 }).load(original.taskId)
  assert.equal(recovered.revision, next.revision)
  assert.deepEqual(recovered.transitions, next.transitions)
  assert.equal(existsSync(taskFiles[0]!), false)
  assert.equal(readFileSync(taskFiles[1]!, 'utf8'), JSON.stringify(recovered, null, 2) + '\n')
})
