import { realpathSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readlink, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AgentTaskState, VerifiedAgentPackageManifest } from './interaction.ts'
import { buildAgentPackageManifest, verifyAgentAssetReferences } from './interaction.ts'
import {
  assertSafeEntryName,
  buildAgentPackageEntries,
  readAgentPackageDirectorySnapshot,
  verifyAgentPackageDirectorySnapshotAsync,
  type AgentPackageDirectorySnapshot,
  type StoredZipEntry,
} from './packageArchive.ts'

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAdoptableDestinationConflict(error: unknown): boolean {
  return error instanceof Error && 'code' in error && ['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(String(error.code))
}

function assertStrictChild(root: string, child: string, label: string): void {
  const rel = relative(root, child)
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error(label + ' must remain inside its confirmed parent directory')
  }
}

export async function assertRealDirectoryChain(path: string, label: string, allowMissing = false): Promise<void> {
  let current = resolve(path)
  let foundExisting = false
  while (true) {
    let info
    try {
      info = await lstat(current)
    } catch (error) {
      if (!isMissing(error)) throw error
      if (!allowMissing) throw error
    }
    if (info !== undefined) {
      if (info.isSymbolicLink()) throw new Error(label + ' must not pass through a symbolic link or junction')
      if (!info.isDirectory()) throw new Error(label + ' must be a real directory')
      const canonical = realpathSync.native(current)
      if (relative(current, canonical) !== '') throw new Error(label + ' must not pass through a symbolic link or junction')
      foundExisting = true
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  if (!foundExisting) throw new Error(label + ' must resolve to an existing directory')
}

async function assertPackageParent(parent: string, expectedCanonicalParent: string, label: string): Promise<void> {
  await assertRealDirectoryChain(parent, label)
  if (relative(realpathSync.native(parent), expectedCanonicalParent) !== '') {
    throw new Error(label + ' changed while the agent package was being published')
  }
}

async function assertSafePackageChild(
  parent: string,
  child: string,
  expectedCanonicalParent: string,
  label: string,
  allowMissing = false,
): Promise<void> {
  assertStrictChild(parent, child, label)
  await assertPackageParent(parent, expectedCanonicalParent, label + ' parent')
  let info
  try {
    info = await lstat(child)
  } catch (error) {
    if (!isMissing(error)) throw error
    if (!allowMissing) throw error
    return
  }
  if (info.isSymbolicLink()) throw new Error(label + ' must not be a symbolic link or junction')
  if (!info.isDirectory()) throw new Error(label + ' must be a real directory')
  const canonicalChild = realpathSync.native(child)
  assertStrictChild(expectedCanonicalParent, canonicalChild, label)
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function sameDirectoryIdentity(
  left: { readonly dev: number; readonly ino: number },
  right: { readonly dev: number; readonly ino: number },
): boolean {
  return left.dev === right.dev && left.ino === right.ino
}

async function assertRealDirectoryInfo(path: string, label: string) {
  const info = await lstat(path)
  if (info.isSymbolicLink()) throw new Error(label + ' must not be a symbolic link or junction')
  if (!info.isDirectory()) throw new Error(label + ' must be a real directory')
  return info
}

/** Immutable identity captured immediately after a directory is created or published. */
export interface AgentDirectoryCleanupToken {
  readonly path: string
  readonly canonicalParent: string
  readonly canonicalPath: string
  readonly parentDevice: number
  readonly parentInode: number
  readonly device: number
  readonly inode: number
}

export interface SafeAgentDirectoryCleanupOptions {
  readonly removeDirectory?: ((path: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>) | undefined
  readonly allowMissing?: boolean | undefined
  readonly label?: string | undefined
}

/** Capture the canonical parent, canonical path and filesystem identity of a real directory. */
export async function createAgentDirectoryCleanupToken(
  path: string,
  expectedCanonicalParent: string,
  label = 'Agent directory',
): Promise<AgentDirectoryCleanupToken> {
  const target = resolve(path)
  const parent = dirname(target)
  await assertSafePackageChild(parent, target, expectedCanonicalParent, label)
  const parentInfo = await assertRealDirectoryInfo(parent, label + ' parent')
  const targetInfo = await assertRealDirectoryInfo(target, label)
  return Object.freeze({
    path: target,
    canonicalParent: expectedCanonicalParent,
    canonicalPath: realpathSync.native(target),
    parentDevice: parentInfo.dev,
    parentInode: parentInfo.ino,
    device: targetInfo.dev,
    inode: targetInfo.ino,
  })
}

/**
 * Revalidate a directory and its complete parent chain immediately before cleanup.
 * A publication token additionally binds cleanup to the exact filesystem identity
 * captured at creation/publication time. Any link, replacement or containment
 * mismatch fails closed before the cleanup callback is invoked.
 */
export async function safelyRemoveAgentDirectory(
  path: string,
  expectedCanonicalParentOrToken: string | AgentDirectoryCleanupToken,
  options: SafeAgentDirectoryCleanupOptions = {},
): Promise<void> {
  const label = options.label ?? 'Agent directory'
  const target = resolve(path)
  const token = typeof expectedCanonicalParentOrToken === 'string' ? undefined : expectedCanonicalParentOrToken
  if (token && !samePath(token.path, target)) {
    throw new Error(label + ' cleanup token does not match the requested path')
  }
  const expectedCanonicalParent = token?.canonicalParent ?? expectedCanonicalParentOrToken as string
  const parent = dirname(target)
  await assertPackageParent(parent, expectedCanonicalParent, label + ' parent')
  const removeDirectory = options.removeDirectory ?? (async (directory: string) => {
    await rm(directory, { recursive: true, force: true })
  })

  let before
  try {
    before = await assertRealDirectoryInfo(target, label)
  } catch (error) {
    if (options.allowMissing === true && isMissing(error)) {
      // The target was confirmed absent. Do not hand its path to a recursive
      // remover: another process may create a new directory in the gap, and
      // deleting that replacement would violate the missing-target contract.
      return
    }
    throw error
  }
  const canonicalPath = realpathSync.native(target)
  assertStrictChild(expectedCanonicalParent, canonicalPath, label)
  if (token) {
    if (!samePath(token.canonicalPath, canonicalPath) || token.device !== before.dev || token.inode !== before.ino) {
      throw new Error(label + ' changed after its cleanup token was issued')
    }
    const parentInfo = await assertRealDirectoryInfo(parent, label + ' parent')
    if (parentInfo.dev !== token.parentDevice || parentInfo.ino !== token.parentInode) {
      throw new Error(label + ' parent changed after its cleanup token was issued')
    }
  }

  const after = await assertRealDirectoryInfo(target, label)
  if (!sameDirectoryIdentity(before, after) || !samePath(realpathSync.native(target), canonicalPath)) {
    throw new Error(label + ' changed while cleanup was being validated')
  }
  await assertPackageParent(parent, expectedCanonicalParent, label + ' parent')
  await removeDirectory(target, { recursive: true, force: true })
}

/** Remove only a confirmed empty directory when no identity token could be issued. */
export async function safelyRemoveEmptyAgentDirectory(
  path: string,
  expectedCanonicalParent: string,
  options: { readonly allowMissing?: boolean; readonly label?: string } = {},
): Promise<void> {
  const label = options.label ?? 'Agent directory'
  const target = resolve(path)
  const parent = dirname(target)
  await assertPackageParent(parent, expectedCanonicalParent, label + ' parent')
  let before
  try {
    before = await assertRealDirectoryInfo(target, label)
  } catch (error) {
    if (options.allowMissing === true && isMissing(error)) return
    throw error
  }
  const canonicalPath = realpathSync.native(target)
  assertStrictChild(expectedCanonicalParent, canonicalPath, label)
  if ((await readdir(target)).length !== 0) throw new Error(label + ' is no longer empty; cleanup was refused')
  const after = await assertRealDirectoryInfo(target, label)
  if (!sameDirectoryIdentity(before, after) || !samePath(realpathSync.native(target), canonicalPath)) {
    throw new Error(label + ' changed while empty-directory cleanup was being validated')
  }
  await assertPackageParent(parent, expectedCanonicalParent, label + ' parent')
  await rmdir(target)
}

async function assertAgentDirectoryToken(
  path: string,
  token: AgentDirectoryCleanupToken,
  label: string,
): Promise<void> {
  const current = await createAgentDirectoryCleanupToken(path, token.canonicalParent, label)
  if (!samePath(current.canonicalPath, token.canonicalPath)
    || current.parentDevice !== token.parentDevice
    || current.parentInode !== token.parentInode
    || current.device !== token.device
    || current.inode !== token.inode) {
    throw new Error(label + ' changed after its identity token was issued')
  }
}

async function writeEntry(root: string, entry: StoredZipEntry, packageParent: string, expectedCanonicalParent: string): Promise<void> {
  assertSafeEntryName(entry.name)
  await assertSafePackageChild(packageParent, root, expectedCanonicalParent, 'Agent package staging directory')
  const target = join(root, ...entry.name.split('/'))
  const targetDirectory = dirname(target)
  await assertRealDirectoryChain(targetDirectory, 'Agent package staging directory', true)
  await mkdir(targetDirectory, { recursive: true })
  await assertSafePackageChild(packageParent, root, expectedCanonicalParent, 'Agent package staging directory')
  await assertRealDirectoryChain(targetDirectory, 'Agent package staging directory')
  await writeFile(target, entry.data, { flag: 'wx' })
}

export interface AgentPackageDirectoryPublication {
  readonly snapshot: AgentPackageDirectorySnapshot
  readonly warnings: readonly string[]
  readonly complete: boolean
}

export interface AgentPackageDirectoryOptions {
  readonly onPublished?: ((publication: AgentDirectoryCleanupToken) => void) | undefined
  readonly removeDirectory?: ((path: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>) | undefined
  /** Prepared complete-package entries; when present, the returned manifest verifies the complete member set. */
  readonly entries?: readonly StoredZipEntry[] | undefined
  readonly contentsSchemaVersion?: number | undefined
  /** Build from the same validated directory bytes instead of reading the directory again. */
  readonly buildManifest?: ((publication: AgentPackageDirectoryPublication) => Promise<VerifiedAgentPackageManifest>) | undefined
}

const directoryQueues = new Map<string, Promise<void>>()

async function withDirectoryQueue<T>(destination: string, operation: () => Promise<T>): Promise<T> {
  const previous = directoryQueues.get(destination) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  const tail = previous.then(() => current)
  directoryQueues.set(destination, tail)
  await previous
  try {
    return await operation()
  } finally {
    release()
    if (directoryQueues.get(destination) === tail) directoryQueues.delete(destination)
  }
}

/** Publish a directly openable delivery folder without replacing existing destinations; valid folders are adopted. */
export async function createAgentPackageDirectory(
  state: AgentTaskState,
  packagePath: string,
  now = new Date().toISOString(),
  options: AgentPackageDirectoryOptions = {},
): Promise<VerifiedAgentPackageManifest> {
  const destination = resolve(packagePath.trim())
  return withDirectoryQueue(destination, async () => {
    const destinationParent = dirname(destination)
    await assertRealDirectoryChain(destinationParent, 'Agent package destination parent', true)
    await mkdir(destinationParent, { recursive: true })
    await assertRealDirectoryChain(destinationParent, 'Agent package destination parent')
    const expectedCanonicalParent = realpathSync.native(destinationParent)
    await assertSafePackageChild(destinationParent, destination, expectedCanonicalParent, 'Agent package destination', true)
    await verifyAgentAssetReferences(state.assets)
    const entries = options.entries ?? await buildAgentPackageEntries(state, now, undefined, options.contentsSchemaVersion)
    await assertPackageParent(destinationParent, expectedCanonicalParent, 'Agent package destination parent')
    let temporary: string | undefined
    let temporaryToken: AgentDirectoryCleanupToken | undefined
    let reservedByThisCall = false
    let publishedByThisCall = false
    let reservationToken: AgentDirectoryCleanupToken | undefined
    let publicationToken: AgentDirectoryCleanupToken | undefined
    const warnings: string[] = []
    const removeDirectory = options.removeDirectory ?? (async (path: string) => {
      await rm(path, { recursive: true, force: true })
    })
    const removeTemporary = async (): Promise<void> => {
      if (!temporary) return
      try {
        if (temporaryToken) {
          await safelyRemoveAgentDirectory(temporary, temporaryToken, {
            removeDirectory,
            allowMissing: true,
            label: 'Agent package staging directory',
          })
        } else {
          await safelyRemoveEmptyAgentDirectory(temporary, expectedCanonicalParent, {
            allowMissing: true,
            label: 'Agent package staging directory',
          })
        }
      } catch (error) {
        if (!isMissing(error)) warnings.push('Package staging directory cleanup failed; staging was preserved at ' + temporary + ': ' + errorMessage(error))
      }
    }
    const assertPublicationPaths = async (allowMissingDestination: boolean): Promise<void> => {
      if (!temporary || !temporaryToken) throw new Error('Agent package staging directory identity is unavailable')
      await assertAgentDirectoryToken(temporary, temporaryToken, 'Agent package staging directory')
      if (reservedByThisCall && reservationToken) {
        await assertAgentDirectoryToken(destination, reservationToken, 'Agent package destination reservation')
      } else {
        await assertSafePackageChild(destinationParent, destination, expectedCanonicalParent, 'Agent package destination', allowMissingDestination)
      }
    }
    const buildManifest = async (snapshot: AgentPackageDirectorySnapshot): Promise<VerifiedAgentPackageManifest> => {
      const complete = options.entries !== undefined
      await verifyAgentPackageDirectorySnapshotAsync(state, snapshot, snapshot.createdAt, undefined, complete, options.contentsSchemaVersion)
      if (options.buildManifest) return options.buildManifest({ snapshot, warnings: [...warnings], complete })
      return buildAgentPackageManifest(state, snapshot.path, snapshot.createdAt, warnings, complete, options.contentsSchemaVersion)
    }
    try {
      const staging = await mkdtemp(join(destinationParent, '.' + basename(destination) + '.tmp-'))
      temporary = staging
      temporaryToken = await createAgentDirectoryCleanupToken(
        staging,
        expectedCanonicalParent,
        'Agent package staging directory',
      )
      for (const entry of entries) await writeEntry(staging, entry, destinationParent, expectedCanonicalParent)
      try {
        // mkdir is the no-replace reservation on every platform. POSIX rename may
        // replace an empty directory, so it is only ever used on our own empty reservation.
        await assertSafePackageChild(destinationParent, destination, expectedCanonicalParent, 'Agent package destination', true)
        await mkdir(destination)
        reservedByThisCall = true
        reservationToken = await createAgentDirectoryCleanupToken(
          destination,
          expectedCanonicalParent,
          'Agent package destination reservation',
        )
      } catch (reservationError) {
        if (!(reservationError instanceof Error && 'code' in reservationError && reservationError.code === 'EEXIST')) throw reservationError
        await assertSafePackageChild(destinationParent, destination, expectedCanonicalParent, 'Agent package destination')
        const existingRoot = await lstat(destination)
        let linkTarget: string | undefined
        try { linkTarget = await readlink(destination) } catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'EINVAL')) throw error
        }
        if (existingRoot.isSymbolicLink() || linkTarget !== undefined) throw new Error('Agent package path must not be a symbolic link')
        const normalizedDestination = realpathSync.native(destination)
        if (process.platform === 'win32' ? normalizedDestination.toLowerCase() !== destination.toLowerCase() : normalizedDestination !== destination) {
          throw new Error('Agent package path must not be a symbolic link')
        }
        const snapshot = await readAgentPackageDirectorySnapshot(destination)
        await removeTemporary()
        return await buildManifest(snapshot)
      }
      if (process.platform === 'win32') {
        try {
          await assertPublicationPaths(false)
          await rename(staging, destination)
        } catch (renameError) {
          if (!isAdoptableDestinationConflict(renameError)) throw renameError
          // Windows cannot replace the reserved empty directory. Remove only
          // our empty reservation; rmdir fails closed if it is no longer empty.
          if (!reservationToken) throw new Error('Agent package destination reservation identity is unavailable')
          await safelyRemoveAgentDirectory(destination, reservationToken, {
            removeDirectory: async (path) => { await rmdir(path) },
            label: 'Agent package destination reservation',
          })
          reservedByThisCall = false
          await assertPublicationPaths(true)
          await rename(staging, destination)
        }
      } else {
        await assertPublicationPaths(false)
        await rename(staging, destination)
      }
      publishedByThisCall = true
      publicationToken = await createAgentDirectoryCleanupToken(destination, expectedCanonicalParent, 'Agent package destination')
      options.onPublished?.(publicationToken)
      const snapshot = await readAgentPackageDirectorySnapshot(destination)
      return await buildManifest(snapshot)
    } catch (error) {
      const errors: unknown[] = error instanceof AggregateError ? [...error.errors] : [error]
      // Publication has escaped this helper. Without the task lease/CAS that
      // owns commit decisions, deleting here can race another process that
      // adopted and completed the same package. Preserve it for leased
      // recovery instead of rolling it back outside that ownership boundary.
      if (!publishedByThisCall && reservedByThisCall) {
        if (!reservationToken) {
          try {
            await safelyRemoveEmptyAgentDirectory(destination, expectedCanonicalParent, {
              allowMissing: true,
              label: 'Agent package destination reservation',
            })
          } catch (rollbackError) {
            if (!isMissing(rollbackError)) errors.push(new Error('Agent package destination reservation cleanup failed; reservation was preserved at ' + destination + ': ' + errorMessage(rollbackError)))
          }
        } else {
          try {
            await safelyRemoveAgentDirectory(destination, reservationToken, {
              removeDirectory: async (path) => { await rmdir(path) },
              allowMissing: true,
              label: 'Agent package destination reservation',
            })
          } catch (rollbackError) { if (!isMissing(rollbackError)) errors.push(rollbackError) }
        }
      }
      await removeTemporary()
      for (const warning of warnings) errors.push(new Error(warning))
      if (errors.length === 1) throw errors[0]
      throw new AggregateError(errors, 'Agent package directory publication or verification failed')
    }
  })
}
