import { buildPackageContactSheet } from '../image-runtime/index.ts'
import {
  assertAgentPackageContactSheetMetadata,
  readAgentPackageContactSheetMetadata,
  type AgentPackagePreviewAssetMetadata,
  type AgentPackagePreviewMetadata,
} from './contactSheetJpeg.ts'
import type { AgentAssetReference } from './interaction.ts'

export {
  assertAgentPackageContactSheetMetadata,
  readAgentPackageContactSheetMetadata,
  type AgentPackagePreviewAssetMetadata,
  type AgentPackagePreviewMetadata,
}

export interface AgentPackagePreviewAsset {
  readonly asset: AgentAssetReference
  readonly data: Buffer
}

export async function buildAgentPackageContactSheet(assets: readonly AgentPackagePreviewAsset[]): Promise<Buffer> {
  if (assets.length === 0) throw new Error('A complete package contact sheet requires at least one asset')
  const result = await buildPackageContactSheet({
    assets: assets.map(({ asset, data }) => ({ asset, dataBase64: data.toString('base64') })),
  })
  const bytes = Buffer.from(result.dataBase64, 'base64')
  assertAgentPackageContactSheetMetadata(assets.map((item) => item.asset), bytes)
  return bytes
}

export async function verifyAgentPackageContactSheet(assets: readonly AgentPackagePreviewAsset[], bytes: Buffer): Promise<void> {
  const expected = await buildAgentPackageContactSheet(assets)
  if (!bytes.equals(expected)) throw new Error('Contact sheet JPEG does not match the deterministic complete-package preview')
}
