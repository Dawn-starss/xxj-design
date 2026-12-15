import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { createAgentTaskFromImages, inspectImageBytes } from 'dsh-xxj-design'

export const GUI_TASK_UPLOAD_MAX_IMAGES = 12
export const GUI_TASK_UPLOAD_MAX_IMAGE_BYTES = 8 * 1024 * 1024
export const GUI_TASK_UPLOAD_MAX_TOTAL_BYTES = 32 * 1024 * 1024
export const GUI_TASK_UPLOAD_MAX_BODY_BYTES = 48 * 1024 * 1024
export const GUI_TASK_UPLOAD_MAX_DIMENSION = 8192
export const GUI_TASK_UPLOAD_MAX_PIXELS = 40_000_000
export const GUI_TASK_CREATE_MAX_ATTEMPTS = 5

const IMAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const TASK_ID_PATTERN = /^agent_task_[a-f0-9]{24}$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/
const CLEANUP_LEFTOVER_PREFIX = '.gui-cleanup-'

export class GuiTaskUploadError extends Error {
  constructor(code, message, status = 400, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.code = code
    this.status = status
  }
}

function fail(code, message, status = 400, cause) { throw new GuiTaskUploadError(code, message, status, cause) }
function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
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
async function scanCleanupLeftovers(uploadRoot) {
  const diagnostics = []
  let entries
  try { entries = await readdir(uploadRoot) }
  catch (error) {
    diagnostics.push({
      code: 'CLEANUP_LEFTOVER_SCAN_FAILED',
      kind: 'gui-upload-quarantine',
      directory: uploadRoot,
      message: 'Could not inspect task upload directory for preserved cleanup leftovers: ' + (error instanceof Error ? error.message : String(error)),
    })
    return diagnostics
  }
  for (const entry of entries.slice().sort()) {
    if (!entry.startsWith(CLEANUP_LEFTOVER_PREFIX)) continue
    const path = join(uploadRoot, entry)
    let entryType
    try {
      const stat = await lstat(path)
      entryType = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other'
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      diagnostics.push({
        code: 'CLEANUP_LEFTOVER_SCAN_FAILED',
        kind: 'gui-upload-quarantine',
        path,
        message: 'Could not inspect preserved cleanup leftover: ' + (error instanceof Error ? error.message : String(error)),
      })
      continue
    }
    diagnostics.push({
      code: 'CLEANUP_LEFTOVER_PRESERVED',
      kind: 'gui-upload-quarantine',
      path,
      entryType,
      message: 'Preserved cleanup leftover without persisted identity from a previous process: ' + path,
    })
  }
  return diagnostics
}

function assertWithin(root, candidate, label) {
  const rel = relative(root, candidate)
  if (rel === '..' || rel.startsWith('..' + '/') || rel.startsWith('..\\') || isAbsolute(rel)) fail('VALIDATION', label + ' escapes the host state directory')
}
async function validateDirectory(path, label) {
  let stat
  try { stat = await lstat(path) }
  catch (error) {
    if (error?.code === 'ENOENT') fail('VALIDATION', label + ' directory does not exist')
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('VALIDATION', label + ' must be a real directory and must not be a symbolic link')
  let canonical
  try { canonical = await realpath(path) }
  catch (error) {
    if (error?.code === 'ENOENT') fail('VALIDATION', label + ' directory does not exist')
    throw error
  }
  assertWithin(canonical, resolve(path), label)
  return { canonical, stat }
}
function detectImage(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { format: 'png', extension: 'png' }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { format: 'jpeg', extension: 'jpg' }
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString('ascii'))) return { format: 'gif', extension: 'gif' }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return { format: 'webp', extension: 'webp' }
  fail('VALIDATION', 'Unsupported image format; PNG, JPEG, WebP or GIF is required')
}
function parseUploads(input) {
  if (!isRecord(input)) fail('VALIDATION', 'Task creation input must be an object')
  for (const key of Object.keys(input)) if (key !== 'images') fail('VALIDATION', 'Unknown task creation field: ' + key)
  if (!Array.isArray(input.images) || input.images.length < 1) fail('VALIDATION', 'At least one source image is required')
  if (input.images.length > GUI_TASK_UPLOAD_MAX_IMAGES) fail('VALIDATION', 'At most ' + GUI_TASK_UPLOAD_MAX_IMAGES + ' source images are allowed')
  const ids = new Set()
  let total = 0
  const images = input.images.map((image, index) => {
    if (!isRecord(image)) fail('VALIDATION', 'Image ' + (index + 1) + ' must be an object')
    for (const key of Object.keys(image)) if (key !== 'id' && key !== 'dataBase64') fail('VALIDATION', 'Unknown image field: ' + key)
    if (typeof image.id !== 'string' || !IMAGE_ID_PATTERN.test(image.id)) fail('VALIDATION', 'Image IDs must be 1–128 letters, numbers, dots, underscores or hyphens')
    if (ids.has(image.id)) fail('VALIDATION', 'Image IDs must be unique')
    ids.add(image.id)
    if (typeof image.dataBase64 !== 'string' || image.dataBase64.length === 0) fail('VALIDATION', 'Image dataBase64 is required')
    if (image.dataBase64.length > Math.ceil(GUI_TASK_UPLOAD_MAX_IMAGE_BYTES / 3) * 4 + 4) fail('VALIDATION', 'Image exceeds 8 MiB')
    if (!BASE64_PATTERN.test(image.dataBase64)) fail('VALIDATION', 'Image dataBase64 is not canonical base64')
    const bytes = Buffer.from(image.dataBase64, 'base64')
    if (bytes.length === 0 || bytes.length > GUI_TASK_UPLOAD_MAX_IMAGE_BYTES) fail('VALIDATION', 'Image must be between 1 byte and 8 MiB')
    if (bytes.toString('base64') !== image.dataBase64) fail('VALIDATION', 'Image dataBase64 is not canonical base64')
    total += bytes.length
    if (total > GUI_TASK_UPLOAD_MAX_TOTAL_BYTES) fail('VALIDATION', 'Total image data exceeds 32 MiB')
    const type = detectImage(bytes)
    return { id: image.id, bytes, ...type }
  })
  return images
}
async function verifyDecodedImage(image) {
  let metadata
  try { metadata = await inspectImageBytes({ dataBase64: image.bytes.toString('base64') }) }
  catch (error) { fail('VALIDATION', 'Image ' + image.id + ' could not be decoded', 400, error) }
  if (metadata.format !== image.format) fail('VALIDATION', 'Image ' + image.id + ' format does not match its contents')
  if (!Number.isSafeInteger(metadata.width) || !Number.isSafeInteger(metadata.height) || metadata.width < 1 || metadata.height < 1) fail('VALIDATION', 'Image ' + image.id + ' has invalid dimensions')
  if (metadata.width > GUI_TASK_UPLOAD_MAX_DIMENSION || metadata.height > GUI_TASK_UPLOAD_MAX_DIMENSION || metadata.width * metadata.height > GUI_TASK_UPLOAD_MAX_PIXELS) fail('VALIDATION', 'Image ' + image.id + ' exceeds the dimension or pixel limit')
  return { width: metadata.width, height: metadata.height }
}

async function writeVerifiedImage(directory, image, index, openFile) {
  const path = join(directory, String(index + 1).padStart(2, '0') + '-' + createHash('sha256').update(image.id).digest('hex').slice(0, 12) + '.' + image.extension)
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0)
  const handle = await openFile(path, flags, 0o600)
  let failure
  let opened
  try {
    await handle.writeFile(image.bytes)
    opened = await handle.stat()
    if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1 || opened.size !== image.bytes.length) fail('CONFLICT', 'Uploaded image changed while it was being written', 409)
  } catch (error) { failure = error }
  try { await handle.close() } catch (error) { if (failure === undefined) failure = error; else attachCleanupError(failure, error) }
  if (failure !== undefined) throw failure
  const checked = await lstat(path)
  if (checked.isSymbolicLink() || !checked.isFile() || checked.nlink !== 1 || checked.dev !== opened.dev || checked.ino !== opened.ino || checked.size !== image.bytes.length) fail('CONFLICT', 'Uploaded image changed after it was written', 409)
  const canonical = await realpath(path)
  assertWithin(directory, canonical, 'Uploaded image')
  return { id: image.id, path: canonical }
}

function cleanupQuarantinePath(path) {
  return join(dirname(path), '.gui-cleanup-' + createHash('sha256').update(resolve(path)).digest('hex').slice(0, 32))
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
  return annotateQuarantineError(new GuiTaskUploadError(code, message, status), quarantine, restored, label)
}

async function restoreGuiQuarantine(quarantine, originalPath) {
  try {
    const missing = await lstat(originalPath).then(() => false, (error) => error?.code === 'ENOENT')
    if (!missing) return false
    await rename(quarantine, originalPath)
    return true
  } catch { return false }
}

async function inspectQuarantinedUploadFile(quarantine, expected, label) {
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

async function removeQuarantinedUploadFile(quarantine, originalPath, expected, label) {
  try {
    const checked = await lstat(quarantine)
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
    if (error instanceof GuiTaskUploadError && error.quarantinePath !== undefined) throw error
    const restored = await restoreGuiQuarantine(quarantine, originalPath)
    throw annotateQuarantineError(error, quarantine, restored, label)
  }
}

async function removeVerifiedUploadFileByQuarantine(path, expected, label) {
  if (!expected) fail('CONFLICT', label + ' identity is unavailable; preserved', 409)
  const quarantine = cleanupQuarantinePath(path)
  const leftover = await inspectQuarantinedUploadFile(quarantine, expected, label)
  if (leftover !== undefined) {
    await removeQuarantinedUploadFile(quarantine, path, expected, label)
  }
  let stat
  try { stat = await lstat(path) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1
    || stat.dev !== expected.dev || stat.ino !== expected.ino) {
    fail('CONFLICT', label + ' changed during cleanup; preserved', 409)
  }
  try {
    const canonical = await realpath(path)
    if (canonical !== resolve(path)) fail('PATH_REFUSED', label + ' failed canonical path validation during cleanup; preserved', 403)
  } catch (error) { if (error?.code === 'ENOENT') return; throw error }
  try { await rename(path, quarantine) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  let moved
  try {
    moved = await inspectQuarantinedUploadFile(quarantine, expected, label)
  } catch (error) {
    const restored = await restoreGuiQuarantine(quarantine, path)
    if (error && typeof error === 'object') {
      error.quarantineRestored = restored
      if (restored && error.quarantinePath !== undefined) {
        try { error.message = String(error.message).replace('; ' + label + ' preserved at quarantine path: ' + quarantine, '') } catch {}
      }
    }
    throw error
  }
  if (moved === undefined) {
    const restored = await restoreGuiQuarantine(quarantine, path)
    throw quarantineFailure('CONFLICT', label + ' disappeared during cleanup; preserved', 409, quarantine, restored, label)
  }
  await removeQuarantinedUploadFile(quarantine, path, expected, label)
}

async function inspectQuarantinedUploadDirectory(quarantine, expected, label) {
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

async function removeQuarantinedUploadDirectory(quarantine, originalPath, expected, label) {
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
    if (error instanceof GuiTaskUploadError && error.quarantinePath !== undefined) throw error
    const restored = await restoreGuiQuarantine(quarantine, originalPath)
    throw annotateQuarantineError(error, quarantine, restored, label)
  }
}

async function removeVerifiedUploadDirectory(path, expected) {
  const quarantine = cleanupQuarantinePath(path)
  const leftover = await inspectQuarantinedUploadDirectory(quarantine, expected, 'Task upload directory during cleanup')
  if (leftover !== undefined) {
    await removeQuarantinedUploadDirectory(quarantine, path, expected, 'Task upload directory during cleanup')
  }
  let stat
  try { stat = await lstat(path) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail('CONFLICT', 'Task upload directory changed during cleanup; preserved', 409)
  let canonical
  try { canonical = await realpath(path) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  if (canonical !== expected.canonical || canonical !== resolve(path)
    || stat.dev !== expected.stat.dev || stat.ino !== expected.stat.ino) {
    fail('CONFLICT', 'Task upload directory changed during cleanup; preserved', 409)
  }
  try { await rename(path, quarantine) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  let moved
  try {
    moved = await inspectQuarantinedUploadDirectory(quarantine, expected, 'Task upload directory during cleanup')
  } catch (error) {
    const restored = await restoreGuiQuarantine(quarantine, path)
    if (error && typeof error === 'object') {
      error.quarantineRestored = restored
      if (restored && error.quarantinePath !== undefined) {
        try { error.message = String(error.message).replace('; Task upload directory during cleanup preserved at quarantine path: ' + quarantine, '') } catch {}
      }
    }
    throw error
  }
  if (moved === undefined) {
    const restored = await restoreGuiQuarantine(quarantine, path)
    throw quarantineFailure('CONFLICT', 'Task upload directory during cleanup disappeared during cleanup; preserved', 409, quarantine, restored, 'Task upload directory during cleanup')
  }
  await removeQuarantinedUploadDirectory(quarantine, path, expected, 'Task upload directory during cleanup')
}

async function cleanupFailedUploadBinding(path, opened, failure) {
  if (opened === undefined) {
    attachCleanupError(failure, new Error('Upload binding cleanup skipped because file identity could not be verified'))
    return
  }
  try { await removeVerifiedUploadFileByQuarantine(path, opened, 'Upload binding during cleanup') }
  catch (error) { attachCleanupError(failure, error) }
}

async function createUploadBinding(directory, openFile) {
  const path = join(directory, '.gui-upload-binding-' + randomUUID())
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0)
  const handle = await openFile(path, flags, 0o600)
  let failure
  let opened
  try {
    opened = await handle.stat()
    if (!opened.isFile() || opened.isSymbolicLink() || opened.nlink !== 1) fail('CONFLICT', 'Upload binding changed while it was being created', 409)
    await handle.writeFile('gui-upload-binding')
    const written = await handle.stat()
    if (!written.isFile() || written.isSymbolicLink() || written.nlink !== 1 || written.dev !== opened.dev || written.ino !== opened.ino || written.size !== Buffer.byteLength('gui-upload-binding')) fail('CONFLICT', 'Upload binding changed while it was being created', 409)
    opened = written
  } catch (error) { failure = error }
  try { await handle.close() } catch (error) { if (failure === undefined) failure = error; else attachCleanupError(failure, error) }
  if (failure !== undefined) {
    await cleanupFailedUploadBinding(path, opened, failure)
    throw failure
  }
  try {
    const checked = await lstat(path)
    if (!checked.isFile() || checked.isSymbolicLink() || checked.nlink !== 1 || checked.dev !== opened.dev || checked.ino !== opened.ino || checked.size !== opened.size) fail('CONFLICT', 'Upload binding changed after it was created', 409)
    return { path, stat: checked }
  } catch (error) {
    await cleanupFailedUploadBinding(path, opened, error)
    throw error
  }
}

async function assertUploadBinding(directory, expected, binding) {
  const checked = await validateDirectory(directory, 'Task upload')
  if (checked.canonical !== expected.canonical || checked.stat.dev !== expected.stat.dev || checked.stat.ino !== expected.stat.ino) fail('CONFLICT', 'Task upload root changed during image upload', 409)
  let stat
  try { stat = await lstat(binding.path) }
  catch (error) {
    if (error?.code === 'ENOENT') fail('CONFLICT', 'Task upload binding disappeared during image upload', 409)
    throw error
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.dev !== binding.stat.dev || stat.ino !== binding.stat.ino || stat.size !== binding.stat.size) fail('CONFLICT', 'Task upload binding changed during image upload', 409)
  return checked
}

async function removeUploadBinding(binding) {
  await removeVerifiedUploadFileByQuarantine(binding.path, binding.stat, 'Task upload binding during cleanup')
}

export async function uploadTaskImages({ stateDirectory, storageKey, taskStore, input, now, openFile = open, createTask = createAgentTaskFromImages }) {
  if (typeof stateDirectory !== 'string' || !stateDirectory.trim()) fail('UNSUPPORTED', 'Task uploads require a host state directory', 503)
  if (typeof storageKey !== 'string' || storageKey.length < 32) fail('UNSUPPORTED', 'Task uploads require the host storage key', 503)
  if (!taskStore || typeof taskStore.createIfAbsent !== 'function') fail('UNSUPPORTED', 'Task store is unavailable in this host', 503)
  if (typeof createTask !== 'function') fail('UNSUPPORTED', 'Task creation is unavailable in this host', 503)
  const images = parseUploads(input)
  for (const image of images) Object.assign(image, await verifyDecodedImage(image))
  const stateRoot = resolve(stateDirectory)
  const root = await validateDirectory(stateRoot, 'Task state')
  const uploadRoot = join(root.canonical, 'gui-uploads')
  await mkdir(uploadRoot, { recursive: true, mode: 0o700 })
  const checkedUploadRoot = await validateDirectory(uploadRoot, 'Task upload')
  assertWithin(root.canonical, checkedUploadRoot.canonical, 'Task upload')
  const diagnostics = await scanCleanupLeftovers(checkedUploadRoot.canonical)
  let binding
  try { binding = await createUploadBinding(checkedUploadRoot.canonical, openFile) }
  catch (error) { attachDiagnostics(error, diagnostics); throw error }
  let uploadDirectory
  let uploadDirectoryIdentity
  let committed = false
  let creationAttempted = false
  let result
  let failure
  try {
    await assertUploadBinding(checkedUploadRoot.canonical, checkedUploadRoot, binding)
    uploadDirectory = await mkdtemp(join(checkedUploadRoot.canonical, 'task-'))
    const checkedDirectory = await validateDirectory(uploadDirectory, 'Task upload')
    assertWithin(checkedUploadRoot.canonical, checkedDirectory.canonical, 'Task upload')
    uploadDirectoryIdentity = checkedDirectory
    await assertUploadBinding(checkedUploadRoot.canonical, checkedUploadRoot, binding)
    const sourceImages = []
    for (let index = 0; index < images.length; index += 1) {
      sourceImages.push(await writeVerifiedImage(checkedDirectory.canonical, images[index], index, openFile))
      await assertUploadBinding(checkedUploadRoot.canonical, checkedUploadRoot, binding)
    }
    const verifiedDirectory = await validateDirectory(uploadDirectory, 'Task upload')
    if (verifiedDirectory.canonical !== checkedDirectory.canonical || verifiedDirectory.stat.dev !== checkedDirectory.stat.dev || verifiedDirectory.stat.ino !== checkedDirectory.stat.ino) fail('CONFLICT', 'Task upload directory changed while images were written', 409)
    await assertUploadBinding(checkedUploadRoot.canonical, checkedUploadRoot, binding)
    let state
    for (let attempt = 1; ; attempt += 1) {
      creationAttempted = false
      await assertUploadBinding(checkedUploadRoot.canonical, checkedUploadRoot, binding)
      const candidate = await createTask({
        images: sourceImages,
        storageKey,
        allowedSourceRoots: [verifiedDirectory.canonical],
        ...(now !== undefined ? { now } : {}),
      })
      if (!isRecord(candidate) || typeof candidate.taskId !== 'string' || !TASK_ID_PATTERN.test(candidate.taskId) || candidate.revision !== 0) {
        fail('INTERNAL', 'Task creation returned an invalid initial task state', 500)
      }
      creationAttempted = true
      const status = await taskStore.createIfAbsent(candidate)
      if (status === 'created') {
        state = candidate
        break
      }
      if (status !== 'exists') fail('INTERNAL', 'Task store returned an unexpected create result', 500)
      // A random task ID collision must never reuse or load the existing
      // historical task. Retry with a fresh independently created task state.
      if (attempt >= GUI_TASK_CREATE_MAX_ATTEMPTS) {
        const collisionError = new GuiTaskUploadError(
          'CONFLICT',
          'Unable to allocate a unique agent task ID after ' + attempt + ' attempts; no historical task was loaded',
          409,
        )
        try { await removeVerifiedUploadDirectory(uploadDirectory, checkedDirectory) }
        catch (cleanupError) { attachCleanupError(collisionError, cleanupError) }
        uploadDirectory = undefined
        throw collisionError
      }
    }
    committed = true
    result = { status: 'created', state }
  } catch (error) {
    attachDiagnostics(error, diagnostics)
    failure = error
    if (uploadDirectory && uploadDirectoryIdentity && !committed && !creationAttempted) {
      try { await removeVerifiedUploadDirectory(uploadDirectory, uploadDirectoryIdentity) }
      catch (cleanupError) { attachCleanupError(error, cleanupError) }
    }
    throw error
  } finally {
    try { await removeUploadBinding(binding) }
    catch (error) {
      if (failure !== undefined) attachCleanupError(failure, error)
      else if (result !== undefined) result.cleanupError = error instanceof Error ? error.message : String(error)
      else { attachDiagnostics(error, diagnostics); throw error }
    }
  }
  if (result !== undefined && diagnostics.length > 0) result.diagnostics = diagnostics
  return result
}
