/**
 * Layout templates.
 *
 * A layout answers "how is the information arranged" and is orthogonal to style
 * ("what does it feel like"). Coordinates are fractions of the canvas so one template
 * works across any platform size. The composer resolves these fractions inside the
 * platform text-safe box and grows each section until the real wrapped content and
 * the complete (contained) subject fit.
 */

export type LayoutRegion =
  | 'image'
  | 'title'
  | 'subtitle'
  | 'bullets'
  | 'table'
  | 'badge'
  | 'footer'

export type LayoutImageFit = 'contain' | 'cover'

export interface LayoutSlot {
  readonly region: LayoutRegion
  /** Left edge as a fraction of the safe content width. */
  readonly x: number
  /** Top edge as a fraction of the safe content height. */
  readonly y: number
  /** Width as a fraction of the safe content width. */
  readonly w: number
  /** Height as a fraction of the safe content height. */
  readonly h: number
  readonly align: 'left' | 'center' | 'right'
  /** Optional cap on rendered lines for text regions. The composer lets sections grow instead of truncating. */
  readonly maxLines?: number | undefined
  /** Image slots default to contain so product subjects are never cropped. */
  readonly fit?: LayoutImageFit | undefined
  /** Draw a contrast plate behind text that sits over imagery. */
  readonly backdrop?: boolean | undefined
}

export interface LayoutTemplate {
  readonly id: string
  readonly version: number
  readonly label: string
  readonly description: string
  readonly slots: readonly LayoutSlot[]
  /** Modules this template is designed for. Empty means usable by any implemented module. */
  readonly supportedModuleIds: readonly string[]
  /** Minimum section height as a multiple of page width before content-driven growth. */
  readonly minHeightRatio: number
}

export interface LayoutSectionContent {
  readonly title?: string | undefined
  readonly subtitle?: string | undefined
  readonly bullets?: readonly string[] | undefined
  readonly table?: readonly (readonly [string, string])[] | undefined
}

const HERO_CENTERED: LayoutTemplate = {
  id: 'hero-centered',
  version: 2,
  label: '居中式主视觉',
  description: '标题在上方安全区，商品完整居中，卖点在下缘。',
  supportedModuleIds: ['hero'],
  minHeightRatio: 1.0,
  slots: [
    { region: 'image', x: 0.1, y: 0.15, w: 0.8, h: 0.58, align: 'center', fit: 'contain' },
    { region: 'title', x: 0.08, y: 0.06, w: 0.84, h: 0.08, align: 'center', maxLines: 3 },
    { region: 'subtitle', x: 0.08, y: 0.74, w: 0.84, h: 0.07, align: 'center', maxLines: 3 },
    { region: 'bullets', x: 0.08, y: 0.82, w: 0.84, h: 0.11, align: 'center', maxLines: 4 },
  ],
}

const POINT_LEFT_COPY: LayoutTemplate = {
  id: 'point-left-copy',
  version: 2,
  label: '左侧文案·右侧商品',
  description: '左侧留出文字栏，右侧完整放置商品，适合单点卖点。',
  supportedModuleIds: ['selling-points'],
  minHeightRatio: 1.0,
  slots: [
    { region: 'image', x: 0.47, y: 0.08, w: 0.46, h: 0.84, align: 'right', fit: 'contain' },
    { region: 'title', x: 0.07, y: 0.08, w: 0.37, h: 0.16, align: 'left', maxLines: 3 },
    { region: 'bullets', x: 0.07, y: 0.26, w: 0.37, h: 0.42, align: 'left', maxLines: 4 },
    { region: 'badge', x: 0.07, y: 0.71, w: 0.24, h: 0.07, align: 'left', maxLines: 1 },
  ],
}

const DETAIL_CALLOUT: LayoutTemplate = {
  id: 'detail-callout',
  version: 2,
  label: '细节放大·标注',
  description: '商品细节完整占主画面，说明文字贴近对应区域。',
  supportedModuleIds: ['product-detail'],
  minHeightRatio: 1.0,
  slots: [
    { region: 'image', x: 0.06, y: 0.06, w: 0.88, h: 0.58, align: 'center', fit: 'contain' },
    { region: 'title', x: 0.07, y: 0.66, w: 0.5, h: 0.1, align: 'left', maxLines: 2 },
    { region: 'bullets', x: 0.07, y: 0.77, w: 0.86, h: 0.16, align: 'left', maxLines: 4 },
  ],
}

const SCENE_FULL_BLEED: LayoutTemplate = {
  id: 'scene-full-bleed',
  version: 2,
  label: '场景满幅',
  description: '场景图完整铺底，文字压在安全区内并带对比底板。',
  supportedModuleIds: ['usage-scene', 'sku-showcase'],
  minHeightRatio: 1.0,
  slots: [
    { region: 'image', x: 0, y: 0, w: 1, h: 1, align: 'center', fit: 'contain' },
    { region: 'title', x: 0.08, y: 0.06, w: 0.84, h: 0.09, align: 'left', maxLines: 3, backdrop: true },
    { region: 'subtitle', x: 0.08, y: 0.77, w: 0.84, h: 0.07, align: 'left', maxLines: 3, backdrop: true },
    { region: 'bullets', x: 0.08, y: 0.85, w: 0.84, h: 0.08, align: 'left', maxLines: 4, backdrop: true },
  ],
}

const SPEC_TABLE_TWO_COLUMN: LayoutTemplate = {
  id: 'spec-table-two-column',
  version: 2,
  label: '双列参数表',
  description: '标题在上，参数两列自适应排布，商品完整小图辅助。',
  supportedModuleIds: ['spec-table'],
  minHeightRatio: 1.0,
  slots: [
    { region: 'title', x: 0.07, y: 0.05, w: 0.86, h: 0.09, align: 'left', maxLines: 3 },
    { region: 'image', x: 0.07, y: 0.16, w: 0.36, h: 0.38, align: 'left', fit: 'contain' },
    { region: 'table', x: 0.47, y: 0.16, w: 0.46, h: 0.68, align: 'left' },
    { region: 'footer', x: 0.07, y: 0.87, w: 0.86, h: 0.06, align: 'left', maxLines: 2 },
  ],
}

const SKU_GRID: LayoutTemplate = {
  id: 'sku-grid',
  version: 2,
  label: 'SKU 网格',
  description: '网格完整展示多个 SKU，底部标注规格。',
  supportedModuleIds: ['sku-showcase'],
  minHeightRatio: 1.0,
  slots: [
    { region: 'title', x: 0.07, y: 0.05, w: 0.86, h: 0.08, align: 'center', maxLines: 3 },
    { region: 'image', x: 0.07, y: 0.14, w: 0.86, h: 0.46, align: 'center', fit: 'contain' },
    { region: 'table', x: 0.07, y: 0.61, w: 0.86, h: 0.26, align: 'left' },
    { region: 'footer', x: 0.07, y: 0.88, w: 0.86, h: 0.06, align: 'center', maxLines: 2 },
  ],
}

const LAYOUTS: readonly LayoutTemplate[] = [
  HERO_CENTERED,
  POINT_LEFT_COPY,
  DETAIL_CALLOUT,
  SCENE_FULL_BLEED,
  SPEC_TABLE_TWO_COLUMN,
  SKU_GRID,
]

const LAYOUT_BY_ID = new Map(LAYOUTS.map((layout) => [layout.id, layout]))

export function listLayouts(): LayoutTemplate[] {
  return [...LAYOUTS]
}

export function getLayout(id: string): LayoutTemplate | undefined {
  return LAYOUT_BY_ID.get(id)
}

/**
 * Resolves the layout for a module. An explicit id must exist and must be compatible
 * with the module; otherwise the module's default template is used.
 */
export function resolveLayout(explicitId: string | undefined, moduleId: string, defaultLayoutId: string): LayoutTemplate {
  const candidateId = explicitId !== undefined && explicitId.trim().length > 0 ? explicitId : defaultLayoutId
  const layout = getLayout(candidateId)
  if (!layout) throw new Error('Unknown layout id: ' + candidateId)
  // A module may declare any existing layout as its default, including modules added
  // after the layout registry was written. Non-default explicit pairings stay strict.
  const isModuleDefault = candidateId === defaultLayoutId
  if (!isModuleDefault && layout.supportedModuleIds.length > 0 && !layout.supportedModuleIds.includes(moduleId)) {
    throw new Error('Layout ' + layout.id + ' does not support module ' + moduleId)
  }
  return layout
}

/**
 * Fails closed when a layout has no place to draw content the section carries.
 * A module/layout pair must never pass validation while silently dropping bullets,
 * tables, or subtitles during rendering.
 */
export function assertLayoutCoversContent(layout: LayoutTemplate, content: LayoutSectionContent): void {
  const regions = new Set(layout.slots.map((slot) => slot.region))
  const missing: string[] = []
  if (content.title !== undefined && content.title.trim().length > 0 && !regions.has('title')) missing.push('title')
  if (content.subtitle !== undefined && content.subtitle.trim().length > 0 && !regions.has('subtitle') && !regions.has('footer')) missing.push('subtitle')
  if (content.bullets !== undefined && content.bullets.length > 0 && !regions.has('bullets')) missing.push('bullets')
  if (content.table !== undefined && content.table.length > 0 && !regions.has('table')) missing.push('table')
  if (missing.length > 0) {
    throw new Error('Layout ' + layout.id + ' does not render section content: ' + missing.join(', '))
  }
}

/** Resolves every slot of a template against concrete canvas pixels. */
export function resolveLayoutSlots(
  layout: LayoutTemplate,
  width: number,
  height: number,
): Array<LayoutSlot & { pxX: number; pxY: number; pxW: number; pxH: number }> {
  if (width <= 0 || height <= 0) throw new Error('Canvas size must be positive')
  return layout.slots.map((slot) => ({
    ...slot,
    pxX: Math.round(slot.x * width),
    pxY: Math.round(slot.y * height),
    pxW: Math.round(slot.w * width),
    pxH: Math.round(slot.h * height),
  }))
}
