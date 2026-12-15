import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

import { inspectImageBytes } from 'dsh-xxj-design'

export const NATIVE_ATTACHMENT_MAX_IMAGES = 12
export const NATIVE_ATTACHMENT_MAX_IMAGE_BYTES = 8 * 1024 * 1024
export const NATIVE_ATTACHMENT_MAX_TOTAL_BYTES = 32 * 1024 * 1024
export const NATIVE_ATTACHMENT_PROVENANCE_VERSION = 1

const SHA256_PATTERN = /^[a-f0-9]{64}$/
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const TASK_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/
const FORMATS = new Map([
  ['image/png', { format: 'png', extension: 'png' }],
  ['image/jpeg', { format: 'jpeg', extension: 'jpg' }],
  ['image/webp', { format: 'webp', extension: 'webp' }],
  ['image/gif', { format: 'gif', extension: 'gif' }],
])
const REFERENCE_KEYS = ['attachmentId', 'sha256', 'mediaType', 'bytes', 'width', 'height']
const PROVENANCE_KEYS = ['id', 'attachmentId', 'sourceHash', 'mediaType', 'bytes', 'width', 'height']
const STAGING_IMPORT_PREFIX = 'native-'
const CLEANUP_LEFTOVER_PREFIX = '.native-cleanup-'
const PROVENANCE_WRITE_TIMEOUT_MS = 10_000
const PROVENANCE_WRITE_POLL_MS = 20
const PROVENANCE_LOCK_DB = '.native-provenance-locks.sqlite'
// saveNativeImageProvenance is an idempotent read-modify-write over one task
// namespace. Same-process attempts are serialized by a queue, and cross-process
// attempts hold a SQLite IMMEDIATE transaction (with a bounded wait) for the
// whole read-modify-write so retries either reuse the first proof or write
// disjoint partial proofs without racing.
const provenanceQueues = new Map()

export class NativeAttachmentIntakeError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'NativeAttachmentIntakeError'
    this.code = code
    this.status = options.status ?? 400
  }
}

function fail(code, message, status = 400, cause) {
  throw new NativeAttachmentIntakeError(code, message, { status, cause })
}
function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function checkAbort(signal) {
  if (signal?.aborted) {
    const error = new Error('Native attachment intake was aborted')
    error.name = 'AbortError'
    error.code = 'ABORT_ERR'
    throw error
  }
}
function inside(root, candidate) {
  const rel = relative(root, candidate)
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
function sha256(data) { return createHash('sha256').update(data).digest('hex') }
function assertText(value, label, maxLength = 512) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
    fail('INVALID_INPUT', label + ' must be a nonempty, bounded string without control characters')
  }
  return value
}
function validateSessionId(sessionId) {
  assertText(sessionId, 'Native session id', 128)
  if (sessionId === '.' || sessionId === '..') fail('INVALID_INPUT', 'Native session id is invalid')
  return sessionId
}
function validateTaskId(taskId) {
  assertText(taskId, 'Task id', 256)
  if (!TASK_PATTERN.test(taskId)) fail('INVALID_INPUT', 'Task id is invalid')
  return taskId
}
function validateImportId(importId) {
  assertText(importId, 'Native import id', 512)
  if (!TASK_PATTERN.test(importId)) fail('INVALID_INPUT', 'Native import id is invalid')
  return importId
}
async function withProvenanceQueue(key, work) {
  const previous = provenanceQueues.get(key) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(work)
  provenanceQueues.set(key, next)
  try {
    return await next
  } finally {
    if (provenanceQueues.get(key) === next) provenanceQueues.delete(key)
  }
}
function provenanceQueueKey(stateRoot) {
  return process.platform === 'win32' ? stateRoot.toLowerCase() : stateRoot
}
function attachCleanupError(primary, cleanup) {
  if (primary === null || (typeof primary !== 'object' && typeof primary !== 'function') || cleanup === undefined) return
  if (primary.cleanupError === undefined) primary.cleanupError = cleanup
  else if (Array.isArray(primary.cleanupError)) primary.cleanupError.push(cleanup)
  else primary.cleanupError = [primary.cleanupError, cleanup]
}
function attachDiagnostics(target, diagnostics) {
  if (!diagnostics || diagnostics.length === 0) return
  if (target === null || (typeof target !== 'object' && typeof target !== 'function')) return
  try {
    if (target.diagnostics === undefined) target.diagnostics = diagnostics
    else if (Array.isArray(target.diagnostics)) target.diagnostics.push(...diagnostics)
  } catch { /* Preserve the original error when it is not extensible. */ }
}
async function scanCleanupLeftovers(stateRoot) {
  const diagnostics = []
  const locations = [
    ['session-source', 'native-source-directory-quarantine'],
    ['session-source-provenance', 'native-provenance-quarantine'],
  ]
  for (const [directoryName, kind] of locations) {
    const directory = join(stateRoot, directoryName)
    let directoryStat
    try { directoryStat = await lstat(directory) }
    catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      diagnostics.push({
        code: 'CLEANUP_LEFTOVER_SCAN_FAILED',
        kind,
        directory,
        message: 'Could not inspect directory for preserved cleanup leftovers: ' + (error instanceof Error ? error.message : String(error)),
      })
      continue
    }
    if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
      diagnostics.push({
        code: 'CLEANUP_LEFTOVER_SCAN_FAILED',
        kind,
        directory,
        message: 'Preserved cleanup directory is not a real directory: ' + directory,
      })
      continue
    }
    let entries
    try { entries = await readdir(directory) }
    catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      diagnostics.push({
        code: 'CLEANUP_LEFTOVER_SCAN_FAILED',
        kind,
        directory,
        message: 'Could not inspect directory for preserved cleanup leftovers: ' + (error instanceof Error ? error.message : String(error)),
      })
      continue
    }
    for (const entry of entries.slice().sort()) {
      if (!entry.startsWith(CLEANUP_LEFTOVER_PREFIX)) continue
      const path = join(directory, entry)
      let entryType
      try {
        const stat = await lstat(path)
        entryType = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other'
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        diagnostics.push({
          code: 'CLEANUP_LEFTOVER_SCAN_FAILED',
          kind,
          path,
          message: 'Could not inspect preserved cleanup leftover: ' + (error instanceof Error ? error.message : String(error)),
        })
        continue
      }
      diagnostics.push({
        code: 'CLEANUP_LEFTOVER_PRESERVED',
        kind,
        path,
        entryType,
        message: 'Preserved cleanup leftover without persisted identity from a previous process: ' + path,
      })
    }
  }
  return diagnostics
}
function isSqliteBusy(error) {
  const code = error && typeof error === 'object' ? (error.errcode ?? error.code) : undefined
  return code === 5 || code === 6 || /database is locked|SQLITE_BUSY/i.test(String(error?.message ?? ''))
}
async function inspectProvenanceDatabaseFiles(rootIdentity, databasePath, databaseIdentity) {
  let checkedRoot
  try { checkedRoot = await inspectDirectory(rootIdentity.path, 'State') }
  catch (error) { fail('CONFLICT', 'Native provenance state root changed while in use', 409, error) }
  if (checkedRoot.path !== rootIdentity.path || checkedRoot.stat.dev !== rootIdentity.dev || checkedRoot.stat.ino !== rootIdentity.ino) {
    fail('CONFLICT', 'Native provenance state root changed while in use', 409)
  }
  let mainIdentity
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const candidate = databasePath + suffix
    let info
    try { info = await lstat(candidate) }
    catch (error) { if (error?.code === 'ENOENT') continue; throw error }
    if (info.isSymbolicLink() || !info.isFile() || info.nlink > 1) {
      fail('PATH_REFUSED', 'Native provenance lock database must be a regular single-link file', 403)
    }
    if (!inside(rootIdentity.path, resolve(candidate))) {
      fail('PATH_REFUSED', 'Native provenance lock database is outside the state directory', 403)
    }
    if (!suffix) {
      const canonical = await realpath(candidate)
      if (!inside(rootIdentity.path, canonical)) {
        fail('PATH_REFUSED', 'Native provenance lock database escaped the state directory', 403)
      }
      mainIdentity = { path: canonical, dev: info.dev, ino: info.ino }
    }
  }
  if (databaseIdentity !== undefined) {
    if (mainIdentity === undefined || mainIdentity.path !== databaseIdentity.path
      || mainIdentity.dev !== databaseIdentity.dev || mainIdentity.ino !== databaseIdentity.ino) {
      fail('CONFLICT', 'Native provenance lock database changed while in use', 409)
    }
    return databaseIdentity
  }
  return mainIdentity
}

async function withProvenanceTransaction(stateRoot, taskId, signal, work) {
  checkAbort(signal)
  let checkedRoot
  try { checkedRoot = await inspectDirectory(stateRoot, 'State') }
  catch (error) { fail('CONFLICT', 'Native provenance state root changed while in use', 409, error) }
  const rootIdentity = { path: checkedRoot.path, dev: checkedRoot.stat.dev, ino: checkedRoot.stat.ino }
  const databasePath = join(rootIdentity.path, PROVENANCE_LOCK_DB)
  let databaseIdentity = await inspectProvenanceDatabaseFiles(rootIdentity, databasePath, undefined)
  if (databaseIdentity === undefined) {
    let handle
    try {
      handle = await open(databasePath, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW || 0), 0o600)
      const info = await handle.stat()
      if (!info.isFile() || info.nlink !== 1) {
        fail('PATH_REFUSED', 'Native provenance lock database must be a regular single-link file', 403)
      }
    } finally { await handle?.close() }
    databaseIdentity = await inspectProvenanceDatabaseFiles(rootIdentity, databasePath, undefined)
  }
  if (databaseIdentity === undefined) fail('CONFLICT', 'Native provenance lock database identity is unavailable', 409)
  const database = new DatabaseSync(databasePath, { timeout: 0 })
  let transactionStarted = false
  let failure
  try {
    databaseIdentity = await inspectProvenanceDatabaseFiles(rootIdentity, databasePath, databaseIdentity)
    database.exec('PRAGMA busy_timeout = 0')
    database.exec('PRAGMA synchronous = FULL')
    const deadline = Date.now() + PROVENANCE_WRITE_TIMEOUT_MS
    while (true) {
      checkAbort(signal)
      try {
        database.exec('BEGIN IMMEDIATE')
        transactionStarted = true
        break
      } catch (error) {
        if (!isSqliteBusy(error)) throw error
        if (Date.now() >= deadline) {
          fail('CONFLICT', 'Timed out waiting for the native task provenance write transaction', 409, error)
        }
        await delay(PROVENANCE_WRITE_POLL_MS)
      }
    }
    databaseIdentity = await inspectProvenanceDatabaseFiles(rootIdentity, databasePath, databaseIdentity)
    checkAbort(signal)
    database.exec(`CREATE TABLE IF NOT EXISTS native_provenance_leases (
      task_id TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      fence INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )`)
    database.prepare(`INSERT INTO native_provenance_leases (task_id, schema_version, fence, updated_at)
      VALUES (?, 1, 1, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        fence = native_provenance_leases.fence + 1,
        updated_at = excluded.updated_at`).run(taskId, new Date().toISOString())
    const lease = database.prepare('SELECT schema_version, fence FROM native_provenance_leases WHERE task_id = ?').get(taskId)
    if (!lease || lease.schema_version !== 1 || !Number.isSafeInteger(lease.fence)) {
      throw new Error('Native provenance lease record is invalid')
    }
    databaseIdentity = await inspectProvenanceDatabaseFiles(rootIdentity, databasePath, databaseIdentity)
    const result = await work()
    databaseIdentity = await inspectProvenanceDatabaseFiles(rootIdentity, databasePath, databaseIdentity)
    checkAbort(signal)
    database.exec('COMMIT')
    transactionStarted = false
    await inspectProvenanceDatabaseFiles(rootIdentity, databasePath, databaseIdentity)
    return result
  } catch (error) {
    failure = error
    if (transactionStarted) {
      try { database.exec('ROLLBACK') } catch (rollbackError) { attachCleanupError(error, rollbackError) }
    }
    throw error
  } finally {
    try { database.close() }
    catch (closeError) {
      if (failure !== undefined) attachCleanupError(failure, closeError)
      else throw closeError
    }
  }
}

export function validateNativeImageReference(ref) {
  if (!isRecord(ref)) fail('INVALID_INPUT', 'Native image reference must be an object')
  for (const key of Object.keys(ref)) {
    if (!REFERENCE_KEYS.includes(key)) fail('INVALID_INPUT', 'Unknown native image reference field: ' + key)
  }
  const attachmentId = assertText(ref.attachmentId, 'Native attachmentId', 71)
  if (typeof ref.sha256 !== 'string' || !SHA256_PATTERN.test(ref.sha256)) {
    fail('INVALID_INPUT', 'Native image sha256 must be canonical lowercase 64-character hex')
  }
  if (attachmentId !== 'sha256:' + ref.sha256) fail('INVALID_INPUT', 'Native attachmentId must exactly equal sha256:<canonical lowercase digest>')
  if (typeof ref.mediaType !== 'string' || !FORMATS.has(ref.mediaType)) {
    fail('UNSUPPORTED', 'Native image mediaType must be PNG, JPEG, WebP or GIF', 415)
  }
  for (const key of ['width', 'height']) {
    if (!Number.isSafeInteger(ref[key]) || ref[key] < 1) fail('INVALID_INPUT', 'Native image ' + key + ' must be a positive integer')
  }
  if (!Number.isSafeInteger(ref.bytes) || ref.bytes < 1) fail('INVALID_INPUT', 'Native image bytes must be a positive integer')
  if (ref.bytes > NATIVE_ATTACHMENT_MAX_IMAGE_BYTES) fail('LIMIT_EXCEEDED', 'Native image exceeds the 8 MiB per-image limit', 413)
  return {
    attachmentId: ref.attachmentId,
    sha256: ref.sha256,
    mediaType: ref.mediaType,
    bytes: ref.bytes,
    width: ref.width,
    height: ref.height,
  }
}

export function validateNativeImageProvenance(value) {
  if (!isRecord(value)) fail('INVALID_INPUT', 'Native image provenance must be an object')
  if (Object.keys(value).sort().join(',') !== 'importId,references,sessionId,version') fail('INVALID_INPUT', 'Native image provenance has an invalid shape')
  if (value.version !== NATIVE_ATTACHMENT_PROVENANCE_VERSION) fail('INVALID_INPUT', 'Unsupported native image provenance version')
  validateImportId(value.importId)
  validateSessionId(value.sessionId)
  if (!Array.isArray(value.references) || value.references.length > NATIVE_ATTACHMENT_MAX_IMAGES) fail('INVALID_INPUT', 'Native image provenance references are invalid')
  const ids = new Set()
  const metadataByHash = new Map()
  let total = 0
  const references = value.references.map((entry) => {
    if (!isRecord(entry) || Object.keys(entry).sort().join(',') !== PROVENANCE_KEYS.slice().sort().join(',')) {
      fail('INVALID_INPUT', 'Native image provenance entry has an invalid shape')
    }
    const ref = validateNativeImageReference({
      attachmentId: entry.attachmentId,
      sha256: entry.sourceHash,
      mediaType: entry.mediaType,
      bytes: entry.bytes,
      width: entry.width,
      height: entry.height,
    })
    if (typeof entry.id !== 'string' || !ID_PATTERN.test(entry.id)) fail('INVALID_INPUT', 'Native image provenance id is invalid')
    if (entry.attachmentId !== 'sha256:' + entry.sourceHash) fail('INVALID_INPUT', 'Native image provenance hashes are inconsistent')
    if (ids.has(entry.id)) fail('INVALID_INPUT', 'Native image provenance contains duplicate image ids')
    ids.add(entry.id)
    const normalized = { id: entry.id, attachmentId: ref.attachmentId, sourceHash: ref.sha256, mediaType: ref.mediaType, bytes: ref.bytes, width: ref.width, height: ref.height }
    const previousMetadata = metadataByHash.get(normalized.sourceHash)
    if (previousMetadata && !sameReferenceMetadata(previousMetadata, normalized)) {
      fail('CONFLICT', 'Native image provenance hash maps to conflicting image metadata', 409)
    }
    metadataByHash.set(normalized.sourceHash, normalized)
    total += ref.bytes
    if (total > NATIVE_ATTACHMENT_MAX_TOTAL_BYTES) fail('LIMIT_EXCEEDED', 'Native image provenance exceeds the 32 MiB total limit', 413)
    return normalized
  })
  return { version: NATIVE_ATTACHMENT_PROVENANCE_VERSION, importId: value.importId, sessionId: value.sessionId, references }
}

async function inspectDirectory(path, label) {
  let stat
  try { stat = await lstat(path) }
  catch (error) {
    if (error?.code === 'ENOENT') fail('NOT_FOUND', label + ' directory does not exist', 404, error)
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('PATH_REFUSED', label + ' must be a real directory, not a symlink', 403)
  const canonical = await realpath(path)
  if (!inside(canonical, resolve(path))) fail('PATH_REFUSED', label + ' resolved outside its canonical location', 403)
  return { path: canonical, stat }
}

async function resolveAttachmentRoot(attachments) {
  if (attachments?.root === undefined || attachments?.root === null || attachments?.root === '') return undefined
  assertText(attachments.root, 'Attachment root', 4096)
  if (!isAbsolute(attachments.root)) fail('PATH_REFUSED', 'Attachment root must be absolute', 403)
  return inspectDirectory(attachments.root, 'Attachment root')
}

async function readChunked(handle, limit) {
  const chunks = []
  let total = 0
  while (total <= limit) {
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, limit + 1 - total))
    const result = await handle.read(buffer, 0, buffer.length, null)
    if (result.bytesRead === 0) break
    chunks.push(buffer.subarray(0, result.bytesRead))
    total += result.bytesRead
  }
  return Buffer.concat(chunks, total)
}

function detectMagic(data) {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))) return 'image/gif'
  fail('UNSUPPORTED', 'Native image magic bytes are not PNG, JPEG, WebP or GIF', 415)
}

function assertRegular(stat, label) {
  if (stat.isSymbolicLink() || !stat.isFile()) fail('PATH_REFUSED', label + ' must be a regular file, not a symlink', 403)
  if (stat.nlink !== 1) fail('PATH_REFUSED', label + ' must not have additional hard links', 403)
}
function assertIdentity(actual, expected, label) {
  if (actual.dev !== expected.dev || actual.ino !== expected.ino || actual.size !== expected.size) {
    fail('CONFLICT', label + ' changed while it was being read or written', 409)
  }
}

export async function verifyNativeImageReference(ref, attachments, { signal } = {}) {
  checkAbort(signal)
  const reference = validateNativeImageReference(ref)
  if (typeof attachments?.imageHostPath !== 'function') fail('SERVICE_UNAVAILABLE', 'DSH imageHostPath is unavailable', 503)
  let hostPath
  try { hostPath = await attachments.imageHostPath(reference) }
  catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) throw error
    fail('NOT_FOUND', 'DSH could not resolve native attachment ' + reference.attachmentId, 404, error)
  }
  checkAbort(signal)
  assertText(hostPath, 'Native image host path', 4096)
  if (!isAbsolute(hostPath)) fail('PATH_REFUSED', 'Native image host path must be absolute', 403)
  const candidate = resolve(hostPath)
  const root = await resolveAttachmentRoot(attachments)
  if (root && !inside(root.path, candidate)) fail('PATH_REFUSED', 'Native image path is outside attachments.root', 403)

  let pathStat
  try { pathStat = await lstat(candidate) }
  catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') fail('NOT_FOUND', 'Native attachment file does not exist', 404, error)
    throw error
  }
  assertRegular(pathStat, 'Native image')
  let handle
  let stat
  let canonical
  let data
  try {
    handle = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    stat = await handle.stat()
    assertRegular(stat, 'Native image')
    if (stat.size !== reference.bytes) fail('CONFLICT', 'Native image size does not match its reference', 409)
    data = await readChunked(handle, NATIVE_ATTACHMENT_MAX_IMAGE_BYTES)
    const after = await handle.stat()
    assertRegular(after, 'Native image')
    assertIdentity(after, stat, 'Native image')
    canonical = await realpath(candidate)
    if (root && !inside(root.path, canonical)) fail('PATH_REFUSED', 'Native image canonical path is outside attachments.root', 403)
  } catch (error) {
    if (error instanceof NativeAttachmentIntakeError) throw error
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') fail('NOT_FOUND', 'Native attachment file does not exist', 404, error)
    if (error?.code === 'ELOOP') fail('PATH_REFUSED', 'Native attachment file must not be a symlink', 403, error)
    throw error
  } finally {
    await handle?.close()
  }
  checkAbort(signal)
  if (data.length !== reference.bytes) fail('CONFLICT', 'Native image size does not match its reference', 409)
  if (sha256(data) !== reference.sha256) fail('CONFLICT', 'Native image digest does not match its reference', 409)
  if (detectMagic(data) !== reference.mediaType) fail('CONFLICT', 'Native image MIME type does not match its magic bytes', 409)
  let metadata
  try { metadata = await inspectImageBytes({ dataBase64: data.toString('base64') }, { signal }) }
  catch (error) { fail('UNSUPPORTED', 'Native image could not be decoded', 415, error) }
  if (metadata.format !== FORMATS.get(reference.mediaType).format || metadata.width !== reference.width || metadata.height !== reference.height) {
    fail('CONFLICT', 'Native image format or dimensions do not match its reference', 409)
  }
  const checked = await lstat(canonical)
  assertRegular(checked, 'Native image')
  assertIdentity(checked, stat, 'Native image')
  checkAbort(signal)
  return { ref: reference, path: canonical, data: Buffer.from(data), mediaType: reference.mediaType, width: reference.width, height: reference.height }
}

function referenceFromBlock(block) {
  if (!isRecord(block) || block.type !== 'image') return undefined
  return isRecord(block.attachment) ? block.attachment : undefined
}

async function deriveReferences(agent, signal) {
  checkAbort(signal)
  if (typeof agent?.session?.deriveMessages !== 'function') fail('SERVICE_UNAVAILABLE', 'DSH session deriveMessages is unavailable', 503)
  const messages = await agent.session.deriveMessages()
  checkAbort(signal)
  if (!Array.isArray(messages)) fail('INVALID_INPUT', 'DSH deriveMessages must return an array')
  const references = []
  const seen = new Set()
  for (const message of messages) {
    if (!isRecord(message) || message.role !== 'user' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      const reference = referenceFromBlock(block)
      if (!reference) continue
      // DSH's original ImageAttachmentRef may also contain name/originalDimensions;
      // only the security-relevant fields are accepted for native intake.
      const checked = validateNativeImageReference({
        attachmentId: reference.attachmentId,
        sha256: reference.sha256 ?? reference.attachmentId?.slice('sha256:'.length),
        mediaType: reference.mediaType,
        bytes: reference.bytes,
        width: reference.width,
        height: reference.height,
      })
      if (seen.has(checked.attachmentId)) continue
      seen.add(checked.attachmentId)
      references.push(checked)
    }
  }
  return references
}

function parseRequestedImages(images) {
  if (!Array.isArray(images)) fail('INVALID_INPUT', 'images must be an array')
  if (images.length === 0) fail('INVALID_INPUT', 'At least one native image is required')
  if (images.length > NATIVE_ATTACHMENT_MAX_IMAGES) fail('LIMIT_EXCEEDED', 'At most 12 native images are allowed', 413)
  const requested = []
  const ids = new Set()
  for (const image of images) {
    if (!isRecord(image) || typeof image.id !== 'string' || !ID_PATTERN.test(image.id)) fail('INVALID_INPUT', 'Native image input ids must be valid bounded strings')
    if (typeof image.attachmentId !== 'string' || image.attachmentId.length !== 71 || !image.attachmentId.startsWith('sha256:') || !SHA256_PATTERN.test(image.attachmentId.slice(7))) {
      fail('INVALID_INPUT', 'Native image input attachmentId must be sha256:<64 lowercase hex>')
    }
    if (ids.has(image.id)) fail('INVALID_INPUT', 'Native image input ids must be unique')
    ids.add(image.id)
    requested.push({ id: image.id, attachmentId: image.attachmentId })
  }
  return requested
}

async function ensurePrivateDirectory(parent, name) {
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const checkedParent = await inspectDirectory(parent, 'Private native attachment parent')
  const path = join(checkedParent.path, name)
  try { await mkdir(path, { mode: 0o700 }) }
  catch (error) { if (error?.code !== 'EEXIST') throw error }
  const checked = await inspectDirectory(path, 'Private native attachment directory')
  if (!inside(checkedParent.path, checked.path)) fail('PATH_REFUSED', 'Private native attachment directory escaped its parent', 403)
  return checked.path
}

function cleanupQuarantinePath(path) {
  return join(dirname(path), '.native-cleanup-' + createHash('sha256').update(resolve(path)).digest('hex').slice(0, 32))
}

function annotateQuarantineError(error, quarantine, restored, label) {
  const target = error instanceof Error ? error : new Error(String(error))
  try {
    target.quarantinePath = quarantine
    target.quarantineRestored = restored
    if (!restored && !String(target.message).includes(quarantine)) {
      target.message = String(target.message) + '; ' + label + ' preserved at quarantine path: ' + quarantine
    }
  } catch { /* Preserve the original error object when it is not extensible. */ }
  return target
}

function quarantineFailure(code, message, status, quarantine, restored, label) {
  return annotateQuarantineError(new NativeAttachmentIntakeError(code, message, { status }), quarantine, restored, label)
}

async function restoreQuarantineIfPossible(quarantine, originalPath) {
  try {
    const missing = await lstat(originalPath).then(() => false, (error) => error?.code === 'ENOENT')
    if (!missing) return false
    await rename(quarantine, originalPath)
    return true
  } catch { return false }
}

async function inspectQuarantinedFile(quarantine, expected, label) {
  let stat
  try { stat = await lstat(quarantine) }
  catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw annotateQuarantineError(error, quarantine, false, label)
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1
    || stat.dev !== expected.dev || stat.ino !== expected.ino) {
    throw quarantineFailure('CONFLICT', label + ' quarantine does not match the expected file identity; preserved', 409, quarantine, false, label)
  }
  const canonical = await realpath(quarantine).catch((error) => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (canonical === undefined) return undefined
  if (canonical !== resolve(quarantine)) {
    throw quarantineFailure('PATH_REFUSED', label + ' quarantine failed canonical path validation; preserved', 403, quarantine, false, label)
  }
  return stat
}

async function removeQuarantinedFile(quarantine, originalPath, expected, label) {
  let checked
  try {
    checked = await lstat(quarantine)
    if (checked.isSymbolicLink() || !checked.isFile() || checked.nlink !== 1
      || checked.dev !== expected.dev || checked.ino !== expected.ino) {
      throw quarantineFailure('CONFLICT', label + ' quarantine changed before removal; preserved', 409, quarantine, false, label)
    }
    const canonical = await realpath(quarantine)
    if (canonical !== resolve(quarantine)) {
      throw quarantineFailure('PATH_REFUSED', label + ' quarantine failed canonical path validation before removal; preserved', 403, quarantine, false, label)
    }
    await rm(quarantine, { force: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return
    if (error instanceof NativeAttachmentIntakeError && error.quarantinePath !== undefined) throw error
    const restored = await restoreQuarantineIfPossible(quarantine, originalPath)
    throw annotateQuarantineError(error, quarantine, restored, label)
  }
}

async function removeVerifiedFileByQuarantine(path, expected, label) {
  if (!expected) fail('CONFLICT', label + ' identity is unavailable; preserved', 409)
  const quarantine = cleanupQuarantinePath(path)
  const leftover = await inspectQuarantinedFile(quarantine, expected, label)
  if (leftover !== undefined) {
    await removeQuarantinedFile(quarantine, path, expected, label)
  }
  let stat
  try { stat = await lstat(path) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  assertRegular(stat, label)
  if (stat.dev !== expected.dev || stat.ino !== expected.ino) {
    fail('CONFLICT', label + ' changed during cleanup; preserved', 409)
  }
  const canonical = await realpath(path)
  if (canonical !== resolve(path)) fail('PATH_REFUSED', label + ' failed canonical path validation during cleanup; preserved', 403)
  try { await rename(path, quarantine) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  let moved
  try {
    moved = await inspectQuarantinedFile(quarantine, expected, label)
  } catch (error) {
    const restored = await restoreQuarantineIfPossible(quarantine, path)
    if (error && typeof error === 'object') {
      error.quarantineRestored = restored
      if (restored && error.quarantinePath !== undefined) {
        try { error.message = String(error.message).replace('; ' + label + ' preserved at quarantine path: ' + quarantine, '') } catch {}
      }
    }
    throw error
  }
  if (moved === undefined) {
    const restored = await restoreQuarantineIfPossible(quarantine, path)
    throw quarantineFailure('CONFLICT', label + ' disappeared during cleanup; preserved', 409, quarantine, restored, label)
  }
  await removeQuarantinedFile(quarantine, path, expected, label)
}

async function inspectQuarantinedDirectory(quarantine, expected, label) {
  let stat
  try { stat = await lstat(quarantine) }
  catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw annotateQuarantineError(error, quarantine, false, label)
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()
    || stat.dev !== expected.stat.dev || stat.ino !== expected.stat.ino) {
    throw quarantineFailure('CONFLICT', label + ' quarantine does not match the expected directory identity; preserved', 409, quarantine, false, label)
  }
  const canonical = await realpath(quarantine).catch((error) => {
    if (error?.code === 'ENOENT') return undefined
    throw error
  })
  if (canonical === undefined) return undefined
  if (canonical !== resolve(quarantine)) {
    throw quarantineFailure('PATH_REFUSED', label + ' quarantine failed canonical path validation; preserved', 403, quarantine, false, label)
  }
  return stat
}

async function removeQuarantinedDirectory(quarantine, originalPath, expected, label) {
  try {
    const checked = await lstat(quarantine)
    if (checked.isSymbolicLink() || !checked.isDirectory()
      || checked.dev !== expected.stat.dev || checked.ino !== expected.stat.ino) {
      throw quarantineFailure('CONFLICT', label + ' quarantine changed before removal; preserved', 409, quarantine, false, label)
    }
    const canonical = await realpath(quarantine)
    if (canonical !== resolve(quarantine)) {
      throw quarantineFailure('PATH_REFUSED', label + ' quarantine failed canonical path validation before removal; preserved', 403, quarantine, false, label)
    }
    await rm(quarantine, { recursive: true, force: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return
    if (error instanceof NativeAttachmentIntakeError && error.quarantinePath !== undefined) throw error
    const restored = await restoreQuarantineIfPossible(quarantine, originalPath)
    throw annotateQuarantineError(error, quarantine, restored, label)
  }
}

async function removeVerifiedDirectoryByQuarantine(path, expected, label) {
  const quarantine = cleanupQuarantinePath(path)
  const leftover = await inspectQuarantinedDirectory(quarantine, expected, label)
  if (leftover !== undefined) {
    await removeQuarantinedDirectory(quarantine, path, expected, label)
  }
  let stat
  try { stat = await lstat(path) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail('CONFLICT', label + ' changed during cleanup; preserved', 409)
  }
  if (stat.dev !== expected.stat.dev || stat.ino !== expected.stat.ino) {
    fail('CONFLICT', label + ' changed during cleanup; preserved', 409)
  }
  let canonical
  try { canonical = await realpath(path) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  if (canonical !== resolve(path) || canonical !== expected.path) {
    fail('CONFLICT', label + ' changed during cleanup; preserved', 409)
  }
  try { await rename(path, quarantine) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  let moved
  try {
    moved = await inspectQuarantinedDirectory(quarantine, expected, label)
  } catch (error) {
    const restored = await restoreQuarantineIfPossible(quarantine, path)
    if (error && typeof error === 'object') {
      error.quarantineRestored = restored
      if (restored && error.quarantinePath !== undefined) {
        try { error.message = String(error.message).replace('; ' + label + ' preserved at quarantine path: ' + quarantine, '') } catch {}
      }
    }
    throw error
  }
  if (moved === undefined) {
    const restored = await restoreQuarantineIfPossible(quarantine, path)
    throw quarantineFailure('CONFLICT', label + ' disappeared during cleanup; preserved', 409, quarantine, restored, label)
  }
  await removeQuarantinedDirectory(quarantine, path, expected, label)
}

async function writePrivateCopy(directory, verified, index) {
  const path = join(directory, String(index + 1).padStart(2, '0') + '-' + verified.ref.sha256 + '.' + FORMATS.get(verified.mediaType).extension)
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0)
  const handle = await open(path, flags, 0o600)
  let opened
  let failure
  try {
    opened = await handle.stat()
    assertRegular(opened, 'Private native image')
    await handle.writeFile(verified.data)
    const written = await handle.stat()
    assertRegular(written, 'Private native image')
    if (written.dev !== opened.dev || written.ino !== opened.ino) fail('CONFLICT', 'Private native image changed while it was being written', 409)
    if (written.size !== verified.data.length) fail('CONFLICT', 'Private native image was not written completely', 409)
    opened = written
  } catch (error) { failure = error }
  try { await handle.close() } catch (error) { if (failure === undefined) failure = error; else attachCleanupError(failure, error) }
  if (failure !== undefined) {
    try { await removeVerifiedFileByQuarantine(path, opened, 'Private native image during cleanup') }
    catch (cleanupError) { attachCleanupError(failure, cleanupError) }
    throw failure
  }
  const checked = await lstat(path)
  assertRegular(checked, 'Private native image')
  assertIdentity(checked, opened, 'Private native image')
  const canonical = await realpath(path)
  if (canonical !== resolve(path) || !inside(directory, canonical)) fail('PATH_REFUSED', 'Private native image failed canonical path validation', 403)
  const rereadHandle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  let reread
  let afterRead
  try {
    reread = await readChunked(rereadHandle, NATIVE_ATTACHMENT_MAX_IMAGE_BYTES)
    afterRead = await rereadHandle.stat()
    assertRegular(afterRead, 'Private native image')
    assertIdentity(afterRead, opened, 'Private native image')
  } finally { await rereadHandle.close() }
  if (reread.length !== verified.data.length || sha256(reread) !== verified.ref.sha256) fail('CONFLICT', 'Private native image failed post-write digest validation', 409)
  return { path: canonical, stat: afterRead }
}

async function writeProvenance(stateRoot, provenance) {
  const directory = await ensurePrivateDirectory(stateRoot, 'session-source-provenance')
  const path = join(directory, provenance.importId + '.json')
  const temporary = join(directory, '.' + provenance.importId + '.' + randomUUID() + '.tmp')
  const payload = JSON.stringify(provenance, null, 2) + '\n'
  let written
  try {
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600)
    try {
      await handle.writeFile(payload, 'utf8')
      await handle.sync()
      written = await handle.stat()
    } finally { await handle.close() }
    await rename(temporary, path)
    try {
      await validateProvenanceFile(path)
      return path
    } catch (error) {
      // A failed post-rename validation must not leave a poisoned file that
      // permanently blocks retries for this task namespace.
      try {
        const current = await lstat(path)
        if (current.isFile() && !current.isSymbolicLink() && current.nlink === 1
          && written !== undefined && current.dev === written.dev && current.ino === written.ino) {
          await rm(path, { force: true })
        }
      } catch { /* Preserve the original validation failure. */ }
      throw error
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

async function saveStagingProvenance(stateRoot, stagingId, sessionId, references, signal) {
  checkAbort(signal)
  const provenance = validateNativeImageProvenance({
    version: NATIVE_ATTACHMENT_PROVENANCE_VERSION,
    importId: STAGING_IMPORT_PREFIX + stagingId,
    sessionId,
    references,
  })
  const path = await writeProvenance(stateRoot, provenance)
  return path
}

export async function saveNativeImageProvenance({ stateDirectory, taskId, sessionId, references, signal } = {}) {
  checkAbort(signal)
  assertText(stateDirectory, 'State directory', 4096)
  if (!isAbsolute(stateDirectory)) fail('PATH_REFUSED', 'State directory must be absolute', 403)
  validateTaskId(taskId)
  validateSessionId(sessionId)
  const provenance = validateNativeImageProvenance({
    version: NATIVE_ATTACHMENT_PROVENANCE_VERSION,
    importId: taskId + '-' + randomUUID(),
    sessionId,
    references,
  })
  const target = resolve(stateDirectory)
  await mkdir(target, { recursive: true, mode: 0o700 })
  const stateRoot = (await inspectDirectory(target, 'State')).path
  const queueKey = provenanceQueueKey(stateRoot)
  return withProvenanceQueue(queueKey, () => withProvenanceTransaction(stateRoot, taskId, signal, async () => {
    const existing = await taskProvenanceEntries(stateRoot, taskId, signal)
    const requestedById = new Map(provenance.references.map((reference) => [reference.id, reference]))
    for (const record of existing) {
      if (record.provenance.sessionId !== sessionId) fail('CONFLICT', 'Native task provenance belongs to a different session', 409)
      for (const previous of record.provenance.references) {
        const requested = requestedById.get(previous.id)
        if (requested && !sameReference(previous, requested)) fail('CONFLICT', 'Native task provenance id maps to different source evidence', 409)
        for (const candidate of provenance.references) {
          if (candidate.sourceHash === previous.sourceHash && !sameReferenceMetadata(previous, candidate)) {
            fail('CONFLICT', 'Native task provenance hash maps to different image metadata', 409)
          }
        }
      }
    }
    const exact = existing.find(({ provenance: previous }) => previous.sessionId === sessionId
      && sameReferenceSet(previous.references, provenance.references))
    if (exact) return exact.path
    if (provenance.references.length > 0) {
      const provenById = new Map(existing.flatMap(({ provenance: previous }) => previous.references.map((reference) => [reference.id, reference])))
      if (provenance.references.every((reference) => {
        const previous = provenById.get(reference.id)
        return previous !== undefined && sameReference(previous, reference)
      })) return existing[0].path
    }
    return writeProvenance(stateRoot, provenance)
  }))
}

function sameReferenceMetadata(left, right) {
  return left.attachmentId === right.attachmentId
    && left.sourceHash === right.sourceHash
    && left.mediaType === right.mediaType
    && left.bytes === right.bytes
    && left.width === right.width
    && left.height === right.height
}

function sameReference(left, right) {
  return left.id === right.id && sameReferenceMetadata(left, right)
}

function sameReferenceSet(left, right) {
  if (left.length !== right.length) return false
  const byId = new Map(left.map((reference) => [reference.id, reference]))
  return right.every((reference) => {
    const previous = byId.get(reference.id)
    return previous !== undefined && sameReference(previous, reference)
  })
}

function canonicalProvenanceReferences(sessionId, references) {
  return validateNativeImageProvenance({
    version: NATIVE_ATTACHMENT_PROVENANCE_VERSION,
    importId: 'verify',
    sessionId,
    references,
  }).references
}

/**
 * Verifies that every requested reference is durably readable for the task and
 * still bound to the same session. Hosts call this after save/repair and before
 * reporting a task as successfully created.
 */
export async function verifyNativeTaskProvenance({ stateDirectory, taskId, sessionId, references, signal } = {}) {
  checkAbort(signal)
  assertText(stateDirectory, 'State directory', 4096)
  if (!isAbsolute(stateDirectory)) fail('PATH_REFUSED', 'State directory must be absolute', 403)
  validateTaskId(taskId)
  validateSessionId(sessionId)
  const expected = canonicalProvenanceReferences(sessionId, references)
  const root = await inspectDirectory(resolve(stateDirectory), 'State')
  const records = await taskProvenanceEntries(root.path, taskId, signal)
  if (records.length === 0) fail('NOT_FOUND', 'Native task provenance was not found', 404)
  const byId = new Map()
  const byHash = new Map()
  for (const record of records) {
    if (record.provenance.sessionId !== sessionId) fail('CONFLICT', 'Native task provenance belongs to a different session', 409)
    for (const reference of record.provenance.references) {
      const previousById = byId.get(reference.id)
      if (previousById && !sameReference(previousById, reference)) fail('CONFLICT', 'Native task provenance id maps to different source evidence', 409)
      byId.set(reference.id, reference)
      const previousByHash = byHash.get(reference.sourceHash)
      if (previousByHash && !sameReferenceMetadata(previousByHash, reference)) fail('CONFLICT', 'Native task provenance hash maps to conflicting image metadata', 409)
      byHash.set(reference.sourceHash, reference)
    }
  }
  for (const reference of expected) {
    const proven = byId.get(reference.id)
    if (!proven) fail('NOT_FOUND', 'Native image provenance was not found for taskId and sourceHash', 404)
    if (!sameReference(proven, reference)) fail('CONFLICT', 'Native task provenance id maps to different source evidence', 409)
    const provenHash = byHash.get(reference.sourceHash)
    if (!provenHash || !sameReferenceMetadata(provenHash, reference)) fail('CONFLICT', 'Native task provenance hash maps to conflicting image metadata', 409)
  }
  return Object.freeze({
    taskId,
    sessionId,
    provenancePaths: Object.freeze(records.map((record) => record.path)),
    references: Object.freeze(expected.map((reference) => Object.freeze({ ...reference }))),
  })
}

/**
 * Coordinates idempotent task provenance persistence and verification. When the
 * task's persisted source images are supplied, they must exactly match the
 * verified native references before any provenance write occurs.
 */
export async function ensureNativeTaskProvenance({ stateDirectory, taskId, sessionId, references, sourceImages, signal } = {}) {
  checkAbort(signal)
  assertText(stateDirectory, 'State directory', 4096)
  if (!isAbsolute(stateDirectory)) fail('PATH_REFUSED', 'State directory must be absolute', 403)
  validateTaskId(taskId)
  validateSessionId(sessionId)
  const expected = canonicalProvenanceReferences(sessionId, references)
  if (sourceImages !== undefined) {
    if (!Array.isArray(sourceImages) || sourceImages.length !== expected.length) {
      fail('CONFLICT', 'Imported references do not match the persisted task source images', 409)
    }
    const byId = new Map(expected.map((reference) => [reference.id, reference]))
    const matched = new Set()
    for (const source of sourceImages) {
      if (!isRecord(source) || typeof source.id !== 'string' || typeof source.hash !== 'string') {
        fail('CONFLICT', 'Imported references do not match the persisted task source images', 409)
      }
      const reference = byId.get(source.id)
      if (!reference || matched.has(source.id) || reference.sourceHash !== source.hash) {
        fail('CONFLICT', 'Imported references do not match the persisted task source images', 409)
      }
      matched.add(source.id)
    }
    if (matched.size !== expected.length) fail('CONFLICT', 'Imported references do not match the persisted task source images', 409)
  }
  const provenancePath = await saveNativeImageProvenance({ stateDirectory, taskId, sessionId, references: expected, signal })
  const verified = await verifyNativeTaskProvenance({ stateDirectory, taskId, sessionId, references: expected, signal })
  return Object.freeze({
    provenancePath,
    provenancePaths: verified.provenancePaths,
    references: verified.references,
  })
}

async function taskProvenanceEntries(stateRoot, taskId, signal) {
  const directoryPath = join(stateRoot, 'session-source-provenance')
  let directory
  try { directory = await inspectDirectory(directoryPath, 'Native image provenance') }
  catch (error) { if (error?.code === 'NOT_FOUND') return []; throw error }
  if (!inside(stateRoot, directory.path)) fail('PATH_REFUSED', 'Native image provenance is outside stateDirectory', 403)
  const entries = await readdir(directory.path)
  const records = []
  for (const entry of entries) {
    checkAbort(signal)
    if (!entry.endsWith('.json') || !entry.startsWith(taskId + '-')) continue
    const importId = entry.slice(0, -5)
    const provenance = await loadNativeImageProvenance({ stateDirectory: stateRoot, importId, signal })
    records.push({ path: join(directory.path, entry), provenance })
  }
  const sourceById = new Map()
  const metadataByHash = new Map()
  let sessionId
  for (const { provenance } of records) {
    if (sessionId !== undefined && provenance.sessionId !== sessionId) {
      fail('CONFLICT', 'Native task provenance contains references from different sessions', 409)
    }
    sessionId = provenance.sessionId
    for (const reference of provenance.references) {
      const previousSource = sourceById.get(reference.id)
      if (previousSource && !sameReference(previousSource, reference)) {
        fail('CONFLICT', 'Native task provenance id maps to different source evidence', 409)
      }
      sourceById.set(reference.id, reference)
      const previousMetadata = metadataByHash.get(reference.sourceHash)
      if (previousMetadata && !sameReferenceMetadata(previousMetadata, reference)) {
        fail('CONFLICT', 'Native task provenance hash maps to conflicting image metadata', 409)
      }
      metadataByHash.set(reference.sourceHash, reference)
    }
  }
  return records
}

async function validateProvenanceFile(path) {
  const stat = await lstat(path)
  assertRegular(stat, 'Native image provenance')
  const canonical = await realpath(path)
  if (canonical !== resolve(path)) fail('PATH_REFUSED', 'Native image provenance failed canonical path validation', 403)
  const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  let data
  try {
    data = await handle.readFile('utf8')
    const after = await handle.stat()
    assertIdentity(after, stat, 'Native image provenance')
  } finally { await handle.close() }
  if ((await lstat(canonical)).ino !== stat.ino) fail('CONFLICT', 'Native image provenance changed while it was read', 409)
  const provenance = validateNativeImageProvenance(JSON.parse(data))
  const fileName = basename(canonical)
  const expectedImportId = fileName.endsWith('.json') ? fileName.slice(0, -5) : undefined
  if (expectedImportId === undefined || provenance.importId !== expectedImportId) {
    fail('CONFLICT', 'Native image provenance import id does not match its file name', 409)
  }
  return provenance
}

export async function loadNativeImageProvenance({ stateDirectory, importId, signal } = {}) {
  checkAbort(signal)
  assertText(stateDirectory, 'State directory', 4096)
  validateImportId(importId)
  if (!isAbsolute(stateDirectory)) fail('PATH_REFUSED', 'State directory must be absolute', 403)
  const root = await inspectDirectory(resolve(stateDirectory), 'State')
  const directory = await inspectDirectory(join(root.path, 'session-source-provenance'), 'Native image provenance')
  if (!inside(root.path, directory.path)) fail('PATH_REFUSED', 'Native image provenance is outside stateDirectory', 403)
  try { return await validateProvenanceFile(join(directory.path, importId + '.json')) }
  catch (error) {
    if (error?.code === 'ENOENT') fail('NOT_FOUND', 'Native image provenance does not exist', 404, error)
    throw error
  }
}

export async function loadNativeImageReference({ stateDirectory, taskId, sourceHash, sessionId, signal } = {}) {
  checkAbort(signal)
  assertText(stateDirectory, 'State directory', 4096)
  validateTaskId(taskId)
  if (typeof sourceHash !== 'string' || !SHA256_PATTERN.test(sourceHash)) fail('INVALID_INPUT', 'sourceHash must be canonical lowercase SHA-256 hex')
  if (sessionId !== undefined) validateSessionId(sessionId)
  if (!isAbsolute(stateDirectory)) fail('PATH_REFUSED', 'State directory must be absolute', 403)
  const root = await inspectDirectory(resolve(stateDirectory), 'State')
  const records = await taskProvenanceEntries(root.path, taskId, signal)
  let matched
  let recordSessionId
  for (const record of records) {
    const provenance = record.provenance
    if (recordSessionId !== undefined && provenance.sessionId !== recordSessionId) {
      fail('CONFLICT', 'Native task provenance contains references from different sessions', 409)
    }
    recordSessionId = provenance.sessionId
    const matches = provenance.references.filter((reference) => reference.sourceHash === sourceHash)
    for (const match of matches) {
      if (matched && !sameReferenceMetadata(matched, match)) {
        fail('CONFLICT', 'Native task provenance hash maps to conflicting image metadata', 409)
      }
      matched ??= match
    }
  }
  if (sessionId !== undefined && recordSessionId !== undefined && recordSessionId !== sessionId) {
    fail('CONFLICT', 'Native task provenance belongs to a different session', 409)
  }
  if (!matched) fail('NOT_FOUND', 'Native image provenance was not found for taskId and sourceHash', 404)
  return {
    attachmentId: matched.attachmentId,
    sha256: matched.sourceHash,
    mediaType: matched.mediaType,
    bytes: matched.bytes,
    width: matched.width,
    height: matched.height,
  }
}

async function removeVerifiedPrivateDirectory(path, expected) {
  await removeVerifiedDirectoryByQuarantine(path, expected, 'Private native attachment directory during cleanup')
}

async function validateStagingProvenanceFile(path, stat, expectedImportId, sessionId, references, label, quarantine) {
  let handle
  let data
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    data = await handle.readFile('utf8')
    const after = await handle.stat()
    assertIdentity(after, stat, label)
  } catch (error) {
    if (quarantine !== undefined) throw annotateQuarantineError(error, quarantine, false, label)
    throw error
  } finally { await handle?.close() }
  const checked = await lstat(path)
  assertRegular(checked, label)
  assertIdentity(checked, stat, label)
  let provenance
  try { provenance = validateNativeImageProvenance(JSON.parse(data)) }
  catch (error) {
    if (quarantine !== undefined) {
      throw quarantineFailure('CONFLICT', label + ' is not valid; preserved', 409, quarantine, false, label)
    }
    fail('CONFLICT', label + ' is not valid; preserved', 409, error)
  }
  if (provenance.importId !== expectedImportId || provenance.sessionId !== sessionId
    || !sameReferenceSet(provenance.references, references)) {
    if (quarantine !== undefined) {
      throw quarantineFailure('CONFLICT', 'Native image provenance does not match this import; preserved', 409, quarantine, false, label)
    }
    fail('CONFLICT', 'Native image provenance does not match this import; preserved', 409)
  }
}

async function removeStagingProvenance(stateRoot, stagingId, sessionId, references, expectedStat) {
  const expectedImportId = STAGING_IMPORT_PREFIX + stagingId
  let directory
  try { directory = await inspectDirectory(join(stateRoot, 'session-source-provenance'), 'Native image provenance during cleanup') }
  catch (error) {
    if (error instanceof NativeAttachmentIntakeError && error.code === 'NOT_FOUND') return
    throw error
  }
  if (!inside(stateRoot, directory.path)) fail('PATH_REFUSED', 'Native image provenance is outside stateDirectory', 403)
  const path = join(directory.path, expectedImportId + '.json')
  const label = 'Native image provenance during cleanup'
  if (!expectedStat) fail('CONFLICT', label + ' identity is unavailable; preserved', 409)
  const quarantine = cleanupQuarantinePath(path)
  if (!inside(directory.path, resolve(quarantine))) {
    fail('PATH_REFUSED', 'Native image provenance quarantine is outside its directory; preserved', 403)
  }
  const leftover = await inspectQuarantinedFile(quarantine, expectedStat, label)
  if (leftover !== undefined) {
    await validateStagingProvenanceFile(quarantine, leftover, expectedImportId, sessionId, references, label, quarantine)
    await removeQuarantinedFile(quarantine, path, expectedStat, label)
  }
  let stat
  try { stat = await lstat(path) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  assertRegular(stat, label)
  if (stat.dev !== expectedStat.dev || stat.ino !== expectedStat.ino) {
    fail('CONFLICT', label + ' changed during cleanup; preserved', 409)
  }
  const canonical = await realpath(path)
  if (canonical !== resolve(path) || !inside(directory.path, canonical)) {
    fail('PATH_REFUSED', 'Native image provenance failed canonical path validation', 403)
  }
  await validateStagingProvenanceFile(canonical, stat, expectedImportId, sessionId, references, label)
  await removeVerifiedFileByQuarantine(canonical, expectedStat, label)
}

export async function importNativeAgentImages({ images, agent, attachments, stateDirectory, signal } = {}) {
  checkAbort(signal)
  const requested = parseRequestedImages(images)
  const derived = await deriveReferences(agent, signal)
  const byAttachment = new Map(derived.map((ref) => [ref.attachmentId, ref]))
  const selected = requested.map((image) => {
    const ref = byAttachment.get(image.attachmentId)
    if (!ref) fail('NOT_FOUND', 'Native attachment was not found in this session user messages: ' + image.attachmentId, 404)
    return { id: image.id, ref }
  })
  const total = selected.reduce((sum, item) => sum + item.ref.bytes, 0)
  if (total > NATIVE_ATTACHMENT_MAX_TOTAL_BYTES) fail('LIMIT_EXCEEDED', 'Native images exceed the 32 MiB total limit', 413)
  assertText(stateDirectory, 'State directory', 4096)
  if (!isAbsolute(stateDirectory)) fail('PATH_REFUSED', 'State directory must be absolute', 403)
  await mkdir(resolve(stateDirectory), { recursive: true, mode: 0o700 })
  const stateRoot = (await inspectDirectory(resolve(stateDirectory), 'State')).path
  const diagnostics = await scanCleanupLeftovers(stateRoot)
  const sessionId = agent?.session?.id ?? agent?.sessionId ?? agent?.session?.sessionId
  const sessionCandidate = typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 128 && sessionId !== '.' && sessionId !== '..' ? sessionId : 'native-session'
  // Every import is its own staging instance. The same random identity names
  // the private copy directory and the staging provenance record, so two
  // sessions importing the same image never share a conflict namespace.
  const stagingId = randomUUID()
  const sourceDirectory = await ensurePrivateDirectory(join(stateRoot, 'session-source'), stagingId)
  const sourceDirectoryCheck = await inspectDirectory(sourceDirectory, 'Private native attachment directory')
  let stagingProvenance = false
  let stagingReferences
  let stagingProofStat
  const copies = []
  const cleanup = async () => {
    let failure
    try { await removeVerifiedPrivateDirectory(sourceDirectory, sourceDirectoryCheck) } catch (error) { failure ??= error }
    if (stagingProvenance) {
      try { await removeStagingProvenance(stateRoot, stagingId, sessionCandidate, stagingReferences, stagingProofStat) }
      catch (error) { failure ??= error }
    }
    if (failure) throw failure
  }
  try {
    for (let index = 0; index < selected.length; index += 1) {
      checkAbort(signal)
      const verified = await verifyNativeImageReference(selected[index].ref, attachments, { signal })
      copies.push(await writePrivateCopy(sourceDirectory, verified, index))
    }
    checkAbort(signal)
    const references = selected.map((item) => ({
      id: item.id,
      attachmentId: item.ref.attachmentId,
      sourceHash: item.ref.sha256,
      mediaType: item.ref.mediaType,
      bytes: item.ref.bytes,
      width: item.ref.width,
      height: item.ref.height,
    }))
    const provenancePath = await saveStagingProvenance(stateRoot, stagingId, sessionCandidate, references, signal)
    stagingProvenance = true
    stagingReferences = references
    const proofStat = await lstat(provenancePath)
    assertRegular(proofStat, 'Staging native image provenance')
    const proofCanonical = await realpath(provenancePath)
    if (proofCanonical !== resolve(provenancePath) || !inside(stateRoot, proofCanonical)) {
      fail('PATH_REFUSED', 'Staging native image provenance failed canonical path validation', 403)
    }
    stagingProofStat = proofStat
    const result = {
      images: copies.map((copy, index) => ({ id: selected[index].id, path: copy.path })),
      references,
      provenancePath,
      cleanup,
    }
    if (diagnostics.length > 0) result.diagnostics = diagnostics
    return result
  } catch (error) {
    attachDiagnostics(error, diagnostics)
    try { await cleanup() } catch (cleanupError) {
      if (error && typeof error === 'object') attachCleanupError(error, cleanupError)
    }
    try { await rmdir(join(stateRoot, 'session-source')) } catch { /* Keep a nonempty shared directory. */ }
    throw error
  }
}
