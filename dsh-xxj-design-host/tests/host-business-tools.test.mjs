import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCategoryProfile, sha256, transitionAgentTask } from 'dsh-xxj-design'
import { createAgentHostTools } from '../host.js'
import { buildDirectionPlanRequest } from '../direction-planning.js'
import { buildCopyPlanRequest } from '../copy-planning.js'
import { buildModulePlanRequest } from '../module-planning.js'
import { buildPromptRequest } from '../prompt-adapter.js'
import { buildPolishReviewRequest } from '../polish-review.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const key = 'business-input-test-storage-key-with-at-least-32-chars'
const names = ['intake_agent_images', 'get_agent_task', 'update_agent_task', 'analyze_agent_products', 'plan_agent_skus', 'sample_agent_directions', 'plan_agent_delivery', 'generate_agent_assets', 'package_agent_assets', 'delete_agent_task']

async function fixture(t, behavior = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-business-tools-'))
  const source = join(root, 'source.png')
  await writeFile(source, png)
  const hash = sha256(png)
  const ref = { attachmentId: 'sha256:' + hash, sha256: hash, mediaType: 'image/png', bytes: png.length, width: 1, height: 1 }
  const agent = { session: { id: 'business-session', deriveMessages: async () => [{ role: 'user', content: [{ type: 'image', attachment: ref }] }] }, model: { current: () => ({ provider: 'test', model: 'vision' }) } }
  let questions = 0
  let saves = 0
  const ctx = {
    attachments: { imageHostPath: async () => source, saveImage: async () => { saves++; throw new Error('native image must reuse its original reference') } },
    userQuestions: { ask: async (request) => { questions++; return behavior.ask ? behavior.ask(request) : { answers: request.questions.map((q) => ({ id: q.id, selected: [q.options[0].label] })) } } },
  }
  const config = { stateDirectory: join(root, 'state'), outputDirectory: join(root, 'output'), packageDirectory: join(root, 'packages'), allowedSourceRoots: [root], storageKey: key, productUnderstandingMode: 'native-session' }
  const definitions = createAgentHostTools(ctx, config)
  t.after(async () => { await definitions.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }) })
  const call = (name, args, exec = {}) => definitions.find((definition) => definition.name === name).execute(args, { agent, ...exec })
  const intake = await call('intake_agent_images', { images: [{ id: 'back', attachmentId: ref.attachmentId }] })
  const candidate = {
    observations: [{ productId: 'product', productType: '发夹', quantity: 1, colors: ['黑色'], materialClues: [], structuralFeatures: [], accessories: [], packaging: [], skuRelations: [], observations: [{ text: '背面可见夹持结构', evidenceRefs: ['source:back'] }], uncertainties: ['材质未确认'] }],
    facts: [], grouping: [{ productId: 'product', sourceImageIds: ['back'], primaryImageId: 'back' }], conflicts: [], questions: [],
  }
  return { definitions, call, intake, candidate, root, source, counts: () => ({ questions, saves }) }
}

test('public surface consists of ten business tools without model revisions or answer tools', async (t) => {
  const f = await fixture(t)
  assert.deepEqual(f.definitions.map((tool) => tool.name), names)
  for (const tool of f.definitions) {
    assert.equal('expectedRevision' in tool.parameters.properties, false)
    assert.equal('confirmationRevision' in tool.parameters.properties, false)
    assert.equal(tool.parameters.additionalProperties, false)
  }
  assert.equal('authorization' in f.definitions.find((tool) => tool.name === 'update_agent_task').parameters.properties.requirements.properties, false)
  assert.equal(f.intake.images.length, 1)
  assert.equal(f.counts().saves, 0)
  const loaded = await f.call('get_agent_task', { taskId: f.intake.taskId, includeImages: true })
  assert.equal(loaded.images[0].attachment.attachmentId, f.intake.images[0].attachment.attachmentId)
  await assert.rejects(() => f.call('update_agent_task', { taskId: f.intake.taskId, expectedRevision: 0 }), /Unknown argument/)
})

test('native options and custom multiline text reach product facts through ordinary parameters', async (t) => {
  const f = await fixture(t)
  const taskId = f.intake.taskId
  const original = '背景选米白色。\n禁止增加配件，保留原本颜色！'
  const value = '长 12 cm；宽 3 cm'
  const saved = await f.call('update_agent_task', { taskId, groups: f.candidate.grouping, requirements: { audience: '礼赠消费者', restrictions: ['禁止增加配件'] }, userInput: { notes: [original], facts: [{ productId: 'product', key: 'size', value }] } })
  assert.equal(saved.userInput.notes[0], original)
  assert.equal(saved.requirements.authorization.cloudProcessing, false)
  const analyzed = await f.call('analyze_agent_products', { taskId, candidate: f.candidate })
  assert.equal(analyzed.phase, 'sku-confirmation')
  assert.equal(analyzed.productAnalyses[0].facts.find((fact) => fact.key === 'size').value, value)
  assert.equal(f.counts().questions, 1)
  assert.deepEqual((await f.call('get_agent_task', { taskId })).userInput, saved.userInput)
  const again = await f.call('analyze_agent_products', { taskId, candidate: f.candidate })
  assert.equal(again.revision, analyzed.revision)
  const revision = (await f.call('update_agent_task', { taskId, userInput: saved.userInput })).revision
  assert.equal(revision, analyzed.revision)
  const changed = await f.call('update_agent_task', { taskId, userInput: { notes: ['改为浅灰背景。\n仍禁止增加配件。'] } })
  assert.equal(changed.phase, 'analysis')
  assert.equal(changed.userInput.facts[0].value, value)
  const state = await f.definitions.taskStore.load(taskId)
  assert.ok(state.inputHistory.some((entry) => JSON.parse(entry.snapshot).understanding))
  const next = await f.call('analyze_agent_products', { taskId, candidate: f.candidate })
  assert.equal(next.phase, 'sku-confirmation')
  assert.equal(f.counts().questions, 1)
})

test('authorization fields, unknown products, cancellation and pending native confirmation cannot grant permission', async (t) => {
  const f = await fixture(t, { ask: async () => ({ status: 'pending' }) })
  const taskId = f.intake.taskId
  await assert.rejects(() => f.call('update_agent_task', { taskId, requirements: { authorization: { privacyAcknowledged: true, cloudProcessing: true, budgetCny: 100 } } }), /Unrecognized|unrecognized/)
  await f.call('update_agent_task', { taskId, groups: f.candidate.grouping })
  const before = await f.definitions.taskStore.load(taskId)
  await assert.rejects(() => f.call('update_agent_task', { taskId, userInput: { facts: [{ productId: 'other', key: 'size', value: '12cm' }] } }), /User facts/)
  assert.equal((await f.definitions.taskStore.load(taskId)).revision, before.revision)
  const abort = new AbortController(); abort.abort()
  await assert.rejects(() => f.call('analyze_agent_products', { taskId, candidate: f.candidate }, { signal: abort.signal }), { name: 'AbortError' })
  assert.equal(f.counts().questions, 0)
  await assert.rejects(() => f.call('analyze_agent_products', { taskId, candidate: f.candidate }), /not authorized/)
  assert.equal((await f.definitions.taskStore.load(taskId)).revision, before.revision)
})

test('old awaiting-user records resume through a signed transition and preserve unanswered questions', async (t) => {
  const f = await fixture(t)
  const taskId = f.intake.taskId
  await f.call('update_agent_task', { taskId, groups: f.candidate.grouping })
  const state = await f.definitions.taskStore.load(taskId)
  const question = { id: 'legacy-size', code: 'size', kind: 'product-fact', question: '尺寸是多少？', required: true }
  await f.definitions.taskStore.save(transitionAgentTask(state, { type: 'answers-requested', questions: [question], resumePhase: 'analysis' }, undefined, { storageKey: key }))
  const saved = await f.call('update_agent_task', { taskId, userInput: { notes: ['待测量尺寸'] } })
  assert.equal(saved.phase, 'analysis')
  assert.equal(saved.suggestedQuestions[0].id, question.id)
  const resumed = await f.definitions.taskStore.load(taskId)
  assert.deepEqual(resumed.answers, {})
  assert.ok(resumed.transitions.some((transition) => transition.event === 'native-questions-resumed'))
})

test('SKU decisions replay without revisions and corrected specs invalidate downstream evidence', async (t) => {
  const f = await fixture(t)
  const taskId = f.intake.taskId
  await f.call('update_agent_task', { taskId, groups: f.candidate.grouping })
  await f.call('analyze_agent_products', { taskId, candidate: f.candidate })
  const proposal = await f.call('plan_agent_skus', { taskId, productId: 'product' })
  const categoryId = getCategoryProfile('accessory').publishSchema.skuClassification.categories[0].id
  const decisions = proposal.plan.candidates.map((candidate) => ({ candidateKey: candidate.candidateKey, action: 'confirm', sourceImageId: 'back', specs: { color: '黑色', size: '均码' }, categoryId, attributeValues: { color: '黑色', size: '均码' } }))
  const confirmed = await f.call('plan_agent_skus', { taskId, productId: 'product', decisions })
  assert.equal(confirmed.phase, 'direction-sampling')
  const replay = await f.call('plan_agent_skus', { taskId, productId: 'product', decisions })
  assert.equal(replay.revision, confirmed.revision)
  const changed = await f.call('plan_agent_skus', { taskId, productId: 'product', decisions: decisions.map((decision) => ({ ...decision, specs: { color: '黑色', size: '大号' }, attributeValues: { color: '黑色', size: '大号' } })) })
  assert.equal(changed.phase, 'direction-sampling')
  assert.equal(changed.plan.records[0].specs.size, '大号')
  const state = await f.definitions.taskStore.load(taskId)
  assert.deepEqual(state.selectedDirections, {})
  assert.equal(state.delivery, undefined)
  assert.ok(state.inputHistory.length)
})

test('independent planning, prompt and review builders receive original requirements and product-scoped user data', () => {
  const notes = '用米白色。\n禁止增加配件！'
  const input = {
    requirements: { platform: 'generic-ecommerce', restrictions: ['禁止增加配件'], authorization: { cloudProcessing: true, budgetCny: 50 } },
    userInput: { notes: [notes], facts: [{ productId: 'product', key: 'size', value: '12 cm' }, { productId: 'other', key: 'material', value: '不应外溢' }] },
    facts: { productId: 'product', facts: [], forbiddenClaims: [], uncertainties: [], observedVisuals: [], skuMetadata: [] },
    profile: { categoryId: 'general/accessory', prohibitedClaims: [] },
    config: { whiteBackground: 0, sellingPoint: 1, scene: 0, other: 0, generateListingCopy: false },
    asset: { assetId: 'asset' }, assetSpec: { role: 'main', width: 800, height: 800 },
  }
  for (const request of [buildDirectionPlanRequest(input), buildCopyPlanRequest(input), buildModulePlanRequest(input), buildPromptRequest({ ...input, productFacts: input.facts }), buildPolishReviewRequest(input)]) {
    assert.ok(request.includes(JSON.stringify(notes)))
    assert.ok(request.includes('12 cm'))
    assert.ok(!request.includes('不应外溢'))
    assert.ok(!request.includes('budgetCny'))
    assert.ok(!request.includes('cloudProcessing'))
  }
})
