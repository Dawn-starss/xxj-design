import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import {
  FileAgentTaskStateAnchor,
  FileAgentTaskStateStore,
  createAgentDirectoryCleanupToken,
  createAgentTaskState,
  sha256,
  signCanonicalPayload,
} from 'dsh-xxj-design'
import { createAgentHostTools, registerHostTools } from '../host.js'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
const storageKey = 'host-task-deletion-storage-key-at-least-32-chars'

function confirmAll(request) {
  const question = request.questions[0]
  const labels = question.options?.map((option) => option.label) ?? []
  const confirm = labels.find((label) => label.includes('确认')) ?? labels[0]
  return { answers: [{ id: question.id, selected: [confirm] }] }
}

async function imageBytes(background = '#ffffff') {
  return sharp({ create: { width: 32, height: 32, channels: 3, background } })
    .removeAlpha()
    .png()
    .toBuffer()
}

async function fixture(t, overrides = {}, ctxOverrides = {}, setup) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-host-task-deletion-'))
  const stateDirectory = join(root, 'state')
  const outputDirectory = join(root, 'output')
  const packageDirectory = join(root, 'packages')
  const sourceDirectory = join(root, 'fixtures')
  for (const directory of [stateDirectory, outputDirectory, packageDirectory, sourceDirectory]) {
    mkdirSync(directory, { recursive: true })
  }
  const sourcePath = join(sourceDirectory, 'source.png')
  const sourceBytes = await imageBytes('#f4f4f4')
  writeFileSync(sourcePath, sourceBytes)
  const secondPath = join(sourceDirectory, 'second.png')
  const secondBytes = await imageBytes('#ddeeff')
  writeFileSync(secondPath, secondBytes)
  const asks = []
  const ctx = {
    userQuestions: {
      ask: async (request) => {
        asks.push(request)
        return confirmAll(request)
      },
    },
    ...ctxOverrides,
  }
  const value = {
    stateDirectory,
    outputDirectory,
    packageDirectory,
    storageKey,
    allowedSourceRoots: [sourceDirectory],
    productUnderstandingMode: 'dsh-llm',
    ...overrides,
  }
  if (setup) await setup({ root, stateDirectory, outputDirectory, packageDirectory, sourceDirectory, sourcePath, sourceBytes, storageKey })
  const definitions = createAgentHostTools(ctx, value)
  const closables = [definitions]
  t.after(() => {
    for (const item of closables) {
      try { item?.close?.() } catch { /* best-effort test cleanup */ }
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  return {
    root,
    stateDirectory,
    outputDirectory,
    packageDirectory,
    sourceDirectory,
    sourcePath,
    sourceBytes,
    secondPath,
    secondBytes,
    asks,
    ctx,
    value,
    definitions,
    byName,
    closables,
    call: (name, args, exec = {}) => byName.get(name).execute(args, exec),
  }
}

async function writeProductionStagingOwnership(f, taskId, { ownerPid = 9999999, payloadTaskId = taskId } = {}) {
  const runId = randomUUID()
  const stagingDirectory = mkdtempSync(join(f.outputDirectory, '.agent-production-staging-' + taskId + '-1-' + runId + '-'))
  writeFileSync(join(stagingDirectory, 'partial.png'), 'staged output')
  const directoryToken = await createAgentDirectoryCleanupToken(stagingDirectory, realpathSync.native(f.outputDirectory), 'Production staging directory')
  const directory = join(f.stateDirectory, 'production-staging-ownership')
  mkdirSync(directory, { recursive: true })
  const stateInfo = lstatSync(f.stateDirectory)
  const ownershipInfo = lstatSync(directory)
  const outputInfo = lstatSync(f.outputDirectory)
  const payload = {
    kind: 'agent-production-staging-ownership-v1',
    version: 1,
    taskId: payloadTaskId,
    productionAttempt: 1,
    runId,
    ownerPid,
    ownerToken: randomUUID(),
    stateRevision: 0,
    createdAt: new Date().toISOString(),
    outputRoot: {
      path: f.outputDirectory,
      canonicalPath: realpathSync.native(f.outputDirectory),
      device: outputInfo.dev,
      inode: outputInfo.ino,
    },
    stateRoot: {
      path: f.stateDirectory,
      canonicalPath: realpathSync.native(f.stateDirectory),
      device: stateInfo.dev,
      inode: stateInfo.ino,
    },
    ownershipDirectory: {
      path: directory,
      canonicalPath: realpathSync.native(directory),
      parentDevice: stateInfo.dev,
      parentInode: stateInfo.ino,
      device: ownershipInfo.dev,
      inode: ownershipInfo.ino,
    },
    directoryToken,
  }
  const receiptPath = join(directory, taskId + '-' + runId + '.json')
  writeFileSync(receiptPath, JSON.stringify({ payload, signature: signCanonicalPayload(payload, storageKey) }) + '\n', { flag: 'wx', mode: 0o600 })
  return { runId, stagingDirectory, receiptPath, payload }
}

async function restartHost(f) {
  await f.definitions.close()
  const definitions = createAgentHostTools(f.ctx, f.value)
  f.closables.push(definitions)
  f.definitions = definitions
  f.byName = new Map(definitions.map((definition) => [definition.name, definition]))
  f.call = (name, args, exec = {}) => f.byName.get(name).execute(args, exec)
}

test('delete_agent_task validates strict input and never trusts a model confirmation field', async (t) => {
  const f = await fixture(t)
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const tool = f.byName.get('delete_agent_task')
  assert.ok(tool)
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['expectedRevision', 'taskId'])
  assert.equal(tool.parameters.additionalProperties, false)
  assert.equal('userConfirmed' in tool.parameters.properties, false)
  assert.deepEqual([...tool.output.schema.required].sort(), ['deletedRevision', 'preserved', 'removed', 'status', 'taskId', 'warnings'])
  assert.equal('phase' in tool.output.schema.properties, false)
  assert.equal('nextAction' in tool.output.schema.properties, false)

  await assert.rejects(
    f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision, userConfirmed: true }),
    (error) => error?.code === 'INVALID_INPUT' && /exactly taskId and expectedRevision|confirmation/i.test(error.message),
  )
  await assert.rejects(
    f.call('delete_agent_task', { taskId: '../escape', expectedRevision: 0 }),
    (error) => error?.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: -1 }),
    (error) => error?.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision + 1 }),
    (error) => error?.code === 'REVISION_CONFLICT' || /revision conflict/i.test(error?.message ?? ''),
  )
  await assert.rejects(
    f.call('delete_agent_task', { taskId: 'agent_task_' + 'f'.repeat(24), expectedRevision: 0 }),
    (error) => error?.code === 'NOT_FOUND',
  )
  assert.equal(f.asks.length, 0, 'invalid or missing targets must not ask the user')
  const persisted = await f.definitions.taskStore.load(intake.taskId)
  assert.equal(persisted.taskId, intake.taskId)
})

test('delete_agent_task requires explicit user confirmation for the exact task', async (t) => {
  const f = await fixture(t, {}, {
    userQuestions: {
      ask: async (request) => {
        f.asks.push(request)
        const question = request.questions[0]
        return { answers: [{ id: question.id, selected: ['取消'] }] }
      },
    },
  })
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  await assert.rejects(
    f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision }),
    (error) => error?.code === 'CONFIRMATION_REQUIRED' && /did not confirm/i.test(error.message),
  )
  assert.equal(f.asks.length, 1)
  assert.match(f.asks[0].questions[0].question, new RegExp(intake.taskId))
  assert.equal(f.asks[0].questions[0].options.length, 2)
  const persisted = await f.definitions.taskStore.load(intake.taskId)
  assert.equal(persisted.revision, intake.revision)
  assert.equal(existsSync(join(f.stateDirectory, intake.taskId + '.tombstone.json')), false)

  const noAsk = await fixture(t, {}, { userQuestions: undefined })
  const other = await noAsk.call('intake_agent_images', { images: [{ id: 'source-1', path: noAsk.sourcePath }] })
  await assert.rejects(
    noAsk.call('delete_agent_task', { taskId: other.taskId, expectedRevision: other.revision }),
    (error) => error?.code === 'SERVICE_UNAVAILABLE',
  )
  assert.equal((await noAsk.definitions.taskStore.load(other.taskId)).taskId, other.taskId)
})

test('delete_agent_task cleans verifiably owned artifacts, preserves external sources and shared ledgers, and reports', async (t) => {
  const f = await fixture(t)
  // Task 1 is created directly with one private session-source copy and one external original.
  const privateStagingId = '11111111-1111-4111-8111-111111111111'
  const privateDirectory = join(f.stateDirectory, 'session-source', privateStagingId)
  mkdirSync(privateDirectory, { recursive: true })
  const privatePath = join(privateDirectory, '00-' + sha256(f.sourceBytes) + '.png')
  writeFileSync(privatePath, f.sourceBytes)
  const state = await createAgentTaskState({
    sourceImages: [
      { id: 'private-source', path: privatePath, hash: sha256(f.sourceBytes), width: 32, height: 32 },
      { id: 'external-source', path: f.sourcePath, hash: sha256(f.sourceBytes), width: 32, height: 32 },
    ],
    now: '2026-12-15T00:00:00.000Z',
    storageKey,
  })
  await f.definitions.taskStore.save(state)
  const taskId = state.taskId

  const provenanceDirectory = join(f.stateDirectory, 'session-source-provenance')
  mkdirSync(provenanceDirectory, { recursive: true })
  const importId = taskId + '-' + '22222222-2222-4222-8222-222222222222'
  const provenancePath = join(provenanceDirectory, importId + '.json')
  writeFileSync(provenancePath, JSON.stringify({
    version: 1,
    importId,
    sessionId: 'session-delete',
    references: [{
      id: 'private-source',
      attachmentId: 'sha256:' + sha256(f.sourceBytes),
      sourceHash: sha256(f.sourceBytes),
      mediaType: 'image/png',
      bytes: f.sourceBytes.length,
      width: 32,
      height: 32,
    }],
  }, null, 2) + '\n')

  const stagingImportId = 'native-' + privateStagingId
  const stagingProvenancePath = join(provenanceDirectory, stagingImportId + '.json')
  writeFileSync(stagingProvenancePath, JSON.stringify({
    version: 1,
    importId: stagingImportId,
    sessionId: 'session-delete',
    references: [{
      id: 'private-source',
      attachmentId: 'sha256:' + sha256(f.sourceBytes),
      sourceHash: sha256(f.sourceBytes),
      mediaType: 'image/png',
      bytes: f.sourceBytes.length,
      width: 32,
      height: 32,
    }],
  }, null, 2) + '\n')

  const productionDirectory = join(f.outputDirectory, 'production', taskId)
  mkdirSync(join(productionDirectory, 'attempts', '2', 'assets'), { recursive: true })
  writeFileSync(join(productionDirectory, 'assets-marker.png'), 'owned production')
  writeFileSync(join(productionDirectory, 'attempts', '2', 'assets', 'a.png'), 'owned attempt')
  const sampleDirectory = join(f.outputDirectory, 'samples', taskId, 'product-hash')
  mkdirSync(sampleDirectory, { recursive: true })
  writeFileSync(join(sampleDirectory, 'sample.png'), 'owned sample')
  const detailDirectory = join(f.outputDirectory, 'detail-pages', taskId)
  mkdirSync(detailDirectory, { recursive: true })
  writeFileSync(join(detailDirectory, 'page.png'), 'owned detail')
  const directionStagingDirectory = join(f.outputDirectory, 'samples', '.' + taskId + '-' + 'd'.repeat(64) + '-staging-abc123')
  mkdirSync(directionStagingDirectory, { recursive: true })
  writeFileSync(join(directionStagingDirectory, 'partial.png'), 'stale direction staging')
  const packageDirectory = join(f.packageDirectory, taskId)
  mkdirSync(packageDirectory, { recursive: true })
  writeFileSync(join(packageDirectory, 'delivery.json'), '{}')

  // A signed per-task cloud budget record is also owned by this task.
  const budgetDigest = createHmac('sha256', 'xxj-cloud-budget-task-path-v1').update(taskId).digest('hex')
  const budgetPath = join(f.stateDirectory, 'cloud-budget-' + budgetDigest + '.json')
  const budgetPayload = { version: 1, taskId, reservations: [] }
  const budgetMac = createHmac('sha256', Buffer.from(storageKey, 'utf8')).update(JSON.stringify(budgetPayload)).digest('hex')
  writeFileSync(budgetPath, JSON.stringify({ payload: budgetPayload, mac: budgetMac }) + '\n')

  const ledgerPath = join(f.outputDirectory, 'appearance-ledger.jsonl')
  writeFileSync(ledgerPath, '{"shared":"ledger"}\n')
  const learningPath = join(f.stateDirectory, 'agent-learning.sqlite')
  writeFileSync(learningPath, 'shared-learning-ledger-sentinel')

  // Task 2 is independent: its state and artifacts must remain untouched.
  const second = await f.call('intake_agent_images', { images: [{ id: 'other-source', path: f.secondPath }] })
  const secondProduction = join(f.outputDirectory, 'production', second.taskId)
  mkdirSync(secondProduction, { recursive: true })
  writeFileSync(join(secondProduction, 'keep.png'), 'other task')
  const secondSampleDirectory = join(f.outputDirectory, 'samples', second.taskId)
  mkdirSync(secondSampleDirectory, { recursive: true })
  writeFileSync(join(secondSampleDirectory, 'keep.png'), 'other sample')

  const deleted = await f.call('delete_agent_task', { taskId, expectedRevision: state.revision })
  assert.equal(deleted.status, 'deleted')
  assert.equal(deleted.taskId, taskId)
  assert.equal(deleted.deletedRevision, state.revision)
  assert.equal(f.asks.length, 1)
  assert.match(f.asks[0].questions[0].question, new RegExp(taskId))

  assert.equal(existsSync(join(f.stateDirectory, taskId + '.json')), false)
  assert.equal(existsSync(join(f.stateDirectory, taskId + '.head.json')), false)
  assert.equal(existsSync(join(f.stateDirectory, taskId + '.tombstone.json')), true)
  for (const removed of [productionDirectory, sampleDirectory, detailDirectory, packageDirectory]) {
    assert.equal(existsSync(removed), false, removed + ' should be removed')
  }
  assert.equal(existsSync(join(f.outputDirectory, 'samples', taskId)), false)
  assert.equal(existsSync(directionStagingDirectory), false)
  assert.equal(existsSync(join(f.stateDirectory, 'session-source', privateStagingId)), false)
  assert.equal(existsSync(provenancePath), false)
  assert.equal(existsSync(stagingProvenancePath), false)
  assert.equal(existsSync(budgetPath), true, 'budget ledger must be retained as spend/replay evidence')
  assert.equal(readFileSync(budgetPath, 'utf8').includes(taskId), true)
  assert.equal(existsSync(f.sourcePath), true, 'external original must be preserved')
  assert.deepEqual(readFileSync(f.sourcePath), f.sourceBytes)
  assert.equal(readFileSync(ledgerPath, 'utf8'), '{"shared":"ledger"}\n', 'shared appearance ledger must be preserved')
  assert.equal(existsSync(learningPath), true, 'shared learning database must be preserved')
  assert.equal(readFileSync(learningPath, 'utf8'), 'shared-learning-ledger-sentinel')
  assert.equal((await f.definitions.taskStore.load(second.taskId)).taskId, second.taskId)
  assert.equal(existsSync(join(secondProduction, 'keep.png')), true)
  assert.equal(existsSync(join(secondSampleDirectory, 'keep.png')), true)
  for (const label of ['state', 'head', 'production-assets', 'direction-samples', 'detail-pages', 'delivery-package', 'native-source-copies', 'native-provenance', 'native-staging-provenance', 'direction-staging']) {
    assert.equal(deleted.removed.includes(label), true, 'removed should report ' + label + ': ' + deleted.removed.join(','))
  }
  assert.equal(deleted.removed.includes('cloud-budget'), false)
  const preservedBudget = deleted.preserved.find((item) => item.item === 'cloud-budget')
  assert.ok(preservedBudget)
  assert.equal(preservedBudget.ownership, 'shared')
  assert.match(preservedBudget.reason, /spend.*replay evidence/i)
  const preservedExternal = deleted.preserved.find((item) => item.item === 'source-image:external-source')
  assert.ok(preservedExternal)
  assert.equal(preservedExternal.ownership, 'external')

  // Repeating deletion with the same revision is idempotent after fresh user confirmation.
  const repeated = await f.call('delete_agent_task', { taskId, expectedRevision: state.revision })
  assert.equal(repeated.status, 'already-deleted')
  assert.equal(f.asks.length, 2)
  assert.equal(existsSync(join(f.stateDirectory, taskId + '.tombstone.json')), true)
})

test('delete_agent_task fails closed when a pending publication receipt exists on disk', async (t) => {
  const f = await fixture(t)
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const pendingDirectory = join(f.stateDirectory, 'pending-publications')
  mkdirSync(pendingDirectory, { recursive: true })
  const receiptPath = join(pendingDirectory, intake.taskId + '.json')
  writeFileSync(receiptPath, '{"version":1,"taskId":"' + intake.taskId + '"}\n')

  await assert.rejects(
    f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision }),
    (error) => error?.code === 'PENDING_PUBLICATION' || /pending production publication/i.test(error?.message ?? ''),
  )
  assert.equal(f.asks.length, 0, 'pending publication must be blocked before asking the user')
  assert.equal((await f.definitions.taskStore.load(intake.taskId)).taskId, intake.taskId)
  assert.equal(existsSync(join(f.stateDirectory, intake.taskId + '.tombstone.json')), false)

  rmSync(receiptPath)
  rmSync(pendingDirectory, { recursive: true, force: true })
  const deleted = await f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision })
  assert.equal(deleted.status, 'deleted')
})

test('delete_agent_task blocks while the same task has an in-flight operation in this host or another host instance', async (t) => {
  let releaseSlowQuestion
  let slowAskedResolve
  const slowAsked = new Promise((resolve) => { slowAskedResolve = resolve })
  const slowGate = new Promise((resolve) => { releaseSlowQuestion = resolve })
  const f = await fixture(t, {}, {
    userQuestions: {
      ask: async (request) => {
        f.asks.push(request)
        if (request.questions.some((question) => question.id === 'slow-question')) {
          slowAskedResolve()
          const answer = await slowGate
          return { answers: [{ id: request.questions[0].id, selected: [answer] }] }
        }
        return confirmAll(request)
      },
    },
  })
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const grouped = await f.call('group_agent_images', {
    taskId: intake.taskId,
    expectedRevision: intake.revision,
    groups: [{ productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1' }],
  })

  const slowCall = f.call('ask_agent_user_once', {
    taskId: intake.taskId,
    expectedRevision: grouped.revision,
    questions: [{ id: 'slow-question', code: 'slow', kind: 'other', question: '慢问题', required: true }],
  })
  await slowAsked
  const activeLeaseRows = () => {
    const db = new DatabaseSync(join(f.stateDirectory, 'host-task-operations.sqlite'))
    try {
      return db.prepare('SELECT token, task_id, kind, pid, active FROM host_task_leases WHERE task_id = ? AND active = 1').all(intake.taskId)
    } finally {
      db.close()
    }
  }
  assert.equal(activeLeaseRows().filter((row) => row.kind === 'operation').length, 1, 'an in-flight task tool must hold a durable cross-process operation lease')

  const asksBefore = f.asks.length
  await assert.rejects(
    f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: grouped.revision }),
    (error) => error?.code === 'CONFLICT' && /active task operation|in progress/i.test(error.message),
  )
  assert.equal(f.asks.length, asksBefore, 'blocked deletion must not ask the user')

  // A separate host instance sharing the same state directory must also fail closed.
  const secondAsks = []
  const secondHost = createAgentHostTools({
    userQuestions: {
      ask: async (request) => {
        secondAsks.push(request)
        return confirmAll(request)
      },
    },
  }, f.value)
  f.closables.push(secondHost)
  const secondTool = secondHost.find((definition) => definition.name === 'delete_agent_task')
  await assert.rejects(
    secondTool.execute({ taskId: intake.taskId, expectedRevision: grouped.revision }, {}),
    (error) => error?.code === 'CONFLICT' && /another task operation|in progress/i.test(error.message),
  )
  assert.equal(secondAsks.length, 0, 'cross-host blocked deletion must not ask the user')

  releaseSlowQuestion('确认')
  const asked = await slowCall
  assert.equal(asked.phase, 'awaiting-user')
  assert.equal(activeLeaseRows().filter((row) => row.kind === 'operation').length, 0)

  const deleted = await f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: grouped.revision + 1 })
  assert.equal(deleted.status, 'deleted')
})

const hostLeaseDatabase = (f) => join(f.stateDirectory, 'host-task-operations.sqlite')

function insertHostLease(f, { token, taskId, kind, pid, heartbeatAt }) {
  const db = new DatabaseSync(hostLeaseDatabase(f))
  try {
    db.prepare('INSERT INTO host_task_leases (token, task_id, kind, pid, started_at, heartbeat_at, active) VALUES (?, ?, ?, ?, ?, ?, 1)')
      .run(token, taskId, kind, pid, Date.now(), heartbeatAt ?? Date.now())
  } finally {
    db.close()
  }
}

function updateHostLease(f, token, fields) {
  const db = new DatabaseSync(hostLeaseDatabase(f))
  try {
    if (fields.pid !== undefined) db.prepare('UPDATE host_task_leases SET pid = ? WHERE token = ?').run(fields.pid, token)
    if (fields.heartbeatAt !== undefined) db.prepare('UPDATE host_task_leases SET heartbeat_at = ? WHERE token = ?').run(fields.heartbeatAt, token)
  } finally {
    db.close()
  }
}

function hostLeaseRows(f, taskId) {
  const db = new DatabaseSync(hostLeaseDatabase(f))
  try {
    return db.prepare('SELECT token, task_id, kind, pid, heartbeat_at, active FROM host_task_leases WHERE task_id = ?').all(taskId)
  } finally {
    db.close()
  }
}

async function prepareGroupedTask(f, sourcePath, sourceId = 'source-1') {
  const intake = await f.call('intake_agent_images', { images: [{ id: sourceId, path: sourcePath }] })
  const grouped = await f.call('group_agent_images', {
    taskId: intake.taskId,
    expectedRevision: intake.revision,
    groups: [{ productId: 'product-' + sourceId, sourceImageIds: [sourceId], primaryImageId: sourceId }],
  })
  return { intake, grouped }
}

test('delete_agent_task blocks live foreign leases and recovers stale operation and deletion leases left by crashed processes', async (t) => {
  const f = await fixture(t)
  const first = await prepareGroupedTask(f, f.sourcePath, 'source-1')
  assert.equal(hostLeaseRows(f, first.intake.taskId).length, 0)

  insertHostLease(f, { token: 'live-operation', taskId: first.intake.taskId, kind: 'operation', pid: process.pid })
  await assert.rejects(
    f.call('delete_agent_task', { taskId: first.intake.taskId, expectedRevision: first.grouped.revision }),
    (error) => error?.code === 'CONFLICT' && /active task operation|in progress/i.test(error.message),
  )
  assert.equal(f.asks.length, 0)
  assert.equal((await f.definitions.taskStore.load(first.intake.taskId)).taskId, first.intake.taskId)
  assert.equal(hostLeaseRows(f, first.intake.taskId).some((row) => row.token === 'live-operation' && row.active === 1), true)

  // A live PID whose heartbeat expired must still fail closed; only a confirmed dead PID is reclaimed.
  updateHostLease(f, 'live-operation', { heartbeatAt: 0 })
  const asksBeforeLive = f.asks.length
  await assert.rejects(
    f.call('delete_agent_task', { taskId: first.intake.taskId, expectedRevision: first.grouped.revision }),
    (error) => error?.code === 'CONFLICT' && /active task operation|in progress/i.test(error.message),
  )
  assert.equal(f.asks.length, asksBeforeLive)
  assert.equal(hostLeaseRows(f, first.intake.taskId).some((row) => row.token === 'live-operation' && row.active === 1), true)
  updateHostLease(f, 'live-operation', { pid: 999999 })
  const firstDeleted = await f.call('delete_agent_task', { taskId: first.intake.taskId, expectedRevision: first.grouped.revision })
  assert.equal(firstDeleted.status, 'deleted')
  assert.equal(hostLeaseRows(f, first.intake.taskId).length, 0)

  const second = await prepareGroupedTask(f, f.secondPath, 'source-2')
  insertHostLease(f, { token: 'live-deletion', taskId: second.intake.taskId, kind: 'deletion', pid: process.pid })
  const asksBefore = f.asks.length
  await assert.rejects(
    f.call('delete_agent_task', { taskId: second.intake.taskId, expectedRevision: second.grouped.revision }),
    (error) => error?.code === 'CONFLICT' && /deletion is already in progress|deletion in progress/i.test(error.message),
  )
  assert.equal(f.asks.length, asksBefore)
  assert.equal((await f.definitions.taskStore.load(second.intake.taskId)).taskId, second.intake.taskId)
  assert.equal(hostLeaseRows(f, second.intake.taskId).some((row) => row.token === 'live-deletion' && row.active === 1), true)
  // Expired heartbeat on a live PID for a deletion lease also fails closed.
  updateHostLease(f, 'live-deletion', { heartbeatAt: 0 })
  await assert.rejects(
    f.call('delete_agent_task', { taskId: second.intake.taskId, expectedRevision: second.grouped.revision }),
    (error) => error?.code === 'CONFLICT' && /deletion is already in progress|deletion in progress/i.test(error.message),
  )
  assert.equal(f.asks.length, asksBefore)
  assert.equal(hostLeaseRows(f, second.intake.taskId).some((row) => row.token === 'live-deletion' && row.active === 1), true)

  // A deletion lease held by a dead process is reclaimed on retry.
  updateHostLease(f, 'live-deletion', { pid: 999999 })
  const secondDeleted = await f.call('delete_agent_task', { taskId: second.intake.taskId, expectedRevision: second.grouped.revision })
  assert.equal(secondDeleted.status, 'deleted')
  assert.equal(f.asks.length, asksBefore + 1)
  assert.equal(hostLeaseRows(f, second.intake.taskId).length, 0)
})

test('concurrent delete confirmations serialize so only one deletion lease can remove a task', async (t) => {
  let arrived = 0
  let releaseQuestions
  const questionGate = new Promise((resolve) => { releaseQuestions = resolve })
  const f = await fixture(t, {}, {
    userQuestions: {
      ask: async (request) => {
        f.asks.push(request)
        arrived += 1
        if (arrived === 2) releaseQuestions()
        else await questionGate
        return confirmAll(request)
      },
    },
  })
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const results = await Promise.allSettled([
    f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision }),
    f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision }),
  ])
  const fulfilled = results.filter((result) => result.status === 'fulfilled')
  const rejected = results.filter((result) => result.status === 'rejected')
  assert.equal(fulfilled.length, 1)
  assert.equal(fulfilled[0].value.status, 'deleted')
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].reason?.code, 'CONFLICT')
  assert.equal(f.asks.length, 2)
  assert.equal(hostLeaseRows(f, intake.taskId).length, 0)
  assert.equal(existsSync(join(f.stateDirectory, intake.taskId + '.tombstone.json')), true)
})

async function seedPrivateSourceTask(f, stagingId, options = {}) {
  const stagingDirectory = join(f.stateDirectory, 'session-source', stagingId)
  mkdirSync(stagingDirectory, { recursive: true })
  const hash = sha256(f.sourceBytes)
  const privatePath = join(stagingDirectory, '00-' + hash + '.png')
  writeFileSync(privatePath, f.sourceBytes)
  if (options.extraFile) writeFileSync(join(stagingDirectory, 'unreferenced.bin'), 'unreferenced')
  const state = await createAgentTaskState({
    sourceImages: [{ id: 'source-' + stagingId.slice(0, 4), path: privatePath, hash, width: 32, height: 32 }],
    now: '2026-12-15T00:00:00.000Z',
    storageKey,
  })
  await f.definitions.taskStore.save(state)
  const provenanceDirectory = join(f.stateDirectory, 'session-source-provenance')
  mkdirSync(provenanceDirectory, { recursive: true })
  const importId = 'native-' + stagingId
  const proofPath = join(provenanceDirectory, importId + '.json')
  writeFileSync(proofPath, JSON.stringify({
    version: 1,
    importId,
    sessionId: 'session-staging',
    references: [{
      id: 'source-' + stagingId.slice(0, 4),
      attachmentId: 'sha256:' + hash,
      sourceHash: options.proofHash ?? hash,
      mediaType: 'image/png',
      bytes: f.sourceBytes.length,
      width: 32,
      height: 32,
    }],
  }, null, 2) + String.fromCharCode(10))
  if (options.removeCopy) rmSync(privatePath)
  return { state, stagingDirectory, privatePath, proofPath }
}

test('delete_agent_task cleans verifiable staging provenance even when copies are missing or extra files remain, and reports unverifiable proof', async (t) => {
  const f = await fixture(t)
  const originalDeleteTask = f.definitions.taskStore.deleteTask
  let snapshot
  f.definitions.taskStore.deleteTask = async (intent, options) => {
    const assertOwnership = async () => {}
    await options.assertDeletable({ taskId: intent.taskId, expectedRevision: intent.expectedRevision, state: snapshot, assertOwnership })
    // The state snapshot was verified under the lease, then the private copy
    // disappeared before artifact cleanup ran.
    rmSync(snapshot.sourceImages[0].path)
    const report = await options.cleanupTaskArtifacts({
      taskId: intent.taskId,
      expectedRevision: intent.expectedRevision,
      state: snapshot,
      tombstone: { version: 1, taskId: intent.taskId, deletedFromRevision: intent.expectedRevision, deletedFromStateHash: 'a'.repeat(64), deletionId: 'b'.repeat(32) },
      assertOwnership,
    })
    return { status: 'deleted', taskId: intent.taskId, deletedRevision: intent.expectedRevision, tombstone: {}, removed: report.removed, preserved: report.preserved, warnings: report.warnings }
  }
  const missing = await seedPrivateSourceTask(f, '44444444-4444-4444-8444-444444444444')
  snapshot = missing.state
  const missingDeleted = await f.call('delete_agent_task', { taskId: missing.state.taskId, expectedRevision: 0 })
  f.definitions.taskStore.deleteTask = originalDeleteTask
  assert.equal(missingDeleted.status, 'deleted')
  assert.equal(existsSync(missing.stagingDirectory), false)
  assert.equal(existsSync(missing.proofPath), false)
  assert.equal(missingDeleted.removed.includes('native-staging-provenance'), true)

  const extra = await seedPrivateSourceTask(f, '55555555-5555-4555-8555-555555555555', { extraFile: true })
  const extraDeleted = await f.call('delete_agent_task', { taskId: extra.state.taskId, expectedRevision: 0 })
  assert.equal(extraDeleted.status, 'deleted')
  assert.equal(existsSync(extra.privatePath), false)
  assert.equal(existsSync(join(extra.stagingDirectory, 'unreferenced.bin')), true)
  assert.equal(existsSync(extra.proofPath), false)
  assert.equal(extraDeleted.removed.includes('native-staging-provenance'), true)
  assert.equal(extraDeleted.preserved.some((item) => item.item === 'private-source-directory' && item.ownership === 'unverified'), true)
  assert.equal(extraDeleted.warnings.some((warning) => /unreferenced files/i.test(warning)), true)

  const unverifiable = await seedPrivateSourceTask(f, '66666666-6666-4666-8666-666666666666', { proofHash: 'f'.repeat(64) })
  const unverifiableDeleted = await f.call('delete_agent_task', { taskId: unverifiable.state.taskId, expectedRevision: 0 })
  assert.equal(unverifiableDeleted.status, 'deleted')
  assert.equal(existsSync(unverifiable.privatePath), false)
  assert.equal(existsSync(unverifiable.stagingDirectory), false)
  assert.equal(existsSync(unverifiable.proofPath), true)
  assert.equal(unverifiableDeleted.removed.includes('native-staging-provenance'), false)
  assert.equal(unverifiableDeleted.preserved.some((item) => item.item.startsWith('native-staging-provenance:') && item.ownership === 'unverified'), true)
  assert.equal(unverifiableDeleted.warnings.some((warning) => /unverified native staging provenance/i.test(warning)), true)
})
test('DSH registration exposes the dedicated delete_agent_task output contract without generic phase or nextAction fields', async (t) => {
  const f = await fixture(t)
  const registered = []
  const dispose = await registerHostTools({
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
    userQuestions: { ask: async () => ({ answers: [] }) },
  }, f.value)
  try {
    const tool = registered.find((definition) => definition.name === 'delete_agent_task')
    assert.ok(tool, 'delete_agent_task must be registered through registerHostTools')
    assert.equal(typeof tool.finalizeContent, 'function')
    assert.equal(typeof tool.output.render, 'function')
    const schema = tool.output.schema
    assert.equal(schema.type, 'object')
    assert.deepEqual([...schema.required].sort(), ['deletedRevision', 'preserved', 'removed', 'status', 'taskId', 'warnings'])
    assert.equal('phase' in schema.properties, false)
    assert.equal('nextAction' in schema.properties, false)
    const sample = {
      status: 'already-deleted',
      taskId: 'agent_task_' + 'a'.repeat(24),
      deletedRevision: 2,
      tombstone: { version: 1 },
      removed: ['state'],
      preserved: [{ item: 'external-source', reason: 'outside controlled state', ownership: 'external' }],
      warnings: [],
    }
    for (const key of schema.required) assert.equal(key in sample, true)
    const rendered = tool.output.render({}, sample)
    assert.equal(rendered[0].type, 'text')
    assert.equal(JSON.parse(rendered[0].text).status, 'already-deleted')
  } finally {
    await dispose()
  }
})
test('delete_agent_task recovers an operation lease held by a crashed child process', async (t) => {
  const f = await fixture(t)
  const prepared = await prepareGroupedTask(f, f.sourcePath, 'source-crash')
  const taskId = prepared.intake.taskId
  const hostModuleUrl = new URL('../host.js', import.meta.url).href
  const childScript = `
import { createAgentHostTools } from ${JSON.stringify(hostModuleUrl)}
const config = JSON.parse(process.env.HOST_TASK_DELETION_CONFIG)
const definitions = createAgentHostTools({
  userQuestions: {
    ask: async () => {
      process.stdout.write('READY' + String.fromCharCode(10))
      return new Promise(() => {})
    },
  },
}, config)
const tool = definitions.find((definition) => definition.name === 'ask_agent_user_once')
await tool.execute({
  taskId: process.env.HOST_TASK_DELETION_TASK,
  expectedRevision: Number(process.env.HOST_TASK_DELETION_REVISION),
  questions: [{ id: 'crash-question', code: 'crash', kind: 'other', question: 'crash question', required: true }],
}, {})
`
  const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
    env: {
      ...process.env,
      HOST_TASK_DELETION_CONFIG: JSON.stringify(f.value),
      HOST_TASK_DELETION_TASK: taskId,
      HOST_TASK_DELETION_REVISION: String(prepared.grouped.revision),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => {
    try { child.kill('SIGKILL') } catch { /* already exited */ }
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('child process did not become ready: ' + stderr)), 15_000)
    let stdout = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
      if (stdout.includes('READY')) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      reject(new Error('child process exited before becoming ready: code=' + code + ' signal=' + signal + ' ' + stderr))
    })
  })
  const liveRows = hostLeaseRows(f, taskId)
  assert.equal(liveRows.some((row) => row.kind === 'operation' && row.pid === child.pid && row.active === 1), true, 'child must hold a cross-process operation lease')
  const exited = new Promise((resolve) => child.once('exit', resolve))
  child.kill('SIGKILL')
  await exited
  const deleted = await f.call('delete_agent_task', { taskId, expectedRevision: prepared.grouped.revision })
  assert.equal(deleted.status, 'deleted')
  assert.equal(hostLeaseRows(f, taskId).length, 0)
  assert.equal(existsSync(join(f.stateDirectory, taskId + '.tombstone.json')), true)
})
test('host task lease store rejects an unsafe database path before initialization', async (t) => {
  const f = await fixture(t)
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const databasePath = join(f.stateDirectory, 'host-task-operations.sqlite')
  mkdirSync(databasePath)
  await assert.rejects(
    f.call('group_agent_images', {
      taskId: intake.taskId,
      expectedRevision: intake.revision,
      groups: [{ productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1' }],
    }),
    (error) => /regular single-link file/.test(error?.message ?? ''),
  )
  assert.equal(existsSync(databasePath), true)
  assert.equal(existsSync(join(databasePath, 'host_task_leases')), false)
  assert.equal((await f.definitions.taskStore.load(intake.taskId)).revision, intake.revision)
})

test('host task lease store revalidates cached database and sidecar identity before transactions', async (t) => {
  const f = await fixture(t)
  const prepared = await prepareGroupedTask(f, f.sourcePath, 'source-db')
  const databasePath = join(f.stateDirectory, 'host-task-operations.sqlite')
  const backupPath = join(f.stateDirectory, 'host-task-operations.sqlite.backup')
  assert.equal(existsSync(databasePath), true)
  const requirements = {
    platform: 'generic-ecommerce', audience: 'buyers', brandTone: 'clear', scenes: ['product page'],
    priceBand: 'mid', intendedUse: 'listing', restrictions: [],
    authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }, assumptions: [],
  }
  // Replace the main database file created while the connection is cached.
  if (process.platform !== 'win32') {
    renameSync(databasePath, backupPath)
    writeFileSync(databasePath, 'replacement database placeholder')
    await assert.rejects(
      f.call('update_agent_requirements', { taskId: prepared.intake.taskId, expectedRevision: prepared.grouped.revision, requirements }),
      (error) => /database identity changed|regular single-link file|must remain inside/i.test(error?.message ?? ''),
    )
    assert.equal(readFileSync(databasePath, 'utf8'), 'replacement database placeholder')
    assert.equal(existsSync(backupPath), true)
    rmSync(databasePath)
    renameSync(backupPath, databasePath)
  }

  // Make a SQLite sidecar a hard link to an outside file; the next transaction must fail closed.
  const outside = join(f.root, 'outside-journal-target.bin')
  writeFileSync(outside, 'outside sentinel')
  linkSync(outside, databasePath + '-journal')
  await assert.rejects(
    f.call('update_agent_requirements', { taskId: prepared.intake.taskId, expectedRevision: prepared.grouped.revision, requirements }),
    (error) => /regular single-link file|database identity changed|must remain inside/i.test(error?.message ?? ''),
  )
  assert.equal(readFileSync(outside, 'utf8'), 'outside sentinel')
  assert.equal(existsSync(databasePath + '-journal'), true)
  assert.equal((await f.definitions.taskStore.load(prepared.intake.taskId)).taskId, prepared.intake.taskId)
})

test('host task lease store rejects a pre-existing hard-linked main database before initialization', async (t) => {
  const f = await fixture(t)
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const databasePath = join(f.stateDirectory, 'host-task-operations.sqlite')
  const outside = join(f.root, 'outside-database-target.bin')
  writeFileSync(outside, 'outside database sentinel')
  linkSync(outside, databasePath)
  await assert.rejects(
    f.call('group_agent_images', {
      taskId: intake.taskId,
      expectedRevision: intake.revision,
      groups: [{ productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1' }],
    }),
    (error) => /regular single-link file/.test(error?.message ?? ''),
  )
  assert.equal(readFileSync(outside, 'utf8'), 'outside database sentinel')
})
test('delete_agent_task preserves shared source copies, hash-mismatched copies and uncertain peer-scan sources with correct ownership', async (t) => {
  const f = await fixture(t)

  const shared = await seedPrivateSourceTask(f, '77777777-7777-4777-8777-777777777777')
  const peerId = 'agent_task_' + 'b'.repeat(24)
  const peerPath = join(f.stateDirectory, peerId + '.json')
  writeFileSync(peerPath, JSON.stringify({ taskId: peerId, sourceImages: [{ id: 'peer-source', path: shared.privatePath }] }))
  const sharedDeleted = await f.call('delete_agent_task', { taskId: shared.state.taskId, expectedRevision: 0 })
  assert.equal(sharedDeleted.status, 'deleted')
  assert.equal(existsSync(shared.privatePath), true)
  assert.equal(existsSync(shared.proofPath), true)
  const preservedSharedSource = sharedDeleted.preserved.find((item) => item.item === 'source-image:source-7777')
  assert.ok(preservedSharedSource)
  assert.equal(preservedSharedSource.ownership, 'shared')
  const preservedSharedProof = sharedDeleted.preserved.find((item) => item.item.startsWith('native-staging-provenance:'))
  assert.ok(preservedSharedProof)
  assert.equal(preservedSharedProof.ownership, 'shared')
  assert.equal(sharedDeleted.removed.includes('state'), true)
  assert.equal(sharedDeleted.removed.includes('head'), true)
  assert.equal(existsSync(join(f.stateDirectory, shared.state.taskId + '.json')), false, 'shared preservation must allow verified state cleanup')
  assert.equal(existsSync(join(f.stateDirectory, shared.state.taskId + '.head.json')), false)

  // A file that changes after the state snapshot is preserved as unverified; state stays for retry.
  const mismatch = await seedPrivateSourceTask(f, '88888888-8888-4888-8888-888888888888')
  const originalDeleteTask = f.definitions.taskStore.deleteTask
  let mismatchSnapshot
  f.definitions.taskStore.deleteTask = async (intent, options) => {
    const assertOwnership = async () => {}
    await options.assertDeletable({ taskId: intent.taskId, expectedRevision: intent.expectedRevision, state: mismatchSnapshot, assertOwnership })
    writeFileSync(mismatchSnapshot.sourceImages[0].path, Buffer.concat([f.sourceBytes, Buffer.from('tampered')]))
    const report = await options.cleanupTaskArtifacts({
      taskId: intent.taskId,
      expectedRevision: intent.expectedRevision,
      state: mismatchSnapshot,
      tombstone: { version: 1, taskId: intent.taskId, deletedFromRevision: intent.expectedRevision, deletedFromStateHash: 'a'.repeat(64), deletionId: 'b'.repeat(32) },
      assertOwnership,
    })
    return { status: 'deleted', taskId: intent.taskId, deletedRevision: intent.expectedRevision, tombstone: {}, removed: report.removed, preserved: report.preserved, warnings: report.warnings }
  }
  mismatchSnapshot = mismatch.state
  const mismatchDeleted = await f.call('delete_agent_task', { taskId: mismatch.state.taskId, expectedRevision: 0 })
  f.definitions.taskStore.deleteTask = originalDeleteTask
  assert.equal(mismatchDeleted.status, 'deleted')
  assert.equal(existsSync(mismatch.privatePath), true)
  assert.equal(existsSync(mismatch.proofPath), true)
  const mismatchSource = mismatchDeleted.preserved.find((item) => item.item === 'source-image:source-8888')
  assert.ok(mismatchSource)
  assert.equal(mismatchSource.ownership, 'unverified')
  assert.equal(mismatchDeleted.warnings.some((warning) => /hash does not match/i.test(warning)), true)

  // A pending peer intent makes the shared-source scan uncertain (fail closed, preserve as unverified).
  const uncertain = await seedPrivateSourceTask(f, '99999999-9999-4999-8999-999999999999')
  const pendingIntent = join(f.stateDirectory, 'agent_task_' + 'c'.repeat(24) + '.intent.json')
  writeFileSync(pendingIntent, '{}')
  const uncertainDeleted = await f.call('delete_agent_task', { taskId: uncertain.state.taskId, expectedRevision: 0 })
  assert.equal(uncertainDeleted.status, 'deleted')
  assert.equal(existsSync(uncertain.privatePath), true)
  assert.equal(existsSync(uncertain.proofPath), true)
  const uncertainSource = uncertainDeleted.preserved.find((item) => item.item === 'source-image:source-9999')
  assert.ok(uncertainSource)
  assert.equal(uncertainSource.ownership, 'unverified')
  assert.equal(existsSync(join(f.stateDirectory, uncertain.state.taskId + '.json')), true, 'unverified preservation retains state for retry')
  assert.equal(uncertainDeleted.warnings.some((warning) => /pending task state intent|shared-source/i.test(warning)), true)
})

test('delete_agent_task reports unverified production staging as preserved while removing task-owned direction staging', async (t) => {
  const f = await fixture(t)
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const productionStaging = join(f.outputDirectory, '.agent-production-staging-abc123')
  mkdirSync(productionStaging, { recursive: true })
  writeFileSync(join(productionStaging, 'partial.png'), 'unverified staging')
  const deleted = await f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision })
  assert.equal(deleted.status, 'deleted')
  assert.equal(existsSync(productionStaging), true)
  const preservedStaging = deleted.preserved.find((item) => item.item === 'production-staging')
  assert.ok(preservedStaging)
  assert.equal(preservedStaging.ownership, 'unverified')
  assert.equal(deleted.warnings.some((warning) => /production staging/i.test(warning)), true)
  assert.equal(existsSync(join(f.stateDirectory, intake.taskId + '.json')), true, 'unverified production staging retains verified state')
})

test('delete_agent_task recovers signed staging ownership after host restart', async (t) => {
  const f = await fixture(t)
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const staging = await writeProductionStagingOwnership(f, intake.taskId)
  await restartHost(f)

  const deleted = await f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision })
  assert.equal(deleted.status, 'deleted')
  assert.equal(existsSync(staging.stagingDirectory), false)
  assert.equal(existsSync(staging.receiptPath), false)
  assert.equal(deleted.removed.includes('production-staging'), true)
  assert.equal(deleted.preserved.some((item) => item.item.startsWith('production-staging')), false)
  assert.equal(existsSync(join(f.stateDirectory, intake.taskId + '.json')), false)
})

test('delete_agent_task cleans staging with a same-process owner after the task lease is acquired', async (t) => {
  const f = await fixture(t)
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const staging = await writeProductionStagingOwnership(f, intake.taskId, { ownerPid: process.pid })
  await restartHost(f)

  const deleted = await f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision })
  assert.equal(deleted.status, 'deleted')
  assert.equal(existsSync(staging.stagingDirectory), false, JSON.stringify(deleted))
  assert.equal(existsSync(staging.receiptPath), false)
  assert.equal(deleted.removed.includes('production-staging'), true)
  assert.equal(deleted.preserved.some((item) => item.item.startsWith('production-staging')), false, JSON.stringify(deleted))
  assert.equal(existsSync(join(f.stateDirectory, intake.taskId + '.json')), false)
})

test('delete_agent_task ignores another task’s active staging directory', async (t) => {
  const f = await fixture(t)
  const first = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const second = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const staging = await writeProductionStagingOwnership(f, second.taskId, { ownerPid: process.pid })

  const deleted = await f.call('delete_agent_task', { taskId: first.taskId, expectedRevision: first.revision })
  assert.equal(deleted.status, 'deleted')
  assert.equal(existsSync(staging.stagingDirectory), true)
  assert.equal(existsSync(staging.receiptPath), true)
  assert.equal(deleted.preserved.some((item) => /production-staging/i.test(item.item)), false, JSON.stringify(deleted))
  assert.equal(existsSync(join(f.stateDirectory, first.taskId + '.json')), false)
})

test('delete_agent_task preserves staging when its signed ownership receipt is malformed or mismatched', async (t) => {
  const cases = [
    { name: 'signature', prepare: (staging) => writeFileSync(staging.receiptPath, '{"payload":{},"signature":"invalid"}') },
    { name: 'task binding', prepare: async (f, intake) => writeProductionStagingOwnership(f, intake.taskId, { payloadTaskId: 'agent_task_' + 'a'.repeat(24) }) },
  ]
  for (const scenario of cases) {
    const f = await fixture(t)
    const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
    const staging = scenario.name === 'signature'
      ? await writeProductionStagingOwnership(f, intake.taskId)
      : await scenario.prepare(f, intake)
    if (scenario.name === 'signature') scenario.prepare(staging)
    await restartHost(f)

    const deleted = await f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision })
    assert.equal(deleted.status, 'deleted', scenario.name)
    assert.equal(existsSync(staging.stagingDirectory), true, scenario.name)
    assert.equal(existsSync(join(f.stateDirectory, intake.taskId + '.json')), true, scenario.name)
    assert.equal(deleted.warnings.some((warning) => /unverified ownership|ownership receipt/i.test(warning)), true, scenario.name)
  }
})

test('delete_agent_task preserves staging when its signed directory identity has changed', async (t) => {
  const f = await fixture(t)
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const staging = await writeProductionStagingOwnership(f, intake.taskId)
  const movedDirectory = staging.stagingDirectory + '-moved'
  renameSync(staging.stagingDirectory, movedDirectory)
  mkdirSync(staging.stagingDirectory)
  writeFileSync(join(staging.stagingDirectory, 'replacement.png'), 'replacement')
  await restartHost(f)

  const deleted = await f.call('delete_agent_task', { taskId: intake.taskId, expectedRevision: intake.revision })
  assert.equal(deleted.status, 'deleted')
  assert.equal(existsSync(staging.stagingDirectory), true)
  assert.equal(existsSync(movedDirectory), true)
  assert.equal(existsSync(join(f.stateDirectory, intake.taskId + '.json')), true)
  assert.equal(deleted.warnings.some((warning) => /unverified ownership/i.test(warning)), true)
})

test('lost operation lease aborts the long operation before it can commit task state', async (t) => {
  let releaseQuestion
  const questionGate = new Promise((resolve) => { releaseQuestion = resolve })
  let askedResolve
  const asked = new Promise((resolve) => { askedResolve = resolve })
  const f = await fixture(t, {}, {
    userQuestions: {
      ask: async (request) => {
        f.asks.push(request)
        if (request.questions.some((question) => question.id === 'lease-loss-question')) {
          askedResolve()
          await questionGate
          return { answers: [{ id: request.questions[0].id, selected: ['确认'] }] }
        }
        return confirmAll(request)
      },
    },
  })
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const grouped = await f.call('group_agent_images', {
    taskId: intake.taskId,
    expectedRevision: intake.revision,
    groups: [{ productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1' }],
  })
  const slowCall = f.call('ask_agent_user_once', {
    taskId: intake.taskId,
    expectedRevision: grouped.revision,
    questions: [{ id: 'lease-loss-question', code: 'lease-loss', kind: 'other', question: '慢问题', required: true }],
  })
  await asked
  // Remove the operation lease row while the long operation is still running.
  const db = new DatabaseSync(join(f.stateDirectory, 'host-task-operations.sqlite'))
  try {
    db.prepare('DELETE FROM host_task_leases WHERE task_id = ?').run(intake.taskId)
  } finally {
    db.close()
  }
  await new Promise((resolve) => setTimeout(resolve, 5600))
  releaseQuestion()
  await assert.rejects(slowCall, (error) => error?.code === 'CONFLICT' && /lease was lost|heartbeat/i.test(error?.message ?? ''))
  const persisted = await f.definitions.taskStore.load(intake.taskId)
  assert.equal(persisted.revision, grouped.revision)
  assert.equal(persisted.phase, 'analysis')
  assert.deepEqual(persisted.blockingQuestions, [])
})

test('production entry points fail closed on a cross-host pending publication receipt found on disk inside a task lease', async (t) => {
  const f = await fixture(t)
  const intake = await f.call('intake_agent_images', { images: [{ id: 'source-1', path: f.sourcePath }] })
  const pendingDirectory = join(f.stateDirectory, 'pending-publications')
  mkdirSync(pendingDirectory, { recursive: true })
  const receiptPath = join(pendingDirectory, intake.taskId + '.json')
  writeFileSync(receiptPath, '{"version":1,"taskId":"' + intake.taskId + '"}\n')
  await assert.rejects(
    f.call('start_agent_production', { taskId: intake.taskId, expectedRevision: intake.revision }),
    (error) => error?.code === 'PENDING_PUBLICATION' && /pending production publication/i.test(error?.message ?? ''),
  )
  // Mock the state snapshot as production for complete_agent_production; its lease check must still reject the disk receipt.
  const originalLoad = f.definitions.taskStore.load
  const originalWithLease = f.definitions.taskStore.withTaskLease
  f.definitions.taskStore.load = async () => ({ taskId: intake.taskId, revision: intake.revision, phase: 'production', productionAttempt: 1, productionRun: { attempt: 1 }, assets: [] })
  try {
    await assert.rejects(
      f.call('complete_agent_production', { taskId: intake.taskId, expectedRevision: intake.revision }),
      (error) => error?.code === 'PENDING_PUBLICATION' && /pending production publication/i.test(error?.message ?? ''),
    )
  } finally {
    f.definitions.taskStore.load = originalLoad
    f.definitions.taskStore.withTaskLease = originalWithLease
  }
  assert.equal(existsSync(receiptPath), true)
  assert.equal(f.asks.length, 0)
})
