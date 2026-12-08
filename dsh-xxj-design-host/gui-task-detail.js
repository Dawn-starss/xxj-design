import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

const TASK_ID_PATTERN = /^agent_task_[a-f0-9]{24}$/
const MAX_IMAGE_BYTES = 25 * 1024 * 1024
const MAX_PACKAGE_BYTES = 128 * 1024 * 1024
const HASH_PATTERN = /^[a-f0-9]{64}$/

export class TaskDetailError extends Error {
  constructor(code, message, status = 400, cause) {
    super(message, cause === undefined ? undefined : { cause })
    this.code = code
    this.status = status
  }
}

function fail(code, message, status = 400, cause) { throw new TaskDetailError(code, message, status, cause) }
function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function samePath(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex') }
function sourceMediaId(id) { return 'source:' + id }
function directionMediaId(productId, candidateId) { return 'direction:' + productId + ':' + candidateId }
function assetMediaId(id) { return 'asset:' + id }

function cleanId(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) fail('VALIDATION', label + ' is invalid')
  return value
}

async function assertDirectoryChain(path, label) {
  let current = resolve(path)
  while (true) {
    let stat
    try { stat = await lstat(current) }
    catch (error) {
      if (error?.code === 'ENOENT') fail('NOT_FOUND', label + ' does not exist', 404, error)
      fail('IO', 'Unable to inspect ' + label, 500, error)
    }
    if (stat.isSymbolicLink()) fail('VALIDATION', label + ' must not pass through a symbolic link or junction', 422)
    if (!stat.isDirectory()) fail('VALIDATION', label + ' must be a real directory', 422)
    let canonical
    try { canonical = await realpath(current) }
    catch (error) {
      if (error?.code === 'ENOENT') fail('NOT_FOUND', label + ' cannot be resolved', 404, error)
      fail('IO', 'Unable to resolve ' + label, 500, error)
    }
    if (!samePath(canonical, current)) fail('VALIDATION', label + ' must not pass through a symbolic link or junction', 422)
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

function sniffMedia(bytes) {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mimeType: 'image/png', extension: 'png' }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mimeType: 'image/jpeg', extension: 'jpg' }
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return { mimeType: 'image/webp', extension: 'webp' }
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))) return { mimeType: 'application/zip', extension: 'zip' }
  fail('UNSUPPORTED_MEDIA', 'Only verified PNG, JPEG, WebP and ZIP files are available', 415)
}

async function readVerifiedMedia(path, expectedHash, kind) {
  if (typeof path !== 'string' || path.length === 0) fail('NOT_FOUND', 'Media is unavailable', 404)
  if (typeof expectedHash !== 'string' || !HASH_PATTERN.test(expectedHash)) fail('INTEGRITY', 'Media integrity metadata is invalid', 422)
  const absolute = resolve(path)
  await assertDirectoryChain(dirname(absolute), 'Media parent')
  let stat
  try { stat = await lstat(absolute) }
  catch (error) {
    if (error?.code === 'ENOENT') fail('NOT_FOUND', 'Media file does not exist', 404, error)
    fail('IO', 'Unable to inspect media file', 500, error)
  }
  if (stat.isSymbolicLink()) fail('VALIDATION', 'Media file must not be a symbolic link or junction', 422)
  if (!stat.isFile()) fail('VALIDATION', 'Media path must be a regular file', 422)
  if (stat.nlink > 1) fail('VALIDATION', 'Media file must not have multiple hard links', 422)
  let canonical
  try { canonical = await realpath(absolute) }
  catch (error) {
    if (error?.code === 'ENOENT') fail('NOT_FOUND', 'Media file cannot be resolved', 404, error)
    fail('IO', 'Unable to resolve media file', 500, error)
  }
  if (!samePath(canonical, absolute)) fail('VALIDATION', 'Media file must not pass through a symbolic link or junction', 422)
  const maxBytes = kind === 'package' ? MAX_PACKAGE_BYTES : MAX_IMAGE_BYTES
  if (stat.size > maxBytes) fail('VALIDATION', 'Media file exceeds the allowed size', 413)
  let handle
  try { handle = await open(canonical, 'r') }
  catch (error) {
    if (error?.code === 'ENOENT') fail('NOT_FOUND', 'Media file does not exist', 404, error)
    fail('IO', 'Unable to open media file', 500, error)
  }
  let primary
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink > 1) fail('CONFLICT', 'Media file changed while it was being opened', 409)
    if (opened.size > maxBytes) fail('VALIDATION', 'Media file exceeds the allowed size', 413)
    const bytes = await handle.readFile()
    if (bytes.length > maxBytes) fail('VALIDATION', 'Media file exceeds the allowed size', 413)
    const hash = sha256(bytes)
    if (hash !== expectedHash) fail('INTEGRITY', 'Media file hash does not match the verified task state', 422)
    const media = sniffMedia(bytes)
    if (kind === 'package' && media.mimeType !== 'application/zip') fail('UNSUPPORTED_MEDIA', 'Package media must be a verified ZIP file', 415)
    if (kind === 'image' && media.mimeType === 'application/zip') fail('UNSUPPORTED_MEDIA', 'Image media must be a verified image file', 415)
    return { bytes, hash, ...media }
  } catch (error) {
    primary = error
    throw error
  } finally {
    try { await handle.close() }
    catch (error) {
      if (primary === undefined) throw error
      if (primary !== null && (typeof primary === 'object' || typeof primary === 'function')) {
        if (primary.cleanupError === undefined) primary.cleanupError = error
        else if (Array.isArray(primary.cleanupError)) primary.cleanupError.push(error)
        else primary.cleanupError = [primary.cleanupError, error]
      }
    }
  }
}

function mediaDescriptors(state) {
  const descriptors = new Map()
  for (const image of state.sourceImages || []) {
    const id = cleanId(image.id, 'Source image id')
    descriptors.set(sourceMediaId(id), { path: image.path, hash: image.hash, kind: 'image', name: id })
  }
  for (const [productId, reviews] of Object.entries(state.directionReviews || {})) {
    for (const review of reviews || []) {
      const candidateId = cleanId(review.candidateId, 'Direction candidate id')
      descriptors.set(directionMediaId(productId, candidateId), { path: review.imagePath, hash: review.imageHash, kind: 'image', name: candidateId })
    }
  }
  for (const asset of state.assets || []) {
    const id = cleanId(asset.assetId, 'Asset id')
    descriptors.set(assetMediaId(id), { path: asset.path, hash: asset.hash, kind: 'image', name: id })
  }
  if (state.packageManifest?.packagePath && state.packageManifest?.packageHash) {
    descriptors.set('package', { path: state.packageManifest.packagePath, hash: state.packageManifest.packageHash, kind: 'package', name: state.taskId })
  }
  return descriptors
}

function projectDirectionReview(review) {
  if (!review) return null
  return {
    width: review.width,
    height: review.height,
    hash: review.imageHash,
    scores: review.scores,
    issues: review.issues || [],
    scorer: review.scorer ? { name: review.scorer.name, version: review.scorer.version } : null
  }
}

/** Projects a verified task into GUI-safe fields; raw state and filesystem paths never leave this module. */
export function projectAgentTaskDetail(state) {
  if (!isRecord(state)) fail('VALIDATION', 'A verified task state is required', 422)
  const selectedDirections = state.selectedDirections || {}
  const reviews = state.directionReviews || {}
  const products = (state.groups || []).map((group) => {
    const productId = group.productId
    const selected = selectedDirections[productId]
    const candidates = (state.directionCandidates?.[productId] || []).map((candidate) => {
      const review = (reviews[productId] || []).find((item) => item.candidateId === candidate.id) || null
      return {
        id: candidate.id,
        directionId: candidate.directionId,
        name: candidate.name,
        status: candidate.status,
        rationale: candidate.rationale,
        palette: candidate.palette || [],
        typography: candidate.typography,
        composition: candidate.composition,
        lighting: candidate.lighting,
        backgroundGuidance: candidate.backgroundGuidance,
        requiresUserSelection: candidate.requiresUserSelection === true,
        localOnly: candidate.localOnly === true,
        selected: selected?.candidateId === candidate.id,
        selectionReason: selected?.candidateId === candidate.id ? selected.reason : null,
        sample: {
          status: review ? 'verified' : (candidate.sampleState?.status || 'not-generated'),
          realSample: Boolean(review),
          mediaId: review ? directionMediaId(productId, candidate.id) : null,
          width: review?.width || null,
          height: review?.height || null,
          hash: review?.imageHash || null
        },
        review: projectDirectionReview(review)
      }
    })
    const analysis = (state.productAnalyses || []).find((item) => item.productId === productId)
    return {
      productId,
      status: group.status,
      sourceImageIds: group.sourceImageIds || [],
      primaryImageId: group.primaryImageId || null,
      sourceImages: (group.sourceImageIds || []).map((id) => {
        const image = (state.sourceImages || []).find((item) => item.id === id)
        return image ? { id: image.id, width: image.width, height: image.height, hash: image.hash, mediaId: sourceMediaId(id) } : { id, width: null, height: null, hash: null, mediaId: null }
      }),
      candidates,
      decision: selected ? {
        status: selected.status,
        candidateId: selected.candidateId,
        selectionMethod: selected.selectionMethod,
        reason: selected.reason,
        totalScore: selected.totalScore ?? null,
        scores: selected.scores || null,
        ranking: selected.ranking || []
      } : null,
      facts: (analysis?.facts || []).map((fact) => ({ key: fact.key, value: fact.value, source: fact.source, confidence: fact.confidence, requiresUserConfirmation: fact.requiresUserConfirmation === true })),
      uncertainties: analysis?.uncertainties || [],
      forbiddenClaims: analysis?.forbiddenClaims || [],
      assets: (state.assets || []).filter((asset) => asset.productId === productId).map((asset) => ({
        assetId: asset.assetId,
        role: asset.role,
        width: asset.width,
        height: asset.height,
        hash: asset.hash,
        mediaId: assetMediaId(asset.assetId)
      }))
    }
  })
  const manifest = state.packageManifest
  const packageAvailable = Boolean(manifest?.packagePath && manifest?.packageHash)
  return {
    task: {
      taskId: state.taskId,
      revision: state.revision,
      phase: state.phase,
      productCount: (state.groups || []).length,
      sourceImageCount: (state.sourceImages || []).length,
      assetCount: (state.assets || []).length,
      selectedDirectionCount: Object.keys(selectedDirections).length,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt
    },
    products,
    review: state.review ? { status: state.review.status, assetIds: state.review.assetIds || [] } : null,
    package: packageAvailable ? {
      available: true,
      mediaId: 'package',
      hash: manifest.packageHash,
      createdAt: manifest.createdAt,
      reviewStatus: manifest.reviewStatus,
      productIds: manifest.productIds || [],
      assetCount: (manifest.assets || []).length
    } : { available: false, mediaId: null }
  }
}

export function createAgentTaskDetailReader({ taskStore }) {
  if (!taskStore || typeof taskStore.peek !== 'function') throw new Error('A verified task store is required')
  const readState = async (input) => {
    if (!isRecord(input)) fail('VALIDATION', 'Task detail input must be an object')
    const taskId = cleanId(input.taskId, 'Task id')
    if (!TASK_ID_PATTERN.test(taskId)) fail('VALIDATION', 'Task id is invalid')
    return taskStore.peek(taskId)
  }
  return {
    async detail(input = {}) {
      const state = await readState(input)
      if (state.taskId !== input.taskId) fail('CONFLICT', 'Task id does not match the verified state', 409)
      return projectAgentTaskDetail(state)
    },
    async media(input = {}) {
      const state = await readState(input)
      if (state.taskId !== input.taskId) fail('CONFLICT', 'Task id does not match the verified state', 409)
      const mediaId = cleanId(input.mediaId, 'Media id')
      const descriptor = mediaDescriptors(state).get(mediaId)
      if (!descriptor) fail('NOT_FOUND', 'Media is not part of this task', 404)
      const media = await readVerifiedMedia(descriptor.path, descriptor.hash, descriptor.kind)
      const safeName = descriptor.name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'media'
      return { ...media, fileName: safeName + '.' + media.extension }
    }
  }
}
