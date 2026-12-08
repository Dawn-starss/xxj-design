import assert from 'node:assert/strict'
import test from 'node:test'
import { link, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import { createAgentTaskState } from '../src/agent/interaction.ts'
import { FileAgentTaskStateAnchor } from '../src/agent/fileAgentTaskStateAnchor.ts'
import { FileAgentTaskStateStore } from '../src/agent/taskStateStore.ts'
import { sha256 } from '../src/core/hash.ts'

test('task store peek verifies committed state without recovering or migrating', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-task-peek-'))
  const anchor = new FileAgentTaskStateAnchor({ directory: join(root, 'anchor') })
  t.after(async () => { anchor.close(); await rm(root, { recursive: true, force: true }) })
  const stateDirectory = join(root, 'state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey: 'peek-test-storage-key-at-least-32-chars', anchor })
  const sourcePath = join(root, 'source.png')
  const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#FFFFFF' } }).png().toBuffer()
  await writeFile(sourcePath, bytes)
  const state = await createAgentTaskState({ sourceImages: [{ id: 'source-1', path: sourcePath, hash: sha256(bytes), width: 16, height: 16 }], now: '2026-12-03T00:00:00.000Z', storageKey: 'peek-test-storage-key-at-least-32-chars' })
  await store.save(state)

  const coldAnchor = new FileAgentTaskStateAnchor({ directory: join(root, 'anchor') })
  t.after(() => coldAnchor.close())
  const cold = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey: 'peek-test-storage-key-at-least-32-chars', anchor: coldAnchor })
  assert.equal((await cold.peek(state.taskId)).stateSignature, state.stateSignature)

  const intentPath = join(stateDirectory, state.taskId + '.intent.json')
  await writeFile(intentPath, '{not-a-signed-intent')
  assert.equal((await cold.peek(state.taskId)).revision, 0)
  assert.equal(await readFile(intentPath, 'utf8'), '{not-a-signed-intent')

  const statePath = join(stateDirectory, state.taskId + '.json')
  await writeFile(statePath, (await readFile(statePath, 'utf8')) + ' ')
  await assert.rejects(cold.peek(state.taskId), /high-water head/)
})

test('task store and anchor reject hard-linked state records', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-task-hardlink-'))
  const anchor = new FileAgentTaskStateAnchor({ directory: join(root, 'anchor') })
  t.after(async () => { anchor.close(); await rm(root, { recursive: true, force: true }) })
  const stateDirectory = join(root, 'state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey: 'peek-test-storage-key-at-least-32-chars', anchor })
  const sourcePath = join(root, 'source.png')
  const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#FFFFFF' } }).png().toBuffer()
  await writeFile(sourcePath, bytes)
  const state = await createAgentTaskState({ sourceImages: [{ id: 'source-1', path: sourcePath, hash: sha256(bytes), width: 16, height: 16 }], now: '2026-12-03T00:00:00.000Z', storageKey: 'peek-test-storage-key-at-least-32-chars' })
  await store.save(state)

  const statePath = join(stateDirectory, state.taskId + '.json')
  await link(statePath, statePath + '.hardlink')
  const cold = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey: 'peek-test-storage-key-at-least-32-chars', anchor })
  await assert.rejects(cold.peek(state.taskId), /regular single-link file/)

  const anchorPath = join(root, 'anchor', state.taskId + '.anchor.json')
  await link(anchorPath, anchorPath + '.hardlink')
  await assert.rejects(anchor.get(state.taskId), /regular single-link file/)
})

test('task store and anchor reject linked state roots', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-task-linked-root-'))
  const anchor = new FileAgentTaskStateAnchor({ directory: join(root, 'anchor') })
  let linkedAnchor: FileAgentTaskStateAnchor | undefined
  t.after(async () => { linkedAnchor?.close(); anchor.close(); await rm(root, { recursive: true, force: true }) })
  const stateDirectory = join(root, 'state')
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey: 'peek-test-storage-key-at-least-32-chars', anchor })
  const sourcePath = join(root, 'source.png')
  const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#FFFFFF' } }).png().toBuffer()
  await writeFile(sourcePath, bytes)
  const state = await createAgentTaskState({ sourceImages: [{ id: 'source-1', path: sourcePath, hash: sha256(bytes), width: 16, height: 16 }], now: '2026-12-03T00:00:00.000Z', storageKey: 'peek-test-storage-key-at-least-32-chars' })
  await store.save(state)

  const linkedState = join(root, 'linked-state')
  const linkedAnchorDirectory = join(root, 'linked-anchor')
  try {
    await symlink(stateDirectory, linkedState, process.platform === 'win32' ? 'junction' : 'dir')
    await symlink(join(root, 'anchor'), linkedAnchorDirectory, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES') { t.skip('symbolic links are unavailable'); return }
    throw error
  }
  const cold = new FileAgentTaskStateStore({ directory: linkedState, storageKey: 'peek-test-storage-key-at-least-32-chars', anchor })
  await assert.rejects(cold.peek(state.taskId), /symbolic link/)
  linkedAnchor = new FileAgentTaskStateAnchor({ directory: linkedAnchorDirectory })
  await assert.rejects(linkedAnchor.get(state.taskId), /symbolic link/)
})

test('task store and anchor reject symbolic-linked state, head and anchor records', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-task-file-link-'))
  const anchor = new FileAgentTaskStateAnchor({ directory: join(root, 'anchor') })
  t.after(async () => { anchor.close(); await rm(root, { recursive: true, force: true }) })
  const stateDirectory = join(root, 'state')
  const storageKey = 'peek-test-storage-key-at-least-32-chars'
  const store = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor })
  const sourcePath = join(root, 'source.png')
  const bytes = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#FFFFFF' } }).png().toBuffer()
  await writeFile(sourcePath, bytes)
  const state = await createAgentTaskState({ sourceImages: [{ id: 'source-1', path: sourcePath, hash: sha256(bytes), width: 16, height: 16 }], now: '2026-12-03T00:00:00.000Z', storageKey })
  await store.save(state)
  const coldAnchor = new FileAgentTaskStateAnchor({ directory: join(root, 'anchor') })
  t.after(() => coldAnchor.close())
  const cold = new FileAgentTaskStateStore({ directory: stateDirectory, storageKey, anchor: coldAnchor })

  for (const [name, path, verify] of [
    ['state', join(stateDirectory, state.taskId + '.json'), () => cold.peek(state.taskId)],
    ['head', join(stateDirectory, state.taskId + '.head.json'), () => cold.peek(state.taskId)],
    ['anchor', join(root, 'anchor', state.taskId + '.anchor.json'), () => coldAnchor.get(state.taskId)],
  ] as const) {
    await t.test(name, async (subtest) => {
      const original = path + '.original'
      await rename(path, original)
      try { await symlink(original, path, 'file') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EPERM' || (error as NodeJS.ErrnoException).code === 'EACCES') {
          await symlink(dirname(path), path, 'junction')
        } else {
          throw error
        }
      }
      try { await assert.rejects(verify, /symbolic link|regular single-link file/) }
      finally { await rm(path, { recursive: true, force: true }); await rename(original, path) }
    })
  }
})
