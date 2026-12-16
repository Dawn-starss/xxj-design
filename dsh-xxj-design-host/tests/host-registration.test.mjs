import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FileAgentTaskStateAnchor,
  FileAgentTaskStateStore,
  createAgentTaskState,
  getCategoryProfile,
  loadComfyWorkflow,
  sha256,
  stableJson,
  tools as agentTools,
  transitionAgentTask,
} from 'dsh-xxj-design'
import { createAgentHostTools, opaqueProvider } from '../host.js'
import { apply } from '../index.js'
import { getImageRuntimeDiagnostics } from 'dsh-xxj-design'
import { createSkillContext } from './test-skill-context.mjs'
import { permissiveObjectInfo } from './comfy-object-info-fixture.mjs'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
const hostPackage = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('host bundle exports complete display metadata and runtime files', () => {
  assert.ok(hostPackage.files.includes('product-page-skill.js'))
  assert.ok(hostPackage.files.includes('skills/product-page-designer/SKILL.md'))
  assert.ok(hostPackage.files.includes('skills/product-page-designer/references/current-capabilities.md'))
  assert.equal(hostPackage.exports['./icon'], './icon.svg')
  assert.ok(hostPackage.files.includes('icon.svg'))
  assert.ok(hostPackage.files.includes('docs/DETAIL.md'))
  assert.equal(existsSync(new URL('../icon.svg', import.meta.url)), true)
  assert.equal(existsSync(new URL('../docs/DETAIL.md', import.meta.url)), true)
  for (const language of ['en', 'zh']) {
    const locale = JSON.parse(readFileSync(new URL('../locale/' + language + '.json', import.meta.url), 'utf8'))
    assert.equal(locale.meta.detail, 'docs/DETAIL.md')
    assert.ok(locale.meta.title)
    assert.ok(locale.meta.description)
  }
})

const expectedNames = [
  'intake_agent_images',
  'group_agent_images',
  'delete_agent_task',
  'update_agent_requirements',
  'analyze_agent_products',
  'propose_agent_skus',
  'confirm_agent_skus',
  'sample_agent_directions',
  'plan_agent_delivery',
  'ask_agent_user_once',
  'submit_agent_user_answers',
  'start_agent_production',
  'complete_agent_production',
  'review_agent_assets',
  'evaluate_agent_publish_readiness',
  'package_agent_assets',
]

function assertSchemaTree(node, path = 'schema') {
  assert.equal(typeof node, 'object', path)
  assert.notEqual(node, null, path)
  if ('required' in node) {
    assert.equal(Array.isArray(node.required), true, path + '.required must be an array')
    assert.equal(node.required.every((key) => typeof key === 'string'), true, path + '.required entries must be strings')
    assert.equal(new Set(node.required).size, node.required.length, path + '.required must be unique')
    for (const key of node.required) assert.ok(node.properties?.[key], path + '.required references missing property ' + key)
  }
  for (const [key, value] of Object.entries(node.properties ?? {})) assertSchemaTree(value, path + '.properties.' + key)
  if (node.items) assertSchemaTree(node.items, path + '.items')
  if (node.additionalProperties && typeof node.additionalProperties === 'object') assertSchemaTree(node.additionalProperties, path + '.additionalProperties')
}

function config() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-contract-'))
  return {
    root,
    value: {
      stateDirectory: join(root, 'state'),
      outputDirectory: join(root, 'output'),
      packageDirectory: join(root, 'packages'),
      storageKey: 'host-contract-storage-key-with-at-least-32-chars',
      allowedSourceRoots: [join(root, 'fixtures')],
      productUnderstandingMode: 'dsh-llm',
    },
  }
}

async function confirmSkuCandidates({ stateDirectory, storageKey, anchor, taskId, expectedRevision, productId, categoryProfile, now }) {
  const skuTools = agentTools.createAgentSkuTools({ stateDirectory, storageKey, anchor, now: () => now })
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
  return skuTools.confirmAgentSkus.execute({
    taskId,
    expectedRevision: proposed.revision,
    productId,
    confirmationRevision: 1,
    decisions,
  })
}

test('host exports the persistent anchor and registers sixteen strict tools', () => {
  assert.equal(typeof FileAgentTaskStateAnchor, 'function')
  const { root, value } = config()
  try {
    const definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, value)
    assert.deepEqual(definitions.map((definition) => definition.name), expectedNames)
    for (const definition of definitions) {
      assert.equal(definition.parameters.additionalProperties, false, definition.name)
      assert.equal(definition.output.schema.type, 'object')
      assert.equal(typeof definition.output.render, 'function')
      assert.ok(definition.timeoutMs > 0)
      assert.equal(definition.execute instanceof Function, true)
      assertSchemaTree(definition.parameters, definition.name + '.parameters')
      assertSchemaTree(definition.output.schema, definition.name + '.output.schema')
    }
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    assert.equal(byName.get('sample_agent_directions').timeoutMs, 1_800_000)
    assert.equal(byName.get('ask_agent_user_once').timeoutMs, 1_800_000)
    assert.equal(byName.get('complete_agent_production').timeoutMs, 3_600_000)
    assert.equal(byName.get('plan_agent_delivery').timeoutMs, 600_000)
    assert.match(byName.get('complete_agent_production').description, /mixed/)
    assert.doesNotMatch(byName.get('complete_agent_production').description, /禁云/)
    for (const name of expectedNames.filter((name) => !['sample_agent_directions', 'complete_agent_production', 'ask_agent_user_once', 'plan_agent_delivery', 'analyze_agent_products', 'group_agent_images'].includes(name))) {
      assert.equal(byName.get(name).timeoutMs, 120_000)
    }
    const candidateSchema = byName.get('analyze_agent_products').parameters.properties.candidate
    assert.equal(candidateSchema.type, 'object')
    assert.equal(candidateSchema.additionalProperties, false)
    assert.deepEqual(candidateSchema.required, ['observations', 'facts', 'grouping', 'conflicts', 'questions'])
    assert.deepEqual(candidateSchema.properties.observations.items.required, ['productId', 'productType', 'quantity', 'colors', 'materialClues', 'structuralFeatures', 'accessories', 'packaging', 'skuRelations', 'observations', 'uncertainties'])
    assert.deepEqual(candidateSchema.properties.observations.items.properties.observations.items.required, ['text', 'evidenceRefs'])
    const requiredByTool = {
      intake_agent_images: ['images'],
      group_agent_images: ['taskId', 'expectedRevision'],
      delete_agent_task: ['taskId', 'expectedRevision'],
      analyze_agent_products: ['taskId', 'expectedRevision'],
      update_agent_requirements: ['taskId', 'expectedRevision', 'requirements'],
      propose_agent_skus: ['taskId', 'expectedRevision', 'productId'],
      confirm_agent_skus: ['taskId', 'expectedRevision', 'productId', 'confirmationRevision', 'decisions'],
      sample_agent_directions: ['taskId', 'expectedRevision', 'productId'],
      plan_agent_delivery: ['taskId', 'expectedRevision', 'products'],
      ask_agent_user_once: ['taskId', 'expectedRevision', 'questions'],
      submit_agent_user_answers: ['taskId', 'expectedRevision', 'answers'],
      start_agent_production: ['taskId', 'expectedRevision'],
      complete_agent_production: ['taskId', 'expectedRevision'],
      review_agent_assets: ['taskId', 'expectedRevision'],
      evaluate_agent_publish_readiness: ['taskId', 'expectedRevision'],
      package_agent_assets: ['taskId', 'expectedRevision'],
    }
    for (const [name, required] of Object.entries(requiredByTool)) {
      assert.deepEqual([...byName.get(name).parameters.required].sort(), [...required].sort(), name)
    }
    assert.deepEqual(byName.get('intake_agent_images').parameters.properties.images.items.required, ['id'])
    assert.deepEqual(byName.get('group_agent_images').parameters.properties.groups.items.required, ['productId', 'sourceImageIds', 'primaryImageId'])
    assert.deepEqual(byName.get('ask_agent_user_once').parameters.properties.questions.items.required, ['id', 'code', 'kind', 'question', 'required'])
    const deliveryProduct = byName.get('plan_agent_delivery').parameters.properties.products.items
    assert.equal(deliveryProduct.properties.attributeDecisions.type, 'array')
    assert.equal(deliveryProduct.properties.attributeDecisions.items.type, 'object')
    assert.equal('referenceImages' in deliveryProduct.properties, false)
    for (const name of ['delete_agent_task', 'start_agent_production', 'complete_agent_production', 'review_agent_assets', 'package_agent_assets']) {
      assert.deepEqual(Object.keys(byName.get(name).parameters.properties).sort(), ['expectedRevision', 'taskId'])
    }
    const deleteOutput = byName.get('delete_agent_task').output.schema
    assert.deepEqual([...deleteOutput.required].sort(), ['deletedRevision', 'preserved', 'removed', 'status', 'taskId', 'warnings'])
    assert.equal('phase' in deleteOutput.properties, false)
    assert.equal('nextAction' in deleteOutput.properties, false)
    assert.equal(deleteOutput.type, 'object')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('tool contracts use only DSH-supported schema keywords and declare conservative concurrency', async () => {
  const { root, value } = config()
  let definitions
  try {
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, value)
    const unsupported = new Set(['pattern', 'minimum', 'maximum', 'minItems', 'maxItems', 'minLength', 'maxLength'])
    const walk = (node) => {
      for (const key of Object.keys(node)) assert.equal(unsupported.has(key), false, key + ' is not supported by DSH 0.2.2-rc.5')
      if (typeof node.additionalProperties === 'object') throw new Error('additionalProperties must be boolean')
      for (const child of Object.values(node.properties ?? {})) walk(child)
      if (node.items) walk(node.items)
      for (const branch of node.oneOf ?? []) walk(branch)
    }
    for (const definition of definitions) {
      walk(definition.parameters)
      walk(definition.output.schema)
      assert.equal(definition.isConcurrencySafe({}), false)
    }
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host service exposes stable serializable operations without secrets', async () => {
  const { root, value } = config()
  let definitions
  try {
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, {
      ...value,
      comfyBaseUrl: 'http://user:password@127.0.0.1:8188/?token=secret#fragment',
    })
    assert.equal(definitions.service.listTools().length, 16)
    assert.deepEqual(Object.keys(definitions.service.getConfig()).sort(), [
      'allowedSourceRoots', 'categoryId', 'comfyBaseUrl', 'guiEnabled', 'learningDatabasePath',
      'outputDirectory', 'packageDirectory', 'productUnderstandingMode', 'stateDirectory', 'workflowPath',
    ])
    assert.equal(JSON.stringify(definitions.service.getConfig()).includes(value.storageKey), false)
    assert.equal(JSON.stringify(definitions.service.getConfig()).includes('password'), false)
    assert.equal(JSON.stringify(definitions.service.getConfig()).includes('token=secret'), false)
    assert.equal(definitions.service.getConfig().comfyBaseUrl, 'http://127.0.0.1:8188/')
    assert.equal(definitions.service.getTool('intake_agent_images').name, 'intake_agent_images')
    await assert.rejects(definitions.service.execute('unknown_tool', {}, {}), /Unknown xxj-design tool/)
    await assert.rejects(definitions.service.execute('intake_agent_images', {}, {}))
    for (const definition of definitions) {
      assert.equal(typeof definition.finalizeContent, 'function')
      assert.equal(definition.output.render({}, { value: 'x'.repeat(70_000) })[0].text.includes('"truncated":true'), true)
    }
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('every tool rejects missing required top-level fields before side effects', async () => {
  const { root, value } = config()
  let definitions
  try {
    let asked = 0
    definitions = createAgentHostTools({ userQuestions: { ask: async () => { asked += 1; return { answers: [] } } } }, value)
    for (const definition of definitions) {
      await assert.rejects(definition.execute({}, {}), (error) => {
        if (definition.name === 'plan_agent_delivery') assert.equal(error?.name, 'ZodError', 'delivery tool must reach input validation, not an undefined execute mapping')
        return true
      }, definition.name + ' must reject missing fields')
    }
    assert.equal(asked, 0)
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('cancelled tools stop before side effects', async () => {
  const { root, value } = config()
  const definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, value)
  try {
    for (const definition of definitions) {
      const controller = new AbortController()
      controller.abort()
      await assert.rejects(definition.execute({}, { signal: controller.signal }), { name: 'AbortError' }, definition.name)
    }
    assert.deepEqual(definitions.service.listTools().map((tool) => tool.name), expectedNames)
  } finally {
    definitions.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('failed user questioning leaves the persisted task unchanged', async () => {
  const { root, value } = config()
  let definitions
  let verificationAnchor
  try {
    definitions = createAgentHostTools({ userQuestions: { ask: async () => { throw new Error('user question failed') } } }, value)
    mkdirSync(value.allowedSourceRoots[0], { recursive: true })
    const imagePath = join(value.allowedSourceRoots[0], 'source.png')
    writeFileSync(imagePath, await sharp({ create: { width: 32, height: 32, channels: 3, background: '#c8a97e' } }).png().toBuffer())
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const intake = await byName.get('intake_agent_images').execute({ images: [{ id: 'image-1', path: imagePath }] }, {})
    const grouped = await byName.get('group_agent_images').execute({
      taskId: intake.taskId,
      expectedRevision: intake.revision,
      groups: [{ productId: 'product-1', sourceImageIds: ['image-1'], primaryImageId: 'image-1' }],
    }, {})
    await assert.rejects(byName.get('ask_agent_user_once').execute({
      taskId: grouped.taskId,
      expectedRevision: grouped.revision,
      questions: [{ id: 'question-1', code: 'identity', kind: 'product-identity', question: 'Confirm product?', required: true }],
    }, {}), /user question failed/)
    verificationAnchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
    const store = new FileAgentTaskStateStore({
      directory: value.stateDirectory,
      storageKey: value.storageKey,
      anchor: verificationAnchor,
    })
    const state = await store.load(grouped.taskId)
    assert.equal(state.revision, grouped.revision)
    assert.equal(state.phase, 'analysis')
    assert.deepEqual(state.blockingQuestions, [])
  } finally {
    definitions?.close()
    verificationAnchor?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('successful user questioning commits only after answers arrive and supports submit', async () => {
  const { root, value } = config()
  let definitions
  try {
    let asked = 0
    definitions = createAgentHostTools({ userQuestions: { ask: async () => {
      asked += 1
      return { answers: [{ id: 'question-1', selected: ['confirmed'] }] }
    } } }, value)
    mkdirSync(value.allowedSourceRoots[0], { recursive: true })
    const imagePath = join(value.allowedSourceRoots[0], 'source.png')
    writeFileSync(imagePath, await sharp({ create: { width: 32, height: 32, channels: 3, background: '#c8a97e' } }).png().toBuffer())
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const intake = await byName.get('intake_agent_images').execute({ images: [{ id: 'image-1', path: imagePath }] }, {})
    const grouped = await byName.get('group_agent_images').execute({
      taskId: intake.taskId,
      expectedRevision: intake.revision,
      groups: [{ productId: 'product-1', sourceImageIds: ['image-1'], primaryImageId: 'image-1' }],
    }, {})
    const askedState = await byName.get('ask_agent_user_once').execute({
      taskId: grouped.taskId,
      expectedRevision: grouped.revision,
      questions: [{ id: 'question-1', code: 'identity', kind: 'product-identity', question: 'Confirm product?', required: true, choices: ['confirmed', 'other'] }],
    }, {})
    assert.equal(asked, 1)
    assert.equal(askedState.revision, grouped.revision + 1)
    assert.equal(askedState.phase, 'awaiting-user')
    assert.deepEqual(askedState.userAnswers, [{ id: 'question-1', selected: ['confirmed'] }])
    // Answers the user never gave must not be accepted, even with the right question id.
    await assert.rejects(byName.get('submit_agent_user_answers').execute({
      taskId: askedState.taskId,
      expectedRevision: askedState.revision,
      answers: { 'question-1': '未知，不作材质声明' },
    }, {}), /must be exactly the value the user provided/)
    const submitted = await byName.get('submit_agent_user_answers').execute({
      taskId: askedState.taskId,
      expectedRevision: askedState.revision,
      answers: { 'question-1': 'confirmed' },
    }, {})
    assert.equal(submitted.revision, askedState.revision + 1)
    assert.equal(submitted.phase, 'analysis')
    assert.deepEqual(submitted.answers, { 'question-1': 'confirmed' })
  } finally {
    definitions?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('opaque provider preserves synchronous capabilities and removes alpha pixels', async () => {
  const { root, value } = config()
  try {
    mkdirSync(value.outputDirectory, { recursive: true })
    const outputPath = join(value.outputDirectory, 'alpha.png')
    writeFileSync(outputPath, await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } } }).png().toBuffer())
    const capabilities = { referenceImages: true, imageToImage: true, localOnly: true, maxBatch: 1 }
    let observedHealthContext
    const wrapped = opaqueProvider({
      id: 'comfyui',
      capabilities,
      healthcheck: async (context) => { observedHealthContext = context; return { ok: true } },
      generate: async () => ({ outputPaths: [outputPath] }),
    })
    assert.equal(wrapped instanceof Promise, false)
    assert.equal(wrapped.id, 'comfyui')
    assert.equal(wrapped.capabilities, capabilities)
    const healthController = new AbortController()
    const healthContext = { signal: healthController.signal, workflow: { id: 'health-workflow' } }
    await wrapped.healthcheck(healthContext)
    assert.equal(observedHealthContext, healthContext)
    healthController.abort()
    assert.equal(healthContext.signal.aborted, true)
    await wrapped.generate({}, {})
    const metadata = await sharp(readFileSync(outputPath)).metadata()
    assert.equal(metadata.hasAlpha, false)
    assert.equal(metadata.width, 2)
    assert.equal(metadata.height, 2)
    const { data, info } = await sharp(readFileSync(outputPath)).removeAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.equal(info.channels, 3)
    assert.deepEqual([...data], [10, 20, 30, 10, 20, 30, 10, 20, 30, 10, 20, 30])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host disposal releases the image runtime lease exactly once', async () => {
  const { root, value } = config()
  const before = getImageRuntimeDiagnostics().leases
  const definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, value)
  try {
    assert.equal(getImageRuntimeDiagnostics().leases, before + 1)
  } finally {
    await definitions.close()
  }
  assert.equal(getImageRuntimeDiagnostics().leases, before)
  await definitions.close()
  assert.equal(getImageRuntimeDiagnostics().leases, before)
})

test('Cordis apply publishes one shared host service and disposes it with the plugin', async () => {
  const { root, value } = config()
  const provided = []
  const disposed = []
  const skillContext = createSkillContext()
  const ctx = {
    ...skillContext,
    tools: { register: () => () => disposed.push('tool') },
    get: (name) => name === 'connection' ? { fetch: { register: () => () => {} } } : name === 'credentials' ? {} : undefined,
    provide: (name, service) => {
      provided.push({ name, service })
      return () => disposed.push('service')
    },
  }
  const dispose = await apply(ctx, { ...value, guiEnabled: false })
  assert.equal(provided.length, 1)
  assert.equal(provided[0].name, 'xxjDesign')
  assert.equal(provided[0].service.listTools().length, 16)
  await dispose()
  assert.equal(skillContext.events.includes('provider-disposed'), true)
  assert.equal(skillContext.events.includes('prompt-disposed'), true)
  assert.equal(disposed.includes('service'), true)
  assert.equal(disposed.filter((entry) => entry === 'tool').length, 17)
  await dispose()
  assert.equal(disposed.length, 18)
})

test('Cordis apply registers every host tool and dispose unregisters in reverse order once', async () => {
  const { root, value } = config()
  try {
    let seededAnchor
    let sourceBytes
    try {
      mkdirSync(value.allowedSourceRoots[0], { recursive: true })
      const sourcePath = join(value.allowedSourceRoots[0], 'gui-task-source.png')
      sourceBytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#FFFFFF' } }).png().toBuffer()
      writeFileSync(sourcePath, sourceBytes)
      const state = await createAgentTaskState({ sourceImages: [{ id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 16, height: 16 }], now: '2026-12-03T00:00:00.000Z', storageKey: value.storageKey })
      seededAnchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
      const seededStore = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor: seededAnchor })
      await seededStore.save(state)
      seededAnchor.close()
      seededAnchor = undefined
    } finally { seededAnchor?.close() }
    const registered = []
    const unregistered = []
    const guiRoutes = []
    const peer = { signal: new AbortController().signal }
    const dispose = await apply({
      ...createSkillContext(),
      tools: {
        register: (definition) => {
          registered.push(definition.name)
          return () => unregistered.push(definition.name)
        },
        unregister: (definition) => unregistered.push(definition.name),
      },
      userQuestions: { ask: async () => ({ answers: [] }) },
      get: (name) => name === 'connection' ? { fetch: { register: (route) => { guiRoutes.push(route); return () => { const index = guiRoutes.indexOf(route); if (index >= 0) guiRoutes.splice(index, 1) } } } } : name === 'credentials' ? {} : undefined,
    }, value)
    assert.deepEqual(registered, [...expectedNames, 'load_product_page_designer'])
    assert.equal(typeof dispose, 'function')
    assert.equal(guiRoutes.length, 14)
    assert.ok(guiRoutes.every((route) => route.path.startsWith('/api/__dsh_xxj_design/')))
    assert.ok(guiRoutes.every((route) => !('auth' in route) && !('handler' in route) && !('kind' in route)))
    const apiRoute = guiRoutes.find((route) => route.path === '/api/__dsh_xxj_design/api')
    assert.deepEqual(apiRoute.methods, ['GET', 'POST'])
    assert.equal(apiRoute.requestBody, 'streaming')
    assert.equal(guiRoutes.find((route) => route.path === '/api/__dsh_xxj_design/gui').requestBody, 'buffered')
    assert.ok(guiRoutes.some((route) => route.path === '/api/__dsh_xxj_design/media'))
    const invoke = async (method, path, payload) => {
      const route = guiRoutes.find((item) => item.path === new URL(path, 'http://127.0.0.1:49888').pathname && item.methods.includes(method))
      assert.ok(route, method + ' ' + path)
      const headers = { cookie: 'session=ok' }
      const init = { method, headers }
      if (payload !== undefined) { headers['content-type'] = 'application/json'; init.body = JSON.stringify(payload) }
      const result = await route.fetch(new Request('http://127.0.0.1:49888' + path, init), peer)
      return { status: result.status, headers: Object.fromEntries(result.headers), body: Buffer.from(await result.arrayBuffer()) }
    }
    const response = await invoke('GET', '/api/__dsh_xxj_design/api?method=tasks.list')
    assert.equal(response.status, 200, response.body.toString('utf8'))
    const taskList = JSON.parse(response.body).result
    assert.ok(Array.isArray(taskList.tasks))
    assert.equal(taskList.tasks.length, 1)
    assert.match(taskList.tasks[0].taskId, /^agent_task_[a-f0-9]{24}$/)
    assert.equal(taskList.tasks[0].revision, 0)
    assert.equal(taskList.tasks[0].sourceImageCount, 1)
    assert.equal(taskList.tasks[0].productCount, 0)
    assert.equal(taskList.total, 1)
    assert.equal(taskList.unreadableTotal, 0)
    const taskId = taskList.tasks[0].taskId
    const detailResponse = await invoke('POST', '/api/__dsh_xxj_design/api', { method: 'tasks.detail', input: { taskId } })
    assert.equal(detailResponse.status, 200, detailResponse.body)
    const detail = JSON.parse(detailResponse.body).result
    assert.equal(detail.task.taskId, taskId)
    assert.equal(detail.sourceImages.length, 1)
    assert.equal(detail.sourceImages[0].media.kind, 'source')
    assert.doesNotMatch(detailResponse.body.toString(), /gui-task-source\.png|[A-Za-z]:\\/)
    const mediaId = detail.sourceImages[0].media.mediaId
    const mediaResponse = await invoke('GET', '/api/__dsh_xxj_design/media?taskId=' + encodeURIComponent(taskId) + '&mediaId=' + encodeURIComponent(mediaId))
    assert.equal(mediaResponse.status, 200, String(mediaResponse.body))
    assert.equal(mediaResponse.headers['content-type'], 'image/png')
    assert.equal(mediaResponse.headers['x-content-type-options'], 'nosniff')
    assert.deepEqual(mediaResponse.body, readFileSync(join(value.allowedSourceRoots[0], 'gui-task-source.png')))
    const createResponse = await invoke('POST', '/api/__dsh_xxj_design/api', { method: 'tasks.create', input: { images: [{ id: 'uploaded-1', dataBase64: sourceBytes.toString('base64') }] } })
    assert.equal(createResponse.status, 200, createResponse.body)
    const created = JSON.parse(createResponse.body).result
    assert.equal(created.status, 'created')
    assert.equal(created.task.phase, 'intake')
    assert.equal(created.task.sourceImageCount, 1)
    assert.match(created.task.taskId, /^agent_task_[a-f0-9]{24}$/)
    const listAfterCreate = await invoke('GET', '/api/__dsh_xxj_design/api?method=tasks.list')
    assert.equal(listAfterCreate.status, 200, listAfterCreate.body)
    const listed = JSON.parse(listAfterCreate.body).result
    assert.equal(listed.total, 2)
    assert.equal(listed.tasks.filter((item) => item.taskId === created.task.taskId).length, 1)
    const uploadedDetailResponse = await invoke('POST', '/api/__dsh_xxj_design/api', { method: 'tasks.detail', input: { taskId: created.task.taskId } })
    assert.equal(uploadedDetailResponse.status, 200, uploadedDetailResponse.body)
    const uploadedDetail = JSON.parse(uploadedDetailResponse.body).result
    assert.equal(uploadedDetail.sourceImages[0].width, 16)
    assert.equal(uploadedDetail.sourceImages[0].height, 16)
    assert.doesNotMatch(uploadedDetailResponse.body.toString(), /gui-task-source\.png|[A-Za-z]:\\/)
    const uploadedMediaId = uploadedDetail.sourceImages[0].media.mediaId
    const uploadedMediaResponse = await invoke('GET', '/api/__dsh_xxj_design/media?taskId=' + encodeURIComponent(created.task.taskId) + '&mediaId=' + encodeURIComponent(uploadedMediaId))
    assert.equal(uploadedMediaResponse.status, 200, String(uploadedMediaResponse.body))
    assert.deepEqual(uploadedMediaResponse.body, sourceBytes)
    await dispose()
    await dispose()
    assert.deepEqual(unregistered, [...expectedNames, 'load_product_page_designer'].reverse())
    assert.equal(guiRoutes.length, 0)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('Cordis apply preserves thenable tool registrations and tears them down without self-deadlock', async () => {
  const { root, value } = config()
  const events = []
  const cordisDisposer = (name) => {
    const dispose = () => events.push('dispose:' + name)
    Object.defineProperty(dispose, 'then', { value: async () => { events.push('then:' + name); dispose() } })
    return dispose
  }
  let registered = 0
  let dispose
  try {
    dispose = await apply({
      ...createSkillContext(),
      tools: { register: () => cordisDisposer(String(++registered)) },
      userQuestions: { ask: async () => ({ answers: [] }) },
      get: () => undefined,
    }, { ...value, guiEnabled: false })
    assert.equal(registered, 17)
    assert.deepEqual(events, [])
    await dispose()
    assert.equal(events.filter((event) => event.startsWith('dispose:')).length, 17)
    assert.equal(events.some((event) => event.startsWith('then:')), false)
    await dispose()
    assert.equal(events.filter((event) => event.startsWith('dispose:')).length, 17)
  } finally {
    await dispose?.()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('Cordis apply cleans up returned disposers when a later registration fails', async () => {
  const { root, value } = config()
  try {
    const registered = []
    const disposed = []
    await assert.rejects(() => apply({
      ...createSkillContext(),
      tools: {
        register: (definition) => {
          if (registered.length === 3) throw new Error('register failed')
          registered.push(definition.name)
          return async () => { await Promise.resolve(); disposed.push(definition.name) }
        },
        unregister: () => { throw new Error('unexpected synchronous unregister fallback') },
      },
      userQuestions: { ask: async () => ({ answers: [] }) },
    }, value, { registerProductPageSkill: async () => () => {} }), /register failed/)
    assert.deepEqual(registered, expectedNames.slice(0, 3))
    assert.deepEqual(disposed, [...registered].reverse())
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('Cordis apply registers tools and awaits asynchronous returned disposers on success', async () => {
  const { root, value } = config()
  try {
    const registered = []
    const disposed = []
    const dispose = await apply({
      ...createSkillContext(),
      tools: {
        register: (definition) => {
          registered.push(definition.name)
          return async () => { await Promise.resolve(); disposed.push(definition.name) }
        },
        unregister: () => { throw new Error('unexpected synchronous unregister fallback') },
      },
      userQuestions: { ask: async () => ({ answers: [] }) },
    }, { ...value, guiEnabled: false })
    assert.deepEqual(registered, [...expectedNames, 'load_product_page_designer'])
    await dispose()
    assert.deepEqual(disposed, [...expectedNames, 'load_product_page_designer'].reverse())
    await dispose()
    assert.equal(disposed.length, expectedNames.length + 1)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})


test('guiEnabled=false keeps host direction sampling on the configured local workflow', async () => {
  const { root, value } = config()
  const nativeFetch = globalThis.fetch
  let dispose
  let anchor
  try {
    mkdirSync(value.allowedSourceRoots[0], { recursive: true })
    mkdirSync(value.outputDirectory, { recursive: true })
    const sourcePath = join(value.allowedSourceRoots[0], 'source.png')
    const sourceBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } }).composite([{ input: await sharp({ create: { width: 16, height: 20, channels: 3, background: '#202124' } }).png().toBuffer(), left: 8, top: 6 }]).removeAlpha().png().toBuffer()
    writeFileSync(sourcePath, sourceBytes)
    const source = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
    const now = '2026-12-03T00:00:00.000Z'
    const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey: value.storageKey })
    const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }] }, now, { storageKey: value.storageKey })
    const analyzed = transitionAgentTask(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey: value.storageKey })
    anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
    const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
    await store.save(initial)
    await store.save(grouped)
    await store.save(analyzed)
    const definitions = new Map()
    dispose = await apply({
      ...createSkillContext(),
      tools: { register: (definition) => { definitions.set(definition.name, definition); return () => definitions.delete(definition.name) } },
      userQuestions: { ask: async () => ({ answers: [] }) },
      get: () => undefined,
    }, {
      ...value,
      guiEnabled: false,
      // Pin the fidelity workflow: this test asserts product-fidelity-v1 stays the
      // configured direction-sample workflow and its ComfyUI stub returns fidelity outputs.
      workflowPath: fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url)),
    })
    const outputs = await Promise.all(['#d8c3a5', '#eeeeee', '#c7d3cc'].map(async (background) => sharp({ create: { width: 48, height: 48, channels: 3, background } }).composite([{ input: await sharp({ create: { width: 24, height: 28, channels: 3, background: '#202124' } }).png().toBuffer(), left: 12, top: 10 }]).removeAlpha().png().toBuffer()))
    let viewIndex = 0
    let promptIndex = 0
    globalThis.fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/system_stats') return Response.json({ system: { comfyui_version: 'test' }, devices: [] })
      if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
      if (url.pathname === '/prompt') return Response.json({ prompt_id: 'disabled-prompt-' + (++promptIndex) })
      if (url.pathname.startsWith('/history/disabled-prompt-')) return Response.json({ [url.pathname.slice('/history/'.length)]: { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'sample.png', subfolder: '', type: 'output' }] } } } })
      if (url.pathname === '/view') return new Response(new Uint8Array(outputs[Math.min(viewIndex++, outputs.length - 1)]), { headers: { 'content-type': 'image/png' } })
      throw new Error('Unexpected route: ' + url.pathname)
    }
    const confirmed = await confirmSkuCandidates({
      stateDirectory: value.stateDirectory,
      storageKey: value.storageKey,
      anchor,
      taskId: analyzed.taskId,
      expectedRevision: analyzed.revision,
      productId: 'product-1',
      categoryProfile: getCategoryProfile('accessory'),
      now,
    })
    const sampled = await definitions.get('sample_agent_directions').execute({ taskId: analyzed.taskId, expectedRevision: confirmed.revision, productId: 'product-1' }, {})
    assert.equal(sampled.revision > analyzed.revision, true)
    assert.equal((await store.load(analyzed.taskId)).directionSampleEvidence['product-1'].workflowId, 'product-fidelity-v1')
  } finally {
    globalThis.fetch = nativeFetch
    if (dispose) await dispose()
    anchor?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host direction sampling awaits the GUI workflow resolver before local generation', async () => {
  const { root, value } = config()
  const nativeFetch = globalThis.fetch
  let definitions
  let anchor
  try {
    mkdirSync(value.allowedSourceRoots[0], { recursive: true })
    mkdirSync(value.outputDirectory, { recursive: true })
    const sourcePath = join(value.allowedSourceRoots[0], 'source.png')
    const sourceBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } }).composite([{ input: await sharp({ create: { width: 16, height: 20, channels: 3, background: '#202124' } }).png().toBuffer(), left: 8, top: 6 }]).removeAlpha().png().toBuffer()
    writeFileSync(sourcePath, sourceBytes)
    const source = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
    const now = '2026-12-03T00:00:00.000Z'
    const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey: value.storageKey })
    const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }] }, now, { storageKey: value.storageKey })
    const analyzed = transitionAgentTask(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey: value.storageKey })
    anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
    const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
    await store.save(initial)
    await store.save(grouped)
    await store.save(analyzed)

    const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
    const workflow = await loadComfyWorkflow(workflowPath)
    const resolverCalls = []
    const guiService = { getExecutionSettings: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
      resolverCalls.push(workflowPath)
      return { workflowPath, workflow, comfyBaseUrl: 'http://127.0.0.1:8188' }
    } }
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, {
      ...value,
      workflowPath: join(root, 'must-not-be-used.json'),
      getGuiService: () => guiService,
    })
    const backgrounds = ['#d8c3a5', '#eeeeee', '#c7d3cc']
    const outputs = await Promise.all(backgrounds.map(async (background) => sharp({ create: { width: 48, height: 48, channels: 3, background } }).composite([{ input: await sharp({ create: { width: 24, height: 28, channels: 3, background: '#202124' } }).png().toBuffer(), left: 12, top: 10 }]).removeAlpha().png().toBuffer()))
    let viewIndex = 0
    let promptIndex = 0
    globalThis.fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/system_stats') return Response.json({ system: { comfyui_version: 'test' }, devices: [] })
      if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
      if (url.pathname === '/prompt') return Response.json({ prompt_id: 'sample-prompt-' + (++promptIndex) })
      if (url.pathname.startsWith('/history/sample-prompt-')) return Response.json({ [url.pathname.slice('/history/'.length)]: { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'sample.png', subfolder: '', type: 'output' }] } } } })
      if (url.pathname === '/view') return new Response(new Uint8Array(outputs[Math.min(viewIndex++, outputs.length - 1)]), { headers: { 'content-type': 'image/png' } })
      throw new Error('Unexpected route: ' + url.pathname)
    }
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const confirmed = await confirmSkuCandidates({
      stateDirectory: value.stateDirectory,
      storageKey: value.storageKey,
      anchor,
      taskId: analyzed.taskId,
      expectedRevision: analyzed.revision,
      productId: 'product-1',
      categoryProfile: getCategoryProfile('accessory'),
      now,
    })
    const sampled = await byName.get('sample_agent_directions').execute({ taskId: analyzed.taskId, expectedRevision: confirmed.revision, productId: 'product-1' }, {})
    assert.equal(sampled.revision > analyzed.revision, true)
    assert.equal(resolverCalls.length, 1, 'workflow resolver must be awaited once and shared by evidence and every local generation')
    assert.equal(resolverCalls.every((path) => path === workflowPath), true)
    const state = await store.load(analyzed.taskId)
    assert.equal(state.phase, 'direction-selection')
    assert.equal(state.directionSampleEvidence['product-1'].workflowId, 'product-fidelity-v1')
    assert.equal(state.directionSampleEvidence['product-1'].localOnly, true)
    assert.equal(state.directionSampleEvidence['product-1'].cloudCalls, 0)
  } finally {
    globalThis.fetch = nativeFetch
    definitions?.close()
    anchor?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host production discards staging when CAS fails after real provider generation', async () => {
  const { root, value } = config()
  const nativeFetch = globalThis.fetch
  let definitions
  let anchor
  try {
    mkdirSync(value.allowedSourceRoots[0], { recursive: true })
    mkdirSync(value.outputDirectory, { recursive: true })
    const sourcePath = join(value.allowedSourceRoots[0], 'source.png')
    const sourceBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } }).composite([{ input: await sharp({ create: { width: 16, height: 20, channels: 3, background: '#202124' } }).png().toBuffer(), left: 8, top: 6 }]).removeAlpha().png().toBuffer()
    writeFileSync(sourcePath, sourceBytes)
    const source = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
    const now = '2026-12-03T00:00:00.000Z'
    const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey: value.storageKey })
    const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }] }, now, { storageKey: value.storageKey })
    const analyzed = transitionAgentTask(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey: value.storageKey })
    anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
    const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
    await store.save(initial)
    await store.save(grouped)
    await store.save(analyzed)
    const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
    const workflow = await loadComfyWorkflow(workflowPath)
    const workflowHash = sha256(stableJson(workflow))
    let sequence = 0
    const sampleProvider = {
      id: 'comfyui',
      capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
      healthcheck: async () => ({ ok: true }),
      generate: async (request) => {
        sequence += 1
        mkdirSync(join(value.outputDirectory, 'samples'), { recursive: true })
        const outputPath = join(value.outputDirectory, 'samples', 'raw-sample-' + sequence + '.png')
        const background = sequence === 1 ? '#d8c3a5' : sequence === 2 ? '#eeeeee' : '#c7d3cc'
        writeFileSync(outputPath, await sharp({ create: { width: 48, height: 48, channels: 3, background } }).composite([{ input: await sharp({ create: { width: 24, height: 28, channels: 3, background: '#202124' } }).png().toBuffer(), left: 12, top: 10 }]).removeAlpha().png().toBuffer())
        return {
          assetId: request.assetSpec.id, providerId: 'comfyui', workflowId: workflow.meta.id, seed: request.seed,
          outputPaths: [outputPath], editableLayers: [], usage: { attempts: 1, successes: 1, cloudCalls: 0 }, warnings: [],
          provenance: { inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))), promptVersion: workflow.meta.id, createdAt: now, executionId: 'sample-' + sequence, requestHash: sha256(stableJson(request)), workflowHash, endpointOrigin: 'http://127.0.0.1:8188' },
        }
      },
    }
    const sampleTools = agentTools.createAgentDirectionSampleTools({ stateDirectory: value.stateDirectory, storageKey: value.storageKey, anchor, provider: sampleProvider, workflowPath, outputDirectory: join(value.outputDirectory, 'samples'), providerOutputRoot: join(value.outputDirectory, 'samples'), now: () => now })
    const confirmed = await confirmSkuCandidates({
      stateDirectory: value.stateDirectory,
      storageKey: value.storageKey,
      anchor,
      taskId: analyzed.taskId,
      expectedRevision: analyzed.revision,
      productId: 'product-1',
      categoryProfile: getCategoryProfile('accessory'),
      now,
    })
    const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: confirmed.revision, productId: 'product-1' })
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, { ...value, workflowPath })
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const started = await byName.get('start_agent_production').execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision }, {})
    const scene = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#b8c4d8' } }).png().toBuffer()
    let changed = false
    globalThis.fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
      if (url.pathname === '/prompt') return Response.json({ prompt_id: 'production-prompt' })
      if (url.pathname === '/history/production-prompt') return Response.json({ 'production-prompt': { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'scene.png', subfolder: '', type: 'output' }] } } } })
      if (url.pathname === '/view') {
        if (!changed) {
          changed = true
          const current = await store.load(analyzed.taskId)
          await store.save(transitionAgentTask(current, { type: 'failed', code: 'concurrent-change', message: 'state changed during host production' }, now, { storageKey: value.storageKey }))
        }
        return new Response(new Uint8Array(scene), { headers: { 'content-type': 'image/png' } })
      }
      throw new Error('Unexpected route: ' + url.pathname)
    }
    await assert.rejects(byName.get('complete_agent_production').execute({ taskId: analyzed.taskId, expectedRevision: started.revision }, {}), /changed while production assets were generated/)
    assert.equal(changed, true)
    assert.deepEqual(readdirSync(value.outputDirectory), ['samples'], 'host CAS failure must keep direction evidence but remove production staging and published assets')
    const stagingOwnershipDirectory = join(value.stateDirectory, 'production-staging-ownership')
    assert.equal(existsSync(stagingOwnershipDirectory) ? readdirSync(stagingOwnershipDirectory).length : 0, 0, 'CAS cleanup removes its durable staging ownership receipt')
    assert.equal((await store.load(analyzed.taskId)).phase, 'failed')
  } finally {
    globalThis.fetch = nativeFetch
    definitions?.close()
    anchor?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host production removes an empty staging directory when cleanup-token creation fails', async () => {
  const { root, value } = config()
  const nativeFetch = globalThis.fetch
  let definitions
  let anchor
  try {
    mkdirSync(value.allowedSourceRoots[0], { recursive: true })
    mkdirSync(value.outputDirectory, { recursive: true })
    const sourcePath = join(value.allowedSourceRoots[0], 'source.png')
    const sourceBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } }).composite([{ input: await sharp({ create: { width: 16, height: 20, channels: 3, background: '#202124' } }).png().toBuffer(), left: 8, top: 6 }]).removeAlpha().png().toBuffer()
    writeFileSync(sourcePath, sourceBytes)
    const source = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
    const now = '2026-12-03T00:00:00.000Z'
    const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey: value.storageKey })
    const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }] }, now, { storageKey: value.storageKey })
    const analyzed = transitionAgentTask(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey: value.storageKey })
    anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
    const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
    await store.save(initial)
    await store.save(grouped)
    await store.save(analyzed)
    const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
    const workflow = await loadComfyWorkflow(workflowPath)
    const workflowHash = sha256(stableJson(workflow))
    let sequence = 0
    const sampleProvider = {
      id: 'comfyui',
      capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
      healthcheck: async () => ({ ok: true }),
      generate: async (request) => {
        sequence += 1
        mkdirSync(join(value.outputDirectory, 'samples'), { recursive: true })
        const outputPath = join(value.outputDirectory, 'samples', 'raw-sample-' + sequence + '.png')
        const background = sequence === 1 ? '#d8c3a5' : sequence === 2 ? '#eeeeee' : '#c7d3cc'
        writeFileSync(outputPath, await sharp({ create: { width: 48, height: 48, channels: 3, background } }).composite([{ input: await sharp({ create: { width: 24, height: 28, channels: 3, background: '#202124' } }).png().toBuffer(), left: 12, top: 10 }]).removeAlpha().png().toBuffer())
        return {
          assetId: request.assetSpec.id, providerId: 'comfyui', workflowId: workflow.meta.id, seed: request.seed,
          outputPaths: [outputPath], editableLayers: [], usage: { attempts: 1, successes: 1, cloudCalls: 0 }, warnings: [],
          provenance: { inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))), promptVersion: workflow.meta.id, createdAt: now, executionId: 'token-failure-sample-' + sequence, requestHash: sha256(stableJson(request)), workflowHash, endpointOrigin: 'http://127.0.0.1:8188' },
        }
      },
    }
    const sampleTools = agentTools.createAgentDirectionSampleTools({ stateDirectory: value.stateDirectory, storageKey: value.storageKey, anchor, provider: sampleProvider, workflowPath, outputDirectory: join(value.outputDirectory, 'samples'), providerOutputRoot: join(value.outputDirectory, 'samples'), now: () => now })
    const confirmed = await confirmSkuCandidates({ stateDirectory: value.stateDirectory, storageKey: value.storageKey, anchor, taskId: analyzed.taskId, expectedRevision: analyzed.revision, productId: 'product-1', categoryProfile: getCategoryProfile('accessory'), now })
    const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: confirmed.revision, productId: 'product-1' })
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, {
      ...value,
      workflowPath,
      createAgentDirectoryCleanupToken: async () => { throw new Error('injected-token-creation-failure') },
    })
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const started = await byName.get('start_agent_production').execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision }, {})
    await assert.rejects(byName.get('complete_agent_production').execute({ taskId: analyzed.taskId, expectedRevision: started.revision }, {}), /injected-token-creation-failure/)
    assert.deepEqual(readdirSync(value.outputDirectory), ['samples'], 'failed token creation must not leak an empty production staging directory')
  } finally {
    globalThis.fetch = nativeFetch
    definitions?.close()
    anchor?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host production returns a rollback-capable receipt when post-publish staging cleanup fails', async () => {
  const { root, value } = config()
  const nativeFetch = globalThis.fetch
  let definitions
  let anchor
  try {
    mkdirSync(value.allowedSourceRoots[0], { recursive: true })
    mkdirSync(value.outputDirectory, { recursive: true })
    const sourcePath = join(value.allowedSourceRoots[0], 'source.png')
    const sourceBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } }).composite([{ input: await sharp({ create: { width: 16, height: 20, channels: 3, background: '#202124' } }).png().toBuffer(), left: 8, top: 6 }]).removeAlpha().png().toBuffer()
    writeFileSync(sourcePath, sourceBytes)
    const source = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
    const now = '2026-12-03T00:00:00.000Z'
    const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey: value.storageKey })
    const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }] }, now, { storageKey: value.storageKey })
    const analyzed = transitionAgentTask(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey: value.storageKey })
    anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
    const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
    await store.save(initial)
    await store.save(grouped)
    await store.save(analyzed)
    const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
    const workflow = await loadComfyWorkflow(workflowPath)
    const workflowHash = sha256(stableJson(workflow))
    let sequence = 0
    const sampleProvider = {
      id: 'comfyui',
      capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
      healthcheck: async () => ({ ok: true }),
      generate: async (request) => {
        sequence += 1
        mkdirSync(join(value.outputDirectory, 'samples'), { recursive: true })
        const outputPath = join(value.outputDirectory, 'samples', 'raw-sample-' + sequence + '.png')
        const background = sequence === 1 ? '#d8c3a5' : sequence === 2 ? '#eeeeee' : '#c7d3cc'
        writeFileSync(outputPath, await sharp({ create: { width: 48, height: 48, channels: 3, background } }).composite([{ input: await sharp({ create: { width: 24, height: 28, channels: 3, background: '#202124' } }).png().toBuffer(), left: 12, top: 10 }]).removeAlpha().png().toBuffer())
        return {
          assetId: request.assetSpec.id, providerId: 'comfyui', workflowId: workflow.meta.id, seed: request.seed,
          outputPaths: [outputPath], editableLayers: [], usage: { attempts: 1, successes: 1, cloudCalls: 0 }, warnings: [],
          provenance: { inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))), promptVersion: workflow.meta.id, createdAt: now, executionId: 'sample-' + sequence, requestHash: sha256(stableJson(request)), workflowHash, endpointOrigin: 'http://127.0.0.1:8188' },
        }
      },
    }
    const sampleTools = agentTools.createAgentDirectionSampleTools({ stateDirectory: value.stateDirectory, storageKey: value.storageKey, anchor, provider: sampleProvider, workflowPath, outputDirectory: join(value.outputDirectory, 'samples'), providerOutputRoot: join(value.outputDirectory, 'samples'), now: () => now })
    const confirmed = await confirmSkuCandidates({
      stateDirectory: value.stateDirectory,
      storageKey: value.storageKey,
      anchor,
      taskId: analyzed.taskId,
      expectedRevision: analyzed.revision,
      productId: 'product-1',
      categoryProfile: getCategoryProfile('accessory'),
      now,
    })
    const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: confirmed.revision, productId: 'product-1' })
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, {
      ...value,
      workflowPath,
      cleanupPublishedStaging: () => {
        assert.equal(existsSync(join(value.stateDirectory, 'pending-publications', analyzed.taskId + '.json')), true)
        throw new Error('injected-staging-cleanup-failure')
      },
    })
    const byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const started = await byName.get('start_agent_production').execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision }, {})
    const scene = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#b8c4d8' } }).png().toBuffer()
    globalThis.fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
      if (url.pathname === '/prompt') return Response.json({ prompt_id: 'production-prompt' })
      if (url.pathname === '/history/production-prompt') return Response.json({ 'production-prompt': { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'scene.png', subfolder: '', type: 'output' }] } } } })
      if (url.pathname === '/view') return new Response(new Uint8Array(scene), { headers: { 'content-type': 'image/png' } })
      throw new Error('Unexpected route: ' + url.pathname)
    }
    const completed = await byName.get('complete_agent_production').execute({ taskId: analyzed.taskId, expectedRevision: started.revision }, {})
    assert.equal(completed.phase, 'review')
    assert.equal(completed.warnings.length, 1)
    assert.match(completed.warnings[0], /staging cleanup failed/)
    assert.equal(readdirSync(join(value.outputDirectory, 'production', analyzed.taskId, 'assets')).length, 1)
    const stagingOwnershipDirectory = join(value.stateDirectory, 'production-staging-ownership')
    const stagingOwnershipFiles = readdirSync(stagingOwnershipDirectory).filter((name) => name.startsWith(analyzed.taskId + '-') && name.endsWith('.json'))
    assert.equal(stagingOwnershipFiles.length, 1, 'a staging cleanup failure retains its signed ownership receipt')
    const stagingOwnership = JSON.parse(readFileSync(join(stagingOwnershipDirectory, stagingOwnershipFiles[0]), 'utf8'))
    assert.equal(stagingOwnership.payload.taskId, analyzed.taskId)
    assert.equal(stagingOwnership.payload.productionAttempt, 1)
    assert.equal(existsSync(stagingOwnership.payload.directoryToken.path), true)
    assert.equal((await store.load(analyzed.taskId)).phase, 'review')
    assert.equal(existsSync(join(value.stateDirectory, 'pending-publications', analyzed.taskId + '.json')), false)
  } finally {
    globalThis.fetch = nativeFetch
    definitions?.close()
    anchor?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})


test('host production rebuilds a durable rollback receipt after restart and retries before republishing', async () => {
  const { root, value } = config()
  const nativeFetch = globalThis.fetch
  let definitions
  let anchor
  try {
    mkdirSync(value.allowedSourceRoots[0], { recursive: true })
    mkdirSync(value.outputDirectory, { recursive: true })
    const sourcePath = join(value.allowedSourceRoots[0], 'source.png')
    const sourceBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } }).composite([{ input: await sharp({ create: { width: 16, height: 20, channels: 3, background: '#202124' } }).png().toBuffer(), left: 8, top: 6 }]).removeAlpha().png().toBuffer()
    writeFileSync(sourcePath, sourceBytes)
    const source = { id: 'source-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
    const now = '2026-12-03T00:00:00.000Z'
    const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey: value.storageKey })
    const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: [source.id], primaryImageId: source.id, status: 'grouped' }] }, now, { storageKey: value.storageKey })
    const analyzed = transitionAgentTask(grouped, { type: 'analysis-completed', categoryProfile: getCategoryProfile('accessory'), productAnalyses: [{ productId: 'product-1', sourceImages: [source], facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-1'], requiresUserConfirmation: false }], observedVisuals: [], uncertainties: [], forbiddenClaims: [], skuMetadata: [] }] }, now, { storageKey: value.storageKey })
    anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
    const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
    await store.save(initial)
    await store.save(grouped)
    await store.save(analyzed)
    const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))
    const workflow = await loadComfyWorkflow(workflowPath)
    const workflowHash = sha256(stableJson(workflow))
    let sequence = 0
    const sampleProvider = {
      id: 'comfyui',
      capabilities: { referenceImages: true, imageToImage: true, maskInpaint: false, textRendering: false, maxBatch: 1, supportedRatios: ['1:1'], localOnly: true, costPerImage: 0 },
      healthcheck: async () => ({ ok: true }),
      generate: async (request) => {
        sequence += 1
        mkdirSync(join(value.outputDirectory, 'samples'), { recursive: true })
        const outputPath = join(value.outputDirectory, 'samples', 'raw-sample-' + sequence + '.png')
        const background = sequence === 1 ? '#d8c3a5' : sequence === 2 ? '#eeeeee' : '#c7d3cc'
        writeFileSync(outputPath, await sharp({ create: { width: 48, height: 48, channels: 3, background } }).composite([{ input: await sharp({ create: { width: 24, height: 28, channels: 3, background: '#202124' } }).png().toBuffer(), left: 12, top: 10 }]).removeAlpha().png().toBuffer())
        return {
          assetId: request.assetSpec.id, providerId: 'comfyui', workflowId: workflow.meta.id, seed: request.seed,
          outputPaths: [outputPath], editableLayers: [], usage: { attempts: 1, successes: 1, cloudCalls: 0 }, warnings: [],
          provenance: { inputHashes: request.sourceImages.map((path) => sha256(readFileSync(path))), promptVersion: workflow.meta.id, createdAt: now, executionId: 'sample-' + sequence, requestHash: sha256(stableJson(request)), workflowHash, endpointOrigin: 'http://127.0.0.1:8188' },
        }
      },
    }
    const sampleTools = agentTools.createAgentDirectionSampleTools({ stateDirectory: value.stateDirectory, storageKey: value.storageKey, anchor, provider: sampleProvider, workflowPath, outputDirectory: join(value.outputDirectory, 'samples'), providerOutputRoot: join(value.outputDirectory, 'samples'), now: () => now })
    const confirmed = await confirmSkuCandidates({
      stateDirectory: value.stateDirectory,
      storageKey: value.storageKey,
      anchor,
      taskId: analyzed.taskId,
      expectedRevision: analyzed.revision,
      productId: 'product-1',
      categoryProfile: getCategoryProfile('accessory'),
      now,
    })
    const sampled = await sampleTools.sampleAgentDirections.execute({ taskId: analyzed.taskId, expectedRevision: confirmed.revision, productId: 'product-1' })
    let corruptFirstPublication = true
    let rollbackAttempts = 0
    const hostConfig = {
      ...value,
      workflowPath,
      cleanupPublishedStaging: (stagingDirectory) => {
        if (corruptFirstPublication) {
          corruptFirstPublication = false
          const finalAssets = join(value.outputDirectory, 'production', analyzed.taskId, 'assets')
          const first = readdirSync(finalAssets)[0]
          writeFileSync(join(finalAssets, first), 'corrupted-after-publication')
        }
        rmSync(stagingDirectory, { recursive: true, force: true })
      },
      rollbackPublishedAssets: (directory) => {
        rollbackAttempts += 1
        if (rollbackAttempts === 1) throw new Error('injected-rollback-failure')
        rmSync(directory, { recursive: true, force: true })
      },
    }
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, hostConfig)
    let byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const started = await byName.get('start_agent_production').execute({ taskId: analyzed.taskId, expectedRevision: sampled.revision }, {})
    const scene = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#b8c4d8' } }).png().toBuffer()
    globalThis.fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
      if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
      if (url.pathname === '/prompt') return Response.json({ prompt_id: 'production-prompt' })
      if (url.pathname === '/history/production-prompt') return Response.json({ 'production-prompt': { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'scene.png', subfolder: '', type: 'output' }] } } } })
      if (url.pathname === '/view') return new Response(new Uint8Array(scene), { headers: { 'content-type': 'image/png' } })
      throw new Error('Unexpected route: ' + url.pathname)
    }
    await assert.rejects(byName.get('complete_agent_production').execute({ taskId: analyzed.taskId, expectedRevision: started.revision }, {}), (error) => {
      assert.ok(error instanceof AggregateError)
      assert.ok(error.errors.some((cause) => String(cause).includes('injected-rollback-failure')))
      return true
    })
    assert.equal(rollbackAttempts, 1)
    assert.equal(readdirSync(join(value.outputDirectory, 'production', analyzed.taskId, 'assets')).length, 1)
    const receiptPath = join(value.stateDirectory, 'pending-publications', analyzed.taskId + '.json')
    assert.equal(existsSync(receiptPath), true)
    const durableReceipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    assert.equal(durableReceipt.version, 1)
    assert.equal(durableReceipt.taskId, analyzed.taskId)
    assert.equal(durableReceipt.assets.length, 1)
    assert.match(durableReceipt.assets[0].assetId, /^asset_/)
    assert.match(durableReceipt.assets[0].hash, /^[a-f0-9]{64}$/)
    assert.equal(durableReceipt.assets[0].path, join(value.outputDirectory, 'production', analyzed.taskId, 'assets', durableReceipt.assets[0].path.split(/[\\/]/).pop()))
    definitions.close()
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, hostConfig)
    byName = new Map(definitions.map((definition) => [definition.name, definition]))
    const retried = await byName.get('complete_agent_production').execute({ taskId: analyzed.taskId, expectedRevision: started.revision }, {})
    assert.equal(retried.phase, 'review')
    assert.equal(rollbackAttempts, 2)
    assert.equal(readdirSync(join(value.outputDirectory, 'production', analyzed.taskId, 'assets')).length, 1)
    assert.equal(existsSync(receiptPath), false)

    writeFileSync(receiptPath, JSON.stringify(durableReceipt, null, 2) + '\n')
    definitions.close()
    let reconciledRollbackCalls = 0
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, {
      ...hostConfig,
      rollbackPublishedAssets: () => {
        reconciledRollbackCalls += 1
        throw new Error('committed-assets-must-not-be-rolled-back')
      },
    })
    byName = new Map(definitions.map((definition) => [definition.name, definition]))
    await assert.rejects(
      byName.get('complete_agent_production').execute({ taskId: analyzed.taskId, expectedRevision: retried.revision }, {}),
      /Production assets can only be produced during the production phase/,
    )
    assert.equal(reconciledRollbackCalls, 0, 'committed publication reconciliation must not delete valid assets')
    assert.equal(existsSync(receiptPath), true, 'phase-guarded completion must preserve the stale receipt for explicit recovery')
    assert.equal(readdirSync(join(value.outputDirectory, 'production', analyzed.taskId, 'assets')).length, 1)
  } finally {
    globalThis.fetch = nativeFetch
    definitions?.close()
    anchor?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host rejects unsafe persisted publication receipts without deleting foreign paths', () => {
  const { root, value } = config()
  try {
    const taskId = 'agent_task_' + '0'.repeat(24)
    const foreignDirectory = join(root, 'foreign')
    mkdirSync(foreignDirectory, { recursive: true })
    const foreignAsset = join(foreignDirectory, 'keep.txt')
    writeFileSync(foreignAsset, 'must-survive')
    const receiptDirectory = join(value.stateDirectory, 'pending-publications')
    mkdirSync(receiptDirectory, { recursive: true })
    writeFileSync(join(receiptDirectory, taskId + '.json'), JSON.stringify({
      version: 1,
      taskId,
      directory: foreignDirectory,
      assets: [{ assetId: 'asset_foreign', hash: sha256(readFileSync(foreignAsset)), path: foreignAsset }],
    }))
    assert.throws(() => createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, value), /unsafe asset directory/)
    assert.equal(readFileSync(foreignAsset, 'utf8'), 'must-survive')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host refuses uncommitted legacy shared-directory rollback without deleting other task assets', async () => {
  const { root, value } = config()
  let definitions
  const anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
  try {
    const sourceDirectory = value.allowedSourceRoots[0]
    mkdirSync(sourceDirectory, { recursive: true })
    const sourcePath = join(sourceDirectory, 'source.png')
    const sourceBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#c8a97e' } }).png().toBuffer()
    writeFileSync(sourcePath, sourceBytes)
    const source = { id: 'image-1', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }
    const now = '2026-12-04T00:00:00.000Z'
    const state = await createAgentTaskState({ sourceImages: [source], now, storageKey: value.storageKey })
    const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
    await store.save(state)

    const sharedDirectory = join(value.outputDirectory, 'production', 'assets')
    mkdirSync(sharedDirectory, { recursive: true })
    const pendingAsset = join(sharedDirectory, 'pending.png')
    const otherTaskAsset = join(sharedDirectory, 'other-task.png')
    writeFileSync(pendingAsset, 'pending-bytes')
    writeFileSync(otherTaskAsset, 'other-task-must-survive')
    const receiptDirectory = join(value.stateDirectory, 'pending-publications')
    mkdirSync(receiptDirectory, { recursive: true })
    const receiptPath = join(receiptDirectory, state.taskId + '.json')
    writeFileSync(receiptPath, JSON.stringify({
      version: 1,
      taskId: state.taskId,
      directory: sharedDirectory,
      assets: [{ assetId: 'asset_pending', hash: sha256(readFileSync(pendingAsset)), path: pendingAsset }],
    }))

    let rollbackCalls = 0
    definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, {
      ...value,
      rollbackPublishedAssets: (directory) => {
        rollbackCalls += 1
        rmSync(directory, { recursive: true, force: true })
      },
    })
    definitions.taskStore.load = async () => ({
      phase: 'production',
      revision: state.revision,
      productionAttempt: 1,
    })
    definitions.taskStore.withTaskLease = async (_taskId, work) => work({
      phase: 'production',
      revision: state.revision,
      productionAttempt: 1,
      assets: [],
    }, async () => {})
    const complete = definitions.find((definition) => definition.name === 'complete_agent_production')
    await assert.rejects(
      complete.execute({ taskId: state.taskId, expectedRevision: state.revision }, {}),
      /Legacy shared production publication rollback was refused/,
    )
    assert.equal(rollbackCalls, 0)
    assert.equal(readFileSync(pendingAsset, 'utf8'), 'pending-bytes')
    assert.equal(readFileSync(otherTaskAsset, 'utf8'), 'other-task-must-survive')
    assert.equal(existsSync(receiptPath), true)
  } finally {
    definitions?.close()
    anchor.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host disposer retries failed cleanup without repeating successful disposals', async () => {
  const { root, value } = config()
  const events = []
  let failGroupDisposal = true
  const ctx = {
    ...createSkillContext(),
    tools: {
      register: (definition) => async () => {
        if (definition.name === 'group_agent_images' && failGroupDisposal) {
          failGroupDisposal = false
          events.push('failed:' + definition.name)
          throw new Error('injected-dispose-failure')
        }
        events.push('disposed:' + definition.name)
      },
    },
    get: (name) => name === 'connection' ? { fetch: { register: () => () => {} } } : name === 'credentials' ? {} : undefined,
  }
  try {
    const dispose = await apply(ctx, value)
    await assert.rejects(() => dispose(), (error) => error instanceof AggregateError && error.message === 'Agent host disposal failed')
    events.length = 0
    await dispose()
    assert.deepEqual(events, ['disposed:group_agent_images'])
    await dispose()
    assert.deepEqual(events, ['disposed:group_agent_images'])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host apply awaits GUI and tool cleanup when defensive task-store validation fails', async () => {
  const { root, value } = config()
  const events = []
  const toolCleanupError = new Error('injected-tool-cleanup-failure')
  const guiCleanupError = new Error('injected-gui-cleanup-failure')
  const ctx = {
    ...createSkillContext(),
    tools: {
      register: (definition) => () => {
        events.push('tool:' + definition.name)
        if (definition.name === 'group_agent_images') throw toolCleanupError
      },
    },
    get: (name) => name === 'connection' ? { fetch: { register: () => () => {} } } : name === 'credentials' ? {} : undefined,
  }
  try {
    await assert.rejects(
      () => apply(ctx, value, {
        registerAgentGui: async () => ({
          taskStore: {},
          dispose: async () => {
            events.push('gui')
            throw guiCleanupError
          },
        }),
      }),
      (error) => {
        assert.ok(error instanceof AggregateError)
        assert.equal(error.message, 'GUI registration failed and cleanup failed')
        assert.equal(error.errors[0].message, 'GUI task store must be the host task store instance')
        assert.equal(error.errors[1], guiCleanupError)
        assert.equal(error.errors[2].message, 'Agent host tool disposal failed')
        assert.deepEqual(error.errors[2].errors, [toolCleanupError])
        return true
      }
    )
    assert.equal(events.filter((event) => event === 'gui').length, 1)
    assert.equal(events[0], 'gui')
    assert.equal(events.includes('tool:group_agent_images'), true)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host tool loading explicitly migrates legacy schema twelve and thirteen tasks', async () => {
  const { root, value } = config()
  try {
    const definitions = createAgentHostTools({ userQuestions: { ask: async () => ({ answers: [] }) } }, value)
    const taskId = 'agent_task_' + 'a'.repeat(24)
    const migrated = { taskId, revision: 1 }
    const calls = []
    definitions.taskStore.schemaVersion = async (id) => {
      calls.push(['schema', id])
      return 12
    }
    definitions.taskStore.migrateV12Task = async (id) => {
      calls.push(['migrate', id])
      return migrated
    }
    definitions.taskStore.load = async (id) => {
      calls.push(['load', id])
      return migrated
    }
    assert.equal(await definitions.loadTaskForTool(taskId), migrated)
    assert.deepEqual(calls, [['schema', taskId], ['migrate', taskId], ['load', taskId]])

    calls.length = 0
    definitions.taskStore.schemaVersion = async (id) => {
      calls.push(['schema', id])
      return 13
    }
    definitions.taskStore.migrateV12Task = async () => {
      throw new Error('schema thirteen tasks must not use the v12 migration')
    }
    definitions.taskStore.migrateV13Task = async (id) => {
      calls.push(['migrate-v13', id])
      return migrated
    }
    assert.equal(await definitions.loadTaskForTool(taskId), migrated)
    assert.deepEqual(calls, [['schema', taskId], ['migrate-v13', taskId], ['load', taskId]])

    calls.length = 0
    definitions.taskStore.schemaVersion = async (id) => {
      calls.push(['schema', id])
      return 14
    }
    definitions.taskStore.migrateV13Task = async () => {
      throw new Error('current-schema tasks must not be migrated')
    }
    assert.equal(await definitions.loadTaskForTool(taskId), migrated)
    assert.deepEqual(calls, [['schema', taskId], ['load', taskId]])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host dsh-llm wrapper completes local-only understanding without cloud generation authorization', async () => {
  const { root, value } = config()
  let dispose
  try {
    mkdirSync(value.allowedSourceRoots[0], { recursive: true })
    mkdirSync(value.outputDirectory, { recursive: true })
    const sourcePath = join(value.allowedSourceRoots[0], 'local-only-source.png')
    const sourceBytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#ffffff' } }).png().toBuffer()
    writeFileSync(sourcePath, sourceBytes)
    const now = '2026-12-08T00:00:00.000Z'
    const initial = await createAgentTaskState({ sourceImages: [{ id: 'local-source', path: sourcePath, hash: sha256(sourceBytes), width: 16, height: 16 }], now, storageKey: value.storageKey })
    const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-local', productId: 'product-local', sourceImageIds: ['local-source'], primaryImageId: 'local-source', status: 'grouped' }] }, now, { storageKey: value.storageKey })
    const anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
    const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
    await store.save(initial)
    await store.save(grouped)
    anchor.close()
    const requirements = {
      platform: 'taobao', audience: 'buyers', brandTone: 'clear', scenes: ['product page'],
      priceBand: 'mid', intendedUse: 'listing', restrictions: [],
      authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }, assumptions: [],
    }
    const expected = {
      requirements,
      observations: [{ productId: 'product-local', productType: '发夹', quantity: 1, colors: [], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [], observations: [{ text: '商品发夹', evidenceRefs: ['source:local-source'] }], uncertainties: [] }],
      facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:local-source'], requiresUserConfirmation: false }],
      grouping: [{ productId: 'product-local', sourceImageIds: ['local-source'], primaryImageId: 'local-source' }],
      conflicts: [], questions: [], model: 'test/vision', source: 'ai',
      analyzedSourceHashes: { 'local-source': sha256(sourceBytes) }, answersRevision: 0,
    }
    let saved = 0
    let service
    const agent = { sessionId: 'local-only-host-session', model: { current: async () => ({ provider: 'test', model: 'vision' }) } }
    const ctx = {
      ...createSkillContext(),
      agent,
      llm: {
        resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
        prepareCall: async () => ({ async stream() {
          return (async function * () { yield { type: 'text-delta', text: JSON.stringify(expected) }; yield { type: 'finish', reason: { kind: 'stop' } } })()
        } }),
      },
      attachments: { saveImage: async () => { saved += 1; return { attachmentId: 'local-attachment-' + saved } } },
      tools: { register: () => () => {} },
      userQuestions: { ask: async () => ({ answers: [] }) },
      provide: (_name, value) => { service = value; return () => {} },
      get: () => undefined,
    }
    dispose = await apply(ctx, { ...value, productUnderstandingMode: 'dsh-llm', guiEnabled: false })
    const withRequirements = await service.execute('update_agent_requirements', { taskId: initial.taskId, expectedRevision: grouped.revision, requirements }, { agent })
    const analyzed = await service.execute('analyze_agent_products', { taskId: initial.taskId, expectedRevision: withRequirements.revision }, { agent })
    assert.equal(analyzed.phase, 'sku-confirmation')
    assert.equal(analyzed.understanding.source, 'ai')
    assert.equal(analyzed.requirements.authorization.cloudProcessing, false)
    assert.equal(analyzed.requirements.authorization.budgetCny, 0)
    assert.equal(saved, 1)
  } finally {
    await dispose?.()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('host wrapper completes requirements, understanding, questions and explicit reanalysis', async () => {
  const { root, value } = config()
  let dispose
  try {
    mkdirSync(value.allowedSourceRoots[0], { recursive: true })
    mkdirSync(value.outputDirectory, { recursive: true })
    const sourcePath = join(value.allowedSourceRoots[0], 'stage2-source.png')
    const sourceBytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ffffff' } }).composite([{ input: await sharp({ create: { width: 16, height: 20, channels: 3, background: '#202124' } }).png().toBuffer(), left: 8, top: 6 }]).removeAlpha().png().toBuffer()
    writeFileSync(sourcePath, sourceBytes)
    const now = '2026-12-07T00:00:00.000Z'
    const initial = await createAgentTaskState({ sourceImages: [{ id: 'stage2-source', path: sourcePath, hash: sha256(sourceBytes), width: 32, height: 32 }], now, storageKey: value.storageKey })
    const grouped = transitionAgentTask(initial, { type: 'products-grouped', groups: [{ id: 'group-stage2', productId: 'product-stage2', sourceImageIds: ['stage2-source'], primaryImageId: 'stage2-source', status: 'grouped' }] }, now, { storageKey: value.storageKey })
    const anchor = new FileAgentTaskStateAnchor({ directory: value.stateDirectory })
    const store = new FileAgentTaskStateStore({ directory: value.stateDirectory, storageKey: value.storageKey, anchor })
    await store.save(initial)
    await store.save(grouped)
    anchor.close()
    const definitions = new Map()
    let attachments = 0
    let prompts = []
    const requirements = {
      platform: 'generic-ecommerce', audience: 'buyers', brandTone: 'clear', scenes: ['product page'],
      priceBand: 'mid', intendedUse: 'listing', restrictions: [],
      authorization: { cloudProcessing: true, budgetCny: 10, privacyAcknowledged: true }, assumptions: [],
    }
    const agent = { sessionId: 'stage2-host-session', model: { current: async () => ({ provider: 'test', model: 'vision' }) } }
    const ctx = {
      ...createSkillContext(),
      agent,
      llm: {
        resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
        prepareCall: async () => ({ async stream(request) {
          prompts.push(request.messages[0].content[0].text)
          const understanding = {
            requirements, observations: [{ productId: 'product-stage2', productType: '发夹', quantity: 1, colors: [], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [], observations: [{ text: '商品发夹', evidenceRefs: ['source:stage2-source'] }], uncertainties: [] }],
            facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:stage2-source'], requiresUserConfirmation: false }],
            grouping: [{ productId: 'product-stage2', sourceImageIds: ['stage2-source'], primaryImageId: 'stage2-source' }],
            conflicts: [], questions: prompts.length === 1 ? [{ code: 'identity', kind: 'product-identity', question: '请确认商品类型', required: true }] : [],
            model: 'test/vision', source: 'ai', analyzedSourceHashes: { 'stage2-source': sha256(sourceBytes) }, answersRevision: prompts.length - 1,
          }
          return (async function * () { yield { type: 'text-delta', text: JSON.stringify(understanding) }; yield { type: 'finish', reason: { kind: 'stop' } } })()
        } }),
      },
      attachments: { saveImage: async () => { attachments += 1; return { attachmentId: 'attachment-' + attachments } } },
      tools: { register: (definition) => { definitions.set(definition.name, definition); return () => definitions.delete(definition.name) } },
      userQuestions: { ask: async (request) => ({ answers: request.questions.map((question) => ({ id: question.id, selected: ['发夹'] })) }) },
      get: () => undefined,
    }
    dispose = await apply(ctx, { ...value, guiEnabled: false })
    const withRequirements = await definitions.get('update_agent_requirements').execute({ taskId: initial.taskId, expectedRevision: grouped.revision, requirements }, { agent })
    const analyzed = await definitions.get('analyze_agent_products').execute({ taskId: initial.taskId, expectedRevision: withRequirements.revision }, { agent })
    assert.equal(analyzed.phase, 'analysis')
    assert.equal(analyzed.blockingQuestions.length, 1)
    const asked = await definitions.get('ask_agent_user_once').execute({ taskId: initial.taskId, expectedRevision: analyzed.revision, questions: analyzed.blockingQuestions }, { agent })
    const answered = await definitions.get('submit_agent_user_answers').execute({ taskId: initial.taskId, expectedRevision: asked.revision, answers: { [analyzed.blockingQuestions[0].id]: '发夹' } }, { agent })
    assert.equal(answered.nextAction, 'reanalyze-product-groups')
    const requested = await definitions.get('analyze_agent_products').execute({ taskId: initial.taskId, expectedRevision: answered.revision }, { agent })
    assert.equal(requested.nextAction, 'analyze-product-groups')
    const completed = await definitions.get('analyze_agent_products').execute({ taskId: initial.taskId, expectedRevision: requested.revision }, { agent })
    assert.equal(completed.phase, 'sku-confirmation')
    assert.equal(completed.understandingRevision, 2)
    assert.equal(attachments, 2)
    assert.equal(JSON.stringify(completed).includes(sourcePath), false)
    assert.equal(JSON.stringify(completed).includes(value.storageKey), false)
  } finally {
    await dispose?.()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})
