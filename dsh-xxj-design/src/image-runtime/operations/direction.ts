import { readFile } from 'node:fs/promises'
import sharp, { type Metadata, type Sharp } from 'sharp'
import { sha256 } from '../../core/hash.ts'
import { stableJson } from '../../core/ids.ts'
import type { DirectionCandidate } from '../../strategy/directionCandidates.ts'
import {
  AGENT_DIRECTION_SAMPLE_SCORER_NAME,
  AGENT_DIRECTION_SAMPLE_SCORER_VERSION,
  LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION,
  OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION,
  type DirectionSampleScorerMetrics,
} from '../../agent/directionSampleScorerSchema.ts'

export interface DirectionSampleScorerSourceImage {
  readonly id: string
  readonly path: string
  readonly hash: string
  readonly width: number
  readonly height: number
}

export interface DirectionSampleInput {
  readonly candidate: DirectionCandidate
  readonly sourceImage: DirectionSampleScorerSourceImage
  readonly imagePath: string
  readonly imageHash: string
  readonly width: number
  readonly height: number
  readonly scorerVersion?: typeof AGENT_DIRECTION_SAMPLE_SCORER_VERSION | typeof LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION
}

/** Parameters accepted by the child-process direction scoring RPC. */
export type DirectionSampleRpcInput = {
  readonly candidate: DirectionCandidate
  readonly sourceImage: DirectionSampleScorerSourceImage
  readonly imagePath: string
  readonly imageHash: string
  readonly width: number
  readonly height: number
  readonly sourceDataBase64?: string
  readonly sampleDataBase64?: string
  readonly scorerVersion?: typeof AGENT_DIRECTION_SAMPLE_SCORER_VERSION | typeof LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION | typeof OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION
}

export interface DirectionSampleScores {
  productFidelity: number
  brandFit: number
  platformReadability: number
  composition: number
  differentiation: number
  /** D4.5: only present for scorer v4; AI-look proxy, gated against style baselines. */
  realism?: number
}

export interface DirectionSampleScorerResult {
  scores: DirectionSampleScores
  issues: string[]
  scorer: {
    name: typeof AGENT_DIRECTION_SAMPLE_SCORER_NAME
    version: typeof AGENT_DIRECTION_SAMPLE_SCORER_VERSION | typeof LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION | typeof OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION
    sourceImageHash: string
    sampleImageHash: string
    metrics: DirectionSampleScorerMetrics
    rawMetrics: DirectionSampleScorerMetrics
    metricsHash: string
  }
}

type MetricKey = keyof DirectionSampleScorerMetrics
type ScorerVersion = typeof AGENT_DIRECTION_SAMPLE_SCORER_VERSION | typeof LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION | typeof OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION

interface DecodedImage {
  readonly pixels: Buffer
  readonly luminance: Float64Array
  readonly edges: Float64Array
  readonly meanLuminance: number
  readonly contrast: number
  readonly edgeDensity: number
  readonly normalizedEdgeDensity: number
  readonly saturation: number
  readonly warmth: number
  readonly backgroundUniformity: number
  readonly foregroundRatio: number
  readonly centerOffset: number
  readonly minimumMargin: number
  readonly dominantColors: Array<[number, number, number]>
  readonly highFrequencyRatio: number
  readonly noiseFloor: number
  readonly shadowGradientContinuity: number
  readonly oversaturationRatio: number
  readonly haloRatio: number
  readonly bottomRatio: number
}

const analysisSize = 64

function clamp(value: number, minimum = 0, maximum = 1): number {
  return Math.max(minimum, Math.min(maximum, value))
}

function roundScore(value: number): number {
  return Math.round(clamp(value, 0, 100) * 100) / 100
}

function roundMetric(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** Reproduces the version-2 display rounding, including its historical clamp bug. */
function roundLegacyMetric(value: number, digits: number): number {
  return roundScore(value * (10 ** digits)) / (10 ** digits)
}

function triangular(value: number, target: number, tolerance: number): number {
  return clamp(1 - Math.abs(value - target) / tolerance)
}

function parseHexColor(value: string): [number, number, number] | undefined {
  const normalized = value.trim().replace(/^#/, '')
  if (!/^[a-f0-9]{6}$/i.test(normalized)) return undefined
  return [Number.parseInt(normalized.slice(0, 2), 16), Number.parseInt(normalized.slice(2, 4), 16), Number.parseInt(normalized.slice(4, 6), 16)]
}

function colorDistance(a: [number, number, number], b: [number, number, number]): number {
  return Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2)
}

function averageColor(pixels: Buffer, indices: number[]): [number, number, number] {
  const totals: [number, number, number] = [0, 0, 0]
  for (const index of indices) {
    totals[0] += pixels[index * 3]!
    totals[1] += pixels[index * 3 + 1]!
    totals[2] += pixels[index * 3 + 2]!
  }
  return [totals[0] / indices.length, totals[1] / indices.length, totals[2] / indices.length]
}

async function verifyImageReference(bytes: Buffer, expectedWidth: number, expectedHeight: number): Promise<Metadata> {
  const metadata = await sharp(bytes).metadata()
  if (metadata.width !== expectedWidth || metadata.height !== expectedHeight) {
    throw new Error('Direction sample scorer image dimensions do not match the verified reference')
  }
  if (metadata.hasAlpha) {
    throw new Error('Direction sample scorer does not accept images with alpha channels')
  }
  return metadata
}

function srgbPipeline(bytes: Buffer, metadata: Metadata): Sharp {
  const pipeline = sharp(bytes).removeAlpha()
  return metadata.space === 'srgb' ? pipeline : pipeline.toColourspace('srgb')
}

async function decodeFullResolutionPixels(bytes: Buffer, expectedWidth: number, expectedHeight: number): Promise<Buffer> {
  const metadata = await verifyImageReference(bytes, expectedWidth, expectedHeight)
  const decoded = await srgbPipeline(bytes, metadata).raw().toBuffer({ resolveWithObject: true })
  if (decoded.info.width !== expectedWidth || decoded.info.height !== expectedHeight) {
    throw new Error('Direction sample scorer decoded dimensions do not match the verified reference')
  }
  return decoded.data
}

async function decodeCanonicalPixels(bytes: Buffer, expectedWidth: number, expectedHeight: number): Promise<Buffer> {
  const metadata = await verifyImageReference(bytes, expectedWidth, expectedHeight)
  const decoded = await srgbPipeline(bytes, metadata).resize(analysisSize, analysisSize, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true })
  return decoded.data
}

/** Hashes decoded visible pixels after deterministic normalization, independent of PNG encoding. */
export async function computeDirectionPixelHash(bytes: Buffer, expectedWidth: number, expectedHeight: number): Promise<string> {
  const pixels = await decodeFullResolutionPixels(bytes, expectedWidth, expectedHeight)
  return sha256(Buffer.concat([Buffer.from(expectedWidth + 'x' + expectedHeight + '\0'), pixels]))
}

/** Hashes base64-encoded bytes for the image runtime's JSON-only protocol. */
export async function computeDirectionPixelHashRpc(input: {
  readonly dataBase64: string
  readonly width: number
  readonly height: number
}): Promise<{ hash: string }> {
  return { hash: await computeDirectionPixelHash(Buffer.from(input.dataBase64, 'base64'), input.width, input.height) }
}

async function decodeImage(bytes: Buffer, expectedWidth: number, expectedHeight: number): Promise<DecodedImage> {
  const pixels = await decodeCanonicalPixels(bytes, expectedWidth, expectedHeight)
  const luminance = new Float64Array(analysisSize * analysisSize)
  let luminanceTotal = 0
  let luminanceSquaredTotal = 0
  let saturationTotal = 0
  let oversaturatedCount = 0
  let warmthCount = 0
  for (let index = 0; index < luminance.length; index += 1) {
    const red = pixels[index * 3]!
    const green = pixels[index * 3 + 1]!
    const blue = pixels[index * 3 + 2]!
    const value = 0.2126 * red + 0.7152 * green + 0.0722 * blue
    luminance[index] = value
    luminanceTotal += value
    luminanceSquaredTotal += value * value
    const maximum = Math.max(red, green, blue)
    const minimum = Math.min(red, green, blue)
    const pixelSaturation = maximum === 0 ? 0 : (maximum - minimum) / maximum
    saturationTotal += pixelSaturation
    if (pixelSaturation > 0.75) oversaturatedCount += 1
    if (red >= green && green >= blue) warmthCount += 1
  }
  const meanLuminance = luminanceTotal / luminance.length
  const contrast = Math.sqrt(Math.max(0, luminanceSquaredTotal / luminance.length - meanLuminance ** 2))
  const edges = new Float64Array(luminance.length)
  let edgeTotal = 0
  for (let y = 1; y < analysisSize - 1; y += 1) {
    for (let x = 1; x < analysisSize - 1; x += 1) {
      const index = y * analysisSize + x
      const gradientX = luminance[index + 1]! - luminance[index - 1]!
      const gradientY = luminance[index + analysisSize]! - luminance[index - analysisSize]!
      const magnitude = Math.sqrt(gradientX * gradientX + gradientY * gradientY)
      edges[index] = magnitude
      edgeTotal += magnitude
    }
  }
  const laplacians: number[] = []
  let laplacianTotal = 0
  let shadowSmoothTotal = 0
  let shadowCount = 0
  for (let y = 1; y < analysisSize - 1; y += 1) {
    for (let x = 1; x < analysisSize - 1; x += 1) {
      const index = y * analysisSize + x
      const center = luminance[index]!
      const laplacian = Math.abs(4 * center - luminance[index - 1]! - luminance[index + 1]! - luminance[index - analysisSize]! - luminance[index + analysisSize]!)
      laplacians.push(laplacian)
      laplacianTotal += laplacian
      if (center < meanLuminance) {
        const gradientX = Math.abs(luminance[index + 1]! - luminance[index - 1]!)
        const gradientY = Math.abs(luminance[index + analysisSize]! - luminance[index - analysisSize]!)
        shadowSmoothTotal += 1 - clamp(laplacian / (gradientX + gradientY + 8))
        shadowCount += 1
      }
    }
  }
  laplacians.sort((a, b) => a - b)
  const noiseMedian = laplacians.length === 0 ? 0 : laplacians[Math.floor(laplacians.length / 2)]!
  const borderIndices: number[] = []
  for (let x = 0; x < analysisSize; x += 1) {
    borderIndices.push(x, (analysisSize - 1) * analysisSize + x)
  }
  for (let y = 1; y < analysisSize - 1; y += 1) {
    borderIndices.push(y * analysisSize, y * analysisSize + analysisSize - 1)
  }
  const background = averageColor(pixels, borderIndices)
  let backgroundDistanceTotal = 0
  for (const index of borderIndices) {
    backgroundDistanceTotal += colorDistance([pixels[index * 3]!, pixels[index * 3 + 1]!, pixels[index * 3 + 2]!], background)
  }
  let foregroundCount = 0
  let sumX = 0
  let sumY = 0
  let minimumX = analysisSize
  let maximumX = -1
  let minimumY = analysisSize
  let maximumY = -1
  for (let y = 0; y < analysisSize; y += 1) {
    for (let x = 0; x < analysisSize; x += 1) {
      const index = y * analysisSize + x
      const distance = colorDistance([pixels[index * 3]!, pixels[index * 3 + 1]!, pixels[index * 3 + 2]!], background)
      if (distance < 34 && Math.abs(luminance[index]! - (0.2126 * background[0] + 0.7152 * background[1] + 0.0722 * background[2])) < 18) continue
      foregroundCount += 1
      sumX += x
      sumY += y
      minimumX = Math.min(minimumX, x)
      maximumX = Math.max(maximumX, x)
      minimumY = Math.min(minimumY, y)
      maximumY = Math.max(maximumY, y)
    }
  }
  const foregroundRatio = foregroundCount / luminance.length
  const centerOffset = foregroundCount === 0 ? 1 : Math.sqrt(((sumX / foregroundCount + 0.5) / analysisSize - 0.5) ** 2 + ((sumY / foregroundCount + 0.5) / analysisSize - 0.5) ** 2)
  const minimumMargin = foregroundCount === 0 ? 0 : Math.min(minimumX, minimumY, analysisSize - 1 - maximumX, analysisSize - 1 - maximumY) / analysisSize
  // Halo proxy: a saturated fringe just outside the product bbox. Shadows are
  // neutral and stay out of this count, so grounding is not penalised as a halo.
  const backgroundMaximum = Math.max(...background)
  const backgroundMinimum = Math.min(...background)
  const backgroundSaturation = backgroundMaximum === 0 ? 0 : (backgroundMaximum - backgroundMinimum) / backgroundMaximum
  let ringCount = 0
  let haloCount = 0
  if (foregroundCount > 0) {
    for (let y = Math.max(0, minimumY - 2); y <= Math.min(analysisSize - 1, maximumY + 2); y += 1) {
      for (let x = Math.max(0, minimumX - 2); x <= Math.min(analysisSize - 1, maximumX + 2); x += 1) {
        if (x >= minimumX && x <= maximumX && y >= minimumY && y <= maximumY) continue
        const index = y * analysisSize + x
        const red = pixels[index * 3]!
        const green = pixels[index * 3 + 1]!
        const blue = pixels[index * 3 + 2]!
        const maximum = Math.max(red, green, blue)
        const minimum = Math.min(red, green, blue)
        const saturation = maximum === 0 ? 0 : (maximum - minimum) / maximum
        ringCount += 1
        if (saturation - backgroundSaturation > 0.15) haloCount += 1
      }
    }
  }
  const bottomRatio = foregroundCount === 0 ? 1 : maximumY / (analysisSize - 1)
  const colorCounts = new Map<number, { count: number; color: [number, number, number] }>()
  for (let index = 0; index < luminance.length; index += 1) {
    const red = pixels[index * 3]!
    const green = pixels[index * 3 + 1]!
    const blue = pixels[index * 3 + 2]!
    const key = ((red >> 3) << 10) | ((green >> 3) << 5) | (blue >> 3)
    const current = colorCounts.get(key)
    if (current) current.count += 1
    else colorCounts.set(key, { count: 1, color: [red, green, blue] })
  }
  const dominantColors = [...colorCounts.values()].sort((a, b) => b.count - a.count).slice(0, 8).map((entry) => entry.color)
  return {
    pixels,
    luminance,
    edges,
    meanLuminance,
    contrast,
    edgeDensity: edgeTotal / luminance.length,
    normalizedEdgeDensity: edgeTotal / luminance.length / 255,
    saturation: saturationTotal / luminance.length,
    warmth: warmthCount / luminance.length,
    backgroundUniformity: clamp(1 - backgroundDistanceTotal / borderIndices.length / 100),
    foregroundRatio,
    centerOffset,
    minimumMargin,
    highFrequencyRatio: laplacians.length === 0 ? 0 : laplacianTotal / laplacians.length / 255,
    noiseFloor: noiseMedian / 255,
    shadowGradientContinuity: shadowCount === 0 ? 1 : clamp(shadowSmoothTotal / shadowCount),
    oversaturationRatio: oversaturatedCount / luminance.length,
    haloRatio: ringCount === 0 ? 0 : haloCount / ringCount,
    bottomRatio,
    dominantColors,
  }
}

function averageDifference(a: Float64Array, b: Float64Array): number {
  let total = 0
  for (let index = 0; index < a.length; index += 1) total += Math.abs(a[index]! - b[index]!)
  return total / a.length
}

function centralColorSimilarity(source: DecodedImage, sample: DecodedImage): number {
  let total = 0
  let count = 0
  const start = Math.floor(analysisSize * 0.2)
  const end = Math.ceil(analysisSize * 0.8)
  for (let y = start; y < end; y += 1) {
    for (let x = start; x < end; x += 1) {
      const index = y * analysisSize + x
      total += colorDistance(
        [source.pixels[index * 3]!, source.pixels[index * 3 + 1]!, source.pixels[index * 3 + 2]!],
        [sample.pixels[index * 3]!, sample.pixels[index * 3 + 1]!, sample.pixels[index * 3 + 2]!],
      )
      count += 1
    }
  }
  return clamp(1 - total / count / Math.sqrt(3 * 255 * 255))
}

function paletteDistance(sample: DecodedImage, candidate: DirectionCandidate): number {
  const palette = candidate.palette.map(parseHexColor).filter((color): color is [number, number, number] => color !== undefined)
  if (palette.length === 0 || sample.dominantColors.length === 0) return 255
  let total = 0
  for (const color of sample.dominantColors) total += Math.min(...palette.map((entry) => colorDistance(color, entry)))
  return total / sample.dominantColors.length
}

function readabilityScore(image: DecodedImage, version: ScorerVersion): number {
  const contrast = clamp(image.contrast / 50)
  const edgeDensity = version === OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION ? image.edgeDensity : image.normalizedEdgeDensity
  const edgeReference = version === OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION ? 0.2 : 0.15
  const edges = clamp(1 - edgeDensity / edgeReference)
  const luminance = clamp(image.meanLuminance / 180)
  return roundScore(100 * (0.45 * contrast + 0.2 * edges + 0.35 * luminance))
}

function compositionScore(image: DecodedImage): number {
  const area = triangular(image.foregroundRatio, 0.35, 0.38)
  const center = clamp(1 - image.centerOffset / 0.3)
  const margin = clamp(image.minimumMargin / 0.07)
  return roundScore(100 * (0.4 * area + 0.35 * center + 0.25 * margin))
}

function differentiationScore(image: DecodedImage, candidate: DirectionCandidate, version: ScorerVersion): number {
  const brightness = triangular(image.meanLuminance, 175, 150)
  const softness = clamp(1 - image.contrast / 110)
  const cleanBackground = image.backgroundUniformity
  const lowSaturation = clamp(1 - image.saturation / 0.65)
  const moderateSaturation = triangular(image.saturation, 0.28, 0.35)
  if (candidate.directionId === 'sharp-clean-editorial') {
    return roundScore(100 * (0.4 * cleanBackground + 0.35 * brightness + 0.25 * lowSaturation))
  }
  if (candidate.directionId === 'warm-editorial') {
    return roundScore(100 * (0.55 * image.warmth + 0.3 * moderateSaturation + 0.15 * brightness))
  }
  if (candidate.directionId === 'soft-lifestyle') {
    const edgeDensity = version === OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION ? image.edgeDensity : image.normalizedEdgeDensity
    const edgeReference = version === OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION ? 0.25 : 0.15
    return roundScore(100 * (0.45 * softness + 0.3 * clamp(1 - edgeDensity / edgeReference) + 0.25 * moderateSaturation))
  }
  return roundScore(100 * (0.4 * image.backgroundUniformity + 0.3 * brightness + 0.3 * moderateSaturation))
}

interface RealismBaseline {
  readonly id: string
  readonly texture: number
  readonly noise: number
}

/**
 * High-key white studios and dark studio sets have different texture/noise floors,
 * so realism is scored against a per-style baseline instead of one global number.
 */
function realismBaseline(candidate: DirectionCandidate, meanLuminance: number): RealismBaseline {
  const styleId = candidate.styleId
  if (styleId === 'luxury-minimal' || (styleId === undefined && meanLuminance <= 80)) {
    return { id: 'dark-studio', texture: 0.075, noise: 0.028 }
  }
  if (styleId === 'bright-commerce' || styleId === 'sharp-clean-editorial' || (styleId === undefined && meanLuminance >= 170)) {
    return { id: 'high-key', texture: 0.06, noise: 0.012 }
  }
  return { id: 'neutral', texture: 0.07, noise: 0.018 }
}

/**
 * Realism proxy. Texture and noise are triangulated, so both a plastic-smooth
 * image and an artificially noisy one lose points; adding noise cannot game the score.
 */
function realismScore(image: DecodedImage, candidate: DirectionCandidate): number {
  const baseline = realismBaseline(candidate, image.meanLuminance)
  const texture = triangular(image.highFrequencyRatio, baseline.texture, baseline.texture * 0.9)
  const noise = triangular(image.noiseFloor, baseline.noise, baseline.noise * 1.2)
  const shadow = image.shadowGradientContinuity
  const saturation = 1 - clamp(image.oversaturationRatio / 0.35)
  const edge = 1 - clamp(image.haloRatio / 0.5)
  const grounding = image.bottomRatio >= 0.25 ? 1 : clamp(image.bottomRatio / 0.25)
  return roundScore(100 * (0.34 * texture + 0.16 * noise + 0.18 * shadow + 0.14 * saturation + 0.09 * edge + 0.09 * grounding))
}

async function readVerifiedImage(
  path: string,
  expectedHash: string,
  width: number,
  height: number,
  dataBase64?: string,
): Promise<DecodedImage> {
  const bytes = dataBase64 === undefined ? await readFile(path) : Buffer.from(dataBase64, 'base64')
  if (sha256(bytes) !== expectedHash) throw new Error('Direction sample scorer file hash does not match: ' + path)
  return decodeImage(bytes, width, height)
}

export async function scoreDirectionSample(input: DirectionSampleInput): Promise<DirectionSampleScorerResult> {
  return scoreDirectionSampleRpc(input)
}

/** Child-process entry point accepting bytes inline and/or paths for compatibility. */
export async function scoreDirectionSampleRpc(input: DirectionSampleRpcInput): Promise<DirectionSampleScorerResult> {
  const version = input.scorerVersion ?? AGENT_DIRECTION_SAMPLE_SCORER_VERSION
  if (version !== AGENT_DIRECTION_SAMPLE_SCORER_VERSION
    && version !== LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION
    && version !== OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION) {
    throw new Error('Unsupported direction sample scorer version')
  }
  const isRealismVersion = version === AGENT_DIRECTION_SAMPLE_SCORER_VERSION
  // libvips colourspace conversion is process-global on some builds; serialize the two decodes.
  const source = await readVerifiedImage(input.sourceImage.path, input.sourceImage.hash, input.sourceImage.width, input.sourceImage.height, input.sourceDataBase64)
  const sample = await readVerifiedImage(input.imagePath, input.imageHash, input.width, input.height, input.sampleDataBase64)
  const grayscaleSimilarity = clamp(1 - averageDifference(source.luminance, sample.luminance) / 255)
  const centralColorSimilarityValue = centralColorSimilarity(source, sample)
  const edgeSimilarity = clamp(1 - averageDifference(source.edges, sample.edges) / 255)
  const distance = paletteDistance(sample, input.candidate)
  const legacyVersion = version === OLDEST_AGENT_DIRECTION_SAMPLE_SCORER_VERSION
  const rawMetrics: DirectionSampleScorerMetrics = {
    grayscaleSimilarity,
    centralColorSimilarity: centralColorSimilarityValue,
    edgeSimilarity,
    paletteDistance: distance,
    backgroundUniformity: sample.backgroundUniformity,
    contrast: sample.contrast,
    edgeDensity: legacyVersion ? sample.edgeDensity : sample.normalizedEdgeDensity,
    meanLuminance: sample.meanLuminance,
    saturation: sample.saturation,
    warmth: sample.warmth,
    foregroundRatio: sample.foregroundRatio,
    centerOffset: sample.centerOffset,
    minimumMargin: sample.minimumMargin,
    ...(isRealismVersion ? {
      highFrequencyRatio: sample.highFrequencyRatio,
      noiseFloor: sample.noiseFloor,
      shadowGradientContinuity: sample.shadowGradientContinuity,
      oversaturationRatio: sample.oversaturationRatio,
      haloRatio: sample.haloRatio,
      bottomRatio: sample.bottomRatio,
    } : {}),
  }
  const round = (value: number, digits: number) => legacyVersion
    ? roundLegacyMetric(value, digits)
    : roundMetric(value, digits)
  const metrics: DirectionSampleScorerMetrics = {
    grayscaleSimilarity: round(rawMetrics.grayscaleSimilarity, 2),
    centralColorSimilarity: round(rawMetrics.centralColorSimilarity, 2),
    edgeSimilarity: round(rawMetrics.edgeSimilarity, 2),
    paletteDistance: round(rawMetrics.paletteDistance, 2),
    backgroundUniformity: round(rawMetrics.backgroundUniformity, 2),
    contrast: round(rawMetrics.contrast, 2),
    edgeDensity: round(rawMetrics.edgeDensity, 4),
    meanLuminance: round(rawMetrics.meanLuminance, 2),
    saturation: round(rawMetrics.saturation, 4),
    warmth: round(rawMetrics.warmth, 4),
    foregroundRatio: round(rawMetrics.foregroundRatio, 4),
    centerOffset: round(rawMetrics.centerOffset, 4),
    minimumMargin: round(rawMetrics.minimumMargin, 4),
    ...(isRealismVersion ? {
      highFrequencyRatio: round(sample.highFrequencyRatio, 4),
      noiseFloor: round(sample.noiseFloor, 5),
      shadowGradientContinuity: round(sample.shadowGradientContinuity, 4),
      oversaturationRatio: round(sample.oversaturationRatio, 4),
      haloRatio: round(sample.haloRatio, 4),
      bottomRatio: round(sample.bottomRatio, 4),
    } : {}),
  }
  const scores: DirectionSampleScores = {
    productFidelity: roundScore(100 * (0.3 * grayscaleSimilarity + 0.35 * centralColorSimilarityValue + 0.35 * edgeSimilarity)),
    brandFit: roundScore(100 - distance / 2.55),
    platformReadability: readabilityScore(sample, version),
    composition: compositionScore(sample),
    differentiation: differentiationScore(sample, input.candidate, version),
    ...(isRealismVersion ? { realism: realismScore(sample, input.candidate) } : {}),
  }
  const issues: string[] = []
  if (scores.productFidelity < 80) issues.push('Product fidelity is below 80')
  // Realism is reported once, with its explanation, by the check below; the generic loop
  // would otherwise repeat the same threshold as a bare "realism is below 70" line.
  for (const [dimension, score] of Object.entries(scores)) {
    if (dimension === 'realism') continue
    if (score < 70) issues.push(dimension + ' is below 70')
  }
  if (scores.realism !== undefined && scores.realism < 70) {
    issues.push('realism is below 70: texture/noise/shadow profile resembles a default AI look')
  }
  if (sample.contrast < 10) issues.push('Sample appears blank or has very low contrast')
  if (sample.foregroundRatio < 0.02) issues.push('No distinct product region was detected')
  if (distance > 150) issues.push('Sample palette is distant from the candidate palette')
  return {
    scores,
    issues,
    scorer: {
      name: AGENT_DIRECTION_SAMPLE_SCORER_NAME,
      version,
      sourceImageHash: input.sourceImage.hash,
      sampleImageHash: input.imageHash,
      metrics,
      rawMetrics,
      metricsHash: sha256(stableJson(rawMetrics)),
    },
  }
}
