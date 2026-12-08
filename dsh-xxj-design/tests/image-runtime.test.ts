import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import {
  acquireImageRuntime,
  closeImageRuntime,
  createImageRuntimeClient,
  disposeImageRuntime,
  getImageRuntimeDiagnostics,
  inspectImageBytes,
  releaseImageRuntime,
  retainImageRuntime,
  sharpVersion,
} from '../src/image-runtime/index.ts'

async function withRuntime<T>(run: (runtimeRoot: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-image-runtime-test-'))
  const runtimeRoot = join(directory, 'image-runtime')
  await disposeImageRuntime()
  try {
    return await run(runtimeRoot)
  } finally {
    await disposeImageRuntime()
    await rm(directory, { recursive: true, force: true })
  }
}

test('private runtime installs once, inspects bytes, and serializes requests', async () => {
  await withRuntime(async (runtimeRoot) => {
    const lease = await acquireImageRuntime({ runtimeRoot, requestTimeoutMs: 20_000 })
    try {
      assert.equal(lease.client.runtimeRoot, runtimeRoot)
      const image = await sharp({ create: { width: 3, height: 2, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } } }).png().toBuffer()
      const input = { dataBase64: image.toString('base64') }
      const results = await Promise.all(Array.from({ length: 4 }, () => lease.client.request<{ width: number; height: number }>('inspectImage', input)))
      for (const result of results) {
        assert.equal(result.width, 3)
        assert.equal(result.height, 2)
      }
      assert.equal(await sharpVersion(), '0.35.5')
      const diagnostics = getImageRuntimeDiagnostics()
      assert.equal(diagnostics.childPid !== undefined, true)
      assert.equal(diagnostics.sharpVersion, '0.35.5')
      assert.equal(diagnostics.leases, 1)
      const metadata = await lease.client.request<{ format: string; hasAlpha: boolean }>('metadata', { path: join(runtimeRoot, 'missing.png') }).then(
        () => assert.fail('missing metadata must fail'),
        (error: unknown) => error,
      )
      assert.match(String(metadata), /ENOENT|Input file/)
    } finally {
      await releaseImageRuntime(lease)
      await releaseImageRuntime(lease)
    }
    assert.equal(getImageRuntimeDiagnostics().leases, 0)
  })
})

test('default runtime leases are reference counted and recreate after close', async () => {
  await withRuntime(async (runtimeRoot) => {
    const first = retainImageRuntime({ runtimeRoot })
    const second = retainImageRuntime()
    assert.equal(getImageRuntimeDiagnostics().leases, 2)
    await first.client.request('ping')
    const pid = getImageRuntimeDiagnostics().childPid
    await first.release()
    assert.equal(getImageRuntimeDiagnostics().childPid, pid)
    await second.release()
    assert.equal(getImageRuntimeDiagnostics().childPid, undefined)
    const third = retainImageRuntime({ runtimeRoot })
    await third.client.request('ping')
    assert.notEqual(getImageRuntimeDiagnostics().childPid, pid)
    await third.release()
  })
})

test('abort, hard termination, and later respawn keep the client usable', async () => {
  await withRuntime(async (runtimeRoot) => {
    const client = createImageRuntimeClient({ runtimeRoot, requestTimeoutMs: 30_000, maxRespawns: 1 })
    try {
      const aborter = new AbortController()
      const pending = client.request('ping', {}, { signal: aborter.signal })
      aborter.abort()
      await assert.rejects(pending, (error: unknown) => (error as { code?: string }).code === 'aborted')
      const childPid = client.getDiagnostics().childPid
      await new Promise<void>((resolvePromise, reject) => {
        const started = Date.now()
        const poll = (): void => {
          if (client.getDiagnostics().childPid === undefined) return resolvePromise()
          if (Date.now() - started > 5_000) return reject(new Error('child did not stop after abort'))
          setTimeout(poll, 20)
        }
        poll()
      })
      assert.deepEqual(await client.request('ping'), { pong: true })
      assert.notEqual(client.getDiagnostics().childPid, childPid)
      assert.equal((await client.request<{ version: string }>('sharpVersion')).version, '0.35.5')
    } finally {
      await client.dispose()
      await client.dispose()
    }
    await assert.rejects(client.request('ping'), (error: unknown) => (error as { code?: string }).code === 'disposed')
  })
})

test('queue limits include waiting requests and ordinary operation errors do not recycle the child', async () => {
  await withRuntime(async (runtimeRoot) => {
    const client = createImageRuntimeClient({ runtimeRoot, maxPendingRequests: 1, maxRespawns: 2 })
    try {
      const lease = await acquireImageRuntime({ runtimeRoot })
      await lease.release()
      const first = client.request('ping')
      await assert.rejects(client.request('ping'), (error: unknown) => (error as { code?: string }).code === 'runtime_unavailable')
      assert.deepEqual(await first, { pong: true })
      const pid = client.getDiagnostics().childPid
      await assert.rejects(client.request('inspectImageFile', { path: join(runtimeRoot, 'missing.png') }), (error: unknown) => (error as { code?: string }).code === 'operation_failed')
      assert.equal(client.getDiagnostics().childPid, pid)
      assert.deepEqual(await client.request('ping'), { pong: true })
    } finally {
      await client.dispose()
    }
  })
})

test('cold-start request timeout bounds lazy installation and startup', async () => {
  await withRuntime(async (runtimeRoot) => {
    const client = createImageRuntimeClient({ runtimeRoot, startupTimeoutMs: 30_000 })
    try {
      await assert.rejects(client.request('ping', {}, { timeoutMs: 1 }), (error: unknown) => (error as { code?: string }).code === 'timeout')
      assert.equal(client.getDiagnostics().childPid, undefined)
    } finally {
      await client.dispose()
    }
  })
})

test('oversized IPC payloads fail before spawning or blocking the child', async () => {
  await withRuntime(async (runtimeRoot) => {
    const client = createImageRuntimeClient({ runtimeRoot })
    try {
      await assert.rejects(client.request('inspectImage', { dataBase64: 'A'.repeat(65 * 1024 * 1024) }), (error: unknown) => (error as { code?: string }).code === 'invalid_params')
      assert.equal(client.getDiagnostics().childPid, undefined)
      assert.deepEqual(await client.request('ping'), { pong: true })
    } finally {
      await client.dispose()
    }
  })
})

test('installer recovers a stale lock and removes orphaned staging directories', async () => {
  await withRuntime(async (runtimeRoot) => {
    await mkdir(runtimeRoot, { recursive: true })
    await writeFile(join(runtimeRoot, '.install.lock'), JSON.stringify({ pid: 999_999_999, createdAt: new Date(0).toISOString() }))
    const orphan = runtimeRoot + '.install-orphan'
    await mkdir(orphan, { recursive: true })
    await writeFile(join(orphan, 'partial'), 'x')
    const lease = await acquireImageRuntime({ runtimeRoot })
    await lease.release()
    await assert.rejects(readFile(join(orphan, 'partial')), { code: 'ENOENT' })
    const client = createImageRuntimeClient({ runtimeRoot })
    try {
      assert.deepEqual(await client.request('ping'), { pong: true })
    } finally {
      await client.dispose()
    }
  })
})

test('installer preserves packaged lock and repairs a corrupted private runtime', async () => {
  await withRuntime(async (runtimeRoot) => {
    const lease = await acquireImageRuntime({ runtimeRoot })
    await lease.release()
    const manifest = JSON.parse(await readFile(join(runtimeRoot, 'package.json'), 'utf8')) as { dependencies: { sharp: string } }
    assert.equal(manifest.dependencies.sharp, '0.35.5')
    const lock = JSON.parse(await readFile(join(runtimeRoot, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string }> }
    assert.equal(lock.packages['node_modules/sharp']?.version, '0.35.5')
    const broken = join(runtimeRoot, 'node_modules', 'sharp', 'package.json')
    await writeFile(broken, JSON.stringify({ name: 'sharp', version: '0.0.0' }))
    await closeImageRuntime()
    const repaired = await acquireImageRuntime({ runtimeRoot })
    assert.equal(await sharpVersion(), '0.35.5')
    await repaired.release()
    const repairedManifest = JSON.parse(await readFile(join(runtimeRoot, 'node_modules', 'sharp', 'package.json'), 'utf8')) as { version: string }
    assert.equal(repairedManifest.version, '0.35.5')
  })
})
