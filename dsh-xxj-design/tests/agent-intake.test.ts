import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import sharp from 'sharp'
import {
  createAgentTaskFromImages,
  groupAgentProducts,
  groupAgentProductsWithSemanticGrouper,
  intakeAgentImages,
  type SemanticProductGroupInput,
} from '../src/agent/intake.ts'
import {
  createAgentTaskStateFromVerifiedSourceImages,
  getNextAgentTaskAction,
  restoreAgentTaskState,
  type AgentTaskState,
  type VerifiedAgentSourceImages,
} from '../src/agent/interaction.ts'
import { sha256 } from '../src/core/hash.ts'

const fixtureDir = mkdtempSync(join(tmpdir(), 'dsh-agent-intake-'))
const storageKey = 'intake-test-storage-key-at-least-32-characters'
const now = '2026-12-02T09:00:00.000Z'
after(() => rmSync(fixtureDir, { recursive: true, force: true }))

async function image(id: string, width = 2, height = 3) {
  const path = join(fixtureDir, id + '.png')
  const bytes = await sharp({ create: { width, height, channels: 3, background: '#d8c3a5' } }).png().toBuffer()
  const { writeFile } = await import('node:fs/promises')
  await writeFile(path, bytes)
  return { id, path, hash: sha256(bytes), width, height }
}

function partitions(): SemanticProductGroupInput[] {
  return [
    { productId: 'product-b', sourceImageIds: ['image-c'], primaryImageId: 'image-c' },
    { productId: 'product-a', sourceImageIds: ['image-b', 'image-a'], primaryImageId: 'image-a' },
  ]
}

test('intake verifies real files, canonicalizes paths and computes evidence', async () => {
  const first = await image('first', 3, 5)
  const second = await image('second', 7, 11)
  const verified = await intakeAgentImages([
    { id: 'image-a', path: first.path },
    { id: 'image-b', path: second.path },
  ])

  assert.equal(verified.length, 2)
  assert.deepEqual(verified[0], {
    id: 'image-a', path: resolve(first.path), hash: first.hash, width: 3, height: 5,
  })
  assert.deepEqual(verified[1], {
    id: 'image-b', path: resolve(second.path), hash: second.hash, width: 7, height: 11,
  })
  assert.ok(Object.isFrozen(verified))
  assert.ok(Object.isFrozen(verified[0]))
})

test('intake rejects empty input, duplicate identities, duplicate paths and missing files', async () => {
  const first = await image('duplicate-path')
  await assert.rejects(intakeAgentImages([]))
  await assert.rejects(
    intakeAgentImages([{ id: 'same', path: first.path }, { id: 'same', path: first.path }]),
    /Source image IDs must be unique/,
  )
  await assert.rejects(
    intakeAgentImages([{ id: 'one', path: first.path }, { id: 'two', path: first.path }]),
    /Source image paths must be unique/,
  )
  await assert.rejects(
    intakeAgentImages([{ id: 'missing', path: join(fixtureDir, 'missing.png') }]),
    /ENOENT/,
  )
})

test('create from images and semantic grouping produce a complete deterministic partition', async () => {
  const first = await image('image-a')
  const second = await image('image-b', 4, 6)
  const third = await image('image-c', 8, 9)
  const state = await createAgentTaskFromImages({
    images: [first, second, third].map(({ id, path }) => ({ id, path })),
    now,
    storageKey,
  })
  assert.equal(state.phase, 'intake')
  assert.equal(state.sourceImages.length, 3)
  assert.equal(state.sourceImages[0]?.hash, first.hash)
  assert.ok(state.stateSignature)
  assert.equal(getNextAgentTaskAction(state), 'group-source-images')

  const grouped = groupAgentProducts(state, partitions(), '2026-12-02T09:01:00.000Z', { storageKey })
  assert.equal(grouped.phase, 'analysis')
  assert.equal(grouped.revision, 1)
  assert.deepEqual(grouped.groups.map((group) => group.productId), ['product-a', 'product-b'])
  assert.deepEqual(grouped.groups[0]?.sourceImageIds, ['image-a', 'image-b'])
  assert.ok(grouped.groups.every((group) => group.id.startsWith('product_group_')))
  assert.ok(grouped.stateSignature)
  assert.equal(getNextAgentTaskAction(grouped), 'update-agent-requirements')

  const reordered = await createAgentTaskFromImages({
    images: [third, second, first].map(({ id, path }) => ({ id, path })),
    now,
  })
  const groupedAgain = groupAgentProducts(reordered, partitions().reverse(), '2026-12-02T09:01:00.000Z')
  assert.deepEqual(groupedAgain.groups, grouped.groups)
})

test('creating from the same images twice yields fresh signed task instances', async () => {
  const first = await image('instance-a', 5, 7)
  const input = {
    images: [{ id: 'image-a', path: first.path }],
    now,
    storageKey,
  }
  const one = await createAgentTaskFromImages(input)
  const two = await createAgentTaskFromImages(input)
  assert.match(one.taskId, /^agent_task_[a-f0-9]{24}$/)
  assert.match(two.taskId, /^agent_task_[a-f0-9]{24}$/)
  assert.notEqual(one.taskId, two.taskId)
  assert.deepEqual(one.sourceImages, two.sourceImages)
  assert.equal(one.sourceImages[0]?.hash, first.hash)
  assert.ok(one.stateSignature)
  assert.ok(two.stateSignature)

  const restored = await restoreAgentTaskState(JSON.parse(JSON.stringify(one)), { storageKey, minimumRevision: 0 })
  assert.equal(restored.taskId, one.taskId)
  assert.equal(restored.sourceImages[0]?.hash, first.hash)
  assert.equal(restored.revision, 0)
})

test('grouping rejects unknown, duplicated, omitted and invalid primary image references', async () => {
  const first = await image('partition-a')
  const second = await image('partition-b')
  const state = await createAgentTaskFromImages({
    images: [{ id: 'image-a', path: first.path }, { id: 'image-b', path: second.path }],
    now,
  })

  assert.throws(() => groupAgentProducts(state, [
    { productId: 'product-a', sourceImageIds: ['image-a', 'unknown'], primaryImageId: 'image-a' },
  ]), /unknown source image/)
  assert.throws(() => groupAgentProducts(state, [
    { productId: 'product-a', sourceImageIds: ['image-a'], primaryImageId: 'image-a' },
    { productId: 'product-b', sourceImageIds: ['image-a'], primaryImageId: 'image-a' },
  ]), /exactly one product group/)
  assert.throws(() => groupAgentProducts(state, [
    { productId: 'product-a', sourceImageIds: ['image-a'], primaryImageId: 'image-a' },
  ]), /cover every source image/)
  assert.throws(() => groupAgentProducts(state, [
    { productId: 'product-a', sourceImageIds: ['image-a'], primaryImageId: 'image-b' },
    { productId: 'product-b', sourceImageIds: ['image-b'], primaryImageId: 'image-b' },
  ]), /Primary image must belong/)
  assert.throws(() => groupAgentProducts(state, [
    { productId: 'product-a', sourceImageIds: ['image-a'], primaryImageId: 'image-a' },
    { productId: 'product-a', sourceImageIds: ['image-b'], primaryImageId: 'image-b' },
  ]), /Product IDs must be unique/)
})

test('signed intake cannot be grouped without its storage key', async () => {
  const first = await image('signed-a')
  const second = await image('signed-b')
  const state = await createAgentTaskFromImages({
    images: [{ id: 'image-a', path: first.path }, { id: 'image-b', path: second.path }],
    now,
    storageKey,
  })
  const groups = [
    { productId: 'product-a', sourceImageIds: ['image-a'], primaryImageId: 'image-a' },
    { productId: 'product-b', sourceImageIds: ['image-b'], primaryImageId: 'image-b' },
  ]
  assert.throws(() => groupAgentProducts(state, groups, now), /requires a storage key/)
  const grouped = groupAgentProducts(state, groups, now, { storageKey })
  assert.equal(grouped.phase, 'analysis')
  assert.ok(grouped.stateSignature)
})

test('semantic grouper receives frozen verified evidence and its output is validated', async () => {
  const first = await image('semantic-a')
  const second = await image('semantic-b')
  const state = await createAgentTaskFromImages({
    images: [{ id: 'image-a', path: first.path }, { id: 'image-b', path: second.path }],
    now,
  })
  let observedTaskId = ''
  const grouped = await groupAgentProductsWithSemanticGrouper(state, async (context) => {
    observedTaskId = context.taskId
    assert.equal(context.sourceImages.length, 2)
    assert.ok(Object.isFrozen(context))
    assert.ok(Object.isFrozen(context.sourceImages))
    assert.ok(Object.isFrozen(context.sourceImages[0]))
    return [
      { productId: 'product-a', sourceImageIds: ['image-a'], primaryImageId: 'image-a' },
      { productId: 'product-b', sourceImageIds: ['image-b'], primaryImageId: 'image-b' },
    ]
  }, '2026-12-02T09:02:00.000Z')
  assert.equal(observedTaskId, state.taskId)
  assert.equal(grouped.phase, 'analysis')

  await assert.rejects(groupAgentProductsWithSemanticGrouper(state, async () => [
    { productId: 'product-a', sourceImageIds: ['image-a'], primaryImageId: 'image-a' },
  ]), /cover every source image/)
})

test('grouping rejects serialized states without the private trusted-state brand', async () => {
  const first = await image('untrusted-a')
  const state = await createAgentTaskFromImages({ images: [{ id: 'image-a', path: first.path }], now })
  const untrusted = JSON.parse(JSON.stringify(state)) as AgentTaskState
  assert.throws(() => groupAgentProducts(untrusted, [
    { productId: 'product-a', sourceImageIds: ['image-a'], primaryImageId: 'image-a' },
  ]), /trusted API/)
})

test('verified-source task creation rejects unbranded image arrays', async () => {
  const first = await image('unbranded-source')
  assert.throws(() => createAgentTaskStateFromVerifiedSourceImages({
    sourceImages: [first] as unknown as VerifiedAgentSourceImages,
    now,
  }), /Source images must be verified against real image files/)
})
