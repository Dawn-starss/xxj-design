import { renderAsset as runRenderAsset } from '../image-runtime/index.ts'
import type { AssetSpec } from '../core/types.ts'

export interface RenderAssetInput {
  assetSpec: AssetSpec
  sourceImagePath: string
  outputPath: string
}

export async function renderAsset(input: RenderAssetInput): Promise<void> {
  await runRenderAsset(input)
}
