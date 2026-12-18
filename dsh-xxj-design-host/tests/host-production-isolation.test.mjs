import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import {
  FileAgentTaskStateAnchor,
  FileAgentTaskStateStore,
  createAgentTaskState,
  defaultUserRequirements,
  getCategoryProfile,
  loadComfyWorkflow,
  sha256,
  stableJson,
  tools as agentTools,
  transitionAgentTask,
} from 'dsh-xxj-design'
import { createAgentHostBackend } from '../host.js'
import { permissiveObjectInfo } from './comfy-object-info-fixture.mjs'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')

function config() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-isolation-'))
  return {
    root,
    value: {
      stateDirectory: join(root, 'state'),
      outputDirectory: join(root, 'output'),
      packageDirectory: join(root, 'packages'),
      storageKey: 'host-isolation-storage-key-with-at-least-32-chars',
      allowedSourceRoots: [join(root, 'fixtures')],
    },
  }
}

test('host production isolates assets per task and preserves completed tasks after a later failure', async () => {
  const { root, value } = config()
  const nativeFetch = globalThis.fetch
  let definitions
  let anchor
  try {
    mkdirSync(value.allowedSourceRoots[0], { recursive: true })
    mkdirSync(value.outputDirectory, { recursive: true })
    const sourcePath = join(value.allowedSourceRoots[0], 'source.png')
    const sourceBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } })
      .composite([{ input: await sharp({ create: { width: 16, height: 20, channels: 3, background: '#202124' } }).png().toBuffer(), left: 8, top: 6 }])
      .removeAlpha().png().toBuffer()
    writeFileSync(sourcePath, sourceBytes)
    const now = '2026-12-03T00:00:00.000Z'
    const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
    const workflow = await loadComfyWorkflow(workflowPath)
    const workflowHash = sha256(stableJson(workflow))
    anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
    const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
    let sequence = 0
    const sampleProvider = {
      id: 'comfyui',
      capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
      healthcheck: async () => ({ ok: true }),
      generate: async (request) => {
        sequence += 1
        mkdirSync(join(value.outputDirectory, 'samples'), { recursive: true })
        const outputPath = join(value.outputDirectory, 'samples', 'raw-sample-' + sequence + '.png')
        const background = sequence % 3 === 1 ? '#d8c3a5' : sequence % 3 === 2 ? '#eeeeee' : '#c7d3cc'
        writeFileSync(outputPath, await sharp({ create: { width: 48, height: 48, channels: 3, background } })
          .composite([{ input: await sharp({ create: { width: 24, height: 28, channels: 3, background: '#202124' } }).png().toBuffer(), left: 12, top: 10 }])
          .removeAlpha().png().toBuffer())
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
      storageKey: value.storageKey,
      anchor,
      provider: sampleProvider,
      workflowPath,
      outputDirectory: join(value.outputDirectory, 'samples'),
      providerOutputRoot: join(value.outputDirectory, 'samples'),
      now: () => now,
    })
    async function prepare(productId, sourceId) {
      const source = { id: sourceId, path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
      const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey: value.storageKey })
      const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-' + sourceId, productId, sourceImageIds: [sourceId], primaryImageId: sourceId, status: 'grouped' }] }, now, { storageKey: value.storageKey })
      const defaults = defaultUserRequirements()
      const authorized = transitionAgentTask(grouped, { type: 'requirements-updated', requirements: { ...defaults, authorization: { ...defaults.authorization, privacyAcknowledged: true } } }, now, { storageKey: value.storageKey })
      const analyzed = transitionAgentTask(authorized, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId, sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:' + sourceId], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey: value.storageKey })
      await store.save(initial)
      await store.save(grouped)
      await store.save(authorized)
      await store.save(analyzed)
      const skuTools = agentTools.createAgentSkuTools({ stateDirectory: value.stateDirectory, storageKey: value.storageKey, anchor, now: () => now })
      const proposed = await skuTools.proposeAgentSkus.execute({ taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId })
      const candidate = proposed.plan.candidates[0]
      const categoryProfile = getCategoryProfile('accessory')
      const confirmed = await skuTools.confirmAgentSkus.execute({
        taskId: analyzed.taskId,
        expectedRevision: proposed.revision,
        productId,
        confirmationRevision: 1,
        decisions: [{
          candidateKey: candidate.candidateKey,
          action: 'confirm',
          sourceImageId: candidate.proposedSourceImageIds[0],
          specs: { color: '黑色', size: '均码' },
          categoryId: categoryProfile.publishSchema.skuClassification.categories[0]?.id,
          attributeValues: { color: '黑色', size: '均码' },
        }],
      })
      const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: confirmed.revision, productId })
      return { taskId: analyzed.taskId, sampled }
    }
    const first = await prepare('product-1', 'source-1')
    const second = await prepare('product-2', 'source-2')
    const third = await prepare('product-3', 'source-3')
    const productionContext = {
      userQuestions: { ask: async () => ({ answers: [] }) },
      attachments: { saveImage: async () => ({ attachmentId: 'production-source' }) },
      llm: {
        resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
        prepareCall: async () => ({
          inputModalities: ['text', 'image'],
          async *stream() {
            yield { type: 'text-delta', text: JSON.stringify({ positivePrompt: '中文自然语言描述柔和光线与稳定构图。', negativePrompt: '不得改变商品外形、比例、颜色、结构、配件和细节，不得添加文字、Logo、水印或额外商品。', sceneBrief: '简洁商品页场景', lightingBrief: '柔和自然光', compositionBrief: '商品主体完整居中', colorBrief: '保持原图颜色', controlHints: [], reasoningSummary: '保持商品真实性' }) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      },
    }
    definitions = createAgentHostBackend(productionContext, { ...value, workflowPath })
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const startedFirst = await byName.get('start_agent_production').execute({ taskId: first.taskId, expectedRevision: first.sampled.revision }, {})
    const startedSecond = await byName.get('start_agent_production').execute({ taskId: second.taskId, expectedRevision: second.sampled.revision }, {})
    const startedThird = await byName.get('start_agent_production').execute({ taskId: third.taskId, expectedRevision: third.sampled.revision }, {})
    const scene = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#b8c4d8' } }).png().toBuffer()
    let promptIndex = 0
    let failThird = false
    globalThis.fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
      if (url.pathname === '/prompt') return Response.json({ prompt_id: 'production-prompt-' + (++promptIndex) })
      if (url.pathname.startsWith('/history/production-prompt-')) return Response.json({ [url.pathname.slice('/history/'.length)]: { status: { status_str: 'success' }, outputs: { '10': { images: [{ filename: 'scene.png', subfolder: '', type: 'output' }] } } } })
      if (url.pathname === '/view') {
        if (failThird) {
          failThird = false
          const current = await store.load(third.taskId)
          await store.save(transitionAgentTask(current, { type: 'failed', code: 'concurrent-change', message: 'state changed during third production' }, now, { storageKey: value.storageKey }))
        }
        return new Response(new Uint8Array(scene), { headers: { 'content-type': 'image/png' } })
      }
      throw new Error('Unexpected route: ' + url.pathname)
    }
    const productionAgent = { sessionId: 'isolation-test', model: { current: async () => ({ provider: 'test', model: 'vision' }) } }
    const completedFirst = await byName.get('complete_agent_production').execute({ taskId: first.taskId, expectedRevision: startedFirst.revision }, { agent: productionAgent })
    const completedSecond = await byName.get('complete_agent_production').execute({ taskId: second.taskId, expectedRevision: startedSecond.revision }, { agent: productionAgent })
    assert.equal(completedFirst.phase, 'review')
    assert.equal(completedSecond.phase, 'review')
    const firstDirectory = join(value.outputDirectory, 'production', first.taskId, 'assets')
    const secondDirectory = join(value.outputDirectory, 'production', second.taskId, 'assets')
    assert.equal(readdirSync(firstDirectory).length, 1)
    assert.equal(readdirSync(secondDirectory).length, 1)
    const firstFile = join(firstDirectory, readdirSync(firstDirectory)[0])
    const secondFile = join(secondDirectory, readdirSync(secondDirectory)[0])
    const firstHash = sha256(readFileSync(firstFile))
    const secondHash = sha256(readFileSync(secondFile))
    assert.notEqual(firstFile, secondFile)
    failThird = true
    await assert.rejects(byName.get('complete_agent_production').execute({ taskId: third.taskId, expectedRevision: startedThird.revision }, { agent: productionAgent }), /changed while production assets were generated/)
    assert.equal(sha256(readFileSync(firstFile)), firstHash, 'later failure must not alter the first task asset')
    assert.equal(sha256(readFileSync(secondFile)), secondHash, 'later failure must not alter the second task asset')
    assert.equal(existsSync(join(value.outputDirectory, 'production', third.taskId, 'assets')), false, 'failed third task must not leave published assets')
  } finally {
    globalThis.fetch = nativeFetch
    definitions?.close()
    anchor?.close()
    rmSync(root, { recursive: true, force: true })
  }
})
