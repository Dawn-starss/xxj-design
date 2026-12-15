import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import sharp, { type Metadata, type Sharp } from 'sharp'
import type { AssetSpec } from '../../core/types.ts'

export interface SceneRealismOptions {
  enabled: boolean
  contactShadow: { opacity: number; blur: number; offsetX: number; offsetY: number }
  ambientOcclusion: { strength: number; radius: number }
  colorBleed: { strength: number; radius: number }
  productRelight: { strength: number; sceneTint: number; directional: number; gamma: number; lightWrap: number }
  /** Blend the deterministic clean scene back in to restore depth and material texture. */
  backgroundTextureBlend: number
  /** Radius for anti-aliased product-edge feathering; opaque interior pixels stay protected. */
  edgeFeather: number
  /** Grounding-only perspective: widens/flattens the shadow without warping the product. */
  scalePerspective: { strength: number; skew: number }
}

export const DEFAULT_SCENE_REALISM: SceneRealismOptions = {
  enabled: true,
  contactShadow: { opacity: 0.34, blur: 0.022, offsetX: 0.016, offsetY: 0.010 },
  ambientOcclusion: { strength: 0.55, radius: 5 },
  colorBleed: { strength: 0.18, radius: 5 },
  productRelight: { strength: 0.75, sceneTint: 0.9, directional: 0.2, gamma: 0.96, lightWrap: 0.16 },
  backgroundTextureBlend: 0.15,
  edgeFeather: 1,
  scalePerspective: { strength: 0.55, skew: 0.12 },
}

export interface SceneCanvasResult {
  imagePath: string
  maskPath: string
  productLayerPath: string
  width: number
  height: number
  productCoverage: number
  maskCoverage: number
  segmentationMethod: 'border-flood-fill' | 'provided-mask'
  realism?: SceneRealismOptions | undefined
}

type SceneId = 'neutral-studio' | 'warm-linen' | 'cool-stone' | 'soft-lifestyle'

type SceneVariantContract = {
  sceneId: SceneId
  productScale: number
  compositionId: 'center' | 'lower-third' | 'rule-of-thirds' | 'lower-right'
}

type SceneAssetSpec = AssetSpec & { sceneVariant?: SceneVariantContract | undefined }

type Rgb = { r: number; g: number; b: number }

const SCENE_BASE_PALETTES: Record<SceneId, { top: string; bottom: string; floorTop: string; floorBottom: string; horizon: string; texture: string; shadow: string }> = {
  'neutral-studio': { top: '#fbfcfd', bottom: '#eef1f4', floorTop: '#e8ecef', floorBottom: '#dfe4e8', horizon: '#cbd2d8', texture: '#ffffff', shadow: '#7d8790' },
  'warm-linen': { top: '#fff8ec', bottom: '#f3dfc1', floorTop: '#f0d9b7', floorBottom: '#e6c99f', horizon: '#d9b98e', texture: '#c9a878', shadow: '#9a774d' },
  'cool-stone': { top: '#f7fafc', bottom: '#e4ecf1', floorTop: '#dce6ec', floorBottom: '#cfdae2', horizon: '#b8c6d0', texture: '#ffffff', shadow: '#6f8190' },
  'soft-lifestyle': { top: '#fffdf8', bottom: '#f2ecdf', floorTop: '#ece4d5', floorBottom: '#e2d8c6', horizon: '#d2c5af', texture: '#ffffff', shadow: '#8d7f6a' },
}

async function renderSceneBase(sceneId: SceneId, width: number, height: number): Promise<Buffer> {
  const palette = SCENE_BASE_PALETTES[sceneId]
  const horizon = Math.round(height * 0.66)
  const platform = sceneId === 'neutral-studio' || sceneId === 'cool-stone'
    ? '<rect y="' + horizon + '" width="' + width + '" height="' + (height - horizon) + '" fill="url(#floor)"/>'
      + '<line x1="0" y1="' + horizon + '" x2="' + width + '" y2="' + horizon + '" stroke="' + palette.horizon + '" stroke-width="2" opacity="0.55"/>'
    : ''
  const linen = sceneId === 'warm-linen'
    ? '<rect width="' + width + '" height="' + height + '" fill="url(#linen)"/>'
      + '<path d="M0 ' + Math.round(height * 0.72) + ' Q ' + Math.round(width * 0.45) + ' ' + Math.round(height * 0.64) + ' ' + width + ' ' + Math.round(height * 0.74) + '" fill="none" stroke="' + palette.texture + '" stroke-width="3" opacity="0.28"/>'
    : ''
  const stone = sceneId === 'cool-stone'
    ? '<path d="M0 ' + Math.round(height * 0.78) + ' L ' + Math.round(width * 0.36) + ' ' + Math.round(height * 0.71) + ' L ' + Math.round(width * 0.62) + ' ' + Math.round(height * 0.8) + ' L ' + width + ' ' + Math.round(height * 0.7) + '" fill="none" stroke="' + palette.horizon + '" stroke-width="2" opacity="0.28"/>'
    : ''
  const windowLight = sceneId === 'soft-lifestyle'
    ? '<rect x="' + Math.round(width * 0.08) + '" y="0" width="' + Math.round(width * 0.34) + '" height="' + Math.round(height * 0.82) + '" fill="#ffffff" opacity="0.42" filter="url(#soft)"/>'
    : ''
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">'
    + '<defs>'
    + '<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + palette.top + '"/><stop offset="1" stop-color="' + palette.bottom + '"/></linearGradient>'
    + '<linearGradient id="floor" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + palette.floorTop + '"/><stop offset="1" stop-color="' + palette.floorBottom + '"/></linearGradient>'
    + '<pattern id="linen" width="18" height="18" patternUnits="userSpaceOnUse"><path d="M0 4H18 M0 13H18" stroke="' + palette.texture + '" stroke-width="1" opacity="0.2"/></pattern>'
    + '<filter id="soft"><feGaussianBlur stdDeviation="' + Math.max(8, Math.round(width * 0.02)) + '"/></filter>'
    + '</defs>'
    + '<rect width="' + width + '" height="' + height + '" fill="url(#bg)"/>'
    + platform + linen + stone + windowLight
    + '<ellipse cx="' + Math.round(width * 0.5) + '" cy="' + Math.round(height * 0.8) + '" rx="' + Math.round(width * 0.3) + '" ry="' + Math.round(height * 0.045) + '" fill="' + palette.shadow + '" opacity="0.12" filter="url(#soft)"/>'
    + '</svg>'
  return sharp(Buffer.from(svg)).png().toBuffer()
}

export async function gradeSceneBackground(input: { scenePath: string; sceneId: SceneId }): Promise<string> {
  const stats = await sharp(input.scenePath).stats()
  const channels = stats.channels.slice(0, 3)
  const mean = channels.reduce((sum, channel) => sum + channel.mean, 0) / Math.max(1, channels.length)
  const target = input.sceneId === 'soft-lifestyle' ? 220 : input.sceneId === 'warm-linen' ? 216 : 224
  const warmScene = input.sceneId === 'warm-linen' || input.sceneId === 'soft-lifestyle'
  const needsLift = mean < target - 6
  if (!needsLift && !warmScene) return input.scenePath
  const gain = needsLift ? (target - 4) / Math.max(1, mean) : 1
  let pipeline = sharp(input.scenePath).linear(gain, 4).modulate({ saturation: 0.96 })
  if (warmScene) {
    pipeline = pipeline.recomb([[1.03, 0, 0], [0, 1, 0], [0, 0, 0.94]])
  } else if (input.sceneId === 'cool-stone') {
    pipeline = pipeline.recomb([[0.97, 0, 0], [0, 1, 0], [0, 0, 1.04]])
  }
  const gradedPath = input.scenePath + '.graded.png'
  await pipeline.png().toFile(gradedPath)
  return gradedPath
}

function colorDistance(a: Rgb, b: Rgb): number {
  return Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2)
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!
}

/** Sample all four borders and use their median colour as the background model. */
function sampleBackground(data: Buffer, width: number, height: number): { color: Rgb; spread: number } {
  const samples: Rgb[] = []
  const step = Math.max(1, Math.floor(Math.min(width, height) / 128))
  const add = (x: number, y: number) => {
    const offset = (y * width + x) * 4
    samples.push({ r: data[offset]!, g: data[offset + 1]!, b: data[offset + 2]! })
  }
  for (let x = 0; x < width; x += step) { add(x, 0); add(x, height - 1) }
  for (let y = 0; y < height; y += step) { add(0, y); add(width - 1, y) }
  const color = { r: median(samples.map((sample) => sample.r)), g: median(samples.map((sample) => sample.g)), b: median(samples.map((sample) => sample.b)) }
  const distances = samples.map((sample) => colorDistance(sample, color)).sort((a, b) => a - b)
  const spread = distances[Math.ceil(distances.length * 0.95) - 1] ?? 0
  return { color, spread }
}

export function segmentProduct(data: Buffer, width: number, height: number): { mask: Buffer; coverage: number; bbox: { left: number; top: number; right: number; bottom: number } } {
  const pixels = width * height
  const hasAlpha = data.some((value, index) => index % 4 === 3 && value < 255)
  const backgroundModel = sampleBackground(data, width, height)
  const backgroundRgb = backgroundModel.color
  // Seed only border pixels close to the sampled background, then grow through
  // locally similar neighbours. A single global colour distance cannot follow
  // textured/gradient fabric and leaves large patches behind as false product.
  const seedThreshold = 42
  const localThreshold = 16
  const maximumBackgroundDistance = backgroundModel.spread + seedThreshold
  const floodBackground = (boundBackgroundDrift: boolean): Uint8Array => {
    const background = new Uint8Array(pixels)
    const queue = new Int32Array(pixels)
    let head = 0
    let tail = 0
    const markBackground = (index: number) => {
      background[index] = 1
      queue[tail++] = index
    }
    const seed = (index: number) => {
      if (background[index]) return
      const offset = index * 4
      if (hasAlpha) {
        if (data[offset + 3]! > 0) return
      } else if (colorDistance({ r: data[offset]!, g: data[offset + 1]!, b: data[offset + 2]! }, backgroundRgb) > seedThreshold) {
        return
      }
      markBackground(index)
    }
    const visit = (index: number, neighbour: number) => {
      if (background[index]) return
      const offset = index * 4
      if (hasAlpha) {
        if (data[offset + 3]! > 0) return
      } else {
        const color = { r: data[offset]!, g: data[offset + 1]!, b: data[offset + 2]! }
        const neighbourColor = {
          r: data[neighbour * 4]!,
          g: data[neighbour * 4 + 1]!,
          b: data[neighbour * 4 + 2]!,
        }
        if (colorDistance(color, neighbourColor) > localThreshold) return
        if (boundBackgroundDrift && colorDistance(color, backgroundRgb) > maximumBackgroundDistance) return
      }
      markBackground(index)
    }
    for (let x = 0; x < width; x++) { seed(x); seed((height - 1) * width + x) }
    for (let y = 0; y < height; y++) { seed(y * width); seed(y * width + width - 1) }
    while (head < tail) {
      const index = queue[head++]!
      const x = index % width
      const y = Math.floor(index / width)
      if (x > 0) visit(index - 1, index)
      if (x + 1 < width) visit(index + 1, index)
      if (y > 0) visit(index - width, index)
      if (y + 1 < height) visit(index + width, index)
    }
    return background
  }
  const countForeground = (background: Uint8Array) => {
    let foreground = 0
    for (let index = 0; index < pixels; index++) {
      if (!background[index] && (!hasAlpha || data[index * 4 + 3]! > 0)) foreground++
    }
    return foreground
  }
  let background = floodBackground(false)
  let rawForeground = countForeground(background)
  let rawCoverage = rawForeground / pixels
  // Keep existing passing masks unchanged. Retry only when the first flood
  // consumed nearly all of the product by drifting along a shallow colour ramp.
  if (rawCoverage < 0.02) {
    background = floodBackground(true)
    rawForeground = countForeground(background)
    rawCoverage = rawForeground / pixels
  }
  if (!Number.isFinite(rawCoverage) || rawCoverage < 0.02 || rawCoverage > 0.92) {
    throw new Error('Scene canvas segmentation failed: product coverage must be between 0.02 and 0.92 (observed ' + rawCoverage.toFixed(4) + ')')
  }

  const foregroundMask = Buffer.alloc(pixels)
  for (let index = 0; index < pixels; index++) {
    const offset = index * 4
    const isProduct = !background[index] && (!hasAlpha || data[offset + 3]! > 0)
    if (isProduct) foregroundMask[index] = 255
  }

  // Complex source backgrounds can contain edge-connected objects such as a table,
  // frame, or wood strip. Label foreground components, discard anything touching
  // the source border, and ignore tiny specks so they cannot expand the product
  // bounding box. A product that truly touches the border still fails below.
  const labels = new Int32Array(pixels)
  const queue = new Int32Array(pixels)
  const componentSizes: number[] = []
  const componentTouchesBorder: boolean[] = []
  let head = 0
  let tail = 0
  for (let start = 0; start < pixels; start++) {
    if (!foregroundMask[start] || labels[start]) continue
    const label = componentSizes.length + 1
    labels[start] = label
    queue[tail++] = start
    let touchesBorder = false
    while (head < tail) {
      const index = queue[head++]!
      const x = index % width
      const y = Math.floor(index / width)
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touchesBorder = true
      const neighbours = [
        x > 0 ? index - 1 : -1,
        x + 1 < width ? index + 1 : -1,
        y > 0 ? index - width : -1,
        y + 1 < height ? index + width : -1,
        x > 0 && y > 0 ? index - width - 1 : -1,
        x + 1 < width && y > 0 ? index - width + 1 : -1,
        x > 0 && y + 1 < height ? index + width - 1 : -1,
        x + 1 < width && y + 1 < height ? index + width + 1 : -1,
      ]
      for (const neighbour of neighbours) {
        if (neighbour < 0 || !foregroundMask[neighbour] || labels[neighbour]) continue
        labels[neighbour] = label
        queue[tail++] = neighbour
      }
    }
    componentSizes.push(tail)
    componentTouchesBorder.push(touchesBorder)
    head = 0
    tail = 0
  }

  let largestInteriorComponent = 0
  for (let index = 0; index < componentSizes.length; index++) {
    if (!componentTouchesBorder[index]) largestInteriorComponent = Math.max(largestInteriorComponent, componentSizes[index]!)
  }
  if (largestInteriorComponent === 0) {
    throw new Error('Scene canvas segmentation failed: product bounding box touches the source border; crop the source first')
  }
  const minimumComponentSize = Math.max(8, Math.floor(largestInteriorComponent * 0.01))
  const mask = Buffer.alloc(pixels)
  let foreground = 0
  let left = width
  let top = height
  let right = -1
  let bottom = -1
  for (let index = 0; index < pixels; index++) {
    if (!foregroundMask[index]) continue
    const componentIndex = labels[index]! - 1
    if (componentTouchesBorder[componentIndex] || componentSizes[componentIndex]! < minimumComponentSize) continue
    mask[index] = 255
    foreground++
    const x = index % width
    const y = Math.floor(index / width)
    left = Math.min(left, x); right = Math.max(right, x)
    top = Math.min(top, y); bottom = Math.max(bottom, y)
  }
  const coverage = foreground / pixels
  if (!Number.isFinite(coverage) || coverage < 0.02 || coverage > 0.92) {
    throw new Error('Scene canvas segmentation failed: product coverage must be between 0.02 and 0.92 (observed ' + coverage.toFixed(4) + ')')
  }
  if (right < left || bottom < top || right - left + 1 < 2 || bottom - top + 1 < 2) {
    throw new Error('Scene canvas segmentation failed: product bounding box is invalid')
  }
  if (left === 0 || top === 0 || right === width - 1 || bottom === height - 1) {
    throw new Error('Scene canvas segmentation failed: product bounding box touches the source border; crop the source first')
  }
  return { mask, coverage, bbox: { left, top, right, bottom } }
}

function compositionAnchor(compositionId: SceneVariantContract['compositionId']): { x: number; y: number } {
  switch (compositionId) {
    case 'center': return { x: 0.5, y: 0.5 }
    case 'lower-third': return { x: 0.5, y: 2 / 3 }
    case 'rule-of-thirds': return { x: 2 / 3, y: 2 / 3 }
    case 'lower-right': return { x: 0.72, y: 0.72 }
  }
}

export async function createSceneCanvas(input: {
  sourcePath: string
  maskPath?: string | undefined
  outputDir: string
  assetSpec: AssetSpec
  width: number
  height: number
  realism?: DeepPartial<SceneRealismOptions> | undefined
}): Promise<SceneCanvasResult> {
  if (!Number.isInteger(input.width) || input.width < 2 || !Number.isInteger(input.height) || input.height < 2) {
    throw new Error('Scene canvas width and height must be integers of at least 2')
  }
  if (!/^[A-Za-z0-9_-]+$/.test(input.assetSpec.id)) throw new Error('Scene canvas asset id must be a safe filename')
  const realism = resolveSceneRealism(input.realism)
  const sceneVariant = (input.assetSpec as SceneAssetSpec).sceneVariant
  if (!sceneVariant) throw new Error('Scene canvas requires assetSpec.sceneVariant')
  if (!Number.isFinite(sceneVariant.productScale) || sceneVariant.productScale <= 0 || sceneVariant.productScale > 1) {
    throw new Error('Scene canvas productScale must be greater than 0 and at most 1')
  }

  let decoded: Sharp
  let metadata: Metadata
  try {
    const source = await readFile(input.sourcePath)
    decoded = sharp(source).ensureAlpha()
    metadata = await decoded.metadata()
  } catch (error) {
    throw new Error('Scene canvas cannot read source image: ' + (error instanceof Error ? error.message : String(error)))
  }
  const sourceWidth = metadata.width
  const sourceHeight = metadata.height
  if (!sourceWidth || !sourceHeight) throw new Error('Scene canvas source image has no valid dimensions')
  const { data: rgba, info } = await decoded.raw().toBuffer({ resolveWithObject: true })
  if (info.width !== sourceWidth || info.height !== sourceHeight || info.channels !== 4) {
    throw new Error('Scene canvas could not decode source image as RGBA')
  }

  let segmented: { mask: Buffer; coverage: number; bbox: { left: number; top: number; right: number; bottom: number } }
  if (input.maskPath) {
    let maskBytes: Buffer
    try { maskBytes = await readFile(input.maskPath) } catch (error) {
      throw new Error('Scene canvas cannot read source mask: ' + (error instanceof Error ? error.message : String(error)))
    }
    const maskMetadata = await sharp(maskBytes).metadata()
    const maskDecoded = await sharp(maskBytes).raw().toBuffer({ resolveWithObject: true })
    const maskChannels = maskDecoded.info.channels
    if (maskDecoded.info.width !== sourceWidth || maskDecoded.info.height !== sourceHeight || maskChannels < 1) {
      throw new Error('Scene canvas source mask dimensions must match the source image')
    }
    const mask = Buffer.alloc(sourceWidth * sourceHeight)
    const useAlpha = maskMetadata.hasAlpha && maskDecoded.data.some((value, index) => index % maskChannels === maskChannels - 1 && value < 255)
    let left = sourceWidth
    let top = sourceHeight
    let right = -1
    let bottom = -1
    let foreground = 0
    for (let index = 0; index < mask.length; index++) {
      const offset = index * maskChannels
      const value = useAlpha
        ? maskDecoded.data[offset + maskChannels - 1]!
        : maskChannels >= 3
          ? Math.round(maskDecoded.data[offset]! * 0.299 + maskDecoded.data[offset + 1]! * 0.587 + maskDecoded.data[offset + 2]! * 0.114)
          : maskDecoded.data[offset]!
      mask[index] = value
      if (value <= 127) continue
      foreground++
      const x = index % sourceWidth
      const y = Math.floor(index / sourceWidth)
      left = Math.min(left, x); right = Math.max(right, x)
      top = Math.min(top, y); bottom = Math.max(bottom, y)
    }
    const coverage = foreground / mask.length
    if (!Number.isFinite(coverage) || coverage < 0.02 || coverage > 0.92) {
      throw new Error('Scene canvas segmentation failed: product coverage must be between 0.02 and 0.92 (observed ' + coverage.toFixed(4) + ')')
    }
    if (right < left || bottom < top || right - left + 1 < 2 || bottom - top + 1 < 2) {
      throw new Error('Scene canvas segmentation failed: product bounding box is invalid')
    }
    if (left === 0 || top === 0 || right === sourceWidth - 1 || bottom === sourceHeight - 1) {
      throw new Error('Scene canvas segmentation failed: product bounding box touches the source border; crop the source first')
    }
    segmented = { mask, coverage, bbox: { left, top, right, bottom } }
  } else {
    segmented = segmentProduct(rgba, sourceWidth, sourceHeight)
  }
  const { bbox } = segmented
  const cropWidth = bbox.right - bbox.left + 1
  const cropHeight = bbox.bottom - bbox.top + 1
  // Sharp does not reliably apply extract() to raw input buffers. Crop both
  // planes explicitly so the RGBA pixels and their mask stay pixel-aligned.
  const cropped = Buffer.alloc(cropWidth * cropHeight * 4)
  const croppedMask = Buffer.alloc(cropWidth * cropHeight)
  for (let y = 0; y < cropHeight; y++) {
    const sourceRow = ((bbox.top + y) * sourceWidth + bbox.left) * 4
    const targetRow = y * cropWidth * 4
    rgba.copy(cropped, targetRow, sourceRow, sourceRow + cropWidth * 4)
    const sourceMaskRow = (bbox.top + y) * sourceWidth + bbox.left
    const targetMaskRow = y * cropWidth
    segmented.mask.copy(croppedMask, targetMaskRow, sourceMaskRow, sourceMaskRow + cropWidth)
  }
  for (let pixel = 0; pixel < cropWidth * cropHeight; pixel++) {
    cropped[pixel * 4 + 3] = Math.round(cropped[pixel * 4 + 3]! * croppedMask[pixel]! / 255)
  }

  const targetHeight = Math.max(1, Math.floor(input.height * sceneVariant.productScale))
  // Reserve ground below the product: the contact shadow is painted under its base,
  // so a product pressed against the bottom edge would read as a pasted decal.
  const groundSpace = Math.round(input.height * 0.06)
  const usableHeight = Math.max(1, input.height - groundSpace)
  const scale = Math.min(targetHeight / cropHeight, (input.width * 0.96) / cropWidth, usableHeight / cropHeight)
  const productWidth = Math.max(1, Math.floor(cropWidth * scale))
  const productHeight = Math.max(1, Math.floor(cropHeight * scale))
  const anchor = compositionAnchor(sceneVariant.compositionId)
  const left = Math.max(0, Math.min(input.width - productWidth, Math.round(input.width * anchor.x - productWidth / 2)))
  const top = Math.max(0, Math.min(input.height - productHeight - groundSpace, Math.round(input.height * anchor.y - productHeight / 2)))
  const product = await sharp(cropped, { raw: { width: cropWidth, height: cropHeight, channels: 4 } })
    .resize(productWidth, productHeight, { fit: 'fill', kernel: 'lanczos3' })
    .png().toBuffer()
  const productAlpha = await sharp(product).ensureAlpha().extractChannel('alpha').raw().toBuffer()
  let protectedPixels = 0
  for (const alpha of productAlpha) protectedPixels += alpha / 255
  const inpaintMask = Buffer.alloc(input.width * input.height * 3, 255)
  for (let y = 0; y < productHeight; y++) {
    for (let x = 0; x < productWidth; x++) {
      const protectedValue = 255 - productAlpha[y * productWidth + x]!
      const offset = ((top + y) * input.width + left + x) * 3
      inpaintMask[offset] = protectedValue
      inpaintMask[offset + 1] = protectedValue
      inpaintMask[offset + 2] = protectedValue
    }
  }

  const productLayer = await sharp({ create: { width: input.width, height: input.height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: product, left, top }]).png().toBuffer()
  // Keep the model input free of product silhouettes. A bright scene-specific base
  // prevents SD1.5/SDXL inpaint from collapsing into a flat mid-gray background.
  const sceneCanvas = await renderSceneBase(sceneVariant.sceneId, input.width, input.height)
  const productLayerPath = resolve(input.outputDir, input.assetSpec.id + '-product-layer.png')
  const imagePath = resolve(input.outputDir, input.assetSpec.id + '-scene-canvas.png')
  const maskPath = resolve(input.outputDir, input.assetSpec.id + '-scene-mask.png')
  await mkdir(input.outputDir, { recursive: true })
  await Promise.all([
    sharp(sceneCanvas).png().toFile(imagePath),
    sharp(productLayer).png().toFile(productLayerPath),
    sharp(inpaintMask, { raw: { width: input.width, height: input.height, channels: 3 } }).png().toFile(maskPath),
  ])
  // Sidecar carries options through the unchanged provider call site.
  await writeFile(productLayerPath + '.realism.json', JSON.stringify(realism), 'utf8')
  const productCoverage = protectedPixels / (input.width * input.height)
  const maskCoverage = 1 - productCoverage
  return {
    imagePath, maskPath, productLayerPath,
    width: input.width, height: input.height,
    productCoverage, maskCoverage,
    segmentationMethod: input.maskPath ? 'provided-mask' : 'border-flood-fill',
    realism,
  }
}


type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] }

function finiteOption(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error('Scene realism ' + name + ' must be between ' + min + ' and ' + max)
  }
  return value
}

export function resolveSceneRealism(options: DeepPartial<SceneRealismOptions> = {}): SceneRealismOptions {
  if (options.enabled !== undefined && typeof options.enabled !== 'boolean') throw new Error('Scene realism enabled must be boolean')
  return {
    enabled: options.enabled ?? DEFAULT_SCENE_REALISM.enabled,
    contactShadow: {
      opacity: finiteOption(options.contactShadow?.opacity, DEFAULT_SCENE_REALISM.contactShadow.opacity, 0, 1, 'contactShadow.opacity'),
      blur: finiteOption(options.contactShadow?.blur, DEFAULT_SCENE_REALISM.contactShadow.blur, 0, 0.12, 'contactShadow.blur'),
      offsetX: finiteOption(options.contactShadow?.offsetX, DEFAULT_SCENE_REALISM.contactShadow.offsetX, -0.25, 0.25, 'contactShadow.offsetX'),
      offsetY: finiteOption(options.contactShadow?.offsetY, DEFAULT_SCENE_REALISM.contactShadow.offsetY, -0.1, 0.25, 'contactShadow.offsetY'),
    },
    ambientOcclusion: {
      strength: finiteOption(options.ambientOcclusion?.strength, DEFAULT_SCENE_REALISM.ambientOcclusion.strength, 0, 1, 'ambientOcclusion.strength'),
      radius: Math.round(finiteOption(options.ambientOcclusion?.radius, DEFAULT_SCENE_REALISM.ambientOcclusion.radius, 0, 32, 'ambientOcclusion.radius')),
    },
    colorBleed: {
      strength: finiteOption(options.colorBleed?.strength, DEFAULT_SCENE_REALISM.colorBleed.strength, 0, 1, 'colorBleed.strength'),
      radius: Math.round(finiteOption(options.colorBleed?.radius, DEFAULT_SCENE_REALISM.colorBleed.radius, 0, 32, 'colorBleed.radius')),
    },
    productRelight: {
      strength: finiteOption(options.productRelight?.strength, DEFAULT_SCENE_REALISM.productRelight.strength, 0, 1, 'productRelight.strength'),
      sceneTint: finiteOption(options.productRelight?.sceneTint, DEFAULT_SCENE_REALISM.productRelight.sceneTint, 0, 2, 'productRelight.sceneTint'),
      directional: finiteOption(options.productRelight?.directional, DEFAULT_SCENE_REALISM.productRelight.directional, 0, 0.5, 'productRelight.directional'),
      gamma: finiteOption(options.productRelight?.gamma, DEFAULT_SCENE_REALISM.productRelight.gamma, 0.5, 1.5, 'productRelight.gamma'),
      lightWrap: finiteOption(options.productRelight?.lightWrap, DEFAULT_SCENE_REALISM.productRelight.lightWrap, 0, 0.5, 'productRelight.lightWrap'),
    },
    backgroundTextureBlend: finiteOption(options.backgroundTextureBlend, DEFAULT_SCENE_REALISM.backgroundTextureBlend, 0, 1, 'backgroundTextureBlend'),
    edgeFeather: Math.round(finiteOption(options.edgeFeather, DEFAULT_SCENE_REALISM.edgeFeather, 0, 4, 'edgeFeather')),
    scalePerspective: {
      strength: finiteOption(options.scalePerspective?.strength, DEFAULT_SCENE_REALISM.scalePerspective.strength, 0, 1, 'scalePerspective.strength'),
      skew: finiteOption(options.scalePerspective?.skew, DEFAULT_SCENE_REALISM.scalePerspective.skew, -0.5, 0.5, 'scalePerspective.skew'),
    },
  }
}

function boxBlur(values: Float32Array, width: number, height: number, radius: number): Float32Array {
  if (radius < 1) return values.slice()
  const horizontal = new Float32Array(values.length)
  const result = new Float32Array(values.length)
  const diameter = radius * 2 + 1
  for (let y = 0; y < height; y++) {
    const row = y * width
    let sum = 0
    for (let x = -radius; x <= radius; x++) sum += values[row + Math.max(0, Math.min(width - 1, x))]!
    for (let x = 0; x < width; x++) {
      horizontal[row + x] = sum / diameter
      sum += values[row + Math.min(width - 1, x + radius + 1)]! - values[row + Math.max(0, x - radius)]!
    }
  }
  for (let x = 0; x < width; x++) {
    let sum = 0
    for (let y = -radius; y <= radius; y++) sum += horizontal[Math.max(0, Math.min(height - 1, y)) * width + x]!
    for (let y = 0; y < height; y++) {
      result[y * width + x] = sum / diameter
      sum += horizontal[Math.min(height - 1, y + radius + 1) * width + x]! - horizontal[Math.max(0, y - radius) * width + x]!
    }
  }
  return result
}

async function loadRealismOptions(productLayerPath: string): Promise<SceneRealismOptions> {
  try { return resolveSceneRealism(JSON.parse(await readFile(productLayerPath + '.realism.json', 'utf8'))) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Cannot read scene realism options: ' + (error instanceof Error ? error.message : String(error)))
    return resolveSceneRealism()
  }
}

function featherProductLayer(product: Buffer, width: number, height: number, radius: number): Buffer {
  if (radius < 1) return product
  const pixels = width * height
  const alpha = new Float32Array(pixels)
  const red = new Float32Array(pixels)
  const green = new Float32Array(pixels)
  const blue = new Float32Array(pixels)
  for (let pixel = 0; pixel < pixels; pixel++) {
    const offset = pixel * 4
    const value = product[offset + 3]! / 255
    alpha[pixel] = value
    red[pixel] = product[offset]! * value
    green[pixel] = product[offset + 1]! * value
    blue[pixel] = product[offset + 2]! * value
  }
  const blurredAlpha = boxBlur(alpha, width, height, radius)
  const colorRadius = Math.max(2, radius * 2)
  const blurredRed = boxBlur(red, width, height, colorRadius)
  const blurredGreen = boxBlur(green, width, height, colorRadius)
  const blurredBlue = boxBlur(blue, width, height, colorRadius)
  const colorAlpha = boxBlur(alpha, width, height, colorRadius)
  const result = Buffer.from(product)
  for (let pixel = 0; pixel < pixels; pixel++) {
    const offset = pixel * 4
    const originalAlpha = alpha[pixel]!
    if (originalAlpha >= 0.98) continue
    const coverage = Math.max(0.0001, colorAlpha[pixel]!)
    const cleanRed = blurredRed[pixel]! / coverage
    const cleanGreen = blurredGreen[pixel]! / coverage
    const cleanBlue = blurredBlue[pixel]! / coverage
    const edge = originalAlpha > 0.02 && originalAlpha < 0.98
    const outputAlpha = originalAlpha <= 0.02 ? Math.min(1, blurredAlpha[pixel]! * 0.82) : Math.min(1, blurredAlpha[pixel]!)
    const mix = Math.min(1, Math.max(0, (blurredAlpha[pixel]! - originalAlpha) * 3 + (edge ? 0.65 : 0.35)))
    result[offset] = Math.round(product[offset]! * (1 - mix) + cleanRed * mix)
    result[offset + 1] = Math.round(product[offset + 1]! * (1 - mix) + cleanGreen * mix)
    result[offset + 2] = Math.round(product[offset + 2]! * (1 - mix) + cleanBlue * mix)
    result[offset + 3] = Math.round(outputAlpha * 255)
  }
  return result
}

function applySceneFusion(scene: Buffer, product: Buffer, width: number, height: number, options: SceneRealismOptions): Buffer {
  const pixels = width * height
  const alpha = new Float32Array(pixels)
  const result = Buffer.from(scene)
  if (!options.enabled) {
    for (let pixel = 0; pixel < pixels; pixel++) {
      const offset = pixel * 4
      const productAlpha = product[offset + 3]! / 255
      if (productAlpha <= 0) continue
      if (productAlpha >= 1) { for (let channel = 0; channel < 4; channel++) result[offset + channel] = product[offset + channel]!; continue }
      const sceneAlpha = scene[offset + 3]! / 255
      const outAlpha = productAlpha + sceneAlpha * (1 - productAlpha)
      for (let channel = 0; channel < 3; channel++) result[offset + channel] = Math.round((product[offset + channel]! * productAlpha + scene[offset + channel]! * sceneAlpha * (1 - productAlpha)) / Math.max(1e-9, outAlpha))
      result[offset + 3] = Math.round(outAlpha * 255)
    }
    return result
  }
  let left = width, top = height, right = -1, bottom = -1, count = 0
  let red = 0, green = 0, blue = 0
  for (let pixel = 0; pixel < pixels; pixel++) {
    const offset = pixel * 4
    const value = product[offset + 3]! / 255
    alpha[pixel] = value
    if (value <= 0) continue
    count++
    red += product[offset]!; green += product[offset + 1]!; blue += product[offset + 2]!
    const x = pixel % width, y = Math.floor(pixel / width)
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y)
  }
  if (count === 0 || right < left || bottom < top) return result
  const productMean = { r: red / count, g: green / count, b: blue / count }
  const bboxWidth = right - left + 1, bboxHeight = bottom - top + 1
  const relightPad = Math.round(Math.min(width, height) * 0.08)
  let sceneR = 0, sceneG = 0, sceneB = 0, sceneCount = 0
  for (let y = Math.max(0, top - relightPad); y <= Math.min(height - 1, bottom + relightPad); y++) {
    for (let x = Math.max(0, left - relightPad); x <= Math.min(width - 1, right + relightPad); x++) {
      const pixel = y * width + x
      if (alpha[pixel]! >= 0.01) continue
      const offset = pixel * 4
      sceneR += scene[offset]!
      sceneG += scene[offset + 1]!
      sceneB += scene[offset + 2]!
      sceneCount++
    }
  }
  const sceneMean = sceneCount > 0 ? [sceneR / sceneCount, sceneG / sceneCount, sceneB / sceneCount] : [240, 230, 215]
  const sceneAverage = (sceneMean[0]! + sceneMean[1]! + sceneMean[2]!) / 3
  const sceneChroma = sceneMean.map((value) => value / Math.max(1, sceneAverage))
  const relightBlur = options.productRelight.strength > 0
    ? boxBlur(alpha, width, height, Math.max(2, Math.round(Math.min(width, height) * 0.006)))
    : null
  const ground = bottom + options.contactShadow.offsetY * height
  const shadowX = (left + right) / 2 + options.contactShadow.offsetX * width
  const perspective = options.scalePerspective.strength
  const shadowRx = bboxWidth * (0.34 + 0.16 * perspective) + width * options.contactShadow.blur
  const shadowRy = Math.max(1, bboxHeight * (0.032 + 0.028 * perspective) + height * options.contactShadow.blur * 0.32)
  const aoBlur = options.ambientOcclusion.radius > 0 ? boxBlur(alpha, width, height, options.ambientOcclusion.radius) : null
  const bleedBlur = options.colorBleed.radius > 0 ? boxBlur(alpha, width, height, options.colorBleed.radius) : null
  const shapeShadowBlur = options.contactShadow.opacity > 0
    ? boxBlur(alpha, width, height, Math.max(2, Math.round(Math.min(width, height) * 0.005)))
    : null
  const shapeShadowX = Math.round(options.contactShadow.offsetX * width * 0.35)
  const shapeShadowY = Math.round(options.contactShadow.offsetY * height * 0.6)
  for (let pixel = 0; pixel < pixels; pixel++) {
    const offset = pixel * 4
    const productAlpha = alpha[pixel]!
    if (productAlpha > 0) {
      const x = pixel % width, y = Math.floor(pixel / width)
      const sceneAlpha = scene[offset + 3]! / 255
      const outAlpha = productAlpha + sceneAlpha * (1 - productAlpha)
      const strength = options.productRelight.strength
      const nx = (x - left) / Math.max(1, bboxWidth - 1)
      const ny = (y - top) / Math.max(1, bboxHeight - 1)
      const directional = 1 + strength * (0.1 - options.productRelight.directional * nx - options.productRelight.directional * 0.7 * ny)
      const edgeInside = relightBlur ? Math.max(0, productAlpha - relightBlur[pixel]!) : 0
      const wrap = Math.min(options.productRelight.lightWrap, edgeInside * 0.55)
      for (let channel = 0; channel < 3; channel++) {
        const original = product[offset + channel]!
        const tint = 1 + strength * (sceneChroma[channel]! - 1) * options.productRelight.sceneTint
        const toned = Math.pow(Math.max(0, original) / 255, options.productRelight.gamma) * 255
        const relit = Math.max(0, Math.min(255, toned * tint * directional))
        const wrapped = relit * (1 - wrap) + scene[offset + channel]! * wrap
        const relitProduct = original * (1 - strength) + wrapped * strength
        result[offset + channel] = Math.round((relitProduct * productAlpha + scene[offset + channel]! * sceneAlpha * (1 - productAlpha)) / Math.max(1e-9, outAlpha))
      }
      result[offset + 3] = Math.round(outAlpha * 255)
      continue
    }
    const x = pixel % width, y = Math.floor(pixel / width)
    let light = 0
    if (shapeShadowBlur) {
      const shadowPixelY = Math.max(0, Math.min(height - 1, y - shapeShadowY))
      const shadowPixelX = Math.max(0, Math.min(width - 1, x - shapeShadowX))
      light -= options.contactShadow.opacity * 0.7 * shapeShadowBlur[shadowPixelY * width + shadowPixelX]!
    }
    if (options.contactShadow.opacity > 0) {
      const dx = (x - shadowX) / Math.max(1, shadowRx)
      const dy = (y - ground) / Math.max(1, shadowRy)
      const skewedX = dx + options.scalePerspective.skew * dy * perspective
      if (skewedX ** 2 + dy ** 2 < 6) light -= options.contactShadow.opacity * 0.8 * Math.exp(-1.65 * (skewedX ** 2 + dy ** 2))
    }
    const ao = aoBlur ? Math.max(0, aoBlur[pixel]! - productAlpha) * options.ambientOcclusion.strength * 0.32 : 0
    light -= Math.min(0.3, ao)
    for (let channel = 0; channel < 3; channel++) {
      const base = scene[offset + channel]!
      const occluded = Math.max(0, base * (1 + light))
      const bleed = bleedBlur ? bleedBlur[pixel]! * options.colorBleed.strength * 0.16 : 0
      const target = channel === 0 ? productMean.r : channel === 1 ? productMean.g : productMean.b
      result[offset + channel] = Math.round(occluded * (1 - bleed) + target * bleed)
    }
  }
  return result
}

export async function compositeProductLayer(input: { scenePath: string; cleanScenePath?: string | undefined; productLayerPath: string; outputPath: string; realism?: DeepPartial<SceneRealismOptions> | undefined }): Promise<void> {
  let sceneBytes: Buffer
  let productBytes: Buffer
  let cleanSceneBytes: Buffer | undefined
  try {
    ;[sceneBytes, productBytes] = await Promise.all([readFile(input.scenePath), readFile(input.productLayerPath)])
    if (input.cleanScenePath) cleanSceneBytes = await readFile(input.cleanScenePath)
  } catch (error) {
    throw new Error('Cannot composite product layer: ' + (error instanceof Error ? error.message : String(error)))
  }
  const [sceneMeta, productMeta] = await Promise.all([sharp(sceneBytes).metadata(), sharp(productBytes).metadata()])
  if (!sceneMeta.width || !sceneMeta.height || sceneMeta.width !== productMeta.width || sceneMeta.height !== productMeta.height) {
    throw new Error('Cannot composite product layer: scene and product layer dimensions must match')
  }
  const options = input.realism === undefined ? await loadRealismOptions(input.productLayerPath) : resolveSceneRealism(input.realism)
  const [scenePixels, productPixels] = await Promise.all([
    sharp(sceneBytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
    sharp(productBytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
  ])
  let backgroundPixels = scenePixels.data
  if (cleanSceneBytes) {
    const cleanPixels = await sharp(cleanSceneBytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    if (cleanPixels.info.width !== sceneMeta.width || cleanPixels.info.height !== sceneMeta.height) {
      throw new Error('Cannot composite product layer: clean scene and product layer dimensions must match')
    }
    const alpha = new Float32Array(sceneMeta.width * sceneMeta.height)
    for (let pixel = 0; pixel < alpha.length; pixel++) alpha[pixel] = productPixels.data[pixel * 4 + 3]! / 255
    const cleanupRadius = Math.max(2, Math.round(Math.min(sceneMeta.width, sceneMeta.height) * 0.012))
    const expandedAlpha = boxBlur(alpha, sceneMeta.width, sceneMeta.height, cleanupRadius)
    backgroundPixels = Buffer.from(scenePixels.data)
    let offsetCount = 0
    let offsetR = 0
    let offsetG = 0
    let offsetB = 0
    for (let pixel = 0; pixel < alpha.length; pixel++) {
      if (alpha[pixel]! >= 0.01) continue
      const offset = pixel * 4
      const r = scenePixels.data[offset]!
      const g = scenePixels.data[offset + 1]!
      const b = scenePixels.data[offset + 2]!
      const minChannel = Math.min(r, g, b)
      const chroma = Math.max(r, g, b) - minChannel
      if (minChannel >= 225 && chroma <= 48) continue
      offsetR += r - cleanPixels.data[offset]!
      offsetG += g - cleanPixels.data[offset + 1]!
      offsetB += b - cleanPixels.data[offset + 2]!
      offsetCount++
    }
    const colorOffset = offsetCount > 0 ? [offsetR / offsetCount, offsetG / offsetCount, offsetB / offsetCount] : [0, 0, 0]
    for (let pixel = 0; pixel < alpha.length; pixel++) {
      if (expandedAlpha[pixel]! <= 0) continue
      const offset = pixel * 4
      const r = scenePixels.data[offset]!
      const g = scenePixels.data[offset + 1]!
      const b = scenePixels.data[offset + 2]!
      const minChannel = Math.min(r, g, b)
      const chroma = Math.max(r, g, b) - minChannel
      const brightnessWeight = Math.max(0, Math.min(1, (minChannel - 220) / 25))
      const chromaWeight = Math.max(0, Math.min(1, (60 - chroma) / 30))
      const ghostWeight = brightnessWeight * chromaWeight
      if (ghostWeight <= 0) continue
      const cleanup = Math.max(alpha[pixel]!, Math.min(1, expandedAlpha[pixel]! / 0.02)) * ghostWeight
      for (let channel = 0; channel < 3; channel++) {
        const replacement = Math.max(0, Math.min(255, cleanPixels.data[offset + channel]! + colorOffset[channel]!))
        backgroundPixels[offset + channel] = Math.round(scenePixels.data[offset + channel]! * (1 - cleanup) + replacement * cleanup)
      }
    }
    if (options.enabled && options.backgroundTextureBlend > 0) {
      const blend = options.backgroundTextureBlend
      for (let offset = 0; offset < backgroundPixels.length; offset += 4) {
        for (let channel = 0; channel < 3; channel++) {
          backgroundPixels[offset + channel] = Math.round(backgroundPixels[offset + channel]! * (1 - blend) + cleanPixels.data[offset + channel]! * blend)
        }
      }
    }
  }
  const fusedProduct = options.enabled && options.edgeFeather > 0 && options.productRelight.strength > 0
    ? featherProductLayer(productPixels.data, sceneMeta.width, sceneMeta.height, options.edgeFeather)
    : productPixels.data
  const fused = applySceneFusion(backgroundPixels, fusedProduct, sceneMeta.width, sceneMeta.height, options)
  await sharp(fused, { raw: { width: sceneMeta.width, height: sceneMeta.height, channels: 4 } }).png().toFile(input.outputPath)
}
