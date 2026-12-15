import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { createAgentIntakeTools } from '../src/tools/agentIntake.ts'
import { TOOL_NAMES } from '../src/tools/index.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor, type AgentTaskStateAnchorRecord } from '../src/agent/taskStateStore.ts'
import { AGENT_TASK_SCHEMA_VERSION } from '../src/agent/interaction.ts'
import { sha256 } from '../src/core/hash.ts'

const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-agent-intake-tools-'))
const storageKey = 'host-closed-storage-key-at-least-32-characters'
after(() => rmSync(fixtureDir, { recursive: true, force: true }))

test('configured host tools keep persistence secrets out of JSON and preserve the legacy registry', async () => {
  const sourceA = join(fixtureDir, 'source-a.png')
  const sourceB = join(fixtureDir, 'source-b.png')
  await sharp({ create: { width: 3, height: 4, channels: 3, background: '#ffffff' } }).png().toFile(sourceA)
  await sharp({ create: { width: 5, height: 6, channels: 3, background: '#eeeeee' } }).png().toFile(sourceB)

  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, 'state')
  let clock = '2026-12-02T10:00:00.000Z'
  const tools = createAgentIntakeTools({ stateDirectory, storageKey, anchor, allowedSourceRoots: [fixtureDir], now: () => clock })
  assert.deepEqual([tools.intakeAgentImages.name, tools.groupAgentImages.name], ['intake_agent_images', 'group_agent_images'])
  assert.equal(tools.intakeAgentImages.sideEffects, 'local-write')
  assert.equal(tools.groupAgentImages.sideEffects, 'local-write')
  assert.equal(TOOL_NAMES.length, 13)
  assert.equal(TOOL_NAMES.includes('intake_agent_images'), false)
  assert.equal(JSON.stringify(tools).includes(storageKey), false)
  assert.equal(JSON.stringify(tools).includes(stateDirectory), false)

  const intake = await tools.intakeAgentImages.execute({
    images: [{ id: 'image-a', path: sourceA }, { id: 'image-b', path: sourceB }],
  })
  assert.equal(intake.phase, 'intake')
  assert.equal(intake.status, 'created')
  assert.equal(intake.revision, 0)
  assert.equal(intake.nextAction, 'group-source-images')
  assert.equal(intake.sourceImages.length, 2)

  clock = '2026-12-02T10:00:01.000Z'
  const secondIntake = await tools.intakeAgentImages.execute({
    images: [{ id: 'image-a', path: sourceA }, { id: 'image-b', path: sourceB }],
  })
  assert.equal(secondIntake.status, 'created')
  assert.notEqual(secondIntake.taskId, intake.taskId)
  assert.match(secondIntake.taskId, /^agent_task_[a-f0-9]{24}$/)
  assert.equal(secondIntake.revision, 0)

  const unexpectedGroupInput = {
    taskId: intake.taskId,
    expectedRevision: 1,
    groups: [
      { productId: 'product-a', sourceImageIds: ['image-a'], primaryImageId: 'image-a' },
      { productId: 'product-b', sourceImageIds: ['image-b'], primaryImageId: 'image-b' },
    ],
    now: '2000-01-01T00:00:00.000Z',
    storageKey: 'model-controlled-key',
    stateDirectory: join(fixtureDir, 'model-controlled-state'),
  }
  await assert.rejects(tools.groupAgentImages.execute(unexpectedGroupInput), /Unrecognized key/)

  const groups = [
    { productId: 'product-a', sourceImageIds: ['image-a'], primaryImageId: 'image-a' },
    { productId: 'product-b', sourceImageIds: ['image-b'], primaryImageId: 'image-b' },
  ]
  await assert.rejects(tools.groupAgentImages.execute({
    taskId: intake.taskId,
    expectedRevision: 1,
    groups,
  }), /revision conflict: expected 1, found 0/)

  clock = '2026-12-02T10:01:00.000Z'
  const grouped = await tools.groupAgentImages.execute({
    taskId: intake.taskId,
    expectedRevision: 0,
    groups,
  })
  assert.equal(grouped.phase, 'analysis')
  assert.equal(grouped.revision, 1)
  assert.equal(grouped.nextAction, 'update-agent-requirements')
  assert.equal(grouped.groups.length, 2)

  const coldStore = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  const restored = await coldStore.load(intake.taskId)
  assert.equal(restored.phase, 'analysis')
  assert.equal(restored.revision, 1)
  assert.deepEqual(restored.groups, grouped.groups)
  const untouched = await coldStore.load(secondIntake.taskId)
  assert.equal(untouched.phase, 'intake')
  assert.equal(untouched.revision, 0)
  assert.deepEqual(untouched.groups, [])

  await assert.rejects(tools.groupAgentImages.execute({
    taskId: intake.taskId,
    expectedRevision: 0,
    groups,
  }), /revision conflict: expected 0, found 1/)
})

test('host intake rejects source paths outside the configured roots before writing', async (t) => {
  const outsideDir = mkdtempSync(join(tmpdir(), 'dsh-agent-intake-outside-'))
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }))
  const outside = join(outsideDir, 'outside.png')
  await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toFile(outside)
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, 'outside-state')
  const tools = createAgentIntakeTools({ stateDirectory, storageKey, anchor, allowedSourceRoots: [fixtureDir] })

  await assert.rejects(tools.intakeAgentImages.execute({ images: [{ id: 'outside', path: outside }] }), /outside the allowed source roots/)
  const linkedOutsideDir = join(fixtureDir, 'linked-outside')
  symlinkSync(outsideDir, linkedOutsideDir, 'junction')
  const linkedOutside = join(linkedOutsideDir, 'outside.png')
  await assert.rejects(tools.intakeAgentImages.execute({ images: [{ id: 'linked-outside', path: linkedOutside }] }), /outside the allowed source roots/)
  assert.equal(await anchor.get('agent_task_000000000000000000000000'), undefined)
  assert.equal(existsSync(stateDirectory), false)
})

test('concurrent intake with different host clocks creates independent tasks', async () => {
  const source = join(fixtureDir, 'concurrent-source.png')
  await sharp({ create: { width: 4, height: 4, channels: 3, background: '#cccccc' } }).png().toFile(source)
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, 'concurrent-state')
  let clockCalls = 0
  const tools = createAgentIntakeTools({
    stateDirectory,
    storageKey,
    anchor,
    allowedSourceRoots: [fixtureDir],
    now: () => ++clockCalls === 1 ? '2026-12-02T11:00:00.000Z' : '2026-12-02T11:00:01.000Z',
  })
  const input = { images: [{ id: 'image-a', path: source }] }

  const [first, second] = await Promise.all([
    tools.intakeAgentImages.execute(input),
    tools.intakeAgentImages.execute(input),
  ])

  assert.deepEqual([first.status, second.status], ['created', 'created'])
  assert.notEqual(first.taskId, second.taskId)
  assert.match(first.taskId, /^agent_task_[a-f0-9]{24}$/)
  assert.match(second.taskId, /^agent_task_[a-f0-9]{24}$/)
  assert.equal(first.revision, 0)
  assert.equal(second.revision, 0)
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  const restoredFirst = await store.load(first.taskId)
  const restoredSecond = await store.load(second.taskId)
  assert.equal(restoredFirst.taskId, first.taskId)
  assert.equal(restoredSecond.taskId, second.taskId)
  assert.equal(restoredFirst.revision, 0)
  assert.equal(restoredSecond.revision, 0)
})

test('sequential same-image same-requirements intake creates independent tasks', async () => {
  const source = join(fixtureDir, 'independent-source.png')
  await sharp({ create: { width: 6, height: 5, channels: 3, background: '#dddddd' } }).png().toFile(source)
  const anchor = new MemoryAgentTaskStateAnchor()
  const stateDirectory = join(fixtureDir, 'independent-state')
  const tools = createAgentIntakeTools({
    stateDirectory,
    storageKey,
    anchor,
    allowedSourceRoots: [fixtureDir],
    now: () => '2026-12-02T12:00:00.000Z',
  })
  const input = { images: [{ id: 'image-a', path: source }] }
  const requirements = {
    platform: 'taobao',
    audience: '年轻女性',
    brandTone: '清新',
    scenes: ['日常'],
    priceBand: '50-100',
    intendedUse: '日常佩戴',
    restrictions: [],
    authorization: { cloudProcessing: false, budgetCny: 0, privacyAcknowledged: true },
    assumptions: [],
  }
  const groups = [{ productId: 'product-a', sourceImageIds: ['image-a'], primaryImageId: 'image-a' }]

  const first = await tools.intakeAgentImages.execute(input)
  const second = await tools.intakeAgentImages.execute(input)
  assert.equal(first.status, 'created')
  assert.equal(second.status, 'created')
  assert.notEqual(first.taskId, second.taskId)
  assert.deepEqual(first.sourceImages, second.sourceImages)

  const groupedFirst = await tools.groupAgentImages.execute({
    taskId: first.taskId,
    expectedRevision: first.revision,
    groups,
    requirements,
  })
  assert.equal(groupedFirst.phase, 'analysis')
  assert.equal(groupedFirst.revision, 2)

  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  const firstState = await store.load(first.taskId)
  const secondState = await store.load(second.taskId)
  assert.equal(firstState.revision, groupedFirst.revision)
  assert.equal(firstState.phase, 'analysis')
  assert.deepEqual(firstState.requirements, requirements)
  assert.equal(secondState.revision, 0)
  assert.equal(secondState.phase, 'intake')
  assert.equal(secondState.requirements, undefined)
  assert.deepEqual(secondState.groups, [])

  const groupedSecond = await tools.groupAgentImages.execute({
    taskId: second.taskId,
    expectedRevision: second.revision,
    groups,
    requirements,
  })
  assert.equal(groupedSecond.phase, 'analysis')
  assert.equal(groupedSecond.revision, 2)
  const firstAfter = await store.load(first.taskId)
  assert.equal(firstAfter.revision, groupedFirst.revision)
  assert.equal(firstAfter.revision, groupedSecond.revision)
})

test('intake retries a random task ID collision without loading the historical task', async () => {
  const source = join(fixtureDir, 'collision-source.png')
  await sharp({ create: { width: 3, height: 3, channels: 3, background: '#bbbbbb' } }).png().toFile(source)
  class SingleCollisionAnchor extends MemoryAgentTaskStateAnchor {
    collidedTaskId: string | undefined
    override async get(taskId: string): Promise<AgentTaskStateAnchorRecord | undefined> {
      if (this.collidedTaskId === undefined) {
        this.collidedTaskId = taskId
        return Object.freeze({
          schemaVersion: AGENT_TASK_SCHEMA_VERSION,
          taskId,
          revision: 0,
          stateHash: sha256('historical task that must not be loaded: ' + taskId),
        })
      }
      return super.get(taskId)
    }
  }
  const anchor = new SingleCollisionAnchor()
  const stateDirectory = join(fixtureDir, 'collision-state')
  const tools = createAgentIntakeTools({ stateDirectory, storageKey, anchor, allowedSourceRoots: [fixtureDir] })
  const created = await tools.intakeAgentImages.execute({ images: [{ id: 'image-a', path: source }] })
  assert.equal(created.status, 'created')
  assert.ok(anchor.collidedTaskId)
  assert.notEqual(created.taskId, anchor.collidedTaskId)
  assert.equal(await anchor.get(anchor.collidedTaskId), undefined)
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  assert.equal((await store.load(created.taskId)).revision, 0)
})

test('intake reports an explicit error when task ID collisions persist', async () => {
  const source = join(fixtureDir, 'persistent-collision-source.png')
  await sharp({ create: { width: 3, height: 3, channels: 3, background: '#aaaaaa' } }).png().toFile(source)
  class AlwaysExistingAnchor extends MemoryAgentTaskStateAnchor {
    readonly requestedTaskIds: string[] = []
    override async get(taskId: string): Promise<AgentTaskStateAnchorRecord | undefined> {
      this.requestedTaskIds.push(taskId)
      return Object.freeze({
        schemaVersion: AGENT_TASK_SCHEMA_VERSION,
        taskId,
        revision: 0,
        stateHash: sha256('persisting historical task: ' + taskId),
      })
    }
  }
  const anchor = new AlwaysExistingAnchor()
  const tools = createAgentIntakeTools({
    stateDirectory: join(fixtureDir, 'persistent-collision-state'),
    storageKey,
    anchor,
    allowedSourceRoots: [fixtureDir],
  })
  await assert.rejects(
    tools.intakeAgentImages.execute({ images: [{ id: 'image-a', path: source }] }),
    /Agent task ID collision/,
  )
  assert.ok(anchor.requestedTaskIds.length > 1)
  assert.equal(new Set(anchor.requestedTaskIds).size, anchor.requestedTaskIds.length)
  assert.ok(anchor.requestedTaskIds.every((taskId) => /^agent_task_[a-f0-9]{24}$/.test(taskId)))
})

test('host intake requires at least one allowed source root', () => {
  assert.throws(() => createAgentIntakeTools({
    stateDirectory: join(fixtureDir, 'no-root-state'),
    storageKey,
    anchor: new MemoryAgentTaskStateAnchor(),
    allowedSourceRoots: [],
  }), /At least one allowed source root is required/)
})
