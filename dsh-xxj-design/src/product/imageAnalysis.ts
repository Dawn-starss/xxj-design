import { analyzeProductImage as runAnalyzeProductImage } from '../image-runtime/index.ts'
import { productFactsSchema } from '../core/schemas.ts'
import type { ProductFact, ProductFacts, ProductSourceImage } from '../core/types.ts'

export interface AnalyzeProductImageInput {
  imagePath: string
  productId?: string
  userFacts?: ProductFact[]
  forbiddenClaims?: string[]
}

export interface LocalImageAnalysis {
  sourceImage: ProductSourceImage
  facts: ProductFact[]
  observedVisuals: string[]
  uncertainties: string[]
  forbiddenClaims: string[]
  metrics: {
    brightness: number
    contrast: number
    edgeDensity: number
    backgroundType: 'white' | 'light' | 'dark' | 'color'
    backgroundHex: string
    backgroundRatio: number
    dominantColors: Array<{ hex: string; ratio: number }>
  }
}

export async function analyzeProductImage(input: AnalyzeProductImageInput): Promise<LocalImageAnalysis> {
  return runAnalyzeProductImage(input)
}

export function toProductFacts(analysis: LocalImageAnalysis, productId?: string): ProductFacts {
  return productFactsSchema.parse({
    productId: productId ?? 'product_' + analysis.sourceImage.hash.slice(0, 12),
    sourceImages: [analysis.sourceImage],
    facts: analysis.facts,
    observedVisuals: analysis.observedVisuals,
    uncertainties: analysis.uncertainties,
    forbiddenClaims: analysis.forbiddenClaims,
    skuMetadata: [],
  })
}
