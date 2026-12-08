import { assessSceneFusion as runAssessSceneFusion, reviewAsset as runReviewAsset } from '../image-runtime/index.ts'
import type { AssetSpec, ReviewReport } from '../core/types.ts'

export interface SceneFusionMetrics {
  shadowPresence: number
  edgePollution: number
  scaleReasonableness: number
  productCoverage: number
  bottomRatio: number
  shadowDarkPixelRatio: number
  edgeBackgroundMatchRatio: number
  haloDeviationRatio: number
  reasons: string[]
}

export async function assessSceneFusion(input: { imagePath: string; productLayerPath: string }): Promise<SceneFusionMetrics> {
  return runAssessSceneFusion(input)
}

export async function reviewAsset(assetSpec: AssetSpec, outputPath: string): Promise<ReviewReport> {
  return await runReviewAsset({ assetSpec, outputPath }) as unknown as ReviewReport
}
