import assert from 'node:assert/strict'
import test from 'node:test'
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTaskCloudBudget, CloudBudgetError } from '../cloud-budget.js'

const storageKey = 'cloud-budget-tests-storage-key-at-least-32-bytes-long'
const taskId = 'agent_task_000000000000000000000001'

async function fixture({ budgetCny = 0.05, storageKey: key = storageKey } = {}) {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'xxj-cloud-budget-'))
  const state = {
    taskId,
    phase: 'production',
    productionAttempt: 1,
    requirements: {
      authorization: {
        cloudProcessing: true,
        privacyAcknowledged: true,
        budgetCny,
      },
    },
  }
  let tail = Promise.resolve()
  const store = {
    async withTaskLease(leasedTaskId, work) {
      assert.equal(leasedTaskId, taskId)
      let release
      const previous = tail
      tail = new Promise((resolve) => { release = resolve })
      await previous
      try { return await work(state, async () => {}) } finally { release() }
    },
  }
  const makeBudget = (signingKey = key) => createTaskCloudBudget({ store, stateDirectory, storageKey: signingKey })
  return { stateDirectory, state, store, makeBudget, close: () => rm(stateDirectory, { recursive: true, force: true }) }
}

const reserveArgs = (overrides = {}) => ({
  taskId,
  productionAttempt: 1,
  idempotencyKey: 'generate:asset-1',
  costPerCallCny: 0.01,
  ...overrides,
})

async function budgetFiles(directory) {
  return (await readdir(directory)).filter((name) => name.startsWith('cloud-budget-') && name.endsWith('.json'))
}

test('reserves across attempts against one shared task authorization', async () => {
  const f = await fixture({ budgetCny: 0.025 })
  try {
    const budget = f.makeBudget()
    const first = await budget.reserve(reserveArgs())
    f.state.productionAttempt = 2
    f.state.productionRun = { attempt: 2 }
    const second = await budget.reserve(reserveArgs({ productionAttempt: 2, idempotencyKey: 'retry:asset-1' }))
    assert.notEqual(first.id, second.id)
    assert.equal(first.reservedCny, 0.01)
    await assert.rejects(budget.reserve(reserveArgs({ productionAttempt: 2, idempotencyKey: 'polish:asset-1' })), (error) => error instanceof CloudBudgetError && error.code === 'CLOUD_BUDGET_EXHAUSTED' && error.fallbackAllowed === true)
  } finally { await f.close() }
})

test('uses integer micro-yuan and rejects a sub-call-sized budget without rounding down', async () => {
  const f = await fixture({ budgetCny: 0.000001 })
  try {
    const budget = f.makeBudget()
    await budget.reserve(reserveArgs({ costPerCallCny: 0.0000001 }))
    await assert.rejects(budget.reserve(reserveArgs({ costPerCallCny: 0.0000001 })), /exceed/)
    await assert.rejects(budget.reserve(reserveArgs({ costPerCallCny: undefined })), (error) => error instanceof CloudBudgetError && error.code === 'CLOUD_BUDGET_COST_UNKNOWN' && error.fallbackAllowed === true)
    await assert.rejects(budget.reserve(reserveArgs({ costPerCallCny: NaN })), (error) => error instanceof CloudBudgetError && error.code === 'CLOUD_BUDGET_COST_UNKNOWN' && error.fallbackAllowed === true)
  } finally { await f.close() }
})

test('rounds authorization down and per-call upper bounds up to integer micro-yuan', async () => {
  const f = await fixture({ budgetCny: 0.0000001 })
  try {
    const budget = f.makeBudget()
    await assert.rejects(
      budget.reserve(reserveArgs({ costPerCallCny: 0.0000001 })),
      (error) => error instanceof CloudBudgetError && error.code === 'CLOUD_BUDGET_EXHAUSTED',
    )
  } finally { await f.close() }

  const g = await fixture({ budgetCny: 0.000002 })
  try {
    const budget = g.makeBudget()
    const reservation = await budget.reserve(reserveArgs({ costPerCallCny: 0.0000011 }))
    assert.equal(reservation.reservedCny, 0.000002)
    await assert.rejects(budget.reserve(reserveArgs({ costPerCallCny: 0.0000001 })), /exceed/)
  } finally { await g.close() }
})

test('serializes concurrent budget instances under the shared task lease', async () => {
  const f = await fixture({ budgetCny: 0.02 })
  try {
    const first = f.makeBudget()
    const second = f.makeBudget()
    const results = await Promise.allSettled([
      first.reserve(reserveArgs({ costPerCallCny: 0.015, idempotencyKey: 'parallel:a' })),
      second.reserve(reserveArgs({ costPerCallCny: 0.015, idempotencyKey: 'parallel:b' })),
    ])
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1)
    assert.equal(results.filter((result) => result.status === 'rejected').length, 1)
  } finally { await f.close() }
})

test('retries with the same idempotency key get unique conservative reservations', async () => {
  const f = await fixture({ budgetCny: 0.05 })
  try {
    const budget = f.makeBudget()
    const failedCall = await budget.reserve(reserveArgs({ costPerCallCny: 0.02 }))
    const retry = await budget.reserve(reserveArgs({ costPerCallCny: 0.02 }))
    assert.notEqual(failedCall.id, retry.id)
    assert.equal(failedCall.idempotencyKey, retry.idempotencyKey)
    // No usage means a transport failure remains charged at its full bound.
    const settled = await budget.settle({ taskId, reservation: failedCall })
    assert.equal(settled.chargedCny, 0.02)
    await assert.rejects(budget.reserve(reserveArgs({ costPerCallCny: 0.02 })), /exceed/)
  } finally { await f.close() }
})

test('settles verified actual costs once and makes the remaining budget reusable', async () => {
  const f = await fixture({ budgetCny: 0.03 })
  try {
    const budget = f.makeBudget()
    const reservation = await budget.reserve(reserveArgs({ costPerCallCny: 0.02 }))
    const first = await budget.settle({ taskId, reservation, usage: { actualCostCny: 0.0050001 } })
    assert.equal(first.chargedCny, 0.005001)
    const replay = await budget.settle({ taskId, reservation, usage: { actualCostCny: 0 } })
    assert.equal(replay.chargedCny, first.chargedCny)
    await budget.reserve(reserveArgs({ costPerCallCny: 0.024999, idempotencyKey: 'remaining' }))
    await assert.rejects(budget.reserve(reserveArgs({ costPerCallCny: 0.000001 })), /exceed/)
  } finally { await f.close() }
})

test('persists actual cost overruns and blocks later cloud requests after restart', async () => {
  const f = await fixture({ budgetCny: 1 })
  try {
    const budget = f.makeBudget()
    const reservation = await budget.reserve(reserveArgs())
    await assert.rejects(budget.settle({ taskId, reservation, usage: { actualCostCny: 0.02 } }), (error) => error.code === 'CLOUD_BUDGET_COST_BOUND_VIOLATED' && error.fallbackAllowed === false)
    const [name] = await budgetFiles(f.stateDirectory)
    const record = JSON.parse(await readFile(join(f.stateDirectory, name), 'utf8')).payload
    assert.equal(record.reservations[0].chargedMicros, '20000')
    await assert.rejects(f.makeBudget().reserve(reserveArgs()), (error) => error.code === 'CLOUD_BUDGET_COST_BOUND_VIOLATED' && error.fallbackAllowed === false)
  } finally { await f.close() }
})

test('restores outstanding reservations after constructing a new module instance', async () => {
  const f = await fixture({ budgetCny: 0.03 })
  try {
    const beforeRestart = f.makeBudget()
    await beforeRestart.reserve(reserveArgs({ costPerCallCny: 0.02 }))
    const afterRestart = f.makeBudget()
    await assert.rejects(afterRestart.reserve(reserveArgs({ costPerCallCny: 0.02 })), /exceed/)
    const recovered = await afterRestart.reserve(reserveArgs({ costPerCallCny: 0.01, idempotencyKey: 'after-restart' }))
    assert.equal(recovered.reservedCny, 0.01)
  } finally { await f.close() }
})

test('rejects tampered and wrong-key records without rewriting them', async () => {
  const f = await fixture({ budgetCny: 0.03 })
  try {
    const budget = f.makeBudget()
    await budget.reserve(reserveArgs())
    const [name] = await budgetFiles(f.stateDirectory)
    const path = join(f.stateDirectory, name)
    const original = await readFile(path, 'utf8')
    const stat = await lstat(path)
    await assert.rejects(f.makeBudget('wrong-cloud-budget-key-that-is-long-enough').reserve(reserveArgs()), (error) => error instanceof CloudBudgetError && error.code === 'CLOUD_BUDGET_STATE_INVALID' && error.fallbackAllowed === false)
    assert.equal(await readFile(path, 'utf8'), original)
    const envelope = JSON.parse(original)
    envelope.payload.reservations[0].chargedMicros = '0'
    await writeFile(path, JSON.stringify(envelope) + '\n')
    const tampered = await readFile(path, 'utf8')
    await assert.rejects(budget.reserve(reserveArgs({ idempotencyKey: 'must-not-write' })), (error) => error instanceof CloudBudgetError && error.code === 'CLOUD_BUDGET_STATE_INVALID' && error.fallbackAllowed === false)
    assert.equal(await readFile(path, 'utf8'), tampered)
    assert.equal((await lstat(path)).ino, stat.ino)
  } finally { await f.close() }
})

test('refuses prior cloud usage when no signed budget ledger exists', async () => {
  const f = await fixture({ budgetCny: 0.05 })
  try {
    f.state.productionRun = { attempt: 1, execution: { routes: [{ cloudCalls: 1 }] } }
    const budget = f.makeBudget()
    await assert.rejects(budget.reserve(reserveArgs()), (error) => error instanceof CloudBudgetError && error.code === 'CLOUD_BUDGET_HISTORY_UNKNOWN' && error.fallbackAllowed === false)
    assert.deepEqual(await budgetFiles(f.stateDirectory), [])
  } finally { await f.close() }
})

test('requires production attempt and both cloud/privacy authorizations', async () => {
  const f = await fixture()
  try {
    const budget = f.makeBudget()
    await assert.rejects(budget.reserve(reserveArgs({ productionAttempt: 2 })), /attempt/)
    f.state.requirements.authorization.privacyAcknowledged = false
    await assert.rejects(budget.reserve(reserveArgs()), /authorization/)
    f.state.requirements.authorization.privacyAcknowledged = true
    f.state.requirements.authorization.cloudProcessing = false
    await assert.rejects(budget.reserve(reserveArgs()), /authorization/)
  } finally { await f.close() }
})
