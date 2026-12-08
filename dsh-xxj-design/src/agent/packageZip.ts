import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { link, lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { sha256 } from '../core/hash.ts'
import { buildAgentPackageManifest, verifyAgentAssetReferences, type AgentTaskState, type VerifiedAgentPackageManifest } from './interaction.ts'
import { assertRealDirectoryChain } from './packageDirectory.ts'
import { buildAgentPackageEntries, buildStoredZip, readAgentPackageCreatedAt, type StoredZipEntry } from './packageArchive.ts'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** Immutable identity for a published ZIP file, captured before ownership leaves this helper. */
export interface AgentFileCleanupToken {
  readonly kind: 'file'
  readonly path: string
  readonly canonicalParent: string
  readonly canonicalPath: string
  readonly parentDevice: number
  readonly parentInode: number
  readonly device: number
  readonly inode: number
  readonly nlink: number
  readonly size: number
  readonly sha256: string
}

export interface SafeAgentFileCleanupOptions {
  readonly removeFile?: ((path: string) => Promise<void>) | undefined
  readonly allowMissing?: boolean | undefined
  readonly label?: string | undefined
}

export async function createAgentFileCleanupToken(
  path: string,
  expectedCanonicalParent: string,
  label = 'Agent package file',
): Promise<AgentFileCleanupToken> {
  const target = resolve(path)
  const parent = dirname(target)
  await assertRealDirectoryChain(parent, label + ' parent')
  if (relative(realpathSync.native(parent), expectedCanonicalParent) !== '') {
    throw new Error(label + ' parent changed while the file was being published')
  }
  const info = await lstat(target)
  if (info.isSymbolicLink()) throw new Error(label + ' must not be a symbolic link or junction')
  if (!info.isFile()) throw new Error(label + ' must be a regular file')
  const canonicalPath = realpathSync.native(target)
  const rel = relative(expectedCanonicalParent, canonicalPath)
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error(label + ' must remain inside its confirmed parent directory')
  }
  const parentInfo = await lstat(parent)
  const bytes = await readFile(target)
  return Object.freeze({
    kind: 'file',
    path: target,
    canonicalParent: expectedCanonicalParent,
    canonicalPath,
    parentDevice: parentInfo.dev,
    parentInode: parentInfo.ino,
    device: info.dev,
    inode: info.ino,
    nlink: info.nlink,
    size: bytes.length,
    sha256: sha256(bytes),
  })
}

/** Revalidate a published file and delete only the exact immutable artifact represented by its token. */
export async function safelyRemoveAgentFile(
  path: string,
  token: AgentFileCleanupToken,
  options: SafeAgentFileCleanupOptions = {},
): Promise<void> {
  const label = options.label ?? 'Agent package file'
  const target = resolve(path)
  if (token.kind !== 'file' || !samePath(token.path, target)) {
    throw new Error(label + ' cleanup token does not match the requested path')
  }
  const parent = dirname(target)
  await assertRealDirectoryChain(parent, label + ' parent')
  if (relative(realpathSync.native(parent), token.canonicalParent) !== '') {
    throw new Error(label + ' parent changed after its cleanup token was issued')
  }
  let before
  try {
    before = await lstat(target)
  } catch (error) {
    if (options.allowMissing === true && isMissing(error)) return
    throw error
  }
  if (before.isSymbolicLink() || !before.isFile()) throw new Error(label + ' must remain a regular non-link file')
  const canonicalPath = realpathSync.native(target)
  const bytes = await readFile(target)
  if (!samePath(canonicalPath, token.canonicalPath)
    || before.dev !== token.device
    || before.ino !== token.inode
    || before.nlink !== token.nlink
    || bytes.length !== token.size
    || sha256(bytes) !== token.sha256) {
    throw new Error(label + ' changed after its cleanup token was issued')
  }
  const parentInfo = await lstat(parent)
  if (parentInfo.dev !== token.parentDevice || parentInfo.ino !== token.parentInode) {
    throw new Error(label + ' parent changed after its cleanup token was issued')
  }
  const after = await lstat(target)
  const afterBytes = await readFile(target)
  if (after.dev !== before.dev || after.ino !== before.ino || after.nlink !== before.nlink
    || !samePath(realpathSync.native(target), canonicalPath)
    || afterBytes.length !== token.size || sha256(afterBytes) !== token.sha256) {
    throw new Error(label + ' changed while cleanup was being validated')
  }
  await (options.removeFile ?? unlink)(target)
}

/** Build a deterministic stored ZIP from verified entries, then bind its real bytes to a trusted manifest. */
export async function createAgentZipPackage(
  state: AgentTaskState,
  packagePath: string,
  now = new Date().toISOString(),
  onPublished?: ((publication: AgentFileCleanupToken) => void) | undefined,
  removeFile: (path: string) => Promise<void> = unlink,
  preparedEntries?: readonly StoredZipEntry[],
): Promise<VerifiedAgentPackageManifest> {
  if (state.phase !== 'packaging') throw new Error('ZIP packages can only be created during packaging')
  if (state.review.status !== 'passed') throw new Error('ZIP packages require a passed review record')
  await verifyAgentAssetReferences(state.assets)
  const entries = preparedEntries ?? await buildAgentPackageEntries(state, now)
  const complete = preparedEntries !== undefined
  const bytes = buildStoredZip(entries, now)
  const destination = resolve(packagePath)
  const destinationParent = dirname(destination)
  await assertRealDirectoryChain(destinationParent, 'Agent ZIP destination parent', true)
  await mkdir(destinationParent, { recursive: true })
  await assertRealDirectoryChain(destinationParent, 'Agent ZIP destination parent')
  const expectedCanonicalParent = realpathSync.native(destinationParent)
  const temporary = destination + '.' + process.pid + '.' + randomUUID() + '.tmp'
  let published = false
  let publicationToken: AgentFileCleanupToken | undefined
  let temporaryCleanupAttempted = false
  let temporaryCleanupError: unknown
  const warnings: string[] = []
  const removeTemporary = async (): Promise<void> => {
    if (temporaryCleanupAttempted) return
    temporaryCleanupAttempted = true
    try {
      await removeFile(temporary)
    } catch (error) {
      if (isMissing(error)) return
      temporaryCleanupError = error
    }
  }
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 })
    let adopted = false
    try {
      await link(temporary, destination)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      adopted = true
    }
    if (adopted) {
      const existingBytes = await readFile(destination)
      const existingCreatedAt = readAgentPackageCreatedAt(existingBytes)
      await removeTemporary()
      if (temporaryCleanupError) warnings.push('Temporary ZIP cleanup failed for ' + temporary + ': ' + errorMessage(temporaryCleanupError))
      return await buildAgentPackageManifest(state, destination, existingCreatedAt, warnings, complete)
    }
    published = true
    await removeTemporary()
    // The temporary hard link is removed before token capture so nlink reflects the
    // final published artifact rather than the transient two-link staging state.
    publicationToken = await createAgentFileCleanupToken(destination, expectedCanonicalParent, 'Agent ZIP package destination')
    onPublished?.(publicationToken)
    if (temporaryCleanupError) warnings.push('Temporary ZIP cleanup failed for ' + temporary + ': ' + errorMessage(temporaryCleanupError))
    return await buildAgentPackageManifest(state, destination, now, warnings, complete)
  } catch (error) {
    const errors: unknown[] = error instanceof AggregateError ? [...error.errors] : [error]
    if (published) {
      if (!publicationToken) {
        errors.push(new Error('Agent ZIP publication token is unavailable; published ZIP was preserved at ' + destination))
      } else {
        try {
          await safelyRemoveAgentFile(destination, publicationToken, { removeFile, label: 'Agent ZIP package destination' })
        } catch (cleanupError) {
          if (!isMissing(cleanupError)) errors.push(cleanupError)
        }
      }
    }
    if (temporaryCleanupError) errors.push(temporaryCleanupError)
    else {
      await removeTemporary()
      if (temporaryCleanupError) errors.push(temporaryCleanupError)
    }
    if (errors.length === 1) throw errors[0]
    throw new AggregateError(errors, 'Agent ZIP package publication cleanup failed')
  }
}
