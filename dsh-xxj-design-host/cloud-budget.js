import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises'
import { isAbsolute, parse, relative, resolve, sep } from 'node:path'

const RECORD_VERSION = 1
const MICROS_PER_CNY = 1_000_000n
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const RESERVATION_ID_PATTERN = /^[0-9a-f-]{36}$/i

export class CloudBudgetError extends Error {
  constructor(message = 'Cloud budget request was refused', code = 'CLOUD_BUDGET_REJECTED', fallbackAllowed = false) {
    super(message)
    this.name = 'CloudBudgetError'
    this.code = code
    this.fallbackAllowed = fallbackAllowed
  }
}

function fail(message, code, fallbackAllowed = false) {
  throw new CloudBudgetError(message, code, fallbackAllowed)
}

function checkSignal(signal) {
  if (signal?.aborted) fail('Cloud budget request was cancelled', 'CLOUD_BUDGET_CANCELLED')
}

function amountToMicros(value, label, { allowZero = false, code = 'CLOUD_BUDGET_INVALID_AMOUNT', fallbackAllowed = false, rounding = 'ceil' } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
    fail(label + ' must be a finite positive CNY amount', code, fallbackAllowed)
  }
  const text = value.toString().toLowerCase()
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(text)
  if (!match) fail(label + ' must be a finite positive CNY amount', code)

  const fraction = match[2] ?? ''
  const exponent = Number(match[3] ?? 0)
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100) fail(label + ' is outside the supported range', code, fallbackAllowed)
  const digits = BigInt(match[1] + fraction)
  const scale = 6 - fraction.length + exponent
  const micros = scale >= 0
    ? digits * (10n ** BigInt(scale))
    : rounding === 'floor'
      ? digits / (10n ** BigInt(-scale))
      : (digits + (10n ** BigInt(-scale)) - 1n) / (10n ** BigInt(-scale))
  if ((!allowZero && micros <= 0n) || micros > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail(label + ' is outside the supported range', code, fallbackAllowed)
  }
  return micros
}

function microsToCny(micros) {
  const whole = micros / MICROS_PER_CNY
  const fraction = String(micros % MICROS_PER_CNY).padStart(6, '0').replace(/0+$/, '')
  return fraction ? Number(String(whole) + '.' + fraction) : Number(whole)
}

function keyBytes(storageKey) {
  if (typeof storageKey === 'string' && storageKey.length >= 32) return Buffer.from(storageKey, 'utf8')
  if (storageKey instanceof Uint8Array && storageKey.byteLength >= 32) return Buffer.from(storageKey)
  fail('Cloud budget signing key is unavailable', 'CLOUD_BUDGET_STATE_INVALID')
}

function signature(payload, key) {
  return createHmac('sha256', key).update(JSON.stringify(payload)).digest('hex')
}

function equalSignature(left, right) {
  if (typeof left !== 'string' || !/^[0-9a-f]{64}$/.test(left) || typeof right !== 'string') return false
  const expected = Buffer.from(left, 'hex')
  const actual = Buffer.from(right, 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return Boolean(rel) && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

async function assertRealDirectoryChain(directory) {
  const absolute = resolve(directory)
  const parsedRoot = parse(absolute).root
  const pieces = absolute.slice(parsedRoot.length).split(sep).filter(Boolean)
  let current = parsedRoot
  const rootInfo = await lstat(current)
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) fail('Cloud budget state directory is unsafe', 'CLOUD_BUDGET_STATE_INVALID')
  for (const piece of pieces) {
    current = resolve(current, piece)
    const info = await lstat(current)
    if (info.isSymbolicLink() || !info.isDirectory()) fail('Cloud budget state directory is unsafe', 'CLOUD_BUDGET_STATE_INVALID')
  }
  const canonical = await realpath(absolute)
  if (canonical !== absolute) fail('Cloud budget state directory is unsafe', 'CLOUD_BUDGET_STATE_INVALID')
  return { path: absolute, canonical, info: await lstat(absolute) }
}

function recordPath(directory, taskId) {
  const digest = createHmac('sha256', 'xxj-cloud-budget-task-path-v1').update(taskId).digest('hex')
  return resolve(directory, 'cloud-budget-' + digest + '.json')
}

async function readRecord(path, directory, taskId, key) {
  let info
  try { info = await lstat(path) } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || !isInside(directory, await realpath(path))) {
    fail('Cloud budget record is unsafe or invalid', 'CLOUD_BUDGET_STATE_INVALID')
  }
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.nlink !== 1) fail('Cloud budget record is unsafe or invalid')
    const raw = await handle.readFile('utf8')
    const after = await handle.stat()
    if (after.dev !== info.dev || after.ino !== info.ino || after.nlink !== 1) fail('Cloud budget record is unsafe or invalid')
    let envelope
    try { envelope = JSON.parse(raw) } catch { fail('Cloud budget record is invalid', 'CLOUD_BUDGET_STATE_INVALID') }
    const payload = envelope?.payload
    if (!payload || payload.version !== RECORD_VERSION || payload.taskId !== taskId || !Array.isArray(payload.reservations) || !equalSignature(envelope.mac, signature(payload, key))) {
      fail('Cloud budget record is invalid or unauthenticated', 'CLOUD_BUDGET_STATE_INVALID')
    }
    return payload
  } finally {
    await handle.close()
  }
}

async function syncDirectory(directory) {
  if (process.platform === 'win32') return
  const handle = await open(directory, constants.O_RDONLY)
  try { await handle.sync() } finally { await handle.close() }
}

async function writeRecord(path, directory, payload, key) {
  const parentBefore = await assertRealDirectoryChain(directory)
  const temporary = resolve(directory, '.cloud-budget-' + randomUUID() + '.tmp')
  const body = JSON.stringify({ payload, mac: signature(payload, key) }) + '\n'
  let handle
  let created
  try {
    handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600)
    created = await handle.stat()
    if (!created.isFile() || created.nlink !== 1) fail('Cloud budget record could not be created safely')
    await handle.writeFile(body, 'utf8')
    await handle.sync()
    const after = await handle.stat()
    if (after.dev !== created.dev || after.ino !== created.ino || after.nlink !== 1) fail('Cloud budget record changed while being written')
    await handle.close()
    handle = undefined
    const parentAfter = await assertRealDirectoryChain(directory)
    if (parentAfter.info.dev !== parentBefore.info.dev || parentAfter.info.ino !== parentBefore.info.ino) fail('Cloud budget state directory changed')
    await rename(temporary, path)
    await syncDirectory(directory)
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    if (created) {
      try {
        const current = await lstat(temporary)
        if (!current.isSymbolicLink() && current.isFile() && current.nlink === 1 && current.dev === created.dev && current.ino === created.ino) await unlink(temporary)
      } catch { /* Keep unverified paths untouched. */ }
    }
    if (error instanceof CloudBudgetError) throw error
    fail('Cloud budget record could not be durably saved', 'CLOUD_BUDGET_STATE_UNAVAILABLE')
  }
}

function hasHistoricalCloudUsage(state) {
  const routes = state?.productionRun?.routes ?? state?.productionRun?.execution?.routes
  return Array.isArray(routes) && routes.some((route) => Number.isFinite(route?.cloudCalls) && route.cloudCalls > 0)
}

function assertTaskAuthorization(state, taskId, productionAttempt) {
  if (state?.taskId !== taskId || state.phase !== 'production') fail('Cloud budget is available only for the current production task', 'CLOUD_BUDGET_NOT_AUTHORIZED')
  const persistedAttempt = state.productionRun?.attempt ?? state.productionAttempt ?? 1
  if (!Number.isSafeInteger(productionAttempt) || productionAttempt < 1 || persistedAttempt !== productionAttempt) {
    fail('Cloud budget production attempt does not match task state', 'CLOUD_BUDGET_ATTEMPT_MISMATCH')
  }
  const authorization = state.requirements?.authorization
  if (authorization?.cloudProcessing !== true || authorization?.privacyAcknowledged !== true) {
    fail('Cloud processing authorization is required', 'CLOUD_BUDGET_NOT_AUTHORIZED')
  }
  if (typeof authorization.budgetCny !== 'number' || !Number.isFinite(authorization.budgetCny) || authorization.budgetCny <= 0) {
    fail('Authorized task budget must be a finite positive CNY amount', 'CLOUD_BUDGET_NOT_AUTHORIZED')
  }
  return amountToMicros(authorization.budgetCny, 'Authorized task budget', { allowZero: true, rounding: 'floor' })
}

export function createTaskCloudBudget({ store, stateDirectory, storageKey } = {}) {
  if (!store || typeof store.withTaskLease !== 'function') fail('A task store with withTaskLease is required')
  if (typeof stateDirectory !== 'string' || !stateDirectory.trim()) fail('Cloud budget state directory is required')
  const key = keyBytes(storageKey)

  async function withRecord(taskId, signal, work) {
    if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) fail('Invalid cloud budget task id')
    checkSignal(signal)
    return store.withTaskLease(taskId, async (state) => {
      checkSignal(signal)
      const taskBudgetMicros = assertTaskAuthorization(state, taskId, work.productionAttempt)
      const directory = await assertRealDirectoryChain(stateDirectory)
      const path = recordPath(directory.path, taskId)
      const record = await readRecord(path, directory.path, taskId, key)
      if (!record && hasHistoricalCloudUsage(state)) {
        fail('Historical cloud usage exists without a verifiable budget ledger', 'CLOUD_BUDGET_HISTORY_UNKNOWN')
      }
      const ledger = record ?? {
        version: RECORD_VERSION,
        taskId,
        reservations: [],
      }
      const result = await work.run({ record: ledger, path, directory: directory.path, taskBudgetMicros })
      return result
    })
  }

  async function reserve({ taskId, productionAttempt, idempotencyKey, costPerCallCny, signal } = {}) {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0 || idempotencyKey.length > 512) {
      fail('A valid idempotency key is required', 'CLOUD_BUDGET_INVALID_INPUT')
    }
    const boundMicros = amountToMicros(costPerCallCny, 'Per-call CNY upper bound', {
      code: 'CLOUD_BUDGET_COST_UNKNOWN',
      fallbackAllowed: true,
      rounding: 'ceil',
    })
    return withRecord(taskId, signal, {
      productionAttempt,
      run: async ({ record, path, directory, taskBudgetMicros }) => {
        checkSignal(signal)
        if (record.costBoundViolated) fail('Cloud pricing exceeded a reserved bound; further cloud requests are blocked', 'CLOUD_BUDGET_COST_BOUND_VIOLATED')
        const committedMicros = record.reservations.reduce((sum, item) => {
          return sum + BigInt(item.chargedMicros ?? item.boundMicros)
        }, 0n)
        if (committedMicros + boundMicros > taskBudgetMicros) {
          fail('Cloud budget would exceed the authorized task limit', 'CLOUD_BUDGET_EXHAUSTED', true)
        }

        const entry = {
          id: randomUUID(),
          taskId,
          productionAttempt,
          idempotencyKey,
          boundMicros: boundMicros.toString(),
          chargedMicros: boundMicros.toString(),
          status: 'reserved',
        }
        record.reservations.push(entry)
        await writeRecord(path, directory, record, key)
        return {
          id: entry.id,
          taskId,
          productionAttempt,
          idempotencyKey,
          costBoundCny: microsToCny(boundMicros),
          reservedCny: microsToCny(boundMicros),
          status: entry.status,
        }
      },
    })
  }

  async function settle({ taskId, reservation, usage, signal } = {}) {
    if (!reservation || typeof reservation !== 'object' || typeof reservation.id !== 'string' || !RESERVATION_ID_PATTERN.test(reservation.id)) {
      fail('A valid cloud budget reservation is required')
    }
    return withRecord(taskId, signal, {
      productionAttempt: reservation.productionAttempt,
      run: async ({ record, path, directory }) => {
        checkSignal(signal)
        const entry = record.reservations.find((item) => item.id === reservation.id)
        if (!entry || entry.taskId !== taskId || entry.productionAttempt !== reservation.productionAttempt) fail('Cloud budget reservation was not found')
        if (entry.status === 'settled') return {
          id: entry.id,
          taskId,
          productionAttempt: entry.productionAttempt,
          chargedCny: microsToCny(BigInt(entry.chargedMicros)),
          status: 'settled',
        }
        if (usage !== undefined) {
          if (!usage || typeof usage !== 'object' || !Object.hasOwn(usage, 'actualCostCny')) fail('Usage must provide a trusted actualCostCny amount')
          const actualMicros = amountToMicros(usage.actualCostCny, 'Actual CNY usage', { allowZero: true })
          if (actualMicros > BigInt(entry.boundMicros)) record.costBoundViolated = true
          entry.chargedMicros = actualMicros.toString()
        }
        // With no verified actual cost, the original upper bound remains consumed.
        entry.status = 'settled'
        await writeRecord(path, directory, record, key)
        if (record.costBoundViolated) fail('Actual cloud usage exceeds its reserved bound; further cloud requests are blocked', 'CLOUD_BUDGET_COST_BOUND_VIOLATED')
        return {
          id: entry.id,
          taskId,
          productionAttempt: entry.productionAttempt,
          chargedCny: microsToCny(BigInt(entry.chargedMicros)),
          status: 'settled',
        }
      },
    })
  }

  return { reserve, settle }
}
