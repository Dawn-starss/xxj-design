import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createAgentHostTools,
} from '../host.js'
import { productUnderstandingCandidateSchema } from 'dsh-xxj-design'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const productUnderstandingMode = 'native-session'
const trustedFields = ['requirements', 'model', 'source', 'analyzedSourceHashes', 'answersRevision']

const requirements = {
  platform: 'generic-ecommerce',
  audience: '礼赠消费者',
  brandTone: '简洁可信',
  scenes: ['商品主图', '详情页'],
  priceBand: '中端',
  intendedUse: '商品页素材',
  restrictions: ['不得虚构材质认证'],
  authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true },
  assumptions: [{ key: 'quantity', value: '单件', confidence: 'high' }],
}

async function fixture(t, hostConfig = {}, behavior = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-native-session-flow-'))
  const stateDirectory = join(root, 'state')
  const outputDirectory = join(root, 'output')
  const packageDirectory = join(root, 'packages')
  const attachmentRoot = join(root, 'attachments')
  for (const directory of [stateDirectory, outputDirectory, packageDirectory, attachmentRoot]) {
    await mkdir(directory, { recursive: true })
  }
  const bytes = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#ffffff' } })
    .composite([{ input: await sharp({ create: { width: 14, height: 16, channels: 3, background: '#202124' } }).png().toBuffer(), left: 9, top: 4 }])
    .removeAlpha()
    .png()
    .toBuffer()
  const hash = sha256(bytes)
  const attachment = {
    attachmentId: 'sha256:' + hash,
    sha256: hash,
    mediaType: 'image/png',
    bytes: bytes.length,
    width: 32,
    height: 24,
  }
  const attachmentPath = join(attachmentRoot, 'source.png')
  await writeFile(attachmentPath, bytes)

  const counters = { saveImage: 0, readImage: 0, readImageRequest: 0, imageHostPath: 0, deriveMessages: 0 }
  const forbiddenCalls = []
  const forbidden = (name) => async () => {
    counters[name] += 1
    forbiddenCalls.push(name)
    throw new Error(name + ' must not be called in native-session mode')
  }
  const asked = []
  const agent = {
    taskId: 'agent_task_native_session',
    session: {
      id: 'native-session-flow-session',
      async deriveMessages() {
        counters.deriveMessages += 1
        // The extra name/originalDimensions fields mirror DSH's original ref;
        // intake must retain only the verified security-relevant fields.
        return [{
          role: 'user',
          content: [{ type: 'text', text: '请分析这张商品图' }, { type: 'image', attachment: { ...attachment, name: 'original.png', originalDimensions: { width: 32, height: 24 } } }],
        }]
      },
    },
    model: { current: () => ({ provider: 'native-test-provider', model: 'native-test-vision' }) },
  }
  const ctx = {
    agent,
    attachments: {
      root: attachmentRoot,
      saveImage: forbidden('saveImage'),
      readImage: forbidden('readImage'),
      readImageRequest: forbidden('readImageRequest'),
      async imageHostPath(ref) {
        counters.imageHostPath += 1
        assert.equal(ref.attachmentId, attachment.attachmentId)
        return attachmentPath
      },
    },
    llm: {
      prepareCall: forbidden('saveImage'),
      resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
    },
    userQuestions: {
      async ask(request) {
        asked.push(request)
        if (behavior.answer) {
          return {
            answers: request.questions.map((question) => behavior.answer(question)),
          }
        }
        return {
          answers: request.questions.map((question) => ({
            id: question.id,
            selected: [question.id === 'delete-agent-task-confirmation'
              ? question.options[0].label
              : question.id === 'understanding-product-type-0' ? '发夹' : '仅本地处理'],
          })),
        }
      },
    },
  }
  const value = {
    stateDirectory,
    outputDirectory,
    packageDirectory,
    storageKey: 'native-session-flow-storage-key-with-at-least-32-chars',
    allowedSourceRoots: [attachmentRoot],
    productUnderstandingMode,
    ...hostConfig,
  }
  const definitions = createAgentHostTools(ctx, value)
  t.after(async () => {
    definitions.close()
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  assert.equal(byName.has('get_agent_source_images'), true)
  assert.equal(byName.get('analyze_agent_products').parameters.properties.candidate.type, 'object')
  assert.equal(byName.get('analyze_agent_products').parameters.properties.candidate.additionalProperties, false)
  assert.deepEqual(byName.get('analyze_agent_products').parameters.properties.candidate.required, ['observations', 'facts', 'grouping', 'conflicts', 'questions'])
  const call = (name, args, context = {}) => byName.get(name).execute(args, { agent, ...context })
  assert.equal(typeof definitions.taskStore.load, 'function')
  return { agent, stateDirectory, bytes, hash, attachment, attachmentPath, counters, forbiddenCalls, asked, byName, call, taskStore: definitions.taskStore }
}

async function prepareTask(f, candidateOptions = {}) {
  const intake = await f.call('intake_agent_images', {
    images: [{ id: 'source-image', attachmentId: f.attachment.attachmentId }],
  })
  assert.equal(intake.phase, 'intake')
  assert.equal(intake.sourceImages[0].hash, f.hash)
  const grouped = await f.call('group_agent_images', {
    taskId: intake.taskId,
    expectedRevision: intake.revision,
    groups: [{ productId: 'product-1', sourceImageIds: ['source-image'], primaryImageId: 'source-image' }],
  })
  assert.equal(grouped.phase, 'analysis')
  const withRequirements = await f.call('update_agent_requirements', {
    taskId: grouped.taskId,
    expectedRevision: grouped.revision,
    requirements,
  })
  assert.deepEqual(withRequirements.requirements, requirements)
  const persistedGrouped = await f.taskStore.load(intake.taskId)
  assert.equal(persistedGrouped.requirements.audience, requirements.audience)
  const candidate = {
    observations: [{
      productId: 'product-1',
      productType: '发夹',
      quantity: 1,
      colors: ['黑色'],
      materialClues: [],
      structuralFeatures: ['发夹造型'],
      accessories: [],
      packaging: [],
      skuRelations: [],
      observations: [{ text: '图中为黑色发夹', evidenceRefs: ['source:source-image'] }],
      uncertainties: [],
    }],
    facts: [{ key: 'product_type', value: '发夹', source: 'image', confidence: 'high', evidenceRefs: ['source:source-image'], requiresUserConfirmation: false }],
    grouping: [{ productId: 'product-1', sourceImageIds: ['source-image'], primaryImageId: 'source-image' }],
    conflicts: [],
    questions: candidateOptions.questions ?? [],
  }
  assert.equal(productUnderstandingCandidateSchema.safeParse(candidate).success, true)
  return { taskId: intake.taskId, revision: withRequirements.revision, candidate, persistedGrouped }
}

function assertNoLegacyImageCalls(f) {
  assert.deepEqual(f.forbiddenCalls, [])
  assert.equal(f.counters.saveImage, 0)
  assert.equal(f.counters.readImage, 0)
  assert.equal(f.counters.readImageRequest, 0)
}

test('native attachment intake records the real source hash and renders original image refs without saveImage/readImage', async (t) => {
  const f = await fixture(t)
  const { taskId, revision } = await prepareTask(f)
  const loaded = await f.taskStore.load(taskId)
  assert.equal(loaded.sourceImages.length, 1)
  assert.equal(loaded.sourceImages[0].hash, f.hash)
  assert.equal(loaded.sourceImages[0].width, 32)
  assert.equal(loaded.sourceImages[0].height, 24)
  assert.deepEqual(await readFile(loaded.sourceImages[0].path), f.bytes)

  const sourceTool = f.byName.get('get_agent_source_images')
  const args = { taskId, expectedRevision: revision }
  const value = await sourceTool.execute(args, { agent: f.agent })
  const rendered = sourceTool.output.render(args, value)
  assert.equal(value.phase, 'analysis')
  assert.equal(value.nextAction, 'analyze-product-groups')
  assert.deepEqual(sourceTool.output.schema.required, ['taskId', 'revision', 'phase', 'nextAction'])
  assert.deepEqual(f.byName.get('get_agent_source_images').output.schema.required, ['taskId', 'revision', 'phase', 'nextAction'])
  assert.deepEqual(rendered[0], {
    type: 'text',
    text: JSON.stringify({ taskId, revision, phase: 'analysis', nextAction: 'analyze-product-groups', imageCount: 1, sourceImageIds: ['source-image'] }),
  })
  assert.deepEqual(rendered[1], {
    type: 'image',
    attachment: {
      attachmentId: f.attachment.attachmentId,
      mediaType: 'image/png',
      bytes: f.attachment.bytes,
      width: 32,
      height: 24,
    },
  })
  assert.equal(rendered.length, 2)
  assert.equal(f.counters.deriveMessages, 1)
  assert.equal(f.counters.imageHostPath, 2)
  assert.equal(JSON.stringify(rendered).includes(f.attachmentPath), false)
  assertNoLegacyImageCalls(f)
})

test('native intake rejects mixed local paths and attachments before import or task creation', async (t) => {
  const f = await fixture(t)
  const stateBefore = await readdir(f.stateDirectory)
  await assert.rejects(
    f.call('intake_agent_images', {
      images: [
        { id: 'source-image', attachmentId: f.attachment.attachmentId },
        { id: 'local-image', path: f.attachmentPath },
      ],
    }),
    (error) => error?.code === 'UNSUPPORTED' && /mixing local paths and native attachments/.test(error.message),
  )
  assert.equal(f.counters.deriveMessages, 0, 'mixed input must be rejected before reading session attachments')
  assert.equal(f.counters.imageHostPath, 0, 'mixed input must be rejected before resolving any attachment path')
  assert.deepEqual(await readdir(f.stateDirectory), stateBefore, 'mixed input must not create a task or provenance directory')
})

test('consecutive native intake calls create independent tasks and each keeps verified provenance', async (t) => {
  const f = await fixture(t)
  const input = { images: [{ id: 'source-image', attachmentId: f.attachment.attachmentId }] }
  const first = await f.call('intake_agent_images', input)
  assert.equal(first.status, 'created')
  const second = await f.call('intake_agent_images', input)
  assert.equal(second.status, 'created')
  assert.notEqual(second.taskId, first.taskId)
  const provenanceDirectory = join(f.stateDirectory, 'session-source-provenance')
  const sourceTool = f.byName.get('get_agent_source_images')
  for (const task of [first, second]) {
    const files = (await readdir(provenanceDirectory)).filter((name) => name.startsWith(task.taskId + '-'))
    assert.equal(files.length, 1)
    const value = await sourceTool.execute({ taskId: task.taskId, expectedRevision: task.revision }, { agent: f.agent })
    assert.equal(value.images.length, 1)
  }
  const firstState = await f.taskStore.load(first.taskId)
  const secondState = await f.taskStore.load(second.taskId)
  assert.notEqual(firstState.sourceImages[0].path, secondState.sourceImages[0].path)
  assert.deepEqual(await readFile(firstState.sourceImages[0].path), f.bytes)
  assert.deepEqual(await readFile(secondState.sourceImages[0].path), f.bytes)
})

test('native intake reports the committed taskId and preserves sources when provenance persistence fails', async (t) => {
  let failedOptions
  let failProvenance = true
  const { ensureNativeTaskProvenance, verifyNativeTaskProvenance } = await import('../native-attachment-intake.js')
  const f = await fixture(t, {
    ensureNativeTaskProvenance: async (options) => {
      failedOptions = options
      if (failProvenance) throw new Error('injected post-commit provenance failure')
      return ensureNativeTaskProvenance(options)
    },
  })
  const input = { images: [{ id: 'source-image', attachmentId: f.attachment.attachmentId }] }
  let caught
  await assert.rejects(f.call('intake_agent_images', input), (error) => {
    caught = error
    assert.equal(error.taskCommitted, true)
    assert.equal(error.importedSourcesPreserved, true)
    assert.equal(error.manualRecoveryRequired, true)
    assert.match(error.message, /was committed/)
    assert.match(error.message, /provenance persistence/)
    assert.match(error.message, /manual recovery is required/)
    return true
  })
  assert.ok(caught.committedTaskId)
  assert.equal(caught.taskId, caught.committedTaskId)
  assert.equal(failedOptions.taskId, caught.committedTaskId)
  assert.equal(failedOptions.sourceImages.length, 1)
  const persisted = await f.taskStore.load(caught.committedTaskId)
  assert.equal(persisted.taskId, caught.committedTaskId)
  const provenanceDirectory = join(f.stateDirectory, 'session-source-provenance')
  assert.equal((await readdir(provenanceDirectory)).filter((name) => name.startsWith(caught.committedTaskId + '-')).length, 0)
  for (const source of persisted.sourceImages) assert.deepEqual(await readFile(source.path), f.bytes)
  const record = failedOptions
  // The committed task's private copies and isolated staging proof survive for recovery.
  assert.equal((await readdir(join(f.stateDirectory, 'session-source'))).length, 1)
  assert.equal((await readdir(provenanceDirectory)).some((name) => name.startsWith('native-')), true)
  // Without task provenance, the source-image tool fails closed rather than exposing unproven images.
  const sourceTool = f.byName.get('get_agent_source_images')
  await assert.rejects(
    sourceTool.execute({ taskId: caught.committedTaskId, expectedRevision: persisted.revision }, { agent: f.agent }),
    (error) => error?.code === 'NOT_FOUND',
  )
  // A later retry creates a fresh independent task with verified provenance; it never reuses the failed one via exists.
  failProvenance = false
  const retried = await f.call('intake_agent_images', input)
  assert.equal(retried.status, 'created')
  assert.notEqual(retried.taskId, caught.committedTaskId)
  assert.equal((await readdir(provenanceDirectory)).filter((name) => name.startsWith(retried.taskId + '-')).length, 1)
  const verified = await verifyNativeTaskProvenance({
    stateDirectory: f.stateDirectory,
    taskId: retried.taskId,
    sessionId: 'native-session-flow-session',
    references: record.references,
  })
  assert.equal(verified.taskId, retried.taskId)
  const retriedValue = await sourceTool.execute({ taskId: retried.taskId, expectedRevision: retried.revision }, { agent: f.agent })
  assert.equal(retriedValue.images.length, 1)
})

test('Host forwards forged candidate trusted fields to strict core parsing and rejects each without mutation', async (t) => {
  const f = await fixture(t)
  const { taskId, revision, candidate, persistedGrouped } = await prepareTask(f)
  const forgedValues = {
    requirements: { ...requirements, audience: '伪造人群', brandTone: '伪造风格' },
    model: 'forged-model',
    source: 'local-fallback',
    analyzedSourceHashes: { 'source-image': 'f'.repeat(64) },
    answersRevision: 99,
  }
  for (const field of trustedFields) {
    const forged = { ...candidate, [field]: forgedValues[field] }
    // The wire schema and the core candidate schema both reject trusted fields.
    assert.equal(f.byName.get('analyze_agent_products').parameters.properties.candidate.additionalProperties, false)
    assert.equal(productUnderstandingCandidateSchema.safeParse(forged).success, false)
    await assert.rejects(
      f.call('analyze_agent_products', { taskId, expectedRevision: revision, candidate: forged }),
      (error) => error?.name === 'ZodError' && error.issues.some((issue) => issue.path[0] === 'candidate' && issue.code === 'unrecognized_keys'),
      field + ' must be rejected by core candidate parsing',
    )
    const persisted = await f.taskStore.load(taskId)
    assert.equal(persisted.revision, revision, field + ' must not advance the revision')
    assert.equal(persisted.understanding, undefined, field + ' must not commit understanding')
    assert.equal(persisted.understandingRevision, 0)
    assert.equal(persisted.transitions.length, persistedGrouped.transitions.length)
    assert.deepEqual(persisted.requirements, requirements)
  }
  assertNoLegacyImageCalls(f)
})

test('valid native candidate reaches sku-confirmation and records Host-trusted requirements, model and source hashes', async (t) => {
  const f = await fixture(t)
  const { taskId, revision, candidate } = await prepareTask(f)
  const analyzed = await f.call('analyze_agent_products', { taskId, expectedRevision: revision, candidate })
  assert.equal(analyzed.phase, 'sku-confirmation')
  assert.equal(analyzed.nextAction, 'confirm-product-skus')
  assert.deepEqual(analyzed.requirements, requirements)
  assert.equal(analyzed.understandingRevision, 1)
  assert.equal(analyzed.understanding.model, 'native-test-provider/native-test-vision')
  assert.equal(analyzed.understanding.source, 'native-session')
  assert.equal(analyzed.requirements.authorization.cloudProcessing, false)
  assert.deepEqual(analyzed.understanding.analyzedSourceHashes, { 'source-image': f.hash })
  assert.equal(analyzed.understanding.answersRevision, 0)
  assert.deepEqual(analyzed.productAnalyses[0].sourceImages.map(({ id, hash }) => ({ id, hash })), [{ id: 'source-image', hash: f.hash }])
  assert.equal(analyzed.productAnalyses[0].facts.some((fact) => fact.key === 'product_type' && fact.value === '发夹'), true)

  const persisted = await f.taskStore.load(taskId)
  assert.equal(persisted.phase, 'sku-confirmation')
  assert.equal(persisted.revision, analyzed.revision)
  assert.deepEqual(persisted.requirements, requirements)
  assert.equal(persisted.understanding.model, analyzed.understanding.model)
  assert.equal(persisted.understanding.source, 'native-session')
  assert.deepEqual(persisted.understanding.analyzedSourceHashes, { 'source-image': f.hash })
  assert.equal(persisted.understanding.answersRevision, 0)
  assert.deepEqual(persisted.understandingHistory, [persisted.understanding])
  assertNoLegacyImageCalls(f)
})

test('native questions and answers require an explicit two-call reanalysis and retain trusted provenance', async (t) => {
  const f = await fixture(t)
  const question = {
    code: 'product-type',
    kind: 'product-identity',
    question: '请确认商品类型',
    required: true,
    choices: ['发夹', '其他'],
  }
  const { taskId, revision, candidate } = await prepareTask(f, { questions: [question] })
  const first = await f.call('analyze_agent_products', { taskId, expectedRevision: revision, candidate })
  assert.equal(first.phase, 'analysis')
  assert.equal(first.nextAction, 'ask-agent-user-once')
  assert.equal(first.understanding.answersRevision, 0)
  assert.equal(Object.hasOwn(first, 'categoryProfile'), false)
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(first)))
  assert.deepEqual(first.blockingQuestions, [{
    id: 'understanding-product-type-0',
    code: question.code,
    kind: question.kind,
    question: question.question,
    required: true,
    choices: question.choices,
  }])

  const asked = await f.call('ask_agent_user_once', {
    taskId,
    expectedRevision: first.revision,
    questions: first.blockingQuestions,
  })
  assert.equal(asked.phase, 'awaiting-user')
  assert.equal(asked.userAnswers.length, 1)
  assert.equal(f.asked.length, 1)
  assert.equal(f.asked[0].questions[0].id, first.blockingQuestions[0].id)
  const answered = await f.call('submit_agent_user_answers', {
    taskId,
    expectedRevision: asked.revision,
    answers: { [first.blockingQuestions[0].id]: asked.userAnswers[0].selected[0] },
  })
  assert.equal(answered.phase, 'analysis')
  assert.equal(answered.nextAction, 'reanalyze-product-groups')
  assert.deepEqual(answered.answers, { [first.blockingQuestions[0].id]: '发夹' })
  assert.equal((await f.taskStore.load(taskId)).understandingRevision, 1, 'answers must not auto-reanalyze')

  // Supplying a candidate alone is not authorization to bypass the explicit
  // host-owned reanalysis request step.
  await assert.rejects(
    f.call('analyze_agent_products', { taskId, expectedRevision: answered.revision, candidate }),
    (error) => error?.code === 'invalid-phase' && /explicit host authorization step/.test(error.message),
  )
  assert.equal((await f.taskStore.load(taskId)).revision, answered.revision)

  const requested = await f.call('analyze_agent_products', { taskId, expectedRevision: answered.revision })
  assert.equal(requested.phase, 'analysis')
  assert.equal(requested.nextAction, 'analyze-product-groups')
  assert.equal(requested.revision, answered.revision + 1)
  assert.equal((await f.taskStore.load(taskId)).understandingRevision, 1)

  const resolvedCandidate = {
    ...candidate,
    questions: [],
    facts: [
      ...candidate.facts,
      { key: 'product_identity', value: '发夹', source: 'user', confidence: 'high', evidenceRefs: ['answer:' + first.blockingQuestions[0].id], requiresUserConfirmation: false },
    ],
  }
  const completed = await f.call('analyze_agent_products', {
    taskId,
    expectedRevision: requested.revision,
    candidate: resolvedCandidate,
  })
  assert.equal(completed.phase, 'sku-confirmation')
  assert.equal(completed.understandingRevision, 2)
  assert.equal(completed.understanding.answersRevision, 1)
  assert.equal(completed.understanding.model, 'native-test-provider/native-test-vision')
  assert.equal(completed.understanding.source, 'native-session')
  assert.deepEqual(completed.understanding.requirements, requirements)
  assert.deepEqual(completed.understanding.analyzedSourceHashes, { 'source-image': f.hash })
  assert.equal(completed.productAnalyses[0].facts.some((fact) => fact.key === 'product_identity' && fact.value === '发夹' && fact.source === 'user'), true)

  const persisted = await f.taskStore.load(taskId)
  assert.equal(persisted.revision, completed.revision)
  assert.deepEqual(persisted.understandingHistory.map((entry) => entry.answersRevision), [0, 1])
  assert.deepEqual(persisted.understandingHistory.map((entry) => entry.model), ['native-test-provider/native-test-vision', 'native-test-provider/native-test-vision'])
  assert.equal(persisted.reanalysisRequestedForRevision, undefined, 'completed reanalysis consumes the authorization')
  assert.deepEqual(persisted.answers, { [first.blockingQuestions[0].id]: '发夹' })
  assertNoLegacyImageCalls(f)
})

test('native custom text answer survives explicit two-call reanalysis with exact answer provenance', async (t) => {
  const customAnswer = '发夹（手作款）'
  const f = await fixture(t, {}, {
    answer: (question) => question.id === 'understanding-product-type-0'
      ? { id: question.id, selected: [], custom: customAnswer }
      : { id: question.id, selected: ['发夹'] },
  })
  const question = {
    code: 'product-type',
    kind: 'product-identity',
    question: '请确认商品类型',
    required: true,
    choices: ['发夹', '其他'],
  }
  const { taskId, revision, candidate } = await prepareTask(f, { questions: [question] })
  const first = await f.call('analyze_agent_products', { taskId, expectedRevision: revision, candidate })
  assert.equal(first.phase, 'analysis')
  assert.equal(first.blockingQuestions[0].id, 'understanding-product-type-0')
  assert.deepEqual(first.blockingQuestions[0].choices, ['发夹', '其他'])

  // Reworded question with a model-only extra option is canonicalized for both UI and state.
  const asked = await f.call('ask_agent_user_once', {
    taskId,
    expectedRevision: first.revision,
    questions: [{
      ...first.blockingQuestions[0],
      question: '请确认是发夹吗？',
      choices: ['发夹', '其他', '未知'],
    }],
  })
  assert.equal(asked.phase, 'awaiting-user')
  assert.deepEqual(f.asked[0].questions[0].options.map((option) => option.label), ['发夹', '其他'])
  assert.deepEqual(asked.answersToSubmit, { 'understanding-product-type-0': customAnswer })
  assert.equal(asked.userAnswers[0].custom, customAnswer)
  assert.deepEqual(asked.blockingQuestions[0].choices, ['发夹', '其他'])

  await assert.rejects(f.call('submit_agent_user_answers', {
    taskId,
    expectedRevision: asked.revision,
    answers: { 'understanding-product-type-0': '发夹' },
  }), /must be exactly the value the user provided/)
  const answered = await f.call('submit_agent_user_answers', {
    taskId,
    expectedRevision: asked.revision,
    answers: asked.answersToSubmit,
  })
  assert.equal(answered.phase, 'analysis')
  assert.equal(answered.nextAction, 'reanalyze-product-groups')
  assert.deepEqual(answered.answers, { 'understanding-product-type-0': customAnswer })
  assert.equal((await f.taskStore.load(taskId)).understandingRevision, 1, 'answers must not auto-reanalyze')

  const requested = await f.call('analyze_agent_products', { taskId, expectedRevision: answered.revision })
  assert.equal(requested.phase, 'analysis')
  assert.equal(requested.nextAction, 'analyze-product-groups')
  assert.equal((await f.taskStore.load(taskId)).understandingRevision, 1)
  const resolvedCandidate = {
    ...candidate,
    questions: [],
    facts: [
      ...candidate.facts,
      {
        key: 'product_identity',
        value: customAnswer,
        source: 'user',
        confidence: 'high',
        evidenceRefs: ['answer:' + first.blockingQuestions[0].id],
        requiresUserConfirmation: false,
      },
    ],
  }
  const completed = await f.call('analyze_agent_products', {
    taskId,
    expectedRevision: requested.revision,
    candidate: resolvedCandidate,
  })
  assert.equal(completed.phase, 'sku-confirmation')
  assert.equal(completed.understandingRevision, 2)
  assert.equal(completed.understanding.answersRevision, 1)
  assert.equal(completed.understanding.source, 'native-session')
  assert.equal(completed.understanding.model, 'native-test-provider/native-test-vision')
  assert.equal(completed.productAnalyses[0].facts.some((fact) => fact.key === 'product_identity'
    && fact.value === customAnswer && fact.source === 'user'
    && fact.evidenceRefs.includes('answer:' + first.blockingQuestions[0].id)), true)
  const persisted = await f.taskStore.load(taskId)
  assert.deepEqual(persisted.understandingHistory.map((entry) => entry.answersRevision), [0, 1])
  assert.deepEqual(persisted.answers, { 'understanding-product-type-0': customAnswer })
  assertNoLegacyImageCalls(f)
})

test('stale expectedRevision is rejected before native candidate analysis or state mutation', async (t) => {
  const f = await fixture(t)
  const { taskId, revision, candidate } = await prepareTask(f)
  const analyzed = await f.call('analyze_agent_products', { taskId, expectedRevision: revision, candidate })
  assert.equal(analyzed.phase, 'sku-confirmation')

  await assert.rejects(
    f.call('analyze_agent_products', { taskId, expectedRevision: revision, candidate }),
    /Agent task revision conflict/,
  )
  await assert.rejects(
    f.call('update_agent_requirements', { taskId, expectedRevision: revision, requirements: { ...requirements, audience: '过期修改' } }),
    /Agent task revision conflict/,
  )
  await assert.rejects(
    f.call('get_agent_source_images', { taskId, expectedRevision: revision }),
    (error) => error?.code === 'REVISION_CONFLICT' && /expected .* found/.test(error.message),
  )
  const persisted = await f.taskStore.load(taskId)
  assert.equal(persisted.revision, analyzed.revision)
  assert.equal(persisted.understandingRevision, 1)
  assert.deepEqual(persisted.requirements, requirements)
  assert.equal(f.counters.imageHostPath, 1, 'stale source-image read must fail before resolving attachments')
  assertNoLegacyImageCalls(f)
})
test('same image and requirements in two sessions create independent tasks and each reads only its own verified sources', async (t) => {
  const f = await fixture(t)
  const input = { images: [{ id: 'source-image', attachmentId: f.attachment.attachmentId }] }
  const agentA = { ...f.agent, session: { ...f.agent.session, id: 'native-session-a' } }
  const agentB = { ...f.agent, session: { ...f.agent.session, id: 'native-session-b' } }
  const intake = f.byName.get('intake_agent_images')
  const first = await intake.execute(input, { agent: agentA })
  const second = await intake.execute(input, { agent: agentB })
  assert.equal(first.status, 'created')
  assert.equal(second.status, 'created')
  assert.notEqual(first.taskId, second.taskId)
  const firstState = await f.taskStore.load(first.taskId)
  const secondState = await f.taskStore.load(second.taskId)
  assert.notEqual(firstState.sourceImages[0].path, secondState.sourceImages[0].path)
  assert.deepEqual(await readFile(firstState.sourceImages[0].path), f.bytes)
  assert.deepEqual(await readFile(secondState.sourceImages[0].path), f.bytes)
  const provenanceDirectory = join(f.stateDirectory, 'session-source-provenance')
  assert.equal((await readdir(provenanceDirectory)).filter((name) => name.startsWith(first.taskId + '-')).length, 1)
  assert.equal((await readdir(provenanceDirectory)).filter((name) => name.startsWith(second.taskId + '-')).length, 1)
  const sourceTool = f.byName.get('get_agent_source_images')
  const firstImages = await sourceTool.execute({ taskId: first.taskId, expectedRevision: first.revision }, { agent: agentA })
  const secondImages = await sourceTool.execute({ taskId: second.taskId, expectedRevision: second.revision }, { agent: agentB })
  assert.equal(firstImages.images.length, 1)
  assert.equal(secondImages.images.length, 1)
  await assert.rejects(
    sourceTool.execute({ taskId: first.taskId, expectedRevision: first.revision }, { agent: agentB }),
    (error) => error?.code === 'CONFLICT' && /different session/i.test(error.message),
  )
})

test('deleting one dedicated native task leaves an independent same-image task and its sources unaffected', async (t) => {
  const f = await fixture(t)
  const input = { images: [{ id: 'source-image', attachmentId: f.attachment.attachmentId }] }
  const first = await f.call('intake_agent_images', input)
  const second = await f.call('intake_agent_images', input)
  const deleted = await f.call('delete_agent_task', { taskId: first.taskId, expectedRevision: first.revision })
  assert.equal(deleted.status, 'deleted')
  await assert.rejects(f.taskStore.load(first.taskId), (error) => error?.code === 'task-deleted')
  const persistedSecond = await f.taskStore.load(second.taskId)
  assert.equal(persistedSecond.taskId, second.taskId)
  assert.deepEqual(await readFile(persistedSecond.sourceImages[0].path), f.bytes)
  const sourceTool = f.byName.get('get_agent_source_images')
  const images = await sourceTool.execute({ taskId: second.taskId, expectedRevision: persistedSecond.revision }, { agent: f.agent })
  assert.equal(images.images.length, 1)
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).filter((name) => name.startsWith(second.taskId + '-')).length, 1)
})
test('native intake retries a transient post-commit provenance write failure a bounded number of times', async (t) => {
  let calls = 0
  const { ensureNativeTaskProvenance } = await import('../native-attachment-intake.js')
  const f = await fixture(t, {
    ensureNativeTaskProvenance: async (options) => {
      calls += 1
      if (calls < 3) throw Object.assign(new Error('temporarily busy'), { code: 'EBUSY' })
      return ensureNativeTaskProvenance(options)
    },
  })
  const result = await f.call('intake_agent_images', { images: [{ id: 'source-image', attachmentId: f.attachment.attachmentId }] })
  assert.equal(result.status, 'created')
  assert.equal(calls, 3)
  const proofs = (await readdir(join(f.stateDirectory, 'session-source-provenance'))).filter((name) => name.startsWith(result.taskId + '-'))
  assert.equal(proofs.length, 1)
})
