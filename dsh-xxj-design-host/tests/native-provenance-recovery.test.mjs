import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  loadNativeImageReference,
  saveNativeImageProvenance,
} from '../native-attachment-intake.js'
import { createNativeSessionSourceImageTools } from '../native-session-tools.js'

const sharp = createRequire(join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'dsh-xxj-design', 'package.json'))('sharp')
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const taskId = 'agent_task_' + 'a'.repeat(24)

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'native-provenance-recovery-'))
  const stateDirectory = join(root, 'state')
  await mkdir(stateDirectory)
  t.after(() => rm(root, { recursive: true, force: true }))
  const bytes = await sharp({ create: { width: 8, height: 6, channels: 3, background: '#123456' } }).png().toBuffer()
  const hash = sha256(bytes)
  const reference = (id, overrides = {}) => ({
    id,
    attachmentId: 'sha256:' + hash,
    sourceHash: hash,
    mediaType: 'image/png',
    bytes: bytes.length,
    width: 8,
    height: 6,
    ...overrides,
  })
  return { root, stateDirectory, bytes, hash, reference }
}

test('provenance retries are idempotent and can recover a task with missing or partial proof', async (t) => {
  const f = await fixture(t)
  const firstRef = f.reference('source-one')
  const secondRef = f.reference('source-two', { sourceHash: 'b'.repeat(64), attachmentId: 'sha256:' + 'b'.repeat(64) })
  const firstPath = await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [firstRef] })
  const retryPath = await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [firstRef] })
  assert.equal(retryPath, firstPath, 'an exact retry should reuse the existing proof')

  await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [secondRef] })
  const partialProofRetry = await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [firstRef, secondRef] })
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).includes(basename(partialProofRetry)), true)
  assert.equal((await readdir(join(f.stateDirectory, 'session-source-provenance'))).length, 2, 'a complete retry must reuse references already distributed across partial proofs')
  assert.deepEqual(await loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId, sourceHash: f.hash }), {
    attachmentId: firstRef.attachmentId,
    sha256: firstRef.sourceHash,
    mediaType: firstRef.mediaType,
    bytes: firstRef.bytes,
    width: firstRef.width,
    height: firstRef.height,
  })
  assert.deepEqual(await loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId, sourceHash: secondRef.sourceHash }), {
    attachmentId: secondRef.attachmentId,
    sha256: secondRef.sourceHash,
    mediaType: secondRef.mediaType,
    bytes: secondRef.bytes,
    width: secondRef.width,
    height: secondRef.height,
  })
})

test('same-hash duplicate source ids are accepted only when their verified metadata agrees', async (t) => {
  const f = await fixture(t)
  const first = f.reference('source-one')
  const duplicate = f.reference('source-two')
  await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [first, duplicate] })
  assert.deepEqual(await loadNativeImageReference({ stateDirectory: f.stateDirectory, taskId, sourceHash: f.hash }), {
    attachmentId: first.attachmentId,
    sha256: first.sourceHash,
    mediaType: first.mediaType,
    bytes: first.bytes,
    width: first.width,
    height: first.height,
  })
  await assert.rejects(
    saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [f.reference('source-three', { width: 9 })] }),
    { code: 'CONFLICT' },
  )
})

test('task provenance rejects another session and the source-image tool checks current session identity', async (t) => {
  const f = await fixture(t)
  const ref = f.reference('source-one')
  await saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-a', references: [ref] })
  await assert.rejects(
    saveNativeImageProvenance({ stateDirectory: f.stateDirectory, taskId, sessionId: 'session-b', references: [ref] }),
    { code: 'CONFLICT' },
  )

  const store = { async load() { return { taskId, revision: 2, phase: 'analysis', sourceImages: [{ id: ref.id, hash: ref.sourceHash }] } } }
  const attachments = { async imageHostPath() { throw new Error('wrong session must be rejected before attachment resolution') } }
  const tool = createNativeSessionSourceImageTools({ store, stateDirectory: f.stateDirectory, attachments }).getAgentSourceImages
  await assert.rejects(
    tool.execute({ taskId, expectedRevision: 2 }, { agent: { session: { id: 'session-b' } } }),
    { code: 'CONFLICT' },
  )
})
