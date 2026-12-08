import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { createAgentIntakeTools } from '../src/tools/agentIntake.ts'
import { TOOL_NAMES } from '../src/tools/index.ts'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from '../src/agent/taskStateStore.ts'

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
  const existing = await tools.intakeAgentImages.execute({
    images: [{ id: 'image-a', path: sourceA }, { id: 'image-b', path: sourceB }],
  })
  assert.equal(existing.status, 'exists')
  assert.equal(existing.taskId, intake.taskId)
  assert.equal(existing.revision, 0)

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

test('concurrent intake with different host clocks creates one task idempotently', async () => {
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

  assert.deepEqual([first.status, second.status].sort(), ['created', 'exists'])
  assert.equal(first.taskId, second.taskId)
  assert.equal(first.revision, 0)
  assert.equal(second.revision, 0)
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  const restored = await store.load(first.taskId)
  assert.equal(restored.revision, 0)
})

test('host intake requires at least one allowed source root', () => {
  assert.throws(() => createAgentIntakeTools({
    stateDirectory: join(fixtureDir, 'no-root-state'),
    storageKey,
    anchor: new MemoryAgentTaskStateAnchor(),
    allowedSourceRoots: [],
  }), /At least one allowed source root is required/)
})
