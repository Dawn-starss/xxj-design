/**
 * Versioned style profiles.
 *
 * A style answers "what does it feel like"; it is an *input* to direction planning,
 * not the direction itself. `AssetSpec.styleDirectionId` keeps pointing at a style id,
 * so this registry extends the existing contract instead of adding a parallel one.
 */

export interface StyleProfile {
  readonly id: string
  /** Monotonic profile version; bump when palette/material/mood semantics change. */
  readonly version: number
  readonly label: string
  readonly description: string
  readonly palette: readonly string[]
  readonly material: string
  readonly lighting: string
  readonly composition: string
  readonly mood: string
  readonly categories: readonly string[]
  /** Visual treatments this style must never apply. */
  readonly forbidden: readonly string[]
  /** True for the three original built-in directions kept as conservative fallbacks. */
  readonly builtIn: boolean
}

const BUILT_IN: readonly StyleProfile[] = [
  {
    id: 'sharp-clean-editorial',
    version: 1,
    label: '清晰事实编辑风',
    description: '高识别效率的极简编辑视觉，以中性色、清晰层级和稳定留白突出商品本体。',
    palette: ['#FFFFFF', '#F4F5F7', '#202124'],
    material: '无反光哑光纸感',
    lighting: '柔和均匀光，保留商品原始颜色与细节',
    composition: '商品完整居中或略偏下，保留标题安全区',
    mood: '克制、可信、信息优先',
    categories: ['*'],
    forbidden: ['重色彩滤镜', '装饰道具', '虚构场景'],
    builtIn: true,
  },
  {
    id: 'warm-editorial',
    version: 1,
    label: '暖调编辑陈列风',
    description: '用统一暖色与编辑式留白建立质感。',
    palette: ['#F5EFE6', '#D8C3A5', '#5B4636'],
    material: '亚麻与暖木质感',
    lighting: '柔和暖色侧光与轻微接触阴影',
    composition: '非对称留白与稳定基座，商品保持完整',
    mood: '温柔、复古、有生活气息',
    categories: ['*'],
    forbidden: ['冷色硬光', '高饱和撞色'],
    builtIn: true,
  },
  {
    id: 'soft-lifestyle',
    version: 1,
    label: '柔和生活方式风',
    description: '低对比、柔和光线的生活化陈列。',
    palette: ['#FBF8F3', '#E8DFD2', '#B9A98F'],
    material: '棉麻与自然木',
    lighting: '自然窗光，低对比，无硬阴影',
    composition: '商品偏居一侧，留出呼吸空间',
    mood: '松弛、自然、日常',
    categories: ['*'],
    forbidden: ['硬阴影', '金属高光', '高饱和色块'],
    builtIn: true,
  },
]

const CUSTOM: readonly StyleProfile[] = [
  {
    id: 'luxury-minimal',
    version: 1,
    label: '轻奢极简风',
    description: '深色底与单光源，强调材质与轮廓。',
    palette: ['#111111', '#2B2B2B', '#C9A96A'],
    material: '丝绒与哑光金属',
    lighting: '单侧硬光，明显轮廓光',
    composition: '大面积负空间，商品居于黄金分割点',
    mood: '克制、昂贵、有距离感',
    categories: ['accessory', 'jewelry', 'bag'],
    forbidden: ['卡通元素', '多彩撞色'],
    builtIn: false,
  },
  {
    id: 'bright-commerce',
    version: 1,
    label: '明快电商风',
    description: '高亮度、高清晰度、强促销感。',
    palette: ['#FFFFFF', '#FF5A3C', '#1A1A1A'],
    material: '光面摄影台',
    lighting: '均匀主光加反光板，低阴影',
    composition: '商品占画面 60% 以上，居中对齐',
    mood: '直接、热闹、强转化',
    categories: ['*'],
    forbidden: ['低保真做旧', '大量留白'],
    builtIn: false,
  },
]

const STYLES: readonly StyleProfile[] = [...BUILT_IN, ...CUSTOM]
const STYLE_BY_ID = new Map(STYLES.map((style) => [style.id, style]))

/** The conservative fallback when neither the user nor the planner picked a style. */
export const DEFAULT_STYLE_ID = 'sharp-clean-editorial'

export function listStyles(options: { categoryId?: string | undefined } = {}): StyleProfile[] {
  const category = options.categoryId
  if (!category) return [...STYLES]
  return STYLES.filter((style) => style.categories.includes('*') || style.categories.some((item) => category.includes(item)))
}

export function getStyle(id: string): StyleProfile | undefined {
  return STYLE_BY_ID.get(id)
}

/** Resolves the style to use. An explicit user choice wins; unknown ids fail closed. */
export function resolveStyle(explicitId: string | undefined, options: { categoryId?: string | undefined } = {}): StyleProfile {
  if (explicitId !== undefined && explicitId.trim().length > 0) {
    const style = getStyle(explicitId)
    if (!style) throw new Error('Unknown style id: ' + explicitId)
    return style
  }
  return getStyle(DEFAULT_STYLE_ID) ?? listStyles(options)[0]!
}

/** Deterministic rotation used by "换一批": stable for a given seed, never random per call. */
export function rotateStyles(
  current: readonly StyleProfile[],
  seed: number,
  count: number,
): StyleProfile[] {
  if (count <= 0) return []
  if (current.length === 0) throw new Error('Cannot rotate an empty style list')
  const start = ((seed % current.length) + current.length) % current.length
  const picked: StyleProfile[] = []
  for (let index = 0; index < Math.min(count, current.length); index += 1) {
    picked.push(current[(start + index) % current.length]!)
  }
  return picked
}
