import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import sharp from 'sharp'
import { getLayout, resolveLayoutSlots, type LayoutSlot } from '../../strategy/layouts.ts'

export interface DetailPageSection {
  readonly assetPath: string
  readonly layoutId: string
  readonly title?: string | undefined
  readonly subtitle?: string | undefined
  readonly bullets?: readonly string[] | undefined
  readonly table?: readonly (readonly [string, string])[] | undefined
  /** Section height as a multiple of page width. Defaults are derived from the layout. */
  readonly heightRatio?: number | undefined
}

export interface ComposeDetailPageInput {
  readonly outputPath: string
  readonly width: number
  readonly maxHeight: number
  readonly sections: readonly DetailPageSection[]
  readonly background?: string | undefined
  readonly safeMargin?: number | undefined
  readonly minTitleFontSize?: number | undefined
  readonly minBodyFontSize?: number | undefined
  readonly accentColor?: string | undefined
  readonly textColor?: string | undefined
  /** Extra vertical gap between sections, as a fraction of width. */
  readonly gapRatio?: number | undefined
}

export interface ComposeDetailPageResult {
  readonly outputPath: string
  readonly width: number
  readonly height: number
  readonly sectionCount: number
  readonly sectionHeights: readonly number[]
}

const FONT_STACK = "'Microsoft YaHei','Noto Sans CJK SC','PingFang SC','Hiragino Sans GB',Arial,sans-serif"

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** Rough advance width: CJK and full-width punctuation take ~1em, others ~0.55em. */
function estimatedWidth(text: string, fontSize: number): number {
  let total = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    const wide = (code >= 0x2e80 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af) || (code >= 0xff00 && code <= 0xff60)
    total += wide ? fontSize : fontSize * 0.55
  }
  return total
}

function wrapText(text: string, fontSize: number, maxWidth: number, maxLines: number): string[] {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length === 0) return []
  const lines: string[] = []
  let current = ''
  for (const char of normalized) {
    const candidate = current + char
    if (estimatedWidth(candidate, fontSize) > maxWidth && current.length > 0) {
      lines.push(current)
      current = char
      if (lines.length === maxLines) break
    } else {
      current = candidate
    }
  }
  if (lines.length < maxLines && current.length > 0) lines.push(current)
  if (lines.length === maxLines) {
    const consumed = lines.join('').length
    if (consumed < normalized.length) {
      let last = lines[maxLines - 1]!
      while (last.length > 1 && estimatedWidth(last + '…', fontSize) > maxWidth) last = last.slice(0, -1)
      lines[maxLines - 1] = last + '…'
    }
  }
  return lines
}

function defaultHeightRatio(slot: LayoutSlot[]): number {
  const image = slot.find((entry) => entry.region === 'image')
  if (image && image.w >= 0.98 && image.h >= 0.98) return 1.18
  if (image && image.h >= 0.55) return 1.02
  return 0.86
}

function textLines(lines: readonly string[], x: number, y: number, fontSize: number, lineHeight: number, color: string, align: 'left' | 'center' | 'right', width: number): string {
  const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start'
  const originX = align === 'center' ? x + width / 2 : align === 'right' ? x + width : x
  return lines.map((line, index) => '<text x="' + originX + '" y="' + Math.round(y + fontSize + index * lineHeight) + '" font-family="' + FONT_STACK + '" font-size="' + fontSize + '" fill="' + color + '" text-anchor="' + anchor + '">' + escapeXml(line) + '</text>').join('')
}

/**
 * Composes reviewed module assets into one deterministic long image.
 *
 * All copy is drawn locally as SVG text; the diffusion model never renders text.
 * Fails closed when the composed height would exceed the platform maximum.
 */
export async function composeDetailPage(input: ComposeDetailPageInput): Promise<ComposeDetailPageResult> {
  if (!Number.isSafeInteger(input.width) || input.width < 320) throw new Error('Detail page width must be an integer of at least 320')
  if (!Number.isSafeInteger(input.maxHeight) || input.maxHeight < input.width) throw new Error('Detail page maxHeight must be an integer at least the width')
  if (!Array.isArray(input.sections) || input.sections.length === 0) throw new Error('Detail page requires at least one section')
  const marginRatio = input.safeMargin ?? 0.05
  const gapRatio = input.gapRatio ?? 0.03
  const background = input.background ?? '#FFFFFF'
  const textColor = input.textColor ?? '#1F2328'
  const accent = input.accentColor ?? '#202124'
  const margin = Math.round(input.width * marginRatio)
  const gap = Math.round(input.width * gapRatio)
  const titleSize = Math.max(input.minTitleFontSize ?? 24, Math.round(input.width * 0.045))
  const bodySize = Math.max(input.minBodyFontSize ?? 16, Math.round(input.width * 0.028))

  const prepared: Array<{ section: DetailPageSection; layoutSlots: LayoutSlot[]; height: number; top: number }> = []
  let cursor = margin
  for (const section of input.sections) {
    const layout = getLayout(section.layoutId)
    if (!layout) throw new Error('Unknown layout id for section: ' + section.layoutId)
    const ratio = section.heightRatio ?? defaultHeightRatio(layout.slots as unknown as LayoutSlot[])
    if (!Number.isFinite(ratio) || ratio <= 0) throw new Error('Section heightRatio must be positive')
    const height = Math.round(input.width * ratio)
    prepared.push({ section, layoutSlots: layout.slots as unknown as LayoutSlot[], height, top: cursor })
    cursor += height + gap
  }
  const totalHeight = cursor - gap + margin
  if (totalHeight > input.maxHeight) {
    throw new Error('Composed detail page height ' + totalHeight + ' exceeds the platform maximum ' + input.maxHeight + '; reduce sections or enable a taller profile')
  }

  const overlayParts: string[] = []
  const composites: Array<{ input: Buffer; left: number; top: number }> = []

  for (const item of prepared) {
    const { section, layoutSlots, height, top } = item
    const layout = getLayout(section.layoutId)!
    const slots = resolveLayoutSlots(layout, input.width, height)
      .map((slot) => ({ ...slot, pxY: slot.pxY + top }))

    const imageSlot = slots.find((slot) => slot.region === 'image')
    if (imageSlot) {
      let bytes: Buffer
      try {
        bytes = await readFile(resolve(section.assetPath))
      } catch (error) {
        throw new Error('Cannot read section asset ' + section.assetPath + ': ' + (error instanceof Error ? error.message : String(error)))
      }
      const resized = await sharp(bytes)
        .resize(Math.max(1, imageSlot.pxW), Math.max(1, imageSlot.pxH), { fit: 'cover', position: 'attention' })
        .png()
        .toBuffer()
      composites.push({ input: resized, left: imageSlot.pxX, top: imageSlot.pxY })
    }

    for (const slot of slots) {
      if (slot.region === 'title' && section.title) {
        const lines = wrapText(section.title, titleSize, slot.pxW, slot.maxLines ?? 2)
        overlayParts.push(textLines(lines, slot.pxX, slot.pxY, titleSize, Math.round(titleSize * 1.28), textColor, slot.align, slot.pxW))
      }
      if (slot.region === 'subtitle' && section.subtitle) {
        const lines = wrapText(section.subtitle, bodySize, slot.pxW, slot.maxLines ?? 2)
        overlayParts.push(textLines(lines, slot.pxX, slot.pxY, bodySize, Math.round(bodySize * 1.4), accent, slot.align, slot.pxW))
      }
      if (slot.region === 'bullets' && section.bullets && section.bullets.length > 0) {
        const maxLines = Math.max(1, slot.maxLines ?? 4)
        const perBullet = Math.max(1, Math.floor(maxLines / section.bullets.length))
        let y = slot.pxY
        for (const bullet of section.bullets) {
          const lines = wrapText('· ' + bullet, bodySize, slot.pxW, perBullet)
          overlayParts.push(textLines(lines, slot.pxX, y, bodySize, Math.round(bodySize * 1.45), textColor, slot.align, slot.pxW))
          y += lines.length * Math.round(bodySize * 1.45) + Math.round(bodySize * 0.4)
        }
      }
      if (slot.region === 'table' && section.table && section.table.length > 0) {
        const rowHeight = Math.max(bodySize + Math.round(bodySize * 0.7), Math.round(slot.pxH / Math.max(1, section.table.length)))
        const labelWidth = Math.round(slot.pxW * 0.42)
        let y = slot.pxY
        for (const [label, value] of section.table) {
          overlayParts.push(textLines(wrapText(label, bodySize, labelWidth - 8, 1), slot.pxX, y, bodySize, rowHeight, accent, 'left', labelWidth))
          overlayParts.push(textLines(wrapText(value, bodySize, slot.pxW - labelWidth - 8, 1), slot.pxX + labelWidth, y, bodySize, rowHeight, textColor, 'left', slot.pxW - labelWidth))
          y += rowHeight
          if (y > slot.pxY + slot.pxH) break
        }
      }
      if (slot.region === 'footer' && section.subtitle) {
        const lines = wrapText(section.subtitle, Math.max(bodySize - 2, input.minBodyFontSize ?? 14), slot.pxW, slot.maxLines ?? 1)
        overlayParts.push(textLines(lines, slot.pxX, slot.pxY, Math.max(bodySize - 2, 12), Math.round(bodySize * 1.3), accent, slot.align, slot.pxW))
      }
    }
  }

  const overlaySvg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + input.width + '" height="' + totalHeight + '">' + overlayParts.join('') + '</svg>'
  const canvas = await sharp({ create: { width: input.width, height: totalHeight, channels: 3, background } })
    .composite([...composites.map((item) => ({ input: item.input, left: item.left, top: item.top })), { input: Buffer.from(overlaySvg, 'utf8') }])
    // The SVG overlay is transparent by nature; flatten so the delivered page stays opaque
    // and passes the same hasAlpha=false contract as every other asset.
    .flatten({ background })
    .removeAlpha()
    .png()
    .toBuffer()

  const outputPath = resolve(input.outputPath)
  await mkdir(dirname(outputPath), { recursive: true })
  await writeFile(outputPath, canvas)
  return {
    outputPath,
    width: input.width,
    height: totalHeight,
    sectionCount: prepared.length,
    sectionHeights: prepared.map((item) => item.height),
  }
}
