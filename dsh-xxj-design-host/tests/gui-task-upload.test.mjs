import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { FileAgentTaskStateStore, MemoryAgentTaskStateAnchor, createAgentTaskFromImages } from 'dsh-xxj-design'
import { GUI_TASK_CREATE_MAX_ATTEMPTS, uploadTaskImages } from '../gui-task-upload.js'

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

test('consecutive uploads of the same image always create independent tasks', async (t) => {
  const { stateDirectory, store, bytes } = await fixture(t)
  const first = await uploadTaskImages({ stateDirectory, storageKey, taskStore: store, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z' })
  const second = await uploadTaskImages({ stateDirectory, storageKey, taskStore: store, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z' })
  assert.equal(first.status, 'created')
  assert.equal(second.status, 'created')
  assert.notEqual(first.state.taskId, second.state.taskId)
  assert.equal(first.state.revision, 0)
  assert.equal(second.state.revision, 0)
  assert.notEqual(first.state.sourceImages[0].path, second.state.sourceImages[0].path)
  assert.deepEqual(await readFile(first.state.sourceImages[0].path), bytes)
  assert.deepEqual(await readFile(second.state.sourceImages[0].path), bytes)
  assert.equal((await store.load(first.state.taskId)).sourceImages[0].path, first.state.sourceImages[0].path)
  assert.equal((await store.load(second.state.taskId)).sourceImages[0].path, second.state.sourceImages[0].path)
  assert.equal((await readdir(join(stateDirectory, 'gui-uploads'))).length, 2)
})

test('concurrent uploads of the same image always create independent tasks', async (t) => {
  const { stateDirectory, store, bytes } = await fixture(t)
  const [first, second] = await Promise.all([
    uploadTaskImages({ stateDirectory, storageKey, taskStore: store, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z' }),
    uploadTaskImages({ stateDirectory, storageKey, taskStore: store, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z' }),
  ])
  assert.deepEqual([first.status, second.status], ['created', 'created'])
  assert.notEqual(first.state.taskId, second.state.taskId)
  assert.notEqual(first.state.sourceImages[0].path, second.state.sourceImages[0].path)
  assert.equal((await store.load(first.state.taskId)).taskId, first.state.taskId)
  assert.equal((await store.load(second.state.taskId)).taskId, second.state.taskId)
  assert.equal((await readdir(join(stateDirectory, 'gui-uploads'))).length, 2)
})

test('a task ID collision retries with a fresh task and never loads historical state', async (t) => {
  const { stateDirectory, store, bytes } = await fixture(t)
  const createdTaskIds = []
  let collisions = 1
  const createTask = async (input) => {
    const state = await createAgentTaskFromImages(input)
    createdTaskIds.push(state.taskId)
    return state
  }
  const taskStore = {
    async createIfAbsent(state) {
      if (collisions > 0) {
        collisions -= 1
        return 'exists'
      }
      return store.createIfAbsent(state)
    },
    load() { throw new Error('historical task must never be loaded on collision') },
  }
  const result = await uploadTaskImages({ stateDirectory, storageKey, taskStore, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z', createTask })
  assert.equal(result.status, 'created')
  assert.equal(createdTaskIds.length, 2)
  assert.notEqual(createdTaskIds[0], createdTaskIds[1])
  assert.equal(result.state.taskId, createdTaskIds[1])
  assert.equal((await store.load(result.state.taskId)).taskId, createdTaskIds[1])
  await assert.rejects(() => store.load(createdTaskIds[0]), /high-water anchor|does not exist/)
})

test('a failed creation after a collision cleans the upload directory without leaking', async (t) => {
  const { stateDirectory, bytes } = await fixture(t)
  const primary = new Error('second creation failed')
  const taskIds = ['agent_task_' + '1'.repeat(24), 'agent_task_' + '2'.repeat(24)]
  let attempt = 0
  const createTask = async () => {
    attempt += 1
    if (attempt > 2) throw new Error('unexpected extra attempt')
    if (attempt === 2) throw primary
    return { taskId: taskIds[0], revision: 0 }
  }
  const taskStore = {
    async createIfAbsent() { return 'exists' },
    load() { throw new Error('historical task must never be loaded') },
  }
  await assert.rejects(
    () => uploadTaskImages({ stateDirectory, storageKey, taskStore, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z', createTask }),
    (error) => error === primary,
  )
  assert.equal(attempt, 2)
  assert.deepEqual(await readdir(join(stateDirectory, 'gui-uploads')), [])
})

test('upload cleanup preserves a replaced upload directory and reports the identity conflict', async (t) => {
  const { stateDirectory, bytes } = await fixture(t)
  const primary = new Error('second creation failed after directory replacement')
  let attempt = 0
  let replacementDirectory
  const createTask = async ({ images }) => {
    attempt += 1
    if (attempt === 1) return { taskId: 'agent_task_' + '1'.repeat(24), revision: 0 }
    const uploadDirectory = dirname(images[0].path)
    await rename(uploadDirectory, uploadDirectory + '-original')
    await mkdir(uploadDirectory)
    replacementDirectory = uploadDirectory
    await writeFile(join(uploadDirectory, 'replacement.txt'), 'not ours')
    throw primary
  }
  const taskStore = {
    async createIfAbsent() { return 'exists' },
    load() { throw new Error('historical task must never be loaded') },
  }
  await assert.rejects(
    () => uploadTaskImages({ stateDirectory, storageKey, taskStore, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z', createTask }),
    (error) => error === primary && error.cleanupError?.code === 'CONFLICT',
  )
  assert.equal(await readFile(join(replacementDirectory, 'replacement.txt'), 'utf8'), 'not ours')
  const entries = await readdir(join(stateDirectory, 'gui-uploads'))
  assert.equal(entries.some((name) => name.endsWith('-original')), true)
})

test('upload cleanup continues checking the original directory after removing a matching quarantine leftover', async (t) => {
  const { stateDirectory, bytes } = await fixture(t)
  const primary = new Error('interrupted with replacement directory after quarantine')
  let replacementDirectory
  const createTask = async ({ images }) => {
    const uploadDirectory = dirname(images[0].path)
    const quarantineDirectory = join(dirname(uploadDirectory), '.gui-cleanup-' + createHash('sha256').update(resolve(uploadDirectory)).digest('hex').slice(0, 32))
    await rename(uploadDirectory, quarantineDirectory)
    await mkdir(uploadDirectory)
    replacementDirectory = uploadDirectory
    await writeFile(join(uploadDirectory, 'replacement.txt'), 'not ours')
    throw primary
  }
  const taskStore = { async createIfAbsent() { throw new Error('must not be called') }, load() { throw new Error('must not load') } }
  await assert.rejects(
    () => uploadTaskImages({ stateDirectory, storageKey, taskStore, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z', createTask }),
    (error) => error === primary && error.cleanupError?.code === 'CONFLICT'
      && /changed during cleanup/.test(error.cleanupError.message),
  )
  assert.equal(await readFile(join(replacementDirectory, 'replacement.txt'), 'utf8'), 'not ours')
  const entries = await readdir(join(stateDirectory, 'gui-uploads'))
  assert.equal(entries.some((name) => name.startsWith('.gui-cleanup-')), false)
})

test('upload binding cleanup continues checking the original path after removing a matching quarantine leftover', async (t) => {
  const { stateDirectory, bytes } = await fixture(t)
  const primary = new Error('interrupted with replacement binding')
  let replacementBinding
  const createTask = async () => {
    const uploadRoot = join(stateDirectory, 'gui-uploads')
    const entries = await readdir(uploadRoot)
    const bindingName = entries.find((name) => name.startsWith('.gui-upload-binding-'))
    const bindingPath = join(uploadRoot, bindingName)
    const quarantinePath = join(uploadRoot, '.gui-cleanup-' + createHash('sha256').update(resolve(bindingPath)).digest('hex').slice(0, 32))
    await rename(bindingPath, quarantinePath)
    await writeFile(bindingPath, 'replacement binding')
    replacementBinding = bindingPath
    throw primary
  }
  const taskStore = { async createIfAbsent() { throw new Error('must not be called') }, load() { throw new Error('must not load') } }
  await assert.rejects(
    () => uploadTaskImages({ stateDirectory, storageKey, taskStore, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z', createTask }),
    (error) => error === primary && error.cleanupError?.code === 'CONFLICT'
      && /changed during cleanup/.test(error.cleanupError.message),
  )
  assert.equal(await readFile(replacementBinding, 'utf8'), 'replacement binding')
  const entries = await readdir(join(stateDirectory, 'gui-uploads'))
  assert.equal(entries.some((name) => name.startsWith('.gui-cleanup-')), false)
})

test('next upload reports preserved gui cleanup leftovers without deleting them', async (t) => {
  const { stateDirectory, store, bytes } = await fixture(t)
  const uploadRoot = join(stateDirectory, 'gui-uploads')
  await mkdir(uploadRoot, { recursive: true })
  const leftoverDirectory = join(uploadRoot, '.gui-cleanup-' + 'a'.repeat(32))
  const leftoverFile = join(uploadRoot, '.gui-cleanup-' + 'b'.repeat(32))
  await mkdir(leftoverDirectory)
  await writeFile(join(leftoverDirectory, 'unknown.txt'), 'preserve directory')
  await writeFile(leftoverFile, 'preserve file')

  const result = await uploadTaskImages({ stateDirectory, storageKey, taskStore: store, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z' })
  assert.equal(result.status, 'created')
  assert.equal(Array.isArray(result.diagnostics), true)
  const reported = result.diagnostics.filter((item) => item.code === 'CLEANUP_LEFTOVER_PRESERVED')
  assert.deepEqual(
    reported.map((item) => item.path).sort(),
    [leftoverDirectory, leftoverFile].sort(),
  )
  assert.deepEqual(reported.map((item) => item.entryType).sort(), ['directory', 'file'])
  assert.equal(await readFile(join(leftoverDirectory, 'unknown.txt'), 'utf8'), 'preserve directory')
  assert.equal(await readFile(leftoverFile, 'utf8'), 'preserve file')
})

test('upload cleanup deterministically recovers a quarantined directory after a crash-like interruption', async (t) => {
  const { stateDirectory, bytes } = await fixture(t)
  const primary = new Error('interrupted after quarantine')
  let quarantineDirectory
  const createTask = async ({ images }) => {
    const uploadDirectory = dirname(images[0].path)
    quarantineDirectory = join(dirname(uploadDirectory), '.gui-cleanup-' + createHash('sha256').update(resolve(uploadDirectory)).digest('hex').slice(0, 32))
    await rename(uploadDirectory, quarantineDirectory)
    throw primary
  }
  const taskStore = { async createIfAbsent() { throw new Error('must not be called') }, load() { throw new Error('must not load') } }
  await assert.rejects(
    () => uploadTaskImages({ stateDirectory, storageKey, taskStore, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z', createTask }),
    (error) => error === primary,
  )
  assert.equal((await readdir(join(stateDirectory, 'gui-uploads'))).length, 0)
  assert.equal((await readdir(dirname(quarantineDirectory))).includes(quarantineDirectory.slice(dirname(quarantineDirectory).length + 1)), false)
})

test('persistent task ID collisions fail explicitly and reclaim the unused upload directory', async (t) => {
  const { stateDirectory, bytes } = await fixture(t)
  const createdTaskIds = []
  const createTask = async (input) => {
    const state = await createAgentTaskFromImages(input)
    createdTaskIds.push(state.taskId)
    return state
  }
  const taskStore = {
    async createIfAbsent() { return 'exists' },
    load() { throw new Error('historical task must never be loaded on collision') },
  }
  await assert.rejects(
    () => uploadTaskImages({ stateDirectory, storageKey, taskStore, input: { images: [upload(bytes)] }, now: '2026-12-04T00:00:00.000Z', createTask }),
    (error) => error?.code === 'CONFLICT' && /unique agent task ID|collision/i.test(error.message) && error.status === 409,
  )
  assert.equal(createdTaskIds.length, GUI_TASK_CREATE_MAX_ATTEMPTS)
  assert.equal(new Set(createdTaskIds).size, GUI_TASK_CREATE_MAX_ATTEMPTS)
  assert.deepEqual(await readdir(join(stateDirectory, 'gui-uploads')), [])
})
