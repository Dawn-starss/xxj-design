import { readFile } from 'node:fs/promises'
import sharp from 'sharp'
import { sha256 } from '../../core/hash.ts'
import type { AppearanceFingerprint } from '../../strategy/appearanceLedger.ts'

const analysisSize = 64

function luminanceOf(red: number, green: number, blue: number): number {
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function toHex(red: number, green: number, blue: number): string {
  return '#' + [red, green, blue].map((value) => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')).join('').toUpperCase()
}

export interface AppearanceFingerprintInput {
  readonly imagePath: string
  /** When supplied, the file must still hash to this value. */
  readonly expectedHash?: string
}

/**
 * Computes a coarse, explainable appearance fingerprint for one delivered image.
 * It is intentionally low-dimensional: composition/lighting/palette family are what
 * "same-looking assets" share, not pixel identity.
 */
export async function computeAppearanceFingerprint(input: AppearanceFingerprintInput): Promise<AppearanceFingerprint> {
  const bytes = await readFile(input.imagePath)
  if (input.expectedHash !== undefined && sha256(bytes) !== input.expectedHash) {
    throw new Error('Appearance fingerprint image hash does not match its verified reference')
  }
  const metadata = await sharp(bytes).metadata()
  if (metadata.hasAlpha) throw new Error('Appearance fingerprint does not accept images with alpha channels')
  const pipeline = metadata.space === 'srgb' ? sharp(bytes).removeAlpha() : sharp(bytes).removeAlpha().toColourspace('srgb')
  const decoded = await pipeline.resize(analysisSize, analysisSize, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true })
  const pixels = decoded.data

  const luminance = new Float64Array(analysisSize * analysisSize)
  let total = 0
  for (let index = 0; index < luminance.length; index += 1) {
    const value = luminanceOf(pixels[index * 3]!, pixels[index * 3 + 1]!, pixels[index * 3 + 2]!)
    luminance[index] = value
    total += value
  }
  const meanLuminance = total / luminance.length

  // Palette: quantise to 5 bits per channel and keep the top five buckets.
  const buckets = new Map<number, { count: number; red: number; green: number; blue: number }>()
  for (let index = 0; index < luminance.length; index += 1) {
    const red = pixels[index * 3]!
    const green = pixels[index * 3 + 1]!
    const blue = pixels[index * 3 + 2]!
    const key = ((red >> 3) << 10) | ((green >> 3) << 5) | (blue >> 3)
    const current = buckets.get(key)
    if (current) {
      current.count += 1
      current.red += red
      current.green += green
      current.blue += blue
    } else {
      buckets.set(key, { count: 1, red, green, blue })
    }
  }
  const palette = [...buckets.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 5)
    .map((bucket) => toHex(bucket.red / bucket.count, bucket.green / bucket.count, bucket.blue / bucket.count))

  // Border statistics approximate the background.
  const border: number[] = []
  for (let x = 0; x < analysisSize; x += 1) {
    border.push(x, (analysisSize - 1) * analysisSize + x)
  }
  for (let y = 1; y < analysisSize - 1; y += 1) {
    border.push(y * analysisSize, y * analysisSize + analysisSize - 1)
  }
  const borderLuminance = border.map((index) => luminance[index]!)
  const borderMean = borderLuminance.reduce((sum, value) => sum + value, 0) / borderLuminance.length
  const borderVariance = borderLuminance.reduce((sum, value) => sum + (value - borderMean) ** 2, 0) / borderLuminance.length
  const borderDeviation = Math.sqrt(borderVariance)

  // High-frequency energy separates flat washes from textured surfaces.
  let highFrequency = 0
  let samples = 0
  for (let y = 1; y < analysisSize - 1; y += 1) {
    for (let x = 1; x < analysisSize - 1; x += 1) {
      const index = y * analysisSize + x
      const laplacian = Math.abs(4 * luminance[index]! - luminance[index - 1]! - luminance[index + 1]! - luminance[index - analysisSize]! - luminance[index + analysisSize]!)
      highFrequency += laplacian
      samples += 1
    }
  }
  const highFrequencyRatio = samples === 0 ? 0 : highFrequency / samples / 255

  // Foreground region for composition and lighting.
  const borderColor = [0, 1, 2].map((channel) => border.reduce((sum, index) => sum + pixels[index * 3 + channel]!, 0) / border.length)
  let foregroundCount = 0
  let sumX = 0
  let sumY = 0
  let minimumY = analysisSize
  let maximumY = -1
  for (let y = 0; y < analysisSize; y += 1) {
    for (let x = 0; x < analysisSize; x += 1) {
      const index = y * analysisSize + x
      const red = pixels[index * 3]!
      const green = pixels[index * 3 + 1]!
      const blue = pixels[index * 3 + 2]!
      const distance = Math.sqrt((red - borderColor[0]!) ** 2 + (green - borderColor[1]!) ** 2 + (blue - borderColor[2]!) ** 2)
      if (distance < 34 && Math.abs(luminance[index]! - luminanceOf(borderColor[0]!, borderColor[1]!, borderColor[2]!)) < 18) continue
      foregroundCount += 1
      sumX += x
      sumY += y
      minimumY = Math.min(minimumY, y)
      maximumY = Math.max(maximumY, y)
    }
  }
  const foregroundRatio = foregroundCount / luminance.length
  const centerOffset = foregroundCount === 0
    ? 1
    : Math.sqrt(((sumX / foregroundCount + 0.5) / analysisSize - 0.5) ** 2 + ((sumY / foregroundCount + 0.5) / analysisSize - 0.5) ** 2)
  const bottomRatio = foregroundCount === 0 ? 1 : maximumY / (analysisSize - 1)

  const sideMean = (fromX: number, toX: number): number => {
    let sum = 0
    let count = 0
    for (let y = 0; y < analysisSize; y += 1) {
      for (let x = fromX; x < toX; x += 1) {
        sum += luminance[y * analysisSize + x]!
        count += 1
      }
    }
    return count === 0 ? 0 : sum / count
  }
  const topMean = (fromY: number, toY: number): number => {
    let sum = 0
    let count = 0
    for (let y = fromY; y < toY; y += 1) {
      for (let x = 0; x < analysisSize; x += 1) {
        sum += luminance[y * analysisSize + x]!
        count += 1
      }
    }
    return count === 0 ? 0 : sum / count
  }
  const third = Math.floor(analysisSize / 3)
  const leftMean = sideMean(0, third)
  const rightMean = sideMean(analysisSize - third, analysisSize)
  const topBandMean = topMean(0, third)
  const bottomBandMean = topMean(analysisSize - third, analysisSize)
  const horizontalDelta = leftMean - rightMean
  const verticalDelta = topBandMean - bottomBandMean
  const directionThreshold = 4
  let lighting: AppearanceFingerprint['lighting'] = 'even'
  if (Math.abs(horizontalDelta) >= Math.abs(verticalDelta) && Math.abs(horizontalDelta) >= directionThreshold) {
    lighting = horizontalDelta > 0 ? 'left' : 'right'
  } else if (Math.abs(verticalDelta) >= directionThreshold) {
    lighting = verticalDelta > 0 ? 'top' : 'bottom'
  }

  const background: AppearanceFingerprint['background'] = borderMean < 70
    ? 'dark'
    : highFrequencyRatio >= 0.045 ? 'textured'
      : borderDeviation >= 16 ? 'gradient'
        : 'flat'
  const texture: AppearanceFingerprint['texture'] = highFrequencyRatio >= 0.05
    ? 'rich'
    : highFrequencyRatio >= 0.025 ? 'medium' : 'smooth'
  const composition: AppearanceFingerprint['composition'] = foregroundRatio >= 0.72
    ? 'full-bleed'
    : centerOffset <= 0.06 && bottomRatio >= 0.35 ? 'centered'
      : 'off-center'

  return {
    palette,
    background,
    composition,
    lighting,
    texture,
  }
}
