import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FileAgentTaskStateAnchor,
  FileAgentTaskStateStore,
  createAgentTaskState,
  sha256,
  transitionAgentTask,
} from 'dsh-xxj-design'
import { createAgentHostTools } from '../host.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

test('a transient save failure preserves the real user answer for an identical retry', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-answer-retry-'))
  const storageKey = 'host-answer-retry-storage-key-at-least-32-chars'
  const sourcePath = join(root, 'source.png')
  writeFileSync(sourcePath, png)
  let askCount = 0
  const definitions = createAgentHostTools({
    userQuestions: {
      ask: async (request) => {
        askCount += 1
        return { answers: request.questions.map((question) => ({ id: question.id, selected: [], custom: '米白色' })) }
      },
    },
  }, {
    stateDirectory: join(root, 'state'),
    outputDirectory: join(root, 'output'),
    packageDirectory: join(root, 'packages'),
    storageKey,
    allowedSourceRoots: [root],
  })
  const originalSave = FileAgentTaskStateStore.prototype.save
  t.after(async () => {
    FileAgentTaskStateStore.prototype.save = originalSave
    await definitions.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const intake = await byName.get('intake_agent_images').execute({ images: [{ id: 'source-1', path: sourcePath }] }, {})
  const grouped = await byName.get('group_agent_images').execute({
    taskId: intake.taskId,
    expectedRevision: intake.revision,
    groups: [{ productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1' }],
  }, {})
  const asked = await byName.get('ask_agent_user_once').execute({
    taskId: intake.taskId,
    expectedRevision: grouped.revision,
    questions: [{ id: 'color', code: 'color', kind: 'product-fact', question: '商品是什么颜色？', required: true }],
  }, {})
  let failSave = true
  FileAgentTaskStateStore.prototype.save = async function (state, ...args) {
    if (failSave && state.taskId === intake.taskId && state.answers.color === '米白色') {
      failSave = false
      throw new Error('injected-answer-save-failure')
    }
    return originalSave.call(this, state, ...args)
  }
  const input = { taskId: intake.taskId, expectedRevision: asked.revision, answers: asked.answersToSubmit }
  await assert.rejects(byName.get('submit_agent_user_answers').execute(input, {}), /injected-answer-save-failure/)
  const submitted = await byName.get('submit_agent_user_answers').execute(input, {})
  assert.equal(submitted.answers.color, '米白色')
  assert.equal(askCount, 1)
  await assert.rejects(byName.get('submit_agent_user_answers').execute(input, {}), /requires a prior ask/)
})

test('a user who types their own answer instead of choosing an option can still submit it', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-question-'))
  const storageKey = 'host-question-storage-key-at-least-32-chars'
  const sourcePath = join(root, 'source.png')
  writeFileSync(sourcePath, png)
  const asked = []
  const definitions = createAgentHostTools({
    userQuestions: {
      // The user ignores the offered options and types a value of their own.
      ask: async (request) => {
        asked.push(request)
        return { answers: request.questions.map((question) => ({ id: question.id, selected: [], custom: '米白色' })) }
      },
    },
  }, {
    stateDirectory: join(root, 'state'),
    outputDirectory: join(root, 'output'),
    packageDirectory: join(root, 'packages'),
    storageKey,
    allowedSourceRoots: [root],
  })
  t.after(() => {
    definitions.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const intake = await byName.get('intake_agent_images').execute({ images: [{ id: 'source-1', path: sourcePath }] }, {})
  const grouped = await byName.get('group_agent_images').execute({
    taskId: intake.taskId,
    expectedRevision: intake.revision,
    groups: [{ productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1' }],
  }, {})
  const questions = [{ id: 'color', code: 'color', kind: 'product-fact', question: '发夹主体是什么颜色？', required: true, choices: ['红色', '黑色'] }]
  const askedResult = await byName.get('ask_agent_user_once').execute({ taskId: intake.taskId, expectedRevision: grouped.revision, questions }, {})
  assert.equal(asked[0].questions[0].options.length, 2, 'the user still sees the offered options')
  assert.deepEqual(askedResult.userAnswers[0].custom, '米白色')
  assert.deepEqual(askedResult.answersToSubmit, { color: '米白色' })
  const submitted = await byName.get('submit_agent_user_answers').execute({ taskId: intake.taskId, expectedRevision: askedResult.revision, answers: askedResult.answersToSubmit }, {})
  assert.equal(submitted.phase, 'analysis')
  assert.equal(submitted.answers.color, '米白色')
  const restored = await new FileAgentTaskStateStore({
    directory: join(root, 'state'),
    storageKey,
    anchor: new FileAgentTaskStateAnchor({ directory: join(root, 'state') }),
  }).load(intake.taskId)
  assert.equal(restored.answers.color, '米白色')
  assert.deepEqual(restored.blockingQuestions, [], 'answering clears the pending questions')
})

async function analysisQuestionFixture(root, storageKey, questions) {
  const stateDirectory = join(root, 'state')
  mkdirSync(stateDirectory, { recursive: true })
  const now = '2026-12-17T00:00:00.000Z'
  const sourcePath = join(root, 'source.png')
  writeFileSync(sourcePath, png)
  const source = { id: 'source-1', path: sourcePath, hash: sha256(png), width: 1, height: 1 }
  const initial = await createAgentTaskState({ sourceImages: [source], now, storageKey })
  const grouped = transitionAgentTask(initial, {
    type: 'products-grouped',
    groups: [{ id: 'group-1', productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1', status: 'grouped' }],
  }, now, { storageKey })
  const requirements = {
    platform: 'taobao', audience: 'buyers', brandTone: 'clear', scenes: ['product page'], priceBand: 'mid', intendedUse: 'listing',
    restrictions: [], authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true }, assumptions: [],
  }
  const withRequirements = transitionAgentTask(grouped, { type: 'requirements-updated', requirements }, now, { storageKey })
  const understanding = {
    requirements,
    observations: [{
      productId: 'product-1', productType: '发夹', quantity: 1, colors: [], materialClues: [], structuralFeatures: [],
      accessories: [], packaging: [], skuRelations: [], observations: [{ text: '商品发夹', evidenceRefs: ['source:source-1'] }], uncertainties: [],
    }],
    facts: [],
    grouping: [{ productId: 'product-1', sourceImageIds: ['source-1'], primaryImageId: 'source-1' }],
    conflicts: [],
    questions,
    model: 'test/vision', source: 'ai',
    analyzedSourceHashes: { 'source-1': sha256(png) },
    answersRevision: 0,
  }
  const analysis = transitionAgentTask(withRequirements, { type: 'understanding-recorded', understanding }, now, { storageKey })
  const anchor = new FileAgentTaskStateAnchor({ directory: stateDirectory })
  try {
    const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
    await store.save(initial)
    await store.save(grouped)
    await store.save(withRequirements)
    await store.save(analysis)
  } finally {
    anchor.close()
  }
  return {
    stateDirectory,
    outputDirectory: join(root, 'output'),
    packageDirectory: join(root, 'packages'),
    storageKey,
    analysis,
  }
}

function hostConfig(fixture, root) {
  return {
    stateDirectory: fixture.stateDirectory,
    outputDirectory: fixture.outputDirectory,
    packageDirectory: fixture.packageDirectory,
    storageKey: fixture.storageKey,
    allowedSourceRoots: [root],
  }
}

test('analysis understanding choices stay canonical across the native UI and allow exact custom or selected answers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-analysis-custom-'))
  const storageKey = 'host-analysis-custom-storage-key-at-least-32-chars'
  const fixture = await analysisQuestionFixture(root, storageKey, [
    { code: 'color', kind: 'product-fact', question: '发夹主体是什么颜色？', required: true, choices: ['红色', '黑色'] },
    { code: 'material', kind: 'product-fact', question: '发夹材质是什么？', required: true, choices: ['合金', '布面'] },
  ])
  const requests = []
  const definitions = createAgentHostTools({
    userQuestions: {
      ask: async (request) => {
        requests.push(request)
        return {
          answers: request.questions.map((question) => question.id === 'understanding-color-0'
            ? { id: question.id, selected: [], custom: '米白色' }
            : { id: question.id, selected: ['合金'] }),
        }
      },
    },
  }, hostConfig(fixture, root))
  t.after(() => {
    definitions.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const taskId = fixture.analysis.taskId
  const asked = await byName.get('ask_agent_user_once').execute({
    taskId,
    expectedRevision: fixture.analysis.revision,
    questions: [
      {
        id: 'understanding-color-0', productId: 'product-1', code: 'color', kind: 'product-fact',
        question: '发夹主体颜色是？', required: true, choices: ['红色', '黑色', '米白色'],
      },
      {
        id: 'understanding-material-1', productId: 'product-1', code: 'material', kind: 'product-fact',
        question: '发夹材质？', required: true, choices: ['合金', '布面', '其他'],
      },
    ],
  }, {})
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].questions.map((question) => question.options.map((option) => option.label)), [
    ['红色', '黑色'],
    ['合金', '布面'],
  ], 'the UI may offer only the canonical understanding choices, never model-only extras')
  assert.equal(asked.phase, 'awaiting-user')
  assert.equal(asked.revision, fixture.analysis.revision + 1)
  assert.deepEqual(asked.blockingQuestions.map((question) => ({ id: question.id, choices: question.choices, question: question.question })), [
    { id: 'understanding-color-0', choices: ['红色', '黑色'], question: '发夹主体是什么颜色？' },
    { id: 'understanding-material-1', choices: ['合金', '布面'], question: '发夹材质是什么？' },
  ], 'persisted choices and wording match what the UI offered')
  assert.deepEqual(asked.answersToSubmit, {
    'understanding-color-0': '米白色',
    'understanding-material-1': '合金',
  })
  assert.deepEqual(asked.userAnswers, [
    { id: 'understanding-color-0', selected: [], custom: '米白色' },
    { id: 'understanding-material-1', selected: ['合金'] },
  ])

  const coldAnchor = new FileAgentTaskStateAnchor({ directory: fixture.stateDirectory })
  t.after(() => coldAnchor.close())
  const coldStore = new FileAgentTaskStateStore({ directory: fixture.stateDirectory, storageKey, anchor: coldAnchor })
  const askedCold = await coldStore.load(taskId)
  assert.equal(askedCold.revision, asked.revision)
  assert.equal(askedCold.phase, 'awaiting-user')
  assert.deepEqual(askedCold.answers, {})
  assert.deepEqual(askedCold.blockingQuestions.map((question) => question.choices), [['红色', '黑色'], ['合金', '布面']])

  // A model may not reword or invent a submitted answer; only the exact UI values may commit.
  await assert.rejects(byName.get('submit_agent_user_answers').execute({
    taskId, expectedRevision: asked.revision, answers: { 'understanding-color-0': '米白', 'understanding-material-1': '合金' },
  }, {}), /must be exactly the value the user provided/)
  await assert.rejects(byName.get('submit_agent_user_answers').execute({
    taskId, expectedRevision: asked.revision, answers: { ...asked.answersToSubmit, forged: 'x' },
  }, {}), /must cover exactly the questions that were asked/)
  const unchanged = await coldStore.load(taskId)
  assert.equal(unchanged.revision, asked.revision)
  assert.equal(unchanged.phase, 'awaiting-user')

  const submitted = await byName.get('submit_agent_user_answers').execute({
    taskId, expectedRevision: asked.revision, answers: asked.answersToSubmit,
  }, {})
  assert.equal(submitted.phase, 'analysis')
  assert.equal(submitted.nextAction, 'reanalyze-product-groups')
  assert.deepEqual(submitted.answers, {
    'understanding-color-0': '米白色',
    'understanding-material-1': '合金',
  })
  assert.deepEqual(submitted.blockingQuestions, [])
  const submittedCold = await coldStore.load(taskId)
  assert.equal(submittedCold.revision, submitted.revision)
  assert.deepEqual(submittedCold.answers, submitted.answers)
  assert.deepEqual(submittedCold.blockingQuestions, [])
  assert.equal(requests.length, 1, 'the model never re-asked the user')
})

test('native DSH recommendation labels map back to the unique canonical choice before persistence', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-question-recommended-'))
  const storageKey = 'host-question-recommended-storage-key-at-least-32-chars'
  const fixture = await analysisQuestionFixture(root, storageKey, [
    { code: 'PRODUCT_SCOPE', kind: 'product-identity', question: '商品主体是什么？', required: true, choices: ['车上某个配件', '其他', '整车（二手摩托车）'] },
    { code: 'PLATFORM', kind: 'platform-requirement', question: '素材投向哪个平台？', required: true, choices: ['淘宝/天猫', '抖音/小红书'] },
    { code: 'AUTH_BUDGET', kind: 'budget', question: '确认本机处理授权？', required: true, choices: ['确认：本机生成、零预算、允许处理(推荐)', '需要调整'] },
  ])
  const definitions = createAgentHostTools({
    userQuestions: {
      ask: async (request) => ({ answers: request.questions.map((question) => ({
        id: question.id,
        selected: [question.id === 'understanding-PRODUCT_SCOPE-0'
          ? '其他'
          : question.id === 'understanding-PLATFORM-1'
            ? '淘宝/天猫'
            : '确认：本机生成、零预算、允许处理'],
      })) }),
    },
  }, hostConfig(fixture, root))
  t.after(async () => {
    await definitions.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const questions = fixture.analysis.understanding.questions
  const asked = await byName.get('ask_agent_user_once').execute({
    taskId: fixture.analysis.taskId,
    expectedRevision: fixture.analysis.revision,
    questions: questions.map((question, index) => ({
      id: 'understanding-' + question.code + '-' + index,
      productId: 'product-1',
      ...question,
    })),
  }, {})
  assert.deepEqual(asked.answersToSubmit, {
    'understanding-PRODUCT_SCOPE-0': '其他',
    'understanding-PLATFORM-1': '淘宝/天猫',
    'understanding-AUTH_BUDGET-2': '确认：本机生成、零预算、允许处理(推荐)',
  })
  assert.deepEqual(asked.userAnswers[2].selected, ['确认：本机生成、零预算、允许处理(推荐)'])
  assert.deepEqual(asked.blockingQuestions[2].choices, ['确认：本机生成、零预算、允许处理(推荐)', '需要调整'])
  const submitted = await byName.get('submit_agent_user_answers').execute({
    taskId: fixture.analysis.taskId,
    expectedRevision: asked.revision,
    answers: asked.answersToSubmit,
  }, {})
  assert.equal(submitted.phase, 'analysis')
  assert.equal(submitted.answers['understanding-AUTH_BUDGET-2'], '确认：本机生成、零预算、允许处理(推荐)')
})

test('ambiguous DSH recommendation aliases are refused without committing answers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-question-ambiguous-recommended-'))
  const storageKey = 'host-question-ambiguous-recommended-storage-key-at-least-32-chars'
  const fixture = await analysisQuestionFixture(root, storageKey, [
    { code: 'AUTH_BUDGET', kind: 'budget', question: '确认本机处理授权？', required: true, choices: ['本机处理(推荐)', '本机处理（推荐）'] },
  ])
  const definitions = createAgentHostTools({
    userQuestions: {
      ask: async (request) => ({ answers: request.questions.map((question) => ({ id: question.id, selected: ['本机处理'] })) }),
    },
  }, hostConfig(fixture, root))
  t.after(async () => {
    await definitions.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const question = fixture.analysis.understanding.questions[0]
  await assert.rejects(new Map(definitions.map((definition) => [definition.name, definition])).get('ask_agent_user_once').execute({
    taskId: fixture.analysis.taskId,
    expectedRevision: fixture.analysis.revision,
    questions: [{ id: 'understanding-AUTH_BUDGET-0', productId: 'product-1', ...question }],
  }, {}), (error) => {
    assert.equal(error?.code, 'INVALID_INPUT')
    assert.match(error.message, /option that was not offered for question: understanding-AUTH_BUDGET-0/)
    return true
  })
  const anchor = new FileAgentTaskStateAnchor({ directory: fixture.stateDirectory })
  t.after(() => anchor.close())
  const state = await new FileAgentTaskStateStore({ directory: fixture.stateDirectory, storageKey, anchor }).load(fixture.analysis.taskId)
  assert.equal(state.phase, 'analysis')
  assert.equal(state.revision, fixture.analysis.revision)
  assert.deepEqual(state.answers, {})
})

test('invalid question payloads and model-supplied answers are refused before opening the UI', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-question-preflight-'))
  const storageKey = 'host-question-preflight-storage-key-at-least-32-chars'
  const fixture = await analysisQuestionFixture(root, storageKey, [
    { code: 'color', kind: 'product-fact', question: '发夹主体是什么颜色？', required: true, choices: ['红色', '黑色'] },
  ])
  let asks = 0
  const definitions = createAgentHostTools({
    userQuestions: {
      ask: async (request) => {
        asks += 1
        return { answers: request.questions.map((question) => ({ id: question.id, selected: ['黑色'] })) }
      },
    },
  }, hostConfig(fixture, root))
  t.after(() => {
    definitions.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const taskId = fixture.analysis.taskId
  const base = { taskId, expectedRevision: fixture.analysis.revision }
  const valid = {
    id: 'understanding-color-0', productId: 'product-1', code: 'color', kind: 'product-fact',
    question: '发夹主体是什么颜色？', required: true, choices: ['红色', '黑色'],
  }
  await assert.rejects(byName.get('ask_agent_user_once').execute({
    ...base, questions: [{ ...valid, code: 'other' }],
  }, {}), (error) => {
    assert.equal(error?.code, 'INVALID_INPUT')
    assert.match(error.message, /expected understanding-color-0 with choices 红色 \/ 黑色/)
    return true
  })
  await assert.rejects(byName.get('ask_agent_user_once').execute({
    ...base, questions: [{ ...valid, choices: ['红色'] }],
  }, {}), (error) => {
    assert.equal(error?.code, 'INVALID_INPUT')
    assert.match(error.message, /expected understanding-color-0 with choices 红色 \/ 黑色/)
    return true
  })
  await assert.rejects(byName.get('ask_agent_user_once').execute({
    ...base, questions: [{ ...valid, trustedHostCustomAnswers: { 'understanding-color-0': '米白色' } }],
  }, {}), /Unrecognized key|strict/i)
  await assert.rejects(byName.get('ask_agent_user_once').execute({
    ...base, questions: [{ ...valid, answer: '米白色' }], expectedRevision: fixture.analysis.revision - 1,
  }, {}), /revision conflict/)
  assert.equal(asks, 0, 'no UI call may happen for a payload the core would refuse')

  // A model-supplied question.answer is not UI evidence: the host ignores it and commits only
  // the value the native UI returned.
  const asked = await byName.get('ask_agent_user_once').execute({
    ...base, questions: [{ ...valid, answer: '米白色' }],
  }, {})
  assert.equal(asks, 1)
  assert.equal(asked.answersToSubmit['understanding-color-0'], '黑色')
  assert.equal(asked.blockingQuestions[0].answer, undefined)
  await assert.rejects(byName.get('submit_agent_user_answers').execute({
    taskId, expectedRevision: asked.revision, answers: { 'understanding-color-0': '米白色' },
  }, {}), /must be exactly the value the user provided/)
  const submitted = await byName.get('submit_agent_user_answers').execute({
    taskId, expectedRevision: asked.revision, answers: asked.answersToSubmit,
  }, {})
  assert.equal(submitted.answers['understanding-color-0'], '黑色')
})

test('native UI answers missing required values or offering unknown options are refused before ask commits', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-question-ui-validation-'))
  const storageKey = 'host-question-ui-validation-storage-key-at-least-32-chars'
  const fixture = await analysisQuestionFixture(root, storageKey, [
    { code: 'color', kind: 'product-fact', question: '发夹主体是什么颜色？', required: true, choices: ['红色', '黑色'] },
  ])
  let asks = 0
  let mode = 'missing'
  const definitions = createAgentHostTools({
    userQuestions: {
      ask: async (request) => {
        asks += 1
        if (mode === 'missing') return { answers: [] }
        if (mode === 'unoffered') {
          return { answers: request.questions.map((question) => ({ id: question.id, selected: ['绿色'] })) }
        }
        return { answers: request.questions.map((question) => ({ id: question.id, selected: [], custom: '米白色' })) }
      },
    },
  }, hostConfig(fixture, root))
  t.after(() => {
    definitions.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const taskId = fixture.analysis.taskId
  const input = {
    taskId,
    expectedRevision: fixture.analysis.revision,
    questions: [{
      id: 'understanding-color-0', code: 'color', kind: 'product-fact',
      question: '发夹主体是什么颜色？', required: true, choices: ['红色', '黑色'],
    }],
  }
  await assert.rejects(byName.get('ask_agent_user_once').execute(input, {}), (error) => {
    assert.equal(error?.code, 'INVALID_INPUT')
    assert.match(error.message, /did not answer required question: understanding-color-0/)
    return true
  })
  const anchor = new FileAgentTaskStateAnchor({ directory: fixture.stateDirectory })
  t.after(() => anchor.close())
  const store = new FileAgentTaskStateStore({ directory: fixture.stateDirectory, storageKey, anchor })
  assert.equal((await store.load(taskId)).phase, 'analysis')
  assert.equal((await store.load(taskId)).revision, fixture.analysis.revision)
  mode = 'unoffered'
  await assert.rejects(byName.get('ask_agent_user_once').execute(input, {}), (error) => {
    assert.equal(error?.code, 'INVALID_INPUT')
    assert.match(error.message, /option that was not offered for question: understanding-color-0/)
    return true
  })
  assert.equal((await store.load(taskId)).phase, 'analysis')
  assert.equal((await store.load(taskId)).revision, fixture.analysis.revision)
  mode = 'custom'
  const asked = await byName.get('ask_agent_user_once').execute(input, {})
  assert.equal(asked.phase, 'awaiting-user')
  assert.equal(asks, 3)
  const submitted = await byName.get('submit_agent_user_answers').execute({
    taskId, expectedRevision: asked.revision, answers: asked.answersToSubmit,
  }, {})
  assert.equal(submitted.answers['understanding-color-0'], '米白色')
})

test('analysis custom answer survives a failed save and identical retry after forged retries', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xxj-host-analysis-retry-'))
  const storageKey = 'host-analysis-retry-storage-key-at-least-32-chars'
  const fixture = await analysisQuestionFixture(root, storageKey, [
    { code: 'color', kind: 'product-fact', question: '发夹主体是什么颜色？', required: true, choices: ['红色', '黑色'] },
  ])
  let asks = 0
  const definitions = createAgentHostTools({
    userQuestions: {
      ask: async (request) => {
        asks += 1
        return { answers: request.questions.map((question) => ({ id: question.id, selected: [], custom: '米白色' })) }
      },
    },
  }, hostConfig(fixture, root))
  const originalSave = FileAgentTaskStateStore.prototype.save
  t.after(async () => {
    FileAgentTaskStateStore.prototype.save = originalSave
    await definitions.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const taskId = fixture.analysis.taskId
  const asked = await byName.get('ask_agent_user_once').execute({
    taskId,
    expectedRevision: fixture.analysis.revision,
    questions: [{
      id: 'understanding-color-0', code: 'color', kind: 'product-fact',
      question: '发夹主体是什么颜色？', required: true, choices: ['红色', '黑色'],
    }],
  }, {})
  assert.deepEqual(asked.answersToSubmit, { 'understanding-color-0': '米白色' })
  await assert.rejects(byName.get('submit_agent_user_answers').execute({
    taskId, expectedRevision: asked.revision, answers: { 'understanding-color-0': '米白' },
  }, {}), /must be exactly the value the user provided/)
  let failSave = true
  FileAgentTaskStateStore.prototype.save = async function (state, ...args) {
    if (failSave && state.taskId === taskId && state.answers['understanding-color-0'] === '米白色') {
      failSave = false
      throw new Error('injected-answer-save-failure')
    }
    return originalSave.call(this, state, ...args)
  }
  const input = { taskId, expectedRevision: asked.revision, answers: asked.answersToSubmit }
  await assert.rejects(byName.get('submit_agent_user_answers').execute(input, {}), /injected-answer-save-failure/)
  const pendingStillExact = await byName.get('submit_agent_user_answers').execute(input, {})
  assert.equal(pendingStillExact.answers['understanding-color-0'], '米白色')
  assert.equal(pendingStillExact.phase, 'analysis')
  assert.equal(asks, 1)
  const anchor = new FileAgentTaskStateAnchor({ directory: fixture.stateDirectory })
  t.after(() => anchor.close())
  const restored = await new FileAgentTaskStateStore({ directory: fixture.stateDirectory, storageKey, anchor }).load(taskId)
  assert.equal(restored.answers['understanding-color-0'], '米白色')
  assert.deepEqual(restored.blockingQuestions, [])
  await assert.rejects(byName.get('submit_agent_user_answers').execute(input, {}), /requires a prior ask/)
})
