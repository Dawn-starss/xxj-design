import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { getCategoryProfile } from '../src/category/profile.ts'
import { sceneVariantSchema } from '../src/core/schemas.ts'
import type { ProductFacts } from '../src/core/types.ts'
import { buildStructuredPrompt } from '../src/prompt/builder.ts'
import { planAssets } from '../src/strategy/assetPlanner.ts'
import { getSceneVariantForRole, SCENE_VARIANTS_BY_ROLE } from '../src/strategy/scenePlan.ts'

const facts: ProductFacts = {
  productId: 'fixture-product',
  sourceImages: [{ id: 'source-1', path: '/tmp/source.png', hash: 'a'.repeat(64), width: 800, height: 1000 }],
  facts: [{ key: 'category', value: '项链', source: 'user', confidence: 'high', evidenceRefs: ['user'], requiresUserConfirmation: false }],
  observedVisuals: ['金色圆形吊坠'],
  uncertainties: ['材质未确认'],
  forbiddenClaims: ['纯银', '认证'],
  skuMetadata: [],
}
const profile = getCategoryProfile('necklace')
const legacyOptions = { headline: '温柔光泽', subline: '日常搭配' }

function legacyAssetId(productId: string, role: string): string {
  return 'asset_' + createHash('sha256').update(productId + ':' + role).digest('hex').slice(0, 20)
}

function sceneAssetId(productId: string, role: string, key: string): string {
  return 'asset_' + createHash('sha256').update(productId + ':' + role + ':' + key).digest('hex').slice(0, 20)
}

test('default planning keeps legacy IDs and has no scene variants', () => {
  const defaults = planAssets(facts, profile, legacyOptions)
  const explicitFalse = planAssets(facts, profile, { ...legacyOptions, sceneVariants: false })
  assert.deepEqual(defaults, explicitFalse)
  assert.deepEqual(defaults.map((asset) => asset.role), ['main-square', 'main-portrait', 'white-background', 'detail-story'])
  for (const asset of defaults) {
    assert.equal(asset.id, legacyAssetId(facts.productId, asset.role))
    assert.equal(Object.hasOwn(asset, 'sceneVariant'), false)
    assert.equal(asset.processingRoute, asset.role === 'white-background' ? 'white-background-composite' : undefined)
    assert.equal(asset.workflowId, undefined)
  }
})

test('scene mode changes only variant IDs and attaches role-specific variants', () => {
  const baseline = planAssets(facts, profile, { ...legacyOptions, mainCount: 3, detailCount: 2 })
  const variants = planAssets(facts, profile, { ...legacyOptions, mainCount: 3, detailCount: 2, sceneVariants: true })
  assert.deepEqual(variants.map((asset) => asset.role), ['main-square', 'main-portrait', 'selling-point', 'white-background', 'detail-story', 'detail-facts'])
  assert.deepEqual(variants.map((asset) => [asset.width, asset.height]), baseline.map((asset) => [asset.width, asset.height]))
  assert.deepEqual(variants.map((asset) => asset.priority), baseline.map((asset) => asset.priority))
  assert.equal(new Set(variants.map((asset) => asset.id)).size, variants.length)
  for (const [index, asset] of variants.entries()) {
    const original = baseline[index]
    assert.ok(original)
    assert.equal(asset.kind, original.kind)
    assert.equal(asset.salesTask, original.salesTask)
    assert.equal(asset.sourceImageId, original.sourceImageId)
    assert.deepEqual(asset.requiredFacts, original.requiredFacts)
    assert.equal(asset.headline, original.headline)
    assert.equal(asset.subline, original.subline)
    if (asset.role === 'white-background') {
      assert.equal(Object.hasOwn(asset, 'sceneVariant'), false)
      assert.equal(asset.id, original.id)
      assert.equal(asset.processingRoute, 'white-background-composite')
    } else {
      const expected = getSceneVariantForRole(asset.role) ?? getSceneVariantForRole(asset.kind === 'detail' ? 'detail-facts' : 'main-square')
      assert.ok(expected)
      assert.deepEqual(asset.sceneVariant, expected)
      assert.equal(asset.processingRoute, 'mask-composite')
      assert.equal(asset.workflowId, 'product-scene-variants-v2')
      assert.equal(asset.id, sceneAssetId(facts.productId, asset.role, expected.key))
      assert.notEqual(asset.id, original.id)
    }
    const { id: _variantId, sceneVariant: _sceneVariant, workflowId: _workflowId, processingRoute: _processingRoute, ...variantRest } = asset
    const { id: _legacyId, sceneVariant: _legacyScene, workflowId: _legacyWorkflowId, processingRoute: _legacyProcessingRoute, ...legacyRest } = original
    assert.deepEqual(variantRest, legacyRest)
  }
})

test('white background never receives a scene variant', () => {
  const assets = planAssets(facts, profile, { sceneVariants: true })
  const white = assets.find((asset) => asset.role === 'white-background')
  assert.ok(white)
  assert.equal(Object.hasOwn(white, 'sceneVariant'), false)
  assert.equal(getSceneVariantForRole('white-background'), undefined)
  assert.equal(getSceneVariantForRole('unknown-role'), undefined)
})

test('scene variant map uses the required role defaults', () => {
  const expected = {
    'main-square': ['studio-hero', 'neutral-studio', 'center', 0.62, 0.55],
    'main-portrait': ['warm-linen', 'warm-linen', 'lower-third', 0.52, 0.70],
    'selling-point': ['cool-stone', 'cool-stone', 'rule-of-thirds', 0.55, 0.65],
    'detail-story': ['material-story', 'soft-lifestyle', 'lower-right', 0.68, 0.65],
    'detail-facts': ['neutral-studio', 'neutral-studio', 'center', 0.58, 0.45],
  } as const
  for (const [role, values] of Object.entries(expected)) {
    const variant = SCENE_VARIANTS_BY_ROLE[role]
    assert.ok(variant)
    assert.deepEqual([variant.key, variant.sceneId, variant.compositionId, variant.productScale, variant.denoise], [...values])
    assert.ok(variant.sceneDirection.length > 0)
    assert.match(variant.sceneDirection, /明亮|bright/i)
    assert.match(variant.lightingDirection, /高调|明亮|high-key|bright/i)
    assert.ok(variant.lightingDirection.length > 0)
    assert.ok(variant.compositionDirection.length > 0)
    assert.doesNotMatch([variant.sceneDirection, variant.lightingDirection, variant.compositionDirection].join(''), /礼盒|贺卡|商品材质|商品颜色/)
  }
  const lifestyle = SCENE_VARIANTS_BY_ROLE['detail-story']
  assert.ok(lifestyle)
  assert.match(lifestyle.sceneDirection, /warm beige and cream tones/i)
  assert.match(lifestyle.lightingDirection, /warm natural window light/i)
})

test('sceneVariant schema is strict and validates enums and numeric ranges', () => {
  const variant = getSceneVariantForRole('main-square')
  assert.ok(variant)
  assert.deepEqual(sceneVariantSchema.parse(variant), variant)
  assert.equal(sceneVariantSchema.safeParse({ ...variant, extra: true }).success, false)
  assert.equal(sceneVariantSchema.safeParse({ ...variant, sceneId: 'unknown' }).success, false)
  assert.equal(sceneVariantSchema.safeParse({ ...variant, compositionId: 'unknown' }).success, false)
  assert.equal(sceneVariantSchema.safeParse({ ...variant, productScale: 1.1 }).success, false)
  assert.equal(sceneVariantSchema.safeParse({ ...variant, denoise: -0.1 }).success, false)
  assert.equal(sceneVariantSchema.safeParse({ ...variant, sceneDirection: '' }).success, false)
})

test('structured prompt without a variant keeps deterministic positive text and D2 control hints', () => {
  const asset = planAssets(facts, profile, legacyOptions)[0]
  assert.ok(asset)
  const prompt = buildStructuredPrompt(asset, facts, profile)
  assert.equal(prompt.positivePrompt, '以上传原图为唯一商品视觉来源制作 main-square。干净浅色摄影台与柔和阴影，商品完整可见，上方保留标题安全区。商品完整可见，安全边距至少 5%，文字不遮挡商品；输出尺寸 1440×1440；画面使用中性浅色，不覆盖商品本身颜色；保持上传原图的光照、色温与阴影方向，不额外虚构摄影棚效果。仅添加已确认事实与用户提供文案；用户文案：温柔光泽；副文案：日常搭配。')
  assert.equal(prompt.sceneBrief, '干净浅色摄影台与柔和阴影，商品完整可见，上方保留标题安全区')
  assert.equal(prompt.lightingBrief, '保持上传原图的光照、色温与阴影方向，不额外虚构摄影棚效果')
  assert.equal(prompt.compositionBrief, '商品完整可见，安全边距至少 5%，文字不遮挡商品；输出尺寸 1440×1440')
  assert.equal(prompt.colorBrief, '画面使用中性浅色，不覆盖商品本身颜色')
  assert.equal(prompt.workflowRoute, 'sharp-layout')
  assert.deepEqual(prompt.controlHints, ['原图优先', 'local-only', 'no-cutout', 'preserve-product-pixels', 'fact-lock', 'text-safe-area'])
})

test('structured prompt with a variant routes to scene-only inpaint', () => {
  const asset = planAssets(facts, profile, { ...legacyOptions, sceneVariants: true })[0]
  assert.ok(asset?.sceneVariant)
  const variant = asset.sceneVariant
  const prompt = buildStructuredPrompt(asset, facts, profile)
  assert.equal(prompt.sceneBrief, variant.sceneDirection)
  assert.equal(prompt.lightingBrief, variant.lightingDirection)
  assert.equal(prompt.compositionBrief, variant.compositionDirection + '; product is placed by the local protected layer, and the background must not move or redraw the product.')
  assert.equal(prompt.colorBrief, 'Background palette serves the scene: ' + variant.sceneDirection + '; preserve product colors from the source image.')
  assert.equal(prompt.workflowRoute, 'comfyui-inpaint')
  assert.deepEqual(prompt.controlHints, ['mask-inpaint', 'product-layer-restore', 'scene-only', 'text-safe-area'])
  assert.match(prompt.positivePrompt, /Redraw only the scene background/)
  assert.match(prompt.positivePrompt, /Bright high-key airy background only/)
  assert.match(prompt.positivePrompt, /vases, bouquets, dried flowers/i)
  assert.match(prompt.negativePrompt, /No vases, bouquets, dried flowers/i)
  assert.match(prompt.negativePrompt, /No dark, gloomy, murky, depressing, underexposed/)
  assert.doesNotMatch([prompt.positivePrompt, prompt.negativePrompt, prompt.sceneBrief, prompt.lightingBrief, prompt.compositionBrief, prompt.colorBrief].join(' '), /[\u3400-\u9fff]/)
  assert.ok(!prompt.positivePrompt.includes('礼盒'))
  assert.ok(!prompt.positivePrompt.includes('贺卡'))
  assert.ok(!prompt.positivePrompt.includes('用户文案'))
})

test('scene directions stay out of required facts and subject locks', () => {
  const asset = planAssets(facts, profile, { sceneVariants: true })[0]
  assert.ok(asset?.sceneVariant)
  const prompt = buildStructuredPrompt(asset, facts, profile)
  assert.deepEqual(asset.requiredFacts, ['image.width', 'image.height'])
  assert.equal(asset.requiredFacts.includes('sceneVariant'), false)
  assert.equal(prompt.subjectLocks.some((lock) => lock.includes(asset.sceneVariant?.sceneDirection ?? '')), false)
  assert.equal(prompt.subjectLocks.some((lock) => lock.includes('sceneVariant')), false)
  assert.ok(prompt.subjectLocks.some((lock) => lock.includes('category: 项链')))
  assert.ok(prompt.subjectLocks.some((lock) => lock.includes('商品像素必须来自上传原图')))
  assert.equal(facts.facts.some((fact) => fact.key === 'sceneVariant' || fact.value === asset.sceneVariant?.sceneDirection), false)
})
