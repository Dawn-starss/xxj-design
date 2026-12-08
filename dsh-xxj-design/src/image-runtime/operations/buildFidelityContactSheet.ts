import { stat } from 'node:fs/promises'
import sharp, { type OverlayOptions } from 'sharp'

export interface FidelityContactItem {
  label: string
  path: string
}

export interface FidelityContactSheetInput {
  items: FidelityContactItem[]
  outputPath: string
  cellWidth?: number
  cellHeight?: number
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

export async function buildFidelityContactSheet(input: FidelityContactSheetInput): Promise<void> {
  const items: FidelityContactItem[] = []
  for (const item of input.items) {
    try {
      await stat(item.path)
      items.push(item)
    } catch {
      // Failed provider steps may not produce a scene or final image; keep the remaining evidence visible.
    }
  }
  if (items.length === 0) throw new Error('Fidelity contact sheet requires at least one existing item')
  const cellWidth = input.cellWidth ?? 300
  const imageHeight = input.cellHeight ?? 300
  const labelHeight = 36
  const width = cellWidth * items.length
  const height = imageHeight + labelHeight
  const composites: OverlayOptions[] = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!
    const image = await sharp(item.path).resize(cellWidth, imageHeight, { fit: 'contain', background: '#f3f4f6' }).png().toBuffer()
    const label = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="' + cellWidth + '" height="' + labelHeight + '"><rect width="100%" height="100%" fill="#111827"/><text x="12" y="24" fill="#ffffff" font-family="Arial, sans-serif" font-size="15">' + escapeXml(item.label) + '</text></svg>')
    composites.push({ input: image, left: index * cellWidth, top: 0 })
    composites.push({ input: label, left: index * cellWidth, top: imageHeight })
  }
  await sharp({ create: { width, height, channels: 3, background: '#e5e7eb' } }).composite(composites).jpeg({ quality: 90 }).toFile(input.outputPath)
}
