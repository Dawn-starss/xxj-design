import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, basename } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import {
  ensureNativeTaskProvenance,
  loadNativeImageReference,
  loadNativeImageProvenance,
  saveNativeImageProvenance,
  verifyNativeTaskProvenance,
} from '../native-attachment-intake.js'
import { createNativeSessionSourceImageTools } from '../native-session-tools.js'

const sharp = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'dsh-xxj-design', 'package.json'))('sharp')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const taskId = 'agent_task_' + 'a'.repeat(24)

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'native-provenance-recovery-'))
  const stateDirectory = join(root, 'state')
  await mkdir(stateDirectory)
  t.after(() => rm(root, { recursive: true, force: true }))
  const bytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#123456' } }).png().toBuffer()
  const hash = sha256(bytes)
  const reference = (id, overrides = {}) => ({
    id,
    attachmentId: 'sha256:' + hash,
    sourceHash: hash,
    mediaType: 'image/png',
    bytes: bytes.length,
    width: 8,
    height: 6,
    ...overrides,
  })
  return { root, stateDirectory, bytes, hash, reference }
}

test('provenance retries are idempotent and can recover a task with missing or partial proof', async (t) => {
  const f = await fixture(t)
  const firstRef = f.reference('source-one')
  const secondRef = f.reference('source-two', { sourceHash: 'b'.repeat(64), attachmentId: 'sha256:' + 'b'.repeat(64) })
  const firstPath = await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [firstRef] })
  const retryPath = await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [firstRef] })
  assert.equal(retryPath, firstPath, 'an exact retry should reuse the existing proof')

  await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [secondRef] })
  const partialProofRetry = await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [firstRef, secondRef] })
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).includes(basename(partialProofRetry)), true)
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).length, 2, 'a complete retry must reuse references already distributed across partial proofs')
  assert.deepEqual(await loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId, sourceHash: f.hash }), {
    attachmentId: firstRef.attachmentId,
    sha256: firstRef.sourceHash,
    mediaType: firstRef.mediaType,
    bytes: firstRef.bytes,
    width: firstRef.width,
    height: firstRef.height,
  })
  assert.deepEqual(await loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId, sourceHash: secondRef.sourceHash }), {
    attachmentId: secondRef.attachmentId,
    sha256: secondRef.sourceHash,
    mediaType: secondRef.mediaType,
    bytes: secondRef.bytes,
    width: secondRef.width,
    height: secondRef.height,
  })
})

test('same-hash duplicate source ids are accepted only when their verified metadata agrees', async (t) => {
  const f = await fixture(t)
  const first = f.reference('source-one')
  const duplicate = f.reference('source-two')
  await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [first, duplicate] })
  assert.deepEqual(await loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId, sourceHash: f.hash }), {
    attachmentId: first.attachmentId,
    sha256: first.sourceHash,
    mediaType: first.mediaType,
    bytes: first.bytes,
    width: first.width,
    height: first.height,
  })
  await assert.rejects(
    saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [f.reference('source-three', { width: 9 })] }),
    { code: 'CONFLICT' },
  )
})

test('ensureNativeTaskProvenance persists and verifies missing proof, verifies state mapping and stays session-bound', async (t) => {
  const f = await fixture(t)
  const ref = f.reference('source-one')
  const sourceImages = [{ id: ref.id, path: join(f.root, 'copy.png'), hash: ref.sourceHash }]

  await assert.rejects(
    verifyNativeTaskProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [ref] }),
    { code: 'NOT_FOUND' },
  )
  await assert.rejects(
    ensureNativeTaskProvenance({
      stateDirectory: f.stateDirectory,
      taskId,
      sessionId: 'session-a',
      references: [ref],
      sourceImages: [{ id: ref.id, path: sourceImages[0].path, hash: 'c'.repeat(64) }],
    }),
    { code: 'CONFLICT', message: /do not match/ },
  )
  assert.deepEqual(await readdir(f.stateDirectory), [], 'mismatched source images must fail before writing proof')

  const ensured = await ensureNativeTaskProvenance({
    stateDirectory: f.stateDirectory,
    taskId,
    sessionId: 'session-a',
    references: [ref],
    sourceImages,
  })
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).length, 1)
  const verified = await verifyNativeTaskProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [ref] })
  assert.deepEqual(verified.provenancePaths, [ensured.provenancePath])

  const retried = await ensureNativeTaskProvenance({
    stateDirectory: f.stateDirectory,
    taskId,
    sessionId: 'session-a',
    references: [ref],
    sourceImages,
  })
  assert.equal(retried.provenancePath, ensured.provenancePath)
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).length, 1, 'exact retries must not duplicate proof files')
  await assert.rejects(
    verifyNativeTaskProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-b', references: [ref] }),
    { code: 'CONFLICT' },
  )
  await assert.rejects(
    ensureNativeTaskProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-b', references: [ref], sourceImages }),
    { code: 'CONFLICT' },
  )
  await assert.rejects(
    ensureNativeTaskProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [ref], sourceImages: [{ id: 'extra', hash: ref.sourceHash }] }),
    { code: 'CONFLICT' },
  )
})

test('concurrent retries deduplicate proof and recover partial proof after a corrupt blocker is removed', async (t) => {
  const f = await fixture(t)
  const firstRef = f.reference('source-one')
  const secondRef = f.reference('source-two', { sourceHash: 'b'.repeat(64), attachmentId: 'sha256:' + 'b'.repeat(64) })
  const [firstPath, secondPath] = await Promise.all([
    saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [firstRef] }),
    saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [firstRef] }),
  ])
  assert.equal(firstPath, secondPath)
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).length, 1)

  await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [secondRef] })
  const repaired = await ensureNativeTaskProvenance({
    stateDirectory: f.stateDirectory,
    taskId,
    sessionId: 'session-a',
    references: [firstRef, secondRef],
  })
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).length, 2)
  const verified = await verifyNativeTaskProvenance({
    stateDirectory: f.stateDirectory,
    taskId,
    sessionId: 'session-a',
    references: [firstRef, secondRef],
  })
  assert.equal(verified.references.length, 2)
  assert.equal(verified.provenancePaths.length, 2)
  assert.equal(verified.provenancePaths.includes(repaired.provenancePath), true)

  const provenanceDirectory = join(f.stateDirectory, 'session-source-provenance')
  const blocker = join(provenanceDirectory, taskId + '-blocked.json')
  const before = (await readdir(provenanceDirectory)).map((name) => join(provenanceDirectory, name))
  await writeFile(blocker, '{invalid provenance')
  await assert.rejects(
    ensureNativeTaskProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [firstRef] }),
    SyntaxError,
  )
  await rm(blocker)
  const afterRepair = await ensureNativeTaskProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [firstRef, secondRef] })
  assert.equal(before.includes(afterRepair.provenancePath), true)
})

test('same-payload conflicting metadata and mismatched provenance file names are rejected before write or load', async (t) => {
  const f = await fixture(t)
  const ref = f.reference('source-one')
  await assert.rejects(
    saveNativeImageProvenance({
      stateDirectory: f.stateDirectory,
      taskId,
      sessionId: 'session-a',
      references: [ref, { ...ref, id: 'source-two', width: 9 }],
    }),
    { code: 'CONFLICT', message: /conflicting image metadata/ },
  )
  assert.deepEqual(await readdir(f.stateDirectory), [], 'invalid payload must be rejected before creating provenance files')

  const path = await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [ref] })
  const importId = basename(path, '.json')
  const parsed = JSON.parse(await import('node:fs/promises').then(({ readFile }) => readFile(path, 'utf8')))
  await writeFile(path, JSON.stringify({ ...parsed, importId: 'native-renamed-proof' }))
  await assert.rejects(
    loadNativeImageProvenance({ stateDirectory: f.stateDirectory, importId }),
    { code: 'CONFLICT', message: /does not match its file name/ },
  )
  await assert.rejects(
    loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId, sourceHash: f.hash }),
    { code: 'CONFLICT', message: /does not match its file name/ },
  )
})

test('cross-process task provenance writes are serialized and produce one proof', async (t) => {
  const f = await fixture(t)
  const ref = f.reference('source-one')
  const moduleUrl = pathToFileURL(fileURLToPath(new URL('../native-attachment-intake.js', import.meta.url))).href
  const script = [
    "import { saveNativeImageProvenance } from " + JSON.stringify(moduleUrl),
    "const result = await saveNativeImageProvenance({ stateDirectory: process.env.STATE_DIR, taskId: process.env.TASK_ID, sessionId: 'session-a', references: JSON.parse(process.env.REFS) })",
    "process.stdout.write(JSON.stringify({ path: result }))",
  ].join('\n')
  const env = { ...process.env, STATE_DIR: f.stateDirectory, TASK_ID: taskId, REFS: JSON.stringify([ref]) }
  const exec = promisify(execFile)
  const run = () => exec(process.execPath, ['--input-type=module', '-e', script], { env, cwd: dirname(f.stateDirectory) })
  const [first, second] = await Promise.all([run(), run()])
  const firstPath = JSON.parse(first.stdout).path
  const secondPath = JSON.parse(second.stdout).path
  assert.equal(firstPath, secondPath)
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).filter((name) => name.endsWith('.json')).length, 1)
  assert.equal((await verifyNativeTaskProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [ref] })).references.length, 1)
})

test('cross-process writers for different sessions conflict atomically', async (t) => {
  const f = await fixture(t)
  const ref = f.reference('source-one')
  const moduleUrl = pathToFileURL(fileURLToPath(new URL('../native-attachment-intake.js', import.meta.url))).href
  const script = [
    "import { saveNativeImageProvenance } from " + JSON.stringify(moduleUrl),
    "try {",
    "  const path = await saveNativeImageProvenance({ stateDirectory: process.env.STATE_DIR, taskId: process.env.TASK_ID, sessionId: process.env.SESSION_ID, references: JSON.parse(process.env.REFS) })",
    "  process.stdout.write(JSON.stringify({ ok: true, path }))",
    "} catch (error) {",
    "  process.stdout.write(JSON.stringify({ ok: false, code: error?.code, message: error?.message }))",
    "}",
  ].join('\n')
  const exec = promisify(execFile)
  const run = (sessionId) => exec(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, STATE_DIR: f.stateDirectory, TASK_ID: taskId, SESSION_ID: sessionId, REFS: JSON.stringify([ref]) },
    cwd: dirname(f.stateDirectory),
  })
  const [left, right] = await Promise.all([run('session-a'), run('session-b')])
  const results = [JSON.parse(left.stdout), JSON.parse(right.stdout)]
  assert.equal(results.filter((result) => result.ok).length, 1)
  assert.equal(results.filter((result) => !result.ok && result.code === 'CONFLICT').length, 1)
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).filter((name) => name.endsWith('.json')).length, 1)
})

test('provenance writes wait out a held SQLite writer, honor abort, and reject a corrupt lock database', async (t) => {
  const f = await fixture(t)
  const ref = f.reference('source-one')
  const dbPath = join(f.stateDirectory, '.native-provenance-locks.sqlite')
  const holder = new DatabaseSync(dbPath, { timeout: 0 })
  holder.exec('PRAGMA busy_timeout = 0')
  holder.exec('BEGIN IMMEDIATE')
  holder.exec('CREATE TABLE IF NOT EXISTS test_holder (id INTEGER)')
  let settled = false
  let writeResult
  let writeError
  const pending = saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [ref] })
    .then((path) => { writeResult = path }, (error) => { writeError = error })
    .finally(() => { settled = true })
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(settled, false, 'writer must wait while the SQLite write transaction is held')
  holder.exec('COMMIT')
  holder.close()
  await pending
  assert.equal(writeError, undefined)
  assert.match(writeResult, /session-source-provenance[/\\]agent_task_/)
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).filter((name) => name.endsWith('.json')).length, 1)

  const blockedDirectory = join(f.root, 'aborted-state')
  await mkdir(blockedDirectory)
  const abortDb = new DatabaseSync(join(blockedDirectory, '.native-provenance-locks.sqlite'), { timeout: 0 })
  abortDb.exec('PRAGMA busy_timeout = 0')
  abortDb.exec('BEGIN IMMEDIATE')
  abortDb.exec('CREATE TABLE IF NOT EXISTS test_holder (id INTEGER)')
  const controller = new AbortController()
  let abortError
  const aborted = saveNativeImageProvenance({
    stateDirectory: blockedDirectory,
    taskId,
    sessionId: 'session-a',
    references: [ref],
    signal: controller.signal,
  }).then(() => undefined, (error) => { abortError = error })
  await new Promise((resolve) => setTimeout(resolve, 100))
  controller.abort()
  await aborted
  assert.equal(abortError?.name, 'AbortError')
  abortDb.exec('ROLLBACK')
  abortDb.close()

  const corruptDirectory = join(f.root, 'corrupt-state')
  await mkdir(corruptDirectory)
  const corruptPath = join(corruptDirectory, '.native-provenance-locks.sqlite')
  await writeFile(corruptPath, 'not a sqlite database')
  await assert.rejects(
    saveNativeImageProvenance({ stateDirectory: corruptDirectory, taskId, sessionId: 'session-a', references: [ref] }),
    /not a database|SQLITE_NOTADB/i,
  )
  await rm(corruptPath)
  const repaired = await saveNativeImageProvenance({ stateDirectory: corruptDirectory, taskId, sessionId: 'session-a', references: [ref] })
  assert.match(repaired, /session-source-provenance[/\\]agent_task_/)
})

test('provenance lock database rejects hard-linked sidecars and detects database replacement during the transaction', async (t) => {
  const f = await fixture(t)
  const ref = f.reference('source-one')
  const databasePath = join(f.stateDirectory, '.native-provenance-locks.sqlite')
  const target = join(f.root, 'sidecar-target')
  await writeFile(target, 'sidecar')
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const sidecar = databasePath + suffix
    await link(target, sidecar)
    await assert.rejects(
      saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [ref] }),
      { code: 'PATH_REFUSED', message: /single-link/ },
    )
    await rm(sidecar, { force: true })
  }
  assert.deepEqual(await readdir(f.stateDirectory), [], 'sidecar rejection must happen before creating the lock database')

  await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [ref] })
  const holder = new DatabaseSync(databasePath, { timeout: 0 })
  holder.exec('PRAGMA busy_timeout = 0')
  holder.exec('BEGIN IMMEDIATE')
  // The writer reservation is sufficient for the transaction-phase identity check.
  let replacementError
  const pending = saveNativeImageProvenance({
    stateDirectory: f.stateDirectory,
    taskId,
    sessionId: 'session-a',
    references: [f.reference('source-two', { sourceHash: 'b'.repeat(64), attachmentId: 'sha256:' + 'b'.repeat(64) })],
  }).then(() => undefined, (error) => { replacementError = error })
  await new Promise((resolve) => setTimeout(resolve, 300))
  if (process.platform === 'win32') {
    // Windows keeps the open SQLite file busy against rename; use a freshly
    // planted hard-linked sidecar to exercise the transaction-phase recheck.
    await link(target, databasePath + '-wal')
  } else {
    await rename(databasePath, databasePath + '.moved')
    await writeFile(databasePath, Buffer.alloc(0))
  }
  // No changes were made by the holder. Rollback releases the reservation even
  // when the waiting connection retains a shared lock after SQLITE_BUSY.
  holder.exec('ROLLBACK')
  holder.close()
  await pending
  if (process.platform === 'win32') {
    assert.equal(replacementError?.code, 'PATH_REFUSED')
    assert.match(replacementError.message, /single-link/)
  } else {
    assert.equal(replacementError?.code, 'CONFLICT')
    assert.match(replacementError.message, /lock database changed/)
  }
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).filter((name) => name.endsWith('.json')).length, 1)
})

test('Windows path case aliases share one provenance queue', async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows path aliases are only meaningful on win32'); return }
  const f = await fixture(t)
  const ref = f.reference('source-one')
  const upper = f.stateDirectory.toUpperCase()
  const lower = f.stateDirectory.toLowerCase()
  assert.notEqual(upper, lower)
  const [firstPath, secondPath] = await Promise.all([
    saveNativeImageProvenance({ stateDirectory: upper, taskId, sessionId: 'session-a', references: [ref] }),
    saveNativeImageProvenance({ stateDirectory: lower, taskId, sessionId: 'session-a', references: [ref] }),
  ])
  assert.equal(firstPath.toLowerCase(), secondPath.toLowerCase())
  const files = (await readdir(join(f.stateDirectory, 'session-source-provenance'))).filter((name) => name.endsWith('.json'))
  assert.equal(files.length, 1)
})

test('task provenance rejects another session and the source-image tool checks current session identity', async (t) => {
  const f = await fixture(t)
  const ref = f.reference('source-one')
  await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [ref] })
  await assert.rejects(
    saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-b', references: [ref] }),
    { code: 'CONFLICT' },
  )

  const store = { async load() { return { taskId, revision: 2, phase: 'analysis', sourceImages: [{ id: ref.id, hash: ref.sourceHash }] } } }
  const attachments = { async imageHostPath() { throw new Error('wrong session must be rejected before attachment resolution') } }
  const tool = createNativeSessionSourceImageTools({ store, stateDirectory: f.stateDirectory, attachments }).getAgentSourceImages
  await assert.rejects(
    tool.execute({ taskId, expectedRevision: 2 }, { agent: { session: { id: 'session-b' } } }),
    { code: 'CONFLICT' },
  )
})
