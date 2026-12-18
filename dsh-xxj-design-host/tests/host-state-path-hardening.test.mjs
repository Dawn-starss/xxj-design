import assert from 'node:assert/strict'
import test from 'node:test'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FileAgentTaskStateAnchor,
  FileAgentTaskStateStore,
  buildSalesStrategy,
  createAgentDirectoryCleanupToken,
  createAgentTaskState,
  getCategoryProfile,
  loadComfyWorkflow,
  openEphemeralLearningStore,
  sha256,
  stableJson,
  tools as agentTools,
  transitionAgentTask,
} from 'dsh-xxj-design'
import { assertHostProductionAttempt, createAgentHostBackend } from '../host.js'
import { permissiveObjectInfo } from './comfy-object-info-fixture.mjs'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
const storageKey = 'host-state-path-hardening-storage-key-at-least-32-chars'

function fixtureConfig(root, overrides = {}) {
  return {
    stateDirectory: join(root, 'state'),
    outputDirectory: join(root, 'output'),
    packageDirectory: join(root, 'packages'),
    storageKey,
    ...overrides,
  }
}

function temporaryRoot(label) {
  return mkdtempSync(join(tmpdir(), 'dsh-xxj-host-' + label + '-'))
}

async function confirmSingleSku({ value, anchor, taskId, expectedRevision, productId = 'product-1', now, categoryProfile = getCategoryProfile('accessory'), learningStore }) {
  const skuTools = agentTools.createAgentSkuTools({ stateDirectory: value.stateDirectory, storageKey: value.storageKey, anchor, learningStore, now: () => now })
  const proposed = await skuTools.proposeAgentSkus.execute({ taskId, expectedRevision, productId })
  const decisions = proposed.plan.candidates.map((candidate, index) => index === 0
    ? {
        candidateKey: candidate.candidateKey,
        action: 'confirm',
        sourceImageId: candidate.proposedSourceImageIds[0],
        specs: { color: '黑色', size: '均码' },
        categoryId: categoryProfile.publishSchema.skuClassification.categories[0]?.id,
        attributeValues: { color: '黑色', size: '均码' },
      }
    : { candidateKey: candidate.candidateKey, action: 'reject', reason: 'fixture confirms one source-mapped SKU' })
  return skuTools.confirmAgentSkus.execute({ taskId, expectedRevision: proposed.revision, productId, confirmationRevision: 1, decisions })
}

function makeDirectoryJunction(target, link) {
  symlinkSync(target, link, 'junction')
}

function removeDirectoryLink(link) {
  const info = lstatSync(link)
  if (process.platform === 'win32') rmdirSync(link)
  else unlinkSync(link)
}

async function productPng(width, height, background) {
  const product = await sharp({ create: { width: Math.round(width / 2), height: Math.round(height * 0.58), channels: 3, background: '#202124' } }).png().toBuffer()
  return sharp({ create: { width, height, channels: 3, background } })
    .composite([{ input: product, left: Math.floor(width / 4), top: Math.floor(height * 0.21) }])
    .removeAlpha()
    .png()
    .toBuffer()
}

async function pendingPublicationFixture(root, productionAttempt) {
  const value = fixtureConfig(root)
  const now = '2026-12-05T00:00:00.000Z'
  mkdirSync(value.stateDirectory, { recursive: true })
  const sourcePath = join(root, 'source.png')
  const sourceBytes = await productPng(2, 2, '#ffffff')
  writeFileSync(sourcePath, sourceBytes)
  const source = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 2, height: 2 }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
  const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey, anchor })
  await store.save(initial)
  anchor.close()

  const directory = productionAttempt !== undefined && productionAttempt >= 2
    ? join(value.outputDirectory, 'production', initial.taskId, 'attempts', String(productionAttempt), 'assets')
    : join(value.outputDirectory, 'production', initial.taskId, 'assets')
  mkdirSync(directory, { recursive: true })
  const assetPath = join(directory, 'hero.png')
  const assetBytes = Buffer.from('published production asset')
  writeFileSync(assetPath, assetBytes)
  const cleanupToken = await createAgentDirectoryCleanupToken(directory, realpathSync.native(dirname(directory)), 'Production assets directory')
  const receipt = {
    version: 1,
    taskId: initial.taskId,
    directory,
    ...(productionAttempt !== undefined ? { productionAttempt } : {}),
    assets: [{ assetId: 'asset-1', hash: sha256(assetBytes), path: assetPath }],
    cleanupToken,
  }
  const receiptPath = join(value.stateDirectory, 'pending-publications', initial.taskId + '.json')
  mkdirSync(dirname(receiptPath), { recursive: true })
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n')
  return { value, initial, taskId: initial.taskId, directory, assetPath, cleanupToken, receipt, receiptPath }
}

async function productionFixture(root) {
  const value = {
    ...fixtureConfig(root),
    allowedSourceRoots: [join(root, 'fixtures')],
  }
  const now = '2026-12-05T00:00:00.000Z'
  mkdirSync(value.allowedSourceRoots[0], { recursive: true })
  mkdirSync(value.outputDirectory, { recursive: true })
  const sourcePath = join(value.allowedSourceRoots[0], 'source.png')
  const sourceBytes = await productPng(32, 32, '#ffffff')
  writeFileSync(sourcePath, sourceBytes)
  const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
  const workflow = await loadComfyWorkflow(workflowPath)
  const workflowHash = sha256(stableJson(workflow))
  const anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
  const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey, anchor })
  let sequence = 0
  const sampleProvider = {
    id: 'comfyui',
    capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
    healthcheck: async () => ({ ok: true }),
    generate: async (request) => {
      sequence += 1
      mkdirSync(join(value.outputDirectory, 'samples'), { recursive: true })
      const outputPath = join(value.outputDirectory, 'samples', 'raw-sample-' + sequence + '.png')
      const backgrounds = ['#d8c3a5', '#c7d3cc', '#b8c6d8']
      writeFileSync(outputPath, await productPng(48, 48, backgrounds[(sequence - 1) % backgrounds.length]))
      return {
        assetId: request.assetSpec.id,
        providerId: 'comfyui',
        workflowId: workflow.meta.id,
        seed: request.seed,
        outputPaths: [outputPath],
        editableLayers: [],
        usage: { attempts: 1, successes: 1, cloudCalls: 0 },
        warnings: [],
        provenance: {
          inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))),
          promptVersion: workflow.meta.id,
          createdAt: now,
          executionId: 'sample-' + sequence,
          requestHash: sha256(stableJson(request)),
          workflowHash,
          endpointOrigin: 'http://127.0.0.1:8188',
        },
      }
    },
  }
  const sampleTools = agentTools.createAgentDirectionSampleTools({
    stateDirectory: value.stateDirectory,
    storageKey,
    anchor,
    provider: sampleProvider,
    workflowPath,
    outputDirectory: join(value.outputDirectory, 'samples'),
    providerOutputRoot: join(value.outputDirectory, 'samples'),
    now: () => now,
  })
  const source = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-source-1', productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1', status: 'grouped' }] }, now, { storageKey })
  const analyzed = transitionAgentTask(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey })
  await store.save(initial)
  await store.save(grouped)
  await store.save(analyzed)
  const confirmed = await confirmSingleSku({ value, anchor, taskId: analyzed.taskId, expectedRevision: analyzed.revision, now })
  const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: confirmed.revision, productId: 'product-1' })
  return { value: { ...value, workflowPath }, taskId: analyzed.taskId, sampled, store, anchor }
}

function installProductionFetch(sceneBytes) {
  const nativeFetch = globalThis.fetch
  let promptIndex = 0
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
    if (url.pathname === '/prompt') return Response.json({ prompt_id: 'production-prompt-' + (++promptIndex) })
    if (url.pathname.startsWith('/history/production-prompt-')) return Response.json({ [url.pathname.slice('/history/'.length)]: { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'scene.png', subfolder: '', type: 'output' }] } } } })
    if (url.pathname === '/view') return new Response(new Uint8Array(sceneBytes), { headers: { 'content-type': 'image/png' } })
    throw new Error('Unexpected route: ' + url.pathname)
  }
  return () => { globalThis.fetch = nativeFetch }
}

function errorMessages(error) {
  if (!(error instanceof Error)) return [String(error)]
  const nested = Array.isArray(error.errors) ? error.errors.flatMap(errorMessages) : []
  return [String(error), ...nested]
}

async function triggerPendingPublicationRollback(definitions, taskId, expectedRevision) {
  const tool = definitions.find((definition) => definition.name === 'complete_agent_production')
  assert.ok(tool)
  await assert.rejects(tool.execute({ taskId, expectedRevision }, {}))
}

function mockPendingProductionState(definitions, fixture, overrides = {}) {
  const state = {
    phase: 'production',
    revision: fixture.initial.revision,
    productionAttempt: 1,
    assets: [],
    ...overrides,
  }
  definitions.taskStore.load = async () => state
  definitions.taskStore.withTaskLease = async (_taskId, work) => work(state, async () => {})
  return state
}

test('host creates and reuses a private regular storage-key file on normal paths', () => {
  const root = temporaryRoot('normal-key')
  const previous = process.env.DSH_XXJ_DESIGN_STORAGE_KEY
  let definitions
  try {
    delete process.env.DSH_XXJ_DESIGN_STORAGE_KEY
    const value = fixtureConfig(root)
    delete value.storageKey
    definitions = createAgentHostBackend({}, value)
    const keyPath = join(value.stateDirectory, 'storage-key')
    const first = readFileSync(keyPath, 'utf8').trim()
    const info = lstatSync(keyPath)
    assert.equal(info.isFile(), true)
    assert.equal(info.isSymbolicLink(), false)
    assert.equal(info.nlink, 1)
    assert.match(first, /^[a-f0-9]{64}$/)
    assert.equal(readFileSync(keyPath, 'utf8'), first + '\n')
    definitions.close()
    definitions = createAgentHostBackend({}, value)
    assert.equal(readFileSync(keyPath, 'utf8').trim(), first)
    assert.ok(definitions.taskStore)
  } finally {
    definitions?.close()
    if (previous === undefined) delete process.env.DSH_XXJ_DESIGN_STORAGE_KEY
    else process.env.DSH_XXJ_DESIGN_STORAGE_KEY = previous
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rejects a state directory reached through a junction before creating descendants', () => {
  const root = temporaryRoot('state-junction')
  const outside = join(root, 'outside-state')
  const junction = join(root, 'state-link')
  mkdirSync(outside)
  makeDirectoryJunction(outside, junction)
  try {
    const value = fixtureConfig(root, { stateDirectory: join(junction, 'nested', 'state') })
    assert.throws(() => createAgentHostBackend({}, value), /symbolic link or junction/)
    assert.equal(existsSync(join(outside, 'nested')), false)
  } finally {
    removeDirectoryLink(junction)
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rejects an output directory reached through a junction before creating descendants', () => {
  const root = temporaryRoot('output-junction')
  const outside = join(root, 'outside-output')
  const junction = join(root, 'output-link')
  mkdirSync(outside)
  makeDirectoryJunction(outside, junction)
  try {
    const value = fixtureConfig(root, { outputDirectory: join(junction, 'nested', 'output') })
    assert.throws(() => createAgentHostBackend({}, value), /symbolic link or junction/)
    assert.equal(existsSync(join(outside, 'nested')), false)
  } finally {
    removeDirectoryLink(junction)
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rejects non-directory state and output paths', () => {
  for (const field of ['stateDirectory', 'outputDirectory']) {
    const root = temporaryRoot(field + '-file')
    const path = join(root, field)
    writeFileSync(path, 'not a directory')
    try {
      assert.throws(() => createAgentHostBackend({}, fixtureConfig(root, { [field]: path })), /must be a real directory/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
})

test('host rejects a linked storage-key path without disclosing the target secret', () => {
  const root = temporaryRoot('key-link')
  const outside = join(root, 'outside')
  mkdirSync(outside)
  const outsideKey = join(outside, 'storage-key')
  const secret = 'outside-storage-key-secret-value-at-least-32-chars'
  writeFileSync(outsideKey, secret + '\n')
  const value = fixtureConfig(root)
  delete value.storageKey
  mkdirSync(value.stateDirectory)
  const keyPath = join(value.stateDirectory, 'storage-key')
  let linkKind
  try {
    try {
      symlinkSync(outsideKey, keyPath, 'file')
      linkKind = 'file'
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EPERM')) throw error
      symlinkSync(outside, keyPath, 'junction')
      linkKind = 'directory'
    }
    let message = ''
    try {
      createAgentHostBackend({}, value)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    assert.match(message, /symbolic link or junction|regular file/)
    assert.equal(message.includes(secret), false)
  } finally {
    if (linkKind === 'file') unlinkSync(keyPath)
    else if (linkKind === 'directory') rmdirSync(keyPath)
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rejects a hard-linked storage-key file', () => {
  const root = temporaryRoot('key-hardlink')
  const outside = join(root, 'outside-key')
  const secret = 'hardlinked-storage-key-secret-value-at-least-32-chars'
  writeFileSync(outside, secret + '\n')
  const value = fixtureConfig(root)
  delete value.storageKey
  mkdirSync(value.stateDirectory)
  linkSync(outside, join(value.stateDirectory, 'storage-key'))
  try {
    let message = ''
    try {
      createAgentHostBackend({}, value)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    assert.match(message, /hard-linked/)
    assert.equal(message.includes(secret), false)
    assert.equal(readFileSync(outside, 'utf8'), secret + '\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rejects a directory at the storage-key path', () => {
  const root = temporaryRoot('key-directory')
  const value = fixtureConfig(root)
  delete value.storageKey
  mkdirSync(join(value.stateDirectory, 'storage-key'), { recursive: true })
  try {
    assert.throws(() => createAgentHostBackend({}, value), /must be a regular file/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('GUI taskStore and package tool share the completed learning guard', async () => {
  const root = temporaryRoot('learning-guard')
  const value = fixtureConfig(root)
  const now = '2026-12-05T00:00:00.000Z'
  const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
  const workflow = await loadComfyWorkflow(workflowPath)
  const workflowHash = sha256(stableJson(workflow))
  const learningDatabasePath = join(value.stateDirectory, 'agent-learning.sqlite')
  const learningStore = openEphemeralLearningStore({ databasePath: learningDatabasePath })
  const anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
  const stateStore = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey, anchor })
  let definitions
  try {
    const sourcePath = join(root, 'source.png')
    const sourceBytes = await productPng(32, 32, '#f4f5f6')
    writeFileSync(sourcePath, sourceBytes)
    const source = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
    const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
    const grouped = transitionAgentTask(initial, {
      type: 'products-grouped',
      groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }],
    }, now, { storageKey })
    const analyzed = transitionAgentTask(grouped, {
      type: 'analysis-completed',
      categoryProfile: getCategoryProfile('general/accessory'),
      productAnalyses: [{
        productId: 'product-1',
        sourceImages: [source],
        facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + source.id], requiresUserConfirmation: false }],
        observedVisuals: ['一对发夹'],
        uncertainties: [],
        forbiddenClaims: [],
        skuMetadata: [],
      }],
    }, now, { storageKey })
    await stateStore.save(initial)
    await stateStore.save(grouped)
    await stateStore.save(analyzed)

    const sampleRoot = join(value.outputDirectory, 'samples')
    mkdirSync(sampleRoot, { recursive: true })
    let sequence = 0
    const sampleProvider = {
      id: 'comfyui',
      capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
      healthcheck: async () => ({ ok: true }),
      generate: async (request) => {
        sequence += 1
        const outputPath = join(sampleRoot, 'direction-' + sequence + '.png')
        writeFileSync(outputPath, await productPng(48, 48, sequence % 3 === 0 ? '#ffffff' : sequence % 3 === 1 ? '#f7f7f7' : '#f4f5f7'))
        return {
          assetId: request.assetSpec.id,
          providerId: 'comfyui',
          workflowId: workflow.meta.id,
          seed: request.seed,
          outputPaths: [outputPath],
          editableLayers: [],
          usage: { attempts: 1, successes: 1, cloudCalls: 0 },
          warnings: [],
          provenance: {
            inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))),
            promptVersion: workflow.meta.id,
            createdAt: now,
            executionId: 'host-guard-sample-' + sequence,
            requestHash: sha256(stableJson(request)),
            workflowHash,
            endpointOrigin: 'http://127.0.0.1:8188',
          },
        }
      },
    }
    const sampleTools = agentTools.createAgentDirectionSampleTools({
      stateDirectory: value.stateDirectory,
      storageKey,
      anchor,
      provider: sampleProvider,
      workflowPath,
      outputDirectory: sampleRoot,
      providerOutputRoot: sampleRoot,
      learningStore,
      now: () => now,
    })
    const confirmed = await confirmSingleSku({
      value,
      anchor,
      taskId: analyzed.taskId,
      expectedRevision: analyzed.revision,
      now,
      categoryProfile: getCategoryProfile('general/accessory'),
      learningStore,
    })
    const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: confirmed.revision, productId: 'product-1' })
    const deliveryUserFact = { key: 'product_type', value: '发夹', source: 'user', confidence: 'high', evidenceRefs: ['user:learning-guard'], requiresUserConfirmation: false }
    const selectedTitleCandidateId = buildSalesStrategy({
      ...analyzed.productAnalyses[0],
      facts: [...analyzed.productAnalyses[0].facts, deliveryUserFact],
    }, getCategoryProfile('general/accessory')).titleCandidates[0].id
    const deliveryTool = agentTools.createAgentDeliveryTool({
      stateDirectory: value.stateDirectory,
      storageKey,
      anchor,
      now: () => now,
    })
    const planned = await deliveryTool.execute({
      taskId: analyzed.taskId,
      expectedRevision: sampled.revision,
      platform: { platform: 'taobao' },
      products: [{
        productId: 'product-1',
        selectedTitleCandidateId,
        userFacts: [deliveryUserFact],
        attributeDecisions: [
          { key: 'material', status: 'confirmed', value: '合金' },
          { key: 'color', status: 'confirmed', value: '黑色' },
          { key: 'audience', status: 'confirmed', value: '通用' },
        ],
        logistics: { dispatchTime: '48小时内', dispatchLocation: '杭州', deliveryMethod: '快递', returnService: '七天无理由' },
      }],
    })
    assert.equal(planned.phase, 'direction-selection')
    const productionTools = agentTools.createAgentProductionTools({
      stateDirectory: value.stateDirectory,
      storageKey,
      anchor,
      producer: async (context) => {
        assert.ok(context.delivery)
        mkdirSync(join(root, 'production'), { recursive: true })
        const assets = []
        for (const product of context.delivery.products) {
          for (const spec of product.imagePlan.items) {
            const outputPath = join(root, 'production', context.taskId + '-' + spec.id + '.png')
            const bytes = await productPng(64, 64, '#b8c4d8')
            writeFileSync(outputPath, bytes)
            assets.push({ assetId: spec.id, productId: product.productId, role: spec.role, path: outputPath, hash: sha256(bytes), width: 64, height: 64 })
          }
        }
        return {
          assets,
          execution: {
            mode: 'local',
            primaryProvider: 'comfyui',
            routes: assets.map((asset) => {
              const spec = context.delivery.products.flatMap((product) => product.imagePlan.items)
                .find((item) => item.id === asset.assetId)
              const providerId = spec.processingRoute === 'white-background-composite' ? 'sharp' : 'comfyui'
              return {
                assetId: asset.assetId,
                assetHash: asset.hash,
                providerId,
                attempts: [providerId],
                fallbackUsed: false,
                cloudCalls: 0,
                processingRoute: spec.processingRoute,
                ...(spec.workflowId ? { workflowId: spec.workflowId } : {}),
              }
            }),
          },
        }
      },
      reviewer: async (state) => {
        assert.equal(state.phase, 'review')
        const plannedAssetIds = state.delivery?.products.flatMap((product) => product.imagePlan.items.map((item) => item.id)) ?? []
        assert.equal(state.assets.length, plannedAssetIds.length)
        assert.deepEqual(state.assets.map((asset) => asset.assetId).sort(), [...plannedAssetIds].sort())
        return {
          status: 'passed',
          assetReports: state.assets.map((asset) => ({ assetId: asset.assetId, status: 'passed', issues: [], checkedAt: now, reviewer: 'local-rules' })),
          pageReports: (state.detailPages ?? []).map((page) => ({
            productId: page.productId,
            pageHash: page.outputHash,
            status: 'passed',
            issues: [],
            checkedAt: now,
            reviewer: 'vision-ai',
          })),
          checkedAt: now,
          reviewer: 'local-rules',
        }
      },
      packageDirectory: value.packageDirectory,
      learningStore,
      now: () => now,
    })
    const started = await productionTools.startAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: planned.revision })
    const completed = await productionTools.completeAgentProduction.execute({ taskId: analyzed.taskId, expectedRevision: started.revision })
    const reviewed = await productionTools.reviewAgentAssets.execute({ taskId: analyzed.taskId, expectedRevision: completed.revision })
    const readinessTool = agentTools.createAgentReadinessTool({
      stateDirectory: value.stateDirectory,
      storageKey,
      anchor,
      learningStore,
      now: () => now,
    })
    const readiness = await readinessTool.execute({ taskId: analyzed.taskId, expectedRevision: reviewed.revision })
    assert.equal(readiness.readiness.status, 'publish-ready')
    const packaged = await productionTools.packageAgentAssets.execute({ taskId: analyzed.taskId, expectedRevision: readiness.revision })
    assert.equal(packaged.phase, 'completed')
    const beforeLoss = await stateStore.load(analyzed.taskId)
    assert.equal(beforeLoss.learningReceipt?.status, 'applied')
    assert.equal(learningStore.listAgentLearningEvents(analyzed.taskId).length, 6, 'schema10 SKU confirmation adds its immutable learning event')
    anchor.close()
    learningStore.close()
    for (const suffix of ['', '-wal', '-shm']) rmSync(learningDatabasePath + suffix, { force: true })

    definitions = createAgentHostBackend({}, value)
    const expectedLearningFailure = /Completed agent task is missing an applied learning receipt|learning evidence is missing or not applied/
    await assert.rejects(definitions.taskStore.peek(analyzed.taskId), expectedLearningFailure)
    await assert.rejects(definitions.taskStore.load(analyzed.taskId), expectedLearningFailure)
    const packageTool = definitions.find((definition) => definition.name === 'package_agent_assets')
    assert.ok(packageTool)
    await assert.rejects(packageTool.execute({ taskId: analyzed.taskId, expectedRevision: packaged.revision }, {}), expectedLearningFailure)
  } finally {
    definitions?.close()
    try {
      anchor.close()
    } catch {
      // The anchor may already have been closed before the simulated learning-store loss.
    }
    learningStore.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('publication rollback uses token-bound cleanup on normal paths', async () => {
  const root = temporaryRoot('publication-token-normal')
  const fixture = await pendingPublicationFixture(root)
  let definitions
  try {
    definitions = createAgentHostBackend({}, fixture.value)
    mockPendingProductionState(definitions, fixture)
    await triggerPendingPublicationRollback(definitions, fixture.taskId, fixture.initial.revision)
    assert.equal(existsSync(fixture.assetPath), false)
    assert.equal(existsSync(fixture.receiptPath), false)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('publication rollback refuses cleanup after the task parent chain is replaced', async () => {
  const root = temporaryRoot('publication-parent-replaced')
  const fixture = await pendingPublicationFixture(root)
  const taskParent = dirname(fixture.directory)
  const originalParent = taskParent + '-original'
  const outsideTask = join(root, 'outside-task')
  const outsideSentinel = join(outsideTask, 'assets', 'sentinel.txt')
  let definitions
  let parentReplaced = false
  try {
    definitions = createAgentHostBackend({}, fixture.value)
    mockPendingProductionState(definitions, fixture)
    mkdirSync(dirname(outsideSentinel), { recursive: true })
    writeFileSync(outsideSentinel, 'outside sentinel')
    renameSync(taskParent, originalParent)
    makeDirectoryJunction(outsideTask, taskParent)
    parentReplaced = true
    const tool = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(tool)
    await assert.rejects(
      tool.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /cleanup parent changed|cleanup target changed|symbolic link|junction|assets were preserved/i,
    )
    assert.equal(existsSync(outsideSentinel), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    if (parentReplaced) removeDirectoryLink(taskParent)
    rmSync(root, { recursive: true, force: true })
  }
})

test('publication rollback preserves a replacement assets directory with a different identity', async () => {
  const root = temporaryRoot('publication-target-replaced')
  const fixture = await pendingPublicationFixture(root)
  const originalAssets = fixture.directory + '-original'
  const replacementSentinel = join(fixture.directory, 'replacement.txt')
  let definitions
  try {
    definitions = createAgentHostBackend({}, fixture.value)
    mockPendingProductionState(definitions, fixture)
    renameSync(fixture.directory, originalAssets)
    mkdirSync(fixture.directory, { recursive: true })
    writeFileSync(replacementSentinel, 'replacement sentinel')
    const tool = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(tool)
    await assert.rejects(
      tool.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /changed after its cleanup token was issued|cleanup target changed|assets were preserved/i,
    )
    assert.equal(existsSync(replacementSentinel), true)
    assert.equal(existsSync(join(originalAssets, 'hero.png')), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('publication rollback fails closed for a legacy receipt without a cleanup token', async () => {
  const root = temporaryRoot('publication-token-missing')
  const fixture = await pendingPublicationFixture(root)
  let definitions
  try {
    delete fixture.receipt.cleanupToken
    writeFileSync(fixture.receiptPath, JSON.stringify(fixture.receipt, null, 2) + '\n')
    definitions = createAgentHostBackend({}, fixture.value)
    mockPendingProductionState(definitions, fixture)
    const tool = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(tool)
    await assert.rejects(
      tool.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /cleanup token is unavailable; assets were preserved/,
    )
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('publication rollback preserves a pending receipt when the task completes inside the lease', async () => {
  const root = temporaryRoot('publication-completed')
  const fixture = await pendingPublicationFixture(root)
  let definitions
  let rollbackCalls = 0
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async () => { rollbackCalls += 1 },
    })
    mockPendingProductionState(definitions, fixture)
    const completed = {
      phase: 'completed',
      productionRun: { attempt: 1 },
      assets: [{ assetId: 'asset-1', hash: fixture.receipt.assets[0].hash, path: fixture.assetPath }],
    }
    definitions.taskStore.withTaskLease = async (_taskId, work) => work(completed, async () => {})
    const tool = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(tool)
    await assert.rejects(
      tool.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /rollback state changed; receipt and assets were preserved/,
    )
    assert.equal(rollbackCalls, 0)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('publication rollback preserves assets and receipt when completed ownership changes inside the lease', async () => {
  const root = temporaryRoot('publication-unknown')
  const fixture = await pendingPublicationFixture(root)
  let definitions
  let rollbackCalls = 0
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async () => { rollbackCalls += 1 },
    })
    mockPendingProductionState(definitions, fixture)
    const completedMismatch = {
      phase: 'completed',
      productionRun: { attempt: 1 },
      assets: [{ assetId: 'asset-1', hash: '0'.repeat(64), path: fixture.assetPath }],
    }
    definitions.taskStore.withTaskLease = async (_taskId, work) => work(completedMismatch, async () => {})
    const tool = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(tool)
    await assert.rejects(
      tool.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /rollback state changed; receipt and assets were preserved/,
    )
    assert.equal(rollbackCalls, 0)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('stale publication rollback serializes against a concurrent commit attempt', async () => {
  const root = temporaryRoot('publication-interleaving')
  const fixture = await pendingPublicationFixture(root)
  let definitions
  let concurrentAnchor
  let concurrentStore
  let rollbackCalls = 0
  let rollbackActive = false
  let concurrentEntered = false
  let concurrentEnteredDuringRollback = false
  let concurrentAttempt
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async (directory) => {
        rollbackCalls += 1
        rollbackActive = true
        concurrentAttempt = concurrentStore.withTaskLease(fixture.taskId, async () => {
          concurrentEntered = true
          if (rollbackActive) concurrentEnteredDuringRollback = true
          if (!existsSync(fixture.assetPath)) throw new Error('concurrent commit observed missing published assets')
        }).then(() => ({ ok: true }), (error) => ({ error }))
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(concurrentEntered, false, 'concurrent commit must wait for the rollback lease')
        rmSync(directory, { recursive: true, force: true })
        rollbackActive = false
      },
    })
    definitions.taskStore.load = async () => ({
      phase: 'production',
      revision: fixture.initial.revision,
      productionRun: { attempt: 1 },
      productionAttempt: 1,
    })
    concurrentAnchor = new FileAgentTaskStateAnchor({ directory: fixture.value.stateDirectory })
    concurrentStore = new FileAgentTaskStateStore({ directory: fixture.value.stateDirectory, storageKey, anchor: concurrentAnchor })
    definitions.taskStore.withTaskLease = (taskId, work) => concurrentStore.withTaskLease(taskId, (_state, commit) => work({
      phase: 'production',
      revision: fixture.initial.revision,
      productionAttempt: 1,
      assets: [],
    }, commit))
    await triggerPendingPublicationRollback(definitions, fixture.taskId, fixture.initial.revision)
    const result = await concurrentAttempt
    assert.ok(result.error instanceof Error)
    assert.match(result.error.message, /concurrent commit observed missing published assets/)
    assert.equal(rollbackCalls, 1)
    assert.equal(concurrentEntered, true)
    assert.equal(concurrentEnteredDuringRollback, false)
    assert.equal(existsSync(fixture.assetPath), false)
    assert.equal(existsSync(fixture.receiptPath), false)
  } finally {
    concurrentAnchor?.close()
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('pending publication reads reject a replaced directory before accessing outside receipts', async () => {
  const root = temporaryRoot('pending-read-replaced')
  const fixture = await pendingPublicationFixture(root)
  const pendingDirectory = dirname(fixture.receiptPath)
  const originalDirectory = pendingDirectory + '-original'
  const outsideDirectory = join(root, 'outside-pending-read')
  const outsideReceipt = join(outsideDirectory, fixture.taskId + '.json')
  mkdirSync(outsideDirectory, { recursive: true })
  writeFileSync(outsideReceipt, '{ invalid json that must not be read')
  renameSync(pendingDirectory, originalDirectory)
  makeDirectoryJunction(outsideDirectory, pendingDirectory)
  try {
    assert.throws(
      () => createAgentHostBackend({}, fixture.value),
      (error) => {
        assert.ok(errorMessages(error).some((message) => /Pending publication directory/.test(message)))
        return true
      },
    )
    assert.equal(existsSync(outsideReceipt), true)
    assert.equal(existsSync(join(originalDirectory, fixture.taskId + '.json')), true)
  } finally {
    removeDirectoryLink(pendingDirectory)
    rmSync(root, { recursive: true, force: true })
  }
})

test('pending publication writes reject a replaced directory before creating outside files', async () => {
  const root = temporaryRoot('pending-write-replaced')
  const fixture = await productionFixture(root)
  const pendingDirectory = join(fixture.value.stateDirectory, 'pending-publications')
  const outsideDirectory = join(root, 'outside-pending-write')
  let definitions
  let restoreFetch
  mkdirSync(outsideDirectory, { recursive: true })
  try {
    definitions = createAgentHostBackend({}, fixture.value)
    const start = definitions.find((definition) => definition.name === 'start_agent_production')
    assert.ok(start)
    await start.execute({ taskId: fixture.taskId, expectedRevision: fixture.sampled.revision }, {})
    makeDirectoryJunction(outsideDirectory, pendingDirectory)
    restoreFetch = installProductionFetch(await productPng(64, 64, '#c7d3cc'))
    const complete = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(complete)
    await assert.rejects(
      complete.execute({ taskId: fixture.taskId, expectedRevision: fixture.sampled.revision + 1 }, {}),
      (error) => {
        assert.ok(errorMessages(error).some((message) => /Pending publication directory/.test(message)), errorMessages(error).join(' | '))
        return true
      },
    )
    assert.deepEqual(readdirSync(outsideDirectory), [])
    assert.equal(existsSync(join(fixture.value.outputDirectory, 'production', fixture.taskId, 'assets')), false)
  } finally {
    restoreFetch?.()
    if (existsSync(pendingDirectory) && lstatSync(pendingDirectory).isSymbolicLink()) removeDirectoryLink(pendingDirectory)
    definitions?.close()
    fixture.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('pending publication deletion refuses a replaced directory and preserves outside receipts', async () => {
  const root = temporaryRoot('pending-delete-replaced')
  const fixture = await pendingPublicationFixture(root)
  const pendingDirectory = dirname(fixture.receiptPath)
  const originalDirectory = pendingDirectory + '-original'
  const outsideDirectory = join(root, 'outside-pending-delete')
  const outsideReceipt = join(outsideDirectory, fixture.taskId + '.json')
  let definitions
  try {
    definitions = createAgentHostBackend({}, fixture.value)
    mockPendingProductionState(definitions, fixture)
    mkdirSync(outsideDirectory, { recursive: true })
  writeFileSync(outsideReceipt, JSON.stringify(fixture.receipt, null, 2) + '\n')
  renameSync(pendingDirectory, originalDirectory)
  makeDirectoryJunction(outsideDirectory, pendingDirectory)
    const tool = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(tool)
    await assert.rejects(
      tool.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      (error) => {
        assert.ok(errorMessages(error).some((message) => /Pending publication directory/.test(message)))
        return true
      },
    )
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(outsideReceipt), true)
    assert.equal(existsSync(join(originalDirectory, fixture.taskId + '.json')), true)
  } finally {
    definitions?.close()
    removeDirectoryLink(pendingDirectory)
    rmSync(root, { recursive: true, force: true })
  }
})

test('production refuses a replaced output root before creating staging directories', async () => {
  const root = temporaryRoot('output-root-replaced')
  const fixture = await productionFixture(root)
  const originalOutput = fixture.value.outputDirectory + '-original'
  const outsideOutput = join(root, 'outside-output')
  let definitions
  mkdirSync(outsideOutput, { recursive: true })
  try {
    definitions = createAgentHostBackend({}, fixture.value)
    const start = definitions.find((definition) => definition.name === 'start_agent_production')
    assert.ok(start)
    await start.execute({ taskId: fixture.taskId, expectedRevision: fixture.sampled.revision }, {})
    renameSync(fixture.value.outputDirectory, originalOutput)
    makeDirectoryJunction(outsideOutput, fixture.value.outputDirectory)
    const complete = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(complete)
    await assert.rejects(
      complete.execute({ taskId: fixture.taskId, expectedRevision: fixture.sampled.revision + 1 }, {}),
      (error) => {
        assert.ok(errorMessages(error).some((message) => /output/i.test(message)))
        return true
      },
    )
    assert.deepEqual(readdirSync(outsideOutput), [])
    assert.equal(existsSync(originalOutput), true)
  } finally {
    if (existsSync(fixture.value.outputDirectory) && lstatSync(fixture.value.outputDirectory).isSymbolicLink()) removeDirectoryLink(fixture.value.outputDirectory)
    definitions?.close()
    fixture.anchor.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host requires an explicit production attempt before producer or publication side effects', () => {
  const state = { phase: 'production', productionAttempt: 2, productionRun: { attempt: 2 } }
  for (const productionAttempt of [undefined, null, 0, -1, 1.5, '2']) {
    assert.throws(() => assertHostProductionAttempt({ productionAttempt }, state), /explicit valid attempt number/)
  }
  assert.throws(() => assertHostProductionAttempt({ productionAttempt: 1 }, state), /does not match the persisted agent task state/)
  assert.throws(() => assertHostProductionAttempt({ productionAttempt: 3 }, state), /does not match the persisted agent task state/)
  assert.throws(() => assertHostProductionAttempt({ productionAttempt: 2 }, { ...state, phase: 'review' }), /only be produced during the production phase/)
  assert.equal(assertHostProductionAttempt({ productionAttempt: 2 }, state), 2)
})

test('host accepts an attempt-scoped publication receipt without touching preserved assets', async () => {
  const root = temporaryRoot('publication-attempt-valid')
  const fixture = await pendingPublicationFixture(root, 2)
  let definitions
  try {
    definitions = createAgentHostBackend({}, fixture.value)
    assert.equal(fixture.receipt.productionAttempt, 2)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rejects an attempt receipt that points at the first-attempt directory', async () => {
  const root = temporaryRoot('publication-attempt-old-path')
  const fixture = await pendingPublicationFixture(root, 2)
  const oldDirectory = join(fixture.value.outputDirectory, 'production', fixture.taskId, 'assets')
  fixture.receipt.directory = oldDirectory
  fixture.receipt.assets[0].path = join(oldDirectory, 'hero.png')
  writeFileSync(fixture.receiptPath, JSON.stringify(fixture.receipt, null, 2) + '\n')
  try {
    assert.throws(() => createAgentHostBackend({}, fixture.value), /attempt directory mismatch/)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rejects an attempt receipt whose directory names a different attempt', async () => {
  const root = temporaryRoot('publication-attempt-wrong-number')
  const fixture = await pendingPublicationFixture(root, 2)
  const wrongDirectory = join(fixture.value.outputDirectory, 'production', fixture.taskId, 'attempts', '3', 'assets')
  fixture.receipt.directory = wrongDirectory
  fixture.receipt.assets[0].path = join(wrongDirectory, 'hero.png')
  writeFileSync(fixture.receiptPath, JSON.stringify(fixture.receipt, null, 2) + '\n')
  try {
    assert.throws(() => createAgentHostBackend({}, fixture.value), /unsafe asset directory/)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('host refuses to start or restart production while an attempt publication is pending', async () => {
  const root = temporaryRoot('publication-attempt-start-pending')
  const fixture = await pendingPublicationFixture(root, 2)
  let definitions
  try {
    definitions = createAgentHostBackend({}, fixture.value)
    const start = definitions.find((definition) => definition.name === 'start_agent_production')
    assert.ok(start)
    await assert.rejects(
      start.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /pending production publication must be resolved/,
    )
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host preserves an earlier-attempt receipt when completion observes a newer attempt', async () => {
  const root = temporaryRoot('publication-attempt-newer-state')
  const fixture = await pendingPublicationFixture(root, 2)
  let rollbackCalls = 0
  let definitions
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async () => { rollbackCalls += 1 },
    })
    definitions.taskStore.load = async () => ({ phase: 'production', revision: fixture.initial.revision, productionRun: { attempt: 3 }, productionAttempt: 3 })
    const complete = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(complete)
    await assert.rejects(
      complete.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /different attempt; receipt and assets were preserved/,
    )
    assert.equal(rollbackCalls, 0)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rollback rejects an earlier attempt after the lease observes a newer attempt', async () => {
  const root = temporaryRoot('publication-attempt-rollback-newer')
  const fixture = await pendingPublicationFixture(root, 2)
  let rollbackCalls = 0
  let definitions
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async () => { rollbackCalls += 1 },
    })
    definitions.taskStore.load = async () => ({ phase: 'production', revision: fixture.initial.revision, productionRun: { attempt: 2 }, productionAttempt: 2 })
    definitions.taskStore.withTaskLease = async (_taskId, work) => work({ phase: 'production', revision: fixture.initial.revision, productionRun: { attempt: 3 }, productionAttempt: 3 }, async () => {})
    const complete = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(complete)
    await assert.rejects(
      complete.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /earlier attempt; receipt and assets were preserved/,
    )
    assert.equal(rollbackCalls, 0)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rollback rejects a later attempt observed inside the lease', async () => {
  const root = temporaryRoot('publication-attempt-rollback-later-inside')
  const fixture = await pendingPublicationFixture(root, 3)
  let rollbackCalls = 0
  let definitions
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async () => { rollbackCalls += 1 },
    })
    definitions.taskStore.load = async () => ({ phase: 'production', revision: fixture.initial.revision, productionRun: { attempt: 3 }, productionAttempt: 3 })
    definitions.taskStore.withTaskLease = async (_taskId, work) => work({ phase: 'production', revision: fixture.initial.revision, productionRun: { attempt: 2 }, productionAttempt: 2 }, async () => {})
    const complete = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(complete)
    await assert.rejects(
      complete.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /later attempt; receipt and assets were preserved/,
    )
    assert.equal(rollbackCalls, 0)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host same-attempt rollback removes only the current attempt and preserves older assets', async () => {
  const root = temporaryRoot('publication-attempt-rollback-current')
  const fixture = await pendingPublicationFixture(root, 2)
  const olderDirectory = join(fixture.value.outputDirectory, 'production', fixture.taskId, 'assets')
  const olderAsset = join(olderDirectory, 'older.png')
  mkdirSync(olderDirectory, { recursive: true })
  writeFileSync(olderAsset, 'older-attempt-must-survive')
  let rollbackCalls = 0
  let definitions
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async (directory) => {
        rollbackCalls += 1
        rmSync(directory, { recursive: true, force: true })
      },
    })
    definitions.taskStore.load = async () => ({ phase: 'production', revision: fixture.initial.revision, productionRun: { attempt: 2 }, productionAttempt: 2 })
    definitions.taskStore.withTaskLease = async (_taskId, work) => work({ phase: 'production', revision: fixture.initial.revision, productionAttempt: 2, assets: [] }, async () => {})
    const complete = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(complete)
    await assert.rejects(
      complete.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /Production assets can only be produced during the production phase/,
    )
    assert.equal(rollbackCalls, 1)
    assert.equal(existsSync(fixture.assetPath), false)
    assert.equal(existsSync(fixture.receiptPath), false)
    assert.equal(readFileSync(olderAsset, 'utf8'), 'older-attempt-must-survive')
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rejects stale completion before rolling back a same-attempt publication', async () => {
  const root = temporaryRoot('publication-attempt-stale-revision')
  const fixture = await pendingPublicationFixture(root, 2)
  let rollbackCalls = 0
  let definitions
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async () => { rollbackCalls += 1 },
    })
    definitions.taskStore.load = async () => ({
      phase: 'production',
      revision: fixture.initial.revision + 1,
      productionRun: { attempt: 2 },
      productionAttempt: 2,
    })
    const complete = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(complete)
    await assert.rejects(
      complete.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /Agent task revision conflict/,
    )
    assert.equal(rollbackCalls, 0)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host publishAssets preserves a pending receipt from a different attempt', async () => {
  const root = temporaryRoot('publication-publish-attempt-mismatch')
  const fixture = await pendingPublicationFixture(root, 2)
  let rollbackCalls = 0
  let definitions
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async () => { rollbackCalls += 1 },
    })
    definitions.taskStore.load = async () => ({
      taskId: fixture.taskId,
      phase: 'production',
      revision: fixture.initial.revision,
      productionRun: { attempt: 3 },
      productionAttempt: 3,
    })
    await assert.rejects(
      definitions.publishAssets([], { taskId: fixture.taskId, productionAttempt: 3 }),
      /pending production publication belongs to a different attempt; receipt and assets were preserved/,
    )
    assert.equal(rollbackCalls, 0)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host preserves a same-attempt publication when revision changes inside the rollback lease', async () => {
  const root = temporaryRoot('publication-rollback-revision-race')
  const fixture = await pendingPublicationFixture(root, 2)
  let rollbackCalls = 0
  let definitions
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async () => { rollbackCalls += 1 },
    })
    definitions.taskStore.load = async () => ({
      phase: 'production',
      revision: fixture.initial.revision,
      productionRun: { attempt: 2 },
      productionAttempt: 2,
    })
    definitions.taskStore.withTaskLease = async (_taskId, work) => work({
      phase: 'production',
      revision: fixture.initial.revision + 1,
      productionRun: { attempt: 2 },
      productionAttempt: 2,
    }, async () => {})
    const complete = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(complete)
    await assert.rejects(
      complete.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /rollback state changed; receipt and assets were preserved/,
    )
    assert.equal(rollbackCalls, 0)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host preserves a same-attempt publication when phase changes inside the rollback lease', async () => {
  const root = temporaryRoot('publication-rollback-phase-race')
  const fixture = await pendingPublicationFixture(root, 2)
  let rollbackCalls = 0
  let definitions
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async () => { rollbackCalls += 1 },
    })
    definitions.taskStore.load = async () => ({
      phase: 'production',
      revision: fixture.initial.revision,
      productionRun: { attempt: 2 },
      productionAttempt: 2,
    })
    definitions.taskStore.withTaskLease = async (_taskId, work) => work({
      phase: 'review',
      revision: fixture.initial.revision,
      productionRun: { attempt: 2 },
      productionAttempt: 2,
    }, async () => {})
    const complete = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(complete)
    await assert.rejects(
      complete.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /rollback state changed; receipt and assets were preserved/,
    )
    assert.equal(rollbackCalls, 0)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host preserves a later-attempt receipt when completion observes an earlier attempt', async () => {
  const root = temporaryRoot('publication-attempt-older-state')
  const fixture = await pendingPublicationFixture(root, 3)
  let rollbackCalls = 0
  let definitions
  try {
    definitions = createAgentHostBackend({}, {
      ...fixture.value,
      rollbackPublishedAssets: async () => { rollbackCalls += 1 },
    })
    definitions.taskStore.load = async () => ({
      phase: 'production',
      revision: fixture.initial.revision,
      productionRun: { attempt: 2 },
      productionAttempt: 2,
    })
    const complete = definitions.find((definition) => definition.name === 'complete_agent_production')
    assert.ok(complete)
    await assert.rejects(
      complete.execute({ taskId: fixture.taskId, expectedRevision: fixture.initial.revision }, {}),
      /different attempt; receipt and assets were preserved/,
    )
    assert.equal(rollbackCalls, 0)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rejects a publication receipt with an invalid attempt number', async () => {
  const root = temporaryRoot('publication-attempt-invalid')
  const fixture = await pendingPublicationFixture(root, 2)
  fixture.receipt.productionAttempt = 0
  writeFileSync(fixture.receiptPath, JSON.stringify(fixture.receipt, null, 2) + '\n')
  try {
    assert.throws(() => createAgentHostBackend({}, fixture.value), /invalid production attempt/)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('host rejects an attempt directory when the receipt still names the first attempt', async () => {
  const root = temporaryRoot('publication-attempt-first-mismatch')
  const fixture = await pendingPublicationFixture(root, 2)
  fixture.receipt.productionAttempt = 1
  writeFileSync(fixture.receiptPath, JSON.stringify(fixture.receipt, null, 2) + '\n')
  try {
    assert.throws(() => createAgentHostBackend({}, fixture.value), /unsafe asset directory/)
    assert.equal(existsSync(fixture.assetPath), true)
    assert.equal(existsSync(fixture.receiptPath), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
