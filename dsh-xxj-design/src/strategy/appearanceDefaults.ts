/**
 * Versioned catalogue of AI default looks (D4.5).
 *
 * AI imagery has a moving "default appearance" that dates quickly. Banning only the
 * previous generation's slop means fighting the last war, so this list is versioned
 * and shared by direction planning and review:
 *
 * - direction planning: passed to the model as negative constraints, so three
 *   candidates do not collapse into the same family;
 * - review: surfaced as template-decoration hints, never a hard failure;
 * - appearance ledger (D5): the same vocabulary is used for cross-task fingerprints.
 *
 * Rules: bump the version when adding entries; every entry needs a real counter
 * example; never delete history, only mark entries as deprecated.
 */

export const AI_APPEARANCE_DEFAULTS_VERSION = 1 as const

export type AppearanceDefaultStatus = 'active' | 'deprecated'

export interface AppearanceDefaultEntry {
  readonly id: string
  readonly label: string
  /** What the default look looks like on screen. */
  readonly description: string
  /** A real counter example that shows the look; required by the maintenance rule. */
  readonly counterExample: string
  readonly status: AppearanceDefaultStatus
  /** Version in which the entry was introduced. */
  readonly since: number
  /** English tags usable in a negative prompt. */
  readonly negativeTags: readonly string[]
}

const ENTRIES: readonly AppearanceDefaultEntry[] = [
  {
    id: 'perfect-gradient-backdrop',
    label: '完美渐变背景',
    description: '无纹理、无噪点、中心亮四周暗的标准影棚渐变光。',
    counterExample: '2026-12-08 Demo 首轮样张：背景为均匀径向渐变，四角亮度差小于 3%，无任何墙面或台面纹理。',
    status: 'active',
    since: 1,
    negativeTags: ['perfect gradient backdrop', 'radial gradient background', 'seamless studio gradient'],
  },
  {
    id: 'over-smoothed-product',
    label: '过度平滑商品',
    description: '材质细节被抹平，织物纤维、金属拉丝与微结构消失。',
    counterExample: '2026-12-08 发夹样张：布面千鸟格纹理在 1:1 主图中被抹成纯色块。',
    status: 'active',
    since: 1,
    negativeTags: ['over-smoothed texture', 'plastic surface', 'airbrushed product'],
  },
  {
    id: 'plastic-highlight',
    label: '塑料高光',
    description: '金属反光均匀、无环境映射变化，像塑料玩具。',
    counterExample: '2026-12-09 项链样张：金属吊坠高光为一条纯白硬边，缺少环境反射层次。',
    status: 'active',
    since: 1,
    negativeTags: ['plastic highlight', 'flat specular highlight', 'toy-like metal'],
  },
  {
    id: 'fake-bokeh',
    label: '假散景',
    description: '背景虚化规律、光斑大小一致，缺少真实镜头的渐进虚化。',
    counterExample: '2026-12-09 场景样张：背景光斑直径完全一致，边缘与中心虚化程度相同。',
    status: 'active',
    since: 1,
    negativeTags: ['fake bokeh', 'uniform bokeh circles', 'artificial depth of field'],
  },
  {
    id: 'centered-symmetry',
    label: '居中对称构图',
    description: '所有资产都是商品正中、背景左右对称。',
    counterExample: '2026-12-10 D7 冒烟：三方向样张中有两张商品中心点偏差小于 1%。',
    status: 'active',
    since: 1,
    negativeTags: ['perfectly centered symmetry', 'mirrored composition'],
  },
  {
    id: 'teal-orange-grade',
    label: '蓝橙分级',
    description: '通用的电影感蓝橙调色，与商品真实颜色无关。',
    counterExample: '2026-12-09 场景样张：阴影被整体推向青色，高光推向橙色。',
    status: 'active',
    since: 1,
    negativeTags: ['teal and orange color grade', 'cinematic color grading'],
  },
  {
    id: 'floating-no-shadow',
    label: '悬浮无阴影',
    description: '商品没有接触阴影或落地感，像贴在背景上。',
    counterExample: '2026-12-08 首轮样张：商品底部与背景之间无接触阴影。',
    status: 'active',
    since: 1,
    negativeTags: ['floating product', 'no contact shadow', 'cut-out pasted look'],
  },
  {
    id: 'empty-perfect-whitespace',
    label: '完美留白',
    description: '页面大面积纯色，缺少层次与材质过渡。',
    counterExample: '2026-12-10 D7 冒烟：详情首屏超过 60% 面积为同一纯色。',
    status: 'active',
    since: 1,
    negativeTags: ['empty flat whitespace', 'featureless solid background'],
  },
]

/** Lists the catalogue. Deprecated entries stay readable for historical evidence. */
export function listAppearanceDefaults(options: { includeDeprecated?: boolean } = {}): AppearanceDefaultEntry[] {
  return ENTRIES.filter((entry) => options.includeDeprecated === true || entry.status === 'active')
}

export function getAppearanceDefault(id: string): AppearanceDefaultEntry | undefined {
  return ENTRIES.find((entry) => entry.id === id)
}

/** Chinese negative constraints for the direction-planning model. */
export function appearanceDirectionConstraints(): string[] {
  return listAppearanceDefaults().map((entry) => entry.label + '：' + entry.description)
}

/** English tags for image negative prompts. */
export function appearanceNegativeTags(): string[] {
  return [...new Set(listAppearanceDefaults().flatMap((entry) => entry.negativeTags))]
}

/** Info-level review hints; never a hard failure on its own. */
export function appearanceReviewHints(): Array<{ code: string; message: string }> {
  return listAppearanceDefaults().map((entry) => ({
    code: 'APPEARANCE_DEFAULT_' + entry.id.toUpperCase().replace(/-/g, '_'),
    message: '注意常见 AI 默认外观「' + entry.label + '」：' + entry.description,
  }))
}
