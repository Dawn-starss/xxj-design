import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { createAgentTaskFromImages, inspectImageBytes } from 'dsh-xxj-design'

export const GUI_TASK_UPLOAD_MAX_IMAGES = 12
export const GUI_TASK_UPLOAD_MAX_IMAGE_BYTES = 8 * 1024 * 1024
export const GUI_TASK_UPLOAD_MAX_TOTAL_BYTES = 32 * 1024 * 1024
export const GUI_TASK_UPLOAD_MAX_BODY_BYTES = 48 * 1024 * 1024
export const GUI_TASK_UPLOAD_MAX_DIMENSION = 8192
export const GUI_TASK_UPLOAD_MAX_PIXELS = 40_000_000

const IMAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/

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

async function cleanupFailedUploadBinding(path, opened, failure) {
  let stat
  try { stat = await lstat(path) } catch (error) {
    if (error?.code !== 'ENOENT') attachCleanupError(failure, error)
    return
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return
  if (opened !== undefined && (stat.dev !== opened.dev || stat.ino !== opened.ino)) return
  try { await rm(path, { force: true }) } catch (error) { attachCleanupError(failure, error) }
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
  let stat
  try { stat = await lstat(binding.path) }
  catch (error) { if (error?.code === 'ENOENT') return; throw error }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.dev !== binding.stat.dev || stat.ino !== binding.stat.ino || stat.size !== binding.stat.size) return
  await rm(binding.path, { force: true })
}

export async function uploadTaskImages({ stateDirectory, storageKey, taskStore, input, now, openFile = open }) {
  if (typeof stateDirectory !== 'string' || !stateDirectory.trim()) fail('UNSUPPORTED', 'Task uploads require a host state directory', 503)
  if (typeof storageKey !== 'string' || storageKey.length < 32) fail('UNSUPPORTED', 'Task uploads require the host storage key', 503)
  if (!taskStore || typeof taskStore.createIfAbsent !== 'function' || typeof taskStore.load !== 'function') fail('UNSUPPORTED', 'Task store is unavailable in this host', 503)
  const images = parseUploads(input)
  for (const image of images) Object.assign(image, await verifyDecodedImage(image))
  const stateRoot = resolve(stateDirectory)
  const root = await validateDirectory(stateRoot, 'Task state')
  const uploadRoot = join(root.canonical, 'gui-uploads')
  await mkdir(uploadRoot, { recursive: true, mode: 0o700 })
  const checkedUploadRoot = await validateDirectory(uploadRoot, 'Task upload')
  assertWithin(root.canonical, checkedUploadRoot.canonical, 'Task upload')
  const binding = await createUploadBinding(checkedUploadRoot.canonical, openFile)
  let uploadDirectory
  let committed = false
  let creationAttempted = false
  let result
  let failure
  try {
    await assertUploadBinding(checkedUploadRoot.canonical, checkedUploadRoot, binding)
    uploadDirectory = await mkdtemp(join(checkedUploadRoot.canonical, 'task-'))
    await assertUploadBinding(checkedUploadRoot.canonical, checkedUploadRoot, binding)
    const checkedDirectory = await validateDirectory(uploadDirectory, 'Task upload')
    assertWithin(checkedUploadRoot.canonical, checkedDirectory.canonical, 'Task upload')
    const sourceImages = []
    for (let index = 0; index < images.length; index += 1) {
      sourceImages.push(await writeVerifiedImage(checkedDirectory.canonical, images[index], index, openFile))
      await assertUploadBinding(checkedUploadRoot.canonical, checkedUploadRoot, binding)
    }
    const verifiedDirectory = await validateDirectory(uploadDirectory, 'Task upload')
    if (verifiedDirectory.canonical !== checkedDirectory.canonical || verifiedDirectory.stat.dev !== checkedDirectory.stat.dev || verifiedDirectory.stat.ino !== checkedDirectory.stat.ino) fail('CONFLICT', 'Task upload directory changed while images were written', 409)
    await assertUploadBinding(checkedUploadRoot.canonical, checkedUploadRoot, binding)
    const state = await createAgentTaskFromImages({ images: sourceImages, storageKey, allowedSourceRoots: [verifiedDirectory.canonical], ...(now !== undefined ? { now } : {}) })
    creationAttempted = true
    const status = await taskStore.createIfAbsent(state)
    committed = true
    result = { status, state: status === 'exists' ? undefined : state }
    if (status === 'exists') {
      try { await rm(uploadDirectory, { recursive: true, force: true }) }
      catch (error) { result.cleanupError = error }
      try { result.state = await taskStore.load(state.taskId) }
      catch (error) { if (result.cleanupError !== undefined) attachCleanupError(error, result.cleanupError); throw error }
    }
  } catch (error) {
    failure = error
    if (uploadDirectory && !committed && !creationAttempted) {
      try { await rm(uploadDirectory, { recursive: true, force: true }) } catch (cleanupError) { attachCleanupError(error, cleanupError) }
    }
    throw error
  } finally {
    try { await removeUploadBinding(binding) }
    catch (error) {
      if (failure !== undefined) attachCleanupError(failure, error)
      else if (result !== undefined) result.cleanupError = error instanceof Error ? error.message : String(error)
      else throw error
    }
  }
  return result
}
