import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { IMAGE_RUNTIME_SHARP_VERSION, type JsonObject } from './protocol.ts'

export interface RuntimeInstallOptions {
  /** The private image-runtime directory itself, not the application data root. */
  runtimeRoot: string
  packageManager?: 'auto' | 'npm' | 'pnpm'
  installTimeoutMs?: number
  signal?: AbortSignal
  /** Test seam; production installs always spawn the real package manager. */
  runCommand?: (command: string, args: string[], options: {
    cwd: string
    env: NodeJS.ProcessEnv
    signal?: AbortSignal
  }) => Promise<void>
  now?: () => number
}

export interface RuntimeInstallResult {
  runtimeRoot: string
  sharpVersion: string
  libvipsVersion: string
  packageManager: 'npm' | 'pnpm'
  installed: boolean
  nativeLibrary: string
}

interface RuntimeLockPackage {
  version?: string
  resolved?: string
  integrity?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

interface RuntimeLock {
  name: string
  version: string
  lockfileVersion: number
  requires: boolean
  packages: Record<string, RuntimeLockPackage>
}

interface RuntimeManifest {
  name: string
  version: string
  private: true
  type: 'module'
  dependencies: { sharp: typeof IMAGE_RUNTIME_SHARP_VERSION }
}

const MANIFEST: RuntimeManifest = {
  name: 'dsh-xxj-design-private-image-runtime',
  version: '1.0.0',
  private: true,
  type: 'module',
  dependencies: { sharp: IMAGE_RUNTIME_SHARP_VERSION },
}

const DEFAULT_TIMEOUT_MS = 180_000
const INSTALL_LOCK_MUTEX_FILE = '.install-lock-mutex.sqlite'

function packageDirectory(): string {
  const runtimeDirectory = resolve(dirname(fileURLToPath(import.meta.url)))
  // Walk to the package root. This works for src/image-runtime in tsx tests,
  // dist/image-runtime in a built package, and flattened installation layouts.
  let current = runtimeDirectory
  while (true) {
    if (existsSync(join(current, 'package.json'))) {
      try {
        const manifest = JSON.parse(readFileSync(join(current, 'package.json'), 'utf8')) as { name?: unknown }
        if (manifest.name === 'dsh-xxj-design') return join(current, 'image-runtime-fixture')
      } catch {
        // Continue walking if a candidate manifest is unreadable.
      }
    }
    const parent = dirname(current)
    if (parent === current) throw new Error('Unable to locate the dsh-xxj-design package root for the image runtime fixture')
    current = parent
  }
}

export function defaultImageRuntimeRoot(): string {
  const override = process.env['DSH_XXJ_DESIGN_DATA_ROOT']
  if (override && override.trim()) return resolve(override, 'image-runtime')
  return resolve(process.env['USERPROFILE'] ?? process.env['HOME'] ?? process.cwd(), '.dsh', 'data', 'dsh-xxj-design-host', 'image-runtime')
}

export function imageRuntimeFixtureDirectory(): string {
  return packageDirectory()
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return createHash('sha256').update(bytes).digest('hex')
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    return '{' + Object.keys(record).sort().map((key) => JSON.stringify(key) + ':' + stableJson(record[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}

export function areRuntimeLockfilesEquivalent(left: unknown, right: unknown): boolean {
  return stableJson(left) === stableJson(right)
}

function assertRuntimeManifest(value: unknown): asserts value is RuntimeManifest {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid private runtime package.json')
  const manifest = value as Partial<RuntimeManifest>
  if (manifest.private !== true || manifest.dependencies?.sharp !== IMAGE_RUNTIME_SHARP_VERSION) {
    throw new Error('Private runtime must pin sharp ' + IMAGE_RUNTIME_SHARP_VERSION)
  }
}

async function assertFixture(): Promise<{ manifest: RuntimeManifest; lock: RuntimeLock }> {
  const directory = packageDirectory()
  const manifest = await readJson(join(directory, 'package.json'))
  assertRuntimeManifest(manifest)
  const lock = await readJson(join(directory, 'package-lock.json'))
  if (typeof lock !== 'object' || lock === null) throw new Error('Invalid packaged runtime lockfile')
  const runtimeLock = lock as RuntimeLock
  const root = runtimeLock.packages['']
  const sharp = runtimeLock.packages['node_modules/sharp']
  if (runtimeLock.lockfileVersion !== 3 || root?.dependencies?.sharp !== IMAGE_RUNTIME_SHARP_VERSION || sharp?.version !== IMAGE_RUNTIME_SHARP_VERSION || !sharp.integrity) {
    throw new Error('Packaged lockfile does not pin the required Sharp runtime')
  }
  return { manifest, lock: runtimeLock }
}

async function verifyInstalledRuntime(runtimeRoot: string, signal?: AbortSignal): Promise<RuntimeInstallResult> {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Private runtime verification was aborted')
  const manifest = await readJson(join(runtimeRoot, 'package.json'))
  assertRuntimeManifest(manifest)
  const marker = await readJson(join(runtimeRoot, '.runtime-install.json'))
  if (typeof marker !== 'object' || marker === null) throw new Error('Private runtime installation marker is missing')
  const record = marker as { sharpVersion?: unknown; libvipsVersion?: unknown; lockSha256?: unknown }
  if (record.sharpVersion !== IMAGE_RUNTIME_SHARP_VERSION || typeof record.libvipsVersion !== 'string' || typeof record.lockSha256 !== 'string') {
    throw new Error('Private runtime installation marker is invalid')
  }
  const packagedLockBytes = await readFile(join(packageDirectory(), 'package-lock.json'))
  const installedLockBytes = await readFile(join(runtimeRoot, 'package-lock.json'))
  const packagedLockHash = await sha256(packagedLockBytes)
  const installedLockHash = await sha256(installedLockBytes)
  const packagedLock = JSON.parse(packagedLockBytes.toString('utf8')) as unknown
  const installedLock = JSON.parse(installedLockBytes.toString('utf8')) as unknown
  if (!areRuntimeLockfilesEquivalent(installedLock, packagedLock)) {
    throw new Error('Installed private runtime lockfile does not match the packaged dependencies and integrity values')
  }
  const canonicalLockHash = createHash('sha256').update(stableJson(packagedLock)).digest('hex')
  if (record.lockSha256 !== packagedLockHash && record.lockSha256 !== installedLockHash && record.lockSha256 !== canonicalLockHash) {
    throw new Error('Private runtime installation marker does not match the installed lockfile')
  }
  const sharpPackage = await readJson(join(runtimeRoot, 'node_modules', 'sharp', 'package.json'))
  if (typeof sharpPackage !== 'object' || sharpPackage === null || (sharpPackage as { version?: unknown }).version !== IMAGE_RUNTIME_SHARP_VERSION) {
    throw new Error('Installed Sharp version does not match ' + IMAGE_RUNTIME_SHARP_VERSION)
  }
  const nativeLibrary = await findNativeLibrary(runtimeRoot)
  if (!nativeLibrary) throw new Error('Private Sharp runtime has no prebuilt native library')
  const verified = await verifyNativeLoad(runtimeRoot, signal)
  if (verified.libvipsVersion !== record.libvipsVersion) throw new Error('Private runtime libvips version does not match its installation marker')
  return {
    runtimeRoot,
    sharpVersion: verified.sharpVersion,
    libvipsVersion: verified.libvipsVersion,
    packageManager: 'npm',
    installed: false,
    nativeLibrary,
  }
}

async function findNativeLibrary(runtimeRoot: string): Promise<string | undefined> {
  const img = join(runtimeRoot, 'node_modules', '@img')
  let entries: import('node:fs').Dirent[]
  try {
    entries = await readdir(img, { withFileTypes: true })
  } catch {
    return undefined
  }
  const platform = process.platform
  const arch = process.arch
  const preferred = platform === 'win32' ? 'sharp-win32-' + arch : 'sharp-' + platform + '-' + arch
  const candidates = entries
    .filter((entry) => entry.isDirectory() && (entry.name === preferred || entry.name.startsWith(preferred + '-') || entry.name === 'sharp-libvips-' + platform + '-' + arch))
    .map((entry) => entry.name)
    .sort((left, right) => Number(right.startsWith('sharp-win32-') || right.startsWith('sharp-linux-') || right.startsWith('sharp-darwin-')) - Number(left.startsWith('sharp-win32-') || left.startsWith('sharp-linux-') || left.startsWith('sharp-darwin-')))
  for (const candidate of candidates) {
    const build = join(img, candidate, 'build', 'Release')
    for (const filename of ['sharp.node', 'sharp-linux-x64.node', 'sharp-linux-arm64.node', 'sharp-darwin-x64.node', 'sharp-darwin-arm64.node', 'sharp-win32-x64.node', 'sharp-win32-arm64.node']) {
      const path = join(build, filename)
      if (await exists(path)) return path
    }
    const lib = join(img, candidate, 'lib')
    try {
      for (const entry of await readdir(lib)) {
        if (/^libvips[^/\\]*\.(so|dylib|dll)(\.\d+)*$/i.test(entry)) return join(lib, entry)
      }
    } catch {
      // No bundled libvips in this package; try the next candidate.
    }
  }
  return undefined
}

async function spawnCommand(command: string, args: string[], options: {
  cwd: string
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
}): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
      windowsHide: true,
    })
    let output = ''
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolvePromise()
    }
    child.stdout.on('data', (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-16_000) })
    child.stderr.on('data', (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-16_000) })
    child.on('error', (error) => finish(new Error('Unable to start package manager: ' + error.message)))
    child.on('close', (code, signal) => {
      if (code === 0) finish()
      else finish(new Error('Package manager failed (' + (signal ?? code) + '): ' + output.trim()))
    })
    const abort = (): void => { child.kill('SIGKILL') }
    if (options.signal?.aborted) abort()
    else options.signal?.addEventListener('abort', abort, { once: true })
    child.on('close', () => options.signal?.removeEventListener('abort', abort))
  })
}

async function verifyNativeLoad(runtimeRoot: string, signal?: AbortSignal): Promise<{ sharpVersion: string; libvipsVersion: string }> {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Private runtime verification was aborted')
  // This script runs in a separate Node process and has no import relationship
  // with the TypeScript parent. It fails closed if the prebuilt binary cannot load.
  const script = [
    "const {createRequire}=require('node:module');",
    "const path=require('node:path');",
    "const req=createRequire(path.join(process.argv[1],'package.json'));",
    "const sharp=req('sharp');",
    "Promise.resolve(sharp({create:{width:1,height:1,channels:3,background:'#000000'}}).png().toBuffer())",
    ".then(()=>process.stdout.write(JSON.stringify({sharpVersion:sharp.versions.sharp,libvipsVersion:sharp.versions.vips})))",
    ".catch(error=>{console.error(error);process.exit(1)});",
  ].join('')
  return await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['-e', script, runtimeRoot], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (error?: Error, result?: { sharpVersion: string; libvipsVersion: string }): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', abort)
      if (error) reject(error)
      else if (result) resolvePromise(result)
    }
    const abort = (): void => {
      child.kill('SIGKILL')
      finish(signal?.reason instanceof Error ? signal.reason : new Error('Private runtime verification was aborted'))
    }
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-16_000) })
    child.on('error', (error) => finish(error))
    child.on('close', (code) => {
      if (code !== 0) return finish(new Error('Private Sharp native verification failed: ' + stderr.trim()))
      try {
        const result = JSON.parse(stdout) as { sharpVersion?: unknown; libvipsVersion?: unknown }
        if (result.sharpVersion !== IMAGE_RUNTIME_SHARP_VERSION || typeof result.libvipsVersion !== 'string') throw new Error('unexpected Sharp versions')
        finish(undefined, { sharpVersion: result.sharpVersion, libvipsVersion: result.libvipsVersion })
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)))
      }
    })
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
  })
}

async function installOnce(options: RuntimeInstallOptions & { manifest: RuntimeManifest; lock: RuntimeLock; staging: string }): Promise<RuntimeInstallResult> {
  const { staging, manifest, lock } = options
  const lockSha256 = await sha256(await readFile(join(packageDirectory(), 'package-lock.json')))
  await mkdir(staging, { recursive: true })
  await writeFile(join(staging, 'package.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  await writeFile(join(staging, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n', 'utf8')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    npm_config_ignore_scripts: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    npm_config_package_lock: 'true',
  }
  const run = options.runCommand ?? spawnCommand
  const timeoutMs = options.installTimeoutMs ?? DEFAULT_TIMEOUT_MS
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
  const failures: string[] = []
  const preferred = options.packageManager ?? 'auto'
  const managers: Array<'npm' | 'pnpm'> = preferred === 'auto' ? ['npm', 'pnpm'] : [preferred]
  let used: 'npm' | 'pnpm' = 'npm'
  for (const manager of managers) {
    try {
      const args: string[] = manager === 'npm'
        ? ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=true', '--no-save']
        : ['install', '--ignore-scripts', '--frozen-lockfile', '--lockfile-only=false']
      await run(manager, args, { cwd: staging, env, signal })
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Private runtime installation was aborted')
      used = manager
      break
    } catch (error) {
      failures.push(manager + ': ' + (error instanceof Error ? error.message : String(error)))
      if (signal.aborted) throw error
    }
  }
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Private runtime installation was aborted')
  if (failures.length === managers.length) throw new Error('Unable to install private image runtime using npm or pnpm. ' + failures.join(' | '))
  const versions = await verifyNativeLoad(staging, signal)
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Private runtime installation was aborted')
  if (versions.sharpVersion !== IMAGE_RUNTIME_SHARP_VERSION) throw new Error('Private runtime loaded an unexpected Sharp version')
  await writeFile(join(staging, '.runtime-install.json'), JSON.stringify({ ...versions, lockSha256, installedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8')
  await verifyInstalledRuntime(staging, signal)
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Private runtime installation was aborted')
  return {
    runtimeRoot: options.runtimeRoot,
    sharpVersion: versions.sharpVersion,
    libvipsVersion: versions.libvipsVersion,
    packageManager: used,
    installed: true,
    nativeLibrary: (await findNativeLibrary(staging))!,
  }
}

function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function removeStaleStaging(runtimeRoot: string): Promise<void> {
  const parent = dirname(runtimeRoot)
  const prefix = basename(runtimeRoot) + '.install-'
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith(prefix)) {
      await rm(join(parent, entry.name), { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

async function waitForLockRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, delayMs))
    return
  }
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Private runtime lock wait was aborted')
  await new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolvePromise()
    }, delayMs)
    const abort = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      reject(signal.reason instanceof Error ? signal.reason : new Error('Private runtime lock wait was aborted'))
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

interface InstallLockRecord {
  pid?: unknown
  ownerToken?: unknown
  createdAt?: unknown
}

function isSqliteBusy(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('errcode' in error)) return false
  const code = (error as { errcode?: unknown }).errcode
  return code === 5 || code === 6
}

function readInstallLockSync(lockPath: string): InstallLockRecord | null | undefined {
  let contents: string
  try {
    contents = readFileSync(lockPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    return JSON.parse(contents) as InstallLockRecord
  } catch {
    return null
  }
}

function writeInstallLockSync(lockPath: string, record: InstallLockRecord): void {
  const descriptor = openSync(lockPath, 'wx')
  try {
    writeFileSync(descriptor, JSON.stringify(record))
  } catch (error) {
    try { unlinkSync(lockPath) } catch { /* Preserve the write failure. */ }
    throw error
  } finally {
    closeSync(descriptor)
  }
}

async function beginInstallLockMutex(
  runtimeRoot: string,
  deadline: number,
  pollIntervalMs: number,
  signal?: AbortSignal,
  onMutexBusy?: () => void,
): Promise<DatabaseSync> {
  while (true) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Private runtime lock wait was aborted')
    let database: DatabaseSync | undefined
    try {
      database = new DatabaseSync(join(runtimeRoot, INSTALL_LOCK_MUTEX_FILE), { timeout: 1 })
      database.exec('BEGIN IMMEDIATE')
      return database
    } catch (error) {
      database?.close()
      if (!isSqliteBusy(error)) throw error
      onMutexBusy?.()
      if (Date.now() > deadline) throw new Error('Timed out waiting for the private image runtime install lock')
      await waitForLockRetry(pollIntervalMs, signal)
    }
  }
}

export async function acquireInstallLock(
  lockPath: string,
  options: {
    timeoutMs?: number
    pollIntervalMs?: number
    signal?: AbortSignal
    /** Test seams for coordinating interprocess lock races. */
    beforeStaleLockReap?: (record: InstallLockRecord) => Promise<void>
    onMutexBusy?: () => void
  } = {},
): Promise<() => Promise<void>> {
  const runtimeRoot = dirname(lockPath)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? 100
  const deadline = Date.now() + timeoutMs
  const ownerToken = randomUUID()
  await mkdir(runtimeRoot, { recursive: true })
  while (true) {
    if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : new Error('Private runtime lock wait was aborted')
    const database = await beginInstallLockMutex(runtimeRoot, deadline, pollIntervalMs, options.signal, options.onMutexBusy)
    let acquired = false
    let occupied = false
    try {
      if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : new Error('Private runtime lock wait was aborted')
      const record = readInstallLockSync(lockPath)
      if (record === null || (record && typeof record.pid === 'number' && processIsAlive(record.pid))) {
        occupied = true
      } else {
        if (record) {
          await options.beforeStaleLockReap?.(record)
          if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : new Error('Private runtime lock wait was aborted')
          const current = readInstallLockSync(lockPath)
          const sameOwner = current !== null && current !== undefined
            && current.pid === record.pid
            && current.ownerToken === record.ownerToken
            && current.createdAt === record.createdAt
          if (sameOwner) unlinkSync(lockPath)
          else if (current !== undefined) occupied = true
        }
        if (!occupied) {
          try {
            writeInstallLockSync(lockPath, { pid: process.pid, ownerToken, createdAt: new Date().toISOString() })
            acquired = true
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
            occupied = true
          }
        }
      }
      database.exec('COMMIT')
    } catch (error) {
      if (acquired) {
        try {
          const current = readInstallLockSync(lockPath)
          if (current?.pid === process.pid && current.ownerToken === ownerToken) unlinkSync(lockPath)
        } catch { /* Preserve the acquisition failure. */ }
      }
      try { database.exec('ROLLBACK') } catch { /* The transaction may already have ended. */ }
      database.close()
      throw error
    }
    database.close()

    if (acquired) {
      await removeStaleStaging(runtimeRoot)
      let released = false
      return async () => {
        if (released) return
        const releaseDatabase = await beginInstallLockMutex(runtimeRoot, Date.now() + timeoutMs, pollIntervalMs)
        try {
          const record = readInstallLockSync(lockPath)
          if (record?.pid === process.pid && record.ownerToken === ownerToken) unlinkSync(lockPath)
          releaseDatabase.exec('COMMIT')
          released = true
        } catch (error) {
          try { releaseDatabase.exec('ROLLBACK') } catch { /* The transaction may already have ended. */ }
          throw error
        } finally {
          releaseDatabase.close()
        }
      }
    }
    if (Date.now() > deadline) throw new Error('Timed out waiting for the private image runtime install lock')
    await waitForLockRetry(pollIntervalMs, options.signal)
  }
}


async function activateStaging(runtimeRoot: string, staging: string, signal?: AbortSignal): Promise<void> {
  const { readdir } = await import('node:fs/promises')
  const backup = runtimeRoot + '.previous-' + process.pid + '-' + Date.now()
  const movedOld: string[] = []
  const movedNew: string[] = []
  await mkdir(backup, { recursive: true })
  try {
    for (const entry of await readdir(runtimeRoot)) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Private runtime activation was aborted')
      if (entry === '.install.lock' || entry === INSTALL_LOCK_MUTEX_FILE || entry.startsWith(INSTALL_LOCK_MUTEX_FILE + '-')) continue
      await rename(join(runtimeRoot, entry), join(backup, entry))
      movedOld.push(entry)
    }
    for (const entry of await readdir(staging)) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Private runtime activation was aborted')
      await rename(join(staging, entry), join(runtimeRoot, entry))
      movedNew.push(entry)
    }
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Private runtime activation was aborted')
  } catch (error) {
    for (const entry of movedNew.reverse()) {
      await rename(join(runtimeRoot, entry), join(staging, entry)).catch(() => undefined)
    }
    for (const entry of movedOld.reverse()) {
      await rename(join(backup, entry), join(runtimeRoot, entry)).catch(() => undefined)
    }
    throw error
  } finally {
    await rm(backup, { recursive: true, force: true }).catch(() => undefined)
  }
  await rm(staging, { recursive: true, force: true }).catch(() => undefined)
}

/** Installs and verifies the exact private Sharp runtime. Never falls back to a host install. */
export async function installImageRuntime(options: RuntimeInstallOptions): Promise<RuntimeInstallResult> {
  const runtimeRoot = resolve(options.runtimeRoot)
  if (!runtimeRoot) throw new Error('An image runtime root is required')
  const { manifest, lock } = await assertFixture()
  try {
    return await verifyInstalledRuntime(runtimeRoot, options.signal)
  } catch (error) {
    if (options.signal?.aborted) throw error
  }
  if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : new Error('Private runtime installation was aborted')
  await mkdir(runtimeRoot, { recursive: true })
  const lockPath = join(runtimeRoot, '.install.lock')
  const release = await acquireInstallLock(lockPath, {
    timeoutMs: options.installTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(options.signal ? { signal: options.signal } : {}),
  })
  try {
    try {
      return await verifyInstalledRuntime(runtimeRoot)
    } catch {
      // Install into an isolated staging directory and activate only after verification.
    }
    const staging = runtimeRoot + '.install-' + process.pid + '-' + Date.now()
    await rm(staging, { recursive: true, force: true })
    const result = await installOnce({ ...options, runtimeRoot, manifest, lock, staging })
    if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : new Error('Private runtime installation was aborted')
    await activateStaging(runtimeRoot, staging, options.signal)
    return { ...result, runtimeRoot }
  } finally {
    await release()
  }
}

export async function ensureImageRuntimeInstalled(options: RuntimeInstallOptions): Promise<RuntimeInstallResult> {
  return installImageRuntime(options)
}
