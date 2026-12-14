import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FileAgentTaskStateAnchor,
  FileAgentTaskStateStore,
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
