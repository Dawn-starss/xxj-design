import { mkdir } from 'node:fs/promises'
import { dirname, extname } from 'node:path'
import sharp from 'sharp'
import type { AssetSpec } from '../../core/types.ts'
import { buildTextOverlay } from '../../render/textLayers.ts'
import { segmentProduct } from './sceneCanvas.ts'

export interface RenderAssetInput {
  assetSpec: AssetSpec
  sourceImagePath: string
  outputPath: string
}

interface CardLayout {
  x: number
  y: number
  width: number
  height: number
  padding: number
}

function backgroundForRole(role: string): string {
  if (role === 'white-background') return '#ffffff'
  if (role === 'main-portrait') return '#f4f1ec'
  if (role === 'detail-story' || role === 'detail-facts') return '#faf9f6'
  return '#f7f5f1'
}

function layoutForRole(role: string, width: number, height: number): CardLayout {
  if (role === 'white-background') {
    const margin = Math.round(width * 0.05)
    return { x: margin, y: margin, width: width - margin * 2, height: height - margin * 2, padding: 0 }
  }
  if (role === 'main-portrait') {
    return { x: Math.round(width * 0.08), y: Math.round(height * 0.24), width: Math.round(width * 0.84), height: Math.round(height * 0.62), padding: Math.round(width * 0.018) }
  }
  if (role === 'detail-story' || role === 'detail-facts') {
    return { x: Math.round(width * 0.07), y: Math.round(height * 0.23), width: Math.round(width * 0.86), height: Math.round(height * 0.6), padding: Math.round(width * 0.016) }
  }
  return { x: Math.round(width * 0.07), y: Math.round(height * 0.22), width: Math.round(width * 0.86), height: Math.round(height * 0.68), padding: Math.round(width * 0.018) }
}

function cardSvg(width: number, height: number, card: CardLayout): Buffer {
  const radius = Math.round(Math.min(card.width, card.height) * 0.025)
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '">',
    '<rect x="' + (card.x + 10) + '" y="' + (card.y + 14) + '" width="' + card.width + '" height="' + card.height + '" rx="' + radius + '" fill="#1f2933" opacity="0.10"/>',
    '<rect x="' + card.x + '" y="' + card.y + '" width="' + card.width + '" height="' + card.height + '" rx="' + radius + '" fill="#ffffff"/>',
    '</svg>',
  ].join('')
  return Buffer.from(svg)
}

export async function renderAsset(input: RenderAssetInput): Promise<void> {
  const { assetSpec, sourceImagePath, outputPath } = input
  await mkdir(dirname(outputPath), { recursive: true })
  const card = layoutForRole(assetSpec.role, assetSpec.width, assetSpec.height)
  const contentWidth = Math.max(1, card.width - card.padding * 2)
  const contentHeight = Math.max(1, card.height - card.padding * 2)
  let resizedData: Buffer
  let resizedWidth: number
  let resizedHeight: number
  if (assetSpec.role === 'white-background') {
    const source = await sharp(sourceImagePath).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    if (source.info.channels !== 4) throw new Error('White-background rendering could not decode source image as RGBA')
    const segmented = segmentProduct(source.data, source.info.width, source.info.height)
    const cropWidth = segmented.bbox.right - segmented.bbox.left + 1
    const cropHeight = segmented.bbox.bottom - segmented.bbox.top + 1
    const boxArea = cropWidth * cropHeight
    const maskDensity = segmented.coverage / (boxArea / (source.info.width * source.info.height))
    if (segmented.coverage < 0.04 || maskDensity < 0.2) {
      throw new Error('White-background segmentation is too sparse to render safely; provide a cleaner source image with the complete product separated from its background')
    }
    const cropped = Buffer.alloc(cropWidth * cropHeight * 4)
    const croppedMask = Buffer.alloc(cropWidth * cropHeight)
    for (let y = 0; y < cropHeight; y++) {
      const sourceRow = ((segmented.bbox.top + y) * source.info.width + segmented.bbox.left) * 4
      const targetRow = y * cropWidth * 4
      source.data.copy(cropped, targetRow, sourceRow, sourceRow + cropWidth * 4)
      const sourceMaskRow = (segmented.bbox.top + y) * source.info.width + segmented.bbox.left
      segmented.mask.copy(croppedMask, y * cropWidth, sourceMaskRow, sourceMaskRow + cropWidth)
    }
    for (let pixel = 0; pixel < croppedMask.length; pixel++) {
      cropped[pixel * 4 + 3] = Math.round(cropped[pixel * 4 + 3]! * croppedMask[pixel]! / 255)
    }
    const rendered = await sharp(cropped, { raw: { width: cropWidth, height: cropHeight, channels: 4 } })
      .resize(contentWidth, contentHeight, { fit: 'inside', kernel: 'lanczos3' })
      .png()
      .toBuffer({ resolveWithObject: true })
    resizedData = rendered.data
    resizedWidth = rendered.info.width
    resizedHeight = rendered.info.height
  } else {
    const rendered = await sharp(sourceImagePath)
      .flatten({ background: '#ffffff' })
      .resize(contentWidth, contentHeight, { fit: 'inside' })
      .toBuffer({ resolveWithObject: true })
    resizedData = rendered.data
    resizedWidth = rendered.info.width
    resizedHeight = rendered.info.height
  }
  const imageX = card.x + card.padding + Math.round((contentWidth - resizedWidth) / 2)
  const imageY = card.y + card.padding + Math.round((contentHeight - resizedHeight) / 2)
  const composites: Array<{ input: Buffer; top: number; left: number }> = []
  if (assetSpec.role !== 'white-background') composites.push({ input: cardSvg(assetSpec.width, assetSpec.height, card), top: 0, left: 0 })
  composites.push({ input: resizedData, top: imageY, left: imageX })
  if (assetSpec.role !== 'white-background') {
    composites.push({
      input: buildTextOverlay({
        width: assetSpec.width,
        height: assetSpec.height,
        role: assetSpec.role,
        ...(assetSpec.headline ? { headline: assetSpec.headline } : {}),
        ...(assetSpec.subline ? { subline: assetSpec.subline } : {}),
      }),
      top: 0,
      left: 0,
    })
  }
  let pipeline = sharp({ create: { width: assetSpec.width, height: assetSpec.height, channels: 3, background: backgroundForRole(assetSpec.role) } }).composite(composites)
  const extension = extname(outputPath).toLowerCase()
  if (extension === '.jpg' || extension === '.jpeg') pipeline = pipeline.jpeg({ quality: 94, mozjpeg: true })
  else pipeline = pipeline.png({ compressionLevel: 9 })
  await pipeline.toFile(outputPath)
}
