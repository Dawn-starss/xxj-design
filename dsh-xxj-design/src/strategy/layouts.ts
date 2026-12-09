/**
 * Layout templates.
 *
 * A layout answers "how is the information arranged" and is orthogonal to style
 * ("what does it feel like"). Coordinates are fractions of the canvas so one template
 * works across any platform size.
 */

export type LayoutRegion =
  | 'image'
  | 'title'
  | 'subtitle'
  | 'bullets'
  | 'table'
  | 'badge'
  | 'footer'

export interface LayoutSlot {
  readonly region: LayoutRegion
  /** Left edge as a fraction of canvas width. */
  readonly x: number
  /** Top edge as a fraction of canvas height. */
  readonly y: number
  /** Width as a fraction of canvas width. */
  readonly w: number
  /** Height as a fraction of canvas height. */
  readonly h: number
  readonly align: 'left' | 'center' | 'right'
  /** Optional cap on rendered lines for text regions. */
  readonly maxLines?: number | undefined
}

export interface LayoutTemplate {
  readonly id: string
  readonly version: number
  readonly label: string
  readonly description: string
  readonly slots: readonly LayoutSlot[]
  /** Modules this template is designed for. Empty means usable by any implemented module. */
  readonly supportedModuleIds: readonly string[]
}

const HERO_CENTERED: LayoutTemplate = {
  id: 'hero-centered',
  version: 1,
  label: '居中式主视觉',
  description: '标题在上方安全区，商品居中，卖点在下缘。',
  supportedModuleIds: ['hero'],
  slots: [
    { region: 'image', x: 0.1, y: 0.16, w: 0.8, h: 0.6, align: 'center' },
    { region: 'title', x: 0.08, y: 0.05, w: 0.84, h: 0.09, align: 'center', maxLines: 2 },
    { region: 'subtitle', x: 0.08, y: 0.78, w: 0.84, h: 0.06, align: 'center', maxLines: 2 },
  ],
}

const POINT_LEFT_COPY: LayoutTemplate = {
  id: 'point-left-copy',
  version: 1,
  label: '左侧文案·右侧商品',
  description: '左侧留出文字栏，右侧放置商品，适合单点卖点。',
  supportedModuleIds: ['selling-points'],
  slots: [
    { region: 'image', x: 0.46, y: 0.12, w: 0.5, h: 0.76, align: 'right' },
    { region: 'title', x: 0.06, y: 0.14, w: 0.38, h: 0.16, align: 'left', maxLines: 3 },
    { region: 'bullets', x: 0.06, y: 0.34, w: 0.38, h: 0.3, align: 'left', maxLines: 4 },
    { region: 'badge', x: 0.06, y: 0.7, w: 0.24, h: 0.06, align: 'left', maxLines: 1 },
  ],
}

const DETAIL_CALLOUT: LayoutTemplate = {
  id: 'detail-callout',
  version: 1,
  label: '细节放大·标注',
  description: '商品细节占主画面，标注文字贴近对应区域。',
  supportedModuleIds: ['product-detail'],
  slots: [
    { region: 'image', x: 0.08, y: 0.1, w: 0.84, h: 0.62, align: 'center' },
    { region: 'title', x: 0.08, y: 0.74, w: 0.5, h: 0.08, align: 'left', maxLines: 2 },
    { region: 'bullets', x: 0.08, y: 0.83, w: 0.84, h: 0.12, align: 'left', maxLines: 2 },
  ],
}

const SCENE_FULL_BLEED: LayoutTemplate = {
  id: 'scene-full-bleed',
  version: 1,
  label: '场景满幅',
  description: '场景图满幅铺底，文字压在安全区内。',
  supportedModuleIds: ['usage-scene', 'sku-showcase'],
  slots: [
    { region: 'image', x: 0, y: 0, w: 1, h: 1, align: 'center' },
    { region: 'title', x: 0.08, y: 0.07, w: 0.84, h: 0.1, align: 'left', maxLines: 2 },
    { region: 'subtitle', x: 0.08, y: 0.84, w: 0.84, h: 0.08, align: 'left', maxLines: 2 },
  ],
}

const SPEC_TABLE_TWO_COLUMN: LayoutTemplate = {
  id: 'spec-table-two-column',
  version: 1,
  label: '双列参数表',
  description: '标题在上，参数两列排布，商品小图辅助。',
  supportedModuleIds: ['spec-table'],
  slots: [
    { region: 'title', x: 0.08, y: 0.06, w: 0.84, h: 0.09, align: 'left', maxLines: 2 },
    { region: 'image', x: 0.08, y: 0.18, w: 0.34, h: 0.34, align: 'left' },
    { region: 'table', x: 0.46, y: 0.18, w: 0.46, h: 0.6, align: 'left' },
    { region: 'footer', x: 0.08, y: 0.9, w: 0.84, h: 0.05, align: 'left', maxLines: 1 },
  ],
}

const SKU_GRID: LayoutTemplate = {
  id: 'sku-grid',
  version: 1,
  label: 'SKU 网格',
  description: '网格展示多个 SKU，底部标注规格。',
  supportedModuleIds: ['sku-showcase'],
  slots: [
    { region: 'title', x: 0.08, y: 0.06, w: 0.84, h: 0.08, align: 'center', maxLines: 2 },
    { region: 'image', x: 0.08, y: 0.17, w: 0.84, h: 0.62, align: 'center' },
    { region: 'footer', x: 0.08, y: 0.83, w: 0.84, h: 0.08, align: 'center', maxLines: 2 },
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
  if (layout.supportedModuleIds.length > 0 && !layout.supportedModuleIds.includes(moduleId)) {
    throw new Error('Layout ' + layout.id + ' does not support module ' + moduleId)
  }
  return layout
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
