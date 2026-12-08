import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor } from 'dsh-xxj-design'
import { uploadTaskImages } from '../gui-task-upload.js'

const sharp = createRequire(import.meta.resolve('dsh-xxj-design/package.json'))('sharp')
const storageKey = 'gui-task-upload-test-storage-key-20261204'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'xxj-gui-task-upload-'))
  const stateDirectory = join(directory, 'state')
  await mkdir(stateDirectory)
  const anchor = new MemoryAgentTaskStateAnchor()
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  t.after(async () => { anchor.close?.(); await rm(directory, { recursive: true, force: true }) })
  const bytes = await sharp({ create: { width: 16, height: 12, channels: 3, background: '#FFFFFF' } }).png().toBuffer()
  return { stateDirectory, store, bytes }
}

const upload = (bytes, id = 'image-1') => ({ id, dataBase64: bytes.toString('base64') })

test('task upload verifies bytes, creates a real task and keeps the source in the host state directory', async (t) => {
  const { stateDirectory, store, bytes } = await fixture(t)
  const result = await uploadTaskImages({ stateDirectory, storageKey, taskStore: store, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z' })
  assert.equal(result.status, 'created')
  assert.match(result.state.taskId, /^agent_task_[a-f0-9]{24}$/)
  assert.equal(result.state.phase, 'intake')
  assert.equal(result.state.sourceImages.length, 1)
  assert.equal(result.state.sourceImages[0].id, 'image-1')
  assert.equal(result.state.sourceImages[0].width, 16)
  assert.equal(result.state.sourceImages[0].height, 12)
  assert.ok(result.state.sourceImages[0].path.startsWith(join(stateDirectory, 'gui-uploads')))
  assert.deepEqual(await readFile(result.state.sourceImages[0].path), bytes)
  assert.equal((await store.load(result.state.taskId)).taskId, result.state.taskId)
  const directories = await readdir(join(stateDirectory, 'gui-uploads'))
  assert.equal(directories.length, 1)
  assert.equal((await readdir(join(stateDirectory, 'gui-uploads', directories[0]))).length, 1)
})

test('task upload rejects malformed or unsafe image input before creating files', async (t) => {
  const { stateDirectory, bytes } = await fixture(t)
  const taskStore = { createIfAbsent() { throw new Error('must not be called') }, load() { throw new Error('must not be called') } }
  const cases = [
    [{ images: [upload(bytes), upload(bytes)] }, /IDs must be unique/],
    [{ images: [{ id: 'image-1', dataBase64: '%%%' }] }, /canonical base64/],
    [{ images: [upload(Buffer.from('not an image'))] }, /Unsupported image format/],
    [{ images: Array.from({ length: 13 }, (_, index) => upload(bytes, 'image-' + index)) }, /At most 12/],
    [{ images: [upload(Buffer.alloc(8 * 1024 * 1024 + 1))] }, /between 1 byte and 8 MiB/],
    [{ images: [upload(bytes)], path: 'C:/outside.png' }, /Unknown task creation field/],
  ]
  for (const [input, expected] of cases) {
    await assert.rejects(() => uploadTaskImages({ stateDirectory, storageKey, taskStore, input }), expected)
  }
  await assert.rejects(() => readdir(join(stateDirectory, 'gui-uploads')), { code: 'ENOENT' })
})

test('task upload removes its binding when binding initialization fails and preserves the primary error', async (t) => {
  const { stateDirectory, store, bytes } = await fixture(t)
  const primary = new Error('injected binding write failure')
  const cleanup = new Error('injected binding close failure')
  const openFile = async (path, flags, mode) => {
    const handle = await open(path, flags, mode)
    if (!String(path).includes('.gui-upload-binding-')) return handle
    return {
      stat: () => handle.stat(),
      writeFile: async () => { throw primary },
      close: async () => { await handle.close(); throw cleanup },
    }
  }
  await assert.rejects(() => uploadTaskImages({ stateDirectory, storageKey, taskStore: store, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z', openFile }), (error) => error === primary && error.cleanupError === cleanup)
  assert.deepEqual(await readdir(join(stateDirectory, 'gui-uploads')), [])
})

test('task upload preserves source bytes when task creation was attempted but commit fails', async (t) => {
  const { stateDirectory, bytes } = await fixture(t)
  const primary = new Error('injected createIfAbsent failure')
  const taskStore = { createIfAbsent: async () => { throw primary }, load: async () => { throw new Error('must not load') } }
  await assert.rejects(() => uploadTaskImages({ stateDirectory, storageKey, taskStore, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z' }), (error) => error === primary)
  const directories = await readdir(join(stateDirectory, 'gui-uploads'))
  assert.equal(directories.length, 1)
  const files = await readdir(join(stateDirectory, 'gui-uploads', directories[0]))
  assert.equal(files.length, 1)
  assert.deepEqual(await readFile(join(stateDirectory, 'gui-uploads', directories[0], files[0])), bytes)
})
