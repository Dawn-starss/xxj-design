import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ImageRuntimeClient, type ImageRuntimeClientOptions } from '../src/image-runtime/client.ts'
import { IMAGE_RUNTIME_PROTOCOL_VERSION, IMAGE_RUNTIME_SHARP_VERSION } from '../src/image-runtime/protocol.ts'
import { acquireInstallLock, areRuntimeLockfilesEquivalent, installImageRuntime, type RuntimeInstallOptions, type RuntimeInstallResult } from '../src/image-runtime/runtime-installer.ts'

interface FakeChild extends EventEmitter {
  stdin: PassThrough
  stdout: PassThrough
  stderr: PassThrough
  kill(signal: NodeJS.Signals): boolean
}

function createFakeChild(onRequest?: (request: Record<string, unknown>, child: FakeChild) => void): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => {
    setTimeout(() => child.emit('exit', 0, null), 80)
    return true
  }
  child.stdin.on('data', (chunk) => {
    for (const line of chunk.toString().trim().split('\n')) {
      if (!line) continue
      onRequest?.(JSON.parse(line) as Record<string, unknown>, child)
    }
  })
  queueMicrotask(() => child.stdout.write(JSON.stringify({
    type: 'ready',
    protocolVersion: IMAGE_RUNTIME_PROTOCOL_VERSION,
    pid: 1234,
    sharpVersion: IMAGE_RUNTIME_SHARP_VERSION,
    runtimeRoot: '/fake/runtime',
  }) + '\n'))
  return child
}

const fakeInstall = async (options: RuntimeInstallOptions): Promise<RuntimeInstallResult> => ({
  runtimeRoot: options.runtimeRoot,
  sharpVersion: IMAGE_RUNTIME_SHARP_VERSION,
  libvipsVersion: 'fake-libvips',
  packageManager: 'npm',
  installed: false,
  nativeLibrary: 'fake-sharp.node',
})

const fakeClientOptions: ImageRuntimeClientOptions = {
  autoInstall: false,
  idleTimeoutMs: 0,
  requestTimeoutMs: 5_000,
  startupTimeoutMs: 1_000,
  maxRespawns: 1,
}

test('late exit from old image child does not reject a new child request', async () => {
  let childNumber = 0
  const client = new ImageRuntimeClient(fakeClientOptions, {
    installRuntime: fakeInstall,
    spawnChild: (() => {
      childNumber += 1
      const current = childNumber
      return createFakeChild((request, child) => {
        if (current === 1) return
        setTimeout(() => child.stdout.write(JSON.stringify({
          type: 'result',
          protocolVersion: IMAGE_RUNTIME_PROTOCOL_VERSION,
          requestId: request['requestId'],
          result: { pong: true },
        }) + '\n'), 150)
      }) as never
    }) as never,
  })
  try {
    const aborter = new AbortController()
    const first = client.request('ping', {}, { signal: aborter.signal })
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))
    aborter.abort()
    await assert.rejects(first, (error: unknown) => (error as { code?: string }).code === 'aborted')

    const second = client.request<{ pong: boolean }>('ping')
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 110))
    assert.deepEqual(await second, { pong: true })
    assert.equal(childNumber, 2)
  } finally {
    await client.dispose()
  }
})

test('dispose aborts installation and waits without spawning a child', async () => {
  let observedSignal: AbortSignal | undefined
  let spawnCount = 0
  const client = new ImageRuntimeClient({ ...fakeClientOptions, autoInstall: true }, {
    installRuntime: async (options) => {
      observedSignal = options.signal
      await new Promise<void>((_resolve, reject) => {
        const abort = (): void => reject(options.signal?.reason ?? new Error('aborted'))
        options.signal?.addEventListener('abort', abort, { once: true })
      })
      return fakeInstall(options)
    },
    spawnChild: (() => {
      spawnCount += 1
      return createFakeChild()
    }) as never,
  })
  const request = client.request('ping')
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))
  await client.dispose()
  await assert.rejects(request)
  assert.equal(observedSignal?.aborted, true)
  assert.equal(spawnCount, 0)
})

test('installer timeout and external cancellation reach the active package manager and stop fallback', async () => {
  for (const cancellation of ['timeout', 'external'] as const) {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-runtime-install-abort-'))
    const runtimeRoot = join(directory, 'runtime')
    const managers: string[] = []
    let observedSignal: AbortSignal | undefined
    const aborter = new AbortController()
    const install = installImageRuntime({
      runtimeRoot,
      packageManager: 'auto',
      installTimeoutMs: cancellation === 'timeout' ? 30 : 5_000,
      ...(cancellation === 'external' ? { signal: aborter.signal } : {}),
      runCommand: async (manager, _args, options) => {
        managers.push(manager)
        observedSignal = options.signal
        await new Promise<void>((_resolve, reject) => {
          const abort = (): void => reject(options.signal?.reason ?? new Error('aborted'))
          options.signal?.addEventListener('abort', abort, { once: true })
        })
      },
    })
    if (cancellation === 'external') setTimeout(() => aborter.abort(new Error('test cancellation')), 30)
    try {
      await assert.rejects(install)
      assert.equal(observedSignal?.aborted, true)
      assert.deepEqual(managers, ['npm'])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
})

test('install lock owner release preserves a replacement lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-runtime-lock-owner-'))
  const lockPath = join(directory, '.install.lock')
  try {
    const release = await acquireInstallLock(lockPath)
    const replacement = { pid: process.pid, ownerToken: 'replacement-owner', createdAt: new Date().toISOString() }
    await writeFile(lockPath, JSON.stringify(replacement))
    await release()
    assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), replacement)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('install lock release can retry after mutex contention times out', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-runtime-release-retry-'))
  const lockPath = join(directory, '.install.lock')
  const release = await acquireInstallLock(lockPath, { timeoutMs: 60, pollIntervalMs: 5 })
  const blocker = new DatabaseSync(join(directory, '.install-lock-mutex.sqlite'))
  try {
    blocker.exec('BEGIN IMMEDIATE')
    await assert.rejects(release(), /Timed out waiting/)
    blocker.exec('COMMIT')
    await release()
    await assert.rejects(readFile(lockPath), { code: 'ENOENT' })
  } finally {
    blocker.close()
    await release()
    await rm(directory, { recursive: true, force: true })
  }
})

test('three waiters serialize stale-lock reaping without a replacement-owner gap', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-runtime-stale-lock-race-'))
  const lockPath = join(directory, '.install.lock')
  const stale = { pid: -1, ownerToken: 'stale-owner', createdAt: new Date(0).toISOString() }
  await writeFile(lockPath, JSON.stringify(stale))

  let signalReaperEntered!: () => void
  let releaseReaper!: () => void
  let signalWaitersBlocked!: () => void
  const reaperEntered = new Promise<void>((resolve) => { signalReaperEntered = resolve })
  const reaperGate = new Promise<void>((resolve) => { releaseReaper = resolve })
  const waitersBlocked = new Promise<void>((resolve) => { signalWaitersBlocked = resolve })
  let reaperCount = 0
  let firstRelease: (() => Promise<void>) | undefined
  let secondRelease: (() => Promise<void>) | undefined
  let thirdRelease: (() => Promise<void>) | undefined
  let secondAcquired = false
  let thirdAcquired = false
  const beforeStaleLockReap = async (): Promise<void> => {
    reaperCount += 1
    if (reaperCount !== 1) throw new Error('A second waiter entered stale reaping while the mutex was held')
    signalReaperEntered()
    await reaperGate
  }
  let secondBlocked = false
  let thirdBlocked = false
  const firstOptions = { timeoutMs: 2_000, pollIntervalMs: 5, beforeStaleLockReap }
  const secondOptions = {
    timeoutMs: 1_000,
    pollIntervalMs: 5,
    onMutexBusy: () => {
      secondBlocked = true
      if (thirdBlocked) signalWaitersBlocked()
    },
  }
  const thirdOptions = {
    timeoutMs: 250,
    pollIntervalMs: 5,
    onMutexBusy: () => {
      thirdBlocked = true
      if (secondBlocked) signalWaitersBlocked()
    },
  }

  try {
    const firstWaiter = acquireInstallLock(lockPath, firstOptions)
    await reaperEntered
    const secondWaiter = acquireInstallLock(lockPath, secondOptions).then((release) => {
      secondAcquired = true
      secondRelease = release
      return release
    })
    const secondTimedOut = assert.rejects(secondWaiter, /Timed out waiting/)
    const thirdWaiter = acquireInstallLock(lockPath, thirdOptions).then((release) => {
      thirdAcquired = true
      thirdRelease = release
      return release
    })
    const thirdTimedOut = assert.rejects(thirdWaiter, /Timed out waiting/)
    await waitersBlocked

    assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), stale)
    assert.equal(secondAcquired, false)
    assert.equal(thirdAcquired, false)

    releaseReaper()
    firstRelease = await firstWaiter
    const replacement = JSON.parse(await readFile(lockPath, 'utf8')) as { pid?: unknown; ownerToken?: unknown }
    assert.equal(replacement.pid, process.pid)
    assert.notEqual(replacement.ownerToken, stale.ownerToken)
    await secondTimedOut
    await thirdTimedOut
    assert.equal(reaperCount, 1)
    assert.equal(secondAcquired, false)
    assert.equal(thirdAcquired, false)
  } finally {
    releaseReaper()
    await firstRelease?.()
    await secondRelease?.()
    await thirdRelease?.()
    await rm(directory, { recursive: true, force: true })
  }
})

test('old lock age does not let a second owner take a lock held by a live PID', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-runtime-live-lock-'))
  const lockPath = join(directory, '.install.lock')
  try {
    const original = { pid: process.pid, ownerToken: 'live-owner', createdAt: new Date(0).toISOString() }
    await writeFile(lockPath, JSON.stringify(original))
    await assert.rejects(acquireInstallLock(lockPath, { timeoutMs: 80, pollIntervalMs: 10 }), /Timed out waiting/)
    assert.deepEqual(JSON.parse(await readFile(lockPath, 'utf8')), original)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('lockfile object-key reformatting is equivalent only when dependencies and integrity remain equal', () => {
  const lock = {
    lockfileVersion: 3,
    packages: {
      'node_modules/sharp': { version: '0.35.5', integrity: 'sha512-pinned', resolved: 'https://registry.npmjs.org/sharp.tgz' },
      '': { dependencies: { sharp: '0.35.5' } },
    },
  }
  const rewritten = {
    packages: {
      '': { dependencies: { sharp: '0.35.5' } },
      'node_modules/sharp': { resolved: 'https://registry.npmjs.org/sharp.tgz', integrity: 'sha512-pinned', version: '0.35.5' },
    },
    lockfileVersion: 3,
  }
  const changedIntegrity = structuredClone(rewritten)
  changedIntegrity.packages['node_modules/sharp'].integrity = 'sha512-changed'
  assert.equal(areRuntimeLockfilesEquivalent(lock, rewritten), true)
  assert.equal(areRuntimeLockfilesEquivalent(lock, changedIntegrity), false)
})

