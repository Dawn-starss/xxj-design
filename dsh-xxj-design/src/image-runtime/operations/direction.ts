import { readFile } from 'node:fs/promises'
import sharp, { type Metadata, type Sharp } from 'sharp'
import { sha256 } from '../../core/hash.ts'
import { stableJson } from '../../core/ids.ts'
import type { DirectionCandidate } from '../../strategy/directionCandidates.ts'
import {
  AGENT_DIRECTION_SAMPLE_SCORER_NAME,
  AGENT_DIRECTION_SAMPLE_SCORER_VERSION,
  LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION,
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
  readonly scorerVersion?: typeof AGENT_DIRECTION_SAMPLE_SCORER_VERSION | typeof LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION
}

export interface DirectionSampleScores {
  productFidelity: number
  brandFit: number
  platformReadability: number
  composition: number
  differentiation: number
}

export interface DirectionSampleScorerResult {
  scores: DirectionSampleScores
  issues: string[]
  scorer: {
    name: typeof AGENT_DIRECTION_SAMPLE_SCORER_NAME
    version: typeof AGENT_DIRECTION_SAMPLE_SCORER_VERSION | typeof LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION
    sourceImageHash: string
    sampleImageHash: string
    metrics: DirectionSampleScorerMetrics
    rawMetrics: DirectionSampleScorerMetrics
    metricsHash: string
  }
}

type MetricKey = keyof DirectionSampleScorerMetrics
type ScorerVersion = typeof AGENT_DIRECTION_SAMPLE_SCORER_VERSION | typeof LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION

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
    saturationTotal += maximum === 0 ? 0 : (maximum - minimum) / maximum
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
  const edgeDensity = version === LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION ? image.edgeDensity : image.normalizedEdgeDensity
  const edgeReference = version === LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION ? 0.2 : 0.15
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
    const edgeDensity = version === LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION ? image.edgeDensity : image.normalizedEdgeDensity
    const edgeReference = version === LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION ? 0.25 : 0.15
    return roundScore(100 * (0.45 * softness + 0.3 * clamp(1 - edgeDensity / edgeReference) + 0.25 * moderateSaturation))
  }
  return roundScore(100 * (0.4 * image.backgroundUniformity + 0.3 * brightness + 0.3 * moderateSaturation))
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
  if (version !== AGENT_DIRECTION_SAMPLE_SCORER_VERSION && version !== LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION) {
    throw new Error('Unsupported direction sample scorer version')
  }
  // libvips colourspace conversion is process-global on some builds; serialize the two decodes.
  const source = await readVerifiedImage(input.sourceImage.path, input.sourceImage.hash, input.sourceImage.width, input.sourceImage.height, input.sourceDataBase64)
  const sample = await readVerifiedImage(input.imagePath, input.imageHash, input.width, input.height, input.sampleDataBase64)
  const grayscaleSimilarity = clamp(1 - averageDifference(source.luminance, sample.luminance) / 255)
  const centralColorSimilarityValue = centralColorSimilarity(source, sample)
  const edgeSimilarity = clamp(1 - averageDifference(source.edges, sample.edges) / 255)
  const distance = paletteDistance(sample, input.candidate)
  const rawMetrics: Record<MetricKey, number> = {
    grayscaleSimilarity,
    centralColorSimilarity: centralColorSimilarityValue,
    edgeSimilarity,
    paletteDistance: distance,
    backgroundUniformity: sample.backgroundUniformity,
    contrast: sample.contrast,
    edgeDensity: version === LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION ? sample.edgeDensity : sample.normalizedEdgeDensity,
    meanLuminance: sample.meanLuminance,
    saturation: sample.saturation,
    warmth: sample.warmth,
    foregroundRatio: sample.foregroundRatio,
    centerOffset: sample.centerOffset,
    minimumMargin: sample.minimumMargin,
  }
  const round = (value: number, digits: number) => version === LEGACY_AGENT_DIRECTION_SAMPLE_SCORER_VERSION
    ? roundLegacyMetric(value, digits)
    : roundMetric(value, digits)
  const metrics: Record<MetricKey, number> = {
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
  }
  const scores: DirectionSampleScores = {
    productFidelity: roundScore(100 * (0.3 * grayscaleSimilarity + 0.35 * centralColorSimilarityValue + 0.35 * edgeSimilarity)),
    brandFit: roundScore(100 - distance / 2.55),
    platformReadability: readabilityScore(sample, version),
    composition: compositionScore(sample),
    differentiation: differentiationScore(sample, input.candidate, version),
  }
  const issues: string[] = []
  if (scores.productFidelity < 80) issues.push('Product fidelity is below 80')
  for (const [dimension, score] of Object.entries(scores)) {
    if (score < 70) issues.push(dimension + ' is below 70')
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
