import { structuredPromptSchema } from '../core/schemas.ts'
import { isConfirmedFact } from '../core/facts.ts'
import type { AssetSpec, CategoryProfile, ProductFacts, StructuredPrompt } from '../core/types.ts'

function unique(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))]
}

function sceneForRole(role: string): string {
  if (role === 'white-background') return '纯白画布，商品完整居中，保留上传原图的商品像素，不抠图、不重绘'
  if (role === 'main-portrait') return '纵向编辑式主图，上方保留标题安全区，商品居中偏下，背景为中性浅色摄影台'
  if (role === 'detail-story') return '编辑式详情首屏，上方标题区、中部原图展示、下方仅呈现已确认事实'
  if (role === 'selling-point') return '单卖点主图，商品完整可见，仅使用用户确认的文案'
  return '干净浅色摄影台与柔和阴影，商品完整可见，上方保留标题安全区'
}

export interface DirectionPromptContext {
  readonly directionId: string
  readonly palette: readonly string[]
  readonly composition: string
  readonly lighting: string
  readonly backgroundGuidance: string
  readonly positiveHint?: string | undefined
  readonly negativeHint?: string | undefined
}

export function buildStructuredPrompt(assetSpec: AssetSpec, facts: ProductFacts, profile: CategoryProfile, direction?: DirectionPromptContext): StructuredPrompt {
  const confirmedFacts = facts.facts.filter(isConfirmedFact)
  const subjectLocks = unique([
    '商品像素必须来自上传原图，不抠图、不重绘、不改变商品形态与颜色',
    ...confirmedFacts.map((item) => item.key + ': ' + item.value),
  ])
  const colorFact = confirmedFacts.find((item) => item.key === 'image.dominant_colors')
  const sceneVariant = assetSpec.sceneVariant
  const colorBrief = sceneVariant
    ? 'Background palette serves the scene: ' + sceneVariant.sceneDirection + '; preserve product colors from the source image.'
    : direction
      ? '方向配色：' + direction.palette.join('、') + '；保持商品本体颜色不变'
      : colorFact ? '画面主色参考 ' + colorFact.value + '；背景使用中性浅色，不覆盖商品本身颜色' : '画面使用中性浅色，不覆盖商品本身颜色'
  const sceneBrief = sceneVariant ? sceneVariant.sceneDirection : direction ? direction.backgroundGuidance : sceneForRole(assetSpec.role)
  const compositionBrief = sceneVariant
    ? sceneVariant.compositionDirection + '; product is placed by the local protected layer, and the background must not move or redraw the product.'
    : direction
      ? direction.composition + '；商品完整可见，安全边距至少 5%，文字不遮挡商品；输出尺寸 ' + assetSpec.width + '×' + assetSpec.height
      : '商品完整可见，安全边距至少 5%，文字不遮挡商品；输出尺寸 ' + assetSpec.width + '×' + assetSpec.height
  const lightingBrief = sceneVariant ? sceneVariant.lightingDirection : direction ? direction.lighting : '保持上传原图的光照、色温与阴影方向，不额外虚构摄影棚效果'
  const textExclusion = unique([
    ...profile.prohibitedClaims,
    ...facts.forbiddenClaims,
    '未确认材质',
    '未确认工艺',
    '未确认尺寸',
    '未确认功能',
    'logo',
    '二维码',
    '联系方式',
  ])
  const highConfidenceCount = confirmedFacts.filter((item) => item.confidence === 'high').length
  const confidence = Math.max(0.55, Math.min(0.95, 0.7 + highConfidenceCount * 0.04 - facts.uncertainties.length * 0.015))
  const headline = assetSpec.headline ? '；用户文案：' + assetSpec.headline : ''
  const subline = assetSpec.subline ? '；副文案：' + assetSpec.subline : ''
  const directionPrompt = direction
    ? '方向：' + direction.directionId + '；配色：' + direction.palette.join('、') + '。' + (direction.positiveHint ?? '')
    : ''
  const positivePrompt = sceneVariant
    ? [
      'Redraw only the scene background for ' + assetSpec.role + '.',
      sceneBrief + '.',
      compositionBrief + ' ' + colorBrief + ' ' + lightingBrief + '.',
      'Bright high-key airy background only. Do not generate product, text, watermark, plants, branches, leaves, feathers, stones, pedestals, vases, bouquets, dried flowers, decorative objects or extra objects.',
      'Background only, no dark or murky tones, no product, no text, no watermark, no plants, no vases, no bouquets, no dried flowers, no decorative objects, no extra objects.',
    ].join(' ')
    : [
      '以上传原图为唯一商品视觉来源制作 ' + assetSpec.role + '。',
      sceneBrief + '。',
      compositionBrief + '；' + colorBrief + '；' + lightingBrief + '。',
      directionPrompt,
      '仅添加已确认事实与用户提供文案' + headline + subline + '。',
    ].join('')
  const negativePrompt = sceneVariant
    ? [
      'Do not alter product shape, color, material or details.',
      'Do not add unconfirmed logos, text, certifications, price, sales, functions or promotions.',
      'Do not invent materials, craftsmanship, dimensions or usage effects.',
      'Do not generate extra products, low-resolution blur, or text covering the product.',
      'No vases, bouquets, dried flowers, plants, decorative objects or extra props.',
      'No dark, gloomy, murky, depressing, underexposed or crushed-black background.',
    ].join(' ')
    : [
      '不要改变商品形态、颜色、材质与细节。',
      '不要添加未确认的 logo、文字、认证、价格、销量、功能或促销。',
      '不要虚构材质、工艺、尺寸或使用效果。',
      '不要生成额外商品，不要低分辨率模糊，不要让文字遮挡商品。',
      ...(direction?.negativeHint ? [direction.negativeHint] : []),
    ].join('')

  return structuredPromptSchema.parse({
    positivePrompt,
    negativePrompt,
    subjectLocks,
    sceneBrief,
    lightingBrief,
    compositionBrief,
    colorBrief,
    controlHints: sceneVariant
      ? ['mask-inpaint', 'product-layer-restore', 'scene-only', 'text-safe-area']
      : direction
        ? ['原图优先', 'local-only', 'no-cutout', 'fact-lock', 'text-safe-area', 'direction-sample']
        : ['原图优先', 'local-only', 'no-cutout', 'fact-lock', 'text-safe-area'],
    textExclusion,
    uncertaintyFlags: facts.uncertainties,
    workflowRoute: sceneVariant ? 'comfyui-inpaint' : direction ? 'comfyui-img2img' : 'sharp-layout',
    confidence,
    reasoningSummary: sceneVariant
      ? '基于已确认场景契约生成背景重绘提示词；商品由本地保护层恢复，事实锁仅用于审计；未调用视觉模型，未推断商品事实。'
      : direction
        ? '基于已确认商品事实与指定方向候选生成本地图生图提示词；方向语义仅控制视觉表达，不新增商品事实。'
        : '基于本地像素事实与类目平台约束生成确定性 Sharp 排版提示词；未调用视觉模型，未推断商品事实。',
  })
}
