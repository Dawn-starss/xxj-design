import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { dirname, extname, isAbsolute, parse, relative, resolve, sep } from 'node:path'

const TASK_ID_PATTERN = /^agent_task_[a-f0-9]{24}$/
const MAX_MEDIA_BYTES = 32 * 1024 * 1024
const MIME_BY_EXTENSION = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
])

export class GuiDetailError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'GuiDetailError'
    this.status = status
    this.code = code
  }
}

function fail(status, code, message) {
  throw new GuiDetailError(status, code, message)
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertTaskId(taskId) {
  if (!TASK_ID_PATTERN.test(taskId)) fail(400, 'INVALID_TASK_ID', 'Invalid agent task ID')
}

function contained(root, target) {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

async function assertRealDirectoryChain(path, label) {
  if (!isAbsolute(path)) fail(422, 'INVALID_MEDIA_PATH', label + ' must be absolute')
  const parsed = parse(path)
  const segments = path.slice(parsed.root.length).split(sep).filter(Boolean)
  let current = parsed.root
  for (const segment of segments) {
    current = joinPath(current, segment)
    const info = await lstat(current)
    if (info.isSymbolicLink() || !info.isDirectory()) fail(422, 'UNSAFE_MEDIA_PATH', label + ' must not contain symbolic links')
  }
}

function joinPath(root, segment) { return root.endsWith(sep) ? root + segment : root + sep + segment }

function mediaIdFor(kind, taskId, productId, key, path) {
  return 'media_' + createHash('sha256')
    .update(JSON.stringify([kind, taskId, productId || '', key, path]))
    .digest('hex')
    .slice(0, 24)
}

function mediaReference({ kind, taskId, productId, key, path, hash, width, height }) {
  if (typeof path !== 'string' || !path) return null
  const mime = MIME_BY_EXTENSION.get(extname(path).toLowerCase())
  if (!mime) fail(422, 'UNSUPPORTED_MEDIA_TYPE', 'Task media uses an unsupported image format')
  return {
    mediaId: mediaIdFor(kind, taskId, productId, key, path),
    kind,
    productId: productId || null,
    key,
    mime,
    width: Number.isInteger(width) ? width : null,
    height: Number.isInteger(height) ? height : null,
    hash,
    path,
  }
}

function publicMedia(ref) {
  if (!ref) return null
  const { path, ...safe } = ref
  void path
  return safe
}

function publicSourceImage(image, taskId) {
  const ref = mediaReference({ kind: 'source', taskId, key: image.id, path: image.path, hash: image.hash, width: image.width, height: image.height })
  return { id: image.id, width: image.width, height: image.height, hash: image.hash, media: publicMedia(ref) }
}

function publicCandidate(candidate, review, selected, taskId, productId) {
  const sample = review ? mediaReference({ kind: 'direction-sample', taskId, productId, key: review.candidateId, path: review.imagePath, hash: review.imageHash, width: review.width, height: review.height }) : null
  return {
    id: candidate.id,
    directionId: candidate.directionId,
    name: candidate.name,
    status: candidate.status,
    rationale: candidate.rationale,
    palette: Array.isArray(candidate.palette) ? candidate.palette : [],
    typography: candidate.typography,
    composition: candidate.composition,
    lighting: candidate.lighting,
    backgroundGuidance: candidate.backgroundGuidance,
    positiveHint: candidate.positiveHint,
    negativeHint: candidate.negativeHint,
    structureDraft: candidate.structureDraft,
    selected: selected?.candidateId === candidate.id,
    sample: review ? {
      sampleSetId: review.sampleSetId,
      width: review.width,
      height: review.height,
      hash: review.imageHash,
      scores: review.scores,
      issues: Array.isArray(review.issues) ? review.issues : [],
      scorer: review.scorer ? { name: review.scorer.name, version: review.scorer.version } : null,
      media: publicMedia(sample),
    } : null,
  }
}

function publicDeliveryProduct(product) {
  if (!isObject(product)) return null
  const copy = isObject(product.copy) ? product.copy : {}
  const strategy = isObject(copy.strategy) ? copy.strategy : {}
  return {
    productId: product.productId,
    categoryId: product.categoryId,
    categoryProfileVersion: product.categoryProfileVersion,
    directionId: product.directionId,
    imagePlan: Array.isArray(product.imagePlan) ? product.imagePlan.map((image) => ({
      slotId: image.slotId,
      sequence: image.sequence,
      assetSpec: image.assetSpec,
    })) : [],
    copy: {
      strategy: {
        ...strategy,
        titleCandidates: Array.isArray(strategy.titleCandidates) ? strategy.titleCandidates : [],
        sellingPointCandidates: Array.isArray(strategy.sellingPointCandidates) ? strategy.sellingPointCandidates : [],
      },
    },
    specifications: product.specifications,
    skuSourceMap: product.skuSourceMap,
    publishChecklist: product.publishChecklist,
    generatedAssetIds: Array.isArray(product.generatedAssetIds) ? product.generatedAssetIds : [],
  }
}

export function projectTaskDetail(state) {
  if (!isObject(state) || typeof state.taskId !== 'string') fail(422, 'INVALID_TASK_STATE', 'Verified task state is required')
  assertTaskId(state.taskId)
  const taskId = state.taskId
  const groups = Array.isArray(state.groups) ? state.groups : []
  const analyses = Array.isArray(state.productAnalyses) ? state.productAnalyses : []
  const directions = isObject(state.directionCandidates) ? state.directionCandidates : {}
  const reviews = isObject(state.directionReviews) ? state.directionReviews : {}
  const selected = isObject(state.selectedDirections) ? state.selectedDirections : {}
  const evidence = isObject(state.directionSampleEvidence) ? state.directionSampleEvidence : {}
  const products = groups.map((group) => {
    const productId = group.productId
    const analysis = analyses.find((item) => item.productId === productId)
    const decision = selected[productId]
    const candidates = Array.isArray(directions[productId]) ? directions[productId] : []
    const productReviews = Array.isArray(reviews[productId]) ? reviews[productId] : []
    const sampleEvidence = evidence[productId]
    return {
      productId,
      group: {
        id: group.id,
        status: group.status,
        sourceImageIds: Array.isArray(group.sourceImageIds) ? group.sourceImageIds : [],
        primaryImageId: group.primaryImageId,
      },
      analysis: analysis ? {
        observedVisuals: Array.isArray(analysis.observedVisuals) ? analysis.observedVisuals : [],
        uncertainties: Array.isArray(analysis.uncertainties) ? analysis.uncertainties : [],
        forbiddenClaims: Array.isArray(analysis.forbiddenClaims) ? analysis.forbiddenClaims : [],
        skuMetadata: Array.isArray(analysis.skuMetadata) ? analysis.skuMetadata : [],
      } : null,
      directions: candidates.map((candidate) => publicCandidate(candidate, productReviews.find((review) => review.candidateId === candidate.id), decision, taskId, productId)),
      selectedDirection: decision ? {
        status: decision.status,
        candidateId: decision.candidateId,
        selectionMethod: decision.selectionMethod,
        reason: decision.reason,
        totalScore: decision.totalScore,
        scores: decision.scores,
        ranking: Array.isArray(decision.ranking) ? decision.ranking : [],
      } : null,
      sampleEvidence: sampleEvidence ? {
        sampleSetId: sampleEvidence.sampleSetId,
        providerId: sampleEvidence.providerId,
        workflowId: sampleEvidence.workflowId,
        localOnly: sampleEvidence.localOnly,
        cloudCalls: sampleEvidence.cloudCalls,
        createdAt: sampleEvidence.createdAt,
      } : null,
    }
  })
  const assets = (Array.isArray(state.assets) ? state.assets : []).map((asset) => {
    const ref = mediaReference({ kind: 'asset', taskId, productId: asset.productId, key: asset.assetId, path: asset.path, hash: asset.hash, width: asset.width, height: asset.height })
    return {
      assetId: asset.assetId,
      productId: asset.productId,
      role: asset.role,
      width: asset.width,
      height: asset.height,
      hash: asset.hash,
      media: publicMedia(ref),
    }
  })
  const delivery = isObject(state.delivery) ? state.delivery : null
  const manifest = isObject(state.packageManifest) ? state.packageManifest : null
  return {
    task: {
      taskId,
      revision: state.revision,
      phase: state.phase,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      failure: state.failure || null,
    },
    sourceImages: (Array.isArray(state.sourceImages) ? state.sourceImages : []).map((image) => publicSourceImage(image, taskId)),
    products,
    assets,
    delivery: delivery ? {
      contractVersion: delivery.contractVersion,
      createdAt: delivery.createdAt,
      products: (Array.isArray(delivery.products) ? delivery.products : []).map(publicDeliveryProduct).filter(Boolean),
    } : null,
    review: isObject(state.review) ? {
      status: state.review.status,
      assetIds: Array.isArray(state.review.assetIds) ? state.review.assetIds : [],
      reason: state.review.reason,
    } : null,
    package: manifest ? {
      available: typeof state.packagePath === 'string' && state.packagePath.length > 0,
      hash: manifest.packageHash,
      createdAt: manifest.createdAt,
      reviewStatus: manifest.reviewStatus,
      productIds: Array.isArray(manifest.productIds) ? manifest.productIds : [],
      assetCount: Array.isArray(manifest.assets) ? manifest.assets.length : 0,
    } : { available: false },
  }
}

export function collectTaskMediaReferences(state) {
  const detail = projectTaskDetail(state)
  const taskId = state.taskId
  const refs = []
  for (const image of state.sourceImages || []) {
    const ref = mediaReference({ kind: 'source', taskId, key: image.id, path: image.path, hash: image.hash, width: image.width, height: image.height })
    if (ref) refs.push(ref)
  }
  for (const [productId, reviews] of Object.entries(state.directionReviews || {})) {
    for (const review of Array.isArray(reviews) ? reviews : []) {
      const ref = mediaReference({ kind: 'direction-sample', taskId, productId, key: review.candidateId, path: review.imagePath, hash: review.imageHash, width: review.width, height: review.height })
      if (ref) refs.push(ref)
    }
  }
  for (const asset of Array.isArray(state.assets) ? state.assets : []) {
    const ref = mediaReference({ kind: 'asset', taskId, productId: asset.productId, key: asset.assetId, path: asset.path, hash: asset.hash, width: asset.width, height: asset.height })
    if (ref) refs.push(ref)
  }
  void detail
  return refs
}

function detectMime(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return null
}

async function trustedRoots(allowedRoots) {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) fail(503, 'MEDIA_ROOTS_UNCONFIGURED', 'No trusted task media roots are configured')
  const roots = []
  for (const candidate of allowedRoots) {
    if (typeof candidate !== 'string' || !isAbsolute(candidate)) fail(500, 'INVALID_MEDIA_ROOT', 'Trusted task media roots must be absolute paths')
    try { await assertRealDirectoryChain(candidate, 'Trusted task media root') } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    let info
    try { info = await lstat(candidate) } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    if (info.isSymbolicLink() || !info.isDirectory()) fail(500, 'INVALID_MEDIA_ROOT', 'Trusted task media roots must be real directories')
    roots.push(await realpath(candidate))
  }
  if (roots.length === 0) fail(503, 'MEDIA_ROOTS_UNCONFIGURED', 'No trusted task media roots are available')
  return roots
}

export async function readTaskMedia({ state, mediaId, allowedRoots }) {
  if (!isObject(state) || typeof state.taskId !== 'string') fail(422, 'INVALID_TASK_STATE', 'Verified task state is required')
  assertTaskId(state.taskId)
  if (typeof mediaId !== 'string' || !/^media_[a-f0-9]{24}$/.test(mediaId)) fail(400, 'INVALID_MEDIA_ID', 'Invalid task media ID')
  const refs = collectTaskMediaReferences(state)
  const ref = refs.find((item) => item.mediaId === mediaId)
  if (!ref) fail(404, 'MEDIA_NOT_FOUND', 'Task media was not found in the verified task state')
  if (!isAbsolute(ref.path)) fail(422, 'INVALID_MEDIA_PATH', 'Task media path must be absolute')
  const roots = await trustedRoots(allowedRoots)
  await assertRealDirectoryChain(dirname(ref.path), 'Task media parent')
  let canonicalPath
  try { canonicalPath = await realpath(ref.path) } catch (error) {
    if (error?.code === 'ENOENT') fail(404, 'MEDIA_NOT_FOUND', 'Task media file does not exist')
    throw error
  }
  if (!roots.some((root) => contained(root, canonicalPath))) fail(403, 'MEDIA_PATH_DENIED', 'Task media is outside the trusted roots')
  let before
  try { before = await lstat(ref.path) } catch (error) {
    if (error?.code === 'ENOENT') fail(404, 'MEDIA_NOT_FOUND', 'Task media file does not exist')
    throw error
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink > 1) fail(422, 'UNSAFE_MEDIA_FILE', 'Task media must be a regular non-linked file')
  let handle
  let primaryError
  try {
    handle = await open(canonicalPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    const opened = await handle.stat()
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink > 1) {
      fail(422, 'UNSAFE_MEDIA_FILE', 'Task media changed while it was being opened')
    }
    if (opened.size > MAX_MEDIA_BYTES) fail(413, 'MEDIA_TOO_LARGE', 'Task media exceeds the safe display limit')
    const buffer = await handle.readFile()
    if (buffer.length > MAX_MEDIA_BYTES) fail(413, 'MEDIA_TOO_LARGE', 'Task media exceeds the safe display limit')
    const mime = detectMime(buffer)
    if (!mime || mime !== ref.mime) fail(422, 'INVALID_MEDIA_CONTENT', 'Task media content does not match its verified image type')
    const hash = createHash('sha256').update(buffer).digest('hex')
    if (hash !== ref.hash) fail(422, 'MEDIA_HASH_MISMATCH', 'Task media does not match its verified hash')
    let after
    try { after = await lstat(ref.path) } catch (error) {
      if (error?.code === 'ENOENT') fail(404, 'MEDIA_NOT_FOUND', 'Task media file disappeared while it was being read')
      throw error
    }
    if (after.isSymbolicLink() || !after.isFile() || after.nlink > 1 || after.dev !== opened.dev || after.ino !== opened.ino) {
      fail(422, 'UNSAFE_MEDIA_FILE', 'Task media changed while it was being read')
    }
    return { buffer, mime, mediaId: ref.mediaId, hash: ref.hash, width: ref.width, height: ref.height, cacheControl: 'private, max-age=0, must-revalidate' }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (handle) {
      try { await handle.close() } catch (error) {
        if (!primaryError) throw error
        primaryError.cleanupError = error
      }
    }
  }
}
