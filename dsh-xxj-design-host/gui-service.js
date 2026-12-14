import { createHash, randomUUID } from 'node:crypto'
import { constants, existsSync, realpathSync } from 'node:fs'
import { link, lstat, mkdir, open, opendir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { assertComfyWorkflow, CloudProvider, parseComfyWorkflow, SeedreamImagesTransport } from 'dsh-xxj-design'
import { CAPABILITY_MANIFEST, DEFAULT_SETTINGS, SECRET_REF_PATTERN, defaultSettings, normalizeCloudModels, normalizeSettings, validateSettings } from './client/ui-core.js'
import { GuiDetailError, projectTaskDetail, readTaskMedia } from './gui-detail.js'
import { GuiTaskUploadError, uploadTaskImages } from './gui-task-upload.js'
import { createCredentialRecordAdapter } from './credentials.js'

const MAX_JSON_BYTES = 1024 * 1024
const MODEL_CACHE_MS = 60_000
const SECRET_REF = 'dsh-xxj-design/cloud-api-key'
const CREDENTIAL_KEY = 'dsh-xxj-design-host/cloud-api-key'

function sameNativePath(left, right) {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function isNativePathInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}

async function validateNativeDirectoryChain(path, label) {
  let current = resolve(path)
  while (true) {
    let stat
    try { stat = await lstat(current) }
    catch (error) {
      if (error?.code === 'ENOENT') fail('VALIDATION', label + ' does not exist')
      throw error
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail('VALIDATION', label + ' must contain only real directories and must not contain a symbolic link or junction')
    let canonical
    try { canonical = realpathSync.native(current) }
    catch (error) {
      if (error?.code === 'ENOENT') fail('VALIDATION', label + ' does not exist')
      throw error
    }
    if (!sameNativePath(current, canonical)) fail('VALIDATION', label + ' must not traverse a symbolic link or junction')
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

async function inspectNativeDirectory(path, label, allowMissing = false) {
  const target = resolve(path)
  let current = target
  while (true) {
    let stat
    try { stat = await lstat(current) }
    catch (error) {
      if (error?.code !== 'ENOENT') throw error
      if (!allowMissing) fail('VALIDATION', label + ' does not exist')
      const parent = dirname(current)
      if (parent === current) fail('VALIDATION', label + ' cannot be created')
      current = parent
      continue
    }
    await validateNativeDirectoryChain(current, label)
    const canonicalPath = realpathSync.native(current)
    return { exists: sameNativePath(current, target), path: current, canonicalPath, stat }
  }
}

class GuiError extends Error {
  constructor(code, message, status = 400, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.code = code
    this.status = status
  }
}

function fail(code, message, status, cause) { throw new GuiError(code, message, status, cause) }
function attachCleanupError(primary, cleanup) {
  if (primary === null || (typeof primary !== 'object' && typeof primary !== 'function')) return
  const target = primary
  if (target.cleanupError === undefined) target.cleanupError = cleanup
  else if (Array.isArray(target.cleanupError)) target.cleanupError.push(cleanup)
  else target.cleanupError = [target.cleanupError, cleanup]
}
function assertSupportedExecution(settings) {
  if (settings.mode === 'local') {
    if (settings.selectedProvider !== 'comfyui' || settings.features.cloudEnhancement) fail('UNSUPPORTED', 'Local execution requires ComfyUI with cloud enhancement disabled', 503)
    return
  }
  if (settings.mode === 'mixed') {
    if (settings.selectedProvider !== 'openai-compat') fail('UNSUPPORTED', 'Mixed execution requires the OpenAI-compatible primary provider', 503)
    if (!settings.cloudGrant || !settings.features.cloudEnhancement) fail('UNAUTHORIZED', 'Mixed execution requires configuration-level cloud authorization and cloud enhancement', 403)
    if (!settings.cloudModel || !settings.cloudSecretRef) fail('VALIDATION', 'Mixed execution requires a cloud model and credential reference', 400)
    return
  }
  fail('UNSUPPORTED', 'Cloud-only execution is not implemented; use local or mixed mode', 503)
}
function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function canonical(value) { return JSON.stringify(value, Object.keys(value).sort()) }
function digest(value) { return createHash('sha256').update(value).digest('hex') }
function safeError(error) {
  if (error instanceof GuiError || error instanceof GuiDetailError || error instanceof GuiTaskUploadError) return error
  return new GuiError('INTERNAL', 'GUI operation failed', 500)
}
function boundedJson(value, label) {
  if (typeof value !== 'string') fail('VALIDATION', label + ' must be a JSON string')
  if (Buffer.byteLength(value, 'utf8') > MAX_JSON_BYTES) fail('VALIDATION', label + ' exceeds 1 MiB')
  let parsed
  try { parsed = JSON.parse(value) } catch { fail('VALIDATION', label + ' is not valid JSON') }
  const seen = new Set()
  const walk = (item, depth) => {
    if (depth > 64) fail('VALIDATION', label + ' is nested too deeply')
    if (item === null || typeof item !== 'object') return
    if (seen.has(item)) fail('VALIDATION', label + ' must not contain cycles')
    seen.add(item)
    if (Array.isArray(item)) { if (item.length > 5000) fail('VALIDATION', label + ' has too many entries'); for (const child of item) walk(child, depth + 1) }
    else { for (const child of Object.values(item)) walk(child, depth + 1) }
  }
  walk(parsed, 0)
  return parsed
}

const TASK_ID_PATTERN = /^agent_task_[a-f0-9]{24}$/
const TASK_STATE_FILE = /^agent_task_[a-f0-9]{24}\.json$/
const TASK_LIST_DEFAULT_LIMIT = 100
const TASK_LIST_MAX_LIMIT = 500
const TASK_LIST_MAX_UNREADABLE = 100
const TASK_LIST_MAX_SCAN_ENTRIES = 20_000
const TASK_LIST_MAX_TASK_FILES = 10_000

function taskProjection(state) {
  return {
    taskId: state.taskId,
    revision: state.revision,
    phase: state.phase,
    productCount: state.groups.length,
    sourceImageCount: state.sourceImages.length,
    assetCount: state.assets.length,
    selectedDirectionCount: Object.keys(state.selectedDirections).length,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  }
}

async function validateDirectoryChain(path, label) {
  let current = resolve(path)
  while (true) {
    let stat
    try { stat = await lstat(current) }
    catch (error) {
      if (error?.code === 'ENOENT') fail('VALIDATION', label + ' directory does not exist')
      throw error
    }
    if (stat.isSymbolicLink()) fail('VALIDATION', label + ' must not pass through a symbolic link or junction')
    if (!stat.isDirectory()) fail('VALIDATION', label + ' must be a real directory')
    let canonical
    try { canonical = await realpath(current) }
    catch (error) {
      if (error?.code === 'ENOENT') fail('VALIDATION', label + ' directory cannot be resolved')
      throw error
    }
    const samePath = process.platform === 'win32' ? canonical.toLowerCase() === current.toLowerCase() : canonical === current
    if (!samePath) fail('VALIDATION', label + ' must not pass through a symbolic link or junction')
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

/** Lists only verified committed task projections; it never recovers intents or migrates state. */
export function createAgentTaskReader({ taskStore, openDirectory = opendir, openFile = open }) {
  if (!taskStore || typeof taskStore.peek !== 'function') throw new Error('A verified task store is required')
  return {
    directory: taskStore.directory,
    async read(taskId) {
      if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) fail('VALIDATION', 'Invalid agent task ID')
      return taskStore.peek(taskId)
    },
    async list(input = {}) {
      if (!isRecord(input)) fail('VALIDATION', 'Task list input must be an object')
      const limit = input.limit ?? TASK_LIST_DEFAULT_LIMIT
      const offset = input.offset ?? 0
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > TASK_LIST_MAX_LIMIT) fail('VALIDATION', 'Task list limit must be between 1 and ' + TASK_LIST_MAX_LIMIT)
      if (!Number.isSafeInteger(offset) || offset < 0) fail('VALIDATION', 'Task list offset must be a non-negative integer')
      const empty = () => ({ tasks: [], unreadable: [], unreadableTotal: 0, unreadableTruncated: false, pageUnreadable: [], pageUnreadableTotal: 0, pageUnreadableTruncated: false, limit, offset, total: 0, totalReadable: 0, totalRecognized: 0, pageReadable: 0, hasMore: false })
      const rootPath = taskStore.directory
      let rootHandle
      try { rootHandle = await open(rootPath, 'r') }
      catch (error) { if (error?.code === 'ENOENT') return empty(); throw error }
      let failure
      let sentinelName
      let sentinelPath
      let sentinelStat
      try {
        const heldRoot = await rootHandle.stat()
        const expectedRootPath = resolve(rootPath)
        const assertRootUnchanged = async () => {
          if (resolve(taskStore.directory) !== expectedRootPath) fail('CONFLICT', 'Task state root changed while listing tasks', 409)
          await validateDirectoryChain(rootPath, 'Task state root')
          const current = await lstat(rootPath)
          if (current.isSymbolicLink() || !current.isDirectory() || current.dev !== heldRoot.dev || current.ino !== heldRoot.ino) fail('CONFLICT', 'Task state root changed while listing tasks', 409)
        }
        await assertRootUnchanged()
        sentinelName = '.gui-task-binding-' + randomUUID()
        sentinelPath = join(rootPath, sentinelName)
        const sentinelHandle = await openFile(sentinelPath, 'wx')
        let sentinelOpenError
        try { sentinelStat = await sentinelHandle.stat() }
        catch (error) { sentinelOpenError = error }
        try { await sentinelHandle.close() }
        catch (error) {
          if (sentinelOpenError !== undefined) attachCleanupError(sentinelOpenError, error)
          else throw error
        }
        if (sentinelOpenError !== undefined) throw sentinelOpenError
        if (!sentinelStat.isFile() || sentinelStat.nlink !== 1) fail('CONFLICT', 'Task state root binding failed', 409)
        const assertSentinel = async () => {
          await assertRootUnchanged()
          const info = await lstat(sentinelPath)
          if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.dev !== sentinelStat.dev || info.ino !== sentinelStat.ino) fail('CONFLICT', 'Task state directory binding changed while listing tasks', 409)
        }
        let directory
        const candidates = []
        let sawSentinel = false
        const unreadable = []
        const pageUnreadable = []
        let unreadableTotal = 0
        let pageUnreadableTotal = 0
        let recognizedCount = 0
        let entriesSeen = 0
        const noteUnreadable = (taskId) => {
          unreadableTotal += 1
          unreadable.push({ taskId, message: '无法验证已持久化任务' })
        }
        const notePageUnreadable = (taskId) => {
          pageUnreadableTotal += 1
          pageUnreadable.push({ taskId, message: '无法验证已持久化任务' })
        }
        try {
          await assertSentinel()
          directory = await openDirectory(rootPath)
          await assertSentinel()
          for await (const entry of directory) {
            await assertSentinel()
            if (entry.name === sentinelName) sawSentinel = true
            entriesSeen += 1
            if (entriesSeen > TASK_LIST_MAX_SCAN_ENTRIES) fail('VALIDATION', 'Task state directory exceeds the safe scan limit', 422)
            if (!TASK_STATE_FILE.test(entry.name)) continue
            recognizedCount += 1
            if (recognizedCount > TASK_LIST_MAX_TASK_FILES) fail('VALIDATION', 'Task state directory contains too many task files', 422)
            const taskId = entry.name.slice(0, -5)
            try {
              const info = await lstat(join(rootPath, entry.name))
              if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) throw new Error('Task state is not a regular single-link file')
              candidates.push({ taskId, mtimeMs: info.mtimeMs })
            } catch { noteUnreadable(taskId) }
          }
          if (!sawSentinel) fail('CONFLICT', 'Task state enumeration is not bound to the verified root', 409)
        } catch (error) {
          failure = error
          throw error
        } finally {
          if (directory !== undefined) {
            try { await directory.close() }
            catch (error) {
              if (error?.code !== 'ERR_DIR_CLOSED') {
                if (failure === undefined) throw error
                attachCleanupError(failure, error)
              }
            }
          }
        }
          await assertSentinel()
          candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.taskId.localeCompare(b.taskId))
        const selected = candidates.slice(offset, offset + limit)
        const tasks = []
        for (const candidate of selected) {
          await assertSentinel()
          try { tasks.push(taskProjection(await taskStore.peek(candidate.taskId, { assertRoot: assertSentinel }))) }
          catch (error) {
            if (error instanceof GuiError && error.code === 'CONFLICT') throw error
            notePageUnreadable(candidate.taskId)
          }
          await assertSentinel()
        }
        await assertSentinel()
        unreadable.sort((a, b) => a.taskId.localeCompare(b.taskId))
        pageUnreadable.sort((a, b) => a.taskId.localeCompare(b.taskId))
        return {
          tasks,
          unreadable: unreadable.slice(0, TASK_LIST_MAX_UNREADABLE),
          unreadableTotal,
          unreadableTruncated: unreadableTotal > TASK_LIST_MAX_UNREADABLE,
          pageUnreadable: pageUnreadable.slice(0, TASK_LIST_MAX_UNREADABLE),
          pageUnreadableTotal,
          pageUnreadableTruncated: pageUnreadableTotal > TASK_LIST_MAX_UNREADABLE,
          limit,
          offset,
          total: candidates.length,
          totalReadable: candidates.length,
          totalRecognized: recognizedCount,
          pageReadable: tasks.length,
          hasMore: offset + selected.length < candidates.length,
        }
      } catch (error) {
        failure = error
        throw error
      } finally {
        if (sentinelStat !== undefined) {
          try {
            const current = await lstat(sentinelPath)
            if (!current.isSymbolicLink() && current.isFile() && current.nlink === 1 && current.dev === sentinelStat.dev && current.ino === sentinelStat.ino) await rm(sentinelPath)
          } catch (error) {
            if (error?.code !== 'ENOENT') {
              if (failure === undefined) throw error
              attachCleanupError(failure, error)
            }
          }
        }
        try { await rootHandle.close() }
        catch (error) {
          if (failure === undefined) throw error
          attachCleanupError(failure, error)
        }
      }
    },
  }
}

export function createAgentGuiService(options = {}) {
  const settingsPath = resolve(options.settingsPath || join(options.stateDirectory || '.', 'gui-settings.json'))
  const workflowDirectory = resolve(options.workflowDirectory || join(dirname(settingsPath), 'gui-workflows'))
  const builtinWorkflowPath = options.workflowPath ? resolve(options.workflowPath) : ''
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const openFile = options.openFile || open
  const readSecret = options.readSecret
  const setSecret = options.setSecret
  const unsetSecret = options.unsetSecret
  const settingsStore = options.settingsStore
  const credentialRecord = options.credentialRecord
  const taskReader = options.taskReader
  const taskStore = options.taskStore
  const stateDirectory = options.stateDirectory
  const storageKey = options.storageKey
  const mediaAllowedRoots = Array.isArray(options.mediaAllowedRoots) ? options.mediaAllowedRoots.filter((root) => typeof root === 'string' && root).map((root) => resolve(root)) : []
  const now = options.now || (() => new Date())
  let persisted
  let tail = Promise.resolve()
  const modelCache = new Map()

  const enqueue = (operation) => {
    const next = tail.then(operation, operation)
    tail = next.catch(() => undefined)
    return next
  }

  const settingsDirectory = dirname(settingsPath)
  const settingsStateDirectory = typeof options.stateDirectory === 'string' && options.stateDirectory ? resolve(options.stateDirectory) : ''

  function assertSettingsDirectoryContainment(directoryPath, canonicalDirectory = directoryPath) {
    if (!settingsStateDirectory) return
    if (!isNativePathInside(settingsStateDirectory, directoryPath) || !isNativePathInside(settingsStateDirectory, canonicalDirectory)) {
      fail('VALIDATION', 'GUI settings must remain inside the agent state directory')
    }
  }

  async function inspectSettingsDirectory(allowMissing = false) {
    const inspected = await inspectNativeDirectory(settingsDirectory, 'GUI settings directory', allowMissing)
    if (!inspected.exists) return { token: null, nearest: inspected }
    assertSettingsDirectoryContainment(settingsDirectory, inspected.canonicalPath)
    return {
      token: {
        path: settingsDirectory,
        canonicalPath: inspected.canonicalPath,
        dev: inspected.stat.dev,
        ino: inspected.stat.ino,
      },
      nearest: inspected,
    }
  }

  async function assertSettingsDirectoryToken(token) {
    if (!token || !sameNativePath(token.path, settingsDirectory)) fail('CONFLICT', 'GUI settings directory identity is unavailable', 409)
    await validateNativeDirectoryChain(token.path, 'GUI settings directory')
    const stat = await lstat(token.path)
    const canonicalPath = realpathSync.native(token.path)
    if (stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== token.dev || stat.ino !== token.ino || !sameNativePath(canonicalPath, token.canonicalPath)) {
      fail('CONFLICT', 'GUI settings directory changed while it was being accessed', 409)
    }
    assertSettingsDirectoryContainment(token.path, canonicalPath)
  }

  async function ensureSettingsDirectory() {
    assertSettingsDirectoryContainment(settingsDirectory)
    const before = await inspectSettingsDirectory(true)
    await mkdir(settingsDirectory, { recursive: true })
    const after = await inspectSettingsDirectory(false)
    if (before.nearest) {
      const current = await lstat(before.nearest.path)
      const canonicalPath = realpathSync.native(before.nearest.path)
      if (current.isSymbolicLink() || !current.isDirectory() || current.dev !== before.nearest.stat.dev || current.ino !== before.nearest.stat.ino || !sameNativePath(canonicalPath, before.nearest.canonicalPath)) {
        fail('CONFLICT', 'GUI settings directory changed while it was being created', 409)
      }
    }
    await assertSettingsDirectoryToken(after.token)
    return after.token
  }

  async function captureSettingsFileToken(path, directoryToken, label = 'GUI settings') {
    await assertSettingsDirectoryToken(directoryToken)
    let stat
    try { stat = await lstat(path) }
    catch (error) {
      if (error?.code === 'ENOENT') fail('CONFLICT', label + ' does not exist', 409)
      throw error
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) fail('VALIDATION', label + ' must be a regular file and must not be a symbolic link or hard link')
    let canonicalPath
    try { canonicalPath = realpathSync.native(path) }
    catch (error) {
      if (error?.code === 'ENOENT') fail('CONFLICT', label + ' does not exist', 409)
      throw error
    }
    if (!sameNativePath(canonicalPath, path) || !sameNativePath(dirname(canonicalPath), directoryToken.canonicalPath)) {
      fail('VALIDATION', label + ' must remain directly inside the GUI settings directory')
    }
    return {
      path,
      canonicalPath,
      canonicalParent: directoryToken.canonicalPath,
      parentDevice: directoryToken.dev,
      parentInode: directoryToken.ino,
      dev: stat.dev,
      ino: stat.ino,
      nlink: stat.nlink,
    }
  }

  async function assertSettingsFileToken(token, label = 'GUI settings') {
    if (!token) fail('CONFLICT', label + ' identity is unavailable', 409)
    const directoryToken = { path: token.canonicalParent, canonicalPath: token.canonicalParent, dev: token.parentDevice, ino: token.parentInode }
    await assertSettingsDirectoryToken(directoryToken)
    const current = await captureSettingsFileToken(token.path, directoryToken, label)
    if (current.dev !== token.dev || current.ino !== token.ino || current.nlink !== token.nlink || !sameNativePath(current.canonicalPath, token.canonicalPath)) {
      fail('CONFLICT', label + ' changed while it was being accessed', 409)
    }
  }

  async function inspectSettingsFile(directoryToken, allowMissing = false) {
    await assertSettingsDirectoryToken(directoryToken)
    try { await lstat(settingsPath) }
    catch (error) {
      if (error?.code === 'ENOENT' && allowMissing) {
        await assertSettingsDirectoryToken(directoryToken)
        return null
      }
      throw error
    }
    return captureSettingsFileToken(settingsPath, directoryToken)
  }

  async function assertSettingsFileAbsent(directoryToken) {
    await assertSettingsDirectoryToken(directoryToken)
    try { await lstat(settingsPath) }
    catch (error) {
      if (error?.code === 'ENOENT') {
        await assertSettingsDirectoryToken(directoryToken)
        return
      }
      throw error
    }
    fail('CONFLICT', 'GUI settings changed while they were being saved', 409)
  }

  async function readSettingsBytes(token) {
    await assertSettingsFileToken(token)
    const handle = await openFile(token.canonicalPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    let failure
    let bytes
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1 || opened.dev !== token.dev || opened.ino !== token.ino) {
        fail('CONFLICT', 'GUI settings changed while they were being opened', 409)
      }
      if (opened.size > MAX_JSON_BYTES + 1) fail('VALIDATION', 'GUI settings exceed 1 MiB')
      bytes = await handle.readFile()
      if (bytes.length > MAX_JSON_BYTES) fail('VALIDATION', 'GUI settings exceed 1 MiB')
      await assertSettingsFileToken(token)
      return bytes
    } catch (error) {
      failure = error
      throw error
    } finally {
      try { await handle.close() }
      catch (cleanupError) {
        if (failure === undefined) throw cleanupError
        attachCleanupError(failure, cleanupError)
      }
    }
  }

  async function loadPersisted() {
    if (settingsStore) return settingsStore.read()
    if (persisted) return persisted
    const directory = await inspectSettingsDirectory(true)
    if (!directory.token) return { schemaVersion: 1, revision: 0, settings: defaultSettings() }
    const token = await inspectSettingsFile(directory.token, true)
    if (!token) return { schemaVersion: 1, revision: 0, settings: defaultSettings() }
    let bytes
    try { bytes = await readSettingsBytes(token) }
    catch (error) {
      if (error?.code === 'ENOENT') {
        await assertSettingsDirectoryToken(directory.token)
        return { schemaVersion: 1, revision: 0, settings: defaultSettings() }
      }
      if (error instanceof GuiError) throw error
      fail('IO', 'Unable to read GUI settings', 500, error)
    }
    let value
    try { value = JSON.parse(bytes.toString('utf8')) } catch { fail('STATE', 'Persisted GUI settings are invalid', 500) }
    if (!isRecord(value) || value.schemaVersion !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 1 || !isRecord(value.settings)) fail('STATE', 'Persisted GUI settings failed validation', 500)
    const checked = validateSettings(value.settings)
    if (!checked.valid) fail('STATE', 'Persisted GUI settings failed validation', 500)
    persisted = { schemaVersion: 1, revision: value.revision, settings: checked.settings }
    return persisted
  }

  async function persist(next) {
    if (settingsStore) return settingsStore.write(next, next.revision - 1)
    const serialized = JSON.stringify(next, null, 2) + '\n'
    let temporary
    let directory
    let existing
    let handle
    let temporaryToken
    let renamed = false
    let failure
    try {
      directory = await ensureSettingsDirectory()
      temporary = join(directory.canonicalPath, basename(settingsPath) + '.' + randomUUID() + '.tmp')
      existing = await inspectSettingsFile(directory, true)
      handle = await openFile(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW || 0), 0o600)
      temporaryToken = await captureSettingsFileToken(temporary, directory, 'GUI settings temporary file')
      const opened = await handle.stat()
      if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1 || opened.dev !== temporaryToken.dev || opened.ino !== temporaryToken.ino) {
        fail('CONFLICT', 'GUI settings temporary file changed while it was being opened', 409)
      }
      await handle.writeFile(serialized, 'utf8')
      const written = await handle.stat()
      if (!written.isFile() || written.isSymbolicLink() || written.nlink !== 1 || written.dev !== temporaryToken.dev || written.ino !== temporaryToken.ino) {
        fail('CONFLICT', 'GUI settings temporary file changed while it was being written', 409)
      }
      await assertSettingsDirectoryToken(directory)
      if (existing) await assertSettingsFileToken(existing)
      else await assertSettingsFileAbsent(directory)
      await assertSettingsFileToken(temporaryToken, 'GUI settings temporary file')
      await handle.close()
      handle = undefined
      await rename(temporary, join(directory.canonicalPath, basename(settingsPath)))
      renamed = true
      const published = await captureSettingsFileToken(settingsPath, directory)
      if (published.dev !== temporaryToken.dev || published.ino !== temporaryToken.ino || published.nlink !== 1) {
        fail('CONFLICT', 'GUI settings changed while they were being published', 409)
      }
      await assertSettingsDirectoryToken(directory)
      persisted = next
    } catch (error) {
      failure = error
      if (handle !== undefined) {
        try { await handle.close() }
        catch (cleanupError) { attachCleanupError(error, cleanupError) }
      }
      if (!renamed && temporaryToken !== undefined) {
        try {
          await assertSettingsFileToken(temporaryToken, 'GUI settings temporary file')
          await rm(temporaryToken.path)
        } catch (cleanupError) {
          attachCleanupError(error, cleanupError)
        }
      }
      const wrapped = new GuiError('IO', 'Unable to persist GUI settings', 500, error)
      if (error?.cleanupError !== undefined) wrapped.cleanupError = error.cleanupError
      throw wrapped
    } finally {
      if (failure === undefined && handle !== undefined) {
        try { await handle.close() }
        catch (cleanupError) { attachCleanupError(failure, cleanupError) }
      }
    }
  }

  async function publicSettings(record) {
    const settings = { ...record.settings, features: { ...record.settings.features } }
    return { schemaVersion: 1, revision: record.revision, settings, secrets: { cloud: await describeCloudCredential(settings.cloudSecretRef) } }
  }

  async function describeCloudCredential(ref) {
    if (credentialRecord) {
      const info = await credentialRecord.describe()
      return { ...info, ref: ref || null, brokerAvailable: info.brokerAvailable }
    }
    const brokerAvailable = typeof readSecret === 'function'
    if (!brokerAvailable) return { configured: false, ref: ref || null, brokerAvailable: false }
    if (!ref || !SECRET_REF_PATTERN.test(ref)) return { configured: false, ref: ref || null, brokerAvailable: true }
    const secret = await readSecret(ref)
    return { configured: typeof secret === 'string' && secret.length > 0, ref, brokerAvailable: true }
  }

  async function settingsGet() {
    const record = await loadPersisted()
    return publicSettings(record)
  }

  async function validateRegularFile(path, label) {
    let stat
    try { stat = await lstat(path) }
    catch (error) {
      if (error?.code === 'ENOENT') fail('VALIDATION', label + ' does not exist')
      throw error
    }
    if (stat.isSymbolicLink() || !stat.isFile()) fail('VALIDATION', label + ' must be a regular file and must not be a symbolic link')
    if (stat.nlink > 1) fail('VALIDATION', label + ' must not be a hard link')
    await validateDirectoryChain(dirname(path), label)
    let canonical
    try { canonical = await realpath(path) }
    catch (error) {
      if (error?.code === 'ENOENT') fail('VALIDATION', label + ' does not exist')
      throw error
    }
    return { canonical, stat }
  }

  async function readVerifiedWorkflowBytes(path, label) {
    const target = resolve(path)
    const { canonical, stat } = await validateRegularFile(target, label)
    const handle = await openFile(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    let failure
    let bytes
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1 || opened.dev !== stat.dev || opened.ino !== stat.ino) {
        fail('CONFLICT', label + ' changed while it was being opened', 409)
      }
      if (opened.size > MAX_JSON_BYTES + 1) fail('VALIDATION', label + ' exceeds 1 MiB')
      bytes = await handle.readFile()
      if (bytes.length > MAX_JSON_BYTES) fail('VALIDATION', label + ' exceeds 1 MiB')
      const after = await lstat(canonical)
      if (after.isSymbolicLink() || !after.isFile() || after.nlink !== 1 || after.dev !== opened.dev || after.ino !== opened.ino) {
        fail('CONFLICT', label + ' changed while it was being read', 409)
      }
      return bytes
    } catch (error) {
      failure = error
      throw error
    } finally {
      try { await handle.close() }
      catch (cleanupError) {
        if (failure === undefined) throw cleanupError
        attachCleanupError(failure, cleanupError)
      }
    }
  }

  async function ensureWorkflowDirectory() {
    let existing = resolve(workflowDirectory)
    while (true) {
      try { await lstat(existing); break }
      catch (error) {
        if (error?.code !== 'ENOENT') fail('VALIDATION', 'Workflow draft root cannot be inspected')
        const parent = dirname(existing)
        if (parent === existing) fail('VALIDATION', 'Workflow draft root cannot be created')
        existing = parent
      }
    }
    await validateDirectoryChain(existing, 'Workflow draft root')
    await mkdir(workflowDirectory, { recursive: true })
    await validateDirectoryChain(workflowDirectory, 'Workflow draft root')
  }

  async function validateWorkflowPath(path) {
    if (!path) return
    const target = resolve(path)
    if (builtinWorkflowPath && target === builtinWorkflowPath) {
      await validateRegularFile(target, 'Built-in workflow')
      return
    }
    const root = resolve(workflowDirectory)
    await validateDirectoryChain(root, 'Workflow draft root')
    const realRoot = await realpath(root)
    const { canonical: realTarget } = await validateRegularFile(target, 'Workflow draft')
    const rel = relative(realRoot, realTarget)
    if (!rel || rel === '..' || rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) || isAbsolute(rel)) fail('VALIDATION', 'Workflow path is not an approved built-in or imported draft')
  }

  async function settingsSave(input) {
    if (!isRecord(input) || !Number.isSafeInteger(input.expectedRevision)) fail('VALIDATION', 'expectedRevision is required')
    const checked = validateSettings(input.settings)
    if (!checked.valid) fail('VALIDATION', checked.errors[0].message)
    assertSupportedExecution(checked.settings)
    return enqueue(async () => {
      const record = await loadPersisted()
      if (record.revision !== input.expectedRevision) fail('CONFLICT', 'GUI settings revision conflict', 409)
      await validateWorkflowPath(checked.settings.workflowPath)
      if (credentialRecord) {
        if (checked.settings.cloudSecretRef && checked.settings.cloudSecretRef !== CREDENTIAL_KEY) {
          fail('VALIDATION', 'Cloud credential reference is managed by the DSH credential record')
        }
        if (!checked.settings.cloudSecretRef && (await credentialRecord.describe()).configured) {
          checked.settings.cloudSecretRef = CREDENTIAL_KEY
        }
      }
      const next = { schemaVersion: 1, revision: record.revision + 1, settings: checked.settings }
      await persist(next)
      return { ...await publicSettings(next), warnings: checked.warnings }
    })
  }

  async function settingsValidate(input) {
    const checked = validateSettings(input?.settings)
    if (checked.valid) {
      try { assertSupportedExecution(checked.settings) }
      catch (error) {
        if (!(error instanceof GuiError)) throw error
        return { valid: false, settings: checked.settings, errors: [{ field: 'mode', message: error.message, code: error.code }], warnings: checked.warnings }
      }
    }
    return { valid: checked.valid, settings: checked.settings, errors: checked.errors, warnings: checked.warnings }
  }

  async function settingsReset(input) {
    if (!isRecord(input) || !Number.isSafeInteger(input.expectedRevision)) fail('VALIDATION', 'expectedRevision is required')
    return enqueue(async () => {
      const record = await loadPersisted()
      if (record.revision !== input.expectedRevision) fail('CONFLICT', 'GUI settings revision conflict', 409)
      const next = { schemaVersion: 1, revision: record.revision + 1, settings: { ...defaultSettings(), comfyBaseUrl: record.settings.comfyBaseUrl, workflowPath: record.settings.workflowPath } }
      await persist(next)
      return publicSettings(next)
    })
  }

  async function cloudModels(input = {}) {
    const record = await loadPersisted()
    const settings = normalizeSettings({ ...record.settings, ...(isRecord(input.settings) ? input.settings : {}) })
    const checked = validateSettings(settings)
    if (!checked.valid) fail('VALIDATION', checked.errors[0].message)
    if (!settings.cloudSecretRef || !SECRET_REF_PATTERN.test(settings.cloudSecretRef)) fail('UNAUTHORIZED', 'Configure a cloud credential reference first', 401)
    if (credentialRecord ? !credentialRecord.available : typeof readSecret !== 'function') fail('UNSUPPORTED', 'Credential broker is unavailable in this host', 503)
    const secret = credentialRecord ? await credentialRecord.read() : await readSecret(settings.cloudSecretRef)
    if (typeof secret !== 'string' || !secret) fail('UNAUTHORIZED', 'Cloud credential is unavailable', 401)
    const base = checked.settings.cloudBaseUrl.replace(/\/+$/, '')
    const key = digest(base + '\n' + settings.cloudSecretRef)
    const cached = modelCache.get(key)
    if (!input.refresh && cached && Date.now() - cached.fetchedMs < MODEL_CACHE_MS) return { ...cached.catalog, freshness: 'cached' }
    if (typeof fetchImpl !== 'function') fail('UNSUPPORTED', 'Network transport is unavailable', 503)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    let response
    try {
      response = await fetchImpl(base + '/models', { method: 'GET', headers: { authorization: 'Bearer ' + secret, accept: 'application/json' }, signal: controller.signal, redirect: 'error' })
    } catch { fail('OFFLINE', 'Cloud model discovery failed', 502) } finally { clearTimeout(timer) }
    if (!response.ok) fail('OFFLINE', 'Cloud model endpoint returned HTTP ' + response.status, 502)
    let payload
    try { payload = await response.json() } catch { fail('OFFLINE', 'Cloud model endpoint returned invalid JSON', 502) }
    const fetchedAt = now().toISOString()
    const catalog = normalizeCloudModels(payload, { fetchedAt })
    modelCache.set(key, { fetchedMs: Date.now(), catalog })
    return catalog
  }

  async function comfyHealth(input = {}) {
    const record = await loadPersisted()
    const settings = normalizeSettings({ ...record.settings, ...(isRecord(input.settings) ? input.settings : {}) })
    const checked = validateSettings(settings)
    if (!checked.valid) fail('VALIDATION', checked.errors[0].message)
    if (typeof fetchImpl !== 'function') fail('UNSUPPORTED', 'Network transport is unavailable', 503)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5_000)
    let response
    try { response = await fetchImpl(checked.settings.comfyBaseUrl + '/system_stats', { method: 'GET', accept: 'application/json', signal: controller.signal, redirect: 'error' }) }
    catch { fail('OFFLINE', 'ComfyUI is not reachable', 502) } finally { clearTimeout(timer) }
    if (!response.ok) fail('OFFLINE', 'ComfyUI returned HTTP ' + response.status, 502)
    let payload
    try { payload = await response.json() } catch { fail('OFFLINE', 'ComfyUI returned invalid JSON', 502) }
    return { providerId: 'comfyui', status: 'ready', checkedAt: now().toISOString(), system: isRecord(payload.system) ? { pythonVersion: String(payload.system.python_version || '').slice(0, 40), comfyuiVersion: String(payload.system.comfyui_version || '').slice(0, 40) } : {}, devices: Array.isArray(payload.devices) ? payload.devices.slice(0, 16).map((device) => isRecord(device) ? { name: String(device.name || '').slice(0, 120), type: String(device.type || '').slice(0, 40), vramTotal: Number(device.vram_total) || 0 } : null).filter(Boolean) : [] }
  }

  function inspectWorkflow(content) {
    const workflow = boundedJson(content, 'Workflow')
    if (!isRecord(workflow) || !isRecord(workflow.meta) || !isRecord(workflow.prompt)) fail('VALIDATION', 'Expected an API-format workflow with meta and prompt')
    if (Object.keys(workflow.prompt).length > 512) fail('VALIDATION', 'Workflow has too many nodes')
    try { assertComfyWorkflow(workflow) } catch (error) { fail('VALIDATION', error instanceof Error ? error.message : 'Workflow validation failed') }
    return workflow
  }

  async function workflowsValidate(input) {
    const workflow = inspectWorkflow(input?.content)
    const bytes = Buffer.from(JSON.stringify(workflow))
    return { valid: true, format: 'api-prompt', workflowId: workflow.meta.id, version: workflow.meta.version, nodeCount: Object.keys(workflow.prompt).length, sha256: digest(bytes), warnings: ['Runtime /object_info compatibility check is planned'] }
  }

  async function workflowsImport(input) {
    const workflow = inspectWorkflow(input?.content)
    const bytes = Buffer.from(JSON.stringify(workflow, null, 2) + '\n')
    const sha256 = digest(bytes)
    const id = 'workflow_' + sha256.slice(0, 20)
    const path = join(workflowDirectory, id + '.json')
    await ensureWorkflowDirectory()
    const realRoot = await realpath(workflowDirectory)
    const canonicalPath = join(realRoot, id + '.json')
    const rootBefore = await lstat(realRoot)
    const sentinel = join(realRoot, '.' + randomUUID() + '.binding')
    const temporary = canonicalPath + '.' + randomUUID() + '.tmp'
    let failure
    try {
      await writeFile(sentinel, randomUUID(), { encoding: 'utf8', flag: 'wx' })
      await writeFile(temporary, bytes, { encoding: 'utf8', flag: 'wx' })
      try { await link(temporary, canonicalPath) }
      catch (error) {
        if (error?.code !== 'EEXIST') throw error
        const existing = await readVerifiedWorkflowBytes(canonicalPath, 'Existing workflow draft')
        if (!existing.equals(bytes)) fail('CONFLICT', 'Workflow draft hash collision or corrupted existing draft', 409)
      }
      const rootAfter = await lstat(realRoot)
      const sentinelAfter = await lstat(sentinel)
      if (rootBefore.dev !== rootAfter.dev || rootBefore.ino !== rootAfter.ino || !sentinelAfter.isFile() || sentinelAfter.nlink !== 1) {
        fail('CONFLICT', 'Workflow draft root changed during import', 409)
      }
    } catch (error) {
      failure = error
      if (error instanceof GuiError) throw error
      fail('IO', 'Unable to store workflow draft', 500, error)
    } finally {
      try { await rm(temporary, { force: true }) }
      catch (cleanupError) {
        if (failure === undefined) throw cleanupError
        attachCleanupError(failure, cleanupError)
      }
      try { await rm(sentinel, { force: true }) }
      catch (cleanupError) {
        if (failure === undefined) throw cleanupError
        attachCleanupError(failure, cleanupError)
      }
    }
    return { id, path, sha256, workflowId: workflow.meta.id, version: workflow.meta.version, active: false, status: 'draft', warnings: ['Runtime /object_info compatibility check is planned'] }
  }

  async function workflowsList() {
    const rows = [{ id: 'builtin-product-fidelity', workflowId: 'product-fidelity-v1', label: '内置商品保真工作流', availability: 'implemented', active: !(await loadPersisted()).settings.workflowPath }]
    if (existsSync(workflowDirectory)) {
      await validateDirectoryChain(workflowDirectory, 'Workflow draft root')
      const { readdir } = await import('node:fs/promises')
      const names = (await readdir(workflowDirectory)).filter((name) => /^workflow_[a-f0-9]{20}\.json$/.test(name)).sort()
      for (const name of names) rows.push({ id: name.slice(0, -5), workflowId: 'imported', label: '已导入工作流草稿', availability: 'preview', active: resolve(join(workflowDirectory, name)) === ((await loadPersisted()).settings.workflowPath || '') })
    }
    return { workflows: rows, aiDraft: { availability: 'planned', modes: ['fixed', 'adaptive'] } }
  }

  async function secretsSet(input = {}) {
    if (credentialRecord) {
      if (!credentialRecord.available) fail('UNSUPPORTED', 'Credential record broker is unavailable in this host', 503)
      if (typeof input.value !== 'string' || !input.value || input.value.length > 8192) fail('VALIDATION', 'API key is required')
      return enqueue(async () => {
        const record = await loadPersisted()
        await credentialRecord.set(input.value)
        const next = { schemaVersion: 1, revision: record.revision + 1, settings: { ...record.settings, cloudSecretRef: CREDENTIAL_KEY } }
        try { await persist(next) }
        catch (error) {
          fail('STATE_UNKNOWN', 'Credential was updated but settings persistence failed; the credential record was preserved for inspection instead of overwriting a possible concurrent update', 500)
        }
        modelCache.clear()
        return publicSettings(next)
      })
    }
    if (typeof setSecret !== 'function' || typeof unsetSecret !== 'function') fail('UNSUPPORTED', 'Credential broker is unavailable in this host', 503)
    if (typeof input.value !== 'string' || !input.value || input.value.length > 8192) fail('VALIDATION', 'API key is required')
    return enqueue(async () => {
      const record = await loadPersisted()
      const previousRef = record.settings.cloudSecretRef
      const previous = previousRef && typeof readSecret === 'function' ? await readSecret(previousRef) : undefined
      await setSecret(SECRET_REF, input.value)
      const next = { schemaVersion: 1, revision: record.revision + 1, settings: { ...record.settings, cloudSecretRef: SECRET_REF } }
      try { await persist(next) }
      catch (error) {
        try {
          if (previousRef === SECRET_REF && typeof previous === 'string' && previous) await setSecret(SECRET_REF, previous)
          else await unsetSecret(SECRET_REF)
        } catch (compensationError) {
          fail('STATE_UNKNOWN', 'Credential was updated but settings persistence and compensation both failed; inspect the credential broker and GUI settings', 500)
        }
        throw error
      }
      modelCache.clear()
      return publicSettings(next)
    })
  }

  async function secretsClear(input = {}) {
    if (credentialRecord) {
      if (!credentialRecord.available) fail('UNSUPPORTED', 'Credential record broker is unavailable in this host', 503)
      return enqueue(async () => {
        const record = await loadPersisted()
        await credentialRecord.clear()
        const next = { schemaVersion: 1, revision: record.revision + 1, settings: { ...record.settings, cloudSecretRef: '' } }
        try { await persist(next) }
        catch (error) {
          fail('STATE_UNKNOWN', 'Credential was cleared but settings persistence failed; the credential record was preserved as cleared for inspection instead of overwriting a possible concurrent update', 500)
        }
        modelCache.clear()
        return publicSettings(next)
      })
    }
    if (typeof unsetSecret !== 'function' || typeof setSecret !== 'function') fail('UNSUPPORTED', 'Credential broker is unavailable in this host', 503)
    return enqueue(async () => {
      const record = await loadPersisted()
      const previousRef = record.settings.cloudSecretRef
      const previous = previousRef && typeof readSecret === 'function' ? await readSecret(previousRef) : undefined
      await unsetSecret(SECRET_REF)
      const next = { schemaVersion: 1, revision: record.revision + 1, settings: { ...record.settings, cloudSecretRef: '' } }
      try { await persist(next) }
      catch (error) {
        try { if (typeof previous === 'string' && previous) await setSecret(SECRET_REF, previous) }
        catch { fail('STATE_UNKNOWN', 'Credential was cleared but settings persistence and compensation both failed; inspect the credential broker and GUI settings', 500) }
        throw error
      }
      modelCache.clear()
      return publicSettings(next)
    })
  }

  async function tasksList(input = {}) {
    if (!taskReader || typeof taskReader.list !== 'function') fail('UNSUPPORTED', 'Task reader is unavailable in this host', 503)
    return taskReader.list(input)
  }

  async function readVerifiedTask(input = {}) {
    if (!taskReader || typeof taskReader.read !== 'function') fail('UNSUPPORTED', 'Task reader is unavailable in this host', 503)
    if (!isRecord(input)) fail('VALIDATION', 'Task detail input must be an object')
    return taskReader.read(input.taskId)
  }

  async function tasksDetail(input = {}) {
    return projectTaskDetail(await readVerifiedTask(input))
  }

  async function tasksCreate(input = {}) {
    const { status, state, cleanupError } = await uploadTaskImages({ stateDirectory, storageKey, taskStore, input, now: now().toISOString() })
    return { status, task: taskProjection(state), ...(cleanupError !== undefined ? { cleanupError: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) } : {}) }
  }

  async function readMedia(input = {}) {
    if (!isRecord(input) || typeof input.mediaId !== 'string' || !input.mediaId) fail('VALIDATION', 'Task media ID is required')
    const state = await readVerifiedTask(input)
    return readTaskMedia({ state, mediaId: input.mediaId, allowedRoots: mediaAllowedRoots })
  }

  async function getExecutionSettings() {
    const record = await loadPersisted()
    assertSupportedExecution(record.settings)
    const workflowPath = record.settings.workflowPath || builtinWorkflowPath
    await validateWorkflowPath(workflowPath)
    const workflow = workflowPath ? parseComfyWorkflow(await readVerifiedWorkflowBytes(workflowPath, 'Workflow')) : undefined
    return { ...record.settings, workflowPath, workflow, workflowId: workflow?.meta.id || 'product-fidelity-v1' }
  }

  async function createCloudProvider(outputDirectory) {
    const execution = await getExecutionSettings()
    if (execution.mode !== 'mixed') fail('UNSUPPORTED', 'Cloud production is only available in mixed mode', 503)
    if (!execution.cloudSecretRef || !SECRET_REF_PATTERN.test(execution.cloudSecretRef)) fail('UNAUTHORIZED', 'Configure a cloud credential reference first', 401)
    if (credentialRecord ? !credentialRecord.available : typeof readSecret !== 'function') fail('UNSUPPORTED', 'Credential broker is unavailable in this host', 503)
    if (typeof fetchImpl !== 'function') fail('UNSUPPORTED', 'Network transport is unavailable', 503)
    const secret = credentialRecord ? await credentialRecord.read() : await readSecret(execution.cloudSecretRef)
    if (typeof secret !== 'string' || !secret) fail('UNAUTHORIZED', 'Cloud credential is unavailable', 401)
    return new CloudProvider({
      id: 'openai-compat',
      model: execution.cloudModel,
      ...(Number.isFinite(options.cloudCostPerImageCny) && options.cloudCostPerImageCny > 0 ? { costPerImageCny: options.cloudCostPerImageCny } : {}),
      transport: new SeedreamImagesTransport({
        baseUrl: execution.cloudBaseUrl.replace(/\/+$/, ''),
        apiKey: secret,
        model: execution.cloudModel,
        outputDirectory,
        fetchImpl,
        requestTimeoutMs: 120_000,
        ...(options.cloudDownloadHosts ? { allowedDownloadHosts: options.cloudDownloadHosts } : {}),
        ...(options.cloudMaxDownloadBytes !== undefined ? { maxDownloadBytes: options.cloudMaxDownloadBytes } : {}),
        now,
      }),
    })
  }

  const methods = Object.freeze({
    'capabilities.get': async () => CAPABILITY_MANIFEST,
    'settings.get': settingsGet,
    'settings.validate': settingsValidate,
    'settings.save': settingsSave,
    'settings.reset': settingsReset,
    'secrets.set': secretsSet,
    'secrets.clear': secretsClear,
    'models.list': cloudModels,
    'comfy.health': comfyHealth,
    'workflows.validate': workflowsValidate,
    'workflows.import': workflowsImport,
    'workflows.list': workflowsList,
    'tasks.list': tasksList,
    'tasks.detail': tasksDetail,
    'tasks.create': tasksCreate,
  })

  async function invoke(method, input) {
    try {
      if (!Object.hasOwn(methods, method)) fail('UNSUPPORTED', 'Unsupported GUI operation', 404)
      return { ok: true, result: await methods[method](input) }
    }
    catch (error) {
      const safe = safeError(error)
      const publicError = { code: safe.code, message: safe.message, status: safe.status }
      if (safe.cleanupError !== undefined) publicError.cleanupError = safe.cleanupError
      return { ok: false, error: publicError }
    }
  }

  return Object.freeze({ invoke, getExecutionSettings, createCloudProvider, readMedia, settingsPath, workflowDirectory, methods })
}
