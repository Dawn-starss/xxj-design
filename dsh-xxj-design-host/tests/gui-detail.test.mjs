import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
import { createAgentGuiService } from '../gui-service.js'
import { collectTaskMediaReferences, projectTaskDetail, readTaskMedia } from '../gui-detail.js'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'xxj-gui-detail-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const mediaRoot = join(directory, 'media')
  await mkdir(mediaRoot)
  const sourcePath = join(mediaRoot, 'source.png')
  const samplePath = join(mediaRoot, 'sample.png')
  const assetPath = join(mediaRoot, 'asset.png')
  const source = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#FFFFFF' } }).png().toBuffer()
  await writeFile(sourcePath, source)
  await writeFile(samplePath, source)
  await writeFile(assetPath, source)
  const hash = createHash('sha256').update(source).digest('hex')
  const taskId = 'agent_task_' + 'a'.repeat(24)
  const candidateId = 'candidate-1'
  const state = {
    taskId, revision: 4, phase: 'completed', createdAt: '2026-12-03T00:00:00.000Z', updatedAt: '2026-12-03T01:00:00.000Z',
    sourceImages: [{ id: 'source-1', path: sourcePath, hash, width: 8, height: 8 }],
    groups: [{ id: 'group-1', productId: 'product-1', status: 'analyzed', sourceImageIds: ['source-1'], primaryImageId: 'source-1' }],
    productAnalyses: [{ productId: 'product-1', observedVisuals: ['pearl'], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }],
    directionCandidates: { 'product-1': [{ id: candidateId, directionId: 'soft', name: '柔光', status: 'selected', rationale: '清晰', palette: ['#FFFFFF'], typography: { titleSize: 24 }, composition: 'center', lighting: 'soft', backgroundGuidance: 'clean', positiveHint: 'pearl', negativeHint: 'text', structureDraft: {} }] },
    directionReviews: { 'product-1': [{ candidateId, sampleSetId: 'samples-1', imagePath: samplePath, imageHash: hash, width: 8, height: 8, scores: { productFidelity: 90 }, issues: [], scorer: { name: 'local', version: '1' } }] },
    selectedDirections: { 'product-1': { status: 'selected', candidateId, selectionMethod: 'auto', reason: 'best', totalScore: 90, scores: { productFidelity: 90 }, ranking: [] } },
    directionSampleEvidence: { 'product-1': { sampleSetId: 'samples-1', providerId: 'comfyui', workflowId: 'product-fidelity-v1', localOnly: true, cloudCalls: 0, createdAt: '2026-12-03T00:30:00.000Z' } },
    assets: [{ assetId: 'asset-1', productId: 'product-1', role: 'hero', path: assetPath, hash, width: 8, height: 8 }],
    delivery: { contractVersion: 1, createdAt: '2026-12-03T01:00:00.000Z', products: [{ productId: 'product-1', categoryId: 'bracelet', categoryProfileVersion: 1, directionId: 'soft', imagePlan: [], copy: { strategy: { titleCandidates: ['珍珠手链'], sellingPointCandidates: ['温柔'] } }, specifications: [], skuSourceMap: {}, publishChecklist: [], generatedAssetIds: ['asset-1'] }] },
    review: { status: 'passed', assetIds: ['asset-1'], reason: 'ok' },
    packageManifest: { packageHash: hash, createdAt: '2026-12-03T01:00:00.000Z', reviewStatus: 'passed', productIds: ['product-1'], assets: [{ assetId: 'asset-1' }] },
    packagePath: join(directory, 'package.zip'),
  }
  return { directory, mediaRoot, sourcePath, samplePath, assetPath, source, hash, taskId, state }
}

test('GUI detail projection preserves review data and never exposes media paths', async (t) => {
  const { state } = await fixture(t)
  const detail = projectTaskDetail(state)
  assert.equal(detail.products.length, 1)
  assert.equal(detail.products[0].directions[0].sample.scores.productFidelity, 90)
  assert.equal(detail.products[0].selectedDirection.candidateId, 'candidate-1')
  assert.equal(detail.delivery.products[0].copy.strategy.titleCandidates[0], '珍珠手链')
  assert.equal(detail.package.available, true)
  assert.equal(collectTaskMediaReferences(state).length, 3)
  const serialized = JSON.stringify(detail)
  assert.doesNotMatch(serialized, /source\.png|sample\.png|asset\.png|package\.zip|[A-Za-z]:\\/)
})

test('GUI detail service returns verified media and keeps paths out of JSON', async (t) => {
  const { directory, mediaRoot, source, hash, taskId, state } = await fixture(t)
  const service = createAgentGuiService({ settingsPath: join(directory, 'gui.json'), taskReader: { read: async () => state }, mediaAllowedRoots: [mediaRoot] })
  const detail = await service.invoke('tasks.detail', { taskId })
  assert.equal(detail.ok, true)
  assert.doesNotMatch(JSON.stringify(detail), /source\.png|[A-Za-z]:\\/)
  const mediaId = detail.result.sourceImages[0].media.mediaId
  const media = await service.readMedia({ taskId, mediaId })
  assert.equal(media.mime, 'image/png')
  assert.equal(media.hash, hash)
  assert.deepEqual(media.buffer, source)
  assert.equal(media.cacheControl, 'private, max-age=0, must-revalidate')
})

test('GUI media refuses files outside trusted roots and rejects tampered content', async (t) => {
  const { directory, mediaRoot, sourcePath, source, hash, taskId, state } = await fixture(t)
  const refs = collectTaskMediaReferences(state)
  await assert.rejects(() => readTaskMedia({ state, mediaId: refs[0].mediaId, allowedRoots: [join(directory, 'other')] }), (error) => error.code === 'MEDIA_ROOTS_UNCONFIGURED' || error.code === 'MEDIA_PATH_DENIED')
  await writeFile(sourcePath, Buffer.from('not an image'))
  await assert.rejects(() => readTaskMedia({ state, mediaId: refs[0].mediaId, allowedRoots: [mediaRoot] }), (error) => error.code === 'INVALID_MEDIA_CONTENT' || error.code === 'MEDIA_HASH_MISMATCH')
  await writeFile(sourcePath, source)
  assert.equal(createHash('sha256').update(await readFile(sourcePath)).digest('hex'), hash)
})

test('GUI media rejects hard-linked files and invalid identifiers before reading', async (t) => {
  const { directory, mediaRoot, sourcePath, taskId, state } = await fixture(t)
  const linked = join(mediaRoot, 'linked.png')
  await link(sourcePath, linked)
  const linkedState = { ...state, sourceImages: [{ ...state.sourceImages[0], path: linked }] }
  const refs = collectTaskMediaReferences(linkedState)
  await assert.rejects(() => readTaskMedia({ state: linkedState, mediaId: refs[0].mediaId, allowedRoots: [mediaRoot] }), (error) => error.code === 'UNSAFE_MEDIA_FILE')
  const original = collectTaskMediaReferences(state)[0]
  await assert.rejects(() => readTaskMedia({ state, mediaId: '../secret', allowedRoots: [mediaRoot] }), (error) => error.code === 'INVALID_MEDIA_ID')
  await assert.rejects(() => readTaskMedia({ state: { ...state, taskId: '../bad' }, mediaId: original.mediaId, allowedRoots: [mediaRoot] }), (error) => error.code === 'INVALID_TASK_ID')
  assert.equal(original.path.startsWith(mediaRoot), true, 'media reference must remain inside the configured root')
})

test('GUI media rejects symbolic-linked image files when links are available', async (t) => {
  const { mediaRoot, sourcePath, state } = await fixture(t)
  const linked = join(mediaRoot, 'linked.png')
  try { await symlink(sourcePath, linked, 'file') } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') { await symlink(mediaRoot, linked, 'junction') }
    else { throw error }
  }
  const linkedState = { ...state, sourceImages: [{ ...state.sourceImages[0], path: linked }] }
  const refs = collectTaskMediaReferences(linkedState)
  await assert.rejects(() => readTaskMedia({ state: linkedState, mediaId: refs[0].mediaId, allowedRoots: [mediaRoot] }), /symbolic link|regular|UNSAFE_MEDIA_FILE/)
})
