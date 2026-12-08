import { resolve } from 'node:path'
import {
  buildAgentCompletePackageManifest,
  verifyAgentAssetReferences,
  type AgentTaskState,
  type VerifiedAgentPackageManifest,
} from './interaction.ts'
import {
  createAgentPackageDirectory,
  safelyRemoveAgentDirectory,
  type AgentDirectoryCleanupToken,
} from './packageDirectory.ts'
import {
  buildAgentPackageArtifactsFromSnapshot,
  buildCompleteAgentPackageEntries,
} from './packageArchive.ts'

export interface AgentCompletePackageOptions {
  readonly onDirectoryPublished?: ((publication: AgentDirectoryCleanupToken) => void) | undefined
  readonly removeDirectory?: ((path: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>) | undefined
  readonly contentsSchemaVersion?: number | undefined
}

export interface AgentCompletePackageResult {
  readonly manifest: VerifiedAgentPackageManifest
  readonly directoryToken?: AgentDirectoryCleanupToken | undefined
}

/** Publish one deterministic complete delivery folder with preview and frozen evidence files. */
export async function createAgentCompletePackage(
  state: AgentTaskState,
  directoryPath: string,
  now = new Date().toISOString(),
  options: AgentCompletePackageOptions = {},
): Promise<AgentCompletePackageResult> {
  if (state.phase !== 'packaging') throw new Error('Complete packages can only be created during packaging')
  if (state.review.status !== 'passed') throw new Error('Complete packages require a passed review record')
  await verifyAgentAssetReferences(state.assets)
  const entries = await buildCompleteAgentPackageEntries(state, now, undefined, options.contentsSchemaVersion)
  const destination = resolve(directoryPath)
  let directoryToken: AgentDirectoryCleanupToken | undefined

  const manifest = await createAgentPackageDirectory(state, destination, now, {
    entries,
    contentsSchemaVersion: options.contentsSchemaVersion,
    removeDirectory: options.removeDirectory,
    onPublished: (token) => {
      directoryToken = token
      options.onDirectoryPublished?.(token)
    },
    buildManifest: async ({ snapshot, warnings }) => {
      const artifacts = buildAgentPackageArtifactsFromSnapshot(state, snapshot)
      return buildAgentCompletePackageManifest(
        state,
        snapshot.path,
        snapshot.createdAt,
        warnings,
        artifacts,
        artifacts.contentsHash,
        snapshot,
        options.contentsSchemaVersion,
      )
    },
  })
  return { manifest, directoryToken }
}

/** Best-effort cleanup for a same-call failure; callers must hold the task lease and re-check cold state. */
export async function cleanupAgentCompletePackage(
  directoryPath: string,
  directoryToken: AgentDirectoryCleanupToken | undefined,
  options: AgentCompletePackageOptions = {},
): Promise<void> {
  if (!directoryToken) return
  await safelyRemoveAgentDirectory(directoryPath, directoryToken, {
    removeDirectory: options.removeDirectory,
    allowMissing: true,
    label: 'Agent complete package directory',
  })
}
