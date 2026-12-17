import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import sharp, { type Sharp } from 'sharp'
import {
  assertLayoutCoversContent,
  getLayout,
  type LayoutRegion,
  type LayoutSlot,
  type LayoutTemplate,
} from '../../strategy/layouts.ts'

export type DetailPageOutputFormat = 'png' | 'jpeg'

export interface DetailPageSection {
  readonly assetPath: string
  readonly layoutId: string
  readonly title?: string | undefined
  readonly subtitle?: string | undefined
  readonly bullets?: readonly string[] | undefined
  readonly table?: readonly (readonly [string, string])[] | undefined
  /** Minimum section height as a multiple of page width. Content-driven growth may increase it. */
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
  /** Defaults to png. Hosts choose jpeg for platforms that do not accept png. */
  readonly outputFormat?: DetailPageOutputFormat | undefined
  /** Hard byte ceiling for the encoded page. Exceeding it fails instead of writing an oversized file. */
  readonly maxFileBytes?: number | undefined
}

export interface ComposeDetailPageSlotRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface ComposeDetailPageImageGeometry {
  readonly fit: 'contain' | 'cover'
  readonly sourceWidth: number
  readonly sourceHeight: number
  readonly renderedWidth: number
  readonly renderedHeight: number
  readonly left: number
  readonly top: number
  readonly slot: ComposeDetailPageSlotRect
  readonly crop: ComposeDetailPageSlotRect | null
}

export interface ComposeDetailPageTextBox {
  readonly region: LayoutRegion
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly backdrop: boolean
}

export interface ComposeDetailPageSectionResult {
  readonly height: number
  readonly top: number
  readonly image?: ComposeDetailPageImageGeometry | undefined
  readonly textBoxes: readonly ComposeDetailPageTextBox[]
}

export interface ComposeDetailPageLayoutMetrics {
  readonly margin: number
  readonly gap: number
  readonly titleFontSize: number
  readonly bodyFontSize: number
  readonly safeArea: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }
}

export interface ComposeDetailPageResult {
  readonly outputPath: string
  readonly width: number
  readonly height: number
  readonly sectionCount: number
  readonly sectionHeights: readonly number[]
  readonly sectionResults: readonly ComposeDetailPageSectionResult[]
  readonly layout: ComposeDetailPageLayoutMetrics
  readonly format: DetailPageOutputFormat
  readonly fileBytes: number
}

const FONT_STACK = "'Microsoft YaHei','Noto Sans CJK SC','PingFang SC','Hiragino Sans GB',Arial,sans-serif"
const IMAGE_MATTE = '#F7F5F1'
const MAX_TEXT_FIELD_CHARACTERS = 50_000
const MAX_PAGE_TEXT_CHARACTERS = 200_000
const MAX_TEXT_MEASUREMENTS = 6_000
const MAX_MEASUREMENT_CACHE_ENTRIES = 4_096
const MAX_MEASUREMENT_CACHE_CHARACTERS = 8_000_000

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function toWellFormed(value: string): string {
  let result = ''
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value.slice(index, index + 2)
        index += 1
      } else {
        result += '\ufffd'
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += '\ufffd'
    } else {
      result += value[index]!
    }
  }
  return result
}

function normalizeText(value: string): string {
  if (value.length === 0) return ''
  // Collapse whitespace the way the old wrapper did, then replace characters
  // XML 1.0 forbids so the measurement SVG and the final page SVG stay identical.
  return toWellFormed(value)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '\ufffd')
}

/**
 * Search heuristic only. It chooses the first candidate prefix to measure; every
 * wrapping, geometry and overflow decision uses the actual rendered advance width.
 */
function approximateSearchWidth(text: string, fontSize: number): number {
  let total = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    let ratio = 0.58
    if (char === ' ' || char === '\t') ratio = 0.3
    else if ((code >= 0x2e80 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xff00 && code <= 0xff60) || code >= 0x1f000) ratio = 1
    else if (code >= 0x41 && code <= 0x5a) ratio = 0.7
    else if (code >= 0x61 && code <= 0x7a) ratio = 0.55
    else if (code >= 0x30 && code <= 0x39) ratio = 0.58
    else if (code >= 0x21 && code <= 0x2f || code >= 0x3a && code <= 0x40
      || code >= 0x5b && code <= 0x60 || code >= 0x7b && code <= 0x7e) ratio = 0.4
    total += fontSize * ratio
  }
  return total * 1.06
}

interface GraphemeCluster {
  readonly start: number
  readonly end: number
  readonly searchWidth: number
}

function segmentClusters(text: string, fontSize: number): GraphemeCluster[] {
  const clusters: GraphemeCluster[] = []
  for (const part of graphemeSegmenter.segment(text)) {
    const value = part.segment
    clusters.push({
      start: part.index,
      end: part.index + value.length,
      searchWidth: approximateSearchWidth(value, fontSize),
    })
  }
  return clusters
}

/**
 * Measures the actual advance width used by librsvg/Pango text layout. A text is
 * rendered twice with the exact font stack and size used by the final page: once
 * with text-anchor=start and once with text-anchor=end. The horizontal displacement
 * between the two rendered copies is the logical advance width. Sub-pixel edge
 * reconstruction keeps the result accurate to a fraction of a pixel.
 */
class DetailTextMeasurer {
  private readonly cache = new Map<string, number>()
  private cacheCharacters = 0
  private measurementCount = 0

  async width(text: string, fontSize: number, anchorRange: number): Promise<number | null> {
    if (text.length === 0) return 0
    const key = String(fontSize) + '\u0000' + text
    const cached = this.cache.get(key)
    if (cached !== undefined) return cached
    const measured = await this.renderWidth(text, fontSize, anchorRange)
    if (measured !== null
      && this.cache.size < MAX_MEASUREMENT_CACHE_ENTRIES
      && this.cacheCharacters + key.length <= MAX_MEASUREMENT_CACHE_CHARACTERS) {
      this.cache.set(key, measured)
      this.cacheCharacters += key.length
    }
    return measured
  }

  private async renderWidth(text: string, fontSize: number, anchorRange: number): Promise<number | null> {
    this.measurementCount += 1
    if (this.measurementCount > MAX_TEXT_MEASUREMENTS) {
      throw new Error('Detail page text measurement exceeded its bounded work budget')
    }
    const range = Math.max(1, Math.floor(anchorRange))
    const padding = Math.ceil(fontSize * 1.5)
    const rowHeight = Math.ceil(fontSize * 2.4)
    const baseline = Math.ceil(fontSize * 1.7)
    const canvasWidth = range + padding * 2
    const canvasHeight = rowHeight * 2
    const escaped = escapeXml(text)
    const attributes = ' font-family="' + FONT_STACK + '" font-size="' + fontSize + '" fill="#000000"'
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + canvasWidth + '" height="' + canvasHeight + '">'
      + '<text x="' + padding + '" y="' + baseline + '"' + attributes + '>' + escaped + '</text>'
      + '<text x="' + (padding + range) + '" y="' + (rowHeight + baseline) + '"' + attributes + ' text-anchor="end">' + escaped + '</text>'
      + '</svg>'
    const { data, info } = await sharp(Buffer.from(svg, 'utf8')).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    if (info.channels !== 4 || info.width !== canvasWidth || info.height !== canvasHeight) {
      throw new Error('Unexpected text measurement raster geometry')
    }
    const leftEdge = (yStart: number, yEnd: number): number | null => {
      for (let x = 0; x < info.width; x += 1) {
        let maxAlpha = 0
        const pixel = x * 4 + 3
        for (let y = yStart; y < yEnd; y += 1) {
          const alpha = data[y * info.width * 4 + pixel] ?? 0
          if (alpha > maxAlpha) maxAlpha = alpha
        }
        if (maxAlpha > 0) return x + 1 - maxAlpha / 255
      }
      return null
    }
    const startLeft = leftEdge(0, rowHeight)
    const endLeft = leftEdge(rowHeight, canvasHeight)
    if (startLeft === null && endLeft === null) return 0
    if (startLeft === null || endLeft === null) return null
    // A start copy touching the left edge or an end copy pushed into the first
    // pixel means the candidate exceeds the measured range and is clipped there.
    if (startLeft <= 0 || endLeft <= 1) return null
    const advance = range - (endLeft - startLeft)
    if (!Number.isFinite(advance) || advance < 0) return null
    return advance
  }
}

interface PreparedLine {
  readonly text: string
  readonly width: number
}

interface WrapOptions {
  readonly fontSize: number
  readonly maxWidth: number
  readonly maxLines: number
  readonly overflowMessage: string
  readonly measurer: DetailTextMeasurer
}

function selectionHint(
  clusters: readonly GraphemeCluster[],
  cumulativeHints: Float64Array,
  startCluster: number,
  maxWidth: number,
): number {
  const target = cumulativeHints[startCluster]! + maxWidth
  let low = startCluster + 1
  let high = clusters.length
  let best = startCluster
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    if (cumulativeHints[middle]! <= target) {
      best = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  const total = clusters.length - startCluster
  return Math.min(total, Math.max(1, best - startCluster))
}

function interpolatedCandidate(
  lo: number,
  hi: number,
  loWidth: number,
  hiWidth: number | null,
  maxWidth: number,
): number {
  let guess = Math.floor((lo + hi) / 2)
  if (hiWidth !== null && hiWidth > loWidth && maxWidth > loWidth) {
    const value = lo + ((hi - lo) * (maxWidth - loWidth)) / (hiWidth - loWidth)
    if (Number.isFinite(value)) guess = Math.floor(value)
  }
  return Math.min(hi - 1, Math.max(lo + 1, guess))
}

async function findLineBreak(
  normalized: string,
  clusters: readonly GraphemeCluster[],
  cumulativeHints: Float64Array,
  startCluster: number,
  maxWidth: number,
  fontSize: number,
  measurer: DetailTextMeasurer,
): Promise<{ count: number; width: number }> {
  const total = clusters.length - startCluster
  const textForCount = (count: number): string => {
    const first = clusters[startCluster]!
    const last = clusters[startCluster + count - 1]!
    return normalized.slice(first.start, last.end)
  }
  let lo = 0
  let loWidth = 0
  let hi = total + 1
  let hiWidth: number | null = null
  let candidate = selectionHint(clusters, cumulativeHints, startCluster, maxWidth)
  let iterations = 0
  for (;;) {
    iterations += 1
    const measured = await measurer.width(textForCount(candidate), fontSize, maxWidth)
    const fits = measured !== null && measured <= maxWidth
    if (fits) {
      lo = candidate
      loWidth = measured
      if (lo === total) return { count: lo, width: loWidth }
    } else {
      hi = candidate
      hiWidth = measured
    }
    if (hi === lo + 1) {
      if (lo === 0) throw new Error('A detail-page text character is wider than its slot')
      return { count: lo, width: loWidth }
    }
    if (iterations >= 12) {
      if (hi > total) {
        candidate = Math.min(total, lo + Math.max(1, Math.ceil((total - lo) / 2)))
      } else {
        candidate = Math.max(lo + 1, Math.min(hi - 1, Math.floor((lo + hi) / 2)))
      }
      continue
    }
    if (fits) {
      if (hi <= total) {
        candidate = interpolatedCandidate(lo, hi, loWidth, hiWidth, maxWidth)
      } else {
        const remaining = maxWidth - loWidth
        let step = 1
        if (loWidth > 0 && remaining > 0) step = Math.max(1, Math.floor(remaining * lo / loWidth))
        candidate = Math.min(total, lo + step)
      }
    } else if (hi <= total) {
      candidate = interpolatedCandidate(lo, hi, loWidth, hiWidth, maxWidth)
    }
  }
}

/** Wraps all content using measured glyph advances. No silent truncation: content grows the section. */
async function wrapText(text: string, options: WrapOptions): Promise<PreparedLine[]> {
  const normalized = normalizeText(text)
  if (normalized.length === 0) return []
  if (!Number.isFinite(options.maxWidth) || options.maxWidth <= 0) throw new Error('Text slot has no usable width')
  const clusters = segmentClusters(normalized, options.fontSize)
  const cumulativeHints = new Float64Array(clusters.length + 1)
  for (let index = 0; index < clusters.length; index += 1) {
    cumulativeHints[index + 1] = cumulativeHints[index]! + clusters[index]!.searchWidth
  }
  const lines: PreparedLine[] = []
  let startCluster = 0
  while (startCluster < clusters.length) {
    if (lines.length >= options.maxLines) throw new Error(options.overflowMessage)
    const selected = await findLineBreak(
      normalized,
      clusters,
      cumulativeHints,
      startCluster,
      options.maxWidth,
      options.fontSize,
      options.measurer,
    )
    const first = clusters[startCluster]!
    const last = clusters[startCluster + selected.count - 1]!
    lines.push({ text: normalized.slice(first.start, last.end), width: selected.width })
    startCluster += selected.count
  }
  return lines
}

function textLines(
  lines: readonly PreparedLine[],
  x: number,
  y: number,
  fontSize: number,
  lineHeight: number,
  color: string,
  align: 'left' | 'center' | 'right',
  width: number,
): string {
  const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start'
  const originX = align === 'center' ? x + width / 2 : align === 'right' ? x + width : x
  return lines.map((line, index) => '<text x="' + originX + '" y="' + Math.round(y + fontSize + index * lineHeight) + '" font-family="' + FONT_STACK + '" font-size="' + fontSize + '" fill="' + color + '" text-anchor="' + anchor + '">' + escapeXml(line.text) + '</text>').join('')
}

function isFullBleedImage(slot: LayoutSlot): boolean {
  return slot.region === 'image' && slot.x <= 0 && slot.y <= 0 && slot.w >= 0.999 && slot.h >= 0.999
}

function safeHorizontal(slot: LayoutSlot, width: number, margin: number): { x: number; width: number } {
  if (isFullBleedImage(slot)) return { x: 0, width }
  const contentWidth = width - margin * 2
  if (contentWidth <= 0) throw new Error('Page safe area has no usable width')
  const x = margin + Math.round(slot.x * contentWidth)
  const w = Math.max(1, Math.round(slot.w * contentWidth))
  if (x < margin || x + w > width - margin) throw new Error('Layout slot ' + slot.region + ' escapes the horizontal safe area')
  return { x, width: w }
}

function mapSlotRect(slot: LayoutSlot, width: number, height: number, top: number, margin: number): ComposeDetailPageSlotRect {
  if (isFullBleedImage(slot)) return { x: 0, y: top, width, height }
  const horizontal = safeHorizontal(slot, width, margin)
  const innerHeight = height - margin * 2
  if (innerHeight <= 0) throw new Error('Section has no usable safe height')
  const y = top + margin + Math.round(slot.y * innerHeight)
  const h = Math.max(1, Math.round(slot.h * innerHeight))
  if (y < top + margin || y + h > top + height - margin) {
    throw new Error('Layout slot ' + slot.region + ' escapes the vertical safe area')
  }
  return { x: horizontal.x, y, width: horizontal.width, height: h }
}

interface PreparedTitle {
  readonly kind: 'single'
  readonly region: 'title' | 'subtitle' | 'footer'
  readonly slot: LayoutSlot
  readonly lines: readonly PreparedLine[]
  readonly fontSize: number
  readonly lineHeight: number
  readonly color: string
  readonly align: LayoutSlot['align']
}

interface PreparedBullets {
  readonly kind: 'bullets'
  readonly region: 'bullets'
  readonly slot: LayoutSlot
  readonly entries: ReadonlyArray<readonly PreparedLine[]>
  readonly fontSize: number
  readonly lineHeight: number
  readonly gap: number
  readonly color: string
  readonly align: LayoutSlot['align']
}

interface PreparedTableRow {
  readonly label: readonly PreparedLine[]
  readonly value: readonly PreparedLine[]
}

interface PreparedTable {
  readonly kind: 'table'
  readonly region: 'table'
  readonly slot: LayoutSlot
  readonly rows: readonly PreparedTableRow[]
  readonly labelWidth: number
  readonly valueXOffset: number
  readonly valueWidth: number
  readonly fontSize: number
  readonly lineHeight: number
  readonly rowGap: number
  readonly color: string
  readonly accent: string
}

type PreparedText = PreparedTitle | PreparedBullets | PreparedTable

interface PreparedSection {
  readonly section: DetailPageSection
  readonly layout: LayoutTemplate
  readonly assetBytes: Buffer
  readonly sourceWidth: number
  readonly sourceHeight: number
  readonly texts: readonly PreparedText[]
  readonly height: number
  readonly top: number
}

async function prepareTexts(
  section: DetailPageSection,
  layout: LayoutTemplate,
  width: number,
  margin: number,
  titleSize: number,
  bodySize: number,
  accent: string,
  textColor: string,
  maxHeight: number,
  measurer: DetailTextMeasurer,
  requireHeight: (slot: LayoutSlot, neededPx: number) => void,
): Promise<PreparedText[]> {
  const texts: PreparedText[] = []
  const hasSubtitleSlot = layout.slots.some((slot) => slot.region === 'subtitle')
  const overflowMessage = 'Composed detail page height exceeds the platform maximum ' + maxHeight + '; reduce sections or enable a taller profile'
  for (const slot of layout.slots) {
    const horizontal = safeHorizontal(slot, width, margin)
    const slotBudgetPx = maxHeight * slot.h
    const wrap = (text: string, fontSize: number, lineHeight: number, maxWidth: number): Promise<PreparedLine[]> => wrapText(text, {
      fontSize,
      maxWidth,
      maxLines: Math.max(0, Math.floor(slotBudgetPx / lineHeight)),
      overflowMessage,
      measurer,
    })
    if (slot.region === 'title' && section.title) {
      const fontSize = titleSize
      const lineHeight = Math.round(fontSize * 1.28)
      const lines = await wrap(section.title, fontSize, lineHeight, horizontal.width)
      requireHeight(slot, Math.max(lineHeight, lines.length * lineHeight))
      texts.push({ kind: 'single', region: 'title', slot, lines, fontSize, lineHeight, color: textColor, align: slot.align })
    } else if (slot.region === 'subtitle' && section.subtitle) {
      const fontSize = bodySize
      const lineHeight = Math.round(fontSize * 1.4)
      const lines = await wrap(section.subtitle, fontSize, lineHeight, horizontal.width)
      requireHeight(slot, Math.max(lineHeight, lines.length * lineHeight))
      texts.push({ kind: 'single', region: 'subtitle', slot, lines, fontSize, lineHeight, color: accent, align: slot.align })
    } else if (slot.region === 'bullets' && section.bullets && section.bullets.length > 0) {
      const fontSize = bodySize
      const lineHeight = Math.round(fontSize * 1.45)
      const gap = Math.round(fontSize * 0.45)
      const entries: PreparedLine[][] = []
      let needed = 0
      for (const bullet of section.bullets) {
        const lines = await wrap('· ' + bullet, fontSize, lineHeight, horizontal.width)
        entries.push(lines)
        needed += lines.length * lineHeight + (entries.length > 1 ? gap : 0)
        if (needed > slotBudgetPx) throw new Error(overflowMessage)
      }
      requireHeight(slot, Math.max(lineHeight, needed))
      texts.push({ kind: 'bullets', region: 'bullets', slot, entries, fontSize, lineHeight, gap, color: textColor, align: slot.align })
    } else if (slot.region === 'table' && section.table && section.table.length > 0) {
      const fontSize = bodySize
      const lineHeight = Math.round(fontSize * 1.35)
      const rowGap = Math.round(fontSize * 0.45)
      const gutter = Math.max(4, Math.round(bodySize * 0.4))
      const labelWidth = Math.round(horizontal.width * 0.4)
      const valueWidth = horizontal.width - labelWidth - gutter
      if (labelWidth <= 0 || valueWidth <= 0) throw new Error('Table slot has no usable column width')
      const rows: PreparedTableRow[] = []
      let needed = 0
      for (const [label, value] of section.table) {
        const labelLines = await wrap(label, fontSize, lineHeight, labelWidth)
        const valueLines = await wrap(value, fontSize, lineHeight, valueWidth)
        rows.push({ label: labelLines, value: valueLines })
        needed += Math.max(labelLines.length, valueLines.length) * lineHeight + (rows.length > 1 ? rowGap : 0)
        if (needed > slotBudgetPx) throw new Error(overflowMessage)
      }
      requireHeight(slot, Math.max(lineHeight, needed))
      texts.push({
        kind: 'table', region: 'table', slot, rows, labelWidth, valueXOffset: labelWidth + gutter, valueWidth,
        fontSize, lineHeight, rowGap, color: textColor, accent,
      })
    } else if (slot.region === 'footer' && section.subtitle && !hasSubtitleSlot) {
      const fontSize = Math.max(bodySize - 2, 12)
      const lineHeight = Math.round(fontSize * 1.35)
      const lines = await wrap(section.subtitle, fontSize, lineHeight, horizontal.width)
      requireHeight(slot, Math.max(lineHeight, lines.length * lineHeight))
      texts.push({ kind: 'single', region: 'footer', slot, lines, fontSize, lineHeight, color: accent, align: slot.align })
    }
  }
  return texts
}

function drawBackdrop(rect: { x: number; y: number; width: number; height: number }, padding: number): string {
  return '<rect x="' + Math.round(rect.x - padding) + '" y="' + Math.round(rect.y - padding) + '" width="' + Math.round(rect.width + padding * 2) + '" height="' + Math.round(rect.height + padding * 2) + '" rx="' + Math.max(4, Math.round(padding * 0.6)) + '" fill="#FFFFFF" fill-opacity="0.88"/>'
}

function assertTextWorkBounds(sections: readonly DetailPageSection[]): void {
  let total = 0
  const add = (value: string | undefined): void => {
    if (value === undefined) return
    if (value.length > MAX_TEXT_FIELD_CHARACTERS) {
      throw new Error('Detail page text exceeds the supported limit of ' + MAX_TEXT_FIELD_CHARACTERS + ' characters per field')
    }
    total += value.length
    if (total > MAX_PAGE_TEXT_CHARACTERS) {
      throw new Error('Detail page text exceeds the supported limit of ' + MAX_PAGE_TEXT_CHARACTERS + ' characters per page')
    }
  }
  for (const section of sections) {
    add(section.title)
    add(section.subtitle)
    for (const bullet of section.bullets ?? []) add(bullet)
    for (const row of section.table ?? []) {
      add(row[0])
      add(row[1])
    }
  }
}

async function encodePage(
  canvas: Sharp,
  format: DetailPageOutputFormat,
  maxFileBytes: number | undefined,
): Promise<Buffer> {
  if (format === 'jpeg') {
    const qualities = [90, 86, 82, 78, 74, 70, 66, 62, 58, 54]
    for (const quality of qualities) {
      const bytes = await canvas.clone().jpeg({ quality, chromaSubsampling: '4:4:4', mozjpeg: false }).toBuffer()
      if (maxFileBytes === undefined || bytes.length <= maxFileBytes) return bytes
    }
  } else {
    const bytes = await canvas.clone().png({ compressionLevel: 9 }).toBuffer()
    if (maxFileBytes === undefined || bytes.length <= maxFileBytes) return bytes
  }
  throw new Error('Encoded detail page exceeds maxFileBytes (' + String(maxFileBytes) + ')')
}

/**
 * Composes reviewed module assets into one deterministic long image.
 * Image slots use contain with recorded geometry; sections grow to fit actual wrapped text.
 */
export async function composeDetailPage(input: ComposeDetailPageInput): Promise<ComposeDetailPageResult> {
  if (!Number.isSafeInteger(input.width) || input.width < 320) throw new Error('Detail page width must be an integer of at least 320')
  if (!Number.isSafeInteger(input.maxHeight) || input.maxHeight < input.width) throw new Error('Detail page maxHeight must be an integer at least the width')
  if (!Array.isArray(input.sections) || input.sections.length === 0) throw new Error('Detail page requires at least one section')
  const outputFormat = input.outputFormat ?? 'png'
  if (outputFormat !== 'png' && outputFormat !== 'jpeg') throw new Error('Unsupported detail page output format: ' + String(outputFormat))
  if (input.maxFileBytes !== undefined && (!Number.isSafeInteger(input.maxFileBytes) || input.maxFileBytes <= 0)) {
    throw new Error('Detail page maxFileBytes must be a positive integer')
  }
  const marginRatio = input.safeMargin ?? 0.05
  const gapRatio = input.gapRatio ?? 0.03
  const background = input.background ?? '#FFFFFF'
  const textColor = input.textColor ?? '#1F2328'
  const accent = input.accentColor ?? '#202124'
  const margin = Math.round(input.width * marginRatio)
  const gap = Math.round(input.width * gapRatio)
  if (margin < 0 || input.width - margin * 2 < 100) throw new Error('Detail page safe margin leaves no usable canvas width')
  const titleSize = Math.max(input.minTitleFontSize ?? 24, Math.round(input.width * 0.045))
  const bodySize = Math.max(input.minBodyFontSize ?? 16, Math.round(input.width * 0.028))
  assertTextWorkBounds(input.sections)
  const measurer = new DetailTextMeasurer()

  const preparedWithoutHeights: Array<{
    section: DetailPageSection
    layout: LayoutTemplate
    assetBytes: Buffer
    sourceWidth: number
    sourceHeight: number
    texts: PreparedText[]
    height: number
  }> = []

  for (const section of input.sections) {
    const layout = getLayout(section.layoutId)
    if (!layout) throw new Error('Unknown layout id for section: ' + section.layoutId)
    assertLayoutCoversContent(layout, section)
    const imageSlot = layout.slots.find((slot) => slot.region === 'image')
    if (!imageSlot) throw new Error('Layout ' + layout.id + ' does not render section image')
    const minimumHeight = Number.isFinite(section.heightRatio) && (section.heightRatio ?? 0) > 0
      ? Math.max(layout.minHeightRatio, section.heightRatio!) * input.width
      : layout.minHeightRatio * input.width
    if (!Number.isFinite(minimumHeight) || minimumHeight <= 0) throw new Error('Section heightRatio must be positive')
    let requiredHeight = minimumHeight
    const requireHeight = (slot: LayoutSlot, neededPx: number): void => {
      const candidate = isFullBleedImage(slot)
        ? neededPx
        : margin * 2 + Math.ceil(neededPx / slot.h)
      requiredHeight = Math.max(requiredHeight, candidate)
    }
    const texts = await prepareTexts(section, layout, input.width, margin, titleSize, bodySize, accent, textColor, input.maxHeight, measurer, requireHeight)

    let bytes: Buffer
    try {
      bytes = await readFile(resolve(section.assetPath))
    } catch (error) {
      throw new Error('Cannot read section asset ' + section.assetPath + ': ' + (error instanceof Error ? error.message : String(error)))
    }
    const metadata = await sharp(bytes).metadata()
    if (!metadata.width || !metadata.height) throw new Error('Section asset has no readable dimensions: ' + section.assetPath)
    const imageHorizontal = safeHorizontal(imageSlot, input.width, margin)
    const desiredImageHeight = Math.max(1, Math.ceil(imageHorizontal.width * metadata.height / metadata.width))
    requireHeight(imageSlot, desiredImageHeight)
    const height = Math.max(Math.ceil(requiredHeight), margin * 2 + 1)
    preparedWithoutHeights.push({
      section,
      layout,
      assetBytes: bytes,
      sourceWidth: metadata.width,
      sourceHeight: metadata.height,
      texts,
      height,
    })
  }

  let cursor = margin
  const prepared: PreparedSection[] = preparedWithoutHeights.map((item) => {
    const top = cursor
    cursor += item.height + gap
    return { ...item, top }
  })
  const totalHeight = cursor - gap + margin
  if (totalHeight > input.maxHeight) {
    throw new Error('Composed detail page height ' + totalHeight + ' exceeds the platform maximum ' + input.maxHeight + '; reduce sections or enable a taller profile')
  }

  const overlayParts: string[] = []
  const composites: Array<{ input: Buffer; left: number; top: number }> = []
  const sectionResults: ComposeDetailPageSectionResult[] = []

  for (const item of prepared) {
    const { layout, height, top } = item
    const imageSlot = layout.slots.find((slot) => slot.region === 'image')!
    const slotRect = mapSlotRect(imageSlot, input.width, height, top, margin)
    const scale = Math.min(slotRect.width / item.sourceWidth, slotRect.height / item.sourceHeight)
    const renderedWidth = Math.max(1, Math.min(slotRect.width, Math.round(item.sourceWidth * scale)))
    const renderedHeight = Math.max(1, Math.min(slotRect.height, Math.round(item.sourceHeight * scale)))
    const left = slotRect.x + Math.floor((slotRect.width - renderedWidth) / 2)
    const imageTop = slotRect.y + Math.floor((slotRect.height - renderedHeight) / 2)
    const resized = await sharp(item.assetBytes)
      .resize(renderedWidth, renderedHeight, { fit: 'contain', background: IMAGE_MATTE })
      .png()
      .toBuffer()
    composites.push({ input: resized, left, top: imageTop })
    const imageGeometry: ComposeDetailPageImageGeometry = {
      fit: imageSlot.fit ?? 'contain',
      sourceWidth: item.sourceWidth,
      sourceHeight: item.sourceHeight,
      renderedWidth,
      renderedHeight,
      left,
      top: imageTop,
      slot: slotRect,
      crop: null,
    }

    const textBoxes: ComposeDetailPageTextBox[] = []
    for (const text of item.texts) {
      const rect = mapSlotRect(text.slot, input.width, height, top, margin)
      const padding = Math.max(6, Math.round(text.fontSize * 0.35))
      if (text.kind === 'single') {
        const blockHeight = text.lines.length * text.lineHeight
        const maxLineWidth = text.lines.reduce((max, line) => Math.max(max, line.width), 0)
        const box = { x: rect.x, y: rect.y, width: Math.min(rect.width, Math.max(1, Math.ceil(maxLineWidth))), height: Math.max(1, blockHeight) }
        if (text.slot.backdrop) overlayParts.push(drawBackdrop(box, padding))
        overlayParts.push(textLines(text.lines, rect.x, rect.y, text.fontSize, text.lineHeight, text.color, text.align, rect.width))
        textBoxes.push({ region: text.region, x: box.x, y: box.y, width: rect.width, height: box.height, backdrop: text.slot.backdrop === true })
      } else if (text.kind === 'bullets') {
        const totalHeight = text.entries.reduce((sum, lines) => sum + lines.length * text.lineHeight, 0) + text.gap * Math.max(0, text.entries.length - 1)
        const box = { x: rect.x, y: rect.y, width: rect.width, height: Math.max(1, totalHeight) }
        if (text.slot.backdrop) overlayParts.push(drawBackdrop(box, padding))
        let y = rect.y
        for (const lines of text.entries) {
          overlayParts.push(textLines(lines, rect.x, y, text.fontSize, text.lineHeight, text.color, text.align, rect.width))
          y += lines.length * text.lineHeight + text.gap
        }
        textBoxes.push({ region: 'bullets', x: box.x, y: box.y, width: box.width, height: box.height, backdrop: text.slot.backdrop === true })
      } else {
        const rowHeights = text.rows.map((row) => Math.max(row.label.length, row.value.length) * text.lineHeight)
        const totalHeight = rowHeights.reduce((sum, value) => sum + value, 0) + text.rowGap * Math.max(0, text.rows.length - 1)
        const box = { x: rect.x, y: rect.y, width: rect.width, height: Math.max(1, totalHeight) }
        if (text.slot.backdrop) overlayParts.push(drawBackdrop(box, padding))
        let y = rect.y
        text.rows.forEach((row, index) => {
          overlayParts.push(textLines(row.label, rect.x, y, text.fontSize, text.lineHeight, text.accent, 'left', text.labelWidth))
          overlayParts.push(textLines(row.value, rect.x + text.valueXOffset, y, text.fontSize, text.lineHeight, text.color, 'left', text.valueWidth))
          y += rowHeights[index]! + text.rowGap
        })
        textBoxes.push({ region: 'table', x: box.x, y: box.y, width: box.width, height: box.height, backdrop: text.slot.backdrop === true })
      }
    }
    sectionResults.push({ height, top, image: imageGeometry, textBoxes })
  }

  const overlaySvg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + input.width + '" height="' + totalHeight + '">' + overlayParts.join('') + '</svg>'
  const canvas = sharp({ create: { width: input.width, height: totalHeight, channels: 3, background } })
    .composite([...composites.map((item) => ({ input: item.input, left: item.left, top: item.top })), { input: Buffer.from(overlaySvg, 'utf8') }])
    .flatten({ background })
    .removeAlpha()
  const output = await encodePage(canvas, outputFormat, input.maxFileBytes)
  const outputPath = resolve(input.outputPath)
  await mkdir(dirname(outputPath), { recursive: true })
  await writeFile(outputPath, output)
  return {
    outputPath,
    width: input.width,
    height: totalHeight,
    sectionCount: prepared.length,
    sectionHeights: prepared.map((item) => item.height),
    sectionResults,
    layout: {
      margin,
      gap,
      titleFontSize: titleSize,
      bodyFontSize: bodySize,
      safeArea: { left: margin, top: margin, right: input.width - margin, bottom: totalHeight - margin },
    },
    format: outputFormat,
    fileBytes: output.length,
  }
}
