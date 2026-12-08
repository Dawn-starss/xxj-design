import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import sharp from 'sharp'
import { sha256 } from '../../core/hash.ts'
import { productFactsSchema } from '../../core/schemas.ts'
import type { ProductFact, ProductFacts, ProductSourceImage } from '../../core/types.ts'

export interface AnalyzeProductImageInput {
  imagePath: string
  productId?: string
  userFacts?: ProductFact[]
  forbiddenClaims?: string[]
}

interface ColorBucket {
  count: number
  r: number
  g: number
  b: number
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

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function toHex(r: number, g: number, b: number): string {
  const red = clampChannel(r).toString(16).padStart(2, '0')
  const green = clampChannel(g).toString(16).padStart(2, '0')
  const blue = clampChannel(b).toString(16).padStart(2, '0')
  return '#' + red + green + blue
}

function grayscale(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function colorDistance(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  return Math.sqrt((r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2)
}

function quantizeColors(data: Buffer, channels: number): Array<{ hex: string; ratio: number }> {
  const buckets = new Map<number, ColorBucket>()
  const pixelCount = Math.floor(data.length / channels)
  for (let offset = 0; offset < data.length; offset += channels) {
    const r = data[offset] ?? 0
    const g = data[offset + 1] ?? 0
    const b = data[offset + 2] ?? 0
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)
    const bucket = buckets.get(key)
    if (bucket) {
      bucket.count += 1
      bucket.r += r
      bucket.g += g
      bucket.b += b
    } else {
      buckets.set(key, { count: 1, r, g, b })
    }
  }
  return [...buckets.values()]
    .sort((left, right) => right.count - left.count)
    .slice(0, 5)
    .map((bucket) => ({
      hex: toHex(bucket.r / bucket.count, bucket.g / bucket.count, bucket.b / bucket.count),
      ratio: bucket.count / Math.max(1, pixelCount),
    }))
}

function averageCorners(data: Buffer, info: { width: number; height: number; channels: number }): { r: number; g: number; b: number } {
  const { width, height, channels } = info
  const points = [
    [0, 0],
    [width - 1, 0],
    [0, height - 1],
    [width - 1, height - 1],
  ] as const
  let r = 0
  let g = 0
  let b = 0
  for (const [x, y] of points) {
    const offset = (y * width + x) * channels
    r += data[offset] ?? 0
    g += data[offset + 1] ?? 0
    b += data[offset + 2] ?? 0
  }
  return { r: r / points.length, g: g / points.length, b: b / points.length }
}

function fact(key: string, value: string, sourceImageId: string, confidence: ProductFact['confidence'] = 'high'): ProductFact {
  return {
    key,
    value,
    source: 'image',
    confidence,
    evidenceRefs: ['source:' + sourceImageId],
    requiresUserConfirmation: false,
  }
}

export async function analyzeProductImage(input: AnalyzeProductImageInput): Promise<LocalImageAnalysis> {
  const absolutePath = resolve(input.imagePath)
  const fileBytes = await readFile(absolutePath)
  const hash = sha256(fileBytes)
  const metadata = await sharp(absolutePath).metadata()
  if (!metadata.width || !metadata.height) throw new Error('Unable to read image dimensions: ' + absolutePath)

  const sourceImage: ProductSourceImage = {
    id: 'source_' + hash.slice(0, 16),
    path: absolutePath,
    hash,
    width: metadata.width,
    height: metadata.height,
  }

  const { data, info } = await sharp(absolutePath)
    .resize(96, 96, { fit: 'inside' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })

  const channels = info.channels
  const pixelCount = info.width * info.height
  const dominantColors = quantizeColors(data, channels)
  const corner = averageCorners(data, info)
  let brightnessTotal = 0
  let brightnessSquaredTotal = 0
  let backgroundMatches = 0
  for (let offset = 0; offset < data.length; offset += channels) {
    const r = data[offset] ?? 0
    const g = data[offset + 1] ?? 0
    const b = data[offset + 2] ?? 0
    const gray = grayscale(r, g, b)
    brightnessTotal += gray
    brightnessSquaredTotal += gray * gray
    if (colorDistance(r, g, b, corner.r, corner.g, corner.b) <= 48) backgroundMatches += 1
  }
  const brightness = brightnessTotal / Math.max(1, pixelCount)
  const contrast = Math.sqrt(Math.max(0, brightnessSquaredTotal / Math.max(1, pixelCount) - brightness ** 2))
  const backgroundRatio = backgroundMatches / Math.max(1, pixelCount)

  let edgeComparisons = 0
  let edgeHits = 0
  for (let y = 1; y < info.height; y += 1) {
    for (let x = 1; x < info.width; x += 1) {
      const currentOffset = (y * info.width + x) * channels
      const leftOffset = (y * info.width + x - 1) * channels
      const topOffset = ((y - 1) * info.width + x) * channels
      const current = grayscale(data[currentOffset] ?? 0, data[currentOffset + 1] ?? 0, data[currentOffset + 2] ?? 0)
      const left = grayscale(data[leftOffset] ?? 0, data[leftOffset + 1] ?? 0, data[leftOffset + 2] ?? 0)
      const top = grayscale(data[topOffset] ?? 0, data[topOffset + 1] ?? 0, data[topOffset + 2] ?? 0)
      edgeComparisons += 2
      if (Math.abs(current - left) > 32) edgeHits += 1
      if (Math.abs(current - top) > 32) edgeHits += 1
    }
  }
  const edgeDensity = edgeHits / Math.max(1, edgeComparisons)
  const cornerMin = Math.min(corner.r, corner.g, corner.b)
  const backgroundType: LocalImageAnalysis['metrics']['backgroundType'] =
    cornerMin > 235 && backgroundRatio > 0.45 ? 'white' : brightness > 205 ? 'light' : brightness < 70 ? 'dark' : 'color'
  const backgroundHex = toHex(corner.r, corner.g, corner.b)
  const dominantColorText = dominantColors.map((color) => color.hex + ' (' + Math.round(color.ratio * 100) + '%)').join('、')

  const facts: ProductFact[] = [
    fact('image.width', String(metadata.width), sourceImage.id),
    fact('image.height', String(metadata.height), sourceImage.id),
    fact('image.dominant_colors', dominantColorText || '未能估计', sourceImage.id),
    fact('image.background', backgroundType + ' / ' + backgroundHex + ' / ratio=' + backgroundRatio.toFixed(3), sourceImage.id, 'medium'),
    fact('image.edge_density', edgeDensity.toFixed(4), sourceImage.id),
    ...(input.userFacts ?? []),
  ]

  const observedVisuals = [
    '原图尺寸 ' + metadata.width + '×' + metadata.height,
    '本地像素主色：' + (dominantColorText || '未能估计'),
    '平均亮度 ' + brightness.toFixed(1) + '，对比度 ' + contrast.toFixed(1),
    '边缘密度 ' + edgeDensity.toFixed(4),
    '背景估计 ' + backgroundType + '（' + backgroundHex + '，相似像素占比 ' + Math.round(backgroundRatio * 100) + '%）',
  ]
  const uncertainties = [
    '本地像素分析不能可靠判断材质、工艺、真实尺寸、功能或认证。',
    '未进行商品分割；背景判断仅来自像素统计，商品语义需要人工确认。',
    '输出白底图如采用纯白画布合成，不代表已完成平台白底图合规审核。',
  ]
  const forbiddenClaims = [
    '未经验证的材质',
    '未经验证的工艺',
    '未经验证的尺寸',
    '未经验证的功能',
    '认证',
    '销量',
    '价格',
    '促销',
    ...(input.forbiddenClaims ?? []),
  ]

  const productId = input.productId ?? 'product_' + hash.slice(0, 12)
  const productFacts: ProductFacts = productFactsSchema.parse({
    productId,
    sourceImages: [sourceImage],
    facts,
    observedVisuals,
    uncertainties,
    forbiddenClaims,
    skuMetadata: [],
  })

  return {
    sourceImage,
    facts: productFacts.facts,
    observedVisuals: productFacts.observedVisuals,
    uncertainties: productFacts.uncertainties,
    forbiddenClaims: productFacts.forbiddenClaims,
    metrics: {
      brightness,
      contrast,
      edgeDensity,
      backgroundType,
      backgroundHex,
      backgroundRatio,
      dominantColors,
    },
  }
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
