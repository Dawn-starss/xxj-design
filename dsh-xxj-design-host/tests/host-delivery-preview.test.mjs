import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { getCategoryProfile, sha256 } from 'dsh-xxj-design'
import { createAgentHostTools } from '../host.js'
import { permissiveObjectInfo } from './comfy-object-info-fixture.mjs'
import { createSkillContext } from './test-skill-context.mjs'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
const workflowPath = fileURLToPath(new URL('../../dsh-xxj-design/workflows/comfyui/product-fidelity-v1.json', import.meta.url))

async function productPng(width, height, background) {
  const productWidth = Math.max(2, Math.round(width / 2))
  const productHeight = Math.max(2, Math.round(height * 0.58))
  const product = await sharp({ create: { width: productWidth, height: productHeight, channels: 3, background: '#202124' } }).png().toBuffer()
  return sharp({ create: { width, height, channels: 3, background } })
    .composite([{ input: product, left: Math.floor((width - productWidth) / 2), top: Math.floor(height * 0.21) }])
    .removeAlpha()
    .png()
    .toBuffer()
}

/** A valid AI copy plan; `label` differs per call, as a real session model's wording would. */
function copyPlan(label) {
  return {
    titles: [
      { kind: 'search', text: '发夹 ' + label + ' 日常发饰' },
      { kind: 'conversion', text: '发夹 ' + label + ' 百搭发饰' },
      { kind: 'differentiation', text: '发夹 ' + label + ' 细节清晰' },
      { kind: 'conservative', text: '发夹 ' + label },
    ],
    sellingPoints: [{ kind: 'fact', headline: '商品类型', body: '发夹', factKeys: ['product_type'] }],
  }
}

test('delivery planning keeps the candidates a preview showed across the user question in between', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-delivery-preview-'))
  const value = {
    stateDirectory: join(root, 'state'),
    outputDirectory: join(root, 'output'),
    packageDirectory: join(root, 'packages'),
    storageKey: 'host-delivery-preview-storage-key-at-least-32-chars',
    allowedSourceRoots: [join(root, 'fixtures')],
    productUnderstandingMode: 'dsh-llm',
    workflowPath,
  }
  const nativeFetch = globalThis.fetch
  let definitions
  t.after(async () => {
    globalThis.fetch = nativeFetch
    definitions?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  mkdirSync(value.allowedSourceRoots[0], { recursive: true })
  mkdirSync(value.outputDirectory, { recursive: true })
  const sourcePath = join(value.allowedSourceRoots[0], 'source-a.png')
  const sourceBytes = await productPng(32, 32, '#ffffff')
  writeFileSync(sourcePath, sourceBytes)

  const requirements = {
    platform: 'taobao', audience: 'buyers', brandTone: 'clear', scenes: ['product page'],
    priceBand: 'mid', intendedUse: 'listing', restrictions: [],
    authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }, assumptions: [],
  }
  const understanding = {
    requirements,
    observations: [{ productId: 'product-1', productType: '发夹', quantity: 1, colors: [], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [], observations: [{ text: '商品发夹', evidenceRefs: ['source:source-a'] }], uncertainties: [] }],
    facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-a'], requiresUserConfirmation: false }],
    grouping: [{ productId: 'product-1', sourceImageIds: ['source-a'], primaryImageId: 'source-a' }],
    conflicts: [], questions: [], model: 'test/vision', source: 'ai',
    analyzedSourceHashes: { 'source-a': sha256(sourceBytes) }, answersRevision: 0,
  }
  let copyCalls = 0
  let copyAvailable = false
  const agent = { sessionId: 'delivery-preview-session', model: { current: async () => ({ provider: 'test', model: 'vision' }) } }
  const ctx = {
    ...createSkillContext(),
    agent,
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
      prepareCall: async () => ({ async stream(request) {
        const isCopyPlan = request.purpose === 'product-page-copy-plan'
        if (isCopyPlan) {
          copyCalls += 1
          if (!copyAvailable) throw new Error('copy provider unavailable')
        }
        const text = JSON.stringify(isCopyPlan ? copyPlan('第' + copyCalls + '版') : understanding)
        return (async function * () { yield { type: 'text-delta', text }; yield { type: 'finish', reason: { kind: 'stop' } } })()
      } }),
    },
    attachments: { saveImage: async () => ({ attachmentId: 'attachment-preview' }) },
    tools: { register: () => () => {} },
    userQuestions: {
      // A real user picks one of the offered titles and types an answer for open questions.
      ask: async (request) => ({ answers: request.questions.map((question) => (question.options?.length
        ? { id: question.id, selected: [question.options[0].label] }
        : { id: question.id, selected: [], custom: '用户确认' })) }),
    },
    get: () => undefined,
  }
  definitions = createAgentHostTools(ctx, value)
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const plan = byName.get('plan_agent_delivery')
  assert.deepEqual(plan.parameters.required, ['taskId', 'expectedRevision', 'products'])
  assert.equal(typeof plan.parameters.properties.preview.description, 'string')
  assert.equal(plan.parameters.properties.products.items.properties.attributeDecisions.items.additionalProperties, false)
  assert.deepEqual(
    Object.keys(plan.parameters.properties.products.items.properties.logistics.properties).sort(),
    ['deliveryMethod', 'dispatchLocation', 'dispatchTime', 'returnService'],
  )

  const exec = { agent }
  const intake = await byName.get('intake_agent_images').execute({ images: [{ id: 'source-a', path: sourcePath }] }, exec)
  const grouped = await byName.get('group_agent_images').execute({ taskId: intake.taskId, expectedRevision: intake.revision, groups: [{ productId: 'product-1', sourceImageIds: ['source-a'], primaryImageId: 'source-a' }], requirements }, exec)
  const analyzed = await byName.get('analyze_agent_products').execute({ taskId: intake.taskId, expectedRevision: grouped.revision }, exec)
  assert.equal(analyzed.phase, 'sku-confirmation')
  const proposed = await byName.get('propose_agent_skus').execute({ taskId: intake.taskId, expectedRevision: analyzed.revision, productId: 'product-1' }, exec)
  const category = getCategoryProfile('accessory').publishSchema.skuClassification.categories[0]
  const confirmed = await byName.get('confirm_agent_skus').execute({
    taskId: intake.taskId, expectedRevision: proposed.revision, productId: 'product-1', confirmationRevision: 1,
    decisions: [{ candidateKey: proposed.plan.candidates[0].candidateKey, action: 'confirm', sourceImageId: 'source-a', categoryId: category.id, attributeValues: { color: '黑色', size: '均码' } }],
  }, exec)
  assert.equal(confirmed.phase, 'direction-sampling')

  const directionOutputs = await Promise.all(['#ffffff', '#fefefe', '#fdfdfd'].map((background) => productPng(32, 32, background)))
  let directionViewIndex = 0
  let promptIndex = 0
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/system_stats') return Response.json({ system: { comfyui_version: 'test' }, devices: [] })
    if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
    if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
    if (url.pathname === '/prompt') {
      promptIndex += 1
      return Response.json({ prompt_id: 'host-delivery-preview-' + promptIndex })
    }
    if (url.pathname.startsWith('/history/host-delivery-preview-')) {
      return Response.json({ [url.pathname.slice('/history/'.length)]: { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: 'direction.png', subfolder: '', type: 'output' }] } } } })
    }
    if (url.pathname === '/view') {
      return new Response(new Uint8Array(directionOutputs[Math.min(directionViewIndex++, directionOutputs.length - 1)]), { headers: { 'content-type': 'image/png' } })
    }
    throw new Error('Unexpected route: ' + url.pathname)
  }
  const sampled = await byName.get('sample_agent_directions').execute({ taskId: intake.taskId, expectedRevision: confirmed.revision, productId: 'product-1' }, exec)
  assert.equal(sampled.phase, 'direction-selection')
  assert.equal(sampled.selectedDirection.status, 'selected')
  copyAvailable = true

  // 1. A preview signs nothing and shows what the session model wrote plus what a person owes.
  const preview = await plan.execute({ taskId: intake.taskId, expectedRevision: sampled.revision, products: [{ productId: 'product-1' }], preview: true }, exec)
  assert.equal(preview.preview, true)
  assert.equal(preview.revision, sampled.revision)
  assert.equal(preview.copySources['product-1'].source, 'ai')
  const product = preview.products[0]
  const shownTitle = product.titleCandidates[0]
  assert.match(shownTitle.text, /第1版/)
  assert.deepEqual(product.attributes.filter((attribute) => attribute.required && attribute.status !== 'confirmed').map((attribute) => attribute.key).sort(), ['color', 'material'])
  assert.deepEqual(product.requiredLogisticsFields, ['dispatchTime', 'dispatchLocation', 'deliveryMethod'])
  assert.ok(product.unresolvedChecks.some((check) => check.code === 'title.selected'))
  const copyCallsAfterPreview = copyCalls

  // 2. Signing without those decisions is refused instead of freezing an undeliverable plan.
  await assert.rejects(
    plan.execute({ taskId: intake.taskId, expectedRevision: sampled.revision, products: [{ productId: 'product-1' }] }, exec),
    /Delivery plan cannot be signed while checks still need a person: .*title\.selected.*attribute\.material.*logistics\.dispatchTime/s,
  )

  // 3. Asking the user moves the revision; the title the preview showed must still be selectable.
  const asked = await byName.get('ask_agent_user_once').execute({
    taskId: intake.taskId, expectedRevision: sampled.revision,
    questions: [{ id: 'title', code: 'title', kind: 'brand-direction', question: '选哪个标题？', required: true, choices: product.titleCandidates.map((candidate) => candidate.text) }],
  }, exec)
  assert.equal(asked.phase, 'awaiting-user')
  assert.deepEqual(asked.answersToSubmit, { title: product.titleCandidates[0].text }, 'the tool hands back the exact map the user chose')
  const answered = await byName.get('submit_agent_user_answers').execute({
    taskId: intake.taskId, expectedRevision: asked.revision, answers: asked.answersToSubmit,
  }, exec)
  assert.equal(answered.phase, 'direction-selection')
  const signed = await plan.execute({
    taskId: intake.taskId, expectedRevision: answered.revision,
    products: [{
      productId: 'product-1',
      selectedTitleCandidateId: shownTitle.id,
      // Every attribute the preview left open has to be answered: the publish preflight
      // checks all important attributes, not only the required ones.
      attributeDecisions: product.attributes
        .filter((attribute) => attribute.status !== 'confirmed')
        .map((attribute) => ({ key: attribute.key, status: 'confirmed', value: '用户确认的' + attribute.label })),
      logistics: { dispatchTime: '48小时内', dispatchLocation: '杭州', deliveryMethod: '快递' },
    }],
  }, exec)
  assert.equal(signed.delivery.products[0].copy.selectedTitleCandidateId, shownTitle.id)
  assert.equal(signed.delivery.products[0].copy.strategy.titleCandidates[0].text, shownTitle.text)
  assert.equal(signed.copySources['product-1'].source, 'ai')
  assert.equal(copyCalls, copyCallsAfterPreview, 'signing must reuse the copy the preview showed, not ask the model again')
  assert.equal(signed.nextAction, 'start-production')
  assert.equal(signed.deliverySummary.checklistStatus, 'needs-human', 'asset roles still wait for production and review')
})

test('signing retries copy planning when user facts change after a fallback preview', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-host-copy-retry-'))
  const value = {
    stateDirectory: join(root, 'state'), outputDirectory: join(root, 'output'), packageDirectory: join(root, 'packages'),
    storageKey: 'host-copy-retry-storage-key-at-least-32-chars', allowedSourceRoots: [join(root, 'fixtures')],
    productUnderstandingMode: 'dsh-llm', workflowPath,
  }
  const nativeFetch = globalThis.fetch
  let definitions
  t.after(() => { globalThis.fetch = nativeFetch; definitions?.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })
  mkdirSync(value.allowedSourceRoots[0], { recursive: true })
  mkdirSync(value.outputDirectory, { recursive: true })
  const sourcePath = join(value.allowedSourceRoots[0], 'source.png')
  const sourceBytes = await productPng(32, 32, '#ffffff')
  writeFileSync(sourcePath, sourceBytes)
  const requirements = {
    platform: 'taobao', audience: 'buyers', brandTone: 'clear', scenes: ['product page'], priceBand: 'mid', intendedUse: 'listing', restrictions: [],
    authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }, assumptions: [],
  }
  const understanding = {
    requirements, observations: [{ productId: 'product-1', productType: '发夹', quantity: 1, colors: [], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [], observations: [], uncertainties: [] }],
    facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source'], requiresUserConfirmation: false }], grouping: [{ productId: 'product-1', sourceImageIds: ['source'], primaryImageId: 'source' }], conflicts: [], questions: [], model: 'test/vision', source: 'ai', analyzedSourceHashes: { source: sha256(sourceBytes) }, answersRevision: 0,
  }
  let copyCalls = 0
  let copyAvailable = false
  const retryTitleText = '发夹 重试'
  const ctx = {
    ...createSkillContext(),
    agent: { sessionId: 'copy-retry-session', model: { current: async () => ({ provider: 'test', model: 'copy' }) } },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['text'] }), prepareCall: async () => ({ async stream(request) {
      copyCalls += 1
      if (!copyAvailable) throw new Error('copy provider unavailable')
      const text = JSON.stringify({
        titles: [
          { kind: 'search', text: retryTitleText },
          { kind: 'conversion', text: '发夹 日常发饰' },
          { kind: 'differentiation', text: '发夹 细节清晰' },
          { kind: 'conservative', text: '发夹 商品' },
        ],
        sellingPoints: [{ kind: 'fact', headline: '材质', body: '布面', factKeys: ['material'] }],
      })
      return (async function * () { yield { type: 'text-delta', text }; yield { type: 'finish', reason: { kind: 'stop' } } })()
    } }) },
    tools: { register: () => () => {} }, get: () => undefined,
  }
  definitions = createAgentHostTools(ctx, value)
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const exec = { agent: ctx.agent }
  const intake = await byName.get('intake_agent_images').execute({ images: [{ id: 'source', path: sourcePath }] }, exec)
  const grouped = await byName.get('group_agent_images').execute({ taskId: intake.taskId, expectedRevision: intake.revision, groups: [{ productId: 'product-1', sourceImageIds: ['source'], primaryImageId: 'source' }], requirements }, exec)
  const analyzed = await byName.get('analyze_agent_products').execute({ taskId: intake.taskId, expectedRevision: grouped.revision }, exec)
  const proposed = await byName.get('propose_agent_skus').execute({ taskId: intake.taskId, expectedRevision: analyzed.revision, productId: 'product-1' }, exec)
  const category = getCategoryProfile('accessory').publishSchema.skuClassification.categories[0]
  const confirmed = await byName.get('confirm_agent_skus').execute({ taskId: intake.taskId, expectedRevision: proposed.revision, productId: 'product-1', confirmationRevision: 1, decisions: [{ candidateKey: proposed.plan.candidates[0].candidateKey, action: 'confirm', sourceImageId: 'source', categoryId: category.id, attributeValues: { color: '黑色', size: '均码' } }] }, exec)
  const directionOutputs = await Promise.all(['#ffffff', '#fefefe', '#fdfdfd'].map((background) => productPng(32, 32, background)))
  let directionViewIndex = 0
  let promptIndex = 0
  globalThis.fetch = async (input) => {
    const url = new URL(String(input))
    if (url.pathname === '/system_stats') return Response.json({ system: { comfyui_version: 'test' }, devices: [] })
    if (url.pathname === '/upload/image') return Response.json({ name: 'uploaded.png', subfolder: 'products', type: 'input' })
    if (url.pathname === '/object_info') return Response.json(permissiveObjectInfo())
    if (url.pathname === '/prompt') {
      promptIndex += 1
      return Response.json({ prompt_id: 'copy-retry-prompt-' + promptIndex })
    }
    if (url.pathname.startsWith('/history/copy-retry-prompt-')) {
      const promptId = url.pathname.slice('/history/'.length)
      return Response.json({ [promptId]: { status: { status_str: 'success' }, outputs: { '7': { images: [{ filename: promptId + '.png', subfolder: '', type: 'output' }] } } } })
    }
    if (url.pathname === '/view') return new Response(new Uint8Array(directionOutputs[Math.min(directionViewIndex++, directionOutputs.length - 1)]), { headers: { 'content-type': 'image/png' } })
    throw new Error('Unexpected route: ' + url.pathname)
  }
  const sampled = await byName.get('sample_agent_directions').execute({ taskId: intake.taskId, expectedRevision: confirmed.revision, productId: 'product-1' }, exec)
  const preview = await byName.get('plan_agent_delivery').execute({ taskId: intake.taskId, expectedRevision: sampled.revision, products: [{ productId: 'product-1' }], preview: true }, exec)
  assert.equal(preview.copySources['product-1'].source, 'fallback')
  copyAvailable = true
  const withFact = { key: 'material', value: '布面', source: 'user', confidence: 'high', evidenceRefs: ['answer:material'], requiresUserConfirmation: false }
  const signed = await byName.get('plan_agent_delivery').execute({ taskId: intake.taskId, expectedRevision: sampled.revision, acceptUnresolvedChecks: true, products: [{ productId: 'product-1', userFacts: [withFact], attributeDecisions: preview.products[0].attributes.filter((attribute) => attribute.status !== 'confirmed').map((attribute) => ({ key: attribute.key, status: 'confirmed', value: '用户确认' + attribute.label })), logistics: { dispatchTime: '48小时内', dispatchLocation: '杭州', deliveryMethod: '快递' } }] }, exec)
  assert.equal(signed.copySources['product-1'].source, 'ai', JSON.stringify(signed.copySources['product-1']))
  assert.ok(copyCalls >= 2, 'signing must retry copy planning after the user facts changed')
})
